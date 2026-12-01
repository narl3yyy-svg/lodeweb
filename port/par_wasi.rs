
// ---------------------------------------------------------------------------
// Added by Lode Web's build (port/par_wasi.rs), not part of upstream Lode.
// The archive writer's pipeline threads. On Linux, and in Lode Web's
// multi-core engine (wasm32-wasip1-threads, where the page gives every thread
// a Web Worker), these are real threads. In the single-core engine, where
// there are none, each one runs when it is joined (workers first, then the
// writer, which is the order the writer joins them in).

#[cfg(not(all(target_os = "wasi", not(lodeweb_threads))))]
pub use std::thread::{spawn, JoinHandle};

/// Capacity of a pipeline queue: as upstream with threads; without them every
/// block waits in the queue until the deferred workers run.
pub fn queue(n: usize) -> usize {
    if cfg!(all(target_os = "wasi", not(lodeweb_threads))) {
        1 << 16
    } else {
        n
    }
}

/// Threads in the browser: as many as the page allows (LODE_THREADS, chosen
/// from the device's cores and memory), one in the single-core engine.
#[cfg(target_os = "wasi")]
fn wasi_threads() -> usize {
    static N: std::sync::OnceLock<usize> = std::sync::OnceLock::new();
    *N.get_or_init(|| {
        if cfg!(lodeweb_threads) {
            std::env::var("LODE_THREADS").ok().and_then(|v| v.parse().ok()).unwrap_or(1).clamp(1, 64)
        } else {
            1
        }
    })
}

#[cfg(all(target_os = "wasi", not(lodeweb_threads)))]
pub struct JoinHandle<T>(Box<dyn FnOnce() -> T + Send>);

#[cfg(all(target_os = "wasi", not(lodeweb_threads)))]
impl<T> JoinHandle<T> {
    pub fn join(self) -> std::thread::Result<T> {
        std::panic::catch_unwind(std::panic::AssertUnwindSafe(self.0))
    }
}

#[cfg(all(target_os = "wasi", not(lodeweb_threads)))]
pub fn spawn<F: FnOnce() -> T + Send + 'static, T: Send + 'static>(f: F) -> JoinHandle<T> {
    JoinHandle(Box::new(f))
}

/// Bytes of file data waiting to be compressed: added when the archive writer
/// queues a block, removed when a worker has compressed it. Lode Web's page
/// subtracts this from the bytes read to show how far compression has got
/// (reading runs ahead of it by up to one block per worker).
pub static PENDING: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(0);
