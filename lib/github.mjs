// A small GitHub REST client. Every call names its repo, so callers work from any directory.
// Authentication is the gh CLI's (`gh auth token`); each request times out after 20 s.
import { execFileSync } from 'node:child_process';

const API = 'https://api.github.com';
const TIMEOUT_MS = 20_000;

// rateLimit: what the error response said about the budget, for a caller that waits it out ({ remaining, reset,
// retryAfter }; reset in epoch s and retryAfter in s, each null when the response did not say).
// method and path: the request's own, apart from the message, which also quotes the body's (a caller that prints
// into a public log names the request, never what GitHub said).
export class GitHubError extends Error {
  constructor(status, message, rateLimit = { remaining: null, reset: null, retryAfter: null }, { method = null, path = null } = {}) {
    super(message);
    this.status = status;
    this.rateLimit = rateLimit;
    this.method = method;
    this.path = path;
  }
}

// A request the caller's `admit` refused: it was not made (a budget the caller keeps, apart from GitHub's).
export class BudgetSpent extends Error {
  constructor() {
    super('github: the caller\'s call budget is spent');
    this.name = 'BudgetSpent';
  }
}

// GitHub answers an exhausted budget, primary or secondary, with a 403 or a 429 whose message names the rate limit.
export const isRateLimited = (e) => [403, 429].includes(e?.status) && /rate limit/i.test(e.message);

const headerNumber = (res, name) => {
  const value = res.headers.get(name);
  return value === null ? null : Number(value);
};

// The token gh is logged in with, or null when gh is missing or not authenticated.
export function ghToken() {
  try {
    const token = execFileSync('gh', ['auth', 'token', '--hostname', 'github.com'], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim();
    return token || null;
  } catch {
    return null;
  }
}

// Polled reads are conditional: the client keeps each GET's ETag and body, sends If-None-Match on the next call,
// and serves the cached body on a 304, which GitHub does not count against the token's rate limit. Every response's
// X-RateLimit-Remaining is recorded, so a poller can slow down before it drains the budget every session shares.
// GitHub's responses report more than one window at a time (different X-RateLimit-Reset values from different
// endpoints in the same poll), so the budget reported is the lowest among the windows not yet reset, with that
// window's X-RateLimit-Limit (an installation token's grows with the account, so a share is read, not assumed).
// token: a string, or an async function of owner/repo (the pool's expiring, owner-routed App tokens). admit: asked
// before each request, pages and retries included; false throws BudgetSpent without making or counting it. onError:
// told of each error answer before it is thrown (a caller that stops a whole token at its rate limit). signal: aborts
// every request in flight, beside each one's own timeout (a caller whose result no longer needs them).
export function createGitHub(token, { fetchImpl = fetch, onRequest = () => {}, now = Date.now, admit = () => true, onError = () => {}, signal = null } = {}) {
  const cache = new Map(); // path → { etag, body }
  const counts = { requests: 0, notModified: 0 };
  const windows = new Map(); // X-RateLimit-Reset (epoch s, or 'unknown') → {remaining, limit} last reported for it
  // The lowest remaining among the windows not yet reset, that window's limit (null when not reported) and its reset
  // (epoch s, or null when unknown).
  const budget = () => {
    const open = [...windows].filter(([reset]) => reset === 'unknown' || reset * 1000 > now());
    if (open.length === 0) return { remaining: null, limit: null, reset: null };
    const [reset, { remaining, limit }] = open.reduce((low, w) => (w[1].remaining < low[1].remaining ? w : low));
    return { remaining, limit, reset: reset === 'unknown' ? null : reset };
  };

  // bytes: the body as a Buffer (an artifact's zip, which GitHub serves by a redirect to storage that needs no token).
  // next: answer { body, next } with the cursor of the Link header's next page (`after`), or null on the last page.
  async function request(method, path, { accept = 'application/vnd.github+json', text = false, bytes = false, conditional = false, next = false, body } = {}) {
    const bearer = typeof token === 'function' ? await token(/^\/repos\/([^/]+\/[^/?]+)/.exec(path)?.[1]) : token;
    const headers = { authorization: `Bearer ${bearer}`, accept, 'x-github-api-version': '2022-11-28' };
    if (body !== undefined) headers['content-type'] = 'application/json';
    const cached = conditional ? cache.get(path) : undefined;
    if (cached) headers['if-none-match'] = cached.etag;
    // Admitted and counted together, with no await between: concurrent requests cannot share one remaining slot.
    if (!admit()) throw new BudgetSpent();
    counts.requests += 1; // an attempt counts, whether or not an answer comes back
    let res;
    try {
      res = await fetchImpl(API + path, {
        method,
        headers,
        body: body === undefined ? undefined : JSON.stringify(body),
        signal: signal ? AbortSignal.any([AbortSignal.timeout(TIMEOUT_MS), signal]) : AbortSignal.timeout(TIMEOUT_MS),
      });
    } catch (e) {
      onRequest({ method, path, status: `failed: ${e.message}`, remaining: null });
      throw e;
    }
    const left = res.headers.get('x-ratelimit-remaining');
    if (left !== null) {
      const reset = res.headers.get('x-ratelimit-reset');
      const limit = res.headers.get('x-ratelimit-limit');
      windows.set(reset === null ? 'unknown' : Number(reset), { remaining: Number(left), limit: limit === null ? null : Number(limit) });
    }
    onRequest({ method, path, status: res.status, remaining: left === null ? null : Number(left) });

    if (res.status === 304 && cached) {
      counts.notModified += 1;
      return cached.body;
    }
    if (!res.ok) {
      let detail = '';
      try {
        detail = (await res.json()).message ?? '';
      } catch {
        // a body that is not JSON adds nothing
      }
      const err = new GitHubError(res.status, `HTTP ${res.status} ${method} ${path}${detail ? `: ${detail}` : ''}`, {
        remaining: headerNumber(res, 'x-ratelimit-remaining'),
        reset: headerNumber(res, 'x-ratelimit-reset'),
        retryAfter: headerNumber(res, 'retry-after'),
      }, { method, path });
      onError(err);
      throw err;
    }
    if (res.status === 204 || res.status === 202) return null;
    const answer = bytes ? Buffer.from(await res.arrayBuffer()) : text ? await res.text() : await res.json();
    const etag = res.headers.get('etag');
    if (conditional && etag) cache.set(path, { etag, body: answer });
    if (next) {
      const link = /<([^>]+)>;\s*rel="next"/.exec(res.headers.get('link') ?? '');
      return { body: answer, next: link ? new URL(link[1]).searchParams.get('after') : null };
    }
    return answer;
  }

  async function paged(path, key, { conditional = false } = {}) {
    const items = [];
    for (let page = 1; ; page += 1) {
      const sep = path.includes('?') ? '&' : '?';
      const body = await request('GET', `${path}${sep}per_page=100&page=${page}`, { conditional });
      // key null: the endpoint returns a bare array
      const batch = key === null ? body : body[key];
      items.push(...batch);
      if (batch.length < 100) return items;
    }
  }

  return {
    request,
    // Requests attempted, how many were answered 304, and the token's budget: { remaining, limit, reset } of the lowest window.
    stats: () => ({ ...counts, ...budget() }),
    // The core budget as /rate_limit reports it ({ limit, remaining, reset, used }); GitHub does not count this read.
    rateLimit: async () => (await request('GET', '/rate_limit')).resources.core,
    runsForCommit: (repo, sha) => paged(`/repos/${repo}/actions/runs?head_sha=${sha}`, 'workflow_runs', { conditional: true }),
    getRun: (repo, id) => request('GET', `/repos/${repo}/actions/runs/${id}`, { conditional: true }),
    listJobs: (repo, id) => paged(`/repos/${repo}/actions/runs/${id}/jobs?filter=latest`, 'jobs', { conditional: true }),
    jobLog: (repo, jobId) => request('GET', `/repos/${repo}/actions/jobs/${jobId}/logs`, { accept: '*/*', text: true }),
    annotations: (repo, checkRunId) => request('GET', `/repos/${repo}/check-runs/${checkRunId}/annotations?per_page=100`),
    runArtifacts: (repo, id) => paged(`/repos/${repo}/actions/runs/${id}/artifacts`, 'artifacts'),
    // The test history's reads (test history spec, Collector): the repo's artifacts a page at a time, newest first;
    // one attempt's jobs; a commit's tree and parents; a comparison's status and files (300 at most, all on the first
    // page, so one commit per page keeps the answer small); an artifact's zip.
    artifactsPage: (repo, page) => request('GET', `/repos/${repo}/actions/artifacts?per_page=100&page=${page}`),
    attemptJobs: (repo, id, attempt) => paged(`/repos/${repo}/actions/runs/${id}/attempts/${attempt}/jobs`, 'jobs'),
    // The gate ledger's reads (gate ledger spec, "Reading GitHub cheaply and completely"): a workflow's runs created
    // in a window (`<iso>..<iso>`), a page at a time with the listing's total_count; one attempt of a run (its own
    // conclusion).
    workflowRuns: (repo, workflow, created, page) =>
      request('GET', `/repos/${repo}/actions/workflows/${workflow}/runs?created=${encodeURIComponent(created)}&per_page=100&page=${page}`),
    attemptRun: (repo, id, attempt) => request('GET', `/repos/${repo}/actions/runs/${id}/attempts/${attempt}?exclude_pull_requests=true`),
    gitCommit: (repo, sha) => request('GET', `/repos/${repo}/git/commits/${sha}`),
    // One page of a ref's activity (pushes, force pushes, merges), newest first: { body, next } (`after`, the cursor of
    // the next page, null on the last).
    activityPage: (repo, ref, after = null) =>
      request('GET', `/repos/${repo}/activity?ref=${encodeURIComponent(ref)}&per_page=100${after ? `&after=${encodeURIComponent(after)}` : ''}`, { next: true }),
    // A file on a branch through the contents API ({ sha, content: base64, … }), and its replacement: a write that names
    // the blob it read (`sha`) is refused with 409 when the file has changed since (the gate ledger's known entries).
    contents: (repo, path, ref) =>
      request('GET', `/repos/${repo}/contents/${path.split('/').map(encodeURIComponent).join('/')}?ref=${encodeURIComponent(ref)}`),
    putContents: (repo, path, body) =>
      request('PUT', `/repos/${repo}/contents/${path.split('/').map(encodeURIComponent).join('/')}`, { body }),
    compare: (repo, base, head) => request('GET', `/repos/${repo}/compare/${base}...${head}?per_page=1`),
    artifactZip: (repo, id) => request('GET', `/repos/${repo}/actions/artifacts/${id}/zip`, { accept: '*/*', bytes: true }),
    cancelRun: (repo, id) => request('POST', `/repos/${repo}/actions/runs/${id}/cancel`),
    // One job (its run_attempt and conclusion), and the two reruns GitHub allows once a run has completed: one job with
    // the jobs that need it, or every failed job of the run's latest attempt. GitHub answers a rerun 201 with no body.
    getJob: (repo, id) => request('GET', `/repos/${repo}/actions/jobs/${id}`),
    rerunJob: (repo, id) => request('POST', `/repos/${repo}/actions/jobs/${id}/rerun`, { text: true }),
    rerunFailedJobs: (repo, id) => request('POST', `/repos/${repo}/actions/runs/${id}/rerun-failed-jobs`, { text: true }),
    // Dispatches a workflow_dispatch workflow and answers the run it started ({workflow_run_id, run_url, html_url}).
    dispatchWorkflow: (repo, file, { ref, inputs = {} }) =>
      request('POST', `/repos/${repo}/actions/workflows/${file}/dispatches`, { body: { ref, inputs, return_run_details: true } }),
    // A workflow's newest run on `branch` with `status` (a status or a conclusion, e.g. success), or null: one page of one.
    latestRun: async (repo, file, { status, branch }) =>
      (await request('GET', `/repos/${repo}/actions/workflows/${file}/runs?branch=${encodeURIComponent(branch)}&status=${status}&per_page=1`))
        .workflow_runs[0] ?? null,
    // The pool's calls (spec §3). The agent polls its run and runner listings every 10 s, so those are conditional:
    // an unchanged listing is a 304, which costs the App's installation token nothing.
    getRepo: (repo) => request('GET', `/repos/${repo}`, { conditional: true }),
    runsByStatus: (repo, status) => paged(`/repos/${repo}/actions/runs?status=${status}`, 'workflow_runs', { conditional: true }),
    // The newest runs of any status, one page of the most GitHub gives at once: the cover for a filtered listing that
    // answers empty (the GCE launcher's readRepo and jobOf, ci-gate's discover.mjs).
    recentRuns: async (repo) => (await request('GET', `/repos/${repo}/actions/runs?per_page=100`, { conditional: true })).workflow_runs,
    // Runs created at or after `iso`, any status (the GCE launcher's lookup of the job a runner held, spec §3a).
    runsCreatedSince: (repo, iso) => paged(`/repos/${repo}/actions/runs?created=${encodeURIComponent(`>=${iso}`)}`, 'workflow_runs', { conditional: true }),
    runners: (repo) => paged(`/repos/${repo}/actions/runners`, 'runners', { conditional: true }),
    deleteRunner: (repo, id) => request('DELETE', `/repos/${repo}/actions/runners/${id}`),
    jitConfig: (repo, spec) =>
      request('POST', `/repos/${repo}/actions/runners/generate-jitconfig`, { body: { runner_group_id: 1, work_folder: '_work', ...spec } }),
    // The newest commit on `ref` that changed `path` (the agent's config label, spec §3a).
    lastCommit: async (repo, path, ref = 'main') =>
      (await request('GET', `/repos/${repo}/commits?sha=${ref}&path=${encodeURIComponent(path)}&per_page=1`, { conditional: true }))[0] ?? null,
    enableWorkflow: (repo, file) => request('PUT', `/repos/${repo}/actions/workflows/${file}/enable`),
    openIssues: (repo, label) =>
      paged(`/repos/${repo}/issues?state=open${label ? `&labels=${encodeURIComponent(label)}` : ''}`, null),
    // Closed issues updated at or after `iso` (the latency report's rotated ledger issues).
    closedIssuesSince: (repo, iso) => paged(`/repos/${repo}/issues?state=closed&since=${encodeURIComponent(iso)}`, null),
    createIssue: (repo, issue) => request('POST', `/repos/${repo}/issues`, { body: issue }),
    closeIssue: (repo, issue) => request('PATCH', `/repos/${repo}/issues/${issue}`, { body: { state: 'closed', state_reason: 'completed' } }),
    ensureLabel: async (repo, name, color) => {
      try {
        await request('GET', `/repos/${repo}/labels/${encodeURIComponent(name)}`);
      } catch (err) {
        if (err.status !== 404) throw err;
        await request('POST', `/repos/${repo}/labels`, { body: { name, color } });
      }
    },
    // `since` (ISO): only comments updated at or after it, so a reader of a long ledger reads its recent rows only.
    issueComments: (repo, issue, { since } = {}) =>
      paged(`/repos/${repo}/issues/${issue}/comments${since ? `?since=${encodeURIComponent(since)}` : ''}`, null),
    createComment: (repo, issue, body) => request('POST', `/repos/${repo}/issues/${issue}/comments`, { body: { body } }),
    getComment: (repo, id) => request('GET', `/repos/${repo}/issues/comments/${id}`),
    updateComment: (repo, id, body) => request('PATCH', `/repos/${repo}/issues/comments/${id}`, { body: { body } }),
    deleteComment: (repo, id) => request('DELETE', `/repos/${repo}/issues/comments/${id}`),
  };
}
