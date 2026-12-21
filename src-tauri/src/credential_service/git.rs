//! One repo and one smart-HTTP service per derived credential.
use super::{digest, new_token, unix_now, Bound, CredentialService, Failure};
use crate::federated_identity::{assertion::Authorization, FederatedIdentity};
use crate::identity::{EventTemplate, IdentityHost};
use base64::engine::general_purpose::STANDARD;
use base64::Engine;
use buzz_git_carrier as git_carrier;
use serde_json::{json, Value};
use std::fs::{File, OpenOptions};
use std::io::Write;
use std::path::Path;
use std::sync::{Mutex, OnceLock, PoisonError};
use std::time::Duration;
use tokio::time::Instant;
use zeroize::Zeroizing;

pub(super) const SCOPE: &str = "git_scope";
pub(super) const AUTH: &str = "git_http_auth";
pub(super) const TOKEN_PREFIX: &str = "git_";
const LIFETIME: Duration = Duration::from_secs(10 * 60);
const MAX_LIVE_SCOPES: usize = 1024;
// The carrier requests evidence just before dispatching each Git HTTP request.
const DISPATCH_MARGIN: Duration = Duration::from_secs(5);
const HTTP_AUTH: u16 = 27235;
const TRACE_FILE: &str = "BUZZ_GIT_PROVIDER_TRACE";
const UPLOAD_PACK: &str = "git-upload-pack";

// Only completed NIP-11 reads are cached. Each proxy snapshots its choice so
// discovery and pack requests cannot switch proof forms mid-operation.
#[derive(Default)]
pub(super) struct Capabilities(
    Mutex<std::collections::HashMap<String, std::sync::Arc<tokio::sync::OnceCell<bool>>>>,
);

impl Capabilities {
    async fn exact(&self, origin: &str) -> bool {
        let cell = self
            .0
            .lock()
            .unwrap_or_else(PoisonError::into_inner)
            .entry(origin.to_owned())
            .or_default()
            .clone();
        cell.get_or_try_init(|| async {
            let info = crate::relay::relay_info(origin).await?;
            if !info.is_object() {
                return Err("Invalid relay information".to_owned());
            }
            Ok(info["supported_extensions"]
                .as_array()
                .is_some_and(|extensions| {
                    extensions
                        .iter()
                        .any(|entry| entry == "buzz-git-exact-proof")
                }))
        })
        .await
        .copied()
        .unwrap_or(false)
    }
}

struct NativeGitSigner {
    exact: bool,
    identity: IdentityHost,
    session: FederatedIdentity,
    trace: Trace,
    repository: url::Url,
    canonical_repo: String,
    lease: Authorization,
    viewer: String,
}

impl git_carrier::Signer for NativeGitSigner {
    async fn sign(&self, method: &str, url: &str) -> Result<git_carrier::Headers, String> {
        let identity = &self.identity;
        let session = &self.session;
        let ensure_current = || {
            session
                .authorization_session_current(&self.lease)
                .then_some(())
                .ok_or_else(|| "Repository authorization retired".to_owned())
        };
        ensure_current()?;
        let assertion = session
            .assertion_for_relay(identity, &self.repository)
            .await?;
        let url = if self.exact {
            url
        } else {
            &self.canonical_repo
        };
        let signed = sign_owner(identity, Proof { method, url })
            .await
            .map_err(|failure| failure.message)?;
        session.admit_authorization(identity, &assertion).await?;
        ensure_current()?;
        if identity.viewer().await? != self.viewer {
            return Err("Repository authorization retired".into());
        }
        let headers = signed_headers(&self.viewer, signed, assertion.header())
            .map_err(|failure| failure.message)?;
        self.trace
            .record_issuance(&self.canonical_repo, UPLOAD_PACK, &headers.event_id)
            .map_err(|failure| failure.message)?;
        Ok(git_carrier::Headers {
            authorization: headers.authorization,
            federated_identity: headers.federated_identity,
        })
    }
}

#[derive(Clone)]
pub(super) struct Scope {
    pub(super) parent: [u8; 32],
    repo: String,
    service: String,
    expires: Instant,
}

impl Scope {
    pub(super) fn current(&self) -> Result<(), Failure> {
        if self.expires <= Instant::now() {
            return Err(Failure::revoked());
        }
        Ok(())
    }

    pub(super) fn proof<'a>(&self, params: &'a [String]) -> Result<Proof<'a>, Failure> {
        let [method, url] = params else {
            return Err(Failure::new(
                "invalid_request",
                "Expected method and Git URL",
            ));
        };
        let suffix = url
            .strip_prefix(&self.repo)
            .map(|suffix| suffix.strip_prefix(".git").unwrap_or(suffix));
        let expected = match method.as_str() {
            "GET" => format!("/info/refs?service={}", self.service),
            "POST" => format!("/{}", self.service),
            _ => return Err(outside_scope()),
        };
        if suffix != Some(expected.as_str()) {
            return Err(outside_scope());
        }
        Ok(Proof { method, url })
    }
}

fn outside_scope() -> Failure {
    Failure::new("denied", "Request is outside this Git scope")
}

pub(super) struct Proof<'a> {
    method: &'a str,
    url: &'a str,
}

impl Proof<'_> {
    fn tags(&self) -> Vec<Vec<String>> {
        vec![
            vec!["u".into(), self.url.into()],
            vec!["method".into(), self.method.into()],
            // Two requests to the same RPC in one second still get distinct proofs.
            vec!["nonce".into(), uuid::Uuid::new_v4().to_string()],
        ]
    }
}

impl CredentialService {
    pub(crate) async fn exact_git_proofs(&self, origin: &str) -> bool {
        self.0.git_capabilities.exact(origin).await
    }

    pub(crate) async fn native_git_read(
        &self,
        repository: url::Url,
        lease: Authorization,
    ) -> Result<git_carrier::Proxy, String> {
        let (scope, signer) = self.native_git_signer(repository, lease).await?;
        git_carrier::start(scope, signer).await
    }

    async fn native_git_signer(
        &self,
        repository: url::Url,
        lease: Authorization,
    ) -> Result<(git_carrier::Scope, NativeGitSigner), String> {
        let identity = &self.0.identity;
        let viewer = identity.viewer().await?;
        self.0.session.admit_authorization(identity, &lease).await?;
        let scope = git_carrier::Scope::parse(repository.as_str(), UPLOAD_PACK)?;
        let signer = NativeGitSigner {
            exact: self.exact_git_proofs(&scope.origin).await,
            identity: identity.clone(),
            session: self.0.session.clone(),
            trace: self.0.git_trace.clone(),
            canonical_repo: format!("{}{}", scope.origin, scope.repo_path),
            repository,
            lease,
            viewer,
        };
        Ok((scope, signer))
    }

    pub(super) fn issue_git_scope(
        &self,
        parent: [u8; 32],
        relay: &str,
        params: &[String],
    ) -> Result<String, Failure> {
        let [repository, service] = params else {
            return Err(Failure::new(
                "invalid_request",
                "Expected a Git repository URL and service",
            ));
        };
        if !matches!(service.as_str(), "git-upload-pack" | "git-receive-pack") {
            return Err(Failure::new("invalid_request", "Unknown Git service"));
        }
        let community = relay.replacen("wss://", "https://", 1);
        let repo = crate::relay::git_repository(&community, repository)
            .map_err(|error| Failure::new("denied", &error))?;
        let repo = repo.as_str().strip_suffix(".git").unwrap_or(repo.as_str());
        if repo.ends_with(".git") {
            return Err(Failure::new("denied", "Invalid Git repository name"));
        }
        let url =
            self.0.endpoint.get().ok_or_else(|| {
                Failure::unavailable("Git credential service is unavailable".into())
            })?;
        let token = Zeroizing::new(format!(
            "{TOKEN_PREFIX}{}",
            new_token().map_err(Failure::unavailable)?.as_str()
        ));
        let now = Instant::now();
        let mut scopes = self
            .0
            .git_scopes
            .lock()
            .unwrap_or_else(PoisonError::into_inner);
        scopes.retain(|_, scope| scope.expires > now);
        if scopes.len() >= MAX_LIVE_SCOPES {
            return Err(Failure::unavailable(
                "Too many active Git credentials".into(),
            ));
        }
        scopes.insert(
            digest(&token),
            Scope {
                parent,
                repo: repo.into(),
                service: service.clone(),
                expires: now + LIFETIME,
            },
        );
        Ok(json!({ "url": url, "token": token.as_str(), "repo_url": repo }).to_string())
    }

    pub(super) fn git_scope(&self, token: &[u8; 32]) -> Result<Scope, Failure> {
        let scope = self
            .0
            .git_scopes
            .lock()
            .unwrap_or_else(PoisonError::into_inner)
            .get(token)
            .cloned()
            .ok_or_else(Failure::revoked)?;
        scope.current()?;
        Ok(scope)
    }

    pub(super) async fn agent_git_proof(
        &self,
        caller: &Bound,
        proof: Proof<'_>,
    ) -> Result<Headers, Failure> {
        let (agent, key, admission) = self
            .0
            .agents
            .signer_at(
                caller.pubkey.clone(),
                caller.relay.clone(),
                caller.incarnation,
                DISPATCH_MARGIN,
            )
            .await
            .map_err(Failure::unavailable)?;
        let mut tags = proof.tags();
        let auth = serde_json::from_str::<Vec<String>>(&agent.auth)
            .map_err(|_| Failure::unavailable("Invalid owner authorization".into()))?;
        tags.push(auth);
        let signed = agent
            .sign_built(&key, HTTP_AUTH, String::new(), tags, unix_now()?)
            .map_err(Failure::unavailable)?;
        admission.dispatch().map_err(Failure::unavailable)?;
        self.provider_headers(&caller.relay, &caller.pubkey, signed, admission.header())
    }

    pub(super) async fn owner_git_proof(
        &self,
        relay: &str,
        pubkey: &str,
        proof: Proof<'_>,
    ) -> Result<Headers, Failure> {
        let identity = &self.0.identity;
        let session = &self.0.session;
        let relay_url = url::Url::parse(relay)
            .map_err(|_| Failure::unavailable("Invalid paired relay".into()))?;
        let admission = session
            .assertion_for_relay(identity, &relay_url)
            .await
            .map_err(Failure::unavailable)?;
        let signed = sign_owner(identity, proof).await?;
        session
            .admit_authorization(identity, &admission)
            .await
            .map_err(Failure::unavailable)?;
        self.provider_headers(relay, pubkey, signed, admission.header())
    }

    fn provider_headers(
        &self,
        relay: &str,
        pubkey: &str,
        signed: Value,
        assertion: Option<&str>,
    ) -> Result<Headers, Failure> {
        if assertion.is_none() {
            let server = self
                .0
                .session
                .server_for(relay)
                .map_err(Failure::unavailable)?;
            let configured = server
                .config()
                .map(|config| config.matches_relay(relay))
                .transpose()
                .map_err(Failure::unavailable)?
                .unwrap_or(false);
            if configured {
                return Err(Failure::unavailable(
                    "Git sign-in requires federated identity evidence".into(),
                ));
            }
        }
        signed_headers(pubkey, signed, assertion)
    }
}

async fn sign_owner(identity: &IdentityHost, proof: Proof<'_>) -> Result<Value, Failure> {
    identity
        .sign(EventTemplate {
            kind: HTTP_AUTH,
            created_at: unix_now()?,
            content: String::new(),
            tags: proof.tags(),
        })
        .await
        .map_err(Failure::unavailable)
}

pub(super) struct Headers {
    pub(super) event_id: String,
    authorization: String,
    federated_identity: String,
}

impl Headers {
    pub(super) fn encode(self) -> String {
        json!({
            "authorization": self.authorization,
            "federated_identity": self.federated_identity,
        })
        .to_string()
    }
}

fn signed_headers(pubkey: &str, event: Value, assertion: Option<&str>) -> Result<Headers, Failure> {
    if event["pubkey"].as_str() != Some(pubkey) {
        return Err(Failure::revoked());
    }
    let id = event["id"]
        .as_str()
        .ok_or_else(|| Failure::unavailable("Missing Git proof ID".into()))?;
    Ok(Headers {
        event_id: id.into(),
        authorization: format!("Nostr {}", STANDARD.encode(event.to_string())),
        federated_identity: assertion.unwrap_or_default().into(),
    })
}

/// Optional conformance capture. Its destination is fixed by the app's
/// launcher, and creating a new private file avoids mixing separate runs.
#[derive(Clone, Default)]
pub(super) struct Trace(std::sync::Arc<OnceLock<Result<Option<Mutex<File>>, std::io::Error>>>);

impl Trace {
    pub(super) fn record(&self, scope: &Scope, event_id: &str) -> Result<(), Failure> {
        self.record_issuance(&scope.repo, &scope.service, event_id)
    }

    fn record_issuance(&self, repo: &str, service: &str, event_id: &str) -> Result<(), Failure> {
        let failed =
            || Failure::unavailable("Could not write Git provider conformance trace".into());
        let file = self
            .0
            .get_or_init(|| {
                std::env::var_os(TRACE_FILE)
                    .filter(|path| !path.is_empty())
                    .map(|path| trace_file(Path::new(&path)))
                    .transpose()
            })
            .as_ref()
            .map_err(|_| failed())?;
        if let Some(file) = file {
            let record = json!({
                "action": "issued",
                "event_id": event_id,
                "scope_repo": repo,
                "scope_op": service,
            });
            let mut file = file.lock().map_err(|_| failed())?;
            writeln!(file, "{record}").map_err(|_| failed())?;
        }
        Ok(())
    }

    #[cfg(all(test, not(windows)))]
    pub(super) fn capture(&self, path: &Path) {
        self.0.set(Ok(Some(trace_file(path).unwrap()))).unwrap();
    }
}

fn trace_file(path: &Path) -> std::io::Result<Mutex<File>> {
    let mut options = OpenOptions::new();
    options.write(true).create_new(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.mode(0o600);
    }
    options.open(path).map(Mutex::new)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::federated_identity::testing::{community, reply, trusted_root};
    use buzz_git_carrier::Signer;

    #[tokio::test]
    async fn legacy_capability_is_cached() {
        let community = community(false).await;
        let server = community.serve(vec![reply("200 OK", "{}")]);
        let capabilities = Capabilities::default();
        let origin = community.origin.origin().ascii_serialization();
        assert!(!capabilities.exact(&origin).await);
        assert!(
            !tokio::time::timeout(Duration::from_secs(1), capabilities.exact(&origin))
                .await
                .unwrap()
        );
        assert_eq!(server.heads().await.len(), 1);
    }

    #[tokio::test]
    async fn native_signer_binds_each_request_with_or_without_fi() {
        for required in [true, false] {
            let community = community(required).await;
            use super::super::tests::{fixture_signed_in, service_over};
            let fixture = fixture_signed_in(community.fi.clone());
            let service = service_over(
                &fixture.host,
                &community.fi,
                &fixture.keychain,
                &fixture.notices,
                community.host.clone(),
            );
            let advertisement = reply("200 OK", "000eversion 2\n000cls-refs\n0000").replace(
                "application/json",
                "application/x-git-upload-pack-advertisement",
            );
            let refs = reply("200 OK", "0000")
                .replace("application/json", "application/x-git-upload-pack-result");
            let server = community.serve(vec![
                reply("503 Unavailable", "{}"),
                advertisement.clone(),
                refs.clone(),
                reply(
                    "200 OK",
                    r#"{"supported_extensions":["buzz-git-exact-proof"]}"#,
                ),
                advertisement,
                refs,
                reply("403 Forbidden", "{}"),
            ]);
            let repository = community
                .origin
                .join(&format!("/git/{}/repo", "a".repeat(64)))
                .unwrap();

            for operation in 0..3 {
                let lease = community
                    .fi
                    .assertion_for_relay(&community.host, &repository)
                    .await
                    .unwrap();
                let (scope, signer) = service
                    .native_git_signer(repository.clone(), lease)
                    .await
                    .unwrap();
                let rpc = format!("{repository}/git-upload-pack");
                let mut previous = None;
                for _ in 0..2 {
                    let headers = signer.sign("POST", &rpc).await.unwrap();
                    let event = proof_event(&headers.authorization);
                    let tags = event["tags"].as_array().unwrap();
                    let expected = if operation == 0 {
                        repository.as_str()
                    } else {
                        &rpc
                    };
                    assert!(tags.contains(&json!(["u", expected])));
                    assert!(tags.contains(&json!(["method", "POST"])));
                    assert_ne!(
                        previous.replace(event["id"].clone()).as_ref(),
                        Some(&event["id"])
                    );
                }

                let proxy = git_carrier::start_trusting(scope, signer, Some(trusted_root()))
                    .await
                    .unwrap();
                let config = proxy.git_config();
                let mut git = tokio::process::Command::new("git");
                let forward = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
                let address = format!("http://{}", forward.local_addr().unwrap());
                git.current_dir(fixture._dir.path())
                    .env("http_proxy", &address)
                    .env_remove("no_proxy")
                    .env_remove("NO_PROXY")
                    .env("GIT_TRACE_CURL", "1")
                    .env("GIT_CURL_VERBOSE", "1")
                    .args([
                        "-c",
                        "protocol.version=2",
                        "-c",
                        &format!("remote.origin.proxy={address}"),
                        "-c",
                        &format!("remote.origin.url={}", proxy.local_url()),
                        "ls-remote",
                        "--",
                        "origin",
                    ])
                    .env("GIT_CONFIG_NOSYSTEM", "1")
                    .env("GIT_CONFIG_GLOBAL", "/dev/null")
                    .env("GIT_TERMINAL_PROMPT", "0")
                    .env_remove("GIT_CONFIG_PARAMETERS")
                    .env("GIT_CONFIG_COUNT", config.len().to_string())
                    .kill_on_drop(true);
                for (index, (key, value)) in config.into_iter().enumerate() {
                    git.env(format!("GIT_CONFIG_KEY_{index}"), key)
                        .env(format!("GIT_CONFIG_VALUE_{index}"), value);
                }
                proxy.protect_git_child(git.as_std_mut());
                let output = tokio::select! {
                    biased;
                    _ = forward.accept() => panic!("Git contacted the forward proxy"),
                    result = tokio::time::timeout(Duration::from_secs(10), git.output()) => result.unwrap().unwrap(),
                };
                assert!(!String::from_utf8_lossy(&output.stderr).contains("=> Send header"));
                assert_eq!(
                    output.status.success(),
                    operation < 2,
                    "{}",
                    String::from_utf8_lossy(&output.stderr)
                );
            }
            let heads = server.heads().await;
            assert_eq!(heads.len(), 7);
            for (index, head) in heads.iter().enumerate() {
                if matches!(index, 0 | 3) {
                    assert!(head.starts_with("GET / "));
                    continue;
                }
                community.assert_carried(head);
                let authorization = head
                    .lines()
                    .filter_map(|line| line.split_once(':'))
                    .find(|(key, _)| key.eq_ignore_ascii_case("authorization"))
                    .unwrap()
                    .1
                    .trim();
                let event = proof_event(authorization);
                let tags = event["tags"].as_array().unwrap();
                let (method, path) = if matches!(index, 2 | 5) {
                    ("POST", "/git-upload-pack")
                } else {
                    ("GET", "/info/refs?service=git-upload-pack")
                };
                assert!(head.starts_with(&format!("{method} {}{path} ", repository.path())));
                let expected = if index < 3 {
                    repository.to_string()
                } else {
                    format!("{repository}{path}")
                };
                assert!(tags.contains(&json!(["u", expected])));
                assert!(tags.contains(&json!(["method", method])));
            }
        }
    }

    fn proof_event(authorization: &str) -> Value {
        let event = STANDARD
            .decode(authorization.strip_prefix("Nostr ").unwrap())
            .unwrap();
        serde_json::from_slice(&event).unwrap()
    }
}
