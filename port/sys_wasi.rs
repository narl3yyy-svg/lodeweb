//! Added by Lode Web's build (port/port.py), not part of upstream Lode.
//!
//! The browser build of Lode's operating-system layer. It keeps the public
//! interface of upstream `sys.rs` so the rest of lode-core compiles unchanged.
//! There are no users, groups, extended attributes, device files, signals or
//! shared libraries in a browser tab; those calls report "not supported" or
//! return the neutral answer. Randomness comes from the browser's
//! cryptographic generator (WASI `random_get` → `crypto.getRandomValues`).
//!
//! Lode Web never calls `extract::extract` (which writes into a real
//! directory through these descriptor calls); it reads files straight out of
//! the archive instead.

use std::ffi::{c_int, OsStr};
use std::io;
use std::os::fd::{BorrowedFd, OwnedFd, RawFd};
use std::os::wasi::ffi::OsStrExt;
use std::path::Path;

/// WASI values (wasi-libc) for the names upstream uses.
pub mod c {
    use std::ffi::c_int;
    pub const O_RDONLY: c_int = 0x0400_0000;
    pub const O_WRONLY: c_int = 0x1000_0000;
    pub const O_ACCMODE: c_int = 0x1c00_0000;
    pub const O_CREAT: c_int = 1 << 12;
    pub const O_EXCL: c_int = 4 << 12;
    pub const O_NOATIME: c_int = 0;
    pub const O_CLOEXEC: c_int = 0;
    pub const O_DIRECTORY: c_int = 2 << 12;
    pub const O_NOFOLLOW: c_int = 0x0100_0000;

    pub const EINTR: i32 = 27;
    pub const ENOENT: i32 = 44;
    pub const ENXIO: i32 = 60;
    pub const EAGAIN: i32 = 6;
    pub const EWOULDBLOCK: i32 = EAGAIN;
    pub const EEXIST: i32 = 20;
    pub const ENOTDIR: i32 = 54;
    pub const ERANGE: i32 = 68;
    pub const ENOSYS: i32 = 52;
    pub const ELOOP: i32 = 32;
    pub const ENODATA: i32 = 61;

    pub const S_IFMT: u32 = 0o170000;
    pub const S_IFDIR: u32 = 0o040000;
    pub const S_IFCHR: u32 = 0o020000;
    pub const S_IFBLK: u32 = 0o060000;
    pub const S_IFIFO: u32 = 0o010000;

    pub const AT_SYMLINK_NOFOLLOW: c_int = 0x1;
    pub const AT_REMOVEDIR: c_int = 0x4;
    pub const SEEK_SET: c_int = 0;
    pub const SEEK_DATA: c_int = 3;
    pub const SEEK_HOLE: c_int = 4;
    pub const LOCK_EX: c_int = 2;
    pub const LOCK_NB: c_int = 4;
    pub const SIGINT: c_int = 2;
    pub const SIGTERM: c_int = 15;
    pub const RTLD_NOW: c_int = 2;
}

fn unsupported<T>() -> io::Result<T> {
    Err(io::Error::new(io::ErrorKind::Unsupported, "not available in the browser"))
}

pub fn is_root() -> bool {
    false
}

pub fn umask() -> u32 {
    0o022
}

#[derive(Default)]
pub struct NameCache;

impl NameCache {
    pub fn user_name(&mut self, _uid: u32) -> Vec<u8> {
        Vec::new()
    }
    pub fn group_name(&mut self, _gid: u32) -> Vec<u8> {
        Vec::new()
    }
    pub fn uid_of(&mut self, _name: &[u8]) -> Option<u32> {
        None
    }
    pub fn gid_of(&mut self, _name: &[u8]) -> Option<u32> {
        None
    }
}

pub fn data_extents(_fd: BorrowedFd<'_>, _size: u64) -> Option<Vec<(u64, u64)>> {
    None
}

pub fn openat(_dir: BorrowedFd<'_>, _name: &[u8], _flags: c_int, _mode: u32) -> io::Result<OwnedFd> {
    unsupported()
}
pub fn open_dir_at(_dir: BorrowedFd<'_>, _name: &[u8]) -> io::Result<OwnedFd> {
    unsupported()
}
pub fn open_dir(_path: &Path) -> io::Result<OwnedFd> {
    unsupported()
}
pub fn mkdirat(_dir: BorrowedFd<'_>, _name: &[u8], _mode: u32) -> io::Result<()> {
    unsupported()
}
pub fn symlinkat(_target: &[u8], _dir: BorrowedFd<'_>, _name: &[u8]) -> io::Result<()> {
    unsupported()
}
pub fn linkat(_odir: BorrowedFd<'_>, _oname: &[u8], _ndir: BorrowedFd<'_>, _nname: &[u8]) -> io::Result<()> {
    unsupported()
}
pub fn mknodat(_dir: BorrowedFd<'_>, _name: &[u8], _mode: u32, _dev: u64) -> io::Result<()> {
    unsupported()
}
pub fn unlinkat(_dir: BorrowedFd<'_>, _name: &[u8], _is_dir: bool) -> io::Result<()> {
    unsupported()
}
pub fn lstat_mode_at(_dir: BorrowedFd<'_>, _name: &[u8]) -> io::Result<Option<u32>> {
    unsupported()
}
pub fn fchown(_fd: BorrowedFd<'_>, _uid: u32, _gid: u32) -> io::Result<()> {
    Ok(())
}
pub fn fchmod(_fd: BorrowedFd<'_>, _mode: u32) -> io::Result<()> {
    Ok(())
}
pub fn lchownat(_dir: BorrowedFd<'_>, _name: &[u8], _uid: u32, _gid: u32) -> io::Result<()> {
    Ok(())
}
pub fn fchmodat(_dir: BorrowedFd<'_>, _name: &[u8], _mode: u32) -> io::Result<()> {
    Ok(())
}
pub fn futimens(_fd: BorrowedFd<'_>, _atime: (i64, u32), _mtime: (i64, u32)) -> io::Result<()> {
    Ok(())
}
pub fn lutimensat(_dir: BorrowedFd<'_>, _name: &[u8], _atime: (i64, u32), _mtime: (i64, u32)) -> io::Result<()> {
    Ok(())
}

pub fn proc_path(dir: RawFd, name: &[u8]) -> std::path::PathBuf {
    let mut p = format!("/proc/self/fd/{dir}/").into_bytes();
    p.extend_from_slice(name);
    std::path::PathBuf::from(OsStr::from_bytes(&p))
}

pub fn set_xattr_fd(_fd: BorrowedFd<'_>, _name: &[u8], _value: &[u8]) -> io::Result<()> {
    Ok(())
}
pub fn ftruncate(_fd: BorrowedFd<'_>, _len: u64) -> io::Result<()> {
    unsupported()
}
pub fn xattr_list(_path: &Path) -> io::Result<Vec<Vec<u8>>> {
    Ok(Vec::new())
}
pub fn xattr_get(_path: &Path, _name: &[u8]) -> io::Result<Option<Vec<u8>>> {
    Ok(None)
}
pub fn xattr_set(_path: &Path, _name: &[u8], _value: &[u8]) -> io::Result<()> {
    Ok(())
}

#[link(wasm_import_module = "wasi_snapshot_preview1")]
extern "C" {
    #[link_name = "random_get"]
    fn wasi_random_get(buf: *mut u8, len: usize) -> u16;
}

/// Fill `buf` from the browser's cryptographic random number generator.
pub fn random(buf: &mut [u8]) -> io::Result<()> {
    for part in buf.chunks_mut(65536) {
        // SAFETY: the pointer and length describe `part`.
        if unsafe { wasi_random_get(part.as_mut_ptr(), part.len()) } != 0 {
            return Err(io::Error::other("no secure random numbers available"));
        }
    }
    Ok(())
}

pub fn try_lock_exclusive(_fd: BorrowedFd<'_>) -> io::Result<bool> {
    Ok(true)
}

pub fn uid() -> u32 {
    0
}

pub fn gid() -> u32 {
    0
}

pub fn major(dev: u64) -> u32 {
    (((dev >> 32) & 0xffff_f000) | ((dev >> 8) & 0xfff)) as u32
}

pub fn minor(dev: u64) -> u32 {
    (((dev >> 12) & 0xffff_ff00) | (dev & 0xff)) as u32
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct LocalTime {
    pub year: i32,
    pub month: u32,
    pub day: u32,
    pub hour: u32,
    pub minute: u32,
    pub second: u32,
}

/// Broken-down time. The browser build has no time zone database, so this is
/// UTC; the page shows dates in the visitor's own time zone itself.
pub fn local_time(secs: i64) -> Option<LocalTime> {
    let days = secs.div_euclid(86_400);
    let rem = secs.rem_euclid(86_400);
    // Howard Hinnant's days-to-civil algorithm.
    let z = days + 719_468;
    let era = z.div_euclid(146_097);
    let doe = z - era * 146_097;
    let yoe = (doe - doe / 1460 + doe / 36_524 - doe / 146_096) / 365;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let day = (doy - (153 * mp + 2) / 5 + 1) as u32;
    let month = if mp < 10 { mp + 3 } else { mp - 9 } as u32;
    let year = (yoe + era * 400 + i64::from(month <= 2)) as i32;
    Some(LocalTime {
        year,
        month,
        day,
        hour: (rem / 3600) as u32,
        minute: (rem % 3600 / 60) as u32,
        second: (rem % 60) as u32,
    })
}

pub fn on_interrupt(_handler: extern "C" fn(c_int)) {}

pub fn exit_now(code: i32) -> ! {
    std::process::exit(code)
}

/// There are no shared libraries to load in a browser.
pub struct Library(());

impl Library {
    pub fn open(_name: &str) -> Option<Self> {
        None
    }

    /// # Safety
    /// Never returns a symbol in the browser build.
    pub unsafe fn sym<T: Copy>(&self, _name: &str) -> Option<T> {
        None
    }
}
