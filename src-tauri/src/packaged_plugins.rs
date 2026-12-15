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

/// The build fixes the origin and directory. Only take a pinned filename from the lookup.
#[tauri::command]
pub async fn plugin_marketplace_catalog() -> Result<Option<String>, String> {
    use sha2::{Digest, Sha256};

    let Some(endpoint) = option_env!("BUZZ_BUILD_PLUGIN_CATALOG_URL").filter(|s| !s.is_empty())
    else {
        return Ok(None);
    };
    let mut url = reqwest::Url::parse(endpoint).map_err(|_| "Invalid plugin catalog URL")?;
    let directory = url
        .path()
        .strip_prefix("/artifactory/api/storage/")
        .ok_or("Invalid plugin catalog directory")?
        .to_owned();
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
    let lookup: serde_json::Value =
        serde_json::from_slice(&read(lookup, 16 * 1024, "Catalog lookup exceeds 16 KiB").await?)
            .map_err(|e| e.to_string())?;
    let name = lookup["uri"]
        .as_str()
        .and_then(|uri| uri.rsplit('/').next())
        .ok_or("Missing plugin catalog filename")?;
    let pin = catalog_pin(name).ok_or("Invalid plugin publisher feed filename")?;
    url.set_query(None);
    url.set_path(&format!("/artifactory/{directory}{name}"));
    let response = client.get(url).send().await.map_err(|e| e.to_string())?;
    let body = read(
        response,
        8 * 1024 * 1024,
        "Plugin publisher feed exceeds 8 MiB",
    )
    .await?;
    if hex::encode(Sha256::digest(&body)) != pin {
        return Err("Plugin publisher feed does not match its published SHA-256".into());
    }
    String::from_utf8(body).map(Some).map_err(|e| e.to_string())
}

fn catalog_pin(name: &str) -> Option<&str> {
    let filename = name.strip_prefix("catalog-")?.strip_suffix(".json")?;
    let lower_hex = |s: &str| {
        s.bytes()
            .all(|b| b.is_ascii_hexdigit() && !b.is_ascii_uppercase())
    };
    let hash = match filename.split_once('-') {
        Some((hash, revision)) if revision.len() == 12 && lower_hex(revision) => hash,
        Some(_) => return None,
        None => filename,
    };
    (hash.len() == 64 && lower_hex(hash)).then_some(hash)
}

#[test]
fn catalog_filenames_require_a_full_digest_and_optional_revision() {
    let hash = "a".repeat(64);
    for suffix in ["", "-0123456789ab"] {
        assert_eq!(
            catalog_pin(&format!("catalog-{hash}{suffix}.json")),
            Some(hash.as_str())
        );
    }
    for invalid in [
        "abcd",
        &format!("{hash}-"),
        &format!("{hash}-../other"),
        &"g".repeat(64),
    ] {
        assert_eq!(catalog_pin(&format!("catalog-{invalid}.json")), None);
    }
}
