// Lode Web's engine worker. Lode runs here, off the page's thread, so the page
// stays responsive while it compresses or hashes. Files are kept in this
// worker's memory (MemFS) and never leave the browser.

import { MemFS, runWasi } from './wasi.js';

const fs = new MemFS();
let modulePromise = null;
const engine = () => (modulePromise ??= WebAssembly.compileStreaming(fetch(new URL('../lode.wasm', import.meta.url))));

const ops = {
  async ready() {
    await engine();
    return { ok: true };
  },
  put({ path, data, mtime }) {
    fs.writeFile(path, new Uint8Array(data), mtime);
    return { ok: true };
  },
  get({ path }) {
    const bytes = fs.readFile(path).slice();
    return { result: { data: bytes.buffer }, transfer: [bytes.buffer] };
  },
  rm({ path }) {
    fs.remove(path);
    return { ok: true };
  },
  async run({ args, env }) {
    fs.mkdirp('/out');
    const { code, stdout, stderr } = runWasi(await engine(), fs, ['lodeweb', ...args], env || {});
    const line = stdout.trim().split('\n').pop() || '';
    let json;
    try {
      json = JSON.parse(line);
    } catch {
      json = { error: (stderr || line || `engine stopped (exit ${code})`).trim() };
    }
    return json;
  },
};

self.onmessage = async ({ data: { id, op, ...args } }) => {
  try {
    const r = await ops[op](args);
    const { result = r, transfer = [] } = r && 'transfer' in r ? r : { result: r };
    self.postMessage({ id, result }, transfer);
  } catch (e) {
    self.postMessage({ id, result: { error: e?.message || String(e) } });
  }
};
