//! Install the media encoder using the host's package manager.
use std::{ffi::OsStr, path::PathBuf, process::Stdio, time::Duration};
use tokio::process::Command;

static INSTALL: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());

enum Encoder {
    Ready(PathBuf, u32),
    Inconclusive(PathBuf),
    Unavailable,
}

async fn encoder(path: &OsStr, minimum: u32) -> Encoder {
    let filename = if cfg!(windows) {
        "ffmpeg.exe"
    } else {
        "ffmpeg"
    };
    let candidates = std::env::split_paths(path)
        .filter(|dir| dir.is_absolute())
        .map(|dir| dir.join(filename));
    #[cfg(windows)]
    let candidates = candidates
        .chain(dirs::data_local_dir().map(|dir| dir.join("Microsoft/WinGet/Links/ffmpeg.exe")));
    let mut fallback = Encoder::Unavailable;
    for program in candidates.filter(|p| p.is_file()) {
        match version(&program).await {
            Ok(Some(major)) if major >= minimum => return Encoder::Ready(program, major),
            Ok(Some(major)) if !matches!(fallback, Encoder::Ready(..)) => {
                fallback = Encoder::Ready(program, major);
            }
            Err(_) if matches!(fallback, Encoder::Unavailable) => {
                fallback = Encoder::Inconclusive(program);
            }
            _ => {}
        }
    }
    fallback
}

pub(crate) async fn program(path: &OsStr, heic: bool) -> Option<PathBuf> {
    match encoder(path, if heic { 8 } else { 0 }).await {
        Encoder::Ready(program, _) | Encoder::Inconclusive(program) => return Some(program),
        Encoder::Unavailable => {}
    }
    let fallback = crate::host_command::resolve_program("ffmpeg", path);
    // macOS can launch a binary whose dynamic loader immediately aborts.
    // Don't run it again on the recording after every candidate failed -version.
    if cfg!(target_os = "macos") && !heic && fallback.is_absolute() && fallback.is_file() {
        return None;
    }
    Some(fallback)
}

fn command(executable: PathBuf, path: &OsStr) -> Command {
    let mut cmd = Command::new(executable);
    crate::host_process::remove_bundle_environment(&mut cmd);
    for (name, _) in std::env::vars_os() {
        if crate::host_process::is_identity_variable(&name)
            || name
                .to_string_lossy()
                .to_ascii_uppercase()
                .starts_with("GIT_CONFIG_")
        {
            cmd.env_remove(name);
        }
    }
    crate::host_process::set_host_path(&mut cmd, path);
    cmd.stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .kill_on_drop(true);
    #[cfg(windows)]
    cmd.creation_flags(windows_sys::Win32::System::Threading::CREATE_NO_WINDOW);
    cmd
}

async fn version(program: &std::path::Path) -> Result<Option<u32>, tokio::time::error::Elapsed> {
    let output = tokio::time::timeout(
        Duration::from_secs(5),
        crate::relay::media_preparation::ffmpeg_command(program)
            .arg("-version")
            .stdout(Stdio::piped())
            .output(),
    )
    .await?;
    let Ok(output) = output else { return Ok(None) };
    if !output.status.success() {
        return Ok(None);
    }
    // Development builds can run without reporting a numeric release.
    Ok(Some(major_version(&output.stdout).unwrap_or(0)))
}

fn major_version(stdout: &[u8]) -> Option<u32> {
    std::str::from_utf8(stdout)
        .ok()?
        .strip_prefix("ffmpeg version ")?
        .trim_start_matches('n')
        .split('.')
        .next()?
        .parse()
        .ok()
}

#[tauri::command]
pub(crate) async fn install_ffmpeg(require_version8: bool, repair: bool) -> Result<(), String> {
    // The worker owns the lock even if the invoking window goes away.
    tokio::spawn(async move {
        let _guard = INSTALL.lock().await;
        let path = crate::host_command::effective_path();
        install_with_path(&path, require_version8, repair, std::env::consts::OS).await
    })
    .await
    .map_err(|_| "The installer task stopped unexpectedly.".to_string())?
}

async fn install_with_path(
    path: &OsStr,
    require_version8: bool,
    repair: bool,
    os: &str,
) -> Result<(), String> {
    if repair && os != "macos" {
        return Err("Automatic FFmpeg repair is only available on macOS.".into());
    }
    let minimum = if require_version8 { 8 } else { 0 };
    match encoder(path, minimum).await {
        Encoder::Ready(_, major) if major >= minimum => return Ok(()),
        // A recording can use the full conversion deadline even if -version
        // timed out. Retry the original draft without invoking Homebrew.
        Encoder::Inconclusive(_) if !require_version8 => return Ok(()),
        Encoder::Inconclusive(_) if repair => {
            return Err("FFmpeg took too long to respond. Try again.".into())
        }
        _ => {}
    }
    let (manager, args, missing): (&str, &[&str], &str) = match os {
        "macos" if repair => {
            let brew = crate::host_command::resolve_program("brew", path);
            if !command(brew, path)
                .args(["list", "--versions", "ffmpeg"])
                .status()
                .await
                .is_ok_and(|status| status.success())
            {
                return Err("Automatic repair requires Homebrew’s FFmpeg. Reinstall FFmpeg using your original package manager, then try again.".into());
            }
            (
                "brew",
                &["reinstall", "ffmpeg"],
                "Automatic repair requires Homebrew on this Mac.",
            )
        }
        "macos" => (
            "brew",
            &["install", "ffmpeg"],
            "Automatic installation requires Homebrew on this Mac.",
        ),
        "windows" => (
            "winget",
            &[
                "install",
                "--id",
                "Gyan.FFmpeg",
                "--exact",
                "--source",
                "winget",
                "--scope",
                "user",
                "--accept-source-agreements",
                "--accept-package-agreements",
                "--disable-interactivity",
            ],
            "Automatic installation requires Windows App Installer.",
        ),
        _ => return Err("Automatic installation is unavailable on this device.".into()),
    };
    let mut attempts = vec![args];
    if os == "macos" && require_version8 {
        attempts.push(&["upgrade", "ffmpeg"]);
    }
    for args in attempts {
        let mut installer = command(crate::host_command::resolve_program(manager, path), path);
        #[cfg(test)]
        installer.stdout(Stdio::inherit()).stderr(Stdio::inherit());
        let status = installer.args(args).status().await.map_err(|e| {
            if e.kind() == std::io::ErrorKind::NotFound {
                missing
            } else {
                "Buzz could not start the package manager."
            }
        })?;
        let installed = encoder(path, minimum).await;
        if matches!(installed, Encoder::Ready(_, major) if major >= minimum) {
            return Ok(());
        }
        if status.success() && !require_version8 && matches!(installed, Encoder::Inconclusive(_)) {
            return Ok(());
        }
        if !status.success() {
            return Err("Installation didn’t finish. Check your connection and any system approval prompt, then try again.".into());
        }
    }
    Err("The package manager finished, but a compatible FFmpeg is still unavailable.".into())
}

#[cfg(test)]
mod tests {
    use super::*;

    // Run explicitly on a host prepared for acceptance. This may install software.
    #[tokio::test]
    #[ignore = "requires a real host package manager"]
    async fn host_installation() {
        let path = crate::host_command::effective_path();
        assert!(
            matches!(encoder(&path, 0).await, Encoder::Unavailable),
            "fresh install requires a host without a usable FFmpeg"
        );
        install_ffmpeg(false, false).await.expect("install FFmpeg");
        let directory = tempfile::tempdir().unwrap();
        let output = directory.path().join("voice-note.m4a");
        let status =
            crate::relay::media_preparation::ffmpeg_command(&program(&path, false).await.unwrap())
                .args([
                    "-nostdin", "-f", "lavfi", "-i", "anullsrc", "-t", "0.1", "-c:a", "aac",
                ])
                .arg(&output)
                .status()
                .await
                .expect("start recovered encoder");
        assert!(
            status.success() && output.metadata().unwrap().len() > 0,
            "encode a voice note after installation"
        );
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn older_unmanaged_ffmpeg_is_replaced_and_rechecked() {
        use std::os::unix::fs::PermissionsExt;
        let directory = tempfile::tempdir().unwrap();
        let write = |name: &str, body: &str| {
            let file = directory.path().join(name);
            std::fs::write(&file, body).unwrap();
            std::fs::set_permissions(file, std::fs::Permissions::from_mode(0o755)).unwrap();
        };
        let path = directory.path().as_os_str();
        #[cfg(target_os = "macos")]
        {
            tokio::time::pause();
            write("ffmpeg", "#!/bin/sh\nexec /bin/sleep 10\n");
            assert_eq!(
                program(path, false).await,
                Some(directory.path().join("ffmpeg"))
            );
            // A manually replaced encoder needs no package manager.
            install_with_path(path, false, true, "macos").await.unwrap();
            let bin = directory.path().join("ffmpeg");
            std::fs::rename(&bin, directory.path().join("slow")).unwrap();
            write(
                "brew",
                r##"#!/bin/sh
case "$*" in
  "list --versions ffmpeg") exit 0 ;;
  "reinstall ffmpeg") exec /bin/mv "$PATH/slow" "$PATH/ffmpeg" ;;
  *) exit 1 ;;
esac
"##,
            );
            install_with_path(path, false, true, "macos").await.unwrap();
            assert!(bin.is_file());
            std::fs::remove_file(directory.path().join("brew")).unwrap();
            install_with_path(path, false, true, "macos").await.unwrap();
            tokio::time::resume();
            write("ffmpeg", "#!/bin/sh\nexit 134\n");
            assert!(program(path, false).await.is_none());
            write(
                "brew",
                r##"#!/bin/sh
case "$*" in
  "list --versions ffmpeg") exit 0 ;;
  "reinstall ffmpeg") echo '#!/bin/sh' > "$PATH/ffmpeg"; echo 'echo ffmpeg version N-git' >> "$PATH/ffmpeg" ;;
  *) exit 1 ;;
esac
"##,
            );
            install_with_path(path, false, true, "macos").await.unwrap();
            assert!(program(path, false).await.is_some());
            std::fs::remove_file(directory.path().join("brew")).unwrap();
            install_with_path(path, false, true, "macos").await.unwrap();
            assert!(install_with_path(path, false, true, "windows")
                .await
                .is_err());
        }
        write("ffmpeg", "#!/bin/sh\necho 'ffmpeg version 7.0'\n");
        let newer = tempfile::tempdir().unwrap();
        let compatible = newer.path().join("ffmpeg");
        crate::test_executable::write_executable(
            &compatible,
            "#!/bin/sh\necho 'ffmpeg version 8.0'\n",
        );
        let multiple = std::env::join_paths([directory.path(), newer.path()]).unwrap();
        assert_eq!(program(&multiple, true).await.unwrap(), compatible);
        assert_eq!(
            program(&multiple, false).await.unwrap(),
            directory.path().join("ffmpeg")
        );
        write(
            "brew",
            r##"#!/bin/sh
case "$1 $2" in
  "install ffmpeg") exit 0 ;;
  "upgrade ffmpeg") echo '#!/bin/sh' > "$PATH/ffmpeg"; echo 'echo ffmpeg version 8.0' >> "$PATH/ffmpeg" ;;
  *) exit 1 ;;
esac
"##,
        );
        install_with_path(path, true, false, "macos").await.unwrap();
        write("ffmpeg", "#!/bin/sh\necho 'ffmpeg version 7.0'\n");
        write(
            "winget",
            r##"#!/bin/sh
[ "$1" = install ] || exit 1
echo "#!/bin/sh" > "$PATH/ffmpeg"
echo "echo ffmpeg version 8.0" >> "$PATH/ffmpeg"
"##,
        );
        install_with_path(path, true, false, "windows")
            .await
            .unwrap();
        assert!(matches!(encoder(path, 8).await, Encoder::Ready(_, 8)));
    }
}
