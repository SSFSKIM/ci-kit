#!/bin/bash
# UTC quiet windows, daily or dated, shared by the drain, VM launcher, local heavy-work launchers and the lane publisher.
# Sourcing this file does no work. quiet_read sets quiet_windows (active declarations, joined by "; "), quiet_host and
# quiet_vm (those of them holding that lane) and quiet_invalid (malformed lines). The watcher logs malformed lines; the
# other readers only decide admission. quiet_list prints every well-formed declaration, active or not, so the publisher
# can announce one before it starts.
#
# The declarations are the lines of ~/.local/state/ci-quiet, the operator's, and of its drop-ins: every regular file
# directly in ~/.local/state/ci-quiet.d/, in the same format, so another scheduler on the machine holds it without
# editing a file it does not own. A drop-in's line is named ci-quiet.d/<name>: <line> wherever ci-quiet's is <line>.
quiet_valid_stamp() { # <YYYY-MM-DDTHH:MMZ>: reject impossible dates, not just malformed times
  local year month day days
  local pattern='^([0-9]{4})-(0[1-9]|1[0-2])-(0[1-9]|[12][0-9]|3[01])T([01][0-9]|2[0-3]):[0-5][0-9]Z$'
  [[ $1 =~ $pattern ]] || return 1
  year=$((10#${BASH_REMATCH[1]})) month=$((10#${BASH_REMATCH[2]})) day=$((10#${BASH_REMATCH[3]}))
  ((year > 0)) || return 1
  case $month in
    4 | 6 | 9 | 11) days=30 ;;
    2) days=28; if ((year % 4 == 0 && (year % 100 != 0 || year % 400 == 0))); then days=29; fi ;;
    *) days=31 ;;
  esac
  ((day <= days))
}
# <line>: false for a malformed declaration. A daily one sets quiet_kind=daily and quiet_from/quiet_until to minutes
# after midnight (until < from wraps midnight); a dated one sets quiet_kind=dated and the two stamps, from < until.
# quiet_lanes is the lanes it holds: host,vm, or the one a lanes=host or lanes=vm token right after the endpoints names.
quiet_parse() {
  local daily='^([01][0-9]|2[0-3]):([0-5][0-9])Z[[:blank:]]+([01][0-9]|2[0-3]):([0-5][0-9])Z[[:blank:]]+([^[:space:]].*)$'
  local dated='^([0-9-]+T[0-9:]+Z)[[:blank:]]+([0-9-]+T[0-9:]+Z)[[:blank:]]+([^[:space:]].*)$'
  local rest
  if [[ $1 =~ $daily ]]; then
    quiet_kind=daily
    quiet_from=$((10#${BASH_REMATCH[1]} * 60 + 10#${BASH_REMATCH[2]}))
    quiet_until=$((10#${BASH_REMATCH[3]} * 60 + 10#${BASH_REMATCH[4]}))
    rest=${BASH_REMATCH[5]}
    ((quiet_from != quiet_until)) || return 1
  elif [[ $1 =~ $dated ]]; then
    quiet_kind=dated quiet_from=${BASH_REMATCH[1]} quiet_until=${BASH_REMATCH[2]} rest=${BASH_REMATCH[3]}
    if ! { quiet_valid_stamp "$quiet_from" && quiet_valid_stamp "$quiet_until" && [[ $quiet_from < $quiet_until ]]; }; then
      return 1
    fi
  else
    return 1
  fi
  quiet_lanes=host,vm
  [[ $rest == lanes=* ]] || return 0
  # A lanes token naming anything else, or followed by no why, makes the line malformed.
  [[ $rest =~ ^lanes=(host|vm|host,vm)[[:blank:]]+[^[:space:]] ]] || return 1
  quiet_lanes=${BASH_REMATCH[1]}
}
# <function>: runs it with each declaration file and the prefix naming its lines. ci-quiet comes first, unprefixed and
# read before the directory is listed, so no drop-in changes how it is read; then each drop-in, in name order.
# Dotfiles and names ending in .tmp, .new or ~ are not drop-ins: a writer's file before its rename into place, or an
# editor's leftover. A name's non-printing characters become ?, keeping each window one line. False when a file could
# not be read or the directory listed. ci-quiet's read runs in the caller's errexit context, as it did before drop-ins.
quiet_each() {
  local state=$HOME/.local/state file name status=0
  if [[ -f $state/ci-quiet ]]; then
    "$1" "$state/ci-quiet" ''
    status=$?
  fi
  if [[ -d $state/ci-quiet.d && ! (-r $state/ci-quiet.d && -x $state/ci-quiet.d) ]]; then
    echo "quiet.sh: cannot list $state/ci-quiet.d" >&2
    status=1
  fi
  for file in "$state/ci-quiet.d"/*; do
    name=${file##*/}
    [[ -f $file ]] || continue
    case $name in .* | *.tmp | *.new | *'~') continue ;; esac
    "$1" "$file" "ci-quiet.d/${name//[![:print:]]/?}: " || status=1
  done
  return $status
}
quiet_read() {
  local time current instant='' quiet_kind quiet_from quiet_until quiet_lanes
  quiet_windows='' quiet_host='' quiet_vm='' quiet_invalid=''
  [[ -f $HOME/.local/state/ci-quiet || -d $HOME/.local/state/ci-quiet.d ]] || return 0
  time=$(date -u +%H:%M) || return 0
  current=$((10#${time%:*} * 60 + 10#${time#*:}))
  quiet_each quiet_read_file
}
quiet_read_file() { # <file> <prefix>: quiet_read's work on one file
  local line window
  while IFS= read -r line || [[ -n $line ]]; do
    [[ ! $line =~ ^[[:blank:]]*(#|$) ]] || continue
    if ! quiet_parse "$line"; then
      quiet_invalid="${quiet_invalid:+$quiet_invalid$'\n'}$2$line"
      continue
    fi
    if [[ $quiet_kind == daily ]]; then
      (( (quiet_from < quiet_until && current >= quiet_from && current < quiet_until) ||
         (quiet_from > quiet_until && (current >= quiet_from || current < quiet_until)) )) || continue
    else
      [[ -n $instant ]] || instant=$(date -u +%Y-%m-%dT%H:%MZ)
      # shellcheck disable=SC2071 # the stamps compare as strings
      [[ -n $instant && ! $instant < $quiet_from && $instant < $quiet_until ]] || continue
    fi
    window="quiet window $2$line"
    quiet_windows="${quiet_windows:+$quiet_windows; }$window"
    [[ $quiet_lanes != *host* ]] || quiet_host="${quiet_host:+$quiet_host; }$window"
    [[ $quiet_lanes != *vm* ]] || quiet_vm="${quiet_vm:+$quiet_vm; }$window"
  done <"$1"
}
# One line per well-formed declaration, whatever the time: <kind> TAB <from> TAB <until> TAB <lanes> TAB <line>, in
# quiet_parse's terms, <line> prefixed as quiet_read names it. Malformed lines are quiet_read's to report.
quiet_list() {
  local quiet_kind quiet_from quiet_until quiet_lanes
  quiet_each quiet_list_file
}
quiet_list_file() { # <file> <prefix>
  local line
  while IFS= read -r line || [[ -n $line ]]; do
    [[ ! $line =~ ^[[:blank:]]*(#|$) ]] || continue
    if quiet_parse "$line"; then
      printf '%s\t%s\t%s\t%s\t%s\n' "$quiet_kind" "$quiet_from" "$quiet_until" "$quiet_lanes" "$2$line"
    fi
  done <"$1"
}
