use crate::update_channel_config::{parse, Config, AUTOMATIC_ENV};
use std::time::Duration;
use tauri::utils::{config::BundleType, platform::bundle_type};
use tauri::{Manager, State};
use tauri_plugin_updater::UpdaterExt;

pub(crate) fn compiled_config() -> Option<Config> {
    if tauri::is_dev() || !cfg!(buzz_updater_enabled) {
        return None;
    }
    let config = parse(
        option_env!("BUZZ_UPDATER_CHANNELS"),
        option_env!("BUZZ_UPDATER_ENDPOINT"),
        option_env!("BUZZ_UPDATER_PUBLIC_KEY").is_some_and(|key| !key.trim().is_empty()),
    )
    .expect("Invalid compiled update channel configuration")?;
    let automatic = std::env::var(AUTOMATIC_ENV)
        .ok()
        .filter(|_| installs_unattended(bundle_type()) && replaces_without_elevation());
    Some(config.with_automatic(automatic.as_deref()))
}

/// Whether the updater installs this bundle without asking anyone. It installs Linux deb
/// and rpm packages through `pkexec` or another password prompt, and an unattended
/// install would hold terminals and agents until someone answers it.
pub(crate) fn installs_unattended(bundle: Option<BundleType>) -> bool {
    !matches!(bundle, Some(BundleType::Deb | BundleType::Rpm))
}

/// Whether the updater can replace this macOS app bundle as the current user. When it
/// cannot, it asks for an administrator password on the main thread, and an unattended
/// install would hold the app, its terminals and agents until someone answers.
#[cfg(target_os = "macos")]
fn replaces_without_elevation() -> bool {
    tauri::utils::platform::current_exe()
        .ok()
        .and_then(|exe| tauri_plugin_updater::extract_path_from_executable(&exe).ok())
        .is_some_and(|bundle| bundle_writable(&bundle))
}

#[cfg(not(target_os = "macos"))]
fn replaces_without_elevation() -> bool {
    true
}

/// The updater renames the bundle out of its folder. That needs write access to the
/// folder and to the bundle itself (its `..` entry changes), and the right to delete
/// the bundle, which an ACL can deny even where the folder is writable.
#[cfg(target_os = "macos")]
pub(crate) fn bundle_writable(bundle: &std::path::Path) -> bool {
    /// `_DELETE_OK` from `<sys/unistd.h>`, which also checks the folder's
    /// `delete_child` right.
    const DELETE_OK: libc::c_int = 1 << 12;
    bundle
        .parent()
        .is_some_and(|folder| allowed(folder, libc::W_OK))
        && allowed(bundle, libc::W_OK)
        && allowed(bundle, DELETE_OK)
}

#[cfg(target_os = "macos")]
fn allowed(path: &std::path::Path, mode: libc::c_int) -> bool {
    use std::os::unix::ffi::OsStrExt;
    std::ffi::CString::new(path.as_os_str().as_bytes())
        .is_ok_and(|path| unsafe { libc::access(path.as_ptr(), mode) } == 0)
}

#[tauri::command]
pub(crate) fn update_channels(config: State<'_, Option<Config>>) -> Option<Config> {
    config.inner().clone()
}

/// Only compiled feed IDs cross IPC. Download, signature verification and
/// installation remain owned by the updater plugin's resource handles.
#[tauri::command]
pub(crate) async fn update_channel_check<R: tauri::Runtime>(
    webview: tauri::Webview<R>,
    config: State<'_, Option<Config>>,
    channel: String,
    allow_older: Option<bool>,
) -> Result<Option<serde_json::Value>, String> {
    let config = config
        .inner()
        .as_ref()
        .ok_or("Update channels are not available in this build")?;
    let channel = config
        .channels
        .iter()
        .find(|entry| entry.id == channel)
        .ok_or("Unsupported update channel")?;
    let updater = webview
        .updater_builder()
        .endpoints(vec![
            url::Url::parse(&channel.endpoint).map_err(|e| e.to_string())?
        ])
        .map_err(|e| e.to_string())?
        .version_comparator(move |current, remote| {
            remote.version > current || (allow_older == Some(true) && remote.version < current)
        })
        .header("Cache-Control", "no-cache")
        .map_err(|e| e.to_string())?
        .timeout(Duration::from_secs(30))
        .build()
        .map_err(|e| e.to_string())?;
    let Some(update) = updater.check().await.map_err(|e| e.to_string())? else {
        return Ok(None);
    };
    let current = &webview.package_info().version;
    let version = update
        .version
        .parse()
        .map_err(|_| "Updater returned an invalid version")?;
    let is_older = current.cmp(&version).is_gt();
    // Release numbers do not establish which data the source can read. The
    // selected feed must confirm this before an older build gets a handle.
    if is_older
        && update
            .raw_json
            .get("preservesCalendarTimerHistory")
            .and_then(serde_json::Value::as_bool)
            != Some(true)
    {
        return Ok(Some(serde_json::json!({
            "blocked": true,
            "version": update.version,
        })));
    }
    let mut metadata = serde_json::json!({
        "currentVersion": update.current_version,
        "version": update.version,
        "isOlder": is_older,
        "body": update.body,
        "rawJson": update.raw_json,
    });
    metadata["rid"] = webview.resources_table().add(update).into();
    Ok(Some(metadata))
}

#[cfg(test)]
#[path = "update_channels_tests.rs"]
mod tests;
