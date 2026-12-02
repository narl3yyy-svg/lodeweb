// Lode Web: the page. All archive work happens in the engine worker (engine.js).

import { hostThreads } from './threads.js';

const $ = (s, el = document) => el.querySelector(s);
const $$ = (s, el = document) => [...el.querySelectorAll(s)];

/* ---------------------------------------------------------------- engine */
const worker = new Worker(new URL('./engine.js', import.meta.url), { type: 'module' });
const threads = hostThreads(worker);
let seq = 0;
const pending = new Map();
let onProgress = null; // the busy box's progress bar, while a job runs
worker.onmessage = ({ data }) => {
  if (threads(data)) return;
  if (data.progress) return onProgress?.(data.progress);
  if (/WebAssembly is not defined/.test(data.result?.error || '')) {
    const n = $('[data-no-wasm]');
    n.hidden = false;
    n.scrollIntoView({ block: 'start' });
  }
  pending.get(data.id)?.(data.result);
  pending.delete(data.id);
};
const call = (op, args = {}, transfer = []) =>
  new Promise((resolve) => {
    const id = ++seq;
    pending.set(id, resolve);
    worker.postMessage({ id, op, ...args }, transfer);
  });
const run = (args, env) => call('run', { args, env });

/* ---------------------------------------------------------------- helpers */
const fmtBytes = (n) => {
  if (!(n > 0)) return '0 B';
  const u = ['B', 'KB', 'MB', 'GB', 'TB'];
  const i = Math.min(u.length - 1, Math.floor(Math.log(n) / Math.log(1024)));
  return `${(n / 1024 ** i).toFixed(i === 0 ? 0 : n / 1024 ** i < 10 ? 1 : 0)} ${u[i]}`;
};
const fmtDate = (sec) => (sec ? new Date(sec * 1000).toLocaleDateString(undefined, { year: 'numeric', month: 'short', day: 'numeric' }) : '');
const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
const ICON = {
  dir: '<svg viewBox="0 0 24 24"><path d="M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2Z"/></svg>',
  file: '<svg viewBox="0 0 24 24"><path d="M14 3H7a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2V8Z"/><path d="M14 3v5h5"/></svg>',
  link: '<svg viewBox="0 0 24 24"><path d="M10 14a4 4 0 0 0 5.7 0l3-3a4 4 0 0 0-5.7-5.7l-1 1"/><path d="M14 10a4 4 0 0 0-5.7 0l-3 3a4 4 0 0 0 5.7 5.7l1-1"/></svg>',
  dl: '<svg viewBox="0 0 24 24"><path d="M12 4v12m0 0-4-4m4 4 4-4M4 20h16"/></svg>',
  x: '<svg viewBox="0 0 24 24"><path d="M6 6l12 12M18 6 6 18"/></svg>',
  ok: '<svg viewBox="0 0 24 24"><circle cx="12" cy="12" r="9"/><path d="m8 12 3 3 5-6"/></svg>',
  warn: '<svg viewBox="0 0 24 24"><path d="M12 3 2 20h20Z"/><path d="M12 10v4m0 3v.01"/></svg>',
};

const busy = {
  el: $('[data-busy]'),
  text: $('[data-busy-text]'),
  sub: $('[data-busy-sub]'),
  spinner: $('.busy .spinner'),
  meter: $('[data-meter]'),
  bar: $('[data-meter-bar]'),
  step: $('[data-meter-step]'),
  detail: $('[data-meter-detail]'),
};

/* What the engine's progress reports mean for each kind of job. A track turns a
   report into { step, done, total } (done null: under way, length unknown), or
   null while there is nothing to show yet. */
const tracks = {
  create: (encrypt) => (p) => {
    if (p.stage === undefined) return null;
    if (p.stage === 2) return { step: 'Adding recovery data', done: p.stage_done, total: p.stage_total };
    if (p.stage === 3) return { step: 'Saving the archive', done: null };
    if (p.stage === 4) return tracks.verify(p);
    if (!p.total_bytes) return { step: 'Looking through your files', done: null };
    // How far compression has got: bytes read, less those still waiting to be compressed.
    // (The one-core engine reads everything first, then compresses block by block.)
    const step = `Compressing${encrypt ? ' and encrypting' : ''}${p.multi ? '' : ' on one core'}`;
    return { step, done: Math.max(0, p.bytes_read - (p.pending || 0)), total: p.total_bytes };
  },
  verify: (p) => (p.stage_total ? { step: 'Checking every byte', done: p.stage_done, total: p.stage_total } : null),
  // Unpacking a file or packing a .zip: bytes written out of about `total`.
  written: (step, total) => (p) => (total > 0 ? { step, done: Math.min(p.written, total), total } : null),
};

const fmtLeft = (s) => {
  if (s < 10) return 'a few seconds left';
  if (s < 60) return `about ${Math.round(s / 5) * 5} s left`;
  if (s < 3600) return `about ${Math.round(s / 60)} min left`;
  return `about ${Math.floor(s / 3600)} h ${Math.round((s % 3600) / 60)} min left`;
};

/** Show `m` ({ step, done, total }) in the busy box; `since` keeps the rate per step. */
function showProgress(m, since) {
  if (!m) return;
  busy.meter.hidden = false;
  busy.spinner.hidden = true;
  busy.step.textContent = m.step;
  const now = performance.now();
  if (since.step !== m.step) Object.assign(since, { step: m.step, t: now, done: m.done ?? 0, max: 0 });
  // Never move backwards (a block can be counted as read, then as queued).
  if (m.done !== null) m.done = since.max = Math.max(since.max, m.done);
  if (m.done === null || !(m.total > 0)) {
    busy.bar.classList.add('is-waiting');
    busy.bar.removeAttribute('aria-valuenow');
    busy.detail.textContent = '';
    return;
  }
  const pct = Math.min(100, (m.done / m.total) * 100);
  busy.bar.classList.remove('is-waiting');
  busy.bar.firstElementChild.style.width = `${pct}%`;
  busy.bar.setAttribute('aria-valuenow', String(Math.floor(pct)));
  let detail = `${Math.floor(pct)}% · ${fmtBytes(m.done)} of ${fmtBytes(m.total)}`;
  // Lode works in blocks of up to 16 MB, one per core, so progress comes in steps; only
  // estimate the time once a fair share of the work is done.
  const secs = (now - since.t) / 1000;
  const gained = m.done - since.done;
  if (secs >= 2 && gained >= Math.min(m.total - since.done, Math.max(m.total * 0.05, 32 << 20)) && gained > 0) {
    const rate = gained / secs; // bytes per second in this step
    detail += ` · ${fmtBytes(rate)}/s · ${fmtLeft((m.total - m.done) / rate)}`;
  } else if (secs >= 2) detail += ' · working out the time left…';
  busy.detail.textContent = detail;
}

// Show the busy box while `fn` runs, with a progress bar when `track` (see tracks)
// can read the engine's progress. Anything `fn` throws comes back as { error }, so the
// caller reports it instead of the box just disappearing.
async function working(text, sub, fn, track = null) {
  busy.text.textContent = text;
  busy.sub.textContent = sub || '';
  busy.meter.hidden = true;
  busy.spinner.hidden = false;
  busy.bar.firstElementChild.style.width = '0';
  busy.el.hidden = false;
  const since = {};
  onProgress = track ? (p) => showProgress(track(p), since) : null;
  await new Promise((r) => requestAnimationFrame(() => setTimeout(r, 30)));
  try {
    return await fn();
  } catch (e) {
    return { error: e?.message || String(e) };
  } finally {
    onProgress = null;
    busy.el.hidden = true;
  }
}

/** The browser's and Lode's error messages, put plainly where they are cryptic. */
function plainError(msg) {
  if (/could not be found|NotFoundError/i.test(msg))
    return 'the file could not be read. It may have been moved, renamed or deleted since you chose it (or it is a folder, not a file).';
  if (/could not be read|NotReadableError|permission problems/i.test(msg))
    return 'the file could not be read. It may have changed since you chose it: choose it again.';
  return msg.replace(/^engine: (Failed to execute '\w+' on '\w+': )?/, '');
}

/** About how many bytes the files under `prefix` ('' for all) unpack to. */
const sizeUnder = (prefix) =>
  state.entries.filter((e) => e.k === 'file' && (!prefix || e.p === prefix || e.p.startsWith(`${prefix}/`))).reduce((n, e) => n + e.s, 0);

let toastTimer;
function toast(msg) {
  const t = $('[data-toast]');
  t.textContent = msg;
  t.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => (t.hidden = true), 4200);
}

/** Hand a file to the browser's download (it never leaves this device). */
function download(blob, name) {
  const url = URL.createObjectURL(blob);
  const a = Object.assign(document.createElement('a'), { href: url, download: name });
  document.body.append(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 60_000);
}

async function save(path, name) {
  const r = await call('get', { path });
  if (r.error) {
    toast(r.error);
    return null;
  }
  download(r.blob, name);
  call('rm', { path });
  return r.blob;
}

// The archive just made, kept in this tab's memory so it can be downloaded again
// (browsers sometimes block a download that starts on its own after a long wait).
let made = null;

/* ---------------------------------------------------------------- theme */
const root = document.documentElement;
try {
  const t = localStorage.getItem('lodeweb-theme');
  if (t) root.dataset.theme = t;
} catch {}
$('[data-theme-toggle]').addEventListener('click', () => {
  const dark = root.dataset.theme ? root.dataset.theme === 'dark' : matchMedia('(prefers-color-scheme: dark)').matches;
  root.dataset.theme = dark ? 'light' : 'dark';
  try {
    localStorage.setItem('lodeweb-theme', root.dataset.theme);
  } catch {}
});

/* ---------------------------------------------------------------- tabs */
function showTab(name) {
  for (const b of $$('[data-tab]')) {
    const on = b.dataset.tab === name;
    b.setAttribute('aria-selected', on);
    b.tabIndex = on ? 0 : -1;
    $(`#panel-${b.dataset.tab}`).hidden = !on;
  }
}
for (const b of $$('[data-tab]')) b.addEventListener('click', () => showTab(b.dataset.tab));
$('[role="tablist"]').addEventListener('keydown', (e) => {
  if (e.key !== 'ArrowRight' && e.key !== 'ArrowLeft') return;
  const tabs = $$('[data-tab]');
  const i = tabs.findIndex((t) => t.getAttribute('aria-selected') === 'true');
  const next = tabs[(i + (e.key === 'ArrowRight' ? 1 : tabs.length - 1)) % tabs.length];
  showTab(next.dataset.tab);
  next.focus();
});

function dropZone(el, onFiles) {
  el.addEventListener('dragover', (e) => {
    e.preventDefault();
    el.dataset.over = '';
  });
  el.addEventListener('dragleave', () => delete el.dataset.over);
  el.addEventListener('drop', (e) => {
    e.preventDefault();
    delete el.dataset.over;
    onFiles(e.dataTransfer);
  });
}

/* ================================================================ open */
const A = '/open/archive.lode';
const state = { name: '', password: '', entries: [], cwd: '', info: null };
const view = {
  drop: $('[data-drop="open"]'),
  unlock: $('[data-unlock]'),
  archive: $('[data-archive]'),
  files: $('[data-files]'),
  crumbs: $('[data-crumbs]'),
  filter: $('[data-filter]'),
  report: $('[data-report]'),
};
const env = () => (state.password ? { LODE_PASSWORD: state.password } : {});

async function openFile(file) {
  if (!file) return;
  state.name = file.name;
  state.password = '';
  state.cwd = '';
  view.report.hidden = true;
  // The engine reads the archive straight from the file as it needs it.
  await call('put', { path: A, data: file, mtime: file.lastModified });
  await load();
}

async function load() {
  const res = await working('Opening archive…', state.password ? 'Checking the password (this takes a moment)' : '', async () => {
    const info = await run(['info', A], env());
    if (info.error) return info;
    const list = await run(['list', A], env());
    return list.error ? list : { info, list };
  });
  if (res.error) {
    if (/password or key is required/.test(res.error)) return showUnlock();
    if (/wrong password/.test(res.error)) return showUnlock('That password does not open this archive.');
    view.drop.hidden = false;
    view.unlock.hidden = true;
    view.archive.hidden = true;
    if (/not a Lode archive/.test(res.error))
      return toast(`${state.name} is not a Lode archive. To pack it into one, use Create an archive.`);
    return toast(`Could not open ${state.name}: ${plainError(res.error)}`);
  }
  state.info = res.info;
  state.entries = res.list.entries;
  showArchive();
}

function showUnlock(err) {
  view.drop.hidden = true;
  view.archive.hidden = true;
  view.unlock.hidden = false;
  const e = $('[data-unlock-error]');
  e.textContent = err || '';
  e.hidden = !err;
  const input = $('input', view.unlock);
  input.value = '';
  input.focus();
}

view.unlock.addEventListener('submit', (e) => {
  e.preventDefault();
  state.password = $('input', view.unlock).value;
  load();
});

function showArchive() {
  view.drop.hidden = true;
  view.unlock.hidden = true;
  view.archive.hidden = false;
  $('[data-intro]').hidden = true;
  const i = state.info;
  $('[data-archive-name]').textContent = state.name;
  const gens = i.generations.length;
  const last = i.generations[gens - 1];
  $('[data-archive-sub]').textContent = [
    i.encrypted ? 'Encrypted' : 'Not encrypted',
    i.recovery ? 'with recovery data' : 'no recovery data',
    gens > 1 ? `${gens} generations` : '',
    last?.created ? `created ${fmtDate(last.created)}` : '',
    last?.label ? `“${last.label}”` : '',
  ].filter(Boolean).join(' · ');
  const ratio = i.bytes ? Math.round((1 - i.size / i.bytes) * 100) : 0;
  const stat = (k, v) => `<div><dt>${k}</dt><dd>${v}</dd></div>`;
  $('[data-stats]').innerHTML = [
    stat('Files', i.files.toLocaleString()),
    stat('Original size', fmtBytes(i.bytes)),
    stat('Archive size', fmtBytes(i.size)),
    stat('Saved', ratio > 0 ? `${ratio}%` : '—'),
    stat('Deduplicated', i.bytes > i.unique ? fmtBytes(i.bytes - i.unique) : '—'),
  ].join('');
  renderFiles();
}

/** Direct children of `dir` (folders implied by deeper paths included). */
function children(dir) {
  const pre = dir ? dir + '/' : '';
  const out = new Map();
  for (const e of state.entries) {
    if (pre && !e.p.startsWith(pre)) continue;
    const rest = e.p.slice(pre.length);
    if (!rest) continue;
    const slash = rest.indexOf('/');
    if (slash === -1) out.set(rest, { ...e, name: rest });
    else if (!out.has(rest.slice(0, slash))) out.set(rest.slice(0, slash), { p: pre + rest.slice(0, slash), k: 'dir', name: rest.slice(0, slash), s: 0 });
  }
  return [...out.values()].sort((a, b) => (a.k === 'dir') !== (b.k === 'dir') ? (a.k === 'dir' ? -1 : 1) : a.name.localeCompare(b.name, undefined, { numeric: true }));
}

function renderFiles() {
  const parts = state.cwd ? state.cwd.split('/') : [];
  view.crumbs.innerHTML =
    `<button type="button" data-cd=""${parts.length ? '' : ' aria-current="location"'}>${esc(state.name)}</button>` +
    parts.map((p, i) => `<span>/</span><button type="button" data-cd="${esc(parts.slice(0, i + 1).join('/'))}"${i === parts.length - 1 ? ' aria-current="location"' : ''}>${esc(p)}</button>`).join('');
  const q = view.filter.value.trim().toLowerCase();
  const items = children(state.cwd).filter((e) => !q || e.name.toLowerCase().includes(q));
  if (!items.length) {
    view.files.innerHTML = `<p class="files__empty">${q ? 'Nothing here matches that filter.' : 'This folder is empty.'}</p>`;
    return;
  }
  view.files.innerHTML = items
    .map((e) => {
      const dir = e.k === 'dir';
      const link = e.k === 'symlink';
      const n = dir ? children(e.p).length : 0;
      const size = dir ? `${n} item${n === 1 ? '' : 's'}` : link ? '' : fmtBytes(e.s);
      const name = dir
        ? `<button type="button" class="file__name" data-cd="${esc(e.p)}">${esc(e.name)}</button>`
        : `<span class="file__name" title="${esc(e.p)}">${esc(e.name)}${link ? `<small>→ ${esc(e.t || '')}</small>` : ''}</span>`;
      const dl = link || e.k === 'whiteout' ? '<span></span>'
        : `<button type="button" class="file__dl" data-${dir ? 'zipdir' : 'get'}="${esc(e.p)}" aria-label="Download ${esc(e.name)}${dir ? ' as a .zip' : ''}" title="Download${dir ? ' folder as .zip' : ''}">${ICON.dl}</button>`;
      return `<div class="file${dir ? ' file--dir' : ''}" role="listitem"><span class="file__icon">${dir ? ICON.dir : link ? ICON.link : ICON.file}</span>${name}<span class="file__size">${size}</span><span class="file__date">${fmtDate(e.m)}</span>${dl}</div>`;
    })
    .join('');
}

view.filter.addEventListener('input', renderFiles);
view.archive.addEventListener('click', async (e) => {
  const t = e.target.closest('button');
  if (!t) return;
  if (t.dataset.cd !== undefined) {
    state.cwd = t.dataset.cd;
    view.filter.value = '';
    renderFiles();
    return;
  }
  if (t.dataset.get) {
    const p = t.dataset.get;
    const r = await working('Extracting…', p, () => run(['cat', A, p, '/out/file'], env()), tracks.written('Unpacking', sizeUnder(p)));
    if (r.error) return toast(r.error);
    return save('/out/file', p.split('/').pop());
  }
  if (t.dataset.zipdir) {
    const p = t.dataset.zipdir;
    const r = await working('Packing folder…', p, () => run(['zip', A, '/out/folder.zip', p], env()), tracks.written('Unpacking into a .zip', sizeUnder(p)));
    if (r.error) return toast(r.error);
    return save('/out/folder.zip', `${p.split('/').pop()}.zip`);
  }
  switch (t.dataset.action) {
    case 'zip': {
      const r = await working('Packing every file…', 'into one .zip download', () => run(['zip', A, '/out/all.zip'], env()), tracks.written('Unpacking into a .zip', sizeUnder('')));
      if (r.error) return toast(r.error);
      return save('/out/all.zip', state.name.replace(/\.lode$/i, '') + '.zip');
    }
    case 'check':
      return checkArchive();
    case 'repair':
      return repairArchive();
    case 'save-repaired':
      return save(A, state.name);
    case 'close':
      await call('rm', { path: '/open' });
      view.archive.hidden = true;
      view.drop.hidden = false;
      $('[data-intro]').hidden = false;
      $('[data-open-input]').value = '';
      state.entries = [];
      state.password = '';
      return;
  }
});

function report(kind, title, lines = [], action = '') {
  view.report.className = `report report--${kind}`;
  view.report.innerHTML = `${kind === 'ok' ? ICON.ok : ICON.warn}<div><b>${esc(title)}</b>${lines.length ? `<ul>${lines.map((l) => `<li>${esc(l)}</li>`).join('')}</ul>` : ''}${action}</div>`;
  view.report.hidden = false;
}

async function checkArchive() {
  const res = await working('Checking every byte…', 'Recovery data, checksums and decryption', async () => {
    const rec = await run(['check', A]);
    const ver = await run(['verify', A], env());
    return { rec, ver };
  }, tracks.verify);
  const { rec = res, ver = res } = res;
  if (rec.error && ver.error) return report('bad', 'This archive could not be checked.', [rec.error, ver.error]);
  if (!rec.error && !rec.clean) {
    const lines = [`${rec.badData + rec.badParity} damaged part(s) found by the recovery data.`];
    if (rec.metaDamaged) lines.push('The archive index is damaged.');
    if (rec.repairable) {
      return report('warn', 'Damage found, and it can be repaired.', lines, '<button class="btn btn--primary" type="button" data-action="repair">Repair it</button>');
    }
    lines.push(`${rec.unrecoverable} part(s) are damaged beyond what the recovery data can fix.`);
    return report('bad', 'Damage found that cannot be fully repaired.', lines);
  }
  if (ver.error || !ver.ok) return report('bad', 'Problems found.', ver.error ? [ver.error] : ver.problems);
  report('ok', 'Everything checks out.', [
    rec.hasRecovery ? `Recovery data intact (${rec.dataShards + rec.parityShards} parts checked).` : 'This archive has no recovery data.',
    `${fmtBytes(ver.bytes)} of content decrypted, decompressed and hash-checked in ${ver.blocks} block(s).`,
  ]);
}

async function repairArchive() {
  const rec = await working('Repairing…', 'Rebuilding the damaged parts from the recovery data', () => run(['repair', A]));
  if (rec.error) return report('bad', 'Repair failed.', [rec.error]);
  const ver = await working('Checking the repaired archive…', '', () => run(['verify', A], env()), tracks.verify);
  if (ver.error || !ver.ok) return report('bad', 'Repaired, but problems remain.', ver.error ? [ver.error] : ver.problems);
  report('ok', `Repaired ${rec.repaired} part(s). The archive is whole again.`, ['Save the repaired copy and use it in place of the damaged one.'],
    '<button class="btn btn--primary" type="button" data-action="save-repaired">Save repaired archive</button>');
}

dropZone(view.drop, async (dt) => {
  const entries = droppedEntries(dt);
  const files = [...dt.files];
  // A folder cannot be opened, but it can be packed: take it to Create an archive.
  const folder = entries.find((en) => en.isDirectory);
  if (folder) {
    showTab('create');
    addFiles(await readDropped(entries, files));
    $('#panel-create').scrollIntoView({ behavior: 'smooth', block: 'start' });
    return toast(`${folder.name} is a folder, so it has been added to a new archive. Choose Create archive when you are ready.`);
  }
  openFile(files.find((f) => /\.lode$/i.test(f.name)) || files[0]);
});
$('[data-open-input]').addEventListener('change', (e) => openFile(e.target.files[0]));

/* ================================================================ create */
const items = new Map(); // top-level name -> { name, files: [{ path, file }], dir }
const createForm = $('[data-create]');

async function readEntry(entry, prefix, out) {
  if (entry.isFile) {
    const file = await new Promise((res, rej) => entry.file(res, rej));
    out.push({ path: prefix + entry.name, file });
  } else if (entry.isDirectory) {
    const reader = entry.createReader();
    let batch;
    do {
      batch = await new Promise((res, rej) => reader.readEntries(res, rej));
      for (const child of batch) await readEntry(child, `${prefix}${entry.name}/`, out);
    } while (batch.length);
  }
}

function addFiles(list) {
  for (const { path, file } of list) {
    const top = path.split('/')[0];
    const it = items.get(top) || { name: top, files: [], dir: path.includes('/') };
    if (!it.files.some((f) => f.path === path)) it.files.push({ path, file });
    items.set(top, it);
  }
  renderItems();
}

function renderItems() {
  createForm.hidden = items.size === 0;
  $('[data-done]').hidden = true;
  made = null; // the finished panel is gone, so let its archive go too
  const total = [...items.values()].reduce((s, it) => s + it.files.reduce((t, f) => t + f.file.size, 0), 0);
  const count = [...items.values()].reduce((s, it) => s + it.files.length, 0);
  $('[data-create-total]').textContent = `${count.toLocaleString()} file${count === 1 ? '' : 's'} · ${fmtBytes(total)}`;
  $('[data-create-items]').innerHTML = [...items.values()]
    .map((it) => {
      const size = it.files.reduce((t, f) => t + f.file.size, 0);
      return `<li>${it.dir ? ICON.dir : ICON.file}<span title="${esc(it.name)}">${esc(it.name)}</span><small>${it.dir ? `${it.files.length} files · ` : ''}${fmtBytes(size)}</small><button type="button" class="file__dl" data-remove="${esc(it.name)}" aria-label="Remove ${esc(it.name)}">${ICON.x}</button></li>`;
    })
    .join('');
  const name = createForm.elements.name;
  if (items.size === 1 && (name.value === 'archive' || !name.dataset.touched)) name.value = [...items.keys()][0].replace(/\.[^.]+$/, '') || 'archive';
}

/** Everything dropped, folders included, as [{ path, file }] (call while the drop event runs). */
function droppedEntries(dt) {
  return [...dt.items].map((i) => i.webkitGetAsEntry?.()).filter(Boolean);
}
async function readDropped(entries, files) {
  const out = [];
  if (entries.length) {
    const r = await working('Reading your files…', '', async () => {
      for (const en of entries) await readEntry(en, '', out);
    });
    if (r?.error) toast(`Some files could not be read: ${plainError(r.error)}`);
  } else {
    for (const f of files) out.push({ path: f.name, file: f });
  }
  return out;
}
dropZone($('[data-drop="create"]'), async (dt) => addFiles(await readDropped(droppedEntries(dt), [...dt.files])));
$('[data-add-files]').addEventListener('change', (e) => {
  addFiles([...e.target.files].map((f) => ({ path: f.name, file: f })));
  e.target.value = '';
});
$('[data-add-folder]').addEventListener('change', (e) => {
  addFiles([...e.target.files].map((f) => ({ path: f.webkitRelativePath || f.name, file: f })));
  e.target.value = '';
});
$('[data-create-items]').addEventListener('click', (e) => {
  const b = e.target.closest('[data-remove]');
  if (!b) return;
  items.delete(b.dataset.remove);
  renderItems();
});
$('[data-clear]').addEventListener('click', () => {
  items.clear();
  renderItems();
});
createForm.elements.name.addEventListener('input', (e) => (e.target.dataset.touched = '1'));
createForm.elements.password.addEventListener('input', (e) => ($('[data-confirm]').hidden = !e.target.value));

createForm.addEventListener('submit', async (e) => {
  e.preventDefault();
  const f = createForm.elements;
  const err = $('[data-create-error]');
  err.hidden = true;
  if (f.password.value && f.password.value !== f.password2.value) {
    err.textContent = 'The two passwords are different.';
    err.hidden = false;
    return;
  }
  const name = `${f.name.value.trim().replace(/\.lode$/i, '') || 'archive'}.lode`;
  const all = [...items.values()].flatMap((it) => it.files);
  const res = await working('Creating your archive…', `${all.length.toLocaleString()} files: deduplicating, compressing${f.password.value ? ', encrypting' : ''}`, async () => {
    await call('rm', { path: '/in' });
    // The files themselves go to the engine, which reads them as it needs them.
    for (const { path, file } of all) await call('put', { path: `/in/${path}`, data: file, mtime: file.lastModified });
    const env = { LODE_RECOVERY: f.recovery.checked ? '30000' : '0' };
    if (f.password.value) env.LODE_PASSWORD = f.password.value;
    const r = await run(['create', '/out/new.lode', ...[...items.keys()].map((k) => `/in/${k}`)], env);
    await call('rm', { path: '/in' });
    return r;
  }, tracks.create(!!f.password.value));
  if (res.error) {
    err.textContent = `Could not create the archive: ${plainError(res.error)}`;
    err.hidden = false;
    return;
  }
  const blob = await save('/out/new.lode', name);
  made = blob ? { blob, name } : null;
  const done = $('[data-done]');
  const saved = res.input ? Math.max(0, Math.round((1 - res.archive / res.input) * 100)) : 0;
  done.innerHTML = `${ICON.ok}<div><h2>${esc(name)} is ready</h2><p class="muted">Your download has started. If no download appeared, use <b>Download again</b>.${f.password.value ? ' Keep the password safe: there is no way to recover it.' : ''}</p>
    <dl><div><dt>Files</dt><dd>${res.files.toLocaleString()}</dd></div><div><dt>Original</dt><dd>${fmtBytes(res.input)}</dd></div><div><dt>Archive</dt><dd>${fmtBytes(res.archive)}</dd></div><div><dt>Saved</dt><dd>${saved}%</dd></div>${res.dedup ? `<div><dt>Duplicates</dt><dd>${fmtBytes(res.dedup)}</dd></div>` : ''}</dl>
    ${res.warnings.length ? `<ul class="muted small">${res.warnings.map((w) => `<li>${esc(w)}</li>`).join('')}</ul>` : ''}
    <div class="row">${made ? `<button class="btn btn--primary" type="button" data-again>${ICON.dl}Download again</button>` : ''}<button class="btn" type="button" data-new>Make another</button></div></div>`;
  done.hidden = false;
  createForm.hidden = true;
  f.password.value = f.password2.value = '';
  $('[data-confirm]').hidden = true;
  done.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
});
$('[data-done]').addEventListener('click', (e) => {
  if (e.target.closest('[data-again]')) {
    if (made) download(made.blob, made.name);
    return;
  }
  if (!e.target.closest('[data-new]')) return;
  made = null;
  items.clear();
  renderItems();
});

/* ---------------------------------------------------------------- start */
// Some security settings turn WebAssembly off (iPhone Lockdown Mode, Android's
// JavaScript optimizer setting, Edge's enhanced security); say so up front.
const noWasm = typeof WebAssembly !== 'object';
if (noWasm) $('[data-no-wasm]').hidden = false;
// The engine picks how many cores to use from this device (?threads=N overrides, for testing).
const engine = noWasm ? Promise.reject(new Error('no WebAssembly')) : call('ready', { host: true, threads: Number(new URLSearchParams(location.search).get('threads')) || 0 });
Promise.all([fetch('lode.json').then((r) => r.json()), engine])
  .then(([v, e]) => {
    const el = $('[data-version]');
    el.textContent = `(Lode ${v.lode.replace(/^v/, '')} · ${e.threads > 1 ? `${e.threads} cores` : '1 core'})`;
    el.title =
      e.threads > 1
        ? `Lode Web is using ${e.threads} of this device's cores.`
        : e.isolated
          ? 'Lode Web is using one core, to leave this device room for everything else.'
          : 'This browser runs Lode Web on one core.';
  })
  .catch(() => {});
if ('serviceWorker' in navigator && location.protocol === 'https:') navigator.serviceWorker.register('sw.js').catch(() => {});
