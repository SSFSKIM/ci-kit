// Where a heavy job should run. Pure: everything it weighs is an argument, so a table of machine readings tests it. Its
// reasons are codes and numbers, which can be logged; explain() puts them in words.

const gb = (mb) => (mb < 950 ? `${Math.round(mb / 50) * 50 || 50} MB` : `${(mb / 1024).toFixed(1)} GB`);
const minutes = (s) => (s < 90 ? `${Math.max(10, Math.round(s / 10) * 10)} s` : `${Math.round(s / 60)} min`);

// Why this Mac has no room for the job, or null when it has.
//   machine: { available_mb, decompress_mb_s, swapout_mb_s, load, cores }
//   running: [{ mb, peak_mb }], heavy jobs alive now: what they hold, and what they are expected to reach
//   admitted: [{ peak_mb }], jobs let through in the last moments that hold nothing yet
//
// macOS's own signals are not read: under a load of 144 with 1.3 GB/s of decompression its pressure level said normal
// and memory_pressure said 46% free. The decompression rate is what followed the slowdown.
export function noRoom({ estimate, machine, running = [], admitted = [], limits }) {
  const load = Math.round(machine.load);
  if (machine.decompress_mb_s >= limits.decompress_mb_s) return { code: 'paging', mb_s: Math.round(machine.decompress_mb_s), load };
  if (machine.swapout_mb_s >= limits.swapout_mb_s) return { code: 'swapping', mb_s: Math.round(machine.swapout_mb_s), load };
  if (machine.load + estimate.cores > limits.load_per_core * machine.cores) return { code: 'busy', load, cores: machine.cores };
  const growth = running.reduce((sum, job) => sum + Math.max(0, job.peak_mb - job.mb), 0);
  const promised = admitted.reduce((sum, job) => sum + job.peak_mb, 0);
  const budget = Math.round(machine.available_mb - limits.reserve_mb - growth - promised);
  return estimate.peak_mb <= budget ? null : { code: 'memory', budget_mb: budget, others: running.length + admitted.length };
}

// -> { place: 'here' | 'linux' | 'mini' | 'hosted-mac' | 'wait', command, reason: { code, … }, mini }
//   offers: { linux, mini, hosted-mac }: the repo's own command for this kind of job in each place, where it has one
//   mini: { room, code }, or null when its state was not read. In the answer: the code, when the mini was passed over
//   kept: the agent asked to keep the job here
// Linux first, since it is the cheapest; a hosted Mac, which is billed, only when nothing else can take the job.
export function decide({ estimate, machine, running, admitted, offers = {}, mini = null, kept = false, limits }) {
  const here = (reason) => ({ place: 'here', command: null, reason });
  if (estimate.peak_mb <= limits.small_mb && estimate.cores * estimate.seconds <= limits.small_cpu_s) return here({ code: 'small' });
  const reason = noRoom({ estimate, machine, running, admitted, limits });
  if (!reason) return here({ code: 'fits' });
  if (kept) return here({ ...reason, kept: true });
  if (offers.linux) return { place: 'linux', command: offers.linux, reason };
  if (offers.mini && mini?.room) return { place: 'mini', command: offers.mini, reason };
  const passed = offers.mini ? { mini: mini?.code ?? 'unread' } : {};
  if (offers['hosted-mac']) return { place: 'hosted-mac', command: offers['hosted-mac'], reason, ...passed };
  return { place: 'wait', command: null, reason, ...passed };
}

const REASONS = {
  small: () => 'it is small',
  fits: () => 'it fits',
  paging: ({ mb_s, load }) => `it is paging (${mb_s} MB/s of memory decompression, load ${load})`,
  swapping: ({ mb_s, load }) => `it is swapping out ${mb_s} MB/s (load ${load})`,
  busy: ({ load, cores }) => `its ${cores} cores are at load ${load}`,
  memory: ({ budget_mb, others }) => `it can give ${budget_mb > 0 ? `about ${gb(budget_mb)}` : 'nothing'}${others > 0 ? ` beside the ${others} heavy job${others > 1 ? 's' : ''} already on it` : ''}`,
};
export const MINI = { ready: 'has room', reserved: 'is reserved now', running: 'is running a job', loaded: 'is too loaded', unreadable: 'gave no readable state', unreachable: 'did not answer', unread: 'was not asked' };

export const explain = ({ reason, mini }) => `${REASONS[reason.code](reason)}${mini ? `; the mini ${MINI[mini]}` : ''}`;

const PLACES = { linux: 'a Linux machine', mini: 'the Mac mini', 'hosted-mac': 'a hosted Mac' };

// What the agent reads instead of running the command. `jobs`: [{ kind, estimate, decision }], those with no room here.
export function advice(jobs) {
  const lines = jobs.map(({ kind, estimate, decision }) => {
    const need = `This ${kind} job needs about ${gb(estimate.peak_mb)} for ${minutes(estimate.seconds)}, and this Mac has no room for it: ${explain(decision)}.`;
    return decision.command
      ? `${need} Run it on ${PLACES[decision.place]}: commit first (on a branch), since it tests the commit, then \`${decision.command}\`.`
      : `${need} The repo offers no other place for it. Wait a few minutes and try again.`;
  });
  return `ci-kit placement: ${lines.join('\n')}\nTo run it here anyway, repeat the command with a comment line \`# place:here <why>\` above it.`;
}
