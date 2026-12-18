//! Windows managed-storage primitives that stay on handles the caller has
//! already verified: one-component opens relative to a held root, a complete
//! identity listing of that root, deletion of the exact opened object, and a
//! root directory that never exists without its private access list.

use std::ffi::OsString;
use std::fs::File;
use std::os::windows::ffi::{OsStrExt as _, OsStringExt as _};
use std::os::windows::fs::OpenOptionsExt as _;
use std::os::windows::io::{AsRawHandle as _, FromRawHandle as _};
use std::path::Path;

use windows_sys::Wdk::Foundation::OBJECT_ATTRIBUTES;
use windows_sys::Wdk::Storage::FileSystem::{
    NtCreateFile, FILE_CREATE, FILE_DIRECTORY_FILE, FILE_NON_DIRECTORY_FILE, FILE_OPEN,
    FILE_OPEN_REPARSE_POINT, FILE_SYNCHRONOUS_IO_NONALERT, NTCREATEFILE_CREATE_DISPOSITION,
    NTCREATEFILE_CREATE_OPTIONS,
};
use windows_sys::Win32::Foundation::{
    GetLastError, RtlNtStatusToDosError, ERROR_NO_MORE_FILES, HANDLE, NTSTATUS,
    OBJ_CASE_INSENSITIVE, STATUS_DELETE_PENDING, STATUS_OBJECT_NAME_COLLISION,
    STATUS_OBJECT_NAME_INVALID, STATUS_OBJECT_NAME_NOT_FOUND, UNICODE_STRING,
};
use windows_sys::Win32::Security::SECURITY_DESCRIPTOR;
use windows_sys::Win32::Storage::FileSystem::{
    FileDispositionInfo, FileIdExtdDirectoryInfo, FileIdExtdDirectoryRestartInfo, FileIdInfo,
    GetFileInformationByHandle, GetFileInformationByHandleEx, GetFinalPathNameByHandleW,
    SetFileInformationByHandle, BY_HANDLE_FILE_INFORMATION, FILE_ATTRIBUTE_DIRECTORY,
    FILE_ATTRIBUTE_NORMAL, FILE_ATTRIBUTE_REPARSE_POINT, FILE_DISPOSITION_INFO,
    FILE_FLAG_BACKUP_SEMANTICS, FILE_FLAG_OPEN_REPARSE_POINT, FILE_ID_EXTD_DIR_INFO, FILE_ID_INFO,
    FILE_LIST_DIRECTORY, FILE_NAME_NORMALIZED, FILE_READ_ATTRIBUTES, FILE_SHARE_DELETE,
    FILE_SHARE_READ, FILE_SHARE_WRITE, FILE_TRAVERSE, READ_CONTROL, SYNCHRONIZE, VOLUME_NAME_DOS,
};
use windows_sys::Win32::System::IO::IO_STATUS_BLOCK;

/// Access the app-data boundary and a held managed root keep: listing,
/// relative opens and identity, never their security, which only a source's
/// privacy check reads (see [`root`]). Without delete sharing, nobody can
/// rename or remove either while held.
const ROOT_ACCESS: u32 = FILE_LIST_DIRECTORY | FILE_TRAVERSE | FILE_READ_ATTRIBUTES;
const ROOT_SHARE: u32 = FILE_SHARE_READ | FILE_SHARE_WRITE;
/// Bytes per directory-listing request; whole entries always fit.
const LISTING_BYTES: usize = 64 * 1024;

/// The identity and kind facts one opened handle reports.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) struct Object {
    pub(crate) volume: u64,
    pub(crate) id: u128,
    pub(crate) attributes: u32,
    pub(crate) links: u32,
    pub(crate) size: u64,
}
impl Object {
    pub(crate) fn reparse(&self) -> bool {
        self.attributes & FILE_ATTRIBUTE_REPARSE_POINT != 0
    }
    pub(crate) fn directory(&self) -> bool {
        self.attributes & FILE_ATTRIBUTE_DIRECTORY != 0
    }
}

/// One name in a held root with the extended ID the file system listed for it.
#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) struct Entry {
    pub(crate) name: OsString,
    pub(crate) id: u128,
    pub(crate) attributes: u32,
    pub(crate) size: u64,
}
impl Entry {
    /// Whether the listing reports a plain file, not a directory or reparse point.
    pub(crate) fn plain(&self) -> bool {
        self.attributes & (FILE_ATTRIBUTE_DIRECTORY | FILE_ATTRIBUTE_REPARSE_POINT) == 0
    }
}

fn handle(file: &File) -> HANDLE {
    file.as_raw_handle() as HANDLE
}

fn status_error(status: NTSTATUS) -> std::io::Error {
    // SAFETY: a pure status-code translation.
    std::io::Error::from_raw_os_error(unsafe { RtlNtStatusToDosError(status) } as i32)
}

/// A single path component: no separators, streams, devices or dot names.
fn component(name: &str) -> Result<Vec<u16>, NTSTATUS> {
    if name.is_empty()
        || name == "."
        || name == ".."
        || name.len() > 255
        || name.chars().any(|c| matches!(c, '\\' | '/' | ':' | '\0'))
    {
        return Err(STATUS_OBJECT_NAME_INVALID);
    }
    Ok(name.encode_utf16().collect())
}

/// `NtCreateFile` for one name relative to `root`, always on the reparse
/// object itself rather than its target.
fn open_at(
    root: &File,
    name: &str,
    access: u32,
    share: u32,
    disposition: NTCREATEFILE_CREATE_DISPOSITION,
    options: NTCREATEFILE_CREATE_OPTIONS,
    descriptor: Option<&SECURITY_DESCRIPTOR>,
) -> Result<File, NTSTATUS> {
    let name = component(name)?;
    let bytes = u16::try_from(name.len() * 2).map_err(|_| STATUS_OBJECT_NAME_INVALID)?;
    let unicode = UNICODE_STRING {
        Length: bytes,
        MaximumLength: bytes,
        Buffer: name.as_ptr().cast_mut(),
    };
    let attributes = OBJECT_ATTRIBUTES {
        Length: std::mem::size_of::<OBJECT_ATTRIBUTES>() as u32,
        RootDirectory: handle(root),
        ObjectName: &unicode,
        Attributes: OBJ_CASE_INSENSITIVE,
        SecurityDescriptor: descriptor.map_or(std::ptr::null(), |d| d as *const _),
        SecurityQualityOfService: std::ptr::null(),
    };
    let mut opened: HANDLE = std::ptr::null_mut();
    let mut io = IO_STATUS_BLOCK::default();
    // SAFETY: every pointer refers to a live local for the duration of the call.
    let status = unsafe {
        NtCreateFile(
            &mut opened,
            access | SYNCHRONIZE,
            &attributes,
            &mut io,
            std::ptr::null(),
            FILE_ATTRIBUTE_NORMAL,
            share,
            disposition,
            options | FILE_SYNCHRONOUS_IO_NONALERT | FILE_OPEN_REPARSE_POINT,
            std::ptr::null(),
            0,
        )
    };
    if status < 0 {
        return Err(status);
    }
    // SAFETY: a successful call returns a new handle that we now own.
    Ok(unsafe { File::from_raw_handle(opened as _) })
}

/// Identity, kind, link count and size of an opened handle. The 128-bit ID
/// is the one the extended listing reports; the 64-bit index is not unique
/// on every file system.
pub(crate) fn object(file: &File) -> std::io::Result<Object> {
    let mut info: BY_HANDLE_FILE_INFORMATION = unsafe { std::mem::zeroed() };
    let mut id = FILE_ID_INFO::default();
    // SAFETY: both outputs are sized locals for the class requested.
    unsafe {
        if GetFileInformationByHandle(handle(file), &mut info) == 0
            || GetFileInformationByHandleEx(
                handle(file),
                FileIdInfo,
                (&mut id as *mut FILE_ID_INFO).cast(),
                std::mem::size_of::<FILE_ID_INFO>() as u32,
            ) == 0
        {
            return Err(std::io::Error::last_os_error());
        }
    }
    Ok(Object {
        volume: id.VolumeSerialNumber,
        id: u128::from_le_bytes(id.FileId.Identifier),
        attributes: info.dwFileAttributes,
        links: info.nNumberOfLinks,
        size: (u64::from(info.nFileSizeHigh) << 32) | u64::from(info.nFileSizeLow),
    })
}

/// Opens an existing non-directory child for `access`; refuses any reparse object.
pub(crate) fn open_file(root: &File, name: &str, access: u32, share: u32) -> std::io::Result<File> {
    child(root, name, access, share, FILE_OPEN)
}

/// Creates a new non-directory child; an existing name of any kind refuses.
pub(crate) fn create_file(
    root: &File,
    name: &str,
    access: u32,
    share: u32,
) -> std::io::Result<File> {
    child(root, name, access, share, FILE_CREATE)
}

fn child(
    root: &File,
    name: &str,
    access: u32,
    share: u32,
    disposition: NTCREATEFILE_CREATE_DISPOSITION,
) -> std::io::Result<File> {
    let file = open_at(
        root,
        name,
        access,
        share,
        disposition,
        FILE_NON_DIRECTORY_FILE,
        None,
    )
    .map_err(status_error)?;
    if object(&file)?.reparse() {
        return Err(std::io::Error::other(
            "Managed storage must not contain links or unexpected file kinds",
        ));
    }
    Ok(file)
}

/// Every entry of the held root from one restarted listing. More than
/// `limit` entries, a repeated name or a malformed record is an incomplete
/// listing, which callers must not treat as anything's absence.
pub(crate) fn listing(root: &File, limit: usize) -> Result<Vec<Entry>, String> {
    let mut buffer = vec![0u64; LISTING_BYTES / 8];
    let mut entries: Vec<Entry> = Vec::new();
    let mut class = FileIdExtdDirectoryRestartInfo;
    loop {
        // SAFETY: the buffer is 8-byte aligned and its byte length is passed.
        let listed = unsafe {
            GetFileInformationByHandleEx(
                handle(root),
                class,
                buffer.as_mut_ptr().cast(),
                LISTING_BYTES as u32,
            )
        };
        if listed == 0 {
            // SAFETY: reads this thread's last error right after the call.
            if unsafe { GetLastError() } == ERROR_NO_MORE_FILES {
                return Ok(entries);
            }
            return Err(format!(
                "Could not list managed storage: {}",
                std::io::Error::last_os_error()
            ));
        }
        class = FileIdExtdDirectoryInfo;
        // SAFETY: `buffer` lives across the slice and is LISTING_BYTES long.
        let bytes =
            unsafe { std::slice::from_raw_parts(buffer.as_ptr().cast::<u8>(), LISTING_BYTES) };
        let mut at = 0usize;
        loop {
            let entry = parse(bytes, at).ok_or("Managed storage listing is malformed")?;
            if entry.name != "." && entry.name != ".." {
                if entries.len() >= limit {
                    return Err("Managed storage has too many entries".into());
                }
                if entries.iter().any(|seen| seen.name == entry.name) {
                    return Err("Managed storage changed while it was listed".into());
                }
                entries.push(Entry {
                    name: entry.name,
                    id: entry.id,
                    attributes: entry.attributes,
                    size: entry.size,
                });
            }
            if entry.next == 0 {
                break;
            }
            at = at
                .checked_add(entry.next as usize)
                .filter(|next| *next < bytes.len())
                .ok_or("Managed storage listing is malformed")?;
        }
    }
}

struct Parsed {
    next: u32,
    name: OsString,
    id: u128,
    attributes: u32,
    size: u64,
}

fn parse(bytes: &[u8], at: usize) -> Option<Parsed> {
    if at.checked_add(std::mem::size_of::<FILE_ID_EXTD_DIR_INFO>())? > bytes.len() {
        return None;
    }
    let name_at = at + std::mem::offset_of!(FILE_ID_EXTD_DIR_INFO, FileName);
    // SAFETY: the whole struct lies inside `bytes`; read_unaligned copies it out.
    let header: FILE_ID_EXTD_DIR_INFO =
        unsafe { std::ptr::read_unaligned(bytes.as_ptr().add(at).cast()) };
    let length = header.FileNameLength as usize;
    let name = bytes.get(name_at..name_at.checked_add(length)?)?;
    if !length.is_multiple_of(2) {
        return None;
    }
    let wide: Vec<u16> = name
        .as_chunks::<2>()
        .0
        .iter()
        .map(|pair| u16::from_le_bytes(*pair))
        .collect();
    Some(Parsed {
        next: header.NextEntryOffset,
        name: OsString::from_wide(&wide),
        id: u128::from_le_bytes(header.FileId.Identifier),
        attributes: header.FileAttributes,
        size: u64::try_from(header.EndOfFile).ok()?,
    })
}

/// Marks the exact opened object for deletion. The name stays until every
/// handle to it closes, which is why callers confirm with [`absent`].
pub(crate) fn dispose(file: &File) -> std::io::Result<()> {
    let info = FILE_DISPOSITION_INFO { DeleteFile: 1 };
    // SAFETY: `info` is the structure FileDispositionInfo expects.
    if unsafe {
        SetFileInformationByHandle(
            handle(file),
            FileDispositionInfo,
            (&info as *const FILE_DISPOSITION_INFO).cast(),
            std::mem::size_of::<FILE_DISPOSITION_INFO>() as u32,
        )
    } == 0
    {
        return Err(std::io::Error::last_os_error());
    }
    Ok(())
}

/// Only a "no such name" answer is absence: a pending deletion, refused
/// access or any other object still under the name is not.
pub(crate) fn absent(root: &File, name: &str) -> bool {
    matches!(
        open_at(
            root,
            name,
            FILE_READ_ATTRIBUTES,
            FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE,
            FILE_OPEN,
            0,
            None,
        ),
        Err(STATUS_OBJECT_NAME_NOT_FOUND)
    )
}

/// Whether `name` is a deleted object that another handle still holds open.
/// Its name, ID and bytes stay in place until that handle closes.
pub(crate) fn pending(root: &File, name: &str) -> bool {
    matches!(
        open_at(
            root,
            name,
            FILE_READ_ATTRIBUTES,
            FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE,
            FILE_OPEN,
            0,
            None,
        ),
        Err(STATUS_DELETE_PENDING)
    )
}

/// Opens the app-data directory that holds the managed root. Its final path
/// must be the requested one, so no reparse point redirected the walk.
pub(crate) fn boundary(path: &Path) -> Result<File, String> {
    let file = std::fs::OpenOptions::new()
        .access_mode(ROOT_ACCESS)
        .share_mode(ROOT_SHARE)
        .custom_flags(FILE_FLAG_BACKUP_SEMANTICS | FILE_FLAG_OPEN_REPARSE_POINT)
        .open(path)
        .map_err(|e| format!("Managed storage folder open failed: {e}"))?;
    verify_directory(&file)?;
    if !current(&file, path) {
        return Err("Managed storage path contains a link or alias".into());
    }
    Ok(file)
}

/// Opens, or exclusively creates, the managed root under a verified parent.
/// A new root is created with `descriptor`, so it never exists without it;
/// an existing root keeps its own access list. Only an `inspect` handle may
/// read that list, so ordinary storage never needs the right to. Returns
/// whether it was created.
pub(crate) fn root(
    parent: &File,
    name: &str,
    descriptor: Option<&SECURITY_DESCRIPTOR>,
    inspect: bool,
) -> Result<(File, bool), String> {
    let access = ROOT_ACCESS | if inspect { READ_CONTROL } else { 0 };
    let open = |disposition, descriptor| {
        open_at(
            parent,
            name,
            access,
            ROOT_SHARE,
            disposition,
            FILE_DIRECTORY_FILE,
            descriptor,
        )
    };
    let failed = |step: &str, status| {
        format!(
            "Managed storage root {step} failed: {}",
            status_error(status)
        )
    };
    let (file, created) = match descriptor {
        Some(descriptor) => match open(FILE_CREATE, Some(descriptor)) {
            Ok(file) => (file, true),
            Err(STATUS_OBJECT_NAME_COLLISION) => (
                open(FILE_OPEN, None).map_err(|s| failed("reopen", s))?,
                false,
            ),
            Err(status) => return Err(failed("create", status)),
        },
        None => (open(FILE_OPEN, None).map_err(|s| failed("open", s))?, false),
    };
    verify_directory(&file)?;
    Ok((file, created))
}

fn verify_directory(file: &File) -> Result<(), String> {
    let object = object(file).map_err(|e| e.to_string())?;
    if object.reparse() || !object.directory() {
        return Err("Managed storage path contains a link or alias".into());
    }
    Ok(())
}

/// Whether `path` still names the object `file` holds. A held handle keeps
/// its object, not a later path: check this before handing a path out.
pub(crate) fn current(file: &File, path: &Path) -> bool {
    let mut buffer = vec![0u16; 1024];
    loop {
        // SAFETY: the buffer length passed is its actual length.
        let length = unsafe {
            GetFinalPathNameByHandleW(
                handle(file),
                buffer.as_mut_ptr(),
                buffer.len() as u32,
                FILE_NAME_NORMALIZED | VOLUME_NAME_DOS,
            )
        } as usize;
        if length == 0 || length > 32 * 1024 {
            return false;
        }
        if length < buffer.len() {
            buffer.truncate(length);
            break;
        }
        buffer.resize(length + 1, 0);
    }
    let held = std::path::PathBuf::from(OsString::from_wide(&buffer));
    same_path(dunce::simplified(&held), dunce::simplified(path))
}

fn same_path(a: &Path, b: &Path) -> bool {
    let fold = |path: &Path| -> Vec<u16> {
        path.as_os_str()
            .encode_wide()
            .map(|unit| match unit {
                0x41..=0x5a => unit + 0x20,
                _ => unit,
            })
            .collect()
    };
    fold(a) == fold(b)
}
