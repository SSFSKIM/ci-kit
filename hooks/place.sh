#!/bin/bash
# ci-kit: PreToolUse hook on Bash. When a command would start a heavy job (a type check, a build, a test suite, a
# render) on a Mac, place/cli.mjs decides whether this machine has room for it (docs/placement.md). In observe mode, the
# default, it only logs the decision, from the background: the command starts at once whatever it says. In enforce mode
# the command waits for the decision, and is refused with a better place to run it when there is no room.
#
# It runs on every Bash call of every session, so an ordinary command must pay for nothing but this shell: the settings
# are read and the pattern matched with builtins, and Node starts only for a command that names a heavy tool. Whatever
# fails here lets the command run.
LC_ALL=C
[[ $OSTYPE == darwin* ]] || exit 0

mode=observe
settings=${CI_KIT_PLACEMENT:-$HOME/.config/ci-kit/placement}
if [[ -f $settings && -r $settings ]]; then
  while read -r key value _; do [[ $key != mode ]] || mode=$value; done <"$settings"
fi
[[ $mode != off ]] || exit 0

# Read without starting a program: a subshell reading in blocks. `read -d ''` is a little cheaper on 1 KB, but takes a
# system call a byte from a pipe: over a second for 200 KB on a loaded Mac, against a tenth of one.
{ input=$(</dev/stdin); } 2>/dev/null || input=$(cat)
command=${input#*\"tool_input\"}
# First a plain search for the names, which settles most commands: the pattern after it takes 2 ms a KB.
case $command in
  *tsc* | *tsgo* | *pyright* | *mypy* | *eslint* | *vitest* | *jest* | *mocha* | *pytest* | *playwright* | *webpack* | *rollup* | *build* | *electron-* | *remotion*) ;;
  *swift* | *cargo* | *ninja* | *make* | *ctest* | *'go '* | *gradle* | *ffmpeg* | *manim* | *npm* | *npx* | *yarn* | *bun* | *--test*) ;;
  *) exit 0 ;;
esac
# A tool's name as a word of its own, in JSON text, where a newline is a backslash and an n. The generic ones (make, go,
# next, swift) only with what makes them a build; package managers always, since their scripts may be anything. The
# classifier reads the rest: this only has to let every candidate through, and few others.
before='(^|[^A-Za-z0-9_]|\\[nt])'
named='(tsc|tsgo|vue-tsc|pyright|mypy|eslint|vitest|jest|mocha|pytest|webpack|rollup|electron-builder|xcodebuild|swiftc|ninja|make|ctest|gradlew?|ffmpeg|manim|manimgl)([]\ \"'\'';)|&]|$)'
paired='((playwright|bun) +test|node [^;|&]*--test|(electron-)?vite +build|next +build|electron-forge +[a-z]|swift(-[a-z]+)? +(build|test|run)|cargo +[+a-z]|cmake +--build|go +(build|test|vet|run|install)|remotion +[a-z]|(npm|pnpm|yarn|bun|npx) +[a-z-])'
[[ $command =~ $before($named|$paired) ]] || exit 0

node=node
if ! command -v node >/dev/null; then
  for node in /opt/homebrew/bin/node /usr/local/bin/node "$HOME"/.nvm/versions/node/*/bin/node; do [[ ! -x $node ]] || break; done
fi
cli=${BASH_SOURCE[0]%/*}/../place/cli.mjs
state=${CI_KIT_PLACEMENT_STATE:-$HOME/.local/state/ci-kit/placement}

# Weighs the command, unless three others are being weighed on this machine: then it is counted and runs undecided, since
# a burst of agents must not become a burst of Node processes. The slots are kernel locks, gone with whoever held them.
# The event goes over a pipe: this bash backs <<< with a file, and a command can hold credentials.
weigh() {
  [[ -d $state ]] || (umask 077 && mkdir -p "$state") || return
  printf '%s' "$input" | {
    for slot in 1 2 3; do
      lockf -k -s -t 0 "$state/slot.$slot.lock" "$node" "$cli" hook "$mode" "$PPID"
      (($? == 75)) || exit 0 # 75: the slot is taken
    done
    printf '{"at":%s000}\n' "$(date +%s)" >>"$state/dropped.jsonl"
  }
}
if [[ $mode == enforce ]]; then
  weigh 2>/dev/null
else
  { trap '' HUP; weigh; } </dev/null >/dev/null 2>&1 &
fi
exit 0
