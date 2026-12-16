//! A folder under Buzz's shared data folder that only the user can open:
//! `0700` on macOS and Linux, and on Windows a protected access list for the
//! user, SYSTEM and Administrators, which can take any folder anyway.
use crate::{with_manager, PluginManager};
use std::path::{Path, PathBuf};

fn valid_name(name: &str) -> bool {
    (1..=64).contains(&name.len())
        && name
            .bytes()
            .all(|byte| byte.is_ascii_lowercase() || byte.is_ascii_digit() || byte == b'-')
}

/// Refuses `path` when it, or a folder between `base` and it, is a link.
fn refuse_links(base: &Path, path: &Path) -> Result<(), String> {
    let rest = path
        .strip_prefix(base)
        .map_err(|_| "Private folder is outside Buzz's folder")?;
    let mut at = base.to_path_buf();
    for part in rest.components() {
        at.push(part);
        match at.symlink_metadata() {
            Ok(metadata) if crate::managed::is_link(&metadata) || !metadata.is_dir() => {
                return Err("The private folder is not a folder".into());
            }
            Ok(_) => {}
            // Not made yet; `make` checks again once it is.
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => {}
            Err(error) => return Err(error.to_string()),
        }
    }
    Ok(())
}

/// Makes Buzz's private folder `name`, if needed, and returns its path.
pub(crate) fn make(name: &str) -> Result<PathBuf, String> {
    if !valid_name(name) {
        return Err("Invalid private folder".into());
    }
    let folder = crate::managed::root(name)?;
    let base = folder
        .parent()
        .and_then(Path::parent)
        .ok_or("No data folder")?
        .to_path_buf();
    refuse_links(&base, &folder)?;
    std::fs::create_dir_all(&folder).map_err(|error| error.to_string())?;
    refuse_links(&base, &folder)?;
    restrict(&folder)?;
    Ok(folder)
}

#[cfg(unix)]
fn restrict(folder: &Path) -> Result<(), String> {
    use std::os::unix::fs::PermissionsExt;
    std::fs::set_permissions(folder, std::fs::Permissions::from_mode(0o700))
        .map_err(|error| error.to_string())
}

#[cfg(windows)]
fn restrict(folder: &Path) -> Result<(), String> {
    if windows::private(folder)? {
        return Ok(());
    }
    windows::protect(folder)?;
    if windows::private(folder)? {
        Ok(())
    } else {
        Err("Could not make the folder private".into())
    }
}

/// Whether `folder` is a real folder, not a link or junction to one, that
/// only the user can open, as `make` leaves it.
pub(crate) fn is_private(folder: &Path) -> Result<bool, String> {
    let metadata = folder
        .symlink_metadata()
        .map_err(|error| error.to_string())?;
    if crate::managed::is_link(&metadata) || !metadata.is_dir() {
        return Ok(false);
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        Ok(metadata.permissions().mode() & 0o077 == 0)
    }
    #[cfg(windows)]
    {
        windows::private(folder)
    }
}

/// Makes `folder` private, wherever it is.
#[cfg(all(test, windows))]
pub(crate) fn make_at(folder: &Path) -> Result<(), String> {
    restrict(folder)
}

#[cfg(windows)]
mod windows {
    use std::os::windows::ffi::OsStrExt;
    use std::path::Path;
    use windows_sys::Win32::Foundation::{CloseHandle, LocalFree, ERROR_SUCCESS, HANDLE};
    use windows_sys::Win32::Security::Authorization::{
        GetNamedSecurityInfoW, SetEntriesInAclW, SetNamedSecurityInfoW, EXPLICIT_ACCESS_W,
        NO_MULTIPLE_TRUSTEE, SET_ACCESS, SE_FILE_OBJECT, TRUSTEE_IS_SID, TRUSTEE_IS_UNKNOWN,
        TRUSTEE_W,
    };
    use windows_sys::Win32::Security::{
        CreateWellKnownSid, EqualSid, GetAce, GetSecurityDescriptorControl, GetTokenInformation,
        TokenUser, WinBuiltinAdministratorsSid, WinLocalSystemSid, ACCESS_ALLOWED_ACE, ACE_HEADER,
        ACL, CONTAINER_INHERIT_ACE, DACL_SECURITY_INFORMATION, OBJECT_INHERIT_ACE,
        PROTECTED_DACL_SECURITY_INFORMATION, PSECURITY_DESCRIPTOR, SECURITY_MAX_SID_SIZE,
        SE_DACL_PROTECTED, TOKEN_QUERY, TOKEN_USER,
    };
    use windows_sys::Win32::Storage::FileSystem::FILE_ALL_ACCESS;
    use windows_sys::Win32::System::SystemServices::ACCESS_ALLOWED_ACE_TYPE;
    use windows_sys::Win32::System::Threading::{GetCurrentProcess, OpenProcessToken};

    fn wide(path: &Path) -> Vec<u16> {
        path.as_os_str().encode_wide().chain(Some(0)).collect()
    }

    /// The user's, SYSTEM's and Administrators' SIDs, without repeats.
    fn owners() -> Result<Vec<Vec<u8>>, String> {
        let mut sids = Vec::new();
        // SAFETY: each buffer is sized as the API requires and owned here.
        unsafe {
            let mut token: HANDLE = std::ptr::null_mut();
            if OpenProcessToken(GetCurrentProcess(), TOKEN_QUERY, &mut token) == 0 {
                return Err(std::io::Error::last_os_error().to_string());
            }
            let mut needed = 0;
            GetTokenInformation(token, TokenUser, std::ptr::null_mut(), 0, &mut needed);
            let mut buffer = vec![0u8; needed as usize];
            let ok = GetTokenInformation(
                token,
                TokenUser,
                buffer.as_mut_ptr().cast(),
                needed,
                &mut needed,
            );
            CloseHandle(token);
            if ok == 0 {
                return Err(std::io::Error::last_os_error().to_string());
            }
            // The byte buffer isn't aligned for `TOKEN_USER`; its SID
            // pointer still points into `buffer`.
            let user: TOKEN_USER = std::ptr::read_unaligned(buffer.as_ptr().cast());
            let length = windows_sys::Win32::Security::GetLengthSid(user.User.Sid);
            sids.push(
                std::slice::from_raw_parts(user.User.Sid as *const u8, length as usize).to_vec(),
            );
            for kind in [WinLocalSystemSid, WinBuiltinAdministratorsSid] {
                let mut sid = vec![0u8; SECURITY_MAX_SID_SIZE as usize];
                let mut size = SECURITY_MAX_SID_SIZE;
                if CreateWellKnownSid(
                    kind,
                    std::ptr::null_mut(),
                    sid.as_mut_ptr().cast(),
                    &mut size,
                ) == 0
                {
                    return Err(std::io::Error::last_os_error().to_string());
                }
                sid.truncate(size as usize);
                if !sids.contains(&sid) {
                    sids.push(sid);
                }
            }
        }
        Ok(sids)
    }

    /// Replaces the folder's access list with a protected one for `owners()`.
    pub(super) fn protect(folder: &Path) -> Result<(), String> {
        let mut sids = owners()?;
        let entries: Vec<EXPLICIT_ACCESS_W> = sids
            .iter_mut()
            .map(|sid| EXPLICIT_ACCESS_W {
                grfAccessPermissions: FILE_ALL_ACCESS,
                grfAccessMode: SET_ACCESS,
                grfInheritance: CONTAINER_INHERIT_ACE | OBJECT_INHERIT_ACE,
                Trustee: TRUSTEE_W {
                    pMultipleTrustee: std::ptr::null_mut(),
                    MultipleTrusteeOperation: NO_MULTIPLE_TRUSTEE,
                    TrusteeForm: TRUSTEE_IS_SID,
                    TrusteeType: TRUSTEE_IS_UNKNOWN,
                    ptstrName: sid.as_mut_ptr().cast(),
                },
            })
            .collect();
        let mut acl: *mut ACL = std::ptr::null_mut();
        // SAFETY: `entries` and the SIDs it points at outlive both calls, and
        // the new list is freed with `LocalFree` as the API requires.
        unsafe {
            let status = SetEntriesInAclW(
                entries.len() as u32,
                entries.as_ptr(),
                std::ptr::null(),
                &mut acl,
            );
            if status != ERROR_SUCCESS {
                return Err(std::io::Error::from_raw_os_error(status as i32).to_string());
            }
            let status = SetNamedSecurityInfoW(
                wide(folder).as_ptr(),
                SE_FILE_OBJECT,
                DACL_SECURITY_INFORMATION | PROTECTED_DACL_SECURITY_INFORMATION,
                std::ptr::null_mut(),
                std::ptr::null_mut(),
                acl,
                std::ptr::null(),
            );
            LocalFree(acl.cast());
            if status != ERROR_SUCCESS {
                return Err(std::io::Error::from_raw_os_error(status as i32).to_string());
            }
        }
        Ok(())
    }

    /// Whether the folder's list is protected and holds only full allow
    /// entries that its contents inherit, one for each of `owners()`.
    pub(super) fn private(folder: &Path) -> Result<bool, String> {
        let sids = owners()?;
        let mut acl: *mut ACL = std::ptr::null_mut();
        let mut descriptor: PSECURITY_DESCRIPTOR = std::ptr::null_mut();
        // SAFETY: the descriptor is freed with `LocalFree`; `acl` points into it.
        unsafe {
            let status = GetNamedSecurityInfoW(
                wide(folder).as_ptr(),
                SE_FILE_OBJECT,
                DACL_SECURITY_INFORMATION,
                std::ptr::null_mut(),
                std::ptr::null_mut(),
                &mut acl,
                std::ptr::null_mut(),
                &mut descriptor,
            );
            if status != ERROR_SUCCESS {
                return Err(std::io::Error::from_raw_os_error(status as i32).to_string());
            }
            let verdict = (|| {
                let (mut control, mut revision) = (0, 0);
                if GetSecurityDescriptorControl(descriptor, &mut control, &mut revision) == 0
                    || control & SE_DACL_PROTECTED == 0
                    || acl.is_null()
                {
                    return false;
                }
                let count = (*acl).AceCount as usize;
                let mut seen = vec![false; sids.len()];
                for index in 0..count {
                    let mut ace: *mut core::ffi::c_void = std::ptr::null_mut();
                    if GetAce(acl, index as u32, &mut ace) == 0 {
                        return false;
                    }
                    let header = &*(ace as *const ACE_HEADER);
                    let inherit = (CONTAINER_INHERIT_ACE | OBJECT_INHERIT_ACE) as u8;
                    if u32::from(header.AceType) != ACCESS_ALLOWED_ACE_TYPE
                        // Exactly: not inherited itself, and applying to
                        // the folder as well as what it holds.
                        || header.AceFlags != inherit
                    {
                        return false;
                    }
                    let allowed = &*(ace as *const ACCESS_ALLOWED_ACE);
                    if allowed.Mask != FILE_ALL_ACCESS {
                        return false;
                    }
                    let sid = std::ptr::addr_of!(allowed.SidStart) as *mut core::ffi::c_void;
                    match sids
                        .iter()
                        .position(|owner| EqualSid(owner.as_ptr() as *mut _, sid) != 0)
                    {
                        Some(at) => seen[at] = true,
                        None => return false,
                    }
                }
                seen.into_iter().all(|seen| seen)
            })();
            LocalFree(descriptor);
            Ok(verdict)
        }
    }
}

/// The host's operating system and processor, as Rust names them.
#[tauri::command]
pub(crate) fn plugin_host_platform() -> serde_json::Value {
    serde_json::json!({ "os": std::env::consts::OS, "arch": std::env::consts::ARCH })
}

/// Buzz's private folder `name`, for a plugin that declares `host.files`.
#[tauri::command]
pub(crate) async fn plugin_host_private_folder(
    manager: tauri::State<'_, PluginManager>,
    id: String,
    revision: String,
    name: String,
) -> Result<String, String> {
    let granted = with_manager(manager, move |manager| {
        Ok(manager.host_grants(&id, &revision)?.files)
    })
    .await?;
    if !granted {
        return Err("Files are not declared".into());
    }
    tauri::async_runtime::spawn_blocking(move || make(&name))
        .await
        .map_err(|error| error.to_string())??
        .into_os_string()
        .into_string()
        .map_err(|_| "The private folder is not a UTF-8 path".into())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[cfg(unix)]
    #[test]
    fn refuses_a_linked_private_folder() {
        let base = tempfile::tempdir().unwrap();
        let outside = tempfile::tempdir().unwrap();
        std::os::unix::fs::symlink(outside.path(), base.path().join("review")).unwrap();
        assert!(refuse_links(base.path(), &base.path().join("review")).is_err());
        std::fs::create_dir(base.path().join("real")).unwrap();
        assert!(refuse_links(base.path(), &base.path().join("real")).is_ok());
        assert!(!valid_name("../x") && !valid_name("") && valid_name("claude-code-review-home"));
    }

    #[cfg(windows)]
    #[test]
    fn refuses_a_junction() {
        let base = tempfile::tempdir().unwrap();
        let outside = tempfile::tempdir().unwrap();
        let link = base.path().join("review");
        let made = std::process::Command::new("cmd")
            .args(["/C", "mklink", "/J"])
            .arg(&link)
            .arg(outside.path())
            .output()
            .unwrap();
        assert!(made.status.success(), "{made:?}");
        assert!(refuse_links(base.path(), &link).is_err());
        assert!(refuse_links(base.path(), &link.join("inner")).is_err());
        std::fs::create_dir(base.path().join("real")).unwrap();
        assert!(refuse_links(base.path(), &base.path().join("real")).is_ok());
        assert!(refuse_links(base.path(), &base.path().join("missing")).is_ok());
    }

    #[cfg(windows)]
    #[test]
    fn grants_only_the_user_system_and_administrators() {
        let folder = tempfile::tempdir().unwrap();
        // A new folder inherits its parent's list.
        assert!(!windows::private(folder.path()).unwrap());
        restrict(folder.path()).unwrap();
        assert!(windows::private(folder.path()).unwrap());
        // An extra entry, here read access for Everyone, is taken away again.
        let granted = std::process::Command::new("icacls")
            .arg(folder.path())
            .args(["/grant", "*S-1-1-0:(OI)(CI)(R)"])
            .output()
            .unwrap();
        assert!(granted.status.success(), "{granted:?}");
        assert!(!windows::private(folder.path()).unwrap());
        restrict(folder.path()).unwrap();
        assert!(windows::private(folder.path()).unwrap());
    }
}
