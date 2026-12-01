//! Lode Web's engine: a tiny command-line program around Lode's core library,
//! compiled to WebAssembly (WASI) and run inside a Web Worker. The page keeps
//! all files in memory and talks to it like a terminal: arguments in, one
//! line of JSON out. A password, when needed, arrives in the LODE_PASSWORD
//! environment variable (memory only, never in a URL or on disk).
//!
//!   info    ARCHIVE                 header, generations and statistics
//!   list    ARCHIVE                 every entry in the newest generation
//!   cat     ARCHIVE PATH OUT        one file's contents, written to OUT
//!   zip     ARCHIVE OUT [PREFIX]    every file (under PREFIX) as a .zip
//!   verify  ARCHIVE                 decrypt and hash-check every record
//!   check   ARCHIVE                 check the recovery data, change nothing
//!   repair  ARCHIVE                 rebuild damaged parts in place
//!   create  OUT INPUT...            a new archive (LODE_LABEL, LODE_RECOVERY)

use std::fs::{File, OpenOptions};
use std::io::{self, BufWriter, Seek, SeekFrom, Write};
use std::path::{Path, PathBuf};

use lode::catalog::{Entry, Kind};
use lode::crypto::Credential;
use lode::reader::Archive;
use lode::writer::{create, Output, Progress, Stage, WriteOptions};
use std::sync::Arc;
use lode::zeroize::Zeroizing;

fn main() {
    let args: Vec<String> = std::env::args().skip(1).collect();
    let out = match run(&args) {
        Ok(json) => json,
        Err(e) => format!("{{\"error\":{}}}", s(&e)),
    };
    println!("{out}");
}

type Res = Result<String, String>;

fn run(args: &[String]) -> Res {
    let arg = |i: usize| args.get(i).map(String::as_str).ok_or_else(|| "missing argument".to_string());
    match arg(0)? {
        "version" => Ok(format!("{{\"lode\":{}}}", s(lode::VERSION))),
        "info" => info(&open(arg(1)?)?),
        "list" => list(&open(arg(1)?)?),
        "cat" => cat(&open(arg(1)?)?, arg(2)?, arg(3)?),
        "zip" => zip(&open(arg(1)?)?, arg(2)?, args.get(3).map(String::as_str).unwrap_or("")),
        "verify" => verify(&open(arg(1)?)?),
        "check" => check(arg(1)?, false),
        "repair" => check(arg(1)?, true),
        "create" => make(arg(1)?, &args[2..]),
        other => Err(format!("unknown command {other}")),
    }
}

fn password() -> Option<Zeroizing<Vec<u8>>> {
    std::env::var("LODE_PASSWORD").ok().filter(|p| !p.is_empty()).map(|p| Zeroizing::new(p.into_bytes()))
}

fn open(path: &str) -> Result<Archive, String> {
    let creds: Vec<Credential> = password().into_iter().map(Credential::Password).collect();
    Archive::open(Path::new(path), &creds).map_err(|e| e.to_string())
}

/* --------------------------------------------------------------- progress */

/// Tell the page where Lode's progress counters are, so it can read them
/// straight out of this program's memory while the work runs (Lode Web's host
/// takes this line off stderr). The fields are atomics that Lode updates as it
/// goes; the page only reads them.
fn announce(p: &Progress) {
    use std::mem::offset_of;
    // One write, so the host sees the whole line at once.
    let line = format!(
        "\u{1}progress {{\"addr\":{},\"total_files\":{},\"total_bytes\":{},\"files_done\":{},\"bytes_read\":{},\"bytes_written\":{},\"stage\":{},\"stage_done\":{},\"stage_total\":{},\"pending\":{}}}",
        p as *const Progress as usize,
        offset_of!(Progress, total_files),
        offset_of!(Progress, total_bytes),
        offset_of!(Progress, files_done),
        offset_of!(Progress, bytes_read),
        offset_of!(Progress, bytes_written),
        offset_of!(Progress, stage),
        offset_of!(Progress, stage_done),
        offset_of!(Progress, stage_total),
        &lode::par::PENDING as *const _ as usize,
    );
    let _ = io::stderr().write_all(format!("{line}\n").as_bytes());
}

/* --------------------------------------------------------------- JSON */

fn s(v: &str) -> String {
    let mut o = String::with_capacity(v.len() + 2);
    o.push('"');
    for c in v.chars() {
        match c {
            '"' => o.push_str("\\\""),
            '\\' => o.push_str("\\\\"),
            '\n' => o.push_str("\\n"),
            '\r' => o.push_str("\\r"),
            '\t' => o.push_str("\\t"),
            c if (c as u32) < 0x20 => o.push_str(&format!("\\u{:04x}", c as u32)),
            c => o.push(c),
        }
    }
    o.push('"');
    o
}

fn b(v: &[u8]) -> String {
    s(&String::from_utf8_lossy(v))
}

fn kind(k: Kind) -> &'static str {
    match k {
        Kind::File => "file",
        Kind::Dir => "dir",
        Kind::Symlink => "symlink",
        Kind::Hardlink => "hardlink",
        Kind::CharDevice => "char",
        Kind::BlockDevice => "block",
        Kind::Fifo => "fifo",
        Kind::Whiteout => "whiteout",
    }
}

/* --------------------------------------------------------------- commands */

fn info(a: &Archive) -> Res {
    let st = a.stats();
    let entries = a.view(None).map_err(|e| e.to_string())?;
    let files = entries.iter().filter(|e| e.kind() == Kind::File).count();
    let bytes: u64 = entries.iter().filter(|e| e.kind() == Kind::File).map(|e| e.size).sum();
    let gens: Vec<String> = a
        .index()
        .generations
        .iter()
        .map(|g| format!("{{\"n\":{},\"created\":{},\"label\":{},\"replace\":{}}}", g.number, g.created, s(&g.label), g.replace))
        .collect();
    let codecs: Vec<String> = st.codecs.iter().map(|(k, v)| format!("{}:{}", s(k), v)).collect();
    Ok(format!(
        "{{\"encrypted\":{},\"version\":{},\"size\":{},\"files\":{},\"entries\":{},\"bytes\":{},\"unique\":{},\"stored\":{},\"meta\":{},\"chunks\":{},\"recovery\":{},\"generations\":[{}],\"codecs\":{{{}}}}}",
        a.header().encrypted(),
        a.header().version,
        a.file_len(),
        files,
        entries.len(),
        bytes,
        st.unique_bytes,
        st.stored_bytes,
        st.meta_bytes,
        st.chunks,
        a.trailer().recovery_len,
        gens.join(","),
        codecs.join(",")
    ))
}

fn list(a: &Archive) -> Res {
    let entries = a.view(None).map_err(|e| e.to_string())?;
    let mut out = String::from("{\"entries\":[");
    for (i, e) in entries.iter().enumerate() {
        if i > 0 {
            out.push(',');
        }
        out.push_str(&format!(
            "{{\"p\":{},\"k\":\"{}\",\"s\":{},\"m\":{},\"mode\":{}{}}}",
            b(&e.path),
            kind(e.kind()),
            e.size,
            e.mtime.sec,
            e.mode,
            if e.link_target.is_empty() { String::new() } else { format!(",\"t\":{}", b(&e.link_target)) }
        ));
    }
    out.push_str("]}");
    Ok(out)
}

fn find<'a>(entries: &'a [Entry], path: &str) -> Result<&'a Entry, String> {
    entries.iter().find(|e| e.path == path.as_bytes()).ok_or_else(|| format!("{path}: not in the archive"))
}

/// Follow hard links to the entry that holds the data.
fn data_entry<'a>(entries: &'a [Entry], e: &'a Entry) -> &'a Entry {
    let mut cur = e;
    for _ in 0..32 {
        if cur.kind() != Kind::Hardlink {
            break;
        }
        match entries.iter().find(|x| x.path == cur.link_target) {
            Some(t) => cur = t,
            None => break,
        }
    }
    cur
}

fn cat(a: &Archive, path: &str, out: &str) -> Res {
    let entries = a.view(None).map_err(|e| e.to_string())?;
    let e = data_entry(&entries, find(&entries, path)?);
    if e.kind() != Kind::File {
        return Err(format!("{path}: not a regular file"));
    }
    let mut w = BufWriter::new(File::create(out).map_err(|e| e.to_string())?);
    a.copy_contents(e, &mut w).map_err(|e| e.to_string())?;
    w.flush().map_err(|e| e.to_string())?;
    Ok(format!("{{\"bytes\":{}}}", e.size))
}

fn verify(a: &Archive) -> Res {
    let p = Progress::default();
    p.set_stage(Stage::Checking, a.file_len());
    announce(&p);
    let r = lode::verify::verify(a, Some(&p.stage_done)).map_err(|e| e.to_string())?;
    let problems: Vec<String> = r.problems.iter().map(|p| s(p)).collect();
    Ok(format!(
        "{{\"ok\":{},\"records\":{},\"blocks\":{},\"bytes\":{},\"entries\":{},\"problems\":[{}]}}",
        r.ok(),
        r.records,
        r.data_blocks,
        r.bytes_verified,
        r.entries,
        problems.join(",")
    ))
}

fn check(path: &str, repair: bool) -> Res {
    let f = OpenOptions::new().read(true).write(repair).open(path).map_err(|e| e.to_string())?;
    let r = lode::recovery::check(&f, repair).map_err(|e| e.to_string())?;
    Ok(format!(
        "{{\"clean\":{},\"repairable\":{},\"hasRecovery\":{},\"shardSize\":{},\"dataShards\":{},\"parityShards\":{},\"badData\":{},\"badParity\":{},\"repaired\":{},\"unrecoverable\":{},\"metaDamaged\":{},\"metaRepaired\":{}}}",
        r.clean(),
        r.fully_repairable(),
        r.has_recovery,
        r.shard_size,
        r.data_shards,
        r.parity_shards,
        r.bad_data_shards,
        r.bad_parity_shards,
        r.repaired_shards,
        r.unrecoverable_stripes,
        r.metadata_damaged,
        r.metadata_repaired
    ))
}

fn make(out: &str, inputs: &[String]) -> Res {
    // Threads: as many as the page allows (LODE_THREADS, read by the library;
    // always one in the single-core engine). LODE_MEMORY is the page's memory
    // budget for this run, which also caps how many blocks are compressed at once.
    let mut opts = WriteOptions { threads: 0, ..WriteOptions::default() };
    if let Some(m) = std::env::var("LODE_MEMORY").ok().and_then(|m| m.parse().ok()) {
        opts.memory_limit = m;
    }
    opts.scan.xattrs = false;
    if let Some(p) = password() {
        opts.passwords.push(p);
    }
    if let Ok(l) = std::env::var("LODE_LABEL") {
        opts.label = l;
    }
    if let Ok(r) = std::env::var("LODE_RECOVERY") {
        opts.recovery_ppm = r.parse().map_err(|_| "bad recovery value".to_string())?;
    }
    let progress = Arc::new(Progress::default());
    announce(&progress);
    opts.progress = Some(Arc::clone(&progress));
    let inputs: Vec<PathBuf> = inputs.iter().map(PathBuf::from).collect();
    let sum = create(Output::Path { path: PathBuf::from(out), overwrite: true }, None, &inputs, &opts).map_err(|e| e.to_string())?;
    let warnings: Vec<String> = sum.warnings.iter().map(|w| s(w)).collect();
    Ok(format!(
        "{{\"files\":{},\"dirs\":{},\"input\":{},\"new\":{},\"dedup\":{},\"stored\":{},\"archive\":{},\"recovery\":{},\"warnings\":[{}]}}",
        sum.files,
        sum.dirs,
        sum.input_bytes,
        sum.new_bytes,
        sum.dedup_bytes,
        sum.stored_bytes,
        sum.archive_bytes,
        sum.recovery_bytes,
        warnings.join(",")
    ))
}

/* --------------------------------------------------------------- zip */

/// Every file under `prefix` as an uncompressed .zip (ZIP64 when needed), so
/// the browser can save a whole folder in one download. Lode already
/// compressed the data; storing it again keeps this fast.
fn zip(a: &Archive, out: &str, prefix: &str) -> Res {
    let entries = a.view(None).map_err(|e| e.to_string())?;
    let prefix = prefix.trim_end_matches('/');
    let strip = match prefix.rfind('/') {
        Some(i) => &prefix[..=i],
        None => "",
    };
    let wanted = |p: &[u8]| {
        prefix.is_empty() || p == prefix.as_bytes() || (p.starts_with(prefix.as_bytes()) && p.get(prefix.len()) == Some(&b'/'))
    };
    let f = File::create(out).map_err(|e| e.to_string())?;
    let mut z = Zip { w: BufWriter::new(f), pos: 0, central: Vec::new(), count: 0 };
    let mut files = 0u64;
    for e in entries.iter().filter(|e| wanted(&e.path)) {
        let name = &e.path[strip.len()..];
        match e.kind() {
            Kind::Dir => z.add(name, Item::Dir, e.mtime.sec, e.mode).map_err(|e| e.to_string())?,
            Kind::Symlink => z.add(name, Item::Link(&e.link_target), e.mtime.sec, e.mode).map_err(|e| e.to_string())?,
            Kind::File | Kind::Hardlink => {
                let d = data_entry(&entries, e);
                if d.kind() != Kind::File {
                    continue;
                }
                z.add(name, Item::File(a, d), e.mtime.sec, e.mode).map_err(|e| e.to_string())?;
                files += 1;
            }
            _ => {}
        }
    }
    let size = z.finish().map_err(|e| e.to_string())?;
    Ok(format!("{{\"files\":{files},\"bytes\":{size}}}"))
}

enum Item<'a> {
    Dir,
    File(&'a Archive, &'a Entry),
    /// Stored the Unix way: the target as the contents, S_IFLNK in the mode.
    Link(&'a [u8]),
}

struct Zip {
    w: BufWriter<File>,
    pos: u64,
    central: Vec<u8>,
    count: u64,
}

struct Crc<'a, W: Write> {
    w: &'a mut W,
    crc: u32,
    n: u64,
}

impl<W: Write> Write for Crc<'_, W> {
    fn write(&mut self, buf: &[u8]) -> io::Result<usize> {
        let n = self.w.write(buf)?;
        self.crc = crc32(self.crc, &buf[..n]);
        self.n += n as u64;
        Ok(n)
    }
    fn flush(&mut self) -> io::Result<()> {
        self.w.flush()
    }
}

fn crc32(crc: u32, data: &[u8]) -> u32 {
    static TABLE: std::sync::OnceLock<[u32; 256]> = std::sync::OnceLock::new();
    let t = TABLE.get_or_init(|| {
        let mut t = [0u32; 256];
        for (i, v) in t.iter_mut().enumerate() {
            let mut c = i as u32;
            for _ in 0..8 {
                c = if c & 1 != 0 { 0xEDB8_8320 ^ (c >> 1) } else { c >> 1 };
            }
            *v = c;
        }
        t
    });
    let mut c = !crc;
    for &x in data {
        c = t[((c ^ x as u32) & 0xff) as usize] ^ (c >> 8);
    }
    !c
}

/// MS-DOS date and time for a Unix timestamp (UTC).
fn dos_time(secs: i64) -> (u16, u16) {
    let t = lode::sys::local_time(secs.max(315_532_800)).unwrap();
    let date = (((t.year - 1980) as u16) << 9) | ((t.month as u16) << 5) | t.day as u16;
    let time = ((t.hour as u16) << 11) | ((t.minute as u16) << 5) | (t.second as u16 / 2);
    (time, date)
}

impl Zip {
    fn add(&mut self, name: &[u8], item: Item, mtime: i64, mode: u32) -> io::Result<()> {
        let dir = matches!(item, Item::Dir);
        let mut name = name.to_vec();
        if dir {
            name.push(b'/');
        }
        let (time, date) = dos_time(mtime);
        let offset = self.pos;
        // Local header with zero CRC and ZIP64 sizes; patched after the data.
        let mut h = Vec::with_capacity(30 + name.len() + 20);
        h.extend_from_slice(&0x0403_4b50u32.to_le_bytes());
        h.extend_from_slice(&45u16.to_le_bytes()); // version needed: ZIP64
        h.extend_from_slice(&0x0800u16.to_le_bytes()); // UTF-8 names
        h.extend_from_slice(&0u16.to_le_bytes()); // stored
        h.extend_from_slice(&time.to_le_bytes());
        h.extend_from_slice(&date.to_le_bytes());
        h.extend_from_slice(&0u32.to_le_bytes()); // crc (patched)
        h.extend_from_slice(&u32::MAX.to_le_bytes());
        h.extend_from_slice(&u32::MAX.to_le_bytes());
        h.extend_from_slice(&(name.len() as u16).to_le_bytes());
        h.extend_from_slice(&20u16.to_le_bytes());
        h.extend_from_slice(&name);
        h.extend_from_slice(&0x0001u16.to_le_bytes());
        h.extend_from_slice(&16u16.to_le_bytes());
        h.extend_from_slice(&0u64.to_le_bytes()); // sizes (patched)
        h.extend_from_slice(&0u64.to_le_bytes());
        self.w.write_all(&h)?;
        self.pos += h.len() as u64;

        let (crc, size) = {
            let mut c = Crc { w: &mut self.w, crc: 0, n: 0 };
            match item {
                Item::File(a, e) => a.copy_contents(e, &mut c).map_err(|e| io::Error::other(e.to_string()))?,
                Item::Link(target) => c.write_all(target)?,
                Item::Dir => {}
            }
            (c.crc, c.n)
        };
        self.pos += size;
        // Patch CRC and sizes.
        self.w.flush()?;
        let f = self.w.get_mut();
        f.seek(SeekFrom::Start(offset + 14))?;
        f.write_all(&crc.to_le_bytes())?;
        f.seek(SeekFrom::Start(offset + 30 + name.len() as u64 + 4))?;
        f.write_all(&size.to_le_bytes())?;
        f.write_all(&size.to_le_bytes())?;
        f.seek(SeekFrom::Start(self.pos))?;

        let c = &mut self.central;
        c.extend_from_slice(&0x0201_4b50u32.to_le_bytes());
        c.extend_from_slice(&((3u16 << 8) | 45).to_le_bytes()); // made by Unix
        c.extend_from_slice(&45u16.to_le_bytes());
        c.extend_from_slice(&0x0800u16.to_le_bytes());
        c.extend_from_slice(&0u16.to_le_bytes());
        c.extend_from_slice(&time.to_le_bytes());
        c.extend_from_slice(&date.to_le_bytes());
        c.extend_from_slice(&crc.to_le_bytes());
        c.extend_from_slice(&u32::MAX.to_le_bytes());
        c.extend_from_slice(&u32::MAX.to_le_bytes());
        c.extend_from_slice(&(name.len() as u16).to_le_bytes());
        c.extend_from_slice(&28u16.to_le_bytes());
        c.extend_from_slice(&0u16.to_le_bytes()); // comment
        c.extend_from_slice(&0u16.to_le_bytes()); // disk
        c.extend_from_slice(&0u16.to_le_bytes()); // internal attrs
        let kind = match item {
            Item::Dir => 0o040000,
            Item::Link(_) => 0o120000,
            Item::File(..) => 0o100000,
        };
        let unix = kind | (mode & 0o7777);
        c.extend_from_slice(&((unix << 16) | if dir { 0x10 } else { 0 }).to_le_bytes());
        c.extend_from_slice(&u32::MAX.to_le_bytes()); // offset in ZIP64 field
        c.extend_from_slice(&name);
        c.extend_from_slice(&0x0001u16.to_le_bytes());
        c.extend_from_slice(&24u16.to_le_bytes());
        c.extend_from_slice(&size.to_le_bytes());
        c.extend_from_slice(&size.to_le_bytes());
        c.extend_from_slice(&offset.to_le_bytes());
        self.count += 1;
        Ok(())
    }

    fn finish(mut self) -> io::Result<u64> {
        let cd_start = self.pos;
        self.w.write_all(&self.central)?;
        let cd_len = self.central.len() as u64;
        let end64 = cd_start + cd_len;
        let mut t = Vec::new();
        // ZIP64 end of central directory record and locator.
        t.extend_from_slice(&0x0606_4b50u32.to_le_bytes());
        t.extend_from_slice(&44u64.to_le_bytes());
        t.extend_from_slice(&((3u16 << 8) | 45).to_le_bytes());
        t.extend_from_slice(&45u16.to_le_bytes());
        t.extend_from_slice(&0u32.to_le_bytes());
        t.extend_from_slice(&0u32.to_le_bytes());
        t.extend_from_slice(&self.count.to_le_bytes());
        t.extend_from_slice(&self.count.to_le_bytes());
        t.extend_from_slice(&cd_len.to_le_bytes());
        t.extend_from_slice(&cd_start.to_le_bytes());
        t.extend_from_slice(&0x0706_4b50u32.to_le_bytes());
        t.extend_from_slice(&0u32.to_le_bytes());
        t.extend_from_slice(&end64.to_le_bytes());
        t.extend_from_slice(&1u32.to_le_bytes());
        // Classic end record, pointing at the ZIP64 one.
        t.extend_from_slice(&0x0605_4b50u32.to_le_bytes());
        t.extend_from_slice(&0u16.to_le_bytes());
        t.extend_from_slice(&0u16.to_le_bytes());
        t.extend_from_slice(&u16::MAX.to_le_bytes());
        t.extend_from_slice(&u16::MAX.to_le_bytes());
        t.extend_from_slice(&u32::MAX.to_le_bytes());
        t.extend_from_slice(&u32::MAX.to_le_bytes());
        t.extend_from_slice(&0u16.to_le_bytes());
        self.w.write_all(&t)?;
        self.w.flush()?;
        Ok(end64 + t.len() as u64)
    }
}
