//! Added by Lode Web's build (port/port.py), not part of upstream Lode.
//!
//! Upstream Lode targets 64-bit Linux and uses `std::os::unix` directly. The
//! build rewrites those paths to `crate::compat::unix`, which is the real
//! `std::os::unix` on Unix and a small stand-in on WebAssembly (WASI), where
//! files live in the browser's memory and have no owners, modes or inodes.

#[cfg(unix)]
pub mod unix {
    pub use std::os::unix::*;
}

/// Set a file's permission bits (a no-op in the browser).
#[cfg(unix)]
pub fn set_mode(path: &std::path::Path, mode: u32) -> std::io::Result<()> {
    use std::os::unix::fs::PermissionsExt;
    std::fs::set_permissions(path, std::fs::Permissions::from_mode(mode))
}

/// A second handle to `file` (at `path`) at the same position. On Unix this
/// is `try_clone`; WASI cannot duplicate handles, so the file is reopened.
/// Lode only writes through the copy sequentially and through the original at
/// explicit offsets, so the two need not share a position afterwards.
#[cfg(unix)]
pub fn dup(file: &std::fs::File, _path: &std::path::Path) -> std::io::Result<std::fs::File> {
    file.try_clone()
}

#[cfg(target_os = "wasi")]
pub fn dup(file: &std::fs::File, path: &std::path::Path) -> std::io::Result<std::fs::File> {
    use std::io::{Seek, SeekFrom};
    let mut cur = file;
    let pos = cur.stream_position()?;
    let mut f = std::fs::OpenOptions::new().read(true).write(true).open(path)?;
    f.seek(SeekFrom::Start(pos))?;
    Ok(f)
}

#[cfg(target_os = "wasi")]
pub fn set_mode(_path: &std::path::Path, _mode: u32) -> std::io::Result<()> {
    Ok(())
}

#[cfg(target_os = "wasi")]
pub mod unix {
    pub mod ffi {
        pub use std::os::wasi::ffi::{OsStrExt, OsStringExt};
    }

    pub mod fs {
        use std::fs::{DirBuilder, File, FileType, Metadata, OpenOptions};
        use std::io;
        use std::os::fd::AsRawFd;
        use std::time::UNIX_EPOCH;

        /// Positional reads and writes: WASI's fd_pread and fd_pwrite, which
        /// leave the handle's position alone, so threads can share a file.
        pub trait FileExt {
            fn read_at(&self, buf: &mut [u8], offset: u64) -> io::Result<usize>;
            fn write_at(&self, buf: &[u8], offset: u64) -> io::Result<usize>;

            fn read_exact_at(&self, mut buf: &mut [u8], mut offset: u64) -> io::Result<()> {
                while !buf.is_empty() {
                    match self.read_at(buf, offset)? {
                        0 => return Err(io::Error::from(io::ErrorKind::UnexpectedEof)),
                        n => {
                            buf = &mut buf[n..];
                            offset += n as u64;
                        }
                    }
                }
                Ok(())
            }

            fn write_all_at(&self, mut buf: &[u8], mut offset: u64) -> io::Result<()> {
                while !buf.is_empty() {
                    match self.write_at(buf, offset)? {
                        0 => return Err(io::Error::from(io::ErrorKind::WriteZero)),
                        n => {
                            buf = &buf[n..];
                            offset += n as u64;
                        }
                    }
                }
                Ok(())
            }
        }

        #[repr(C)]
        struct Iovec {
            buf: *const u8,
            len: usize,
        }

        #[link(wasm_import_module = "wasi_snapshot_preview1")]
        extern "C" {
            #[link_name = "fd_pread"]
            fn wasi_fd_pread(fd: u32, iovs: *const Iovec, n: usize, offset: u64, done: *mut usize) -> u16;
            #[link_name = "fd_pwrite"]
            fn wasi_fd_pwrite(fd: u32, iovs: *const Iovec, n: usize, offset: u64, done: *mut usize) -> u16;
        }

        fn errno(e: u16) -> io::Error {
            io::Error::from_raw_os_error(i32::from(e))
        }

        impl FileExt for File {
            fn read_at(&self, buf: &mut [u8], offset: u64) -> io::Result<usize> {
                let iov = Iovec { buf: buf.as_mut_ptr(), len: buf.len() };
                let mut done = 0;
                // SAFETY: one iovec describing `buf`, which outlives the call.
                match unsafe { wasi_fd_pread(self.as_raw_fd() as u32, &iov, 1, offset, &mut done) } {
                    0 => Ok(done),
                    e => Err(errno(e)),
                }
            }

            fn write_at(&self, buf: &[u8], offset: u64) -> io::Result<usize> {
                let iov = Iovec { buf: buf.as_ptr(), len: buf.len() };
                let mut done = 0;
                // SAFETY: one iovec describing `buf`, which outlives the call.
                match unsafe { wasi_fd_pwrite(self.as_raw_fd() as u32, &iov, 1, offset, &mut done) } {
                    0 => Ok(done),
                    e => Err(errno(e)),
                }
            }
        }

        const S_IFREG: u32 = 0o100000;
        const S_IFDIR: u32 = 0o040000;
        const S_IFLNK: u32 = 0o120000;

        fn split(t: io::Result<std::time::SystemTime>) -> (i64, i64) {
            match t.ok().and_then(|t| t.duration_since(UNIX_EPOCH).ok()) {
                Some(d) => (d.as_secs() as i64, d.subsec_nanos() as i64),
                None => (0, 0),
            }
        }

        /// Unix metadata as far as the browser knows it: type, size and times.
        /// Files get the usual 0644, directories 0755; there is one owner (0).
        pub trait MetadataExt {
            fn dev(&self) -> u64;
            fn ino(&self) -> u64;
            fn mode(&self) -> u32;
            fn nlink(&self) -> u64;
            fn uid(&self) -> u32;
            fn gid(&self) -> u32;
            fn rdev(&self) -> u64;
            fn size(&self) -> u64;
            fn atime(&self) -> i64;
            fn atime_nsec(&self) -> i64;
            fn mtime(&self) -> i64;
            fn mtime_nsec(&self) -> i64;
            fn ctime(&self) -> i64;
            fn ctime_nsec(&self) -> i64;
            fn blocks(&self) -> u64;
        }

        impl MetadataExt for Metadata {
            fn dev(&self) -> u64 {
                0
            }
            fn ino(&self) -> u64 {
                0
            }
            fn mode(&self) -> u32 {
                let t = self.file_type();
                if t.is_dir() {
                    S_IFDIR | 0o755
                } else if t.is_symlink() {
                    S_IFLNK | 0o777
                } else {
                    S_IFREG | 0o644
                }
            }
            fn nlink(&self) -> u64 {
                1
            }
            fn uid(&self) -> u32 {
                0
            }
            fn gid(&self) -> u32 {
                0
            }
            fn rdev(&self) -> u64 {
                0
            }
            fn size(&self) -> u64 {
                self.len()
            }
            fn atime(&self) -> i64 {
                split(self.accessed().or_else(|_| self.modified())).0
            }
            fn atime_nsec(&self) -> i64 {
                split(self.accessed().or_else(|_| self.modified())).1
            }
            fn mtime(&self) -> i64 {
                split(self.modified()).0
            }
            fn mtime_nsec(&self) -> i64 {
                split(self.modified()).1
            }
            fn ctime(&self) -> i64 {
                self.mtime()
            }
            fn ctime_nsec(&self) -> i64 {
                self.mtime_nsec()
            }
            fn blocks(&self) -> u64 {
                self.len().div_ceil(512)
            }
        }

        /// The browser has no device files, FIFOs or sockets.
        pub trait FileTypeExt {
            fn is_block_device(&self) -> bool;
            fn is_char_device(&self) -> bool;
            fn is_fifo(&self) -> bool;
            fn is_socket(&self) -> bool;
        }

        impl FileTypeExt for FileType {
            fn is_block_device(&self) -> bool {
                false
            }
            fn is_char_device(&self) -> bool {
                false
            }
            fn is_fifo(&self) -> bool {
                false
            }
            fn is_socket(&self) -> bool {
                false
            }
        }

        /// Modes and open flags have no meaning in the browser's memory.
        pub trait OpenOptionsExt {
            fn mode(&mut self, mode: u32) -> &mut Self;
            fn custom_flags(&mut self, flags: i32) -> &mut Self;
        }

        impl OpenOptionsExt for OpenOptions {
            fn mode(&mut self, _mode: u32) -> &mut Self {
                self
            }
            fn custom_flags(&mut self, _flags: i32) -> &mut Self {
                self
            }
        }

        pub trait DirBuilderExt {
            fn mode(&mut self, mode: u32) -> &mut Self;
        }

        impl DirBuilderExt for DirBuilder {
            fn mode(&mut self, _mode: u32) -> &mut Self {
                self
            }
        }
    }
}
