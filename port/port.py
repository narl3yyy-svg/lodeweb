#!/usr/bin/env python3
"""Make a copy of Lode's core library build for WebAssembly (WASI).

    python3 port/port.py <path to lode checkout>

Edits the checkout in place (build.sh points it at a throwaway copy under
build/). Every edit is an exact text replacement that must match, so a change
upstream fails the build loudly instead of being patched wrongly.

What changes, and why:
  * std::os::unix  -> crate::compat::unix: the real thing on Unix, a small
    stand-in on WASI (port/compat.rs).
  * sys.rs         -> sys_wasi.rs on WASI: no users, xattrs or dlopen in a tab
    (port/sys_wasi.rs). On Linux the original sys.rs is still used.
  * File handles   -> WASI cannot duplicate one; the writer's copy of its
    temporary file is reopened at the same position instead.
  * threads        -> two engines are built. The multi-core one
    (wasm32-wasip1-threads, built with --cfg lodeweb_threads) uses real
    threads, each in its own Web Worker, as many as the page allows
    (LODE_THREADS). The single-core one
    (wasm32-wasip1) has none: par::join runs its halves in turn, Argon2 fills
    its lanes in turn, and the archive writer's worker and writer "threads"
    run when they are joined, with queues big enough to hold every block
    until then. On Linux all of this is unchanged.
"""

import pathlib
import re
import shutil
import sys

PORT = pathlib.Path(__file__).resolve().parent


def edit(path, old, new, count=1):
    text = path.read_text()
    found = text.count(old)
    if found != count:
        sys.exit(f"port.py: expected {count} match(es) in {path}, found {found}:\n{old}")
    path.write_text(text.replace(old, new))


def main():
    src = pathlib.Path(sys.argv[1]) / "crates" / "lode-core" / "src"
    if not (src / "lib.rs").exists():
        sys.exit("usage: port.py <lode checkout>")

    shutil.copy(PORT / "compat.rs", src / "compat.rs")
    shutil.copy(PORT / "sys_wasi.rs", src / "sys_wasi.rs")
    edit(
        src / "lib.rs",
        "pub mod sys;\n",
        "pub mod compat;\n"
        '#[cfg(not(target_os = "wasi"))]\npub mod sys;\n'
        '#[cfg(target_os = "wasi")]\n#[path = "sys_wasi.rs"]\npub mod sys;\n',
    )

    for f in src.rglob("*.rs"):
        if f.name in ("compat.rs", "sys_wasi.rs"):
            continue
        text = f.read_text()
        if "std::os::unix" in text:
            f.write_text(re.sub(r"\bstd::os::unix\b", "crate::compat::unix", text))

    # Threads.
    par = src / "par.rs"
    edit(
        par,
        "pub fn join<A: Send, B: Send>(a: impl FnOnce() -> A + Send, b: impl FnOnce() -> B + Send) -> (A, B) {\n",
        "pub fn join<A: Send, B: Send>(a: impl FnOnce() -> A + Send, b: impl FnOnce() -> B + Send) -> (A, B) {\n"
        "    if threads() <= 1 {\n"
        "        return (a(), b());\n"
        "    }\n",
    )
    edit(
        par,
        "pub fn threads() -> usize {\n    std::thread::available_parallelism().map(|n| n.get()).unwrap_or(1)\n}\n",
        "pub fn threads() -> usize {\n"
        '    #[cfg(target_os = "wasi")]\n'
        "    return wasi_threads();\n"
        '    #[cfg(not(target_os = "wasi"))]\n'
        "    std::thread::available_parallelism().map(|n| n.get()).unwrap_or(1)\n"
        "}\n",
    )
    par.write_text(par.read_text() + (PORT / "par_wasi.rs").read_text())

    edit(src / "crypto" / "argon2.rs", "            if lanes == 1 {\n                fill_segment(&mem, &params, pass, 0, slice);\n",
         "            if lanes == 1 || crate::par::threads() <= 1 {\n"
         "                for lane in 0..lanes {\n"
         "                    fill_segment(&mem, &params, pass, lane, slice);\n"
         "                }\n")

    w = src / "writer.rs"
    edit(w, "use std::thread::JoinHandle;\n", "use crate::par::JoinHandle;\n")
    edit(
        w,
        "let cpus = std::thread::available_parallelism().map(|n| n.get()).unwrap_or(1);",
        "let cpus = crate::par::threads();",
    )
    edit(w, "std::thread::spawn(move ||", "crate::par::spawn(move ||", count=2)
    # Progress for the page: bytes queued for compression (crate::par::PENDING).
    edit(
        w,
        "            self.send(Job::Data { seq: b.seq, class, raw: b.raw, chunks: b.chunks })?;\n",
        "            crate::par::PENDING.fetch_add(b.raw.len() as u64, std::sync::atomic::Ordering::Relaxed);\n"
        "            self.send(Job::Data { seq: b.seq, class, raw: b.raw, chunks: b.chunks })?;\n",
    )
    edit(
        w,
        "                let raw_len = raw.len() as u64;\n                drop(raw);\n",
        "                let raw_len = raw.len() as u64;\n"
        "                crate::par::PENDING.fetch_sub(raw_len, std::sync::atomic::Ordering::Relaxed);\n"
        "                // A call into the host: the single-core engine reports progress then.\n"
        "                let _ = std::time::SystemTime::now();\n"
        "                drop(raw);\n",
    )
    edit(w, "sync_channel::<Job>(nworkers)", "sync_channel::<Job>(crate::par::queue(nworkers))")
    edit(w, "sync_channel::<WriteMsg>(nworkers)", "sync_channel::<WriteMsg>(crate::par::queue(nworkers))")
    edit(
        w,
        "std::fs::set_permissions(tmp.path(), crate::compat::unix::fs::PermissionsExt::from_mode(mode))?;",
        "crate::compat::set_mode(tmp.path(), mode)?;",
    )
    edit(w, "let mut file = tmp.as_file().try_clone()?;", "let mut file = crate::compat::dup(tmp.as_file(), tmp.path())?;")
    edit(
        w,
        "file.write_all(&header_bytes)?;\n            let sink: Box<dyn Write + Send> = Box::new(BufWriter::with_capacity(8 << 20, file.try_clone()?));",
        "file.write_all(&header_bytes)?;\n            let sink: Box<dyn Write + Send> = Box::new(BufWriter::with_capacity(8 << 20, crate::compat::dup(&file, tmp.path())?));",
    )
    print("port.py: lode-core ported for WebAssembly (WASI)")


if __name__ == "__main__":
    main()
