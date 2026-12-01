// A small WASI (preview 1) host with an in-memory filesystem: just what Lode's
// engine uses. Nothing here touches the network or the real disk; files live in
// this worker's memory until the page is closed.
//
// The same host serves both engines. The single-core engine calls it directly
// (runWasi). In the multi-core engine every thread runs in its own Worker and
// sends its calls here (engine.js), so the files stay in one place; its memory
// is then a SharedArrayBuffer, which TextDecoder and getRandomValues refuse, so
// those go through copies.

export const E = { SUCCESS: 0, BADF: 8, EXIST: 20, INVAL: 28, ISDIR: 31, NOENT: 44, NOSYS: 52, NOTDIR: 54, NOTEMPTY: 55 };
const FT = { CHAR: 2, DIR: 3, FILE: 4, LINK: 7 };

export class ProcExit extends Error {
  constructor(code) {
    super(`exit ${code}`);
    this.code = code;
  }
}

let inoCounter = 1;
const now = () => BigInt(Date.now()) * 1_000_000n;

// File contents. Big files must not need one huge buffer (browsers refuse to
// make those, and doubling one to grow it needs twice the memory), so a file
// is a list of 16 MiB pieces. A file the visitor picked starts as their Blob
// and is read from it piece by piece when Lode asks (FileReaderSync: this runs
// in a worker), so a 4 GB input is never copied into memory. Pieces that are
// written to are copied out first; unwritten space reads as zeros.
const PIECE = 1 << 24;
const WINDOW = 4 << 20; // read-ahead from the visitor's file

class File {
  constructor(data = new Uint8Array(0), mtime = now()) {
    this.type = FT.FILE;
    this.mtime = mtime;
    this.ino = inoCounter++;
    this.pieces = [];
    if (data instanceof Blob) {
      this.blob = data;
      this.blobEnd = data.size; // bytes of the Blob still part of the file
      this.size = data.size;
    } else {
      this.blob = null;
      this.blobEnd = 0;
      this.size = 0;
      this.write(0, data);
    }
  }

  /** Bytes [a, b) of the Blob, through a small read-ahead window. */
  fromBlob(a, b) {
    const w = this.window;
    if (!w || a < w.start || b > w.start + w.data.length) {
      const end = Math.min(this.blobEnd, Math.max(b, a + WINDOW));
      const data = new Uint8Array(new FileReaderSync().readAsArrayBuffer(this.blob.slice(a, end)));
      if (data.length !== end - a) throw new Error('could not read the file (was it changed or removed?)');
      this.window = { start: a, data };
      return data.subarray(0, b - a);
    }
    return w.data.subarray(a - w.start, b - w.start);
  }

  /** Piece `i` to write to, copied from the Blob if it covered it. */
  piece(i) {
    let p = this.pieces[i];
    if (!p) {
      p = this.pieces[i] = new Uint8Array(PIECE);
      const a = i * PIECE;
      if (a < this.blobEnd) {
        const b = Math.min(this.blobEnd, a + PIECE);
        p.set(new Uint8Array(new FileReaderSync().readAsArrayBuffer(this.blob.slice(a, b))));
      }
    }
    return p;
  }

  /** Copy bytes from `pos` into `dst`; returns how many (fewer at the end). */
  read(pos, dst) {
    const n = Math.max(0, Math.min(dst.length, this.size - pos));
    for (let done = 0; done < n; ) {
      const at = pos + done;
      const i = Math.floor(at / PIECE);
      const off = at - i * PIECE;
      const len = Math.min(n - done, PIECE - off);
      const part = dst.subarray(done, done + len);
      const p = this.pieces[i];
      if (p) part.set(p.subarray(off, off + len));
      else if (at < this.blobEnd) {
        const b = Math.min(at + len, this.blobEnd);
        part.set(this.fromBlob(at, b));
        part.fill(0, b - at);
      } else part.fill(0);
      done += len;
    }
    return n;
  }

  /** Write `src` at `pos` (a gap reads as zeros). */
  write(pos, src) {
    for (let done = 0; done < src.length; ) {
      const at = pos + done;
      const i = Math.floor(at / PIECE);
      const off = at - i * PIECE;
      const len = Math.min(src.length - done, PIECE - off);
      this.piece(i).set(src.subarray(done, done + len), off);
      done += len;
    }
    this.size = Math.max(this.size, pos + src.length);
  }

  /** Set the length; bytes past it are dropped, so growing again adds zeros. */
  truncate(n) {
    if (n < this.size) {
      const i = Math.floor(n / PIECE);
      this.pieces[i]?.fill(0, n - i * PIECE);
      this.pieces.length = Math.min(this.pieces.length, i + 1);
      this.blobEnd = Math.min(this.blobEnd, n);
      this.window = null;
    }
    this.size = n;
  }

  /** The contents as a Blob, for a download (the browser may keep it on disk). */
  toBlob() {
    const parts = [];
    for (let a = 0; a < this.size; a += PIECE) {
      const len = Math.min(PIECE, this.size - a);
      const p = this.pieces[a / PIECE];
      if (p) parts.push(len === PIECE ? p : p.slice(0, len));
      else if (a < this.blobEnd) {
        const b = Math.min(a + len, this.blobEnd);
        parts.push(this.blob.slice(a, b));
        if (b < a + len) parts.push(new Uint8Array(a + len - b));
      } else parts.push(new Uint8Array(len));
    }
    return new Blob(parts);
  }
}

class Dir {
  constructor(mtime = now()) {
    this.type = FT.DIR;
    this.children = new Map();
    this.mtime = mtime;
    this.ino = inoCounter++;
  }
}

/** The filesystem: a tree of Dir and File nodes under "/". */
export class MemFS {
  constructor() {
    this.root = new Dir();
  }

  static split(path) {
    return path.split('/').filter((p) => p && p !== '.');
  }

  /** Resolve `parts` from `dir`. Returns { parent, name, node }. */
  walk(dir, parts) {
    let cur = dir;
    const stack = [];
    for (let i = 0; i < parts.length - 1; i++) {
      const p = parts[i];
      if (p === '..') {
        cur = stack.pop() || this.root;
        continue;
      }
      const next = cur.children.get(p);
      if (!next) return { error: E.NOENT };
      if (next.type !== FT.DIR) return { error: E.NOTDIR };
      stack.push(cur);
      cur = next;
    }
    const name = parts[parts.length - 1];
    if (name === undefined) return { parent: null, name: '', node: dir };
    if (name === '..') return { parent: null, name: '', node: stack.pop() || this.root };
    return { parent: cur, name, node: cur.children.get(name) };
  }

  lookup(path) {
    return this.walk(this.root, MemFS.split(path)).node;
  }

  mkdirp(path) {
    let cur = this.root;
    for (const p of MemFS.split(path)) {
      let next = cur.children.get(p);
      if (!next) cur.children.set(p, (next = new Dir()));
      if (next.type !== FT.DIR) throw new Error(`${path}: not a directory`);
      cur = next;
    }
    return cur;
  }

  /** `data`: a Uint8Array, or a Blob (a file the visitor picked), read when needed. */
  writeFile(path, data, mtimeMs) {
    const parts = MemFS.split(path);
    const dir = this.mkdirp(parts.slice(0, -1).join('/'));
    dir.children.set(parts[parts.length - 1], new File(data, mtimeMs ? BigInt(Math.round(mtimeMs)) * 1_000_000n : now()));
  }

  /** The file's contents as a Blob. */
  readFile(path) {
    const n = this.lookup(path);
    if (!n || n.type !== FT.FILE) throw new Error(`${path}: no such file`);
    return n.toBlob();
  }

  remove(path) {
    const parts = MemFS.split(path);
    if (!parts.length) {
      this.root = new Dir();
      return;
    }
    const { parent, name } = this.walk(this.root, parts);
    parent?.children.delete(name);
  }
}

/** The current time in nanoseconds, written at `ptr`. */
export function clockInto(memory, ptr) {
  new DataView(memory.buffer).setBigUint64(ptr, BigInt(Math.round((performance.timeOrigin + performance.now()) * 1e6)), true);
  return E.SUCCESS;
}

/** `len` cryptographically random bytes at `ptr` (through a copy: memory may be shared). */
export function randomInto(memory, ptr, len) {
  for (let off = 0; off < len; off += 65536) {
    const part = crypto.getRandomValues(new Uint8Array(Math.min(65536, len - off)));
    new Uint8Array(memory.buffer).set(part, ptr + off);
  }
  return E.SUCCESS;
}

/** Calls the module makes that this host does not offer answer "not supported". */
export const withNosys = (wasi) => new Proxy(wasi, { get: (t, k) => t[k] || (() => E.NOSYS) });

/**
 * The WASI calls for one run of the engine: `args` and `env` in; stdout and
 * stderr collected. Call setMemory with the module's memory before it runs.
 */
export function createHost(fs, args, env = {}) {
  let memory;
  const view = () => new DataView(memory.buffer);
  const u8 = () => new Uint8Array(memory.buffer);
  const enc = new TextEncoder();
  const dec = new TextDecoder();
  const out = { stdout: [], stderr: [] };
  const str = (ptr, len) => dec.decode(u8().slice(ptr, ptr + len));

  // fd table: 0-2 stdio, 3 the preopened root "/".
  const fds = new Map([
    [0, { kind: 'stdio' }],
    [1, { kind: 'stdio', sink: out.stdout }],
    [2, { kind: 'stdio', sink: out.stderr }],
    [3, { kind: 'node', node: fs.root, pos: 0, preopen: '/' }],
  ]);
  let nextFd = 4;

  const resolve = (dirfd, ptr, len) => {
    const d = fds.get(dirfd);
    if (!d || d.kind !== 'node' || d.node.type !== FT.DIR) return { error: E.BADF };
    const path = str(ptr, len);
    const base = path.startsWith('/') ? fs.root : d.node;
    return fs.walk(base, MemFS.split(path));
  };

  const filestat = (buf, node) => {
    const v = view();
    v.setBigUint64(buf, 0n, true);
    v.setBigUint64(buf + 8, BigInt(node.ino), true);
    v.setUint8(buf + 16, node.type);
    v.setBigUint64(buf + 24, 1n, true);
    v.setBigUint64(buf + 32, BigInt(node.type === FT.FILE ? node.size : 0), true);
    v.setBigUint64(buf + 40, node.mtime, true);
    v.setBigUint64(buf + 48, node.mtime, true);
    v.setBigUint64(buf + 56, node.mtime, true);
  };

  const iovs = (ptr, n) => {
    const v = view();
    const list = [];
    for (let i = 0; i < n; i++) list.push([v.getUint32(ptr + i * 8, true), v.getUint32(ptr + i * 8 + 4, true)]);
    return list;
  };

  // Copy file bytes from `pos` into the iovecs; returns how many were copied.
  const readAt = (f, pos, iov, n) => {
    let total = 0;
    for (const [buf, len] of iovs(iov, n)) {
      // Shared memory (multi-core engine) cannot be the target of every copy, so read via a buffer.
      const tmp = new Uint8Array(Math.min(len, Math.max(0, f.size - pos)));
      const take = f.read(pos, tmp);
      u8().set(tmp, buf);
      pos += take;
      total += take;
      if (take < len) break;
    }
    return total;
  };
  // Write `data` at `pos` (a gap is zero-filled); returns the position after it.
  const writeAt = (f, pos, data) => {
    f.write(pos, data);
    f.mtime = now();
    return pos + data.length;
  };

  // Progress. The engine announces where Lode's counters are in its memory with a
  // "\x01progress {json}" line on stderr; `written` counts bytes written to files
  // (for work Lode itself does not count, like unpacking one file).
  let layout = null;
  let written = 0;
  const progressAt = (data) => {
    const line = dec.decode(data.slice());
    if (!line.startsWith('\x01progress ')) return false;
    try {
      layout = JSON.parse(line.slice(10));
    } catch {
      return false;
    }
    return true;
  };
  const progress = () => {
    const p = { written };
    if (layout && memory) {
      const v = view();
      const at = (k) => Number(v.getBigUint64(layout.addr + layout[k], true));
      for (const k of ['total_files', 'total_bytes', 'files_done', 'bytes_read', 'bytes_written', 'stage_done', 'stage_total']) p[k] = at(k);
      p.stage = v.getUint8(layout.addr + layout.stage);
      if (layout.pending) p.pending = Number(v.getBigUint64(layout.pending, true));
    }
    return p;
  };

  const argBytes = args.map((a) => enc.encode(a + '\0'));
  const envBytes = Object.entries(env).map(([k, v]) => enc.encode(`${k}=${v}\0`));
  const putList = (list, ptrs, buf) => {
    const v = view();
    const m = u8();
    for (const b of list) {
      v.setUint32(ptrs, buf, true);
      m.set(b, buf);
      ptrs += 4;
      buf += b.length;
    }
    return E.SUCCESS;
  };
  const sizes = (list, countPtr, sizePtr) => {
    const v = view();
    v.setUint32(countPtr, list.length, true);
    v.setUint32(sizePtr, list.reduce((s, b) => s + b.length, 0), true);
    return E.SUCCESS;
  };

  const wasi = {
    args_sizes_get: (c, s) => sizes(argBytes, c, s),
    args_get: (p, b) => putList(argBytes, p, b),
    environ_sizes_get: (c, s) => sizes(envBytes, c, s),
    environ_get: (p, b) => putList(envBytes, p, b),
    clock_time_get: (_id, _precision, ptr) => clockInto(memory, ptr),
    random_get: (ptr, len) => randomInto(memory, ptr, len),
    proc_exit: (code) => {
      throw new ProcExit(code);
    },
    sched_yield: () => E.SUCCESS,

    fd_prestat_get: (fd, ptr) => {
      const d = fds.get(fd);
      if (!d?.preopen) return E.BADF;
      const v = view();
      v.setUint8(ptr, 0);
      v.setUint32(ptr + 4, enc.encode(d.preopen).length, true);
      return E.SUCCESS;
    },
    fd_prestat_dir_name: (fd, ptr, len) => {
      const d = fds.get(fd);
      if (!d?.preopen) return E.BADF;
      u8().set(enc.encode(d.preopen).subarray(0, len), ptr);
      return E.SUCCESS;
    },
    fd_fdstat_get: (fd, ptr) => {
      const d = fds.get(fd);
      if (!d) return E.BADF;
      const v = view();
      v.setUint8(ptr, d.kind === 'stdio' ? FT.CHAR : d.node.type);
      v.setUint16(ptr + 2, d.append ? 1 : 0, true);
      v.setBigUint64(ptr + 8, 0xffffffffn, true);
      v.setBigUint64(ptr + 16, 0xffffffffn, true);
      return E.SUCCESS;
    },
    fd_filestat_get: (fd, ptr) => {
      const d = fds.get(fd);
      if (!d) return E.BADF;
      if (d.kind === 'stdio') {
        view().setUint8(ptr + 16, FT.CHAR);
        return E.SUCCESS;
      }
      filestat(ptr, d.node);
      return E.SUCCESS;
    },
    fd_filestat_set_size: (fd, size) => {
      const d = fds.get(fd);
      if (d?.node?.type !== FT.FILE) return E.BADF;
      d.node.truncate(Number(size));
      return E.SUCCESS;
    },
    fd_close: (fd) => (fds.delete(fd) ? E.SUCCESS : E.BADF),
    fd_sync: () => E.SUCCESS,

    fd_seek: (fd, offset, whence, ptr) => {
      const d = fds.get(fd);
      if (!d || d.kind !== 'node') return E.BADF;
      const base = whence === 0 ? 0 : whence === 1 ? d.pos : d.node.size ?? 0;
      const pos = base + Number(offset);
      if (pos < 0) return E.INVAL;
      d.pos = pos;
      view().setBigUint64(ptr, BigInt(pos), true);
      return E.SUCCESS;
    },
    fd_read: (fd, iov, n, nread) => {
      const d = fds.get(fd);
      if (!d) return E.BADF;
      if (d.kind === 'stdio') {
        view().setUint32(nread, 0, true);
        return E.SUCCESS;
      }
      if (d.node.type !== FT.FILE) return E.ISDIR;
      const total = readAt(d.node, d.pos, iov, n);
      d.pos += total;
      view().setUint32(nread, total, true);
      return E.SUCCESS;
    },
    fd_pread: (fd, iov, n, offset, nread) => {
      const d = fds.get(fd);
      if (d?.kind !== 'node') return E.BADF;
      if (d.node.type !== FT.FILE) return E.ISDIR;
      view().setUint32(nread, readAt(d.node, Number(offset), iov, n), true);
      return E.SUCCESS;
    },
    fd_pwrite: (fd, iov, n, offset, nwritten) => {
      const d = fds.get(fd);
      if (d?.kind !== 'node') return E.BADF;
      if (d.node.type !== FT.FILE) return E.ISDIR;
      let pos = Number(offset);
      for (const [buf, len] of iovs(iov, n)) pos = writeAt(d.node, pos, u8().subarray(buf, buf + len));
      written += pos - Number(offset);
      view().setUint32(nwritten, pos - Number(offset), true);
      return E.SUCCESS;
    },
    fd_write: (fd, iov, n, nwritten) => {
      const d = fds.get(fd);
      if (!d) return E.BADF;
      let total = 0;
      for (const [buf, len] of iovs(iov, n)) {
        const data = u8().subarray(buf, buf + len);
        if (d.kind === 'stdio') {
          // The engine's progress announcement is for the host, not the output.
          if (!(fd === 2 && data[0] === 1 && progressAt(data))) d.sink?.push(data.slice());
        } else {
          if (d.node.type !== FT.FILE) return E.ISDIR;
          if (d.append) d.pos = d.node.size;
          d.pos = writeAt(d.node, d.pos, data);
          written += len;
        }
        total += len;
      }
      view().setUint32(nwritten, total, true);
      return E.SUCCESS;
    },
    fd_readdir: (fd, buf, bufLen, cookie, usedPtr) => {
      const d = fds.get(fd);
      if (d?.node?.type !== FT.DIR) return E.NOTDIR;
      const entries = [['.', d.node], ['..', d.node], ...d.node.children];
      let used = 0;
      const m = u8();
      const v = view();
      for (let i = Number(cookie); i < entries.length && used < bufLen; i++) {
        const [name, node] = entries[i];
        const nb = enc.encode(name);
        const head = new DataView(new ArrayBuffer(24));
        head.setBigUint64(0, BigInt(i + 1), true);
        head.setBigUint64(8, BigInt(node.ino), true);
        head.setUint32(16, nb.length, true);
        head.setUint8(20, node.type);
        const rec = new Uint8Array(24 + nb.length);
        rec.set(new Uint8Array(head.buffer), 0);
        rec.set(nb, 24);
        const fit = Math.min(rec.length, bufLen - used);
        m.set(rec.subarray(0, fit), buf + used);
        used += fit;
      }
      v.setUint32(usedPtr, used, true);
      return E.SUCCESS;
    },

    path_open: (dirfd, _dirflags, ptr, len, oflags, _rb, _ri, fdflags, fdOut) => {
      const r = resolve(dirfd, ptr, len);
      if (r.error) return r.error;
      let node = r.node;
      const CREAT = 1, DIRECTORY = 2, EXCL = 4, TRUNC = 8;
      if (node && oflags & EXCL && oflags & CREAT) return E.EXIST;
      if (!node) {
        if (!(oflags & CREAT) || !r.parent) return E.NOENT;
        node = new File();
        r.parent.children.set(r.name, node);
      }
      if (oflags & DIRECTORY && node.type !== FT.DIR) return E.NOTDIR;
      if (oflags & TRUNC && node.type === FT.FILE) node.truncate(0);
      const fd = nextFd++;
      fds.set(fd, { kind: 'node', node, pos: 0, append: !!(fdflags & 1) });
      view().setUint32(fdOut, fd, true);
      return E.SUCCESS;
    },
    path_filestat_get: (dirfd, _flags, ptr, len, buf) => {
      const r = resolve(dirfd, ptr, len);
      if (r.error) return r.error;
      if (!r.node) return E.NOENT;
      filestat(buf, r.node);
      return E.SUCCESS;
    },
    path_readlink: () => E.INVAL, // no symlinks in the browser's filesystem
    path_rename: (ofd, optr, olen, nfd, nptr, nlen) => {
      const a = resolve(ofd, optr, olen);
      const b = resolve(nfd, nptr, nlen);
      if (a.error || b.error) return a.error || b.error;
      if (!a.node || !a.parent || !b.parent) return E.NOENT;
      if (b.node?.type === FT.DIR && b.node.children.size) return E.NOTEMPTY;
      a.parent.children.delete(a.name);
      b.parent.children.set(b.name, a.node);
      return E.SUCCESS;
    },
    path_unlink_file: (dirfd, ptr, len) => {
      const r = resolve(dirfd, ptr, len);
      if (r.error) return r.error;
      if (!r.node) return E.NOENT;
      if (r.node.type === FT.DIR) return E.ISDIR;
      r.parent.children.delete(r.name);
      return E.SUCCESS;
    },
  };

  const join = (chunks) => dec.decode(chunks.length === 1 ? chunks[0] : new Uint8Array(chunks.flatMap((c) => [...c])));
  return {
    wasi,
    setMemory: (m) => (memory = m),
    progress,
    output: () => ({ stdout: join(out.stdout), stderr: join(out.stderr) }),
  };
}

/**
 * Run the single-core engine once: `args` and `env` in, { code, stdout, stderr } out.
 * The engine runs on this thread, so `onProgress` is called from its calls into the
 * host, at most every `every` ms.
 */
export function runWasi(module, fs, args, env = {}, onProgress = null, every = 250) {
  const host = createHost(fs, args, env);
  let last = performance.now();
  const tick = () => {
    const t = performance.now();
    if (t - last >= every) {
      last = t;
      onProgress(host.progress());
    }
  };
  const calls = onProgress
    ? Object.fromEntries(Object.entries(host.wasi).map(([k, f]) => [k, (...a) => (tick(), f(...a))]))
    : host.wasi;
  const instance = new WebAssembly.Instance(module, { wasi_snapshot_preview1: withNosys(calls) });
  host.setMemory(instance.exports.memory);
  let code = 0;
  try {
    instance.exports._start();
  } catch (e) {
    if (e instanceof ProcExit) code = e.code;
    else throw e;
  }
  return { code, ...host.output() };
}
