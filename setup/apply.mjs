#!/usr/bin/env node
// Apply a repository's CI environment in a job or a bake. No dependencies beyond the kit's vendored parser:
// the action runs on the runner's own Node, before a project has installed any tooling.
import { spawn } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { createWriteStream } from 'node:fs';
import { link, lstat, mkdtemp, readFile, realpath, rename, rm, stat, writeFile } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { basename, dirname, join, resolve, sep } from 'node:path';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { parseConfig } from '../plan/config.mjs';
import { setupHash } from './hash.mjs';

// An apt index update the lists on the machine can stand in for is cut here (gates.yml's check step cuts its own at the
// same bound): a healthy one takes seconds, while each try at a mirror name the resolver cannot answer took 40 s, and
// an update of them 6-12.5 min. It leaves a slow mirror's index changes two minutes.
const APT_UPDATE_BOUND_S = 120;
// A mirror can be slow and still sending, which no Acquire timeout catches: a consumer's hosted ubuntu-24.04 jobs
// (2026-12-02) fetched one 186-package, 186 MB install from the runner's regional mirror at 60-110 KB/s, a 13.6 MB
// package in 3.5 min; the step took 54 s on some jobs of a run, 15-16.5 min on others, and four jobs reached their
// 30-minute limit mid-download. So a job whose downloads go through a mirror list (the hosted image's sources name
// /etc/apt/apt-mirrors.txt) downloads before it installs, and the first mirror has the time the download takes at
// 2 MB/s, and at least a minute: 93 s for that install. Healthy hosted mirrors gave apt 11-94 MB/s (arachne's 1167 MB
// in 24 s; on 2026-12-02 azure.archive.ubuntu.com 88 MB in 8 s, archive.ubuntu.com 84 MB in 1 s) while us-west-2's
// regional mirror sent 64 KB/s: 2 MB/s is over five times below the slowest healthy mirror and some twenty times
// above the slow ones.
// Past it the download is stopped and another mirror of the list put first; apt keeps the files it finished and
// resumes the one it had begun, so each try fetches only what is left. At most three of a list's mirrors are tried.
const APT_BUDGET_MIN_S = 60, APT_BUDGET_RATE = 2e6, APT_MIRROR_TRIES = 3;
// A vendor's download address can redirect each request to another mirror, and the mirrors can hold different files
// under one name (LibreOffice 26.8.3, 2026-11-29: a re-released dmg on some, the file the cask names on the rest), so
// one request fails the cask's checksum and another passes it. Homebrew keeps a refused download and would reuse it:
// it is removed and the install asked again, which asks the redirect anew. That alone can lose: the redirect's choice
// can stay with a runner (a hosted Mac drew the re-released file on all three tries, 2026-12-01), so an address that
// publishes a Metalink has its mirrors searched first for the file the cask names (caskFromMirrors). The checksum
// itself is never skipped. A placed file must then survive the install: Homebrew asks the cask's URL before using its
// cache, and a cached file whose size differs from the redirect's Content-Length is downloaded again (a hosted Mac,
// 2026-12-01: the placed file passed the fetch, then the install drew the re-released one). So the install after a
// placement runs with curl unable to reach the cask's host (HOMEBREW_CURLRC, connect-to an unused local port), and
// Homebrew, when that request fails, uses the download it has cached, verifying it against the cask. Three tries in all,
// whether a try ends in a refused checksum or a download curl gave up on as too slow.
const CASK_TRIES = 3;
// Every Homebrew call setup makes reads a curl configuration of setup's own (HOMEBREW_CURLRC: Homebrew passes the file to
// curl with --config ahead of its own options, none of which sets these for a download), and nothing else setup runs
// does. A transfer slower than CURL_SPEED_LIMIT bytes/s for CURL_SPEED_TIME_S fails (curl exits 28, "Operation too
// slow"), and a cask download that fails so counts as a failed try, as a refused checksum does. On a consumer's hosted
// Macs (2026-12-06..08) LibreOffice's 300 MB dmg arrived at 20 MB/s at the median of 108 tries and 1.6 MB/s at the
// slowest that finished, while one download crawled at 140 KB/s for 36 minutes and held its job to its 45-minute limit
// before any test ran: 500 KB/s is over three times from either. Homebrew asks curl to retry three times
// (HOMEBREW_CURL_RETRIES), and curl counts a too-slow transfer among what it retries; retry-max-time at the same 60 s
// keeps those retries for errors that come sooner. Homebrew's download queue asks again only a download that raised
// DownloadError, which a cask's does not (Cask::Download#fetch reraises it as CaskError): a crawl costs a try about a
// minute. A transfer just above the limit is not cut, and takes at most its size over the limit (ten minutes for 300 MB). No max-time: one long enough for a large cask at the slowest healthy rate would not save a job.
// CI_KIT_SETUP_CURL_SPEED_LIMIT sets another limit.
const CURL_SPEED_LIMIT = 500_000, CURL_SPEED_TIME_S = 60;
// The mirror search asks at most this many mirrors, in the Metalink's order, and downloads at most two of them (a dmg
// can be hundreds of MB); a probe has seconds. One install's searches, whatever casks it refused, share a budget of four
// minutes, past which the evict-and-retry runs: a hosted runner fetches a 300 MB dmg in well under one, and the rest of
// the job's setup limit stays with Homebrew's own tries. A Metalink is read up to 1 MiB (LibreOffice's is ~80 KB), and
// its size is believed up to 8 GiB: no cask's download comes near that, and past it the Metalink is not used.
const MIRROR_ASKS = 8, MIRROR_DOWNLOADS = 2, MIRROR_PROBE_S = 15, MIRROR_BUDGET_S = 240, METALINK_MAX_BYTES = 1 << 20;
const METALINK_MAX_SIZE = 8 * 2 ** 30;
const unique = (list) => [...new Set(list)];
const missingIsNone = (error) => { if (error.code === 'ENOENT') return null; throw error; };
const lines = (text) => text.split(/\r?\n/).filter(Boolean);
// Homebrew's report of a cask download curl gave up on below setup's speed limit (exit 28, "Operation too slow"):
// Cask::Download#fetch's message, then the URL and curl's own lines (a retry's warnings can come first), in an Actions
// annotation (%0A for its line breaks) or plain, up to the next cask's report.
const TOO_SLOW = /Download failed on Cask '([a-z0-9][\w@+.-]*)' with message: (?:(?!Download failed on Cask )[\s\S])*?curl: \(28\) Operation too slow/g;
const escapeMessage = (text) => text.replaceAll('%', '%25').replaceAll('\r', '%0D').replaceAll('\n', '%0A');
const annotation = (kind, message) => console.log(`::${kind}::${escapeMessage(message)}`);
// A log line carrying a server's text: no control character survives to start a new line, and neither form of a
// workflow command (`::` at a line's start, the legacy `##[` anywhere in one) is left whole.
const printable = (text) => String(text).replace(/[\x00-\x1f\x7f]/g, (c) => `\\x${c.charCodeAt(0).toString(16).padStart(2, '0')}`)
  .replaceAll('##[', '##\\[').replaceAll('::', ':\\:');
// A URL from a Metalink or a cask is used whole or not at all: no whitespace or control character inside it.
const plainUrl = (url) => /^https?:\/\/[^\s\x00-\x1f\x7f]+$/.test(url);
// A mirror is named in the log by its host, and only a plain hostname: its URL can carry `##[`, which plainUrl allows.
const mirrorHost = (url) => {
  const host = URL.canParse(url) ? new URL(url).hostname : '';
  return /^[a-z0-9.-]+$/i.test(host) ? host : 'a mirror';
};
// What an apt install would download, as `--print-uris` names each file: 'URI' file size hash.
const aptDownloads = (text) => lines(text).map((line) => /^'([^']*)' (\S+) (\d+) /.exec(line)).filter(Boolean)
  .map(([, uri, name, size]) => ({ uri, name, size: Number(size) }));
const bytesOf = (files) => files.reduce((sum, { size }) => sum + size, 0);
const megabytes = (bytes) => (bytes / 1e6).toFixed(1);
// The mirror list a download goes through (its URI is mirror+file:<list>/<path in the archive>), or null. The list's
// path ends at the first of the URI's prefixes that is a file.
async function mirrorListOf(uri) {
  if (!uri.startsWith('mirror+file:')) return null;
  const parts = uri.slice('mirror+file:'.length).replace(/^\/\/(?=\/)/, '').split('/');
  for (let end = 2; end < parts.length; end++) {
    const path = parts.slice(0, end).join('/');
    const found = await stat(path).catch(() => null);
    if (!found?.isDirectory()) return found?.isFile() ? path : null;
  }
  return null;
}
// A mirror list's entries in the order apt asks them for every file (apt's methods/mirror.cc sorts them by their
// priority tag, lowest first), or null where apt fixes no such order or the text is no plain list: an entry without a
// priority or sharing one (apt orders a tie at random for each file), a tag that narrows an entry to some files, a
// line that is no URL (a compressed list, which apt also reads). The hosted image's list has an order.
function mirrorEntries(text) {
  const entries = lines(text).filter((line) => !line.startsWith('#')).map((line) => {
    const [uri, ...rest] = line.split('\t');
    const tags = rest.join(' ').split(/\s+/).filter(Boolean);
    const priority = tags.length === 1 ? /^priority:(\d+)$/.exec(tags[0])?.[1] : undefined;
    const plain = URL.canParse(uri) && ['http:', 'https:', 'ftp:', 'file:'].includes(new URL(uri).protocol);
    return plain && priority !== undefined ? { uri, priority: Number(priority) } : null;
  });
  if (entries.some((entry) => !entry) || new Set(entries.map(({ priority }) => priority)).size !== entries.length) return null;
  return entries.sort((a, b) => a.priority - b.priority);
}
// The list naming its entries in this order, each with its place as its priority.
const mirrorListText = (order) => order.map(({ uri }, place) => `${uri}\tpriority:${place + 1}\n`).join('');

export const reportError = (error) => {
  console.error(`::error::${escapeMessage(`ci-kit setup: ${error.message}`)}`);
  process.exitCode = 1;
};

// Presence reads are captured; installs and repository commands stream so a slow installer remains visible.
// stdin is closed: a cask installer cannot wait for a password on the owner's machine.
function command(bin, args, { cwd, env, stream = false }) {
  return new Promise((resolve, reject) => {
    const child = spawn(bin, args, { cwd, env, stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '', stderr = '';
    child.stdout.on('data', (chunk) => { stdout += chunk; if (stream) process.stdout.write(chunk); });
    child.stderr.on('data', (chunk) => { stderr += chunk; if (stream) process.stderr.write(chunk); });
    child.on('error', reject);
    child.on('close', (code, signal) => resolve({ code, stdout, stderr, signal }));
  });
}

// A Metalink (RFC 5854) of one file: its size, its sha-256, and its http(s) mirrors in their priority order (lower
// first; the stable sort keeps the document's order otherwise). A regex reading: no XML parser is installed this early.
function readMetalink(xml) {
  const file = /<file\b[^>]*>([\s\S]*?)<\/file>/.exec(xml)?.[1];
  if (!file) return null;
  const urls = [...file.matchAll(/<url\b([^>]*)>([^<]+)<\/url>/g)]
    .map(([, attributes, url]) => ({ url: url.trim().replaceAll('&amp;', '&'), priority: Number(/\bpriority="(\d+)"/.exec(attributes)?.[1] ?? Infinity) }))
    .filter(({ url }) => plainUrl(url))
    .sort((a, b) => a.priority - b.priority)
    .map(({ url }) => url);
  const sha256 = /<hash\s+type="sha-256"\s*>\s*([a-fA-F0-9]{64})\s*<\/hash>/.exec(file)?.[1].toLowerCase();
  return { size: Number(/<size>\s*(\d+)\s*<\/size>/.exec(file)?.[1]), sha256, urls };
}

// A response's body as text, or null past max bytes: the rest is left unread (leaving the loop cancels the stream).
async function readCapped(answer, max) {
  const chunks = [];
  let size = 0;
  for await (const chunk of answer.body ?? []) {
    if ((size += chunk.length) > max) return null;
    chunks.push(chunk);
  }
  return Buffer.concat(chunks).toString('utf8');
}

export async function applySetup({ root = process.env.GITHUB_WORKSPACE || process.cwd(), mode = 'job', install = false, skip = '', platform = process.platform } = {}) {
  if (!['job', 'bake'].includes(mode)) throw new Error(`mode: expected job or bake, got ${mode}`);
  if (!['linux', 'darwin'].includes(platform)) throw new Error(`unsupported setup platform: ${platform}`);
  const start = performance.now();
  root = resolve(root);
  // Lane authorization belongs to the planner. This action can also be called from a repository's own workflow,
  // and validates its declaration without trying to infer visibility from an optional Actions event payload.
  const { setup } = parseConfig(await readFile(resolve(root, '.github/ci-kit.yml'), 'utf8'), { isPrivate: true });
  const skipped = new Set(skip.split(/\s+/).filter(Boolean));
  if (skipped.size && mode !== 'job') throw new Error('skip input: only supported in job mode');
  const declared = new Set(['apt', 'brew', 'cask'].flatMap((kind) => setup[kind].map((name) => `${kind}:${name}`)));
  for (const name of skipped) {
    if (!declared.has(name)) throw new Error(`skip input: ${name} is not a declared apt:name, brew:name or cask:name package`);
  }
  let scriptBytes;
  if (setup.script) {
    try { scriptBytes = await readFile(resolve(root, setup.script)); }
    catch (e) { throw new Error(`setup.script ${setup.script}: ${e.message}`); }
  }
  const hash = setupHash(setup, scriptBytes);
  const image = process.env.CI_KIT_SETUP_HASH || '';
  const stale = Boolean(image && image !== hash);
  if (image === hash) console.log(`ci-kit setup: image matches setup ${hash}`);
  else if (stale) annotation('notice', `ci-kit setup: image setup ${image} differs from commit setup ${hash}; applying declaration`);

  const env = { ...process.env, CI: 'true', CI_KIT_SETUP_MODE: mode, NONINTERACTIVE: '1' };
  const context = { cwd: root, env };
  // Executable overrides, not shell fragments: tests use real subprocesses without invoking apt or Homebrew.
  const bin = (name, fallback) => env[`CI_KIT_SETUP_${name}`] || fallback;
  const homebrew = bin('BREW', 'brew');
  let curlrc; // setup's curl configuration, once written: every Homebrew call reads it, and no other command
  const speedLimit = Number(env.CI_KIT_SETUP_CURL_SPEED_LIMIT) > 0 ? Number(env.CI_KIT_SETUP_CURL_SPEED_LIMIT) : CURL_SPEED_LIMIT;
  async function attempt(executable, args, label, stream = false, extraEnv = {}) {
    const curl = executable === homebrew && curlrc ? { HOMEBREW_CURLRC: curlrc } : {};
    try { return await command(executable, args, { ...context, env: { ...env, ...curl, ...extraEnv }, stream }); }
    catch (e) { throw new Error(`${label}: ${e.message}`); }
  }
  async function run(executable, args, label, stream = false, extraEnv = {}) {
    const result = await attempt(executable, args, label, stream, extraEnv);
    if (result.code !== 0) {
      throw new Error(`${label} failed (${result.signal || result.code}): ${result.stderr.trim() || result.stdout.trim()}`);
    }
    return result.stdout;
  }

  // Homebrew's cache directory and the one cask's cache entry in it, as Homebrew names them, with the entry's
  // directory resolved (null when it does not exist).
  async function caskCacheEntry(executable, name) {
    const lastPath = (text) => lines(text).findLast((line) => line.startsWith('/'));
    const root = await realpath(lastPath(await run(executable, ['--cache'], 'Homebrew cache directory')) ?? '');
    const cached = lastPath(await run(executable, ['--cache', '--cask', name], `cask cache path of ${name}`));
    if (!cached) throw new Error(`Homebrew named no cache path for cask ${name}`);
    return { root, cached, parent: await realpath(dirname(cached)).catch(missingIsNone) };
  }

  // Removes the one cask's cached download, and only inside Homebrew's cache: the path comes from a subprocess, and
  // its entry can be a symlink, so the entry and what it points to are both resolved and checked before either goes.
  async function evictCaskDownload(executable, name) {
    const { root, cached, parent } = await caskCacheEntry(executable, name);
    if (!parent) return;
    const paths = unique([join(parent, basename(cached)), await realpath(cached).catch(missingIsNone)].filter(Boolean));
    for (const path of paths) {
      if (!path.startsWith(root + sep)) throw new Error(`${path} is outside Homebrew's cache ${root}; nothing removed`);
    }
    for (const path of paths) await rm(path, { force: true });
  }

  // A refused cask whose URL publishes a Metalink (<url>.meta4) is searched for on the mirrors it lists, until the
  // install's search budget ends (an epoch-ms deadline). The authority is the cask's own sha256 (brew info reads the cask
  // for this machine's arch). The Metalink's hash must agree, so its size describes that file: a mirror stating another
  // size is passed over undownloaded, and a download running past it is cut. A file that verifies replaces the cask's
  // entry in Homebrew's cache (the entry, never a symlink's target). Homebrew (6.0 on) installs a cached download that
  // matches the cask's checksum without asking its URL again; an older one would ask the redirect and could replace the
  // file. Returns the host of the mirror the file came from and the cask URL's origin (host and port, for the install to
  // keep away from), or null when nothing was placed. Past the deadline it spawns nothing more and returns null. With
  // replace false (a download that was too slow, not refused) whatever Homebrew holds there (a link too, dangling or not)
  // stays: the mirrors are not searched, and the file found is linked in only where nothing has appeared meanwhile.
  async function caskFromMirrors(executable, name, deadline, replace = true) {
    const say = (text) => console.log(printable(`ci-kit setup: cask ${name}: ${text}`));
    const spent = () => {
      if (Date.now() < deadline) return false;
      say('the mirror search has spent its time');
      return true;
    };
    const within = (ms) => AbortSignal.timeout(Math.max(1, Math.min(ms, deadline - Date.now())));
    // A body left unread is cancelled, so an open connection cannot hold the step until its deadline.
    const discard = (answer) => answer.body?.cancel().catch(() => {});
    if (spent()) return null;
    const [cask] = JSON.parse(await run(executable, ['info', '--json=v2', '--cask', name], `cask info of ${name}`)).casks;
    const sha256 = cask?.sha256;
    if (!/^[a-f0-9]{64}$/.test(sha256 ?? '') || !plainUrl(cask.url ?? '') || !URL.canParse(cask.url)) return null;
    const where = new URL(cask.url);
    if (!/^[a-z0-9.-]+$/i.test(where.hostname)) return null; // it goes into a curl config line
    const origin = `${where.hostname}:${where.port || (where.protocol === 'https:' ? 443 : 80)}`;
    const metalink = await fetch(`${cask.url}.meta4`, { signal: within(MIRROR_PROBE_S * 1000) }).then(async (answer) => {
      if (!answer.ok) { await discard(answer); return null; }
      const text = await readCapped(answer, METALINK_MAX_BYTES);
      if (text === null) say(`its Metalink is over ${METALINK_MAX_BYTES} bytes; not read`);
      return text === null ? null : readMetalink(text);
    }).catch(() => null);
    if (!metalink) return null;
    const sized = Number.isSafeInteger(metalink.size) && metalink.size > 0 && metalink.size <= METALINK_MAX_SIZE;
    if (metalink.sha256 !== sha256 || !sized) {
      say(`its Metalink names sha256 ${metalink.sha256 ?? 'none'} and size ${metalink.size || 'none'}, the cask sha256 ${sha256}; its mirrors are not tried`);
      return null;
    }
    if (spent()) return null;
    const { root, cached, parent } = await caskCacheEntry(executable, name);
    if (!parent?.startsWith(root + sep)) {
      say(`its cache entry ${cached} is not in Homebrew's cache ${root}; its mirrors are not tried`);
      return null;
    }
    const entry = join(parent, basename(cached));
    if (!replace && await lstat(entry).catch(() => null)) {
      say('Homebrew holds a file for it already, which stays; its mirrors are not tried');
      return null;
    }
    let downloads = 0;
    for (const mirror of metalink.urls.slice(0, MIRROR_ASKS)) {
      if (downloads === MIRROR_DOWNLOADS || spent()) break;
      const host = mirrorHost(mirror);
      // The staging file is this attempt's own: a fresh name, created exclusively (never through an existing entry or
      // link), and only a file this attempt created is removed.
      let staged, out;
      try {
        const head = await fetch(mirror, { method: 'HEAD', signal: within(MIRROR_PROBE_S * 1000) });
        await discard(head);
        const length = head.headers.get('content-length')?.trim();
        const size = length ? Number(length) : NaN; // not stated: the download's own cap and hash decide
        if (!head.ok || (Number.isFinite(size) && size !== metalink.size)) {
          say(`${host} answers ${head.ok ? `${size} bytes, not ${metalink.size}` : `HTTP ${head.status}`}; passed over`);
          continue;
        }
        downloads++;
        const path = join(parent, `.ci-kit-${randomBytes(8).toString('hex')}-${basename(cached)}`);
        out = createWriteStream(path, { flags: 'wx' });
        await once(out, 'open');
        staged = path;
        const answer = await fetch(mirror, { signal: within(Infinity) });
        if (!answer.ok) { await discard(answer); throw new Error(`HTTP ${answer.status}`); }
        const hash = createHash('sha256');
        let bytes = 0;
        await pipeline(Readable.fromWeb(answer.body), async function* (chunks) {
          for await (const chunk of chunks) {
            if ((bytes += chunk.length) > metalink.size) throw new Error(`more than the Metalink's ${metalink.size} bytes; cut`);
            hash.update(chunk);
            yield chunk;
          }
        }, out);
        const got = hash.digest('hex');
        if (got !== sha256) { say(`${host} holds sha256 ${got}, not the cask's; not used`); continue; }
        if (replace) {
          await rename(staged, entry);
          staged = undefined;
        } else {
          try { await link(staged, entry); } catch (error) {
            if (error.code !== 'EEXIST') throw error;
            say('Homebrew holds a file for it now, which stays');
            return null;
          }
        }
        return { host, origin };
      } catch (error) { say(`${host}: ${error.message}`); }
      finally {
        out?.destroy();
        if (staged) await rm(staged, { force: true });
      }
    }
    return null;
  }

  // Filter only the job's package requests, never the declaration used for image identity.
  const packages = (kind) => unique(setup[kind]).filter((name) => !skipped.has(`${kind}:${name}`));
  const apt = platform === 'linux' ? packages('apt') : [];
  const brew = platform === 'darwin' ? packages('brew') : [];
  const cask = platform === 'darwin' ? packages('cask') : [];
  if (skipped.size) console.log(`ci-kit setup: skipped ${[...skipped].join(' ')}`);
  const installed = [];
  const quarantined = [];
  if (apt.length) {
    // Query the database once (not one potentially failing query per missing package). Residual configuration is
    // not an installed package. ${Package} omits multiarch suffixes, matching the declaration's Debian names.
    const output = await run(bin('DPKG_QUERY', 'dpkg-query'), ['-W', '-f=${Package}\t${db:Status-Status}\t${Provides}\n'], 'apt presence query');
    const present = new Set();
    for (const line of lines(output)) {
      const [name, status, provides = ''] = line.split('\t');
      if (status !== 'installed') continue;
      present.add(name);
      // A virtual dependency is satisfied by its installed provider, including versioned Provides entries.
      for (const entry of provides.split(',')) {
        const provided = entry.trim().split(/[\s(]/)[0];
        if (provided) present.add(provided);
      }
    }
    const missing = apt.filter((name) => !present.has(name));
    if (missing.length) {
      const sudo = bin('SUDO', 'sudo'), aptGet = bin('APT_GET', 'apt-get');
      // A slow mirror otherwise holds the job until its timeout: apt's own default waits on a stalled connection for
      // minutes per file, and retries nothing (a hosted runner's azure.archive.ubuntu.com held two jobs 30 and 45 min).
      const acquire = ['-o', 'Acquire::Retries=3', '-o', 'Acquire::http::Timeout=30', '-o', 'Acquire::https::Timeout=30'];
      const names = missing.join(', ');
      // Offline first: the lists on the machine (a hosted image ships signed ones) usually name every file the install
      // takes, and the package cache (gates.yml) may already hold them all; an index update then only waits on the
      // mirror (unresolvable Ubuntu mirror names held each update 6-12.5 min to fetch nothing: arachne, 2026-11-11). So
      // apt is asked what the install would download with those lists. Nothing: no update. A download: an update, cut
      // at a bound past which the lists present serve the install (in a job: a bake has the time, and an image should
      // carry current versions). A name they do not know (no lists, or lists older than the package): an update with no
      // bound, since there is no install without it.
      const downloadQuery = () => attempt(sudo, ['-n', aptGet, 'install', '--print-uris', '-qq', '-y', '--no-install-recommends', ...missing], `apt download query for ${names}`);
      const probe = await downloadQuery();
      if (probe.code !== 0) {
        console.log(`ci-kit setup: the apt lists on this machine cannot place ${names} (${lines(probe.stderr.trim() || probe.stdout.trim()).at(-1) ?? `exit ${probe.signal || probe.code}`}); updating them`);
        await run(sudo, ['-n', aptGet, 'update', ...acquire], `apt update for ${names}`, true);
      } else if (lines(probe.stdout).some((line) => line.startsWith("'"))) {
        const bound = mode === 'job' ? ['timeout', '--kill-after=10', String(APT_UPDATE_BOUND_S)] : [];
        const update = await attempt(sudo, ['-n', ...bound, aptGet, 'update', ...acquire], `apt update for ${names}`, true);
        if (update.code !== 0) {
          const why = update.code === 124 ? `did not finish in ${APT_UPDATE_BOUND_S} s` : `failed (${update.signal || update.code})`;
          annotation('warning', `ci-kit setup: apt's index update for ${names} ${why}; installing against the lists on this machine`);
        }
      } else console.log(`ci-kit setup: with the apt lists on this machine nothing needs downloading for ${names}; no index update`);

      // The one mirror list the downloads go through, or null (none, or several).
      const mirrorListFor = async (files) => {
        const found = unique(await Promise.all(files.map(({ uri }) => mirrorListOf(uri)))).filter(Boolean);
        return found.length === 1 ? found[0] : null;
      };
      // A job's download, moved on from a slow mirror (APT_BUDGET_MIN_S), on a GitHub-hosted runner only. Only the order
      // of the mirrors the machine's own list names changes, and the list is changed in place, since apt names its index
      // files after the sources' mirror+file URI and not after the mirrors in it. It is put back when the download ends
      // (restoreList), so the install finds either every file downloaded or the list as the machine had it, as it would
      // without this step. A job cancelled before then cannot put it back, so this runs only where the machine goes with
      // the job: a self-hosted machine keeps its list as its owner wrote it, and a bake has the time, and its image must
      // keep its list. Whatever the download leaves unfinished, the install fetches.
      let restoreList;
      async function downloadAcrossMirrors() {
        const query = await downloadQuery(); // the update may have brought other versions
        let files = query.code === 0 ? aptDownloads(query.stdout) : [];
        // The list as the sources name it, and the file it is (beneath a link, which stays), which is changed.
        const named = await mirrorListFor(files);
        const list = named && await realpath(named).catch(() => null);
        const original = list && await readFile(list).catch(() => null); // put back byte for byte
        const entries = original && mirrorEntries(original.toString('utf8'));
        if (!(entries?.length > 1)) return;
        const shown = printable(named);
        // The files that come through the list, which its mirrors serve (a direct repository's do not).
        const throughList = async (some) => (await Promise.all(some.map(async (file) => (await mirrorListOf(file.uri)) === named && file))).filter(Boolean);
        let staging, changed = false;
        // Written beside the list and renamed over it, so apt never reads a list half written.
        const place = async (bytes) => {
          staging ??= await mkdtemp(join(tmpdir(), 'ci-kit-apt-mirrors-'));
          const staged = join(staging, 'list'), next = join(dirname(list), `.${basename(list)}.ci-kit-${randomBytes(4).toString('hex')}`);
          await writeFile(staged, bytes, { mode: 0o644 });
          try {
            await run(sudo, ['-n', 'cp', staged, next], `apt mirror list ${shown}`);
            await run(sudo, ['-n', 'mv', '-f', next, list], `apt mirror list ${shown}`);
          } catch (error) {
            await attempt(sudo, ['-n', 'rm', '-f', next], `apt mirror list ${shown}`).catch(() => {});
            throw error;
          }
          changed = true;
        };
        restoreList = async () => {
          try { if (changed) await place(original); }
          catch (error) { annotation('warning', `ci-kit setup: ${shown} could not be put back as it was, and names its mirrors in the order this step left: ${error.message}`); }
          finally { if (staging) await rm(staging, { recursive: true, force: true }).catch(() => {}); }
        };
        const switchTo = (order) => place(mirrorListText(order)).then(() => true, (error) => {
          annotation('warning', `ci-kit setup: ${shown} could not be changed, and is as it was (${error.message}); the install downloads what is left`);
          return false;
        });
        const tries = Math.min(entries.length, APT_MIRROR_TRIES), count = files.length, total = bytesOf(files);
        const budgetFor = (bytes) => Math.max(APT_BUDGET_MIN_S, Math.ceil(bytes / APT_BUDGET_RATE));
        console.log(`ci-kit setup: apt downloads ${count} files (${megabytes(total)} MB) for ${names} before installing them; a mirror of ${shown} that has not finished in ${budgetFor(total)} s is passed over for the next`);
        for (let k = 0; ; k++) {
          const host = mirrorHost(entries[k].uri), left = bytesOf(files), listed = bytesOf(await throughList(files)), budget = budgetFor(left);
          const download = await attempt(sudo, ['-n', 'timeout', '--kill-after=10', String(budget), aptGet, 'install', '--download-only', ...acquire, '-y', '--no-install-recommends', ...missing], `apt download for ${names}`, true);
          if (download.code === 0) {
            if (k) console.log(`ci-kit setup: apt's download finished from ${host}`);
            return;
          }
          // timeout exits 124 after its TERM; when the download outlives the grace, its KILL takes timeout too (and sudo
          // dies of it as well).
          if (download.code !== 124 && download.signal !== 'SIGKILL') {
            console.log(`ci-kit setup: apt's download from ${host} failed (${download.signal || download.code}); the install asks for what is left`);
            return;
          }
          const after = await downloadQuery();
          if (after.code !== 0) return;
          const rest = aptDownloads(after.stdout);
          if (!rest.length) return;
          const restListed = await throughList(rest);
          const progress = `${count - rest.length} of ${count} files (${megabytes(total - bytesOf(rest))} of ${megabytes(total)} MB) are done`;
          if (!restListed.length) {
            annotation('warning', `ci-kit setup: apt's download had not finished in ${budget} s, and ${progress}; what is left does not come through ${shown}, so the install fetches it with no bound`);
            return;
          }
          // The list's files it finished (one it had begun, the next mirror resumes).
          const slow = `apt's download from ${host} is slow: in ${budget} s it finished ${megabytes(listed - bytesOf(restListed))} MB, and ${progress}`;
          files = rest;
          if (k + 1 < tries) {
            // The next mirror first, then those not yet tried, then the slow ones: apt asks the others of a file in that
            // order when one fails it.
            const next = entries[k + 1];
            if (!(await switchTo([...entries.slice(k + 1), ...entries.slice(0, k + 1)]))) return;
            annotation('warning', `ci-kit setup: ${slow}; ${mirrorHost(next.uri)} is put first in ${shown} and the download goes on (switch ${k + 1} of ${tries - 1})`);
            continue;
          }
          // Every try spent. What each finished does not say which mirror is fastest (one can finish a file another had
          // nearly fetched), so the install takes the rest from the list as it was (restoreList).
          annotation('warning', `ci-kit setup: ${slow}. Every mirror tried was slow, so ${shown} is put back as it was, and the install downloads the other ${rest.length} files (${megabytes(bytesOf(rest))} MB) with no bound`);
          return;
        }
      }

      // Wherever an update ran: the query after it decides, since the update can change what is downloaded and from where.
      if (mode === 'job' && env.RUNNER_ENVIRONMENT === 'github-hosted' && (probe.code !== 0 || aptDownloads(probe.stdout).length)) {
        try { await downloadAcrossMirrors(); } finally { await restoreList?.(); }
      }
      // Set it after sudo, whose normal environment filtering drops DEBIAN_FRONTEND.
      await run(sudo, ['-n', 'env', 'DEBIAN_FRONTEND=noninteractive', aptGet, 'install', ...acquire, '-y', '--no-install-recommends', ...missing], `apt install ${missing.join(', ')}`, true);
      installed.push(...missing.map((name) => `apt:${name}`));
    }
  }

  // Setup's curl configuration for every Homebrew call (CURL_SPEED_LIMIT), removed when the installs end.
  let curlDir;
  try {
    if (brew.length || cask.length) {
      curlDir = await mkdtemp(join(env.RUNNER_TEMP || tmpdir(), 'ci-kit-curlrc-'));
      // A curl configuration the runner already gives Homebrew (a path, or the legacy flag for ~/.curlrc) stays in force:
      // Homebrew loads only the file HOMEBREW_CURLRC names.
      const prior = env.HOMEBREW_CURLRC?.startsWith('/') ? env.HOMEBREW_CURLRC : env.HOMEBREW_CURLRC ? join(homedir(), '.curlrc') : null;
      const kept = prior ? await readFile(prior, 'utf8').catch(() => '') : '';
      curlrc = join(curlDir, 'curlrc');
      await writeFile(curlrc, `${kept && !kept.endsWith('\n') ? `${kept}\n` : kept}speed-limit = ${speedLimit}\nspeed-time = ${CURL_SPEED_TIME_S}\nretry-max-time = ${CURL_SPEED_TIME_S}\n`);
    }
    for (const [kind, names, flag] of [['brew', brew, '--formula'], ['cask', cask, '--cask']]) {
      if (!names.length) continue;
      const executable = homebrew;
      // Query installed metadata once per list. Querying the declared names instead would let one unknown name
      // abort the whole info read, hiding installed aliases beside it. Unknown names here simply remain missing.
      const output = await run(executable, ['info', '--json=v2', '--installed', flag], `${kind} presence query`);
      const info = JSON.parse(output);
      const present = new Set();
      for (const entry of kind === 'brew' ? info.formulae : info.casks) {
        if (!entry.installed?.length) continue;
        const identities = kind === 'brew'
          ? [entry.name, ...entry.aliases, ...entry.oldnames]
          : [entry.token, ...entry.old_tokens];
        present.add(kind === 'brew' ? entry.full_name : entry.full_token);
        for (const name of identities) {
          present.add(name);
          if (entry.tap && !name.includes('/')) present.add(`${entry.tap}/${name}`);
        }
      }
      const missing = names.filter((name) => !present.has(name));
      if (!missing.length) continue;
      const label = `${kind} install ${missing.join(', ')}`;
      const searched = new Set(); // a cask's mirrors are searched on its first refusal only
      let searchEnds; // the install's one mirror-search budget starts at its first search
      const pinned = new Map(); // a cask whose placed download the install must use -> its URL's origin
      for (let tries = 1; ; tries++) {
        let extraEnv = {};
        try {
          if (pinned.size) {
            const pinnedrc = join(curlDir, 'curlrc-pinned');
            await writeFile(pinnedrc, await readFile(curlrc, 'utf8') + unique([...pinned.values()]).map((origin) => `connect-to = "${origin}:127.0.0.1:9"\n`).join(''));
            extraEnv = { HOMEBREW_CURLRC: pinnedrc };
            console.log(`ci-kit setup: this install keeps away from ${unique([...pinned.values()]).join(', ')}, so Homebrew uses the download placed in its cache`);
          }
          await run(executable, ['install', ...(kind === 'cask' ? ['--cask'] : []), ...missing], label, true, extraEnv);
          break;
        } catch (e) {
          // Homebrew's own words, without the label's package names, and its prompts' exact forms: a cask called
          // 1password is not a password prompt. A prompt ends the step even beside a checksum failure of another cask.
          const said = e.message.startsWith(label) ? e.message.slice(label.length) : e.message;
          if (kind === 'cask' && /sudo: |\bPassword:|a password is required|a terminal is required/i.test(said)) {
            throw new Error(`cask ${missing.join(', ')} needs an administrator to install it on this machine; perform a manual install. ${e.message}`);
          }
          // An install that kept away from a host and still failed (another cask in it needed that host, or Homebrew
          // looked for the placed file under another name) is asked again with every host reachable.
          if (extraEnv.HOMEBREW_CURLRC) {
            pinned.clear();
            if (tries >= CASK_TRIES) throw e;
            annotation('warning', `ci-kit setup: the install that kept away from the refused cask's host failed (try ${tries} of ${CASK_TRIES}); it is asked again with every host reachable`);
            continue;
          }
          // Homebrew names the refused cask by its bare token. It is evicted under the declared name (which may carry a
          // tap) when exactly one missing cask has that token; anything else is not ours to guess, and the failure stands.
          // Two forms: the download's own check, and the install's ("<token>: SHA-256 mismatch", as an annotation in Actions).
          // A download curl gave up on as too slow is asked again the same way, but nothing of it is evicted: what Homebrew
          // holds of it is its own (a partial download it resumes).
          const tokens = kind === 'cask' ? unique([...said.matchAll(/Cask ([a-z0-9][\w@+.-]*) \([^)]*\) reports different checksum|(?<![\w@+.-])([a-z0-9][\w@+.-]*): SHA-256 mismatch/g)].map((match) => match[1] ?? match[2])) : [];
          const slow = kind === 'cask' ? unique([...said.matchAll(TOO_SLOW)].map((match) => match[1])).filter((token) => !tokens.includes(token)) : [];
          const named = (token) => missing.filter((name) => name.split('/').at(-1) === token);
          const refused = [...tokens, ...slow].map(named);
          const tooSlow = `slower than ${speedLimit} bytes/s for ${CURL_SPEED_TIME_S} s`;
          if (!refused.length || refused.some((names) => names.length !== 1)) throw e;
          if (tries >= CASK_TRIES) {
            if (!slow.length) throw e;
            throw new Error(`the download of cask ${slow.map((token) => named(token)[0]).join(', ')} was ${tooSlow} (try ${tries} of ${CASK_TRIES}, the last). ${e.message}`);
          }
          const evicted = [], again = [];
          for (const [name] of refused) {
            const checksum = tokens.includes(name.split('/').at(-1));
            const refusal = checksum ? 'failed its checksum' : `was ${tooSlow}`;
            if (!searched.has(name)) {
              searched.add(name);
              searchEnds ??= Date.now() + Number(env.CI_KIT_SETUP_MIRROR_BUDGET_S || MIRROR_BUDGET_S) * 1000;
              const found = await caskFromMirrors(executable, name, searchEnds, checksum)
                .catch((error) => console.log(printable(`ci-kit setup: cask ${name}: its mirrors could not be searched: ${error.message}`)));
              const host = found?.host;
              if (found) {
                pinned.set(name, found.origin);
                annotation('warning', `ci-kit setup: the download of cask ${name} ${refusal} (try ${tries} of ${CASK_TRIES}); mirror ${host}, listed in its Metalink, holds the file the cask names, which is placed in Homebrew's cache for the install to verify again`);
                continue;
              }
            }
            if (!checksum) { again.push(name); continue; }
            try { await evictCaskDownload(executable, name); }
            catch (cleanup) { throw new Error(`${e.message}\nThe refused download could not be removed for another try: ${cleanup.message}`); }
            pinned.delete(name); // evicted: the next install must reach its URL again
            evicted.push(name);
          }
          if (evicted.length) annotation('warning', `ci-kit setup: the download of cask ${evicted.join(', ')} failed its checksum (try ${tries} of ${CASK_TRIES}); it is removed from Homebrew's cache and the install asked again`);
          if (again.length) annotation('warning', `ci-kit setup: the download of cask ${again.join(', ')} was ${tooSlow} (try ${tries} of ${CASK_TRIES}); the install is asked again`);
        }
      }
      installed.push(...missing.map((name) => `${kind}:${name}`));
      if (kind === 'cask') {
        // brew list <casks> prints artifact paths (possibly Caskroom symlinks), followed by their size in parentheses.
        // Resolve them before inspection and reporting; do not strip quarantine: first-run approval belongs to a human.
        const artifacts = await run(executable, ['list', '--cask', ...missing], `cask artifacts for ${missing.join(', ')}`);
        const apps = unique(lines(artifacts).map((line) => /^(\/.*\.app)(?: \(|$)/.exec(line)?.[1]).filter(Boolean));
        for (const artifact of apps) {
          const app = await realpath(artifact);
          const result = await command(bin('XATTR', 'xattr'), ['-p', 'com.apple.quarantine', app], context);
          if (result.code === 0) {
            quarantined.push(app);
            annotation('warning', `ci-kit setup: ${app} is quarantined; it needs first-run approval on this machine before tests can launch it`);
          }
        }
      }
    }
  } finally { if (curlDir) await rm(curlDir, { recursive: true, force: true }); }

  if (setup.script) await run('bash', [resolve(root, setup.script)], `setup.script ${setup.script}`, true);
  const seconds = ((performance.now() - start) / 1000).toFixed(1);
  const count = (kind) => (kind === 'apt' ? platform === 'linux' : platform === 'darwin') ? unique(setup[kind]).length : 0;
  console.log(`ci-kit setup: declared apt ${count('apt')}, brew ${count('brew')}, cask ${count('cask')}, script ${setup.script ? 'yes' : 'no'}; installed ${installed.join(' ') || 'nothing'} in ${seconds} s`);
  // The install fetches (a registry, a release download), and those fail for a minute at a time: GitHub's release
  // downloads answered 504 for Electron's zip in 3 of 18 hosted Mac jobs over 15 minutes (MAWS run 41995538110). So a
  // failed install is retried once, after a pause; its output above names the first failure, and a second fails the step.
  if (install && setup.install) {
    const installing = () => run('bash', ['-eo', 'pipefail', '-c', setup.install], 'setup.install', true);
    try { await installing(); }
    catch {
      const pause = Number(env.CI_KIT_SETUP_INSTALL_RETRY_S || 30);
      annotation('warning', `ci-kit setup: setup.install failed; retrying it once in ${pause} s (its output above has the failure)`);
      await new Promise((done) => setTimeout(done, pause * 1000));
      await installing();
    }
  }
  return { hash, installed: installed.join(' '), stale, quarantined };
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  try {
    const { values } = parseArgs({ options: { mode: { type: 'string', default: 'job' }, root: { type: 'string' }, install: { type: 'boolean', default: false } } });
    await applySetup(values);
  } catch (e) { reportError(e); }
}
