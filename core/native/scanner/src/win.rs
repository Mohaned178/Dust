//! The few Windows functions the scanner needs, and the only unsafe code in
//! the program. Everything here opens folders for listing; nothing writes.

use std::ffi::c_void;
use std::fs::File;
use std::os::windows::io::FromRawHandle;

type Handle = *mut c_void;

const INVALID_HANDLE_VALUE: Handle = -1isize as Handle;
const FILE_LIST_DIRECTORY: u32 = 0x1;
const FILE_SHARE_ALL: u32 = 0x7;
const OPEN_EXISTING: u32 = 3;
const FILE_FLAG_BACKUP_SEMANTICS: u32 = 0x0200_0000;
const FILE_FLAG_OPEN_REPARSE_POINT: u32 = 0x0020_0000;
const FILE_FULL_DIRECTORY_INFO: i32 = 14;
const ERROR_FILE_NOT_FOUND: u32 = 2;
const ERROR_NO_MORE_FILES: u32 = 18;
const STD_INPUT_HANDLE: u32 = -10i32 as u32;
const STD_OUTPUT_HANDLE: u32 = -11i32 as u32;
const SEM_FAILCRITICALERRORS: u32 = 0x0001;
const SEM_NOGPFAULTERRORBOX: u32 = 0x0002;
const SEM_NOOPENFILEERRORBOX: u32 = 0x8000;

#[link(name = "kernel32")]
extern "system" {
    fn CreateFileW(
        name: *const u16,
        access: u32,
        share: u32,
        security: *const c_void,
        disposition: u32,
        flags: u32,
        template: Handle,
    ) -> Handle;
    fn GetFileInformationByHandleEx(handle: Handle, class: i32, buffer: *mut c_void, size: u32) -> i32;
    fn CloseHandle(handle: Handle) -> i32;
    fn GetLastError() -> u32;
    fn GetStdHandle(which: u32) -> Handle;
    fn SetErrorMode(mode: u32) -> u32;
    fn GetModuleHandleA(name: *const u8) -> Handle;
    fn GetProcAddress(module: Handle, name: *const u8) -> *const c_void;
}

pub const DIR_BUFFER_BYTES: usize = 64 * 1024;

/// One page of directory entries. Windows needs it aligned to 8 bytes.
#[repr(C, align(16))]
pub struct DirBuffer(pub [u8; DIR_BUFFER_BYTES]);

impl DirBuffer {
    pub fn new() -> Box<Self> {
        Box::new(DirBuffer([0; DIR_BUFFER_BYTES]))
    }
}

pub enum Page {
    Entries,
    End,
    /// "File not found", which some drives (FAT) answer for an empty root.
    NotFound,
    Failed,
}

/// An open folder. Closed when dropped.
pub struct Directory(Handle);

impl Directory {
    /// `path` must be a NUL-terminated `\\?\` path. Only the scan root may be a
    /// link; below it a folder that turned into a link since it was listed is
    /// opened as the link itself, so the scan never leaves the root. It also
    /// makes sure that listing a cloud folder never downloads anything.
    pub fn open(path: &[u16], follow_link: bool) -> Option<Self> {
        if path.last() != Some(&0) {
            return None;
        }
        let mut flags = FILE_FLAG_BACKUP_SEMANTICS;
        if !follow_link {
            flags |= FILE_FLAG_OPEN_REPARSE_POINT;
        }
        // SAFETY: `path` is a live slice that ends with the NUL checked above,
        // and the two optional pointers are allowed to be null.
        let handle = unsafe {
            CreateFileW(
                path.as_ptr(),
                FILE_LIST_DIRECTORY,
                FILE_SHARE_ALL,
                std::ptr::null(),
                OPEN_EXISTING,
                flags,
                std::ptr::null_mut(),
            )
        };
        if handle == INVALID_HANDLE_VALUE || handle.is_null() {
            None
        } else {
            Some(Directory(handle))
        }
    }

    /// Fills `buffer` with the next page of entries.
    pub fn read(&self, buffer: &mut DirBuffer) -> Page {
        // SAFETY: the handle is open for as long as `self` lives. The buffer is
        // exclusively borrowed, 16-byte aligned, and its exact size is passed,
        // so Windows cannot write outside it.
        let ok = unsafe {
            GetFileInformationByHandleEx(
                self.0,
                FILE_FULL_DIRECTORY_INFO,
                buffer.0.as_mut_ptr().cast(),
                DIR_BUFFER_BYTES as u32,
            )
        };
        if ok != 0 {
            return Page::Entries;
        }
        // SAFETY: takes no arguments and only reads thread-local state.
        match unsafe { GetLastError() } {
            ERROR_NO_MORE_FILES => Page::End,
            ERROR_FILE_NOT_FOUND => Page::NotFound,
            _ => Page::Failed,
        }
    }
}

impl Drop for Directory {
    fn drop(&mut self) {
        // SAFETY: the handle came from CreateFileW and is closed only here.
        unsafe { CloseHandle(self.0) };
    }
}

/// Never show a Windows error box (an empty card reader, a crash).
pub fn silence_error_boxes() {
    // SAFETY: only sets flags for this process.
    unsafe { SetErrorMode(SEM_FAILCRITICALERRORS | SEM_NOGPFAULTERRORBOX | SEM_NOOPENFILEERRORBOX) };
}

/// For some programs Windows shows the files of a cloud service as ordinary
/// ones. This program must see what they are. Windows 10 before 1803 does not
/// have the setting and always shows them.
pub fn show_cloud_tags() {
    const EXPOSE_PLACEHOLDERS: i8 = 2;
    // SAFETY: both names end with a zero, and ntdll is loaded in every process.
    let set = unsafe {
        let ntdll = GetModuleHandleA(c"ntdll.dll".as_ptr().cast());
        GetProcAddress(ntdll, c"RtlSetProcessPlaceholderCompatibilityMode".as_ptr().cast())
    };
    if set.is_null() {
        return;
    }
    // SAFETY: the signature is the one in ntifs.h; it only sets a mode of this process.
    unsafe {
        let set: extern "system" fn(i8) -> i8 = std::mem::transmute(set);
        set(EXPOSE_PLACEHOLDERS);
    }
}

fn std_file(which: u32) -> Option<File> {
    // SAFETY: takes a constant and returns a handle or an error value.
    let handle = unsafe { GetStdHandle(which) };
    if handle.is_null() || handle == INVALID_HANDLE_VALUE {
        return None;
    }
    // SAFETY: the handle is this process's own standard handle, checked above.
    // main() calls this once per handle, so each File is its only owner.
    Some(unsafe { File::from_raw_handle(handle) })
}

/// Standard input without the locking and buffering of `std::io::stdin`.
pub fn stdin() -> Option<File> {
    std_file(STD_INPUT_HANDLE)
}

/// Standard output without the line buffering of `std::io::stdout`.
pub fn stdout() -> Option<File> {
    std_file(STD_OUTPUT_HANDLE)
}
