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

* Everything happens in memory, so very large archives need a computer with plenty of RAM.
* Browsers have no Linux owners, permissions or extended attributes. Lode Web keeps file
  contents, names, folders and dates; for full system backups use the
  [Lode desktop app](https://github.com/narl3yyy-svg/lode#install).
* Browser tabs have one CPU thread for this work, so creating big archives is slower than with
  the desktop app. Opening and downloading are quick.

## How it's built

```
lodeweb/
├── web/              the site: what gets hosted
│   ├── index.html
│   ├── css/app.css
│   ├── js/app.js     the page
│   ├── js/engine.js  a Web Worker that runs Lode
│   ├── js/wasi.js    a small in-memory filesystem for Lode (WASI)
│   └── lode.wasm     Lode, compiled (built by build.sh)
├── wasm/             the WebAssembly program: Lode's library behind a few commands
├── port/             the small changes that let Lode's library build for the browser
└── build.sh
```

`build.sh` downloads a pinned [Lode release](https://github.com/narl3yyy-svg/lode/tags),
applies the browser port to a temporary copy, and compiles it with the same Rust release Lode
uses:

```bash
./build.sh
```

It needs `git`, `python3` and [`rustup`](https://rustup.rs). The port is a handful of exact,
documented edits (see [`port/port.py`](port/port.py)): Linux-only system calls get browser
stand-ins, and work that Lode spreads over several CPU threads runs on one. Lode itself is not
changed, and on Linux the ported code behaves exactly like the original.

To try it locally, serve the `web/` folder over HTTP, for example:

```bash
python3 -m http.server -d web 8000
```

## Hosting

`web/` is a static site. It works on any web server; [`web/_headers`](web/_headers) sets a
strict Content Security Policy where the host supports that file (Cloudflare, Netlify).

## License

[GPL-3.0](LICENSE), like [Lode](https://github.com/narl3yyy-svg/lode).
