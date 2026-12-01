// Lode Web's engine worker. Lode runs here, off the page's thread, so the page
// stays responsive while it compresses or hashes. Files are kept in this
// worker's memory (MemFS) and never leave the browser.
//
// Two engines, built from the same Lode source (see build.sh):
//   lode.wasm     single core. Runs in every browser.
//   lode-mt.wasm  multi-core. Each thread runs in its own Worker (thread.js)
//                 and they share one block of memory, so it needs a page the
//                 browser has isolated from other sites (the COOP and COEP
//                 headers in _headers). Used wherever the browser allows it,
//                 with as many threads as the device can spare (devicePlan).
//                 Even with one thread it is the better engine: its memory is
//                 capped, and it compresses as it writes, where the
//                 single-core engine keeps every block until the end.
//
// The page starts the thread workers for us (threads.js), because not every
// browser lets a worker start workers of its own; each one is connected
// straight to this worker by a MessageChannel.

import { MemFS, runWasi, createHost, withNosys, E } from './wasi.js';

const fs = new MemFS();
const compile = (file) => WebAssembly.compileStreaming(fetch(new URL(`../${file}`, import.meta.url)));
let single = null;
const singleEngine = () => (single ??= compile('lode.wasm'));
let multi = null;
const multiEngine = () => (multi ??= compile('lode-mt.wasm'));

const GiB = 2 ** 30;
const PAGE = 65536;

/**
 * How much of this device Lode Web may use. Lode would take every core;
 * here it leaves some for the page and the rest of the device, and much more
 * on phones, which slow down when hot and have little memory to spare:
 *   computers  all cores but one, at most 16
 *   phones     half the cores, at most 4
 *   2 GB of memory or less: one core;  4 GB or less: at most two
 * `budget` caps the multi-core engine's memory (it must be reserved up front):
 * half the device's memory, at most 2 GiB on phones and 4 GiB elsewhere.
 * Chromium reports memory (navigator.deviceMemory, at most 8); elsewhere it is
 * unknown and only the cores count.
 */
function devicePlan(want) {
  const cores = Math.max(1, navigator.hardwareConcurrency || 1);
  const mem = navigator.deviceMemory;
  const mobile = navigator.userAgentData?.mobile ?? /Android|iPhone|iPad|iPod|Mobi/i.test(navigator.userAgent);
  let threads = mobile ? Math.min(4, Math.floor(cores / 2)) : Math.min(16, cores - 1);
  if (mem !== undefined) threads = mem <= 2 ? 1 : mem <= 4 ? Math.min(threads, 2) : threads;
  if (want > 0) threads = Math.min(64, want); // ?threads=N in the page's address, for testing
  const isolated = self.crossOriginIsolated === true && typeof SharedArrayBuffer === 'function';
  if (!isolated) threads = 1;
  const cap = mobile ? 2 : 4;
  const budget = (mem !== undefined ? Math.min(cap, Math.max(1, mem / 2)) : cap) * GiB;
  return { threads: Math.max(1, threads), budget, isolated, multi: isolated };
}

let plan = devicePlan(0);
let manifest = null;

/** The run's shared memory and its maximum in bytes: the plan's budget, or less if the
 *  browser cannot reserve that much. Null if it cannot reserve even 512 MiB. */
function sharedMemory() {
  const min = manifest.threads.memory[0];
  const top = Math.min(manifest.threads.memory[1] ?? 65536, Math.floor(plan.budget / PAGE));
  for (let max = top; max >= Math.max(min, (512 << 20) / PAGE); max = Math.floor(max / 2)) {
    try {
      return { memory: new WebAssembly.Memory({ initial: min, maximum: max, shared: true }), bytes: max * PAGE };
    } catch {
      // try a smaller reservation
    }
  }
  return null;
}

/* ---------------------------------------------------------------- threads */

const idle = []; // thread workers waiting for work
let current = null; // the multi-core run in progress
let nextWorker = 1;

/** A new thread worker, started by the page. Messages to it wait until it is up. */
function threadWorker() {
  const { port1, port2 } = new MessageChannel();
  const w = { id: nextWorker++, port: port1, ctl: new Int32Array(new SharedArrayBuffer(8)) };
  port1.onmessage = ({ data }) => current?.message(w, data);
  self.postMessage({ thread: 'new', id: w.id, port: port2 }, [port2]);
  return w;
}
const stopWorker = (w) => self.postMessage({ thread: 'end', id: w.id });

/** Run the multi-core engine once; resolves like runWasi. */
function runThreaded(module, memory, args, env) {
  return new Promise((resolve) => {
    const host = createHost(fs, args, env);
    host.setMemory(memory);
    const busy = new Set();
    let nextTid = 1;
    let ended = false;
    // This worker is free while the threads work, so it reads their progress on a timer.
    const timer = setInterval(() => sendProgress({ ...host.progress(), multi: true }), 250);

    const start = (tid, arg, main = false) => {
      const w = idle.pop() || threadWorker();
      busy.add(w);
      w.port.postMessage({ module, memory, ctl: w.ctl.buffer, tid, arg, main });
    };
    const answer = (w, value) => {
      Atomics.store(w.ctl, 1, value);
      Atomics.store(w.ctl, 0, 1);
      Atomics.notify(w.ctl, 0);
    };
    const end = (code, error) => {
      if (ended) return;
      ended = true;
      current = null;
      clearInterval(timer);
      // Threads still running when the program ends were stopped by it (an error).
      for (const w of busy) stopWorker(w);
      while (idle.length > plan.threads + 1) stopWorker(idle.pop());
      const out = host.output();
      if (error) out.stderr += `${out.stderr ? '\n' : ''}${error}`;
      resolve({ code, ...out });
    };

    current = {
      message(w, m) {
        if (m.type === 'sys') {
          if (m.name === 'thread-spawn') {
            let tid = nextTid++;
            try {
              start(tid, m.args[0]);
            } catch {
              tid = -6; // EAGAIN: the browser would not start another worker
            }
            return answer(w, tid);
          }
          if (m.name === 'proc_exit') return end(m.args[0]);
          let r;
          try {
            r = (host.wasi[m.name] || (() => E.NOSYS))(...m.args);
          } catch (e) {
            return end(70, `engine: ${e?.message || e}`);
          }
          return answer(w, r ?? E.SUCCESS);
        }
        if (m.type === 'exit') {
          busy.delete(w);
          idle.push(w);
          if (m.main) end(0);
        } else if (m.type === 'error') {
          end(134, m.message);
        }
      },
      failed(w, message) {
        busy.delete(w);
        end(134, message);
      },
    };
    start(0, 0, true);
  });
}

/** Progress of the run in hand, for the page's progress bar. */
const sendProgress = (progress) => self.postMessage({ progress });

/* ---------------------------------------------------------------- calls */

const ops = {
  // `host`: the page can start thread workers (threads.js).
  async ready({ threads, host } = {}) {
    plan = devicePlan(Number(threads) || 0);
    manifest = await fetch(new URL('../lode.json', import.meta.url)).then((r) => r.json());
    if (!host || !manifest.threads) plan.multi = false;
    if (!plan.multi) plan.threads = 1;
    await (plan.multi ? multiEngine() : singleEngine());
    return { threads: plan.threads, isolated: plan.isolated };
  },
  // The page could not start a thread worker.
  threadError({ thread, message }) {
    const w = { id: thread };
    current?.failed(w, message || 'a thread could not start');
    return null;
  },
  // `data`: a File or Blob (read from as needed), or an ArrayBuffer.
  put({ path, data, mtime }) {
    fs.writeFile(path, data instanceof Blob ? data : new Uint8Array(data), mtime);
    return { ok: true };
  },
  get({ path }) {
    return { blob: fs.readFile(path) };
  },
  rm({ path }) {
    fs.remove(path);
    return { ok: true };
  },
  async run({ args, env = {} }) {
    fs.mkdirp('/out');
    const argv = ['lodeweb', ...args];
    let res = null;
    if (plan.multi) {
      const shared = sharedMemory();
      if (shared) {
        // Leave room beyond Lode's own budget for the program and its buffers.
        const limit = Math.floor(shared.bytes * 0.6);
        res = await runThreaded(await multiEngine(), shared.memory, argv, { ...env, LODE_THREADS: plan.threads, LODE_MEMORY: limit });
      } else {
        // The browser could not reserve the memory: one core, the single-core engine.
        plan.multi = false;
        plan.threads = 1;
      }
    }
    res ??= runWasi(await singleEngine(), fs, argv, env, sendProgress);
    const { code, stdout, stderr } = res;
    const line = stdout.trim().split('\n').pop() || '';
    try {
      return JSON.parse(line);
    } catch {
      return { error: (stderr || line || `engine stopped (exit ${code})`).trim() };
    }
  },
};

self.onmessage = async ({ data: { id, op, ...args } }) => {
  try {
    const r = await ops[op](args);
    if (id === undefined) return;
    const { result = r, transfer = [] } = r && 'transfer' in r ? r : { result: r };
    self.postMessage({ id, result }, transfer);
  } catch (e) {
    self.postMessage({ id, result: { error: e?.message || String(e) } });
  }
};
