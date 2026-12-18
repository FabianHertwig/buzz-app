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
pub(crate) mod windows {
    use std::os::windows::ffi::OsStrExt;
    use std::path::Path;
    use windows_sys::Win32::Foundation::{CloseHandle, LocalFree, ERROR_SUCCESS, HANDLE};
    use windows_sys::Win32::Security::Authorization::{
        GetNamedSecurityInfoW, GetSecurityInfo, SetEntriesInAclW, SetNamedSecurityInfoW,
        EXPLICIT_ACCESS_W, NO_MULTIPLE_TRUSTEE, SET_ACCESS, SE_FILE_OBJECT, TRUSTEE_IS_SID,
        TRUSTEE_IS_UNKNOWN, TRUSTEE_W,
    };
    use windows_sys::Win32::Security::{
        CreateWellKnownSid, EqualSid, GetAce, GetSecurityDescriptorControl, GetTokenInformation,
        InitializeSecurityDescriptor, SetSecurityDescriptorControl, SetSecurityDescriptorDacl,
        TokenUser, WinBuiltinAdministratorsSid, WinLocalSystemSid, ACCESS_ALLOWED_ACE, ACE_HEADER,
        ACL, CONTAINER_INHERIT_ACE, DACL_SECURITY_INFORMATION, INHERIT_ONLY_ACE,
        OBJECT_INHERIT_ACE, OWNER_SECURITY_INFORMATION, PROTECTED_DACL_SECURITY_INFORMATION,
        PSECURITY_DESCRIPTOR, SECURITY_DESCRIPTOR, SECURITY_MAX_SID_SIZE, SE_DACL_PROTECTED,
        TOKEN_QUERY, TOKEN_USER,
    };
    use windows_sys::Win32::Storage::FileSystem::FILE_ALL_ACCESS;
    use windows_sys::Win32::System::SystemServices::{
        ACCESS_ALLOWED_ACE_TYPE, ACCESS_DENIED_ACE_TYPE, SECURITY_DESCRIPTOR_REVISION,
    };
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

    /// A list granting full access to `owners()` only, for the folder and
    /// everything it holds. Freed with `LocalFree` on drop.
    pub(crate) struct Acl(*mut ACL);
    impl Drop for Acl {
        fn drop(&mut self) {
            // SAFETY: allocated by SetEntriesInAclW, freed once here.
            unsafe { LocalFree(self.0.cast()) };
        }
    }

    pub(crate) fn private_acl() -> Result<Acl, String> {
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
        // SAFETY: `entries` and the SIDs it points at outlive the call; the
        // API copies them into the new list.
        let status = unsafe {
            SetEntriesInAclW(
                entries.len() as u32,
                entries.as_ptr(),
                std::ptr::null(),
                &mut acl,
            )
        };
        if status != ERROR_SUCCESS {
            return Err(std::io::Error::from_raw_os_error(status as i32).to_string());
        }
        Ok(Acl(acl))
    }

    /// A protected descriptor holding [`private_acl`], for creating an
    /// object that never exists with a broader list.
    pub(crate) struct PrivateDescriptor {
        _acl: Acl,
        descriptor: SECURITY_DESCRIPTOR,
    }
    impl PrivateDescriptor {
        pub(crate) fn new() -> Result<Self, String> {
            let acl = private_acl()?;
            let mut descriptor = SECURITY_DESCRIPTOR::default();
            let pointer: PSECURITY_DESCRIPTOR =
                (&mut descriptor as *mut SECURITY_DESCRIPTOR).cast();
            // SAFETY: `descriptor` is an absolute descriptor we own; the list
            // it points at lives in `_acl` for as long as `self`.
            unsafe {
                if InitializeSecurityDescriptor(pointer, SECURITY_DESCRIPTOR_REVISION) == 0
                    || SetSecurityDescriptorDacl(pointer, 1, acl.0, 0) == 0
                    || SetSecurityDescriptorControl(pointer, SE_DACL_PROTECTED, SE_DACL_PROTECTED)
                        == 0
                {
                    return Err(std::io::Error::last_os_error().to_string());
                }
            }
            Ok(Self {
                _acl: acl,
                descriptor,
            })
        }
        pub(crate) fn get(&self) -> &SECURITY_DESCRIPTOR {
            &self.descriptor
        }
    }

    /// Replaces the folder's access list with a protected one for `owners()`.
    pub(crate) fn protect(folder: &Path) -> Result<(), String> {
        let acl = private_acl()?;
        // SAFETY: the list outlives the call.
        let status = unsafe {
            SetNamedSecurityInfoW(
                wide(folder).as_ptr(),
                SE_FILE_OBJECT,
                DACL_SECURITY_INFORMATION | PROTECTED_DACL_SECURITY_INFORMATION,
                std::ptr::null_mut(),
                std::ptr::null_mut(),
                acl.0,
                std::ptr::null(),
            )
        };
        if status != ERROR_SUCCESS {
            return Err(std::io::Error::from_raw_os_error(status as i32).to_string());
        }
        Ok(())
    }

    /// Whether only `owners()` can use the opened object: one of them owns
    /// it, and every allow entry that applies to the object itself names one
    /// of them. Deny entries only narrow access; inherit-only entries apply
    /// to children, which are checked on their own. A null list or any other
    /// entry kind is not private, since its effect isn't evaluated here.
    pub(crate) fn effective_private(file: &std::fs::File) -> Result<bool, String> {
        use std::os::windows::io::AsRawHandle as _;
        let sids = owners()?;
        let owned = |sid: *mut core::ffi::c_void| {
            // SAFETY: both are valid SIDs for the duration of the check.
            sids.iter()
                .any(|owner| unsafe { EqualSid(owner.as_ptr() as *mut _, sid) } != 0)
        };
        let mut owner: *mut core::ffi::c_void = std::ptr::null_mut();
        let mut acl: *mut ACL = std::ptr::null_mut();
        let mut descriptor: PSECURITY_DESCRIPTOR = std::ptr::null_mut();
        // SAFETY: the descriptor is freed with `LocalFree`; `owner` and `acl` point into it.
        unsafe {
            let status = GetSecurityInfo(
                file.as_raw_handle() as HANDLE,
                SE_FILE_OBJECT,
                OWNER_SECURITY_INFORMATION | DACL_SECURITY_INFORMATION,
                &mut owner,
                std::ptr::null_mut(),
                &mut acl,
                std::ptr::null_mut(),
                &mut descriptor,
            );
            if status != ERROR_SUCCESS {
                return Err(std::io::Error::from_raw_os_error(status as i32).to_string());
            }
            let verdict = (|| {
                if owner.is_null() || !owned(owner) || acl.is_null() {
                    return false;
                }
                for index in 0..u32::from((*acl).AceCount) {
                    let mut ace: *mut core::ffi::c_void = std::ptr::null_mut();
                    if GetAce(acl, index, &mut ace) == 0 {
                        return false;
                    }
                    let header = &*(ace as *const ACE_HEADER);
                    match u32::from(header.AceType) {
                        ACCESS_DENIED_ACE_TYPE => {}
                        ACCESS_ALLOWED_ACE_TYPE
                            if header.AceFlags & INHERIT_ONLY_ACE as u8 != 0 => {}
                        ACCESS_ALLOWED_ACE_TYPE => {
                            let allowed = &*(ace as *const ACCESS_ALLOWED_ACE);
                            if !owned(std::ptr::addr_of!(allowed.SidStart) as *mut _) {
                                return false;
                            }
                        }
                        _ => return false,
                    }
                }
                true
            })();
            LocalFree(descriptor);
            Ok(verdict)
        }
    }

    /// Whether the folder's list is protected and holds only full allow
    /// entries that its contents inherit, one for each of `owners()`.
    pub(crate) fn private(folder: &Path) -> Result<bool, String> {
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

    /// Test-only: adds an allow-read entry for Everyone, inherited by
    /// anything a folder holds, to an existing access list.
    #[cfg(test)]
    pub(crate) fn grant_everyone_read(path: &Path) {
        use windows_sys::Win32::Security::Authorization::GRANT_ACCESS;
        use windows_sys::Win32::Security::WinWorldSid;
        use windows_sys::Win32::Storage::FileSystem::FILE_GENERIC_READ;
        let inheritance = if path.is_dir() {
            CONTAINER_INHERIT_ACE | OBJECT_INHERIT_ACE
        } else {
            0
        };
        add_test_entries(
            path,
            &[WinWorldSid],
            FILE_GENERIC_READ,
            GRANT_ACCESS,
            inheritance,
        );
    }

    /// Test-only: denies everyone, the owner's implicit rights included,
    /// the right to read `path`'s own access list, leaving every other right
    /// and anything it holds alone. Needs no privilege beyond owning `path`.
    #[cfg(test)]
    pub(crate) fn deny_read_control(path: &Path) {
        use windows_sys::Win32::Security::Authorization::DENY_ACCESS;
        use windows_sys::Win32::Security::{WinCreatorOwnerRightsSid, WinWorldSid};
        use windows_sys::Win32::Storage::FileSystem::READ_CONTROL;
        add_test_entries(
            path,
            &[WinWorldSid, WinCreatorOwnerRightsSid],
            READ_CONTROL,
            DENY_ACCESS,
            0,
        );
    }

    /// Test-only: merges one entry per well-known SID into `path`'s list and
    /// writes exactly that list back. `SetNamedSecurityInfoW` would instead
    /// recompute the inherited entries from the parent's list, which a test
    /// may already have made unreadable.
    #[cfg(test)]
    fn add_test_entries(
        path: &Path,
        kinds: &[windows_sys::Win32::Security::WELL_KNOWN_SID_TYPE],
        mask: u32,
        mode: windows_sys::Win32::Security::Authorization::ACCESS_MODE,
        inheritance: windows_sys::Win32::Security::ACE_FLAGS,
    ) {
        use windows_sys::Win32::Security::{SetFileSecurityW, SE_DACL_AUTO_INHERITED};
        let mut sids: Vec<Vec<u8>> = kinds
            .iter()
            .map(|kind| {
                let mut sid = vec![0u8; SECURITY_MAX_SID_SIZE as usize];
                let mut size = SECURITY_MAX_SID_SIZE;
                // SAFETY: `sid` is sized for any well-known SID.
                let made = unsafe {
                    CreateWellKnownSid(
                        *kind,
                        std::ptr::null_mut(),
                        sid.as_mut_ptr().cast(),
                        &mut size,
                    )
                };
                assert_ne!(made, 0);
                sid
            })
            .collect();
        let entries: Vec<EXPLICIT_ACCESS_W> = sids
            .iter_mut()
            .map(|sid| EXPLICIT_ACCESS_W {
                grfAccessPermissions: mask,
                grfAccessMode: mode,
                grfInheritance: inheritance,
                Trustee: TRUSTEE_W {
                    pMultipleTrustee: std::ptr::null_mut(),
                    MultipleTrusteeOperation: NO_MULTIPLE_TRUSTEE,
                    TrusteeForm: TRUSTEE_IS_SID,
                    TrusteeType: TRUSTEE_IS_UNKNOWN,
                    ptstrName: sid.as_mut_ptr().cast(),
                },
            })
            .collect();
        let mut old: *mut ACL = std::ptr::null_mut();
        let mut descriptor: PSECURITY_DESCRIPTOR = std::ptr::null_mut();
        let mut new: *mut ACL = std::ptr::null_mut();
        // SAFETY: every buffer is owned here and outlives the calls using it;
        // the returned descriptor and list are freed with `LocalFree`.
        unsafe {
            assert_eq!(
                GetNamedSecurityInfoW(
                    wide(path).as_ptr(),
                    SE_FILE_OBJECT,
                    DACL_SECURITY_INFORMATION,
                    std::ptr::null_mut(),
                    std::ptr::null_mut(),
                    &mut old,
                    std::ptr::null_mut(),
                    &mut descriptor,
                ),
                ERROR_SUCCESS
            );
            assert_eq!(
                SetEntriesInAclW(entries.len() as u32, entries.as_ptr(), old, &mut new),
                ERROR_SUCCESS
            );
            let kept = SE_DACL_PROTECTED | SE_DACL_AUTO_INHERITED;
            let (mut control, mut revision) = (0, 0);
            let mut written = SECURITY_DESCRIPTOR::default();
            let pointer: PSECURITY_DESCRIPTOR = (&mut written as *mut SECURITY_DESCRIPTOR).cast();
            let ok = GetSecurityDescriptorControl(descriptor, &mut control, &mut revision) != 0
                && InitializeSecurityDescriptor(pointer, SECURITY_DESCRIPTOR_REVISION) != 0
                && SetSecurityDescriptorDacl(pointer, 1, new, 0) != 0
                && SetSecurityDescriptorControl(pointer, kept, control & kept) != 0
                && SetFileSecurityW(wide(path).as_ptr(), DACL_SECURITY_INFORMATION, pointer) != 0;
            let error = std::io::Error::last_os_error();
            LocalFree(new.cast());
            LocalFree(descriptor);
            assert!(ok, "{error}");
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
