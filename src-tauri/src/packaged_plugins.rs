//! Refreshes the packager's managed plugin policy from `BUZZ_BUILD_MANAGED_PLUGINS_URL`.
//! A failed or unusable fetch leaves the last good copy in place.
use buzzodz_plugins::{managed, Manager};
use std::{sync::OnceLock, time::Duration};

const REFRESH: Duration = Duration::from_secs(6 * 60 * 60);
const RETRY: Duration = Duration::from_secs(15 * 60);
const TIMEOUT: Duration = Duration::from_secs(30);

static FETCHING: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());

pub fn spawn(manager: Manager) {
    if managed::PACKAGED_URL.is_empty() {
        return;
    }
    tauri::async_runtime::spawn(async move {
        loop {
            let wait = if refresh(&manager).await {
                REFRESH
            } else {
                RETRY
            };
            tokio::time::sleep(wait).await;
        }
    });
}

/// Fetches the policy now and records the outcome on `manager`; true when Buzz kept it.
pub async fn refresh(manager: &Manager) -> bool {
    if managed::PACKAGED_URL.is_empty() {
        return false;
    }
    let _fetching = FETCHING.lock().await;
    let fetched = match fetch(managed::PACKAGED_URL).await {
        Ok(bytes) => fetch_signature(managed::PACKAGED_URL)
            .await
            .map(|signature| (bytes, signature)),
        Err(reason) => Err(reason),
    };
    let stored = match fetched {
        Ok((bytes, signature)) => {
            let manager = manager.clone();
            tauri::async_runtime::spawn_blocking(move || {
                manager.store_packaged_policy(&bytes, signature.as_deref())
            })
            .await
            .map_err(|e| e.to_string())
            .and_then(|stored| stored.map(|_| ()))
        }
        Err(reason) => {
            manager.packaged_policy_failed(reason.clone());
            Err(reason)
        }
    };
    if let Err(error) = &stored {
        eprintln!("Could not refresh the packaged plugin policy: {error}");
    }
    stored.is_ok()
}

fn client() -> Result<&'static reqwest::Client, String> {
    static CLIENT: OnceLock<Result<reqwest::Client, String>> = OnceLock::new();
    CLIENT
        .get_or_init(|| {
            reqwest::Client::builder()
                .https_only(true)
                .connect_timeout(TIMEOUT)
                .timeout(TIMEOUT)
                .build()
                .map_err(|e| e.to_string())
        })
        .as_ref()
        .map_err(Clone::clone)
}

/// The policy's detached signature, or `None` when the packager publishes none. Any
/// other failure fails the refresh, so a signed policy is never kept as unsigned.
async fn fetch_signature(url: &str) -> Result<Option<Vec<u8>>, String> {
    let url = managed::signature_url(url);
    let response = client()?
        .get(&url)
        .send()
        .await
        .map_err(|e| e.to_string())?;
    if response.status() == reqwest::StatusCode::NOT_FOUND {
        return Ok(None);
    }
    read(
        response,
        16 * 1024,
        "Managed plugin policy signature exceeds 16 KiB",
    )
    .await
    .map(Some)
}

async fn fetch(url: &str) -> Result<Vec<u8>, String> {
    let response = client()?.get(url).send().await.map_err(|e| e.to_string())?;
    read(
        response,
        managed::MAX_BYTES,
        "Managed plugin policy exceeds 256 KiB",
    )
    .await
}

async fn read(
    mut response: reqwest::Response,
    limit: u64,
    too_large: &str,
) -> Result<Vec<u8>, String> {
    if !response.status().is_success() {
        return Err(format!("HTTP {}", response.status()));
    }
    let mut body = Vec::new();
    while let Some(chunk) = response.chunk().await.map_err(|e| e.to_string())? {
        if (body.len() + chunk.len()) as u64 > limit {
            return Err(too_large.into());
        }
        body.extend_from_slice(&chunk);
    }
    Ok(body)
}

#[derive(Clone, Copy, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum MarketplaceFeed {
    Catalog,
    Installs,
}

/// Reads a publisher feed from the HTTPS origin configured at build time.
/// The renderer may select a feed but cannot supply a URL.
#[tauri::command]
pub async fn plugin_marketplace_catalog(feed: Option<MarketplaceFeed>) -> Result<String, String> {
    let endpoint = option_env!("BUZZ_BUILD_PLUGIN_CATALOG_URL")
        .ok_or("No plugin catalog configured for this build")?;
    let url = reqwest::Url::parse(endpoint).map_err(|_| "Invalid plugin catalog manifest URL")?;
    let client = reqwest::Client::builder()
        .https_only(true)
        .redirect(reqwest::redirect::Policy::none())
        .timeout(TIMEOUT)
        .build()
        .map_err(|e| e.to_string())?;
    let lookup = client
        .get(url.clone())
        .send()
        .await
        .map_err(|e| e.to_string())?;
    let manifest = read(lookup, 16 * 1024, "Plugin catalog manifest exceeds 16 KiB").await?;
    let (url, digest) = resolve_feed(&url, &manifest, feed.unwrap_or(MarketplaceFeed::Catalog))?;
    let response = client.get(url).send().await.map_err(|e| e.to_string())?;
    let body = read(
        response,
        8 * 1024 * 1024,
        "Plugin publisher feed exceeds 8 MiB",
    )
    .await?;
    verify_feed(body, digest)
}

#[derive(serde::Deserialize)]
struct PublisherManifest {
    catalog: FeedFile,
    installs: Option<FeedFile>,
}

#[derive(serde::Deserialize)]
struct FeedFile {
    path: String,
    sha256: String,
}

fn resolve_feed(
    manifest_url: &url::Url,
    bytes: &[u8],
    feed: MarketplaceFeed,
) -> Result<(url::Url, [u8; 32]), String> {
    let manifest: PublisherManifest = serde_json::from_slice(bytes)
        .map_err(|e| format!("Invalid plugin catalog manifest: {e}"))?;
    let file = match feed {
        MarketplaceFeed::Catalog => manifest.catalog,
        MarketplaceFeed::Installs => manifest.installs.ok_or("No install counts configured")?,
    };
    // Only plain relative paths under the manifest directory, even after URL parsing.
    if file.path.split('/').any(|part| {
        matches!(part, "" | "." | "..")
            || !part
                .bytes()
                .all(|b| b.is_ascii_alphanumeric() || b"-._~".contains(&b))
    }) {
        return Err("Invalid plugin publisher feed path".into());
    }
    let url = manifest_url
        .join(&file.path)
        .map_err(|_| "Invalid plugin publisher feed path")?;
    let mut digest = [0; 32];
    hex::decode_to_slice(file.sha256, &mut digest).map_err(|_| "Invalid publisher feed SHA-256")?;
    Ok((url, digest))
}

fn verify_feed(body: Vec<u8>, digest: [u8; 32]) -> Result<String, String> {
    use sha2::{Digest, Sha256};
    if Sha256::digest(&body)[..] != digest {
        return Err("Plugin publisher feed does not match its published SHA-256".into());
    }
    String::from_utf8(body).map_err(|e| e.to_string())
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    const HASH: &str = "44136fa355b3678a1146ad16f7e8649e94fb4fc21fe77e8310c060f61caaff8a";

    fn resolve(
        value: serde_json::Value,
        feed: MarketplaceFeed,
    ) -> Result<(url::Url, [u8; 32]), String> {
        let base = url::Url::parse("https://plugins.example/publisher/index.json").unwrap();
        resolve_feed(&base, &serde_json::to_vec(&value).unwrap(), feed)
    }

    #[test]
    fn resolves_static_feeds_and_checks_all_digest_bytes() {
        let mut manifest = json!({"catalog":{"path":"releases/current.json","sha256":HASH}});
        let (url, digest) = resolve(manifest.clone(), MarketplaceFeed::Catalog).unwrap();
        assert_eq!(
            url.as_str(),
            "https://plugins.example/publisher/releases/current.json"
        );
        assert_eq!(verify_feed(b"{}".to_vec(), digest).unwrap(), "{}");
        assert!(verify_feed(b"[]".to_vec(), digest).is_err());
        assert!(resolve(manifest.clone(), MarketplaceFeed::Installs).is_err());
        manifest["installs"] = json!({"path":"popularity.json","sha256":HASH});
        let (url, mut digest) = resolve(manifest, MarketplaceFeed::Installs).unwrap();
        assert_eq!(
            url.as_str(),
            "https://plugins.example/publisher/popularity.json"
        );
        digest[31] ^= 1;
        assert!(verify_feed(b"{}".to_vec(), digest).is_err());
    }

    #[test]
    fn rejects_non_relative_paths_and_malformed_digests() {
        for path in [
            "",
            "/other",
            "//other.test/x",
            "https://other.test/x",
            "../x",
            "a/../x",
            "%2e%2e/x",
            "a\\x",
            "x?q",
            "x#fragment",
        ] {
            let value = json!({"catalog":{"path":path,"sha256":HASH}});
            assert!(resolve(value, MarketplaceFeed::Catalog).is_err(), "{path}");
        }
        for hash in [&HASH[..16], &"z".repeat(64)] {
            let value = json!({"catalog":{"path":"index.json","sha256":hash}});
            assert!(resolve(value, MarketplaceFeed::Catalog).is_err());
        }
    }
}
