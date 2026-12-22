// Where a heavy job should run. Pure: everything it weighs is an argument, so a table of machine readings tests it.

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
  if (machine.decompress_mb_s >= limits.decompress_mb_s) return `it is paging (${Math.round(machine.decompress_mb_s)} MB/s of memory decompression, load ${Math.round(machine.load)})`;
  if (machine.swapout_mb_s >= limits.swapout_mb_s) return `it is swapping out ${Math.round(machine.swapout_mb_s)} MB/s (load ${Math.round(machine.load)})`;
  if (machine.load + estimate.cores > limits.load_per_core * machine.cores) return `its ${machine.cores} cores are at load ${Math.round(machine.load)}`;
  const growth = running.reduce((sum, job) => sum + Math.max(0, job.peak_mb - job.mb), 0);
  const promised = admitted.reduce((sum, job) => sum + job.peak_mb, 0);
  const budget = machine.available_mb - limits.reserve_mb - growth - promised;
  if (estimate.peak_mb <= budget) return null;
  const others = running.length + admitted.length;
  return `it can give ${budget > 0 ? `about ${gb(budget)}` : 'nothing'}${others > 0 ? ` beside the ${others} heavy job${others > 1 ? 's' : ''} already on it` : ''}`;
}

// -> { place: 'here' | 'linux' | 'mini' | 'hosted-mac' | 'wait', command, why }
//   offers: { linux, mini, hosted-mac }: the repo's own command for this kind of job in each place, where it has one
//   mini: { room, why }, or null when its state was not read
//   override: the reason given to keep the job here, or null
// Linux first, since it is the cheapest; a hosted Mac, which is billed, only when nothing else can take the job.
export function decide({ estimate, machine, running, admitted, offers = {}, mini = null, override = null, limits }) {
  const small = estimate.peak_mb <= limits.small_mb && estimate.cores * estimate.seconds <= limits.small_cpu_s;
  if (small) return { place: 'here', command: null, why: 'small' };
  const full = noRoom({ estimate, machine, running, admitted, limits });
  if (!full) return { place: 'here', command: null, why: 'fits' };
  if (override !== null) return { place: 'here', command: null, why: `kept here: ${override || 'no reason given'} (${full})` };
  if (offers.linux) return { place: 'linux', command: offers.linux, why: full };
  if (offers.mini && mini?.room) return { place: 'mini', command: offers.mini, why: full };
  const passed = offers.mini ? `; the mini ${mini?.why ?? 'could not be read'}` : '';
  if (offers['hosted-mac']) return { place: 'hosted-mac', command: offers['hosted-mac'], why: full + passed };
  return { place: 'wait', command: null, why: full + passed };
}

const PLACES = { linux: 'a Linux machine', mini: 'the Mac mini', 'hosted-mac': 'a hosted Mac' };

// What the agent reads instead of running the command. `jobs`: [{ kind, estimate, decision }], those with no room here.
export function advice(jobs) {
  const lines = jobs.map(({ kind, estimate, decision }) => {
    const need = `This ${kind} job needs about ${gb(estimate.peak_mb)} for ${minutes(estimate.seconds)}, and this Mac has no room for it: ${decision.why}.`;
    return decision.command
      ? `${need} Run it on ${PLACES[decision.place]}: commit first (on a branch), since it tests the commit, then \`${decision.command}\`.`
      : `${need} The repo offers no other place for it. Wait a few minutes and try again.`;
  });
  return `ci-kit placement: ${lines.join('\n')}\nTo run it here anyway, repeat the command with a comment line \`# place:here <why>\` above it.`;
}
