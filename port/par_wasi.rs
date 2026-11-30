
// ---------------------------------------------------------------------------
// Added by Lode Web's build (port/par_wasi.rs), not part of upstream Lode.
// The archive writer's pipeline threads. On Linux these are real threads; in
// the browser, where there are none, each one runs when it is joined (workers
// first, then the writer, which is the order the writer joins them in).

#[cfg(not(target_os = "wasi"))]
pub use std::thread::{spawn, JoinHandle};

/// Capacity of a pipeline queue: as upstream with threads; without them every
/// block waits in the queue until the deferred workers run.
pub fn queue(n: usize) -> usize {
    if cfg!(target_os = "wasi") {
        1 << 16
    } else {
        n
    }
}

#[cfg(target_os = "wasi")]
pub struct JoinHandle<T>(Box<dyn FnOnce() -> T + Send>);

#[cfg(target_os = "wasi")]
impl<T> JoinHandle<T> {
    pub fn join(self) -> std::thread::Result<T> {
        std::panic::catch_unwind(std::panic::AssertUnwindSafe(self.0))
    }
}

#[cfg(target_os = "wasi")]
pub fn spawn<F: FnOnce() -> T + Send + 'static, T: Send + 'static>(f: F) -> JoinHandle<T> {
    JoinHandle(Box::new(f))
}
