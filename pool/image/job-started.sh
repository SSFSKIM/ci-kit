#!/bin/bash
# The runner's job-started hook (ACTIONS_RUNNER_HOOK_JOB_STARTED): its output is the first thing in the job's log.
# It records the cores this job runs on and the VM it got (machine type, spot or standard, zone; the guest passes them
# from its cloud's metadata), in the log and, where the runner gives the hook one, the job's summary: a slow job's page
# then says whether it ran on the pool's fallback machine. Then it seeds the workspace (below).
# The runner runs the hook under -e: nothing here may fail it.
count=$(nproc 2>/dev/null) || count='?'
line="ci-kit pool: runner ${RUNNER_NAME:-?} on ${CI_KIT_MACHINE:-?} (${CI_KIT_PROVISIONING:-?}, ${CI_KIT_ZONE:-?}), cores ${CI_KIT_CORES:-?} (nproc ${count:-?})"
echo "$line"
if [ -n "${GITHUB_STEP_SUMMARY:-}" ]; then echo "$line" >> "$GITHUB_STEP_SUMMARY" 2>/dev/null || true; fi

# The guest mounts this job's repository's history at CI_KIT_SEED: a bare repository the bake made (pool/bake/seeds.mjs).
# An empty workspace gets the .git that actions/checkout's own `git init` and `git remote add` would make, borrowing the
# seed's objects (objects/info/alternates), with HEAD at the seed's commit. checkout keeps a repository whose origin is
# its URL, cleans and resets it, and its fetch offers the seed's refs as haves, so at any depth it receives only what
# changed since the bake. The workspace holds none of the seed's refs, so the checkout ends with the refs and config it
# gets in an empty workspace. Anything amiss leaves the workspace empty, and checkout fetches everything as before.
seed_workspace() {
  local repo=${GITHUB_REPOSITORY:-} work=${GITHUB_WORKSPACE:-} seed=${CI_KIT_SEED:-} head
  [ -n "$seed" ] && [ -n "$repo" ] && [ -d "$work" ] && [ -z "$(ls -A "$work")" ] || return 0
  head=$(git --git-dir="$seed" rev-parse --verify --quiet 'HEAD^{commit}') || return 0
  if git init --quiet "$work" && git -C "$work" remote add origin "${GITHUB_SERVER_URL:-https://github.com}/$repo" &&
      echo "$seed/objects" > "$work/.git/objects/info/alternates" && git -C "$work" update-ref --no-deref HEAD "$head"; then
    echo "ci-kit pool: workspace seeded from the image at ${head:0:12} ($(git -C "$work" log -1 --format=%cs HEAD)); checkout fetches what changed since"
  else
    rm -rf "$work/.git"
  fi
}
seed_workspace 2>/dev/null || true
exit 0
