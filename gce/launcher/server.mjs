#!/usr/bin/env node
// The Cloud Run service ci-kit-launcher (spec §3a The launcher, I12; 2026-10-21 M4): no public ingress, and every
// caller is checked by Cloud Run against the service's invokers before this code runs.
//   POST /tick     Cloud Scheduler's ci-kit-launcher-tick, every minute, with an OIDC token: answered with the outcome
//                  of the tick that serves it. A tick that cannot read Compute Engine or the ledger answers 500, which
//                  Cloud Scheduler logs as a failed execution and the Monitoring alert counts.
//   POST /request  the Pub/Sub push subscription ci-kit-tick-requests-launcher, one message per job queued in a
//                  served repo (gce/webhook): answered when the tick that serves it has ended, so the request keeps the
//                  instance's CPU allocated (request-based billing) for that tick's whole run.
// Both are the same full tick (launcher.mjs), run one at a time with at most one pending (ticker.mjs).
//   POST /guard    Cloud Scheduler's ci-kit-pool-guard, every 15 minutes: dispatches the EC2 guard (pool-guard.yml)
//                  and logs an ERROR when none of its runs succeeded in an hour (guard.mjs). Not a tick, and beside them.
// It runs as ci-kit-launcher@: Compute Engine through the metadata server's token, the App's id and key from Secret
// Manager, and the configs from the kit's main (source.mjs). Clients live as long as the instance, so their ETags
// and installation token carry from tick to tick.
import http from 'node:http';
import { readFile } from 'node:fs/promises';
import { createGce, accessToken } from '../../lib/gce.mjs';
import { parseGceConfig } from './config.mjs';
import { createLauncherGitHub } from './github.mjs';
import { createGceLedger } from './ledger-store.mjs';
import { createCreditManager } from './credit.mjs';
import { Launcher } from './launcher.mjs';
import { createPreparation } from './preparation.mjs';
import { stockoutMemory } from './logic.mjs';
import { createLimits } from './providers/gce.mjs';
import { createProviders } from './providers/index.mjs';
import { createTicker } from './ticker.mjs';
import { createHandler } from './routes.mjs';
import { createGuardTrigger } from './guard.mjs';

const bundled = (name) => readFile(new URL(`../../pool/config/${name}`, import.meta.url), 'utf8');
const say = (severity, message, extra = {}) => console.log(JSON.stringify({ severity, message, ...extra }));
const log = (message) => say('INFO', message);
const LOW_BUDGET = 0.2; // requested ticks stop while the App's remaining GitHub budget is under this share

async function fetchText(url) {
  const res = await fetch(url, { signal: AbortSignal.timeout(20_000) });
  if (res.status === 404) return null; // a deletion commit has no raw file; absence is not a failed refresh
  if (!res.ok) throw new Error(`GET ${url}: ${res.status}`);
  return res.text();
}

let setup = null;
let github = null; // the App's client once set up: its budget gates requested ticks
async function deps(preparation) {
  // The project resolved as every tick's cfg is (config.mjs: CI_KIT_PROJECT, else gce.json's).
  const { project, ledger } = parseGceConfig(await bundled('gce.json'));
  const gce = createGce({ project, token: accessToken() });
  const [appId, pem] = await Promise.all([
    preparation.time('secret.appId', () => gce.secret('ci-kit-app-id')),
    preparation.time('secret.appKey', () => gce.secret('ci-kit-app-key')),
  ]);
  const { gh, source } = createLauncherGitHub({ app: { appId: appId.trim(), pem }, ledgerRepo: ledger.repo,
    fetchText, readBundled: bundled, bundledCommit: process.env.CI_KIT_COMMIT || 'bundled', log });
  github = gh;
  // stockouts: capacity refusals remembered across ticks (logic.mjs stockoutMemory), for this process's life; limits:
  // the placements' quota limits (room.mjs), read live and kept for minutes; rerunChecks: when each run owed a rerun
  // was last read (launcher.mjs settleReruns), and consoles the never-online VMs whose console was logged (logConsoles),
  // since every tick builds a new Launcher.
  return { gce, gh, source, ledgers: new Map(), credits: new Map(), providerState: new Map(), stockouts: stockoutMemory(), rerunChecks: new Map(), consoles: new Set(), limits: createLimits(gce, log) };
}

// The clients, set up once by whichever request comes first; a failed setup is retried by the next.
const setUp = (preparation) => (setup ??= deps(preparation).catch((err) => {
  setup = null;
  throw err;
}));

async function reconcile(preparation) {
  const d = await preparation.time('setup', () => setUp(preparation));
  const { cfg, config, ec2, repoProviders } = await preparation.time('config', () => d.source());
  const key = `${cfg.ledger.repo}#${cfg.ledger.issue_title}`;
  if (!d.ledgers.has(key)) d.ledgers.set(key, createGceLedger(d.gh, cfg.ledger, { log }));
  const error = (message, fields) => say('ERROR', message, fields);
  const providers = createProviders({ gce: d.gce, cfg, config, ec2, log, limits: d.limits });
  if (!d.credits.has(cfg.ledger.repo)) d.credits.set(cfg.ledger.repo, createCreditManager({ gh: d.gh, repo: cfg.ledger.repo, log }));
  const creditPreference = await preparation.time('credit', () => d.credits.get(cfg.ledger.repo).update(ec2));
  const launcher = new Launcher({ provider: providers[0], providers, gh: d.gh, ledger: d.ledgers.get(key), cfg, config, ec2, repoProviders, creditPreference, log, error, stockouts: d.stockouts, providerState: d.providerState, rerunChecks: d.rerunChecks, consoles: d.consoles });
  return { config: config.slice(0, 8), repos: cfg.repos.map((r) => r.repo), ...(await launcher.tick(preparation)), github: d.gh.stats() };
}

// One tick, logged once whoever asked for it. `started` and the launcher's `firstInsert` time the tick's own share of
// a job's wait (gce/latency-report.mjs); `trigger` and `requests` say what it served.
async function tick({ trigger, requests }) {
  const began = Date.now();
  const preparation = createPreparation();
  const served = { trigger, requests, started: new Date(began).toISOString() };
  try {
    const out = await reconcile(preparation);
    const extra = [out.prelaunched.length && `${out.prelaunched.length} pre-launched`, out.raced.length && `${out.raced.length} racing a slow insert`].filter(Boolean);
    const ahead = extra.length ? ` (${extra.join(', ')})` : '';
    say('INFO', `tick: ${out.launched.length} launched${ahead}, ${out.deleted.length} deleted, ${out.finalized.length} finalized`,
      { ...out, ...served, ms: Date.now() - began });
    return out;
  } catch (err) {
    say('ERROR', `tick failed: ${err.stack ?? err.message}`, { ...served, preparation: preparation.calls, ms: Date.now() - began });
    throw err;
  }
}

function budgetLow() {
  const { remaining, limit } = github?.stats() ?? {};
  const low = remaining != null && limit != null && remaining < LOW_BUDGET * limit;
  if (low) say('WARNING', `requested tick dropped: GitHub budget ${remaining}/${limit}, under ${LOW_BUDGET * 100}%; the minute tick serves`);
  return low;
}

const guard = createGuardTrigger({ github: async () => (await setUp(createPreparation())).gh, say });
http.createServer(createHandler({ serve: createTicker({ tick, budgetLow }), guard, say }))
  .listen(Number(process.env.PORT) || 8080, () => log(`ci-kit-launcher listening, kit ${(process.env.CI_KIT_COMMIT || 'bundled').slice(0, 8)}`));
