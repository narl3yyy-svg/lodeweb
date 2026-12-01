<div align="center">

<img src="web/icon.svg" alt="Lode Web icon: a layered archive block with a gold ore vein" width="112" height="112">

# Lode Web

**Your [Lode](https://github.com/narl3yyy-svg/lode) archives, in any browser.**

Open, check, repair and create `.lode` archives on Windows, macOS, Android, ChromeOS or Linux.
Nothing to install, and nothing is uploaded.

**[Open Lode Web →](https://apps.narl3y.bid/lode/)**

</div>

---

Lode Web is the browser companion to **[Lode](https://github.com/narl3yyy-svg/lode)**, the
deduplicating, self-healing, encrypted archive format for Linux. It is not a rewrite: it is
Lode's own archive library, compiled to WebAssembly and run inside the page. Archives made in
Lode Web open in the Lode desktop app and command line, and the other way round.

## What it does

| | |
|---|---|
| **Open** | Drop a `.lode` file to see what's inside: folders, sizes, dates, how much was saved. Encrypted archives ask for their password. |
| **Download** | Save a single file, a whole folder, or the entire archive as a `.zip`. |
| **Check & repair** | Verify every byte (recovery data, checksums, decryption) and rebuild damaged parts from the archive's recovery data. |
| **Create** | Drop files and folders, optionally set a password, and download a new `.lode` with deduplication, compression and recovery data. |

## Private by design

* **Runs on your device.** Your files are read into the browser tab's memory, processed
  there, and handed back as downloads. No server ever receives them.
* **Forgets everything.** Close the tab and your files and passwords are gone. The only thing
  remembered is your light/dark theme choice (and a copy of the app itself, for offline use).
* **No dependencies.** No frameworks, no CDNs, no trackers: plain HTML, CSS and JavaScript,
  plus Lode compiled to WebAssembly. Works offline once loaded, and can be installed as an app.

## Good to know

* Your files are read from your disk as Lode needs them, but the archive Lode Web makes (or a
  file it unpacks) is held in the tab's memory until you save it, so archives of many
  gigabytes need a computer with plenty of RAM.
* Browsers have no Linux owners, permissions or extended attributes. Lode Web keeps file
  contents, names, folders and dates; for full system backups use the
  [Lode desktop app](https://github.com/narl3yyy-svg/lode#install).
* Lode Web uses several CPU cores where the browser allows it, so creating and checking big
  archives gets faster with more cores. It leaves room for the rest of the device: all cores
  but one on a computer, half of them on a phone, and only one on devices with 2 GB of memory
  or less. The footer shows how many it is using. Opening and downloading are quick either way.

## How it's built

```
lodeweb/
├── web/              the site: what gets hosted
│   ├── index.html
│   ├── css/app.css
│   ├── js/app.js     the page
│   ├── js/engine.js  a Web Worker that runs Lode and decides how many cores to use
│   ├── js/thread.js  one of Lode's threads, in a Web Worker of its own
│   ├── js/threads.js the page starting those workers for the engine
│   ├── js/wasi.js    a small in-memory filesystem for Lode (WASI)
│   ├── lode.wasm     Lode, compiled for one core (built by build.sh)
│   ├── lode-mt.wasm  Lode, compiled for several cores (built by build.sh)
│   └── lode.json     which Lode release, with each engine's size and SHA-256
├── wasm/             the WebAssembly program: Lode's library behind a few commands
├── port/             the small changes that let Lode's library build for the browser
└── build.sh
```

`build.sh` downloads a pinned [Lode release](https://github.com/narl3yyy-svg/lode/tags),
applies the browser port to a temporary copy, and compiles it twice with the same Rust release
Lode uses: once for one core (`wasm32-wasip1`) and once for several (`wasm32-wasip1-threads`):

```bash
./build.sh
```

It needs `git`, `python3` and [`rustup`](https://rustup.rs). The port is a handful of exact,
documented edits (see [`port/port.py`](port/port.py)): Linux-only system calls get browser
stand-ins, and in the one-core engine, work that Lode spreads over several threads runs on one.
Lode itself is not changed, and on Linux the ported code behaves exactly like the original.

In the multi-core engine each of Lode's threads runs in its own Web Worker and they share
memory. The files stay in the engine worker, which answers every thread's file calls. Browsers
only allow shared memory on pages that are isolated from other sites, which is what the
`Cross-Origin-Opener-Policy` and `Cross-Origin-Embedder-Policy` headers in
[`web/_headers`](web/_headers) ask for. Without them (or in an older browser) Lode Web runs the
one-core engine instead, so it works everywhere.

To try it locally, serve the `web/` folder over HTTP, for example:

```bash
python3 -m http.server -d web 8000
```

(A plain server like this does not send those headers, so Lode Web will use one core.)

## Hosting

`web/` is a static site. It works on any web server; [`web/_headers`](web/_headers) sets a
strict Content Security Policy and the isolation headers that turn on multi-core, where the
host supports that file (Cloudflare, Netlify, narl3y.bid). On other servers, send
`Cross-Origin-Opener-Policy: same-origin` and `Cross-Origin-Embedder-Policy: require-corp`
yourself to get more than one core.

## License

[GPL-3.0](LICENSE), like [Lode](https://github.com/narl3yyy-svg/lode).
