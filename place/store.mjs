// This machine's placement files: its settings, the decision log, what heavy jobs were seen to take, and the jobs just
// admitted. All of it stays on the machine.
//
//   ~/.config/ci-kit/placement            settings, `key value` lines:
//       mode observe|enforce|off [owner/repo …]    observe when absent; the repos, when given, are the only ones enforced
//       mini <ssh host>                            how to reach the Mac mini; without it the mini is never proposed
//   ~/.local/state/ci-kit/placement/      decisions.jsonl, observed.jsonl, errors.jsonl, dropped.jsonl, admitted.json,
//                                         machine.json, mini.json (docs/placement.md lists every field), and the lock files
import { appendFileSync, mkdirSync, readFileSync, renameSync, statSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { readRegular, tryLock } from './files.mjs';

const MAX_LOG = 8 * 1024 * 1024; // each log keeps this much and one older file of it

export const settingsPath = (env = process.env) => env.CI_KIT_PLACEMENT ?? join(env.HOME ?? homedir(), '.config', 'ci-kit', 'placement');
export const stateDir = (env = process.env) => env.CI_KIT_PLACEMENT_STATE ?? join(env.HOME ?? homedir(), '.local', 'state', 'ci-kit', 'placement');

export function readSettings(path = settingsPath()) {
  const settings = { mode: 'observe', repos: [], mini: null };
  const text = readRegular(path) ?? ''; // the defaults
  for (const line of text.split('\n')) {
    const [key, ...rest] = line.trim().split(/\s+/);
    if (key === 'mode' && ['observe', 'enforce', 'off'].includes(rest[0])) [settings.mode, ...settings.repos] = rest;
    if (key === 'mini' && /^[\w.@-]+$/.test(rest[0] ?? '') && !rest[0].startsWith('-')) settings.mini = rest[0];
  }
  return settings;
}

export const enforces = (settings, repo) => settings.mode === 'enforce' && (settings.repos.length === 0 || settings.repos.includes(repo));

export function openStore(dir = stateDir()) {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const at = (name) => join(dir, name);
  return {
    dir,
    readJson(name, fallback) {
      try {
        return JSON.parse(readFileSync(at(name), 'utf8'));
      } catch {
        return fallback;
      }
    },
    writeJson(name, value) {
      const temp = at(`${name}.${process.pid}.tmp`);
      writeFileSync(temp, JSON.stringify(value));
      renameSync(temp, at(name));
    },
    rotate(name) {
      try {
        if (statSync(at(name)).size > MAX_LOG) renameSync(at(name), at(`${name}.1`));
      } catch { /* no log yet */ }
    },
    append(name, entry) {
      this.rotate(name);
      appendFileSync(at(name), JSON.stringify(entry) + '\n');
    },
    readLog(name) {
      const entries = [];
      for (const file of [`${name}.1`, name]) {
        let text = '';
        try {
          text = readFileSync(at(file), 'utf8');
        } catch { /* none */ }
        for (const line of text.split('\n')) {
          try {
            if (line) entries.push(JSON.parse(line));
          } catch { /* a line cut short */ }
        }
      }
      return entries;
    },
    lock: (name) => tryLock(at(name)),
    // Runs fn while no other process of this machine does. Past `patience` ms it gives up, with no answer, rather than
    // add its own readings to a machine too busy to finish the ones before it.
    async locked(fn, { patience = 60_000 } = {}) {
      let release;
      for (const start = Date.now(); !(release = tryLock(at('decide.lock')));) {
        if (Date.now() - start >= patience) throw Object.assign(new Error('another decision is taking too long'), { code: 'EBUSY' });
        await new Promise((done) => setTimeout(done, 25));
      }
      try {
        return await fn();
      } finally {
        release();
      }
    },
  };
}
