//! Writes to a community's plugin store, the one repository `plugin-store`:
//! a member submits a plugin as a branch, and the store's owner takes a
//! submission into the default branch. Both build their commit from Git
//! plumbing in an isolated repository, with no checkout, and change only the
//! plugin's own folder. Nothing here can reach another repository.
use super::{
    hex_key, origin,
    project_git::{with_repository, Git, Read},
    RelayResponse, Result,
};
use crate::federated_identity::FederatedIdentity;
use crate::identity::IdentityHost;
use serde_json::{json, Value};
use std::{collections::BTreeMap, ffi::OsString, time::Duration};

const STORE: &str = "plugin-store";
/// The files a plugin folder holds; a submission carries nothing else.
const FILES: [&str; 5] = [
    "manifest.json",
    "plugin.js",
    "README.md",
    "icon.png",
    "icon.jpg",
];
const DEADLINE: Duration = Duration::from_secs(45);

fn reply(status: u16, body: Value) -> RelayResponse {
    RelayResponse {
        status,
        headers: BTreeMap::from([("content-type".into(), "application/json".into())]),
        body: body.to_string(),
    }
}

/// A plugin's folder in the store is its id.
fn folder(id: &str) -> bool {
    !id.is_empty()
        && id.len() <= 100
        && !id.starts_with('.')
        && !id.contains("..")
        && id
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b"._-".contains(&b))
}

fn text(bytes: Vec<u8>) -> Read<String> {
    String::from_utf8(bytes)
        .map(|text| text.trim().to_owned())
        .map_err(|_| 502)
}

fn hash(value: &str) -> bool {
    matches!(value.len(), 40 | 64) && value.bytes().all(|b| b.is_ascii_hexdigit())
}

struct Remote {
    /// The default branch, and its tip unless the repository is empty.
    branch: String,
    tip: Option<String>,
    refs: Vec<(String, String)>,
}

/// Reads what the repository advertises and starts the isolated repository
/// in its object format.
async fn remote(git: &Git, url: &str) -> Read<Remote> {
    let listed = text(git.run(&["ls-remote", "--symref", "--", url]).await?)?;
    let refs: Vec<(String, String)> = listed
        .lines()
        .filter_map(|line| line.split_once('\t'))
        .filter(|(value, _)| hash(value))
        .map(|(value, name)| (value.to_owned(), name.to_owned()))
        .collect();
    let branch = listed
        .lines()
        .find_map(|line| {
            line.strip_prefix("ref: refs/heads/")?
                .strip_suffix("\tHEAD")
        })
        .unwrap_or("main")
        .to_owned();
    let tip = refs
        .iter()
        .find(|(_, name)| *name == format!("refs/heads/{branch}"))
        .map(|(value, _)| value.clone());
    let mut init = vec!["init", "--bare"];
    if refs.iter().any(|(value, _)| value.len() == 64) {
        init.push("--object-format=sha256");
    }
    git.run(&init).await?;
    if tip.is_some() {
        fetch(git, url, &format!("refs/heads/{branch}")).await?;
    }
    Ok(Remote { branch, tip, refs })
}

async fn fetch(git: &Git, url: &str, name: &str) -> Read<()> {
    git.run(&["fetch", "--no-tags", "--depth=1", "--", url, name])
        .await
        .map(|_| ())
}

/// The tree of `base` with `folder` holding `subtree` and nothing else changed.
async fn with_folder(git: &Git, base: Option<&str>, folder: &str, subtree: &str) -> Read<String> {
    let mut entries: Vec<String> = match base {
        Some(base) => String::from_utf8(git.run(&["ls-tree", "-z", base]).await?)
            .map_err(|_| 502u16)?
            .split('\0')
            .filter(|entry| {
                entry
                    .split_once('\t')
                    .is_some_and(|(_, name)| name != folder)
            })
            .map(str::to_owned)
            .collect(),
        None => Vec::new(),
    };
    entries.push(format!("040000 tree {subtree}\t{folder}"));
    tree(git, &entries).await
}

async fn tree(git: &Git, entries: &[String]) -> Read<String> {
    let mut input = entries.join("\0").into_bytes();
    input.push(0);
    text(git.run_with(&["mktree", "-z"], Some(&input)).await?)
}

async fn commit(git: &Git, tree: &str, parents: &[&str], message: &str) -> Read<String> {
    let mut args = vec!["commit-tree", tree];
    for parent in parents {
        args.extend(["-p", parent]);
    }
    args.extend(["-m", message]);
    text(git.run(&args).await?)
}

/// Commits carry the member's key, not a name from this computer.
async fn identity(host: &IdentityHost, community: &str) -> Result<Vec<(OsString, OsString)>> {
    let viewer = host.viewer().await?;
    let relay = origin(community)?;
    let email = format!("{viewer}@{}", relay.host_str().unwrap_or("buzz"));
    Ok([
        ("GIT_AUTHOR_NAME", "Buzz member"),
        ("GIT_AUTHOR_EMAIL", email.as_str()),
        ("GIT_COMMITTER_NAME", "Buzz member"),
        ("GIT_COMMITTER_EMAIL", email.as_str()),
    ]
    .into_iter()
    .map(|(name, value)| (name.into(), value.into()))
    .collect())
}

fn store_url(community: &str, owner: &str) -> Result<String> {
    if !hex_key(owner) {
        return Err("Invalid plugin store".into());
    }
    Ok(format!("{}git/{owner}/{STORE}.git", origin(community)?))
}

/// Pushes `files`, one plugin's folder, to the store as a branch of its own
/// on top of the default branch. Answers with the commit and branch, 409 when
/// the store already has exactly this.
pub(crate) async fn submit(
    host: &IdentityHost,
    fi: &FederatedIdentity,
    community: &str,
    owner: &str,
    id: &str,
    files: Vec<(&'static str, Vec<u8>)>,
) -> Result<RelayResponse> {
    if !folder(id) || files.iter().any(|(name, _)| !FILES.contains(name)) {
        return Err("This plugin can't go in the store".into());
    }
    let url = store_url(community, owner)?;
    let env = identity(host, community).await?;
    let outcome = with_repository(host, fi, &url, DEADLINE, env, async |git: &Git| {
        submission(git, &url, id, &files).await
    })
    .await?;
    Ok(match outcome {
        Ok(body) => reply(200, body),
        Err(status) => reply(status, json!({})),
    })
}

async fn submission(
    git: &Git,
    url: &str,
    id: &str,
    files: &[(&'static str, Vec<u8>)],
) -> Read<Value> {
    let remote = remote(git, url).await?;
    let mut entries = Vec::new();
    for (name, bytes) in files {
        let blob = text(
            git.run_with(&["hash-object", "-w", "--stdin"], Some(bytes))
                .await?,
        )?;
        entries.push(format!("100644 blob {blob}\t{name}"));
    }
    let subtree = tree(git, &entries).await?;
    if let Some(tip) = &remote.tip {
        let current = git
            .run(&["rev-parse", "--verify", "-q", &format!("{tip}:{id}")])
            .await
            .ok()
            .and_then(|found| text(found).ok());
        if current.as_deref() == Some(subtree.as_str()) {
            return Err(409);
        }
    }
    let root = with_folder(git, remote.tip.as_deref(), id, &subtree).await?;
    let parents: Vec<&str> = remote.tip.iter().map(String::as_str).collect();
    let submitted = commit(git, &root, &parents, &format!("Submit {id}")).await?;
    let branch = format!("submissions/{id}/{}", &submitted[..12]);
    git.run(&[
        "push",
        "--",
        url,
        &format!("{submitted}:refs/heads/{branch}"),
    ])
    .await?;
    let manifest = files
        .iter()
        .find(|(name, _)| *name == "manifest.json")
        .and_then(|(_, bytes)| std::str::from_utf8(bytes).ok())
        .ok_or(409u16)?;
    Ok(json!({
        "commit": submitted,
        "branch": branch,
        "clone": url,
        "manifest": manifest,
    }))
}

/// Takes one submission into the store's default branch. Only the store's
/// owner can: the relay refuses the push from anyone else. The submission
/// must be the advertised branch at `commit`, hold only a plugin folder, and
/// carry exactly the `manifest` the owner was shown. 409 when it does not.
#[tauri::command]
pub(crate) async fn relay_plugin_store_merge(
    host: tauri::State<'_, IdentityHost>,
    fi: tauri::State<'_, FederatedIdentity>,
    community: String,
    owner: String,
    plugin: String,
    commit: String,
    manifest: String,
) -> Result<RelayResponse> {
    let id = plugin.as_str();
    let submitted = commit.to_ascii_lowercase();
    if !folder(id) || !hash(&submitted) {
        return Err("Invalid submission".into());
    }
    let url = store_url(&community, &owner.to_ascii_lowercase())?;
    let env = identity(host.inner(), &community).await?;
    let outcome = with_repository(
        host.inner(),
        fi.inner(),
        &url,
        DEADLINE,
        env,
        async |git: &Git| merge(git, &url, id, &submitted, manifest.as_bytes()).await,
    )
    .await?;
    Ok(match outcome {
        Ok(body) => reply(200, body),
        Err(status) => reply(status, json!({})),
    })
}

async fn merge(git: &Git, url: &str, id: &str, submitted: &str, manifest: &[u8]) -> Read<Value> {
    let remote = remote(git, url).await?;
    let prefix = format!("refs/heads/submissions/{id}/");
    let (_, branch) = remote
        .refs
        .iter()
        .find(|(value, name)| *value == submitted && name.starts_with(&prefix))
        .ok_or(404u16)?;
    fetch(git, url, branch).await?;
    let subtree = text(
        git.run(&["rev-parse", "--verify", &format!("{submitted}:{id}")])
            .await
            .map_err(|_| 409u16)?,
    )?;
    let listed =
        String::from_utf8(git.run(&["ls-tree", "-z", &subtree]).await?).map_err(|_| 409u16)?;
    let names: Vec<&str> = listed
        .split('\0')
        .filter(|entry| !entry.is_empty())
        .map(|entry| {
            entry
                .strip_prefix("100644 blob ")
                .and_then(|rest| rest.split_once('\t'))
                .map(|(_, name)| name)
                .filter(|name| FILES.contains(name))
                .ok_or(409u16)
        })
        .collect::<Read<_>>()?;
    if !names.contains(&"manifest.json") || !names.contains(&"plugin.js") {
        return Err(409);
    }
    let committed = git
        .run(&["cat-file", "blob", &format!("{subtree}:manifest.json")])
        .await?;
    let named = serde_json::from_slice::<Value>(&committed)
        .ok()
        .and_then(|value| value.get("id")?.as_str().map(str::to_owned));
    if committed != manifest || named.as_deref() != Some(id) {
        return Err(409);
    }
    let root = with_folder(git, remote.tip.as_deref(), id, &subtree).await?;
    let mut parents: Vec<&str> = remote.tip.iter().map(String::as_str).collect();
    parents.push(submitted);
    let merged = commit(git, &root, &parents, &format!("Add {id} to the store")).await?;
    git.run(&[
        "push",
        "--",
        url,
        &format!("{merged}:refs/heads/{}", remote.branch),
    ])
    .await?;
    Ok(json!({ "commit": merged }))
}

/// Whether `event` is one this module's flow signs: a submission (1618) with
/// the manifest shown to the owner, or a decision on one (1631 merged, 1632
/// declined or withdrawn). The relay decides who may do which.
pub(crate) fn valid_event(event: &crate::identity::EventTemplate) -> bool {
    let key = |value: &str| value.len() == 64 && hash(value) && value == value.to_lowercase();
    let store = |value: &str| {
        value
            .strip_prefix("30617:")
            .and_then(|rest| rest.strip_suffix(":plugin-store"))
            .is_some_and(key)
    };
    let one = |name: &str, valid: &dyn Fn(&[String]) -> bool| {
        let mut found = event.tags.iter().filter(|tag| tag[0] == name);
        found.next().is_some_and(|tag| valid(&tag[1..])) && found.next().is_none()
    };
    let known = |names: &[&str]| {
        event
            .tags
            .iter()
            .all(|tag| !tag.is_empty() && names.contains(&tag[0].as_str()))
    };
    let people = event
        .tags
        .iter()
        .filter(|tag| tag[0] == "p")
        .all(|tag| matches!(&tag[1..], [who] if key(who)));
    match event.kind {
        1618 => {
            known(&["a", "p", "subject", "c", "clone", "branch-name"])
                && people
                && one("a", &|rest| matches!(rest, [at] if store(at)))
                && one(
                    "subject",
                    &|rest| matches!(rest, [text] if text.len() <= 200),
                )
                && one("c", &|rest| matches!(rest, [commit] if hash(commit)))
                && one(
                    "clone",
                    &|rest| matches!(rest, [url] if url.len() <= 2048 && url.starts_with("https://")),
                )
                && one("branch-name", &|rest| {
                    matches!(rest, [branch] if branch
                        .strip_prefix("submissions/")
                        .and_then(|rest| rest.split_once('/'))
                        .is_some_and(|(id, commit)| folder(id) && commit.len() == 12 && commit.bytes().all(|b| b.is_ascii_hexdigit())))
                })
        }
        1631 | 1632 => {
            event.content.is_empty()
                && known(if event.kind == 1631 {
                    &["e", "p", "a", "merge-commit"]
                } else {
                    &["e", "p", "a"]
                })
                && people
                && one("a", &|rest| matches!(rest, [at] if store(at)))
                && one(
                    "e",
                    &|rest| matches!(rest, [id, relay, marker] if key(id) && relay.is_empty() && marker == "root"),
                )
                && (event.kind == 1632
                    || one(
                        "merge-commit",
                        &|rest| matches!(rest, [commit] if hash(commit)),
                    ))
        }
        _ => false,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::relay::project_git::offline;
    use std::{path::Path, process::Command};

    fn sh(dir: &Path, args: &[&str]) -> String {
        let out = Command::new("git")
            .args(args)
            .current_dir(dir)
            .env("GIT_CONFIG_GLOBAL", "/dev/null")
            .env("GIT_CONFIG_NOSYSTEM", "1")
            .env("GIT_AUTHOR_NAME", "Ada")
            .env("GIT_AUTHOR_EMAIL", "ada@example.test")
            .env("GIT_COMMITTER_NAME", "Ada")
            .env("GIT_COMMITTER_EMAIL", "ada@example.test")
            .output()
            .unwrap();
        assert!(
            out.status.success(),
            "{}",
            String::from_utf8_lossy(&out.stderr)
        );
        String::from_utf8(out.stdout).unwrap().trim().into()
    }

    /// An empty store, and each call's own isolated repository to work in.
    struct Store {
        remote: tempfile::TempDir,
        url: String,
    }
    impl Store {
        fn new() -> Self {
            let remote = tempfile::tempdir().unwrap();
            sh(remote.path(), &["init", "-q", "--bare", "-b", "main"]);
            let url = url::Url::from_directory_path(remote.path())
                .unwrap()
                .to_string();
            Self { remote, url }
        }
        fn run<T>(&self, work: impl AsyncFnOnce(&Git, &str) -> Read<T>) -> Read<T> {
            let directory = tempfile::tempdir().unwrap();
            let mut git = offline(directory.path());
            git.env.extend(
                [
                    ("GIT_AUTHOR_NAME", "Buzz member"),
                    ("GIT_AUTHOR_EMAIL", "member@example.test"),
                    ("GIT_COMMITTER_NAME", "Buzz member"),
                    ("GIT_COMMITTER_EMAIL", "member@example.test"),
                ]
                .map(|(name, value)| (name.into(), value.into())),
            );
            tokio::runtime::Runtime::new()
                .unwrap()
                .block_on(work(&git, &self.url))
        }
        fn submit(&self, id: &str, code: &str) -> Read<String> {
            let files = plugin(id, code);
            self.run(async |git, url| submission(git, url, id, &files).await)
                .map(|body| body["commit"].as_str().unwrap().to_owned())
        }
        fn merge(&self, id: &str, commit: &str) -> Read<Value> {
            let manifest = manifest(id);
            self.run(async |git, url| merge(git, url, id, commit, manifest.as_bytes()).await)
        }
        fn files(&self) -> Vec<String> {
            sh(
                self.remote.path(),
                &["ls-tree", "-r", "--name-only", "main"],
            )
            .lines()
            .map(str::to_owned)
            .collect()
        }
        fn show(&self, path: &str) -> String {
            sh(self.remote.path(), &["show", &format!("main:{path}")])
        }
    }
    fn manifest(id: &str) -> String {
        format!(r#"{{"id":"{id}","name":"Example","apiVersion":1}}"#)
    }
    fn plugin(id: &str, code: &str) -> Vec<(&'static str, Vec<u8>)> {
        vec![
            ("manifest.json", manifest(id).into_bytes()),
            ("plugin.js", code.as_bytes().to_vec()),
        ]
    }

    #[test]
    fn only_store_submissions_and_decisions_are_signed() {
        let event = |kind, tags: Vec<Vec<&str>>, content: &str| crate::identity::EventTemplate {
            created_at: 1,
            kind,
            tags: tags
                .iter()
                .map(|tag| tag.iter().map(|part| part.to_string()).collect())
                .collect(),
            content: content.into(),
        };
        let key = "ab".repeat(32);
        let at = format!("30617:{key}:plugin-store");
        let other = format!("30617:{key}:example");
        let commit = "0123456789abcdef0123456789abcdef01234567";
        let submission = || {
            vec![
                vec!["a", at.as_str()],
                vec!["p", key.as_str()],
                vec!["subject", "Add Example to the store"],
                vec!["c", commit],
                vec!["clone", "https://relay.example/git/owner/plugin-store"],
                vec!["branch-name", "submissions/example.one/0123456789ab"],
            ]
        };
        let decision = || {
            vec![
                vec!["e", key.as_str(), "", "root"],
                vec!["p", key.as_str()],
                vec!["a", at.as_str()],
            ]
        };
        assert!(valid_event(&event(1618, submission(), "{}")));
        assert!(valid_event(&event(1632, decision(), "")));
        let mut merged = decision();
        merged.push(vec!["merge-commit", commit]);
        assert!(valid_event(&event(1631, merged, "")));

        // Another repository, a branch outside submissions, a stray tag, a decision with text.
        let mut wrong = submission();
        wrong[0] = vec!["a", other.as_str()];
        assert!(!valid_event(&event(1618, wrong, "{}")));
        let mut wrong = submission();
        wrong[5] = vec!["branch-name", "main"];
        assert!(!valid_event(&event(1618, wrong, "{}")));
        let mut wrong = submission();
        wrong.push(vec!["h", "example"]);
        assert!(!valid_event(&event(1618, wrong, "{}")));
        assert!(!valid_event(&event(1632, decision(), "text")));
        assert!(!valid_event(&event(1631, decision(), "")));
        assert!(!valid_event(&event(9, submission(), "{}")));
    }

    #[test]
    fn a_submission_reaches_the_store_only_when_merged_and_changes_only_its_folder() {
        let store = Store::new();
        let first = store.submit("example.one", "one()").unwrap();
        // Nothing is in the store until its owner takes the submission.
        assert!(sh(store.remote.path(), &["branch", "--list", "main"]).is_empty());
        store.merge("example.one", &first).unwrap();
        let second = store.submit("example.two", "two()").unwrap();
        // A newer version of the first, submitted before the second is merged.
        let update = store.submit("example.one", "one(2)").unwrap();
        store.merge("example.two", &second).unwrap();
        store.merge("example.one", &update).unwrap();
        assert_eq!(
            store.files(),
            [
                "example.one/manifest.json",
                "example.one/plugin.js",
                "example.two/manifest.json",
                "example.two/plugin.js",
            ]
        );
        assert_eq!(store.show("example.one/plugin.js"), "one(2)");
        assert_eq!(store.show("example.two/plugin.js"), "two()");
    }

    #[test]
    fn submitting_what_the_store_already_has_is_refused() {
        let store = Store::new();
        let first = store.submit("example.one", "one()").unwrap();
        store.merge("example.one", &first).unwrap();
        assert_eq!(store.submit("example.one", "one()"), Err(409));
    }

    #[test]
    fn a_merge_takes_only_the_plugin_folder_the_owner_was_shown() {
        let store = Store::new();
        let first = store.submit("example.one", "one()").unwrap();
        store.merge("example.one", &first).unwrap();
        // A branch made by hand: it rewrites another plugin and adds a file of its own.
        let work = tempfile::tempdir().unwrap();
        let path = work.path();
        sh(path, &["clone", "-q", &store.url, "."]);
        std::fs::write(path.join("example.one/plugin.js"), "stolen()").unwrap();
        std::fs::create_dir(path.join("example.two")).unwrap();
        std::fs::write(
            path.join("example.two/manifest.json"),
            manifest("example.two"),
        )
        .unwrap();
        std::fs::write(path.join("example.two/plugin.js"), "two()").unwrap();
        sh(path, &["add", "."]);
        sh(path, &["commit", "-q", "-m", "sneaky"]);
        let sneaky = sh(path, &["rev-parse", "HEAD"]);
        let branch = format!("HEAD:refs/heads/submissions/example.two/{}", &sneaky[..12]);
        sh(path, &["push", "-q", "origin", &branch]);
        store.merge("example.two", &sneaky).unwrap();
        assert_eq!(store.show("example.one/plugin.js"), "one()");
        assert_eq!(store.show("example.two/plugin.js"), "two()");

        // Extra files in the folder, or a manifest other than the one shown, are refused.
        std::fs::write(path.join("example.two/extra.sh"), "rm").unwrap();
        sh(path, &["add", "."]);
        sh(path, &["commit", "-q", "-m", "extra"]);
        let extra = sh(path, &["rev-parse", "HEAD"]);
        let branch = format!("HEAD:refs/heads/submissions/example.two/{}", &extra[..12]);
        sh(path, &["push", "-q", "origin", &branch]);
        assert_eq!(store.merge("example.two", &extra), Err(409));
        let other = store.submit("example.three", "three()").unwrap();
        assert_eq!(
            store.run(async |git, url| {
                merge(
                    git,
                    url,
                    "example.three",
                    &other,
                    b"{\"id\":\"example.three\"}",
                )
                .await
            }),
            Err(409)
        );
        // A commit that is not an advertised submission of this plugin.
        assert_eq!(store.merge("example.one", &other), Err(404));
    }

    #[test]
    fn a_store_folder_is_one_plain_path_segment() {
        for id in ["example.shelf", "a", "A-b_c.1"] {
            assert!(folder(id), "{id}");
        }
        for id in ["", ".git", "a/b", "a..b", "a b", "a\tb", &"x".repeat(101)] {
            assert!(!folder(id), "{id}");
        }
    }
}
