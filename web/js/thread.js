// One thread of Lode Web's multi-core engine. The page starts this worker and
// hands it a MessagePort to the engine worker (engine.js), which sends it the
// compiled engine and the run's shared memory, and keeps it for later threads
// once this one ends. Files live in the engine worker, so every file call is
// sent there and this thread waits for the answer: it may block, as Lode's
// threads do, because it is not the page's thread.

import { clockInto, randomInto } from './wasi.js';

self.onmessage = ({ data: { port } }) => {
  port.onmessage = ({ data }) => run(port, data);
};

function run(port, { module, memory, ctl: buf, tid, arg, main }) {
  const ctl = new Int32Array(buf); // [answered, result]
  const call = (name, args) => {
    Atomics.store(ctl, 0, 0);
    port.postMessage({ type: 'sys', name, args });
    Atomics.wait(ctl, 0, 0);
    return Atomics.load(ctl, 1);
  };
  // Calls that need no files are answered here.
  const local = {
    clock_time_get: (_id, _precision, ptr) => clockInto(memory, ptr),
    random_get: (ptr, len) => randomInto(memory, ptr, len),
    sched_yield: () => 0,
  };
  const wasi = new Proxy(local, { get: (t, name) => t[name] || ((...args) => call(name, args)) });
  try {
    const instance = new WebAssembly.Instance(module, {
      env: { memory },
      wasi: { 'thread-spawn': (startArg) => call('thread-spawn', [startArg]) },
      wasi_snapshot_preview1: wasi,
    });
    if (main) instance.exports._start();
    else instance.exports.wasi_thread_start(tid, arg);
    port.postMessage({ type: 'exit', main });
  } catch (e) {
    port.postMessage({ type: 'error', message: String(e?.message || e) });
  }
}
