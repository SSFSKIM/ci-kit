# Adopting ci-kit

A repo adopts ci-kit with two files. After that, its pull requests get one check per selected gate plus `ci / verdict`,
and an agent in any of its worktrees verifies a commit with `ci-gate`.

`ci-gate init` writes both: the caller below, verbatim, and a draft `.github/ci-kit.yml` with a gate per command the
repo declares (`package.json` scripts with the package manager its lockfile implies, pytest, Cargo, Go, Swift,
Makefile targets), checked by the planner before it is written. Every gate it drafts is on a hosted lane (a private
repo gets a comment on `pool` and `mac` and the owner's steps they need), and it refuses to overwrite either file
without `--force`. The draft is a starting point: `ci-gate` is the
proof. In a Claude Code session with the ci-kit plugin, asking to set up CI does all of it (the `ci-kit:adopt` skill).

## The two files

### 1. `.github/workflows/ci.yml`

Copy this verbatim:

```yaml
name: ci
on:
  pull_request:
  push:
    branches: ['ci/**']
  workflow_dispatch:
    inputs:
      gates: {description: 'comma list of gate names; empty = all', required: false, default: ''}
jobs:
  ci:
    uses: SSFSKIM/ci-kit/.github/workflows/gates.yml@v1
    secrets: inherit
```

The workflow name `ci` and job id `ci` are what make the checks read `ci / <gate>`, and `ci-gate` looks for the run
of `.github/workflows/ci.yml`. Keep both.

`plan` and `verdict` run on GitHub-hosted runners. In a private repository those are billed minutes, and an account
that cannot start hosted jobs has both refused (`The job was not started because recent account payments have
failed or your spending limit needs to be increased`), which fails every run before a gate is planned, pool gates
included. Such a repository puts the two jobs on its own runners:

```yaml
jobs:
  ci:
    uses: SSFSKIM/ci-kit/.github/workflows/gates.yml@v1
    secrets: inherit
    with:
      control-runs-on: '["self-hosted","ci-kit-pool","cpus-2"]'
```

The value is JSON for `runs-on`. On the pool each of the two jobs waits for a VM (about a minute), so leave the
default wherever hosted jobs start.

### 2. `.github/ci-kit.yml`

The gates. For example:

```yaml
version: 1
setup:
  node: "24"
  install: npm ci
gates:
  - name: unit
    run: npm test
    paths: ["src/**", "test/**", "package*.json"]
  - name: lint
    run: npm run lint
```

## Schema reference (version 1)

Unknown keys are errors. Every error names the gate and the field, and fails the `plan` job before any gate runs.

```yaml
version: 1                  # required; must be 1
setup:                      # optional; applied to every gate unless the gate sets setup: false
  node: "24"                # optional; an actions/setup-node version spec, quoted
  pnpm: false               # optional; true → corepack enable (pnpm's version from package.json packageManager)
  install: npm ci           # optional; shell command run after the packages and setup script
  fetch_depth: 1            # optional; actions/checkout depth for gate jobs; 0 = full history; default 1
  apt: [zsh, fonts-noto-cjk] # optional; Debian/Ubuntu package names, Linux only
  brew: [poppler]           # optional; Homebrew formulas, macOS only (owner/tap/name allowed)
  cask: [libreoffice]        # optional; Homebrew apps, macOS only
  script: .github/ci-setup.sh # optional; relative POSIX path, no .. segment; bash on both platforms
gates:                      # non-empty, unless setup declares packages or a script
  - name: unit              # required; [a-z0-9][a-z0-9-]*; unique; not "plan" or "verdict"
    run: npm test           # required; run with bash -eo pipefail at the repo root
    lane: hosted            # hosted | hosted-macos | pool | mac ; default hosted
    image: xcode-27         # hosted-macos only; macos-latest | macos-<N> | macos-<N>-intel | xcode-<N>; default macos-latest
    cpus: 4                 # pool only; one of 2 4 8 16; default 4
    timeout: 15             # minutes; default 30; max 360
    paths: ["src/**"]       # optional; selection filter for pr and ci-ref
    bases: [main]           # optional; on a pr, run only when its base branch is listed (exact names)
    on: [pr, ci-ref, dispatch]       # optional; default all three
    artifacts: ["test-results/**"]   # optional; uploaded when the gate fails
    setup: true             # optional; false skips the shared setup
    env: {FOO: bar}         # optional; string values (quote numbers); CI_KIT_* names are the kit's
    build_cache: gha        # optional; hosted only; the GitHub Actions cache for this gate's docker builds
    cache: {key: uname -m}  # optional; a directory kept across runs ($CI_KIT_CACHE_DIR), keyed by the command's output;
                            #   seeds: 1-8, default 1, the jobs a seed run gives it (see Directory cache)
```

### The CI environment declaration

`apt`, `brew`, `cask` and `script` are the repository's CI environment. Declare packages by name, without version
pins (`zsh=5.9` is rejected). `apt` names use lowercase letters, digits, `+`, `.` and `-`; Homebrew also accepts
`@` (for named formulas such as `postgresql@16`), `_` and tap-qualified names. Lists must be lists of strings. A
project requiring an exact tool version installs and checks it in the script instead.

The setup step checks presence, not versions: one `dpkg-query` on Linux (including installed virtual-package
providers), one `brew info --json=v2 --installed` per declared macOS list (including aliases and old names).
It installs only the missing names (`sudo -n apt-get` on Linux, `brew install` on macOS). On Linux it first asks apt
what installing them would download with the package lists already on the machine (`--print-uris`): nothing, and the
lists are not updated; a download, and they are updated first, in a job for at most 120 s, past which the install uses
the lists present; a name those lists do not know (none, or lists older than the package), and they are updated with
no bound. A job on a GitHub-hosted runner, whose sources name a mirror list (`/etc/apt/apt-mirrors.txt`), downloads
before it installs, since a mirror can be slow while still sending, which apt's own timeouts do not catch: the first
mirror has the time the download takes at 2 MB/s (at least 60 s), past which the list's next mirror is put first and
the download goes on from the files already finished, for up to three of the list's mirrors; after the last, the list
is put back as it was and the install fetches the rest with no bound. Each switch is a warning naming the mirror and
how far the download got, and the list is put back when the download ends, before the install. A bake and a self-hosted machine
download with the install as before: a list changed by a job cancelled mid-switch would outlast the job there.
Then it runs the script with bash from the repository root, with `CI=true` and `CI_KIT_SETUP_MODE=job` (or
`bake` in an image build). The script runs **every time**, even on a matching image. Make it idempotent and fast
when satisfied: check a command or its version before downloading it. The action supplies no secrets. Scripts may use
tools already available on the runner; the action itself needs no Node on PATH, but it does not provision the
declaration's Node or pnpm. The gates workflow sets those up first; a custom workflow must do so when its script or
install command needs them.

Package installs and scripts that fail fail the step, naming the package or script. An image hash is only a cache
hint: `CI_KIT_SETUP_HASH` matching the declaration produces `ci-kit setup: image matches setup <hash>`; a differing
hash produces a notice naming both, and the job still installs what is missing. Hosted runners and the Mac mini's
own runner normally have no image hash. Each run prints a summary naming the packages installed and the elapsed
seconds. Installs on the mini persist on the owner's machine. In the gates workflow, a hosted Linux gate reads its apt
packages from the Actions cache when the default branch has saved them (see [Package cache](#package-cache)).

**macOS apps have a first-run exception.** A newly installed app carrying `com.apple.quarantine` is named in a
warning. It needs a human's first-run approval on that lane before tests can launch it; the action never removes
quarantine or approves dialogs. A cask installer asking for a password or sudo fails with a message saying it needs
an administrator and a manual install. It does not prompt interactively. A cask download that fails its checksum is
tried again, three times in all: a vendor's redirect can pick a mirror holding another file than the one the cask
names, and can keep picking it for one runner. When the cask's URL publishes a Metalink (`<url>.meta4`, as
LibreOffice's download redirector does) naming the cask's sha256, the first refusal has a few of its mirrors searched
(four minutes at most per install) for the file the cask names; a copy matching the cask's own sha256 goes into
Homebrew's cache, and the next install runs with curl unable to reach the cask's host (`HOMEBREW_CURLRC`), so Homebrew
installs the cached file instead of asking the redirect again, which could replace it. Otherwise the download is
removed from Homebrew's cache and the install asked again. The checksum is never skipped: Homebrew verifies every file
it installs.

Every Homebrew call the action makes reads a curl configuration of the action's own. It is a file in `RUNNER_TEMP`
that `HOMEBREW_CURLRC` names, layered over any configuration the runner already gives Homebrew, and nothing else in the
step sees it. Under it, a transfer slower than 500 KB/s for a minute fails. A cask download that fails this way counts
as a failed try, as a refused checksum does, but nothing is removed from Homebrew's cache. The first such refusal
searches the Metalink's mirrors, as above, only when Homebrew holds no file for the cask. Without the limit, a download
crawling at a fraction of its usual speed would hold the job to its limit. With it, a crawl costs a try about a
minute, so three crawling tries still leave a fallback of the workflow's own time to run. `CI_KIT_SETUP_CURL_SPEED_LIMIT`
(bytes per second) in the step's environment sets another limit. A formula's bottle download has the same limit and
Homebrew's own retries, but setup gives it no further try.

#### Repositories with their own workflow

A repository may keep its jobs in its own workflow and use `.github/ci-kit.yml` only for this declaration:

```yaml
version: 1
setup:
  apt: [cowsay]
  brew: [cowsay]
  script: .github/ci-setup.sh
  install: npm ci
```

Omit `gates`, or set `gates: []`: the planner produces zero gates. A file with neither gates nor a nonempty package
list or script is still an error (`node` or `install` alone does not constitute an environment declaration).

After checkout (and any project Node/pnpm setup), call:

```yaml
- uses: SSFSKIM/ci-kit/setup@v1
  id: environment
  with:
    install: true
```

Inputs: `root` defaults to the workspace; `install` defaults to `false`. With `true`, the declared install command
runs after the script; a failed install is retried once, 30 s later, with a warning, and a second failure fails
the step (an install's downloads fail for a minute at a time). The gates workflow uses the default because it keeps
its own Install step, retried the same way, and skips the action altogether for an empty declaration or a gate with
`setup: false`.

`skip` (default empty) omits declared packages this job does not need, without changing the declaration or its hash:

```yaml
- uses: SSFSKIM/ci-kit/setup@v1
  with:
    install: true
    skip: ${{ runner.os == 'macOS' && !matrix.libreoffice && 'cask:libreoffice' || '' }}
```

Use whitespace-separated `apt:name`, `brew:name` or `cask:name` entries, matching the declaration exactly (including
any tap prefix). For example, `cask:libreoffice brew:owner/tap/tool`. Duplicates are ignored; malformed or undeclared
entries fail before package commands or scripts run, so a typo cannot silently leave an expensive install enabled.
Entries declared for the other platform are accepted but have no effect there. The log names the skipped entries;
`installed` still names only packages actually installed. An entirely skipped list needs no presence query. This
omits direct package requests, not dependencies of other packages, and never uninstalls anything already present.
The script and optional install command still run unchanged; the caller must ensure neither needs the omitted
packages. Image bakes always apply the full declaration; `skip` is a job-only action input, not a bake CLI option.

Outputs: `hash`, the commit's setup hash (`none` without a declaration); `installed`, space-separated `apt:<name>`,
`brew:<name>`, `cask:<name>` entries (empty if nothing was installed); `stale`, `true` only when an image hash was
present and differed. The hash includes the canonical package lists, Node, pnpm, install command, script path and
script bytes, but not checkout depth or lockfiles. Images are caches of this identity, never a correctness
requirement.

The same applier is available to image builds, with the kit checkout and its vendored parser alongside it:

```bash
node setup/apply.mjs --mode bake --root /path/to/clone [--install]
```

### Lanes

| Lane | Runs on | Who may use it |
|---|---|---|
| `hosted` | GitHub's `ubuntu-latest` | any repo |
| `hosted-macos` | GitHub's `macos-latest`, or the standard macOS image the gate's `image:` names (free on public repos) | any repo |
| `pool` | a GCE or EC2 VM per job for repos in `pool/config/gce.json`, `[self-hosted, ci-kit-pool, cpus-<N>]` | private repos only |
| `mac` | the mac lane's runners (the Mac mini and a second Mac), `[self-hosted, macOS, ARM64, ci-kit-mac]` | private repos only |

A public repo whose config puts any gate on `pool` or `mac` fails its plan with
`ci-kit: lane "pool" is for private repos only (gate "<name>")`: a stranger's fork PR must never reach a self-hosted
machine.

A `hosted-macos` gate may name another of GitHub's standard macOS images with `image:`: a pinned `macos-<N>`, an
Intel `macos-<N>-intel`, or `xcode-<N>`. `xcode-27` is macOS 27 with Xcode 27 only, where `macos-latest` is macOS 26
with Xcode 26 only (2026-11), so a compiler fault that only the newer Xcode has stays green on `macos-latest`. The
larger runners (`-large`, `-xlarge`) are refused: GitHub bills them on a public repo too. A label GitHub does not
serve is not refused by GitHub: the job stays queued (`macos-27` waited 13 minutes before it was cancelled,
2026-11), so check a new label against GitHub's list of hosted runners first.

A `pool` gate needs the repo served by the launcher and the `ci-kit-runners` App installed; no cloud token is
needed in the caller. See [pool.md](pool.md#using-the-pool-from-a-repo). The launcher provisions a VM for the
queued job (`ci-gate` prints `WAIT` after 2 minutes). Inside the job, `nproc` reports the allocated vCPUs.

#### When the pool is down

Two repository variables move a repository off the pool while it is down, with no file change, so an open pull
request's run picks them up when it is re-run (its plan reads its own head's files, which an edit to the default
branch does not reach). Variables are read when a job starts, from the caller's repository; deleting them restores
the lanes the config names. A variable of the same name set on the organization is inherited when the repository
has none, so deleting the repository's copy then exposes the organization's.

- `CI_KIT_CONTROL_RUNS_ON`: JSON for `runs-on`, used for `plan` and `verdict` in place of the `control-runs-on`
  input. `'"ubuntu-latest"'` brings back the default.
- `CI_KIT_POOL_FALLBACK=hosted`: every `pool` gate runs as a `hosted` gate would (the same setup steps and package cache),
  on `ubuntu-24.04`, the pool image's release, so an apt set written for the pool still resolves (`ubuntu-latest`
  is 26.04), with its `timeout` doubled up to 360 minutes, and no pool VM is requested. Other lanes
  are unchanged; any other value fails the plan. The [package cache](#package-cache)'s warm job runs on `ubuntu-24.04`
  as well, from the default branch's first run after the switch is set, so the moved gates restore entries saved for
  their own release; until then they download from the mirror.

Setting them moves nothing already queued: a job waiting on the pool keeps its labels. And only a new plan reads
them: a rerun of failed jobs or of one job reuses the run's old plan, pool labels included, and so do the pool
launcher's own reruns after a preemption, which rerun one job or the failed ones. So cancel the stuck run, wait for
it to end, then rerun all of its jobs:

```sh
gh variable set CI_KIT_CONTROL_RUNS_ON --body '"ubuntu-latest"'
gh variable set CI_KIT_POOL_FALLBACK --body hosted
gh run cancel <run-id>   # an open PR's run that is waiting on the pool
# its verdict job runs always(), so it stays queued on the pool and the run never ends, holding the PR's concurrency
# group (a new run of the PR then waits as pending); if the run still shows queued after the cancel:
gh api -X POST repos/<owner>/<repo>/actions/runs/<run-id>/force-cancel
gh run rerun <run-id>    # once it has ended; all jobs, not --failed or --job (or push again)
# once the pool is back:
gh variable delete CI_KIT_CONTROL_RUNS_ON
gh variable delete CI_KIT_POOL_FALLBACK
```

The switch removes the workflow's dependency on the pool, not the pool's own activity: the launcher's pre-launch
(`gce/launcher/prelaunch.mjs`) still starts VMs for a served repository's runs from the shape of its recent runs, if
the pool is up, and the idle rule removes them when no job comes.

The plan's summary says when either applies and which gates it moved. A moved gate loses what the pool gives: the
cores it named (a private repository's `ubuntu-latest` has 2 vCPUs, a public one's 4), the per-repository image
with `setup` already applied (the setup step installs the packages at job time instead), the pool image's Electron
and X libraries beyond what GitHub's image carries, and the VM's warm caches (npm, pnpm, Playwright, Electron).
Hosted jobs in a private repository are billed minutes.

### Which gates run

1. **An explicit list wins.** On a dispatch, the `gates` input; on a `ci/**` push, the head commit's `CI-Gates: a,b`
   trailer (what `ci-gate --gates` writes). Exactly those gates run; `paths` and `on` are ignored. An unknown name is
   a config error.
2. **Otherwise**, a gate runs when its `on` list includes the event (`pr`, `ci-ref` or `dispatch`) and either it has
   no `paths`, or a changed file matches one of them.
   - Changed files: for a PR, against the PR's base; for a `ci/**` ref, against the merge-base of the tested commit
     and the default branch. Added, modified and deleted files count, and both paths of a rename. A dispatch ignores
     changes.
   - `paths` are globs anchored at the repo root, in a small dialect: `*` and `?` stay within one directory, `**`
     as a whole segment crosses directories (`src/**`, `**/*.md`), and every other character is literal. Dotfiles
     are not special.
   - Bracket expressions (`[...]`), backslash escapes, braces (`{a,b}`), a leading `!` or `/`, and an empty pattern
     are config errors, naming the gate and `paths[<i>]`, rather than patterns that might silently select nothing.
     List alternatives as separate patterns instead.
   - `bases` lists branch names, exact (no globs). On a PR, a gate with `bases` runs only when the PR's base branch
     is one of them, and is otherwise left out as a `paths` miss is. A `ci/**` push, a dispatch and the caches' seeds
     are not filtered by it. It suits a costly gate (a `hosted-macos` one, whose runners the account shares)
     that is required only of pull requests into the default branch. A PR retargeted to another base keeps the plan
     of its last run unless the run is started again: a caller using `bases` lists `edited` among its pull request
     types (`pull_request: {types: [opened, synchronize, reopened, edited]}`), which also re-runs the gates when the
     PR's title or description is edited.
3. **The caches' seeds.** For a caller that adds them (see [Build cache](#build-cache)), a `schedule` plans every
   gate with `build_cache` or `cache`, whatever its `paths` and `on`, and a push to the default branch the ones whose
   `paths` it changed (all of them when the branch has no earlier tip to diff against). Neither plans any other gate.
   A `cache` gate with `seeds: N` has N jobs in a seed (see [Directory cache](#directory-cache)).
4. **An empty selection is a success.** `ci / verdict` is green with "no gates selected".

### Gate jobs

Each selected gate is one job, named after the gate. It checks out the tested commit (a PR's merge commit), applies
`setup` (Node through `actions/setup-node`, `corepack enable` when `pnpm`, packages and the setup script, then
`install`, retried once 30 s after a failure), exports the gate's `env`,
and runs `run`. When the gate fails, its `artifacts` are uploaded as an artifact named after the gate.

The checkout holds `setup.fetch_depth` commits of history: the tested commit alone by default, everything with `0`.
Set `0` when tests read git history (`git log`, blame, tags). Like the rest of `setup`, it does not apply to a gate
with `setup: false`, which checks out at depth 1.

#### The change, in the gate's environment

`install` and `run` see three variables:

| Variable | Holds |
|---|---|
| `CI_KIT_HEAD` | the commit the gate checked out (`HEAD`): a PR's merge commit, or `ci-gate`'s nonce commit, whose tree is the tested commit's |
| `CI_KIT_BASE` | where that commit left the base: for a PR, the base it merges into; for a `ci/**` push, its merge-base with the default branch; for a push to the default branch, the branch's tip before it. **Empty on a dispatch or a schedule**, which have no change basis, and on a default-branch push with no earlier tip to diff against |
| `CI_KIT_GATES` | the gates this run selected, comma-separated in the config's order (`test,plugin,engine-swift`): the list the plan built the run's jobs from, so every gate named here has a job in this run, and its result counts toward the verdict. Like the two above, `install` and `run` see it; the setup script sees none of the three |

So `git diff $CI_KIT_BASE $CI_KIT_HEAD` (two dots) is the change the gate is testing. The base commit is fetched into
the checkout whatever `fetch_depth` is, so this works at the default depth. Lint only what changed, for example (on
`hosted`; `--no-run-if-empty` is GNU xargs):

```yaml
  - name: shell-lint
    setup: false
    run: |
      if [ -z "$CI_KIT_BASE" ]; then echo "a dispatch has no change basis: nothing to lint"; exit 0; fi
      git diff --name-only --diff-filter=d -z "$CI_KIT_BASE" "$CI_KIT_HEAD" -- '*.sh' |
        xargs -0 --no-run-if-empty shellcheck
```

`--diff-filter=d` leaves out deleted files. With depth 1 the history between the two commits is absent, so use the
two-dot form above: `git log`, `git merge-base` and three-dot ranges need `fetch_depth: 0`.

A check that two gates run can be left to the gate that owns it whenever that gate is in the run, for example a test
that repeats the `plugin` gate's suite:

```sh
case ",$CI_KIT_GATES," in *,plugin,*) echo "the plugin gate runs this suite"; exit 0 ;; esac
```

A gate's `env` cannot set a `CI_KIT_*` name; the plan refuses it.

`ci / verdict` always runs and is green only when every selected gate is. It is the one stable check a repo can
choose to require; the kit never makes anything required.

A newer push to a PR cancels the older PR run. A `ci-gate` run is never cancelled by another: each call has its own ref.

#### Build cache

`build_cache: gha` lets a gate's `docker build` keep its layers in the GitHub Actions cache (BuildKit's `type=gha`
backend). Every run reads the cache; only a run on the default branch writes it: a weekly schedule there writes each
week's scope before anything needs it, and a merge that changes a cache gate's files writes it again.

The runner gives the cache service's token and URLs to JS actions only, never to `run:` steps, so before `install`
the gate's job exports them: `ACTIONS_RUNTIME_TOKEN`, `ACTIONS_RESULTS_URL`, `ACTIONS_CACHE_URL` and
`ACTIONS_CACHE_SERVICE_V2`, from which buildx fills a `type=gha` cache's token and URL. With them come
`CI_KIT_BUILD_CACHE=gha`, and `CI_KIT_BUILD_CACHE_WRITE=1` when the run's ref is the default branch. It is a gate's
key, not part of the shared `setup`, so only the gates that build images hold the token; a gate without it gets none
of these variables. It applies with `setup: false` too. It is for the `hosted` lane only: GitHub's macOS runners have
no Docker, and a `pool` job's container has no Docker daemon.

The gate's command reads the cache, and writes it when told to:

```bash
cache=()
if [ "${CI_KIT_BUILD_CACHE:-}" = gha ]; then
  scope="myimage-$(date -u +%G-W%V)"
  cache=(--output "type=image,compression=zstd,oci-mediatypes=true" --cache-from "type=gha,scope=$scope")
  if [ -n "${CI_KIT_BUILD_CACHE_WRITE:-}" ]; then
    cache+=(--cache-to "type=gha,mode=min,scope=$scope,compression=zstd,ignore-error=true")
  fi
fi
docker build ${cache[@]+"${cache[@]}"} -t myimage .   # the ${...+...} form keeps bash 3.2's set -u quiet
```

The caller's `on:` gains the seeds: its default branch (here `main`) in `push: branches`, and a schedule, for example
just after the ISO week turns and again that morning:

```yaml
  push:
    branches: ['ci/**', main]
  schedule:
    - cron: '23 0 * * 1'
    - cron: '47 6 * * 1'
```

GitHub delays scheduled runs under load, worst at the start of each hour, and may drop them: doperpowers' first seed,
at 00:10 on 2026-10-26, never ran, and its week's scope stayed cold until a seed by hand. Hence a minute away from the
hour and a second fire, which seeds a dropped week and otherwise rebuilds a warm scope, finding every layer cached.

A schedule runs on the default branch and plans every `build_cache` gate. A push to the default branch plans the
`build_cache` gates whose `paths` match what it changed since the branch's tip before it, and every one of them when
there is no such tip to diff against (a new branch, a force push). Each seed is the gate's whole run, so a broken image
shows on the default branch. Neither seed plans any other gate: gates without `build_cache` run as before, on the events
they always had, and a merge is not tested again.

So a merge that changes no cache gate's files costs a plan job and the verdict, about 15 s on two hosted runners. One
that does runs those gates once, and the pull requests and `ci-gate` calls after it read the new layers rather than each
building them cold until the next schedule. Merges close together seed side by side, and the seed that finishes last
names the scope's layers: if an older one finishes after a newer one, the layers the newer one changed are built again
until a later seed. A push to any other branch outside `ci/**` still fails the plan. To seed by hand, dispatch on the
default branch: `gh workflow run ci.yml --ref <default branch> -f gates=<a cache gate>`. GitHub disables a public
repository's schedule after 60 days without activity in it.

- **Why only the default branch writes.** GitHub scopes a cache entry to the ref that wrote it. A run reads its own
  ref's entries and the default branch's (a PR run its base branch's too), never a sibling's. Every `ci-gate` call
  pushes a ref of its own, so what one writes is read only by a re-run of that run; a PR's writes, only by its own
  later runs. Those uploads cost each build its export (about 40 s for 600 MB of layers) and fill the repository's
  10 GB, so they are not made. A PR's re-run reads what the default branch holds and rebuilds the rest.
- The hosted runners' Docker (29 on `ubuntu-latest`) uses the containerd image store, whose default builder exports
  a `type=gha` cache itself: the image lands in the daemon as it always does, with no other builder and no `--load`.
  A daemon without that store refuses the export ("Cache export is not supported for the docker driver"); there the
  command needs a builder of its own (`docker buildx create --driver docker-container`, then `--builder` and `--load`).
- **The key is the command's business.** A `scope` holds one cache, which each export replaces, so give each image a
  scope of its own; gates that build the same image can share one. When a step installs "latest" (an
  `apt-get install`, a release download), a scope that changes only with the files keeps testing the first build's
  packages: give it an age bound, such as the ISO week above, which the weekly seed refreshes.
- `mode=min` exports the layers of the image built, which for a single-stage build is every step; a multi-stage build
  whose earlier stages are slow needs `mode=max`. `ignore-error=true` keeps a cache service failure from failing
  the gate.
- **zstd layers.** The containerd image store keeps every layer compressed, so the daemon compresses what it builds:
  gzip took 37–51 s of a 600 MB image's build, zstd 10–13 s, cache or no cache. The cache's `compression=zstd`
  keeps its layers the image's own, and a hit downloads and unpacks them faster too.
- **What a hit still costs.** A build that hits downloads and unpacks each layer: 25 s for 600 MB, the download 13 s
  of it, in a 27 s warm build of an image that takes 92–101 s uncached. Each layer comes down as one stream, so gates
  pulling the same layers at once wait longer (three at once: 28–38 s). The cache pays where building a layer takes
  longer than moving it.
- **What the token can do.** It is the job's runtime token: it reads and writes the run's cache scope, reads the
  default branch's, and uploads artifacts to the run. Gate commands are the repository's code, already trusted with
  the checkout; the opt-in keeps the token from the gates that do not build. A `pull_request` run can write only to
  its merge ref (`refs/pull/<n>/merge`), so a pull request, a fork's included, cannot change what other runs read.
- **Size.** A repository's caches share 10 GB by default, least recently used entries evicted first, and an entry not
  read for 7 days is dropped. A scope costs about its image's compressed layers, a week at a time; gates that share a
  scope each upload their own copy of a layer that does not build byte for byte the same, and the copies the index
  does not name age out. Each seed that rebuilds a layer uploads it again, so a scope that several merges a week
  rebuild holds as many copies until the old ones age out. Gates that share a scope can leave the writing to one of
  them: the others read it, and their seeds upload nothing.

#### Directory cache

`cache: {key: <command>}` gives a gate a directory that persists across its runs through the GitHub Actions cache: a
shader cache, a compiler cache, anything small its command fills on one run and reads on the next. After `install`,
the gate's job runs the key command with bash, restores the newest entry of what it printed into an empty directory of
the kit's own, and hands `run` that directory as `CI_KIT_CACHE_DIR`. After the run, it saves the directory as a new
entry when the run changed it. Any lane may have one: each reaches the cache service. For example, arachne's GPU
parity gate, which draws on lavapipe, Mesa's software Vulkan driver:

```yaml
  - name: gpu-parity
    run: |
      export MESA_SHADER_CACHE_DIR="$CI_KIT_CACHE_DIR" MESA_SHADER_CACHE_MAX_SIZE=256M
      npm run test:gpu
    timeout: 60
    cache:
      key: echo lavapipe
```

lavapipe compiles each shader to native code for the CPU it runs on, and keeps what it compiled in
`MESA_SHADER_CACHE_DIR`. On a hosted runner's AMD EPYC 7763 (Mesa 26.0.8), a cold directory took the first draw
1562.8 s and the whole measurement 2009 s; the same directory reused, 1.2 s and 334 s. It held 6.4 MB. Mesa files
that code apart by CPU itself: llvmpipe's cache id hashes the CPU count, its x86 family, the cache line and every
feature bit from SSE to AVX-512 (`lp_disk_cache_create` in Mesa 26.0.8's `lp_screen.c`). So one entry serves every
runner class as the union of what each compiled, and `MESA_SHADER_CACHE_MAX_SIZE` bounds it, Mesa evicting the
least recently used.

- **The key.** What the command prints, hashed, names the entry with the gate, the runner's OS and its architecture
  (`ci-kit-dir-v1-<gate>-<os>-<arch>-<hash>`). Put in it what makes an entry useless somewhere else and the cache
  does not tell apart itself. Mesa's does both for lavapipe: its entry names include its build and the CPU's
  features, so after a Mesa update, or on a CPU no run has drawn on yet, its lookups miss and the run adds to the
  directory, and the key can be constant. A key that names the runner's class (its CPU model, say) gives each class
  an entry of its own instead, for a cache that would replay one CPU's code on another. A key command that fails or prints nothing leaves the gate
  without its cache for that run, with a notice, and never fails it; `CI_KIT_CACHE_DIR` still names an empty
  directory. The key command runs as `run` does, in the gate's `env` and with `CI_KIT_BASE`, `CI_KIT_HEAD` and
  `CI_KIT_GATES`; `install` runs before it and does not see `CI_KIT_CACHE_DIR`.
- **The restore.** The newest entry of the key, the run's own ref's before the default branch's. A restore that
  fails leaves the directory empty rather than half filled, and one that runs out of its bound leaves the gate
  without its cache for that run. The directory is `.git/ci-kit-cache` in the checkout, which git and the tools that
  walk a repository leave alone: the cache names an entry's directory by its path, which has to be the same on every
  runner and inside the checkout, where the runner's own paths are not the same (a `pool` runner's work directory is
  named after its allocation). So an entry one runner saved restores on any other of the same OS and architecture
  that compresses as it does (with zstd, which GitHub's runners have, else gzip). A self-hosted runner keeps the
  directory with the checkout until the gate's next job there empties it.
- **The save.** After the run, passed or failed, though not in a cancelled job (a newer push to the pull request).
  Only when the run changed the directory's files, their paths or sizes: a run that only reads the cache saves
  nothing, while one that adds to it adds files or grows them. Each save is a new entry
  (`<prefix>-<run id>-<attempt>`, and `-<k>` after it for a seed's copy k); the older ones, no longer read, are
  dropped after 7 days. A directory over 1 GiB is not saved, with a notice: a repository's caches share 10 GB, the
  package cache's among them. A line in the job's
  summary says what was restored and what came of the save. Every step of the cache continues on error, and the key
  (2 minutes), the restore (what is left of the `timeout`, 10 minutes at most) and the save (4) have bounds of their
  own: a cache that fails costs the gate its speed, never its result.
- **The timeout.** A run that runs out of time must still save what it compiled, or the next run starts as cold and
  runs out the same way. GitHub cancels a job that reaches its own bound, and a cancelled job saves nothing; a step
  that reaches its own bound fails, and the job goes on. So a cache gate's `timeout` still bounds its work counted
  from the job's first step, as every gate's does, but through the run step's bound: what is left of the timeout when
  the run starts, the key and the restore spent, in whole minutes, a minute at least. The job's bound is 10 minutes
  longer, for the save, and within GitHub's 360 minutes a cache gate's `timeout` is held to 350. A step's timeout ends
  the step's shell and not what the run started, which could still be writing the directory as the save reads it. So a
  cache gate's run is a process group of its own and each process it starts carries a mark in its environment
  (`CI_KIT_RUN_MARK`), and before the save the job stops the group and every marked process, one that made a group of
  its own included (as GNU `timeout` does); a process that clears its environment, or an Apple binary on macOS that
  leaves the group, is not found. A run cut short fails the gate and uploads its `artifacts`, and the next run
  restores what it saved.
- **Ref scoping and the seeds.** GitHub scopes an entry to the ref that wrote it: a run reads its own ref's entries
  and the default branch's (a pull request's run its base branch's too), never a sibling's. Unlike the build cache,
  every run saves what it changed, into its own ref: a small directory is cheap to save, and a pull request's later
  runs, a re-run of a run that ran out of time among them, start from what its earlier ones compiled. A pull request
  from a fork may get a token that only reads the cache, and then saves nothing. A `ci-gate`
  call pushes a ref of its own, so what it saves serves only a re-run of that run. What every ref reads is the
  default branch's, so a cache gate joins the build cache's seeds: with the default branch in the caller's `push` and
  a schedule ([Build cache](#build-cache) has the lines), a schedule plans every `cache` gate and a push to the
  default branch the ones whose `paths` it changed. For a key that names the runner's class, a seed fills only the
  entry of the class it lands on; the others fill as runs land on them.
- **`seeds: N`** (`cache: {key: ..., seeds: 4}`, 1 to 8, default 1) gives the gate N jobs in each seed, so that one
  seed can fill the entries of several runner classes, for a key that names the class. GitHub's hosted Linux runners
  come in CPU classes a job cannot choose, and a pull request that lands on a class the default branch has no entry
  for runs cold (for lavapipe keyed by CPU model, a 26-minute first draw). It is no use with a key every class shares,
  as the example's: every copy would find the shared entry and stop, and parallel saves of one key keep only the
  newest's additions. The first job is the gate's own and runs as a seed always has. The others are named
  `<gate> (seed k/N)` and run the same steps up to the restore. When the restore brings an entry, that class is
  seeded: the copy stops there and passes, with one line in its summary. When it brings none, or the key command
  fails, the copy runs the gate and saves, as the gate's own job does. A copy's green says only that its class is
  seeded.
  - **The odds.** A class a job draws with probability p is missed by a seed with probability (1 − p)^N. With two
    classes drawn 50/50, that is 0.5^N, so a seed fills both with probability 1 − 2 × 0.5^N: 3 in 4 at N = 3, 7 in 8
    at N = 4. A rarer class takes more: one drawn 1 time in 6 is missed by a seed of 4 about half the time. There are
    more than two: on 2026-12-01 twelve hosted Linux jobs drew five, AMD EPYC 9V45 five times, EPYC 9V74, EPYC 7763
    and Intel Xeon 6975P-C twice each, and Xeon 6973P-C once. Every job logs its key, so a seed's runs show the mix.
  - **The cost.** N − 1 more jobs in each seed. On a seeded class, a copy costs its setup, its install and the
    entry's download; on a class without one, a cold run. Two copies on the same class fill it side by side, and the
    runs after them read the newer entry.
  - **The keep-alive.** GitHub drops an entry not read for 7 days, and a restore is a read: each class a seed lands
    on keeps its entry for 7 days more, with no new entry written.
  - **The refresh.** Only the gate's own job brings an entry up to date (after a Mesa update, or a change that
    compiles new shaders): a copy that finds an entry runs nothing. A class's entry is refreshed when the gate's own
    job lands on it, and otherwise kept as it was. Were every job of a seed to stop at an entry, the first fill of
    each class would be kept alive unchanged for good.

#### Package cache

On GitHub's Linux runners the Ubuntu mirror sometimes serves about 100 kB/s, and a large `apt` set then holds the setup
step to its 20-minute bound: arachne's TeX and font set is 1167 MB of packages, `texlive-fonts-extra` alone 669 MB.
So a `hosted` gate with `apt` packages points apt's download directory at one the Actions cache restores, before the
setup step: apt finds the packages there and downloads only what is missing. A miss downloads from the mirror as it
always did. The setup step itself is unchanged (it checks presence and installs the missing names, updating apt's
lists only when the install would download something), and so is the setup hash. Self-hosted runners and macOS are
untouched: their images carry the packages.

apt takes a file already in its download directory on its name and size alone, without checking it against the hash
in the signed index. So between the restore and the setup step, the gate checks every restored package's SHA256
against the index entry for its package and version (one `apt-cache show` for them all), against the lists already on
the machine: on a hosted runner those are the image's own signed lists, whose trust is the image's, not the cache's. A
package whose hash differs is deleted, and apt downloads it again. Then the gate asks apt what installing its `apt` set
would download with those lists. When nothing, apt's lists are not updated: on 2026-11-11 the Ubuntu mirror names did
not resolve on GitHub's runners, and each update spent 6–12.5 minutes retrying them to fetch nothing, twice per job.
Otherwise the lists are updated, for at most 120 s (a healthy update takes seconds; each try at a name the resolver
cannot answer took 40), and the check runs again against what the update brought, a restored package of a version the
image's lists do not know included; one that no list on the machine vouches for is deleted. A file apt had only begun
(in `partial/`) needs no check, since apt hashes a resumed download whole. The warm job runs the same check before an
entry it restored seeds a new one, but updates the lists first, with no bound: it downloads the mirror's current
versions.

The cache is written by a job of its own, `package cache`, on the default branch only, as the build cache is (and for
the same reason: an entry written on a `ci/**` ref or a pull request is read by nothing but that ref's own later runs).
It runs on every planned run of the default branch whose config has a `hosted` gate with the shared setup and an `apt`
list, once on each image those gates run on, as `package cache (<image>)`: `ubuntu-latest` for the `hosted` lane, and
`ubuntu-24.04` too while the outage switch moves the `pool` gates there ([When the pool is
down](#when-the-pool-is-down)). The key names the image's release, so an entry saved on another image would go unread,
and a set written for one release may not resolve on another. When its entry already exists it stops after a lookup;
otherwise it downloads the declared set without installing it (`apt-get install --download-only --no-upgrade`, so names
the image already has are left as the setup step leaves them) and saves it. It is not a gate: the verdict does not wait
for it, and a failure leaves the run green. A mirror too slow for the download's 45-minute bound still leaves what it
served, the file it had begun included: that is saved under a key of its own (`ci-kit-apt-1-partial-...`), which the
next warm resumes from (apt continues a begun file where it stopped) and a gate reads only when no complete entry of any
set exists. The warm job looks first for this image's cut-short download, then as a gate does, an older image's last, so
that a slow mirror across an image change still converges. The download runs in a process group of its own: when its
bound ends the step, the `apt-get` it started under sudo keeps running, and before saving, the job stops that group and
no other apt. On 2026-11-10 one warm fetched the whole set in 22–48 s and another, the same hour, spent 37 minutes on
`texlive-fonts-extra` alone.

The caller's `on:` therefore gains the default branch's pushes and a schedule, the same lines as the build cache's
seeds:

```yaml
  push:
    branches: ['ci/**', main]
  schedule:
    - cron: '23 0 * * 1'
    - cron: '47 6 * * 1'
```

A push to the default branch plans only `build_cache` and `cache` gates (often none), so a merge costs a plan job, the
lookup (about 15 s, on each image) and the verdict, and a merge that changes the `apt` list saves the new set right
away. The schedule saves a new image's set within the week even without a merge.

- **The key.** `ci-kit-apt-1-<ImageOS>-<arch>-<set>-<ImageVersion>`, `<set>` a hash of the sorted `apt` names. The
  image version moves about weekly, which refreshes the packages to the mirror's current versions; until the new
  image's entry exists, a gate restores the newest entry of the same set on an older image, then of any set, and
  apt downloads only what those lack. When an older entry seeds a new one, the warm job first drops what the set no
  longer needs at the mirror's versions, so an entry stays the set's size.
- **What a hit saves, and what it does not.** The download, which on a slow mirror is nearly all of the step. A
  restore of arachne's 1.1 GB takes 9–12 s (about 110 MB/s), after which apt reports `Need to get 0 B/1167 MB`.
  Unpacking and configuring the packages, the TeX triggers and the setup script still run: arachne's setup step took
  2m06s–2m41s on a hit, against 2m51s on a miss from a fast mirror (the download 24 s of it) and the 20-minute bound
  on a slow one.
- **Size.** An entry is the set's packages, which are already compressed: arachne's is about 1.1 GB. A repository's
  caches share 10 GB, the least recently read evicted first, and an entry not read for 7 days is dropped: an older
  image's entry, and a partial one, a week after the gates stop reading it.

## `ci-gate`

```
ci-gate [<worktree-or-sha>] [--gates a,b] [--repo OWNER/NAME] [--label NAME] [--keep]
```

It tests a commit, not a working tree: a worktree's `HEAD` (uncommitted changes are not tested, and it says so on
stderr) or a sha. It pushes that commit plus an empty nonce commit to `ci/<label>-<sha8>-<nonce6>`, follows the run,
and prints one line per gate as it finishes:

```
WAIT <gate> <m>m<ss>s        once, when a gate has been queued for 2 minutes
PASS <gate> <m>m<ss>s
FAIL <gate> <m>m<ss>s log=<path>
SKIP <gate>
CANCEL <gate>
THROTTLE remaining=<n>       once, when the GitHub token's remaining REST budget falls below 500
THROTTLE remaining=<n> until=<time>   when the budget is exhausted: it reads again at <time>
```

The last line is `GREEN <run-url>` (exit 0), `RED <failed>/<total> <run-url>` (exit 1) or `ERROR <message>` (exit 2:
a config error, no run within 5 minutes of the push, the API rate limit exhausted for 90 minutes, gh not logged in, a
run that failed to start). Failed gates' logs are saved to `/tmp/ci-gate/<owner>-<repo>/<run-id>/<gate>.log`, with
their artifacts beside them. After `GREEN` or `RED`, or when no run appeared, the ref is deleted unless `--keep`, and
only while it still points at this call's commit. A stopped call (Ctrl-C, or `TERM`/`HUP`, as an agent's task stop
sends) cancels its run and then deletes the ref the same way, exiting 130, 143 or 129. After an `ERROR` while a run
exists, or a stop whose run could not be cancelled, the ref stays, so the run can be rerun or read. stderr names it with
the command that removes it (`git push origin --delete <ref>`); nothing removes it automatically, and a `ci/` branch
nobody pushes to starts nothing.
Progress notes go to stderr.

**Context at a failure.** For a repository the gate ledger collects (`history/repos.json`), `ci-gate` reads the
repository's `status.json` from the ledger's store (the private `SSFSKIM/ci-kit-sandbox`, branch `test-history`) with
one contents call, started when the first failure is seen (before its log is fetched) and never waited for; when the
answer is in by the time a `FAIL` line prints and the file is under 48 hours old, it prints, under that line:

```
FAIL test 2m10s log=/tmp/…
     base: test last ran on main at 3f2a91c (2026-11-18T10:49Z) and failed, run 44262593045. The failures may differ: compare before rerunning.
     known: maws-778 (review by 2026-11-26): #778: the banner steals the float card's body on the guest. Whether this failure is that one is not checked.
```

`base:` appears only when the gate's latest result on the default branch is a failure; `known:` once for each
recorded reason in force that names the gate (not the `keep` ones). They are context for the session's judgment,
never a verdict: the other lines, the verdict, the exit code and the timing are unchanged, and with no status file, one
that cannot be read or has not answered yet, or one 48 hours old or older, the output is exactly as without the ledger.
The lookup has a client of its own (its answers never move `THROTTLE` or the `CI_GATE_DEBUG` log) and runs only with
at least 525 requests left in the token's budget, room for the failure's own calls and itself above `THROTTLE`'s 500. Known entries reach `status.json` on the ledger's next daily pass.

```
ci-gate status [--repo OWNER/NAME]
ci-gate known list [--repo OWNER/NAME]
ci-gate known add --gate G [--case PATTERN] --reason TEXT --review-by YYYY-MM-DD [--keep] [--repo OWNER/NAME] [--id ID] [--by NAME]
ci-gate known end --id ID --reason TEXT [--repo OWNER/NAME]
```

`ci-gate status` prints each gate's latest result on the default branch, with its commit, time and run, how old the
record is, and the known entries: for any repository the ledger collects, including one whose gates do not run
through `ci-gate` (MAWS). `ci-gate known add` records a reason in the store's `<repo>/known.json`, in force from today
through `--review-by` (required, as is `--reason`): without `--keep`, a failure someone decided to ship with, naming
every failure of the gate or the cases `--case` matches (`<file> › <title>`, the file whole or by name, `*` for
anything); with `--keep`, that the gate stays whatever it has caught, so the weekly report never nominates it. It
writes through the contents API with the blob id it read and, when another writer got there first, reads again and
reapplies its one entry. `ci-gate known end` ends an entry before its review date, when what it names is fixed: it
sets the entry's review date to today (still in force today, out of force tomorrow) and appends ` (ended <today>:
<--reason>)` to its reason, so `known list` says why; a `keep` entry ends the same way, and an unknown id, an id on more than
one row, or an entry not in force today (past its review date, not yet begun, or with a date that does not read) is
refused with nothing written. It writes as `add` does, in the store's own format; do not edit
`known.json` by hand. `CI_KIT_STORE=OWNER/NAME@BRANCH` points all of them, and the context lines, at another copy of
the store; `known add` and `known end` write only to `SSFSKIM/ci-kit-sandbox`, on `test-history` or a test copy whose branch is named
`ledger-*`, and a set but empty `CI_KIT_STORE` is an error. A value that starts with `-` is written `--reason=<value>`.

**It is gentle with the shared token.** Every session on the account shares the gh login's 5,000 REST requests an
hour, so `ci-gate` polls the run and its jobs with conditional requests (a `304 Not Modified` is not counted against
the limit), every 15 s for the first 2 minutes and every 30 s after that, and fetches logs only for failed gates. When
the remaining budget drops below 500, while looking for the run or watching it, it prints `THROTTLE` and polls
every 60 s until the budget recovers; lines can then arrive up to a minute late. When the budget is spent (GitHub
answers 403 or 429 for the rate limit), it does not give up: it prints `THROTTLE remaining=0 until=<reset>`, sleeps
until the reset, checks `/rate_limit` (which is not counted) and reads on. After 90 minutes of continuous
exhaustion it ends in `ERROR`. With `CI_GATE_DEBUG=1` it prints each API request and a final count on stderr.

`ci-gate` uses the `gh` CLI's login and needs no other credential. The ci-kit Claude Code plugin puts it on the Bash
tool's PATH in every session (below). Outside Claude Code, install it with `install.sh` from a ci-kit checkout that
stays put (it symlinks `~/.local/bin/ci-gate`). Claude Code appends plugin `bin/` directories after the shell's own
PATH, so that symlink, where it exists, is the `ci-gate` a session runs.

## The Claude Code plugin

The repo root is a Claude Code plugin, listed in the doperpowers marketplace:

```bash
claude plugin marketplace add SSFSKIM/doperpowers   # once per machine, if not added yet
claude plugin install ci-kit@doperpowers
```

- **`ci-gate`** is on the Bash PATH (the plugin's `bin/`). It has no npm dependencies; `ci-gate init` reads the
  planner, whose YAML parser is vendored under `vendor/yaml/`, so nothing is installed.
- **A note at session start.** In a worktree whose repo has `.github/ci-kit.yml`, the session (and every subagent) is
  told to verify commits with `ci-gate` rather than running the gates on the machine, what its output means (the
  context lines after a `FAIL` included), and how to merge where the default branch requires `ci / verdict`
  (`gh pr merge <n> --auto --merge --match-head-commit <sha>`; past a red gate, which bypasses a required check and
  so needs the owner's yes for that merge, `--admin --body "Ship-with: <reason>"`).
  In any other repo the hook prints nothing. A repo needs no CLAUDE.md line for this.
- **`ci-kit:adopt`**, the skill a session uses when asked to set up CI: `ci-gate init`, judging the draft, a GREEN
  `ci-gate`, the PR, and for a private repo the steps only the owner can take.

The plugin has no `version`: Claude Code versions it by the commit of `main`, so every merged change reaches the
installs on their next update.

## Versioning

Callers pin `@v1`, a tag the kit moves forward on compatible releases. A breaking schema change becomes `version: 2`
and `@v2`. The planner always runs at the same commit as the reusable workflow that called it.
