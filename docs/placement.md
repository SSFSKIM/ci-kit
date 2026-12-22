# Job placement on a shared Mac

One Mac runs dozens of agent sessions, and each heavy job one of them starts (a type check, a build, a test suite, a
render) can tip the machine into paging for all of them. When a session is about to run such a command, ci-kit
estimates what it takes, reads what the machine is doing, and decides: run it here, run it elsewhere with this
command, or wait. It is routing, not a ban: a job that fits runs with nothing said, and the agent can always keep one
here with a reason.

**It ships observing.** By default it decides, writes the decision to a local log, and changes nothing for any
session. `enforce` is a setting of each machine.

## How it works

`hooks/place.sh` is a `PreToolUse` hook on Bash, part of the plugin. For a command that names no heavy tool it is one
bash process, which starts no other program, and a pattern match. For a candidate it starts `place/cli.mjs hook`: in
observe mode in the background, while the command starts at once; in enforce mode in front of it. Anything that fails,
or takes over 9 s, lets the command run.

At most three candidates are weighed at a time on a machine. One more than that is counted, starts no Node, and runs
undecided. Those three take turns, readings included, so there is one process scan and one ssh at a time; each counts
the jobs of the ones before it.

1. **What the command starts** (`place/classify.mjs`, `place/tools.json`): the command is read as shell text, through
   `cd`, `nice`, `timeout`, `pnpm exec`, `bash -c`, package scripts, the scripts it calls and wrappers of the repo's
   own. A tool named in a `grep`, a heredoc or an `ssh` command is not a job on this machine.
2. **What it takes** (`place/kinds.json`, `place/estimate.mjs`): a seed for each kind of job, replaced by what the
   machine has seen: the 90th percentile of the peak memory of the repo's last 30 jobs of that kind in 14 days, once
   there are three.
3. **What the machine is doing** (`place/machine.mjs`): the memory it could hand out without compressing any (free
   pages and half of the file cache), the rate of memory decompression and of swapping out, the load, the heavy jobs
   running, and those let through in the last 90 s that have not appeared yet. In observe mode the command's own job may
   be running by then; it is recognised by its session and start time, and not charged against itself. macOS's own signals are not used: at a
   load of 144 with 1.3 GB/s of decompression, `kern.memorystatus_vm_pressure_level` read normal and
   `memory_pressure` said 46% free.
4. **The decision** (`place/decide.mjs`, a pure function): a small job (under 800 MB and a minute of CPU) stays. So does
   one that fits: the machine is not paging, its cores are not swamped, and the estimate is within what is
   available, less a reserve, less what the running jobs have still to grow. Otherwise the first of: a Linux gate, the
   mini when it has room and no reservation, a hosted Mac, waiting.

While heavy jobs run, one background process per machine (`place/watch.mjs`) reads the process table every 5 s and
records each job's peak footprint, duration and CPU. It exits a minute after the last job. The agent's command is never
wrapped or rewritten, so permission rules see exactly what it wrote. The hook never answers `allow`, only `deny` or
nothing, so it approves no command that the rules would have stopped.

## Settings

`~/.config/ci-kit/placement`, `key value` lines; no file means observe.

```
mode enforce owner/repo owner/other
mini <ssh host>
```

- `mode`: `observe`, `enforce` or `off`. Repos after `enforce` limit it to them; the others stay observed.
- `mini`: how this machine reaches the Mac mini. Without it the mini is never proposed. Its state is read over ssh, at
  most once a minute and for at most 3 s: its [quiet windows](mac-lane.md), whether its runner has a job, its load.

```bash
node place/cli.mjs report 24     # what was decided in the last 24 h, and what jobs were seen to take
node place/cli.mjs status        # this machine now: memory, load, heavy jobs
node place/cli.mjs check 'pnpm typecheck'   # what it would say about a command, here
```

**Keeping a job here.** When a command is refused, the same command with a comment line above it runs. The log says
that it was kept; the reason stays in the command:

```bash
# place:here needs the signed-in profile on this Mac
pnpm exec playwright test
```

## What is kept, and where

Everything is in `~/.local/state/ci-kit/placement/`, readable by its owner only, and stays on the machine. **No field
holds text from a command**, which can carry credentials, nor an error's message, which can quote one. A command is
passed between processes over a pipe, never through a file, and `session` and `call` find it in the transcript.

| File | Fields |
|---|---|
| `decisions.jsonl` | `at`, `ms` (how long it took), `session`, `call` (Claude Code's ids), `mode`, `refused`, `kept` (yes or no); `machine`: `available_mb`, `decompress_mb_s`, `swapout_mb_s`, `load`, `cores`; `running`, for each heavy job: `kind`, `mb`, `peak_mb`; `jobs`, for each in the command: `repo`, `kind`, `tool`, `enforced`, `peak_mb`, `cores`, `seconds`, `seen`, `place`, `mini` (a code), and `reason`: a `code` and its numbers `mb_s`, `load`, `cores`, `budget_mb`, `others`, `kept` |
| `observed.jsonl` | `repo`, `kind`, `tool`, `peak_mb`, `seconds`, `cpu_s`, `at` |
| `errors.jsonl` | `at`, `code`: a system error's (`ENOENT`), `EBUSY` or `EDEADLINE` for no answer in time, a JavaScript error's class, or `other` |
| `dropped.jsonl` | `at` |
| `admitted.json` | `owner` (the session's process id), `began`, `at`, `kinds`, `peak_mb` |
| `machine.json` | the last three readings: `page`, `available_mb`, `decompressions`, `swapouts`, `at` |
| `mini.json` | `host` (from the settings), `at`, and `state`: `room` and a `code` |
| `*.lock` | nothing |

`kind`, `tool` and the codes are words from ci-kit's own tables. `repo` is `owner/name` from the origin remote, without
the rest of its URL, or the name of the repo's directory.

## What a repo offers

A repo with `.github/ci-kit.yml` needs nothing: each gate's `run` is read for the kinds of job it holds, and its lane
says where it goes (`hosted` and `pool` are Linux, `mac` the mini, `hosted-macos` a hosted Mac). The advice is then
`ci-gate --gates <names>`.

`.github/ci-kit-placement.yml` says what the gates cannot, and wins over them. Every key is optional:

```yaml
version: 1
jobs:
  typecheck:
    linux: scripts/gate.sh . --gates static   # the repo's own command for this kind of job, by place
    peak_mb: 4700                             # better first estimates than the seeds: peak_mb, cores, seconds
  app: { mini: scripts/gate.sh . --gates packaged }
aliases:
  tools/typecheck-all: tsc    # a program of the repo's that is this tool under another name
remote: [tools/remote]            # a program that runs its arguments on another machine
```

The kinds are `typecheck`, `lint`, `unit`, `e2e`, `bundle`, `app`, `swift`, `rust`, `native` and `render`. Linting or
testing up to three files is `lint-file` or `unit-file`, which use the whole kind's commands unless given their own. The
places are `linux`, `mini` and `hosted-mac`. The advice tells the agent to commit first, since the gates test commits. A repo with neither
file gets only "fits" or "wait".

## Limits

- The thresholds in `place/kinds.json` come from one day on one 32 GB, 10-core Mac. Read a few days of `report` before
  enforcing, and move them there.
- A command whose text names no heavy tool, such as `./go.sh` alone, is not looked at, since that would start Node
  for thousands of ordinary commands. Its job is counted once it runs.
- Only regular files are read to follow a command, up to 256 KB each and 1 MB in all. A script in a pipe is not followed.
- A command's jobs are taken to run one after another, so `tsc & vitest &` is charged for the larger.
- It runs on macOS only, and reads processes with `/usr/bin/python3` (the Command Line Tools).

**Not built: running an uncommitted tree on the mini.** It would take a copy of the worktree with its uncommitted
changes and without its secrets; installed dependencies for that lockfile on the mini, kept between runs; a directory
per caller, and its removal; a place in the mini's own queue, so that it neither runs beside a gate job nor
through a quiet window; and the exit status, output and a stop signal carried back. The gates already have all of
this for a commit.
