// What a job will take: the kind's seed (place/kinds.json), the repo's own figures over it, and over both what this
// machine saw the repo's recent jobs of that kind take.
import { readFileSync } from 'node:fs';

export const { kinds: KINDS, limits: LIMITS } = JSON.parse(readFileSync(new URL('./kinds.json', import.meta.url), 'utf8'));
const RECENT = 30;
const RECENT_MS = 14 * 24 * 3600 * 1000;
const ENOUGH = 3; // observed jobs that replace the seed; with fewer, the larger of the two stands

const rank = (values, q) => values.toSorted((a, b) => a - b)[Math.ceil(q * values.length) - 1];

// observed: [{ repo, kind, peak_mb, seconds, cpu_s, at }], oldest first
export function estimateFor(kind, repo, { observed = [], own = {}, now = Date.now() } = {}) {
  const seed = { ...(KINDS[kind] ?? KINDS.unit), ...own[kind] };
  const seen = observed.filter((job) => job.kind === kind && job.repo === repo && now - job.at < RECENT_MS).slice(-RECENT);
  if (seen.length === 0) return { peak_mb: seed.peak_mb, cores: seed.cores, seconds: seed.seconds, seen: 0 };
  // The peak is a high percentile, since a job that outgrows its estimate is what costs; the duration is the usual one.
  const peak = rank(seen.map((job) => job.peak_mb), 0.9);
  const seconds = Math.max(1, rank(seen.map((job) => job.seconds), 0.5));
  const cores = rank(seen.map((job) => job.cpu_s / Math.max(1, job.seconds)), 0.9);
  if (seen.length < ENOUGH) return { peak_mb: Math.max(peak, seed.peak_mb), cores: seed.cores, seconds: seed.seconds, seen: seen.length };
  return { peak_mb: peak, cores: Math.round(cores * 10) / 10, seconds, seen: seen.length };
}
