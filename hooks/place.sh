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
if [[ -r $settings ]]; then
  while read -r key value _; do [[ $key != mode ]] || mode=$value; done <"$settings"
fi
[[ $mode != off ]] || exit 0

input=$(cat)
command=${input#*\"tool_input\"}
# A tool's name as a word of its own, in JSON text, where a newline is a backslash and an n. The generic ones (make, go,
# next, swift) only with what makes them a build; package managers always, since their scripts may be anything. The
# classifier reads the rest: this only has to let every candidate through, and few others.
before='(^|[^A-Za-z0-9_]|\\[nt])'
named='(tsc|tsgo|vue-tsc|pyright|mypy|eslint|vitest|jest|mocha|pytest|webpack|rollup|electron-builder|xcodebuild|swiftc|ninja|make|ctest|gradlew?|ffmpeg|manim|manimgl)([]\ \"'\'';)|&]|$)'
paired='((playwright|bun) +test|node [^;|&]*--test|(electron-)?vite +build|next +build|electron-forge +[a-z]|swift(-[a-z]+)? +(build|test|run)|cargo +[+a-z]|cmake +--build|go +(build|test|vet|run|install)|remotion +[a-z]|(npm|pnpm|yarn|bun|npx) +[a-z-])'
[[ $command =~ $before($named|$paired) ]] || exit 0

node=$(command -v node) || for node in /opt/homebrew/bin/node /usr/local/bin/node "$HOME"/.nvm/versions/node/*/bin/node; do [[ ! -x $node ]] || break; done
cli=${BASH_SOURCE[0]%/*}/../place/cli.mjs
if [[ $mode == enforce ]]; then
  "$node" "$cli" hook "$PPID" <<<"$input" 2>/dev/null
else
  (trap '' HUP; "$node" "$cli" hook "$PPID" <<<"$input" >/dev/null 2>&1 &)
fi
exit 0
