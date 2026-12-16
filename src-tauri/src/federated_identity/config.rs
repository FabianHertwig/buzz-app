//! Nonsecret, native-authoritative deployment descriptor. Also compiled by build.rs.
use serde::{Deserialize, Serialize};
use url::{Host, Url};

#[derive(Clone, Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct Config {
    pub(crate) version: u8,
    pub(crate) id: String,
    pub(crate) identity_origin: String,
    pub(crate) community_hosts: Vec<String>,
    pub(crate) adapter_base: String,
    pub(crate) api_base_path: String,
    /// When the app asks for sign-in. Presentation policy, not identity: it is
    /// left out of the session fingerprint, so changing it keeps saved sessions.
    #[serde(default, skip_serializing_if = "SignIn::is_on_demand")]
    pub(crate) sign_in: SignIn,
    /// The organization's display name for sign-in copy, such as "Block".
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub(crate) organization: Option<String>,
    /// Explicit native key policy. Software is a weaker, opt-in mode; absence keeps the legacy protocol.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub(crate) dpop: Option<DpopMode>,
}

#[derive(Clone, Copy, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "kebab-case")]
pub(crate) enum DpopMode {
    SecureEnclave,
    Software,
}

#[derive(Clone, Copy, Default, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "kebab-case")]
pub(crate) enum SignIn {
    /// Only when a protected community refuses the viewer, or from Settings.
    #[default]
    OnDemand,
    /// Before the app opens, and again whenever the session ends.
    AtLaunch,
}
impl SignIn {
    fn is_on_demand(&self) -> bool {
        *self == Self::OnDemand
    }
}

const INVALID: &str = "Invalid BUZZ_BUILD_FEDERATED_IDENTITY_CONFIG";

/// The sign-in server every build trusts unless it opts out: Builderlab for
/// the public hosted communities. Shaped like the descriptors that builds add.
#[allow(dead_code)] // Compiled in by build.rs.
/// Only native reads it; `BUILT_IN_BUILDERLAB` in vite.config.ts repeats its
/// origin.
pub(crate) const BUILT_IN: &str =
    include_str!("../../../src/features/federated-identity/built-in-server.json");

/// A build's pinned development viewer (`BUZZ_DEV_VIEWER`), kept only for a
/// `tauri dev` run, which serves the development broker. Tauri marks that run
/// by building without `custom-protocol` (`DEP_TAURI_DEV`); a packaged build,
/// debug or release, keeps NIP-FI whatever its pin.
#[allow(dead_code)] // Called by build.rs.
pub(crate) fn dev_viewer(viewer: Option<String>, tauri_dev: Option<&str>) -> Option<String> {
    viewer.filter(|_| tauri_dev == Some("true"))
}

/// The most servers a build trusts, the built-in one included.
const MAX_SERVERS: usize = 16;

/// The compiled list of trusted sign-in servers, from the build's
/// `BUZZ_BUILD_FEDERATED_IDENTITY_CONFIG` (`added`) and `BUZZ_BUILDERLAB_URL`.
/// Unset: the built-in server only. Empty: none. A descriptor or a list of
/// them: those servers, then the built-in one. A Builderlab URL for another
/// deployment turns the built-in server off when nothing is added, so that
/// build has no first-run Builderlab sign-in, and none at all outside live
/// development. The first server is the build's Builderlab, used by the
/// Builderlab plugin. A development build with a pinned viewer (`dev_viewer`)
/// and nothing added keeps the development broker's Builderlab sign-in for the
/// Builderlab plugin, as before the built-in server; first run never uses it.
#[allow(dead_code)] // Called by build.rs.
pub(crate) fn compiled(
    added: Option<&str>,
    builderlab_url: Option<&str>,
    dev_viewer: Option<&str>,
) -> Result<Vec<Config>, String> {
    let built_in = Config::parse(BUILT_IN)?;
    let servers = match added {
        Some("") => return Ok(Vec::new()),
        Some(raw) => {
            let mut servers = Config::parse_list(raw)?;
            // The built-in server joins them, within the runtime list's limit.
            if servers.len() == MAX_SERVERS {
                return Err(INVALID.into());
            }
            servers.push(built_in);
            servers
        }
        None if dev_viewer.is_some_and(|viewer| !viewer.trim().is_empty()) => return Ok(Vec::new()),
        None if builderlab_url.is_none_or(is_built_in_builderlab) => vec![built_in],
        None => return Ok(Vec::new()),
    };
    distinct(&servers)?;
    Ok(servers)
}

/// Whether a Builderlab build URL names the built-in server's deployment.
#[allow(dead_code)]
fn is_built_in_builderlab(raw: &str) -> bool {
    Url::parse(raw).is_ok_and(|url| {
        url.origin().ascii_serialization() == "https://app.builderlab.xyz"
            && url.path().trim_end_matches('/').is_empty()
            && url.query().is_none()
            && url.fragment().is_none()
    })
}

/// Each community has at most one server: no two share an id, a host
/// pattern, or a host that another's wildcard covers.
fn distinct(servers: &[Config]) -> Result<(), String> {
    for (index, server) in servers.iter().enumerate() {
        for other in &servers[index + 1..] {
            if server.id == other.id
                || server.community_hosts.iter().any(|host| {
                    other.community_hosts.contains(host)
                        || covers(&other.community_hosts, host)
                        || other
                            .community_hosts
                            .iter()
                            .any(|theirs| covers(&server.community_hosts, theirs))
                })
            {
                return Err(INVALID.into());
            }
        }
    }
    Ok(())
}

/// Whether a one-label wildcard in `patterns` matches the exact `host`.
fn covers(patterns: &[String], host: &str) -> bool {
    !host.starts_with("*.")
        && patterns.iter().any(|pattern| {
            pattern.strip_prefix("*.").is_some_and(|suffix| {
                host.strip_suffix(suffix)
                    .and_then(|prefix| prefix.strip_suffix('.'))
                    .is_some_and(|label| !label.is_empty() && !label.contains(['.', ':']))
            })
        })
}

impl Config {
    pub(crate) fn parse(raw: &str) -> Result<Self, String> {
        if raw.len() > 8192 {
            return Err(INVALID.into());
        }
        let mut config: Self = serde_json::from_str(raw).map_err(|_| INVALID)?;
        if config.version != 1
            || config.id.is_empty()
            || config.id.len() > 64
            || !config
                .id
                .bytes()
                .all(|b| b.is_ascii_alphanumeric() || b == b'-')
            || config.community_hosts.len() > 128
            || config.organization.as_ref().is_some_and(|name| {
                name.trim() != name
                    || name.is_empty()
                    || name.chars().count() > 64
                    || name.chars().any(|c| c.is_control() || is_format(c))
            })
        {
            return Err(INVALID.into());
        }
        let origin = secure_url(&config.identity_origin)?;
        if origin.path() != "/" {
            return Err(INVALID.into());
        }
        let base = secure_url(&config.adapter_base)?;
        if base.origin() != origin.origin()
            || !canonical_path(base.path())
            || !canonical_path(&config.api_base_path)
            || !config.api_base_path.ends_with('/')
            // A bound proof names the URL it signs, and the issuer compares it
            // with its public URL: the adapter's routes and the API's (sign-out,
            // forwarded calls) must share one base, or a proof fails silently.
            || (config.dpop.is_some()
                && format!("{}/", base.path().trim_end_matches('/')) != config.api_base_path)
        {
            return Err(INVALID.into());
        }
        config.identity_origin = origin.origin().ascii_serialization();
        config.adapter_base = base.as_str().trim_end_matches('/').to_owned();
        let mut hosts = Vec::new();
        for entry in &config.community_hosts {
            let (wildcard, host) = entry
                .strip_prefix("*.")
                .map_or((false, entry.as_str()), |host| (true, host));
            if host.is_empty() || host.contains(['*', '/', '@', '?', '#', '\\', '%']) {
                return Err(INVALID.into());
            }
            let url = secure_url(&format!("https://{host}"))?;
            if wildcard && (!matches!(url.host(), Some(Host::Domain(_))) || url.port().is_some()) {
                return Err(INVALID.into());
            }
            let authority = url.origin().ascii_serialization()[8..].to_owned();
            let normalized = if wildcard {
                format!("*.{authority}")
            } else {
                authority
            };
            if hosts.contains(&normalized) {
                return Err(INVALID.into());
            }
            hosts.push(normalized);
        }
        config.community_hosts = hosts;
        Ok(config)
    }

    /// One descriptor, or a JSON list of them.
    pub(crate) fn parse_list(raw: &str) -> Result<Vec<Self>, String> {
        if !raw.trim_start().starts_with('[') {
            return Ok(vec![Self::parse(raw)?]);
        }
        let entries: Vec<serde_json::Value> = serde_json::from_str(raw).map_err(|_| INVALID)?;
        if entries.is_empty() || entries.len() > MAX_SERVERS {
            return Err(INVALID.into());
        }
        let servers = entries
            .iter()
            .map(|entry| Self::parse(&entry.to_string()))
            .collect::<Result<Vec<_>, _>>()?;
        distinct(&servers)?;
        Ok(servers)
    }

    /// Whether this is the built-in server, which Builderlab customers'
    /// servers (`customers::builderlab_customer`) come with.
    #[allow(dead_code)] // Called by the app, not build.rs.
    pub(crate) fn is_built_in(&self) -> bool {
        Self::parse(BUILT_IN).is_ok_and(|built_in| {
            serde_json::to_value(built_in.identity()).ok()
                == serde_json::to_value(self.identity()).ok()
        })
    }

    /// The authority identity for saved sessions, independent of presentation and credential mode.
    pub(crate) fn identity(&self) -> Self {
        Self {
            sign_in: SignIn::OnDemand,
            organization: None,
            dpop: None,
            ..self.clone()
        }
    }

    pub(crate) fn endpoint(&self, suffix: &str) -> Url {
        // Only module-owned fixed suffixes reach this method; a leading slash
        // must append to, rather than replace, the deployment's adapter prefix.
        Url::parse(&format!("{}{suffix}", self.adapter_base)).expect("validated adapter endpoint")
    }

    pub(crate) fn matches_relay(&self, relay: &str) -> Result<bool, String> {
        let relay = Url::parse(&canonical_relay(relay)?).map_err(|_| INVALID)?;
        let authority = relay.origin().ascii_serialization()[6..].to_owned();
        Ok(self.community_hosts.iter().any(|entry| {
            if let Some(suffix) = entry.strip_prefix("*.") {
                relay.port().is_none()
                    && relay.host_str().is_some_and(|host| {
                        host.strip_suffix(suffix)
                            .and_then(|prefix| prefix.strip_suffix('.'))
                            .is_some_and(|label| !label.is_empty() && !label.contains('.'))
                    })
            } else {
                *entry == authority
            }
        }))
    }
}

fn secure_url(raw: &str) -> Result<Url, String> {
    if raw.len() > 2048
        || raw.chars().any(|c| c.is_whitespace() || c == '\\')
        || raw.contains('%')
        || raw.contains('@')
    {
        return Err(INVALID.into());
    }
    let url = Url::parse(raw).map_err(|_| INVALID)?;
    if url.scheme() != "https"
        || url.host_str().is_none()
        || !url.username().is_empty()
        || url.password().is_some()
        || url.query().is_some()
        || url.fragment().is_some()
        || url.host_str().is_some_and(|host| host.ends_with('.'))
        || !canonical_path(url.path())
    {
        return Err(INVALID.into());
    }
    // The URL parser resolves dot segments; reject them before parsing too.
    if raw.split('/').any(|segment| matches!(segment, "." | "..")) {
        return Err(INVALID.into());
    }
    Ok(url)
}

pub(crate) fn canonical_path(path: &str) -> bool {
    path.starts_with('/')
        && !path.starts_with("//")
        && !path.contains("//")
        && !path.contains(['\\', '%', '?', '#'])
        && !path.chars().any(|c| c.is_whitespace() || c.is_control())
        && !path.split('/').any(|segment| matches!(segment, "." | ".."))
}

pub(crate) fn canonical_relay(raw: &str) -> Result<String, String> {
    let (scheme, authority) = raw
        .split_once("://")
        .ok_or("Federated relays require a secure root origin")?;
    if !scheme.eq_ignore_ascii_case("wss") && !scheme.eq_ignore_ascii_case("https") {
        return Err("Federated relays require a secure root origin".into());
    }
    let secure = format!("https://{authority}");
    let url = secure_url(&secure)?;
    if url.path() != "/" || url.port() == Some(80) {
        return Err("Federated relays require a secure root origin".into());
    }
    Ok(format!(
        "wss://{}",
        &url.origin().ascii_serialization()[8..]
    ))
}

/// Invisible characters that reorder or hide text, such as bidi overrides.
fn is_format(c: char) -> bool {
    matches!(c, '\u{00ad}' | '\u{061c}' | '\u{200b}'..='\u{200f}' | '\u{202a}'..='\u{202e}' | '\u{2060}'..='\u{2069}' | '\u{feff}')
}

#[cfg(test)]
mod tests {
    use super::*;

    fn descriptor() -> serde_json::Value {
        serde_json::json!({"version":1,"id":"example","identityOrigin":"https://identity.example",
            "adapterBase":"https://identity.example/nip-fa/","apiBasePath":"/api/goose/",
            "communityHosts":["*.communities.example","custom.example:8443"]})
    }

    #[test]
    fn deployment_prefix_and_exact_one_label_routing() {
        let config = Config::parse(&descriptor().to_string()).unwrap();
        assert_eq!(
            config.endpoint("/v1/login/start").as_str(),
            "https://identity.example/nip-fa/v1/login/start"
        );
        for relay in [
            "wss://ONE.communities.example:443/",
            "https://custom.example:8443",
        ] {
            assert!(config.matches_relay(relay).unwrap(), "{relay}");
        }
        for relay in [
            "wss://communities.example",
            "wss://a.b.communities.example",
            "wss://a.communities.example:8443",
            "wss://custom.example",
            "wss://evilcommunities.example",
        ] {
            assert!(!config.matches_relay(relay).unwrap(), "{relay}");
        }
    }

    /// The cases the front end's `coversCommunity` and `isBuiltInBuilderlab`
    /// also run (community-hosts.test.ts).
    #[test]
    fn shared_fixtures_match_the_front_end() {
        let fixtures: serde_json::Value = serde_json::from_str(include_str!(
            "../../../src/features/federated-identity/community-hosts.fixtures.json"
        ))
        .unwrap();
        for case in fixtures["communities"].as_array().unwrap() {
            let mut descriptor = descriptor();
            descriptor["communityHosts"] = case["hosts"].clone();
            let config = Config::parse(&descriptor.to_string()).unwrap();
            let relay = case["relay"].as_str().unwrap();
            assert_eq!(
                config.matches_relay(relay).unwrap_or(false),
                case["covered"].as_bool().unwrap(),
                "{relay}"
            );
        }
        for case in fixtures["builtInBuilderlab"].as_array().unwrap() {
            let url = case["url"].as_str().unwrap();
            assert_eq!(
                is_built_in_builderlab(url),
                case["builtIn"].as_bool().unwrap(),
                "{url}"
            );
        }
    }

    const BB_ACME: &str = r#"{"version":1,"id":"bb-acme","identityOrigin":"https://acme.builderlab.xyz","communityHosts":["buzz.acme.builderlab.xyz"],"adapterBase":"https://acme.builderlab.xyz/api/goose","apiBasePath":"/api/goose/","signIn":"at-launch","organization":"Acme"}"#;

    fn ids(servers: &[Config]) -> Vec<&str> {
        servers.iter().map(|server| server.id.as_str()).collect()
    }

    #[test]
    fn a_build_without_configuration_trusts_the_built_in_server() {
        let servers = compiled(None, None, None).unwrap();
        assert_eq!(ids(&servers), ["bb-public"]);
        let built_in = &servers[0];
        assert_eq!(built_in.identity_origin, "https://app.builderlab.xyz");
        assert_eq!(
            built_in.endpoint("/v1/login/start").as_str(),
            "https://app.builderlab.xyz/api/goose/v1/login/start"
        );
        assert!(built_in.sign_in == SignIn::OnDemand);
        for relay in [
            "wss://team.communities.buzz.xyz",
            "wss://communities.buzz.xyz",
        ] {
            assert!(built_in.matches_relay(relay).unwrap(), "{relay}");
        }
        assert!(!built_in
            .matches_relay("wss://buzz.acme.builderlab.xyz")
            .unwrap());
        // The default Builderlab URL, however written, keeps it.
        for url in ["https://app.builderlab.xyz", "https://app.builderlab.xyz/"] {
            assert_eq!(
                ids(&compiled(None, Some(url), None).unwrap()),
                ["bb-public"]
            );
        }
    }

    #[test]
    fn an_empty_value_or_another_builderlab_opts_out() {
        assert!(compiled(Some(""), None, None).unwrap().is_empty());
        // Only a `tauri dev` run keeps the pin; packaged builds drop it.
        let pin = || Some("npub1viewer".to_owned());
        assert_eq!(dev_viewer(pin(), Some("true")), pin());
        assert_eq!(dev_viewer(pin(), Some("false")), None);
        assert_eq!(dev_viewer(pin(), None), None);
        // A pinned development viewer keeps the development broker's sign-in,
        // unless the build adds a server.
        assert!(compiled(None, None, Some("npub1viewer"))
            .unwrap()
            .is_empty());
        assert_eq!(
            ids(&compiled(None, None, Some(" ")).unwrap()),
            ["bb-public"]
        );
        assert_eq!(
            ids(&compiled(Some(BB_ACME), None, Some("npub1viewer")).unwrap()),
            ["bb-acme", "bb-public"]
        );
        assert!(compiled(Some(""), Some("https://app.builderlab.xyz"), None)
            .unwrap()
            .is_empty());
        for url in [
            "",
            "https://staging.example",
            "https://app.builderlab.xyz/other",
        ] {
            assert!(compiled(None, Some(url), None).unwrap().is_empty(), "{url}");
        }
    }

    #[test]
    fn an_internal_build_adds_its_server_before_the_built_in_one() {
        let servers = compiled(Some(BB_ACME), None, None).unwrap();
        assert_eq!(ids(&servers), ["bb-acme", "bb-public"]);
        assert!(servers[0].sign_in == SignIn::AtLaunch);
        let list = format!("[{BB_ACME}]");
        assert_eq!(
            ids(&compiled(Some(&list), None, None).unwrap()),
            ["bb-acme", "bb-public"]
        );
        // build.rs compiles the list; the app parses the same bytes back.
        let rebuilt = Config::parse_list(&serde_json::to_string(&servers).unwrap()).unwrap();
        assert_eq!(ids(&rebuilt), ["bb-acme", "bb-public"]);
    }

    /// The staging descriptor docs/configuration.md documents, verbatim.
    #[test]
    fn the_documented_staging_descriptor_is_valid() {
        const STAGING: &str = r#"{"version":1,"id":"bb-public-staging","identityOrigin":"https://app.builderlabstaging.xyz","communityHosts":["*.communities.public.builderlabstaging.xyz","communities.public.builderlabstaging.xyz"],"adapterBase":"https://app.builderlabstaging.xyz/api/goose","apiBasePath":"/api/goose/"}"#;
        assert!(include_str!("../../../docs/configuration.md").contains(STAGING));
        let config = Config::parse(STAGING).unwrap();
        assert_eq!(
            config.endpoint("/v1/login/start").as_str(),
            "https://app.builderlabstaging.xyz/api/goose/v1/login/start"
        );
        for relay in [
            "wss://one.communities.public.builderlabstaging.xyz",
            "wss://communities.public.builderlabstaging.xyz",
        ] {
            assert!(config.matches_relay(relay).unwrap(), "{relay}");
        }
        assert_eq!(
            ids(&compiled(Some(STAGING), None, None).unwrap()),
            ["bb-public-staging", "bb-public"]
        );
    }

    #[test]
    fn a_community_has_at_most_one_server() {
        let mut value = descriptor();
        for hosts in [
            serde_json::json!(["*.communities.buzz.xyz"]),
            serde_json::json!(["team.communities.buzz.xyz"]),
            serde_json::json!(["communities.buzz.xyz"]),
        ] {
            value["communityHosts"] = hosts;
            assert!(compiled(Some(&value.to_string()), None, None).is_err());
        }
        value["communityHosts"] = serde_json::json!(["a.b.communities.buzz.xyz"]);
        assert!(compiled(Some(&value.to_string()), None, None).is_ok());
        let mut same_id = descriptor();
        same_id["id"] = serde_json::json!("bb-public");
        assert!(compiled(Some(&same_id.to_string()), None, None).is_err());
        // Added servers leave room for the built-in one.
        let list = |count: usize| {
            let entries: Vec<_> = (0..count)
                .map(|index| {
                    let mut entry = descriptor();
                    entry["id"] = serde_json::json!(format!("s{index}"));
                    entry["communityHosts"] = serde_json::json!([format!("s{index}.example")]);
                    entry
                })
                .collect();
            serde_json::to_string(&entries).unwrap()
        };
        let full = compiled(Some(&list(15)), None, None).unwrap();
        assert!(Config::parse_list(&serde_json::to_string(&full).unwrap()).is_ok());
        assert!(compiled(Some(&list(16)), None, None).is_err());
        for bad in ["[]", "{}", "[1]"] {
            assert!(Config::parse_list(bad).is_err(), "{bad}");
        }
    }

    #[test]
    fn sign_in_policy_is_optional_and_outside_the_session_identity() {
        let plain = Config::parse(&descriptor().to_string()).unwrap();
        assert!(plain.sign_in == SignIn::OnDemand && plain.organization.is_none());
        let mut value = descriptor();
        value["signIn"] = serde_json::json!("at-launch");
        value["organization"] = serde_json::json!("Block");
        let launch = Config::parse(&value.to_string()).unwrap();
        assert!(launch.sign_in == SignIn::AtLaunch);
        assert_eq!(launch.organization.as_deref(), Some("Block"));
        // build.rs re-serializes the descriptor; the policy must survive it.
        let rebuilt = Config::parse(&serde_json::to_string(&launch).unwrap()).unwrap();
        assert!(rebuilt.sign_in == SignIn::AtLaunch);
        assert_eq!(
            serde_json::to_string(&launch.identity()).unwrap(),
            serde_json::to_string(&plain).unwrap()
        );
    }

    #[test]
    fn unsafe_descriptors_are_refused_before_any_credential_use() {
        for (field, bad) in [
            ("version", serde_json::json!(2)),
            (
                "adapterBase",
                serde_json::json!("https://elsewhere.example"),
            ),
            (
                "adapterBase",
                serde_json::json!("https://identity.example/a/../"),
            ),
            (
                "adapterBase",
                serde_json::json!("https://identity.example/%2f"),
            ),
            (
                "identityOrigin",
                serde_json::json!("http://identity.example"),
            ),
            (
                "communityHosts",
                serde_json::json!(["*.communities.example:8443"]),
            ),
            ("communityHosts", serde_json::json!(["a.*.example"])),
            ("communityHosts", serde_json::json!(["example."])),
            ("signIn", serde_json::json!("always")),
            ("organization", serde_json::json!("")),
            ("organization", serde_json::json!(" Block")),
            ("organization", serde_json::json!("Bl\nock")),
            ("organization", serde_json::json!("Bl\u{202e}ock")),
            ("organization", serde_json::json!("x".repeat(65))),
        ] {
            let mut value = descriptor();
            value[field] = bad;
            assert!(Config::parse(&value.to_string()).is_err(), "{field}");
        }
    }

    #[test]
    fn bound_descriptors_need_one_base_for_adapter_and_api() {
        let mut value = descriptor();
        value["dpop"] = serde_json::json!("software");
        assert!(Config::parse(&value.to_string()).is_err());
        value["adapterBase"] = serde_json::json!("https://identity.example/api/goose");
        assert!(Config::parse(&value.to_string()).is_ok());
    }

    #[test]
    fn relay_wire_authority_and_audience_are_canonical() {
        assert_eq!(
            canonical_relay("wss://EXAMPLE.com:443/").unwrap(),
            "wss://example.com"
        );
        assert_eq!(
            canonical_relay("wss://[2001:DB8::1]:8443").unwrap(),
            "wss://[2001:db8::1]:8443"
        );
        for bad in [
            "wss://example.com:80",
            "wss://example.com.",
            "wss://example.com/a",
            "wss://example.com/../",
            "wss://user@example.com",
            "wss://example.com?x",
            "wss://example.com/%2e",
            "ws://example.com",
        ] {
            assert!(canonical_relay(bad).is_err(), "{bad}");
        }
    }
}
