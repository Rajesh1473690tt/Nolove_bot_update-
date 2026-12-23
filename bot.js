// NO LOVE — Telegram Music & Video Board (Node.js 24, zero npm dependencies)
// Needs: yt-dlp + ffmpeg installed on the server.
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { readFileSync, writeFileSync, existsSync, mkdirSync, rmSync, openAsBlob, readdirSync, chmodSync, copyFileSync, createWriteStream, statSync, statfsSync } from 'node:fs';
import { pipeline } from 'node:stream/promises';
import { Readable, Transform } from 'node:stream';
import { join, dirname, extname, basename } from 'node:path';
import { createHash } from 'node:crypto';
import { cpus, totalmem, freemem } from 'node:os';
import { fileURLToPath } from 'node:url';

const run = promisify(execFile);
const __dir = dirname(fileURLToPath(import.meta.url));

// ---------- .env loader ----------
if (existsSync(join(__dir, '.env'))) {
  for (const l of readFileSync(join(__dir, '.env'), 'utf8').split('\n')) {
    const m = l.match(/^\s*([A-Z_]+)\s*=\s*(.*)\s*$/);
    if (m && !process.env[m[1]]) process.env[m[1]] = m[2].replace(/^["']|["']$/g, '');
  }
}
const TOKEN = process.env.BOT_TOKEN;
if (!TOKEN) { console.error('BOT_TOKEN missing (.env)'); process.exit(1); }
const API = `https://api.telegram.org/bot${TOKEN}/`;
const TMP = join(__dir, 'tmp'); mkdirSync(TMP, { recursive: true });
const BIN = join(__dir, 'bin'); mkdirSync(BIN, { recursive: true });
const WIN = process.platform === 'win32';
let YTDLP = join(BIN, WIN ? 'yt-dlp.exe' : 'yt-dlp');
let FFDIR = BIN;

// ---------- auto-setup: yt-dlp + ffmpeg (no manual install) ----------
async function fetchTo(url, dest) {
  const r = await fetch(url, { redirect: 'follow' });
  if (!r.ok) throw new Error(`download ${url} -> ${r.status}`);
  writeFileSync(dest, Buffer.from(await r.arrayBuffer()));
}
async function has(cmd, args = ['-version']) { try { await run(cmd, args, { timeout: 15000 }); return true; } catch { return false; } }
async function ensureTools() {
  const arch = process.arch === 'arm64' ? 'arm64' : 'x64';
  // yt-dlp (standalone binary, no Python needed)
  if (!existsSync(YTDLP)) {
    const asset = WIN ? 'yt-dlp.exe' : process.platform === 'darwin' ? 'yt-dlp_macos' : arch === 'arm64' ? 'yt-dlp_linux_aarch64' : 'yt-dlp_linux';
    console.log('⬇️  yt-dlp downloading…');
    await fetchTo(`https://github.com/yt-dlp/yt-dlp/releases/latest/download/${asset}`, YTDLP);
    if (!WIN) chmodSync(YTDLP, 0o755);
  }
  // ffmpeg
  const ffName = WIN ? 'ffmpeg.exe' : 'ffmpeg';
  if (existsSync(join(BIN, ffName))) FFDIR = BIN;
  else if (await has('ffmpeg')) FFDIR = null; // already on system
  else if (process.platform === 'linux') {
    const a = arch === 'arm64' ? 'arm64' : 'amd64';
    const tarFile = join(TMP, 'ffmpeg.tar.xz');
    console.log('⬇️  ffmpeg downloading… (one time only)');
    await fetchTo(`https://johnvansickle.com/ffmpeg/releases/ffmpeg-release-${a}-static.tar.xz`, tarFile);
    await run('tar', ['-xJf', tarFile, '-C', BIN, '--strip-components=1', '--wildcards', '*/ffmpeg', '*/ffprobe']);
    rmSync(tarFile, { force: true });
    FFDIR = BIN;
  } else if (WIN) {
    const zip = join(TMP, 'ffmpeg.zip');
    console.log('⬇️  ffmpeg downloading… (one time only)');
    await fetchTo('https://github.com/BtbN/FFmpeg-Builds/releases/download/latest/ffmpeg-master-latest-win64-gpl.zip', zip);
    await run('tar', ['-xf', zip, '-C', TMP]);
    const d = readdirSync(TMP).find((x) => x.startsWith('ffmpeg-master'));
    for (const f of ['ffmpeg.exe', 'ffprobe.exe']) copyFileSync(join(TMP, d, 'bin', f), join(BIN, f));
    rmSync(zip, { force: true }); rmSync(join(TMP, d), { recursive: true, force: true });
    FFDIR = BIN;
  } else throw new Error('macOS: `brew install ffmpeg` (run this)');
  if (FFDIR) { try { chmodSync(join(FFDIR, ffName), 0o755); chmodSync(join(FFDIR, WIN ? 'ffprobe.exe' : 'ffprobe'), 0o755); } catch {} }
  console.log('✅ yt-dlp + ffmpeg ready');
}
const DB_FILE = join(__dir, 'db.json');

// ---------- tiny DB ----------
let db = { users: {}, tracks: {}, fileIds: {}, banner: null };
if (existsSync(DB_FILE)) try { db = { ...db, ...JSON.parse(readFileSync(DB_FILE, 'utf8')) }; } catch {}
let dirty = false;
const save = () => { dirty = true; };
setInterval(() => { if (dirty) { dirty = false; writeFileSync(DB_FILE, JSON.stringify(db)); } }, 3000);
const U = (id) => (db.users[id] ??= { likes: [], history: [], queue: [], now: null, mode: null });

// ---------- helpers ----------
const esc = (s = '') => String(s).replace(/[&<>]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;' }[c]));
const fmt = (s) => (s ? `${Math.floor(s / 60)}:${String(Math.floor(s % 60)).padStart(2, '0')}` : '--:--');
const clip = (s, n) => Array.from(String(s)).slice(0, n).join('');
const cut = (s, n) => (Array.from(String(s)).length > n ? clip(s, n - 1) + '…' : String(s));
const ID_RE = /^[\w-]{11}$/;
const LOGO = '⦏𝐍𝐎 𝐋𝐎𝐕𝐄⦐ ✦✦✧';
const LINE = '━━━━━━━━━━━━━━━━━━';

// Telegram HTML with new lines -> rich message HTML
const toRich = (html) => String(html).split(/(<blockquote>[\s\S]*?<\/blockquote>)/).map((part) => {
  const quote = part.startsWith('<blockquote>');
  const x = (quote ? part.slice(12, -13) : part.replace(/^\n+|\n+$/g, '')).replace(/\n/g, '<br>');
  return !x ? '' : quote ? `<blockquote>${x}</blockquote>` : `<p>${x}</p>`;
}).join('');
async function tg(method, params = {}, form = null) {
  if (!form && (method === 'sendMessage' || method === 'editMessageText') && params.text) {
    const { text, parse_mode, link_preview_options, ...rest } = params;
    const html = toRich(parse_mode === 'HTML' ? text : text.replace(/[&<>]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;' }[c])));
    try { return await tgCall(method === 'sendMessage' ? 'sendRichMessage' : method, { ...rest, rich_message: { html } }); }
    catch (e) { if (/not modified/i.test(e.message)) throw e; console.error('TG rich:', e.message); }
  }
  return tgCall(method, params, form);
}
async function tgCall(method, params = {}, form = null) {
  const res = await fetch(API + method, form
    ? { method: 'POST', body: form }
    : { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(params) });
  const j = await res.json();
  if (!j.ok) { const e = new Error(j.description); e.code = j.error_code; throw e; }
  return j.result;
}
// FormData.set(name, value, filename) only accepts a filename when value is a Blob.
// A cached Telegram file_id is a plain string, so it must be sent without a filename.
const setFile = (form, name, media, filename) =>
  typeof media === 'string' ? form.set(name, media) : form.set(name, media, filename);
const safe = (p) => p.catch((e) => { if (!/not modified/i.test(e.message)) console.error('TG:', e.message); });

// ---------- speed layer ----------
// Why the old version was slow / broken:
//  * yt-dlp was used for search AND download. YouTube blocks datacenter IPs on download
//    ("Sign in to confirm you're not a bot") and the yt-dlp binary itself crashed while unpacking.
//  * after the failures it waited for long timeouts before trying any backup API.
// Now: search = direct YouTube request (~0.5s, cached), download = ALL APIs at the same time
// (first valid answer wins), yt-dlp = last resort only (limited to 2 at once, own TMPDIR, cookies.txt supported).
const UA = 'Mozilla/5.0 (Linux; Android 13; Pixel 7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Mobile Safari/537.36';
const MAX_BYTES = 49e6;
const XAPI = 'https://apiii-xrina.my.id';
const PYI = join(TMP, 'pyi'); mkdirSync(PYI, { recursive: true }); // PyInstaller unpack dir for yt-dlp
const COOKIES = join(__dir, 'cookies.txt');
let toolsReady = Promise.resolve();

let ytSlots = 2; const ytWaiters = [];
async function ytRun(args, opts = {}) {
  await toolsReady;
  if (ytSlots <= 0) await new Promise((r) => ytWaiters.push(r));
  ytSlots--;
  try {
    return await run(YTDLP, [...(existsSync(COOKIES) ? ['--cookies', COOKIES] : []), ...args], { ...opts, env: { ...process.env, TMPDIR: PYI, TEMP: PYI, TMP: PYI } });
  } finally { ytSlots++; ytWaiters.shift()?.(); }
}

// --- YouTube search without yt-dlp ---
const YT_CV = '2.20250620.01.00';
const durSec = (s = '') => s.split(':').reduce((a, x) => a * 60 + (+x || 0), 0);
function* walkVideos(o) {
  if (!o || typeof o !== 'object') return;
  if (o.videoRenderer?.videoId) yield o.videoRenderer;
  for (const v of Object.values(o)) yield* walkVideos(v);
}
async function ytSearchFast(q, n) {
  const r = await fetch('https://www.youtube.com/youtubei/v1/search?prettyPrint=false', {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'user-agent': UA, 'accept-language': 'en-US,en;q=0.9', 'x-youtube-client-name': '1', 'x-youtube-client-version': YT_CV },
    body: JSON.stringify({ context: { client: { clientName: 'WEB', clientVersion: YT_CV, hl: 'en', gl: 'IN' } }, query: q, params: 'EgIQAQ==' }),
    signal: AbortSignal.timeout(6000),
  });
  if (!r.ok) throw new Error('yt search ' + r.status);
  return pickVideos(await r.json(), n);
}
// second way (the normal results page), used when the first one is slow or fails
async function ytSearchPage(q, n) {
  const r = await fetch('https://www.youtube.com/results?sp=EgIQAQ%253D%253D&hl=en&search_query=' + encodeURIComponent(q), {
    headers: { 'user-agent': UA.replace(/\(Linux[^)]*\)/, '(Windows NT 10.0; Win64; x64)').replace(' Mobile', ''), 'accept-language': 'en-US,en;q=0.9', cookie: 'SOCS=CAI' },
    signal: AbortSignal.timeout(7000),
  });
  if (!r.ok) throw new Error('yt page ' + r.status);
  const m = (await r.text()).match(/ytInitialData\s*=\s*(\{[\s\S]+?\});\s*<\/script>/);
  if (!m) throw new Error('yt page: no data');
  return pickVideos(JSON.parse(m[1]), n);
}
function pickVideos(json, n) {
  const seen = new Set(), out = [];
  for (const v of walkVideos(json)) {
    if (seen.has(v.videoId) || !ID_RE.test(v.videoId) || !v.lengthText?.simpleText) continue; // skip live / shorts-without-length
    seen.add(v.videoId);
    out.push({ id: v.videoId, title: (v.title?.runs ?? []).map((x) => x.text).join('') || v.videoId,
      artist: v.ownerText?.runs?.[0]?.text ?? v.longBylineText?.runs?.[0]?.text ?? '', dur: durSec(v.lengthText.simpleText) });
    if (out.length >= n) break;
  }
  if (!out.length) throw new Error('yt search: no results');
  return out;
}
async function ytSearchSlow(q, n) { // fallback only
  const { stdout } = await ytRun(['--flat-playlist', '-J', '--no-warnings', `ytsearch${n}:${q}`], { maxBuffer: 20e6, timeout: 40000 });
  return JSON.parse(stdout).entries.filter((e) => e && ID_RE.test(e.id)).map((e) => ({ id: e.id, title: e.title, artist: e.uploader || e.channel || '', dur: e.duration || 0 }));
}
async function searchFast(q, n) {
  let timer, startNow;
  const late = new Promise((res) => { startNow = res; timer = setTimeout(res, 1500); });
  const first = ytSearchFast(q, n);
  first.catch((e) => { console.error('search(fast):', e.message); startNow(); });
  let done = false;
  const second = late.then(() => { if (done) throw new Error('not needed'); return ytSearchPage(q, n); });
  try { return await Promise.any([first, second]); }
  finally { done = true; clearTimeout(timer); startNow(); }
}
const searchCache = new Map(), pending = new Map();
const CACHE_MS = 60 * 60e3;
async function search(q, n = 6) {
  const key = n + '|' + q.toLowerCase();
  const hit = searchCache.get(key);
  if (hit && Date.now() - hit.t < CACHE_MS) return hit.list;
  if (pending.has(key)) return pending.get(key);
  const job = (async () => {
    let list = [];
    try { list = await searchFast(q, n); }
    catch { list = await ytSearchSlow(q, n); }
    for (const t of list) db.tracks[t.id] = { ...db.tracks[t.id], ...t };
    if (list.length) { save(); searchCache.set(key, { t: Date.now(), list }); if (searchCache.size > 300) searchCache.delete(searchCache.keys().next().value); }
    return list;
  })().finally(() => pending.delete(key));
  pending.set(key, job);
  return job;
}

// --- download sources (all asked at the same time; add / remove freely) ---
// a(link, q) / v(link, q) return the API url for audio / video, or null if the source has no such kind.
const enc = encodeURIComponent;
const NEOXR_KEY = process.env.NEOXR_KEY || 'wmz2lD';
const neoxr = (l, type, quality) => `https://api.neoxr.eu/api/youtube?url=${enc(l)}&type=${type}&quality=${quality}&apikey=${enc(NEOXR_KEY)}`;
const ZEFRON_KEY = process.env.ZEFRON_KEY || 'ZEFRONFREE029796201521Z';
// zefron takes a YouTube video id and sends the file itself; other sites are skipped
const zefron = (l, type) => {
  const id = l.match(/(?:youtu\.be\/|youtube\.com\/(?:watch\?(?:[^#]*&)?v=|shorts\/|embed\/|live\/))([\w-]{11})/)?.[1];
  return id ? `https://yt.zefronapi.me/download?url=${id}&type=${type}&api_key=${enc(ZEFRON_KEY)}` : null;
};
// JerryCoder /youtube and /alldown return a "medias" list: audio -> best m4a; video -> only formats that have sound
const pickMedias = (j, kind) => {
  if (!Array.isArray(j?.medias)) return pickMedia(j, kind);
  const audio = (m) => m.type === 'audio' || /^audio\//.test(m.mimeType ?? '');
  const list = j.medias.filter((m) => m?.url && (kind === 'a' ? audio(m) : !audio(m) && (m.audioQuality || m.is_audio)));
  const score = (m) => (/^(mp4|m4a)$/.test(m.ext ?? m.extension ?? '') ? 1e9 : 0) + (+m.bitrate || 0);
  return list.sort((x, y) => score(y) - score(x))[0]?.url ?? null;
};
const NEXRAY = 'https://api.nexray.eu.cc/downloader';
const SOURCES = [
  { name: 'azbry', a: (l) => `https://api.azbry.com/api/download/ytplay2?q=${enc(l)}`, pick: (j) => j.result?.download },
  { name: 'nexray-play', a: (l) => `${NEXRAY}/ytplay?q=${enc(l)}`, pick: (j) => j.result?.download_url },
  { name: 'nexray-mp3', a: (l) => `${NEXRAY}/ytmp3?url=${enc(l)}`, pick: (j) => j.result?.url },
  { name: 'xrina-dl', a: (l) => `${XAPI}/download/youtube-dl?url=${enc(l)}`, v: (l) => `${XAPI}/download/youtube-dl?url=${enc(l)}`, pick: (j, k) => j.data?.[k === 'v' ? 'mp4' : 'mp3']?.url },
  { name: 'zefron', a: (l) => zefron(l, 'audio'), v: (l) => zefron(l, 'video') },
  { name: 'neoxr', a: (l) => neoxr(l, 'audio', '128kbps'), v: (l) => neoxr(l, 'video', '720p') },
  { name: 'rabbit', a: (l) => `https://rabbitapi.zone.id/api/song?url=${enc(l)}` },
  { name: 'rabbit-q', a: (_, q) => q && `https://rabbitapi.zone.id/api/song?url=${enc(q)}` },
  { name: 'jerry', a: (l) => `https://jerrycoder.oggyapi.workers.dev/down/ytmp3?url=${enc(l)}`, v: (l) => `https://jerrycoder.oggyapi.workers.dev/down/ytmp4?url=${enc(l)}` },
  { name: 'jerry-v1', a: (l) => `https://jerrycoder.oggyapi.workers.dev/down/ytmp3-v1?url=${enc(l)}`, v: (l) => `https://jerrycoder.oggyapi.workers.dev/down/ytmp4-v1?url=${enc(l)}` },
  { name: 'jerry-yt', a: (l) => `https://jerrycoder.oggyapi.workers.dev/down/youtube?url=${enc(l)}`, v: (l) => `https://jerrycoder.oggyapi.workers.dev/down/youtube?url=${enc(l)}`, pick: pickMedias },
  { name: 'jerry-all', a: (l) => `https://jerrycoder.oggyapi.workers.dev/down/alldown?url=${enc(l)}`, v: (l) => `https://jerrycoder.oggyapi.workers.dev/down/alldown?url=${enc(l)}`, pick: pickMedias },
  { name: 'xrina', a: (l) => `${XAPI}/download/ytmp3?url=${enc(l)}`, v: (l) => `${XAPI}/download/ytmp4?url=${enc(l)}` },
];
const IMG_RE = /thumb|cover|image|poster|avatar|icon|banner/i;
// walk any JSON shape and pick the most likely media link
function pickMedia(j, kind) {
  const c = [];
  (function w(v, key = '') {
    if (typeof v === 'string') {
      if (!/^https?:\/\//i.test(v) || IMG_RE.test(key) || /\.(jpe?g|png|webp|gif)(\?|$)/i.test(v)) return;
      if (/youtube\.com\/watch|youtu\.be\/|open\.spotify\.com/i.test(v)) return;
      let s = 0;
      if (/download|dl|link|url|media|stream|file/i.test(key)) s += 2;
      if (kind === 'a' ? /audio|mp3|m4a|song/i.test(key + v) : /video|mp4|720|480|360/i.test(key + v)) s += 3;
      if (kind === 'a' && /video|mp4/i.test(key)) s -= 3;
      if (kind === 'v' && /audio|mp3/i.test(key)) s -= 3;
      c.push([s, v]);
    } else if (Array.isArray(v)) v.forEach((x) => w(x, key));
    else if (v && typeof v === 'object') for (const [k, x] of Object.entries(v)) w(x, k);
  })(j);
  c.sort((x, y) => y[0] - x[0]);
  return c[0]?.[1] ?? null;
}
const isMediaType = (ct) => /^(audio|video)\//i.test(ct) || /octet-stream|mpegurl|mp4|webm|ogg/i.test(ct);
// ask ONE source -> returns a fetch Response whose body is the media file (headers already checked)
async function viaSource(src, kind, link, q, ac) {
  const api = src[kind]?.(link, q);
  if (!api) throw new Error(src.name + ': n/a');
  const timer = setTimeout(() => ac.abort(), 25000); // only for getting the answer, cleared below
  try {
    const hdr = { 'user-agent': UA, accept: 'application/json,audio/*,video/*,*/*' };
    let res = await fetch(api, { headers: hdr, redirect: 'follow', signal: ac.signal });
    if (!res.ok) throw new Error(`${src.name}: HTTP ${res.status}`);
    if (!isMediaType(res.headers.get('content-type') ?? '')) {
      let j; try { j = JSON.parse(await res.text()); } catch { throw new Error(src.name + ': not json'); }
      const m = (src.pick ?? pickMedia)(j, kind);
      if (!m) throw new Error(src.name + ': no media link');
      res = await fetch(m, { headers: { 'user-agent': UA, accept: '*/*' }, redirect: 'follow', signal: ac.signal });
      if (res.status === 403) res = await fetch(m, { redirect: 'follow', signal: ac.signal });
      if (!res.ok) throw new Error(`${src.name}: media HTTP ${res.status}`);
    }
    const ct = res.headers.get('content-type') ?? '';
    if (/text\/html|json/i.test(ct)) throw new Error(src.name + ': media link returned ' + ct);
    const len = +res.headers.get('content-length') || 0;
    if (len > MAX_BYTES) throw new Error(src.name + ': file too big');
    // read the first 128KB before this source may win: a source that answers but sends no data loses
    const reader = res.body.getReader(), head = [];
    let size = 0;
    while (size < 128e3) {
      const { done, value } = await reader.read();
      if (done) break;
      head.push(value); size += value.length;
    }
    if (size < 10000) throw new Error(src.name + ': file too small');
    async function* body() {
      yield* head;
      for (;;) { const { done, value } = await reader.read(); if (done) return; yield value; }
    }
    return { headers: res.headers, body: body() };
  } finally { clearTimeout(timer); }
}
async function raceSources(kind, link, q, skip) {
  const list = SOURCES.filter((s) => s[kind] && !skip.has(s.name));
  if (!list.length) throw new Error('all APIs failed');
  const acs = list.map(() => new AbortController());
  const errs = [];
  try {
    const { i, res } = await Promise.any(list.map((s, i) => viaSource(s, kind, link, q, acs[i]).then((res) => ({ i, res }), (e) => { errs.push(e.message); throw e; })));
    acs.forEach((a, j) => j !== i && a.abort());
    console.log(`⚡ ${kind === 'v' ? 'video' : 'audio'} from ${list[i].name}`);
    return { res, ac: acs[i], name: list[i].name };
  } catch { acs.forEach((a) => a.abort()); throw new Error('all APIs failed: ' + errs.join(' | ')); }
}
async function saveBody({ res, ac }, dest) {
  const stall = setTimeout(() => ac.abort(), 60000); // one source gets max 1 min, then the next one is tried
  let n = 0;
  const cap = new Transform({ transform(ch, _, cb) { n += ch.length; n > MAX_BYTES ? cb(new Error('file over 49MB')) : cb(null, ch); } });
  try { await pipeline(Readable.from(res.body), cap, createWriteStream(dest)); }
  catch (e) { rmSync(dest, { force: true }); throw e; }
  finally { clearTimeout(stall); }
  if (statSync(dest).size < 10000) { rmSync(dest, { force: true }); throw new Error('file too small (API error page?)'); }
  return dest;
}
function extFor(res, kind) {
  const ct = res.headers.get('content-type') ?? '';
  if (kind === 'v') return '.mp4';
  if (/mp4|m4a|aac/i.test(ct)) return '.m4a';
  return '.mp3';
}
let jobNo = 0;
const blocked = new Set(); // videos YouTube refused with the "not a bot" check
const BLOCKED_MSG = () => `⚠️ YouTube blocked this server, so the file could not be downloaded.\n${existsSync(COOKIES) ? 'cookies.txt is present but expired or not accepted. Export a fresh one.' : 'Fix: put a YouTube cookies.txt next to bot.js and restart.'}`;
async function downloadYtdlp(id, kind, stem) {
  const out = join(TMP, stem);
  const base = ['--no-playlist', '--no-warnings', '--max-filesize', '49M', '-o', out + '.%(ext)s', ...(FFDIR ? ['--ffmpeg-location', FFDIR] : [])];
  const args = kind === 'v'
    ? [...base, '-f', 'b[height<=480][ext=mp4]/bv*[height<=480][vcodec^=avc]+ba[ext=m4a]/b[height<=480]/b', '--merge-output-format', 'mp4']
    : [...base, '-x', '--audio-format', 'mp3', '--audio-quality', '5', '--embed-metadata'];
  const src = db.tracks[id]?.url ?? `https://www.youtube.com/watch?v=${id}`;
  const tries = db.tracks[id]?.url ? [[]] : [
    ['--js-runtimes', 'node:' + process.execPath],
    ['--extractor-args', 'youtube:player_client=android_vr'],
    ['--js-runtimes', 'node:' + process.execPath, '--extractor-args', 'youtube:player_client=tv,web_safari,mweb'],
  ];
  let err;
  for (const extra of tries) {
    try { await ytRun([...args, ...extra, '--', src], { timeout: 120000 }); err = null; break; }
    catch (e) { err = e; console.error('yt-dlp try failed:', (e.stderr || e.message).trim().split('\n').pop().slice(0, 200)); }
  }
  if (err) { if (/not a bot/i.test(err.stderr || err.message)) blocked.add(id); throw err; }
  blocked.delete(id);
  const f = readdirSync(TMP).find((x) => x.startsWith(stem + '.') && !/\.(part|ytdl)$/.test(x));
  if (!f) throw new Error('download failed (file > 49MB?)');
  return join(TMP, f);
}
async function download(id, kind) {
  const t = db.tracks[id];
  const isYT = !t?.url;
  const stem = `${id}_${kind}_${++jobNo}`; // unique, so two users asking the same song do not clash
  const apiTry = async () => {
    const link = t?.url ?? `https://www.youtube.com/watch?v=${id}`;
    const q = t && t.title !== id ? clip(`${t.title} ${t.artist}`.trim(), 100) : '';
    const failed = new Set();
    for (;;) {
      const win = await raceSources(kind, link, q, failed); // throws when no source is left
      try { return await saveBody(win, join(TMP, stem + extFor(win.res, kind))); }
      catch (e) { failed.add(win.name); console.error(`${win.name} broke:`, e.message); }
    }
  };
  // YouTube: APIs first (fast, no bot-check), yt-dlp last. Other sites: yt-dlp first.
  const viaTool = () => downloadYtdlp(id, kind, stem);
  const order = isYT ? [apiTry, viaTool] : [viaTool, apiTry];
  let last;
  for (const f of order) { try { return await f(); } catch (e) { last = e; console.error('download step failed:', e.message.slice(0, 300)); } }
  throw last;
}
async function fetchThumb(id) { // small cover for the audio player, never blocks longer than 4s
  try {
    const r = await fetch(`https://i.ytimg.com/vi/${id}/mqdefault.jpg`, { signal: AbortSignal.timeout(4000) });
    if (!r.ok) return null;
    const b = await r.blob(); return b.size < 190000 ? b : null;
  } catch { return null; }
}

// link OR name -> track (links: YouTube and any site yt-dlp supports, Spotify via title lookup)
const hid = (u) => createHash('sha1').update(u).digest('hex').slice(0, 11);
const ytLinkId = (u) => u.match(/(?:youtu\.be\/|youtube\.com\/(?:shorts\/|embed\/|live\/)|[?&]v=)([\w-]{11})/i)?.[1] ?? null;
async function resolve(input) {
  input = input.trim();
  const m = input.match(/https?:\/\/\S+/i);
  if (!m) return (await search(clip(input, 120), 1))[0] ?? null;
  const url = m[0];
  const yid = ytLinkId(url);
  if (yid) { // YouTube link: no yt-dlp needed, oEmbed gives the title instantly
    if (db.tracks[yid]?.title) return db.tracks[yid];
    let t = { id: yid, title: yid, artist: '', dur: 0 };
    try {
      const r = await fetch('https://www.youtube.com/oembed?format=json&url=' + enc('https://www.youtube.com/watch?v=' + yid), { signal: AbortSignal.timeout(6000) });
      const j = await r.json(); t = { id: yid, title: j.title || yid, artist: j.author_name || '', dur: 0 };
    } catch {}
    db.tracks[yid] = t; return t;
  }
  if (/open\.spotify\.com/i.test(url)) {
    try {
      const r = await fetch('https://open.spotify.com/oembed?url=' + enc(url), { signal: AbortSignal.timeout(15000) });
      const j = await r.json();
      if (j.title) return (await search(j.title, 1))[0] ?? null;
    } catch {}
    return null;
  }
  const { stdout } = await ytRun(['--no-playlist', '--no-warnings', '--skip-download', '-J', '--', url], { maxBuffer: 20e6, timeout: 60000 });
  const e = JSON.parse(stdout);
  const yt = ID_RE.test(e.id ?? '') && /youtube/i.test(e.extractor ?? '');
  const id = yt ? e.id : hid(url);
  const t = { id, title: e.title || 'Untitled', artist: e.uploader || e.channel || '', dur: e.duration || 0, ...(yt ? {} : { url }) };
  db.tracks[id] = t; return t;
}

// ---------- menu picture + links ----------
const MENU_IMG = 'https://files.catbox.moe/w1hnif.png';
const WEB_URL = 'https://sur-music-no1.vercel.app';
const SUPPORT_URL = 'https://t.me/ApXeminibot';
// a picture cached from an older menu image must not be reused
if (db.bannerUrl !== MENU_IMG) { db.banner = null; db.bannerUrl = MENU_IMG; save(); }

// ---------- keyboards ----------
// Telegram Bot API 9.4+: button style = primary (blue) | success (green) | danger (red)
const STYLE = {
  home: 'primary', explore: 'success', library: 'danger', homenew: 'primary', explorenew: 'success', librarynew: 'danger',
  'ask:a': 'success', 'ask:v': 'danger', now: 'primary', queue: 'success', rand: 'danger', cat: 'primary',
  p: 'success', 'p:v': 'danger', q: 'primary', like: 'danger', likep: 'danger', next: 'success', prev: 'primary',
  liked: 'danger', hist: 'primary', clrh: 'danger', clrq: 'danger', dq: 'danger',
  ai: 'success', help: 'primary',
};
const btn = (text, data) => {
  const [c, a] = data.split(':');
  const style = STYLE[`${c}:${a}`] ?? STYLE[c] ?? 'primary';
  return { text, callback_data: data, style };
};
const nav = (active) => [[
  btn(active === 'home' ? '• 🏠 Home •' : '🏠 Home', 'home'),
  btn(active === 'explore' ? '• 🧭 Explore •' : '🧭 Explore', 'explore'),
  btn(active === 'library' ? '• 📚 Library •' : '📚 Library', 'library'),
]];
const kbHome = () => ({ inline_keyboard: [
  [btn('🎵 Search Song', 'ask:a'), btn('🎬 Search Video', 'ask:v')],
  [btn('🔥 Trending', 'cat:trending'), btn('🎲 Surprise me', 'rand')],
  [btn('▶️ Now playing', 'now'), btn('⏭ Up next', 'queue')],
  [btn('🤖 AI Tools', 'ai'), btn('📜 Commands', 'help')],
  [{ text: '𝐖𝐄𝐁', url: WEB_URL, style: 'danger' }, { text: '𝐒𝐔𝐏𝐏𝐎𝐑𝐓𝐄𝐑', url: SUPPORT_URL, style: 'primary' }],
  ...nav('home'),
] });
const kbBack = (to = 'home') => ({ inline_keyboard: [[btn('⬅️ Back', to)], ...nav('')] });
const CATS = [
  ['🔥 Trending', 'trending', 'trending songs 2026'], ['🇧🇩 Bangla Hits', 'bn', 'bangla new song 2026'],
  ['🇮🇳 Hindi Hits', 'hi', 'hindi new songs 2026'], ['💔 Sad', 'sad', 'sad songs'],
  ['💞 Romantic', 'love', 'romantic songs'], ['🌙 Lo-fi', 'lofi', 'lofi chill beats'],
  ['🎸 Rock / Band', 'rock', 'bangla band rock songs'], ['🎤 Arijit Singh', 'arijit', 'Arijit Singh songs'],
  ['🎧 Remix / DJ', 'remix', 'dj remix songs'], ['🕌 Nasheed', 'nasheed', 'nasheed'],
];
const kbExplore = () => ({ inline_keyboard: [
  ...Array.from({ length: Math.ceil(CATS.length / 2) }, (_, i) => CATS.slice(i * 2, i * 2 + 2).map((c) => btn(c[0], 'cat:' + c[1]))),
  ...nav('explore'),
] });
const kbLibrary = () => ({ inline_keyboard: [
  [btn('❤️ Liked songs', 'liked'), btn('🕘 History', 'hist')],
  [btn('📃 Up next', 'queue'), btn('🗑 Clear history', 'clrh')],
  ...nav('library'),
] });
const kbResults = (list, kind, back = 'home') => ({ inline_keyboard: [
  ...list.map((t, i) => [btn(`${i + 1}. ${cut(t.title, 38)}`, `p:${kind}:${t.id}`), btn('➕', 'q:' + t.id)]),
  [btn('🔍 New search', 'ask:' + kind), btn('⬅️ Back', back)],
  ...nav(''),
] });
const kbPlayer = (uid, id) => {
  const liked = U(uid).likes.includes(id);
  return { inline_keyboard: [
    [btn(liked ? '❤️ Liked' : '♡ Like', 'like:' + id), btn('➕ Queue', 'q:' + id), btn('🎬 Video', `p:v:${id}`)],
    [btn('⏮ Prev', 'prev'), btn('⏭ Next', 'next'), btn('📃 Up next', 'queue')],
    [btn('🏠 Home', 'homenew'), btn('🧭 Explore', 'explorenew'), btn('📚 Library', 'librarynew')],
  ] };
};

// ---------- panel (banner message) ----------
// cover picture of the first song in a list (null -> normal banner)
const cover = (list) => (list[0] && !list[0].url ? `https://i.ytimg.com/vi/${list[0].id}/hqdefault.jpg` : null);
async function richPanel(method, extra, caption, kb, photo, local = false) {
  const form = new FormData();
  for (const [k, v] of Object.entries(extra)) form.set(k, String(v));
  const media = photo || db.banner || (local ? null : MENU_IMG);
  if (!media) form.set('banner', await openAsBlob(join(__dir, 'banner.png')), 'banner.png');
  form.set('reply_markup', JSON.stringify(kb));
  form.set('rich_message', JSON.stringify({ html: `<img src="tg://photo?id=top"/>${toRich(caption)}`, media: [{ id: 'top', media: { type: 'photo', media: media || 'attach://banner' } }] }));
  let m;
  try { m = await tgCall(method, {}, form); }
  catch (e) {
    if (media !== MENU_IMG || /not modified/i.test(e.message)) throw e;
    console.error('menu image:', e.message); // link unreachable -> local banner.png
    return richPanel(method, extra, caption, kb, photo, true);
  }
  if (!photo && !db.banner && !local) { const id = m.rich_message?.blocks?.find((b) => b.type === 'photo')?.photo?.at(-1)?.file_id; if (id) { db.banner = id; save(); } }
  return m;
}
async function sendPanel(chat, caption, kb, photo) {
  try { return await richPanel('sendRichMessage', { chat_id: chat }, caption, kb, photo); }
  catch (e) { console.error('TG rich panel:', e.message); }
  if (photo) {
    try { return await tg('sendPhoto', { chat_id: chat, photo, caption, parse_mode: 'HTML', reply_markup: kb }); }
    catch (e) { console.error('TG cover:', e.message); }
  }
  const send = async (media) => {
    const form = new FormData();
    form.set('chat_id', String(chat)); form.set('caption', caption); form.set('parse_mode', 'HTML');
    form.set('reply_markup', JSON.stringify(kb));
    setFile(form, 'photo', media, 'banner.png');
    return tg('sendPhoto', {}, form);
  };
  try {
    const m = await send(db.banner || MENU_IMG);
    if (!db.banner) { db.banner = m.photo.at(-1).file_id; save(); }
    return m;
  } catch (e) {
    console.error('menu image:', e.message);
    db.banner = null; save(); // stale file_id or dead link -> upload the local banner
    return send(await openAsBlob(join(__dir, 'banner.png')));
  }
}
async function panel(ctx, caption, kb, photo) {
  const m = ctx.msg;
  // a menu is edited in place; a song / video card is never overwritten
  if (m?.rich_message && !m.rich_message.blocks?.some((b) => b.type === 'audio' || b.type === 'video')) {
    try { return await richPanel('editMessageText', { chat_id: ctx.chat, message_id: m.message_id }, caption, kb, photo); }
    catch (e) {
      if (/not modified/i.test(e.message)) return;
      console.error('TG rich edit:', e.message);
    }
  }
  if (m?.photo) {
    const media = photo || db.banner || MENU_IMG; // also puts the banner back when leaving a song list
    if (media) {
      try { return await tg('editMessageMedia', { chat_id: ctx.chat, message_id: m.message_id, media: { type: 'photo', media, caption, parse_mode: 'HTML' }, reply_markup: kb }); }
      catch (e) {
        if (/not modified/i.test(e.message)) return;
        console.error('TG edit:', e.message);
      }
    }
    try { return await tg('editMessageCaption', { chat_id: ctx.chat, message_id: m.message_id, caption, parse_mode: 'HTML', reply_markup: kb }); }
    catch (e) {
      if (/not modified/i.test(e.message)) return;
      console.error('TG edit:', e.message);
    }
  }
  return safe(sendPanel(ctx.chat, caption, kb, photo));
}

// ---------- /ping ----------
const PING_IMG = MENU_IMG;
const cpuTimes = () => cpus().reduce((a, { times: t }) => {
  const total = t.user + t.nice + t.sys + t.idle + t.irq;
  return { idle: a.idle + t.idle, total: a.total + total };
}, { idle: 0, total: 0 });
async function cpuPercent() {
  const a = cpuTimes();
  await new Promise((r) => setTimeout(r, 500));
  const b = cpuTimes();
  return b.total > a.total ? (100 * (1 - (b.idle - a.idle) / (b.total - a.total))).toFixed(1) + '%' : 'n/a';
}
function diskPercent() {
  try {
    const d = statfsSync(__dir), used = d.blocks - d.bfree;
    return (100 * used / (used + d.bavail)).toFixed(1) + '%';
  } catch { return 'n/a'; }
}
function upText(sec) {
  return `${Math.floor(sec / 3600)}h:${Math.floor((sec % 3600) / 60)}m:${Math.floor(sec % 60)}s`;
}
async function sendPing(chat) {
  const t0 = performance.now();
  await safe(tg('getMe'));
  const ms = (performance.now() - t0).toFixed(2);
  const caption = [
    '<blockquote><b>✦ ᴘɪɴɢ & sʏsᴛᴇᴍ sᴛᴀᴛs ⚡</b>',
    '',
    `🏓 ᴘɪɴɢ › ${ms} ms`,
    '',
    `⏰ ᴜᴘᴛɪᴍᴇ › ${upText(process.uptime())}`,
    `🧠 ʀᴀᴍ › ${(100 * (1 - freemem() / totalmem())).toFixed(1)}%`,
    `⚙️ ᴄᴘᴜ › ${await cpuPercent()}`,
    `💾 ᴅɪsᴋ › ${diskPercent()}`,
    '',
    '✧ sᴍᴏᴏᴛʜ • ғᴀsᴛ • sᴛᴀʙʟᴇ ✧</blockquote>',
  ].join('\n').replace(' & ', ' &amp; ');
  const reply_markup = { inline_keyboard: [[{ text: 'SUPPORT', url: SUPPORT_URL, style: 'primary' }]] };
  try { await tg('sendPhoto', { chat_id: chat, photo: PING_IMG, caption, parse_mode: 'HTML', reply_markup }); }
  catch (e) { // image link unreachable -> still send the stats
    console.error('ping photo:', e.message);
    await safe(tg('sendMessage', { chat_id: chat, text: caption, parse_mode: 'HTML', reply_markup }));
  }
}

// ---------- screens ----------
const TZ_NAME = process.env.TZ_NAME || 'Asia/Dhaka'; // greeting time zone (.env: TZ_NAME=Asia/Kolkata)
function greet() {
  const h = +new Intl.DateTimeFormat('en-GB', { hour: 'numeric', hourCycle: 'h23', timeZone: TZ_NAME }).format(new Date());
  return h < 5 ? ['🌌', 'Good night'] : h < 12 ? ['🌅', 'Good morning'] : h < 17 ? ['☀️', 'Good afternoon'] : h < 21 ? ['🌆', 'Good evening'] : ['🌙', 'Good night'];
}
const homeText = (name, uid) => {
  const [ico, hi] = greet();
  const u = uid ? U(uid) : { likes: [], history: [], queue: [] };
  return [
    `<b>${LOGO}</b>`,
    '╭──────────────────╮',
    `  ${ico} ${hi}, <b>${esc(cut(name, 24))}</b>`,
    '╰──────────────────╯',
    '<blockquote>🎧 Send a song name or paste any link.\nI will deliver the real audio / video file in seconds ⚡</blockquote>',
    '<b>✦ Quick commands</b>',
    '🎵 /song <i>name</i>   🎬 /video <i>name</i>',
    '📥 /ytmp3 • /ytmp4 • /aio • /spotify',
    '🤖 /gpt • /gemini • /prompt',
    LINE,
    `❤️ <b>${u.likes.length}</b> liked  •  🕘 <b>${u.history.length}</b> played  •  📃 <b>${u.queue.length}</b> queued`,
  ].join('\n');
};
const helpText = () => [
  `<b>${LOGO}</b>`, LINE, '📜 <b>All commands</b>', '',
  '🎵 <b>Music</b>', '/song <i>name</i> — search, pick, play', '/play <i>name or link</i> — instant song', '/ytmp3 • /spotify <i>name or link</i>', '',
  '🎬 <b>Video</b>', '/video <i>name</i> — search, pick, play', '/ytmp4 • /ytdl • /aio <i>name or link</i>', '',
  '🤖 <b>AI</b>', '/gpt • /chatgpt • /gemini <i>question</i>', '/prompt <i>image link</i>', '',
  '🏠 /start — main menu',
  '🏓 /ping — bot speed & system stats',
].join('\n');
const aiText = () => [
  `<b>${LOGO}</b>`, LINE, '🤖 <b>AI Tools</b>', '',
  '💬 /gpt <i>question</i> — quick answer', '🧠 /chatgpt <i>question</i> — ChatGPT', '✨ /gemini <i>question</i> — remembers your chat', '🖼 /prompt <i>image link</i> — image → prompt', '',
  '<i>Example: /gemini write a Bangla caption for a sunset</i>',
].join('\n');
const screens = {
  home: (ctx) => panel(ctx, homeText(ctx.name, ctx.uid), kbHome()),
  help: (ctx) => panel(ctx, helpText(), kbBack('home')),
  ai: (ctx) => panel(ctx, aiText(), kbBack('home')),
  explore: (ctx) => panel(ctx, `<b>${LOGO}</b>\n${LINE}\n🧭 <b>Explore</b>\nPick a category 👇`, kbExplore()),
  library: (ctx) => {
    const u = U(ctx.uid);
    return panel(ctx, `<b>${LOGO}</b>\n${LINE}\n📚 <b>Your Library</b>\n❤️ Liked: <b>${u.likes.length}</b>  •  🕘 History: <b>${u.history.length}</b>  •  📃 Queue: <b>${u.queue.length}</b>`, kbLibrary());
  },
};
function listText(title, list) {
  if (!list.length) return `<b>${LOGO}</b>\n${LINE}\n${title}\n\nNothing here yet 🌙`;
  return `<b>${LOGO}</b>\n${LINE}\n${title}\n\n` + list.map((t, i) => `<b>${i + 1}.</b> ${esc(cut(t.title, 60))}\n     <i>${esc(cut(t.artist, 30))}</i> • ${fmt(t.dur)}`).join('\n');
}
async function showList(ctx, title, list, kind = 'a', back = 'home') {
  return panel(ctx, listText(title, list), kbResults(list, kind, back), cover(list));
}
async function doSearch(ctx, q, kind) {
  if (/https?:\/\//i.test(q)) return direct(ctx, q, kind, kind === 'v' ? 'ytmp4' : 'ytmp3');
  safe(tg('sendChatAction', { chat_id: ctx.chat, action: 'typing' }));
  let list;
  try { list = await search(q, 6); } catch (e) { console.error(e.message); return safe(tg('sendMessage', { chat_id: ctx.chat, text: '⚠️ Search failed, please try again later.' })); }
  if (!list.length) return safe(tg('sendMessage', { chat_id: ctx.chat, text: '🔎 Nothing found. Try another name.' }));
  const title = `${kind === 'v' ? '🎬' : '🔍'} <b>${esc(cut(q, 40))}</b> — ${list.length} results`;
  const kb = kbResults(list, kind);
  if (ctx.msg) return panel(ctx, listText(title, list), kb, cover(list));
  return safe(sendPanel(ctx.chat, listText(title, list), kb, cover(list)));
}

// ---------- playback ----------
const busy = new Set();
// Bot API 10.1+ rich message: picture, player and buttons in ONE bubble (no gap)
async function sendCard(chat, kind, t, media, { art = null, thumb = null, markup = null } = {}) {
  const form = new FormData();
  const up = typeof media !== 'string';
  const main = { type: kind === 'v' ? 'video' : 'audio', media: up ? 'attach://file' : media };
  if (kind === 'v') main.supports_streaming = true;
  else { main.title = t.title; main.performer = t.artist; if (t.dur) main.duration = Math.round(t.dur); }
  if (up) {
    form.set('file', media, kind === 'v' ? 'video.mp4' : 'song.mp3');
    if (thumb) { main.thumbnail = 'attach://thumb'; form.set('thumb', thumb, 'thumb.jpg'); }
  }
  form.set('chat_id', String(chat));
  if (markup) form.set('reply_markup', markup);
  const text = toRich(`<b>${esc(t.title)}</b>\n<i>${esc(t.artist)}</i>\n${LOGO}`);
  const html = kind === 'v'
    ? `<video src="tg://video?id=main"></video>${text}`
    : `${art ? '<figure><img src="tg://photo?id=art" tg-spoiler/></figure>' : ''}<audio src="tg://audio?id=main"></audio>${text}`;
  form.set('rich_message', JSON.stringify({ html, media: [...(art && kind !== 'v' ? [{ id: 'art', media: { type: 'photo', media: art } }] : []), { id: 'main', media: main }] }));
  return tgCall('sendRichMessage', {}, form);
}
async function play(ctx, id, kind = 'a', { push = true, silent = false } = {}) {
  if (!ID_RE.test(id)) return;
  if (busy.has(ctx.uid)) { const m = '⏳ Your last request is still loading, please wait…'; safe(tg('sendMessage', { chat_id: ctx.chat, text: m })); return 'busy'; }
  busy.add(ctx.uid);
  const u = U(ctx.uid);
  const t = db.tracks[id] ?? { id, title: id, artist: '', dur: 0 };
  const wait = await safe(tg('sendMessage', { chat_id: ctx.chat, text: `⏳ <b>${esc(cut(t.title, 50))}</b>\n${kind === 'v' ? '🎬 Video' : '🎵 Song'} is being prepared…`, parse_mode: 'HTML' }));
  let file;
  try {
    const key = id + kind;
    let media = db.fileIds[key];
    let thumb = null;
    if (!media) {
      safe(tg('sendChatAction', { chat_id: ctx.chat, action: kind === 'v' ? 'upload_video' : 'upload_voice' }));
      const th = fetchThumb(id); // runs while the file downloads
      file = await download(id, kind);
      media = await openAsBlob(file);
      thumb = await th;
    }
    const caption = `<b>${esc(t.title)}</b>\n<i>${esc(t.artist)}</i>\n${LOGO}`;
    const markup = JSON.stringify(kbPlayer(ctx.uid, id));
    const sendMedia = (m) => {
      const form = new FormData();
      form.set('chat_id', String(ctx.chat));
      form.set('caption', caption);
      form.set('parse_mode', 'HTML');
      form.set('reply_markup', markup);
      const ext = file ? extname(file) : kind === 'v' ? '.mp4' : '.mp3';
      if (kind === 'v') { setFile(form, 'video', m, id + ext); form.set('supports_streaming', 'true'); }
      else { setFile(form, 'audio', m, id + ext); form.set('title', t.title); form.set('performer', t.artist); if (t.dur) form.set('duration', String(t.dur)); }
      if (thumb && typeof m !== 'string') { form.set('thumbnail', 'attach://thumb'); form.set('thumb', thumb, 'thumb.jpg'); }
      return tg(kind === 'v' ? 'sendVideo' : 'sendAudio', {}, form);
    };
    let sent;
    const art = kind === 'a' ? cover([t]) : null;
    try { sent = await sendCard(ctx.chat, kind, t, media, { art, thumb, markup }); }
    catch (e) { // fall back to the normal audio / video message
      console.error('TG card:', e.message);
      if (art) await safe(tg('sendPhoto', { chat_id: ctx.chat, photo: art, has_spoiler: true }));
    }
    if (!sent) try { sent = await sendMedia(media); }
    catch (e) {
      if (typeof media !== 'string') {
        if (!thumb) throw e;
        thumb = null; sent = await sendMedia(media); // retry without cover image
      } else {
        // cached file_id no longer valid -> download again and upload fresh
        delete db.fileIds[key]; save();
        file = await download(id, kind);
        thumb = await fetchThumb(id);
        sent = await sendMedia(await openAsBlob(file));
      }
    }
    const type = kind === 'v' ? 'video' : 'audio';
    const fid = (sent[type] ?? sent.rich_message?.blocks?.find((b) => b.type === type)?.[type])?.file_id;
    if (fid) { db.fileIds[key] = fid; }
    if (push) { if (u.now && u.now !== id) u.history.unshift(u.now); u.history = [...new Set(u.history)].slice(0, 50); }
    u.now = id; save();
    if (wait) safe(tg('deleteMessage', { chat_id: ctx.chat, message_id: wait.message_id }));
    return true;
  } catch (e) {
    console.error('play:', e.message);
    if (silent) { if (wait) safe(tg('deleteMessage', { chat_id: ctx.chat, message_id: wait.message_id })); return false; }
    if (wait) safe(tg('editMessageText', { chat_id: ctx.chat, message_id: wait.message_id, text: blocked.has(id) ? BLOCKED_MSG() : '⚠️ Could not send (file over 50MB or download failed). Try another one.' }));
  } finally {
    if (file) try { rmSync(file, { force: true }); } catch {}
    busy.delete(ctx.uid);
  }
}
async function nextTrack(ctx) {
  const u = U(ctx.uid);
  if (busy.has(ctx.uid)) return play(ctx, u.now ?? '', 'a'); // only shows the "please wait" note; queue stays untouched
  let id = u.queue.shift();
  if (!id) {
    const cur = db.tracks[u.now];
    const list = await search(cur ? `${cur.artist} ${cur.title} similar songs` : 'trending songs', 6).catch(() => []);
    id = list.find((t) => t.id !== u.now)?.id;
  }
  save();
  if (id) return play(ctx, id, 'a');
  return safe(tg('sendMessage', { chat_id: ctx.chat, text: 'Nothing else found 🌙' }));
}

// ---------- Xrina API commands ----------
// command: [path, parameter, hint]
const XCMDS = {
  ytdl: ['/download/youtube-dl', 'url', 'Video link or name'],
  ytmp3: ['/download/ytmp3', 'url', 'Song link or name'],
  ytmp4: ['/download/ytmp4', 'url', 'Video link or name'],
  aio: ['/download/aio2', 'url', 'Any video link or name'],
  spotify: ['/download/play-spotify', 'query', 'Spotify link or song name'],
  play: ['/download/play', 'q', 'Song link or name'],
  gpt: ['/ai/gpt', 'text', 'Your question'],
  chatgpt: ['/ai/chatgpt', 'text', 'Your question'],
  gemini: ['/ai/gemini2.5-pro', 'text', 'Your question'],
  prompt: ['/ai-image/imagetoprompt', 'url', 'Public image link'],
};
const xHelp = () => '📜 Command list\n\n' + Object.entries(XCMDS).map(([c, [, , h]]) => `/${c} ${h}`).join('\n') + '\n/song name\n/video name\n/start menu';
function xLinks(v, key = '', out = []) {
  if (typeof v === 'string') { if (/^https?:\/\//.test(v)) out.push(`${key}: ${v}`); }
  else if (v && typeof v === 'object') for (const [k, x] of Object.entries(v)) xLinks(x, k, out);
  return out;
}
async function xrina(ctx, cmd, input) {
  const [path, param, hint] = XCMDS[cmd];
  const say = (text) => safe(tg('sendMessage', { chat_id: ctx.chat, text: clip(text, 4000), link_preview_options: { is_disabled: true } }));
  if (!input) return say(`Usage: /${cmd} ${hint}`);
  const url = new URL(path, XAPI);
  url.searchParams.set(param, input);
  if (cmd === 'gemini') {
    const u = U(ctx.uid);
    u.session ??= 's' + Math.random().toString(36).slice(2, 12); save();
    url.searchParams.set('session', u.session);
  }
  safe(tg('sendChatAction', { chat_id: ctx.chat, action: 'typing' }));
  const AI = ['gpt', 'chatgpt', 'gemini'];
  const urls = [url];
  if (AI.includes(cmd)) for (const other of AI) if (other !== cmd) { const x = new URL(XCMDS[other][0], XAPI); x.searchParams.set('text', input); urls.push(x); }
  let why = '';
  for (const u of urls) {
    try {
      const r = await fetch(u, { signal: AbortSignal.timeout(urls.length > 1 ? 30000 : 90000) });
      const j = await r.json();
      if (!r.ok || j.status === false) throw new Error(j.message || j.error || 'HTTP ' + r.status);
      const d = j.data ?? j.result ?? j;
      const answer = typeof d === 'string' ? d : d.response ?? d.prompt ?? d.answer ?? d.reply ?? d.text ?? d.message;
      if (typeof answer === 'string' && answer.trim()) return say(answer);
      const links = xLinks(d);
      if (links.length) return say(`${d.title ?? '✅ Result'}\n\n${links.join('\n\n')}`);
      throw new Error('empty answer');
    } catch (e) { why = e.message; console.error('xrina:', cmd, e.message); }
  }
  return say('⚠️ API failed, please try again later. (' + String(why).slice(0, 150) + ')');
}

// ---------- link/name -> real audio/video file ----------
function xMedia(v, key = '') {
  if (typeof v === 'string') {
    if (!/^https?:\/\//.test(v) || /thumb|cover|image|poster/i.test(key) || /\.(jpe?g|png|webp)(\?|$)/i.test(v)) return null;
    return /youtube\.com\/watch|youtu\.be|open\.spotify\.com/i.test(v) ? null : v;
  }
  if (v && typeof v === 'object') for (const [k, x] of Object.entries(v)) { const r = xMedia(x, k); if (r) return r; }
  return null;
}
// backup: ask the external API for a media link, download it and upload the real file
async function apiFallback(ctx, cmd, input, kind) {
  if (!XCMDS[cmd]) return false;
  try {
    const [path, param] = XCMDS[cmd];
    const url = new URL(path, XAPI); url.searchParams.set(param, input);
    const j = await (await fetch(url, { signal: AbortSignal.timeout(90000) })).json();
    const d = j.data ?? j.result ?? j;
    const link = xMedia(d); if (!link) return false;
    const f = await fetch(link, { redirect: 'follow', signal: AbortSignal.timeout(180000) });
    if (!f.ok) return false;
    const buf = await f.arrayBuffer();
    if (buf.byteLength < 10000 || buf.byteLength > 49e6) return false;
    const title = typeof d.title === 'string' ? d.title : '';
    const form = new FormData();
    form.set('chat_id', String(ctx.chat)); form.set('parse_mode', 'HTML');
    form.set('caption', `<b>${esc(title)}</b>\n${LOGO}`);
    if (kind === 'v') { setFile(form, 'video', new Blob([buf]), 'video.mp4'); form.set('supports_streaming', 'true'); }
    else { setFile(form, 'audio', new Blob([buf]), 'audio.mp3'); if (title) form.set('title', title); }
    try { await sendCard(ctx.chat, kind, { title: title || (kind === 'v' ? 'Video' : 'Song'), artist: '' }, new Blob([buf])); }
    catch (e) { console.error('TG card:', e.message); await tg(kind === 'v' ? 'sendVideo' : 'sendAudio', {}, form); }
    return true;
  } catch (e) { console.error('fallback:', e.message); return false; }
}
// song/video by link OR name -> sends the actual file
async function direct(ctx, input, kind, cmd) {
  const note = await safe(tg('sendMessage', { chat_id: ctx.chat, text: kind === 'v' ? '🔎 Searching video…' : '🔎 Searching song…' }));
  let t = null;
  try { t = await resolve(input); } catch (e) { console.error('resolve:', e.message); }
  if (note) safe(tg('deleteMessage', { chat_id: ctx.chat, message_id: note.message_id }));
  if (t && await play(ctx, t.id, kind, { silent: true })) return;
  if (await apiFallback(ctx, cmd, input, kind)) return;
  return safe(tg('sendMessage', { chat_id: ctx.chat, text: t && blocked.has(t.id) ? BLOCKED_MSG() : '⚠️ Could not get the file (not found, private, or over 50MB). Try another link or name.' }));
}
const AUDIO_CMDS = new Set(['ytmp3', 'play', 'spotify']);
const VIDEO_CMDS = new Set(['ytdl', 'ytmp4', 'aio']);

// ---------- updates ----------
async function onMessage(m) {
  if (!m.text) return;
  const ctx = { chat: m.chat.id, uid: m.from.id, name: m.from.first_name || 'friend', msg: null };
  const u = U(ctx.uid);
  const text = m.text.trim();
  // /cmd, /cmd@botname, /cmd arguments...
  const cm = text.match(/^\/(\w+)(?:@\w+)?(?:\s+([\s\S]+))?$/);
  const cmd = cm?.[1].toLowerCase();
  const arg = cm?.[2]?.trim();
  if (cmd) u.mode = null;
  if (cmd === 'start' || cmd === 'home' || cmd === 'menu') { u.mode = null; return safe(sendPanel(ctx.chat, homeText(ctx.name, ctx.uid), kbHome())); }
  if (cmd === 'ping') return sendPing(ctx.chat);
  if (cmd === 'help' || cmd === 'commands') return safe(sendPanel(ctx.chat, helpText(), kbBack('home')));
  if (cmd === 'video' || cmd === 'v' || cmd === 'song' || cmd === 's') {
    const kind = cmd === 'video' || cmd === 'v' ? 'v' : 'a';
    if (arg) return doSearch(ctx, arg, kind);
    // "/video" or "/song" without a name: ask for it (the next message is used as the search)
    u.mode = kind;
    return safe(tg('sendMessage', { chat_id: ctx.chat, parse_mode: 'HTML',
      text: `${kind === 'v' ? '🎬 <b>Video search</b>' : '🎵 <b>Song search</b>'}\n✍️ Send the name now…\n<i>Example: /${kind === 'v' ? 'video' : 'song'} Arijit Singh Tum Hi Ho</i>` }));
  }
  if (cmd && Object.hasOwn(XCMDS, cmd)) {
    if (arg && AUDIO_CMDS.has(cmd)) return direct(ctx, arg, 'a', cmd);
    if (arg && VIDEO_CMDS.has(cmd)) return direct(ctx, arg, 'v', cmd);
    return xrina(ctx, cmd, arg);
  }
  if (text.startsWith('/')) return;
  const kind = u.mode === 'v' ? 'v' : 'a';
  u.mode = null;
  return doSearch(ctx, /https?:\/\//i.test(text) ? text : clip(text, 120), kind);
}

async function onCallback(c) {
  const ctx = { chat: c.message.chat.id, uid: c.from.id, name: c.from.first_name || 'friend', msg: c.message, cb: c.id };
  const u = U(ctx.uid);
  const [cmd, a, b] = c.data.split(':');
  // answer the button immediately (Telegram drops the answer if it comes after a long download)
  let toast;
  const has = (list, x) => list.includes(x);
  if (cmd === 'p') toast = a === 'v' ? '🎬 Video on the way…' : '🎵 Song on the way…';
  else if (cmd === 'cat') toast = '🔎 Searching…';
  else if (cmd === 'rand') toast = '🎲 Picking a song…';
  else if (cmd === 'next') toast = '⏭ Next…';
  else if (cmd === 'ask') toast = a === 'v' ? '🎬 Now send the video name' : '🎵 Now send the song name';
  else if (cmd === 'q' && ID_RE.test(a)) toast = has(u.queue, a) ? '📃 Already in queue' : `➕ Added to queue (${u.queue.length + 1})`;
  else if (cmd === 'like' || cmd === 'likep') toast = has(u.likes, a) ? '💔 Like removed' : '❤️ Liked!';
  else if (cmd === 'prev') toast = u.history.length ? '⏮ Previous…' : 'No previous song';
  else if (cmd === 'now' && !db.tracks[u.now]) toast = 'Nothing played yet 🌙';
  else if (cmd === 'clrq') toast = '🗑 Queue cleared';
  else if (cmd === 'clrh') toast = '🗑 History cleared';
  safe(tg('answerCallbackQuery', { callback_query_id: c.id, text: toast }));
  switch (cmd) {
    case 'home': case 'explore': case 'library': case 'help': case 'ai': await screens[cmd](ctx); break;
    case 'homenew': case 'explorenew': case 'librarynew': await screens[cmd.slice(0, -3)]({ ...ctx, msg: null }); break;
    case 'ask': u.mode = a;
      await panel(ctx, `<b>${LOGO}</b>\n${LINE}\n${a === 'v' ? '🎬 <b>Video search</b>' : '🎵 <b>Song search</b>'}\n\n✍️ Type the name in chat…\n<i>Example: Arijit Singh Tum Hi Ho</i>`, { inline_keyboard: [[btn('⬅️ Back', 'home')]] }); break;
    case 'cat': {
      const cat = CATS.find((x) => x[1] === a); if (!cat) break;
      const list = await search(cat[2], 8).catch(() => []);
      await showList(ctx, `${cat[0]}`, list, 'a', 'explore'); break;
    }
    case 'rand': { const q = ['lofi', 'bangla romantic', 'hindi sad', 'arijit singh', 'trending'][Math.floor(Math.random() * 5)];
      const list = await search(q + ' songs', 6).catch(() => []); const t = list[Math.floor(Math.random() * list.length)]; if (t) await play(ctx, t.id, 'a');
      else await safe(tg('sendMessage', { chat_id: ctx.chat, text: '⚠️ Search failed, please try again.' }));
      break; }
    case 'p': await play(ctx, b, a); break;
    case 'q': if (ID_RE.test(a) && !u.queue.includes(a)) { u.queue.push(a); save(); } break;
    case 'like': {
      const i = u.likes.indexOf(a); if (i >= 0) u.likes.splice(i, 1); else u.likes.unshift(a); save();
      await safe(tg('editMessageReplyMarkup', { chat_id: ctx.chat, message_id: c.message.message_id, reply_markup: kbPlayer(ctx.uid, a) })); break;
    }
    case 'next': await nextTrack(ctx); break;
    case 'prev': {
      const id = u.history[0];
      if (!id) break;
      if (await play(ctx, id, 'a', { push: false }) === true) { u.history = u.history.filter((x) => x !== id); save(); }
      break;
    }
    case 'now': {
      const t = db.tracks[u.now];
      if (!t) break;
      await panel(ctx, `<b>${LOGO}</b>\n${LINE}\n▶️ <b>Now playing</b>\n\n<b>${esc(t.title)}</b>\n<i>${esc(t.artist)}</i>\n⏱ ${fmt(t.dur)}\n<code>▰▰▰▰▰▱▱▱▱▱</code>`,
        { inline_keyboard: [[btn(u.likes.includes(t.id) ? '❤️ Liked' : '♡ Like', 'likep:' + t.id), btn('🔁 Replay', `p:a:${t.id}`)], [btn('⏭ Next', 'next'), btn('🎬 Video', `p:v:${t.id}`)], ...nav('')] });
      break;
    }
    case 'likep': {
      const i = u.likes.indexOf(a); if (i >= 0) u.likes.splice(i, 1); else u.likes.unshift(a); save();
      const rows = c.message.reply_markup?.inline_keyboard;
      if (rows) await safe(tg('editMessageReplyMarkup', { chat_id: ctx.chat, message_id: c.message.message_id,
        reply_markup: { inline_keyboard: rows.map((r) => r.map((x) => (x.callback_data === c.data ? { ...x, text: i >= 0 ? '♡ Like' : '❤️ Liked' } : x))) } }));
      break;
    }
    case 'queue': {
      const list = u.queue.map((id) => db.tracks[id]).filter(Boolean);
      const kb = { inline_keyboard: [...list.slice(0, 8).map((t, i) => [btn(`${i + 1}. ${cut(t.title, 34)}`, `p:a:${t.id}`), btn('✖️', 'dq:' + t.id)]),
        [btn('▶️ Play next', 'next'), btn('🗑 Clear', 'clrq')], ...nav('')] };
      await panel(ctx, listText('⏭ <b>Up next</b>', list.slice(0, 8)), kb); break;
    }
    case 'dq': u.queue = u.queue.filter((x) => x !== a); save(); await onCallback({ ...c, data: 'queue' }); return;
    case 'clrq': u.queue = []; save(); await onCallback({ ...c, data: 'queue' }); return;
    case 'liked': await showList(ctx, '❤️ <b>Liked songs</b>', u.likes.map((id) => db.tracks[id]).filter(Boolean).slice(0, 8), 'a', 'library'); break;
    case 'hist': await showList(ctx, '🕘 <b>History</b>', u.history.map((id) => db.tracks[id]).filter(Boolean).slice(0, 8), 'a', 'library'); break;
    case 'clrh': u.history = []; save(); await screens.library(ctx); break;
  }
}

// ---------- long polling ----------
async function main() {
  // yt-dlp / ffmpeg download in the background: the bot answers immediately and only the last-resort path waits for them
  toolsReady = ensureTools().catch((e) => console.error('⚠️ tools setup (only the yt-dlp fallback is affected):', e.message));
  const me = await tg('getMe');
  await safe(tg('setMyCommands', { commands: [
    { command: 'start', description: '🏠 Main menu' }, { command: 'song', description: '🎵 Search song' }, { command: 'video', description: '🎬 Search video' }, { command: 'help', description: '📜 All commands' }, { command: 'ping', description: '🏓 Ping & system stats' },
    ...Object.entries(XCMDS).map(([command, [, , h]]) => ({ command, description: h })) ] }));
  console.log(`✅ @${me.username} running on Node ${process.version}`);
  console.log(existsSync(COOKIES) ? '🍪 cookies.txt found' : '🍪 cookies.txt NOT found (YouTube may block video downloads)');
  const warm = async () => { for (const c of CATS) await search(c[2], 8).catch(() => []); };
  warm(); setInterval(warm, CACHE_MS + 60e3);
  let offset = 0;
  for (;;) {
    try {
      const ups = await tg('getUpdates', { offset, timeout: 30, allowed_updates: ['message', 'callback_query'] });
      for (const up of ups) {
        offset = up.update_id + 1;
        (up.message ? onMessage(up.message) : up.callback_query ? onCallback(up.callback_query) : Promise.resolve())
          .catch((e) => console.error('handler:', e));
      }
    } catch (e) { console.error('poll:', e.message); await new Promise((r) => setTimeout(r, 3000)); }
  }
}
process.on('SIGINT', () => { writeFileSync(DB_FILE, JSON.stringify(db)); process.exit(0); });
main();
