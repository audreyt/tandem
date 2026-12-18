# Shared by launch.sh, kill.sh and test/live/guard.sh: the one place that
# knows how to reach the compositor and how to read its event stream without
# losing an event or leaving socat behind. Sourced, never executed.

FIXTURE_ROOT=$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)
FIXTURE_DIR=$FIXTURE_ROOT/spikes/tmp/fixtures

# The live compositor instance to talk to: $HYPRLAND_INSTANCE_SIGNATURE
# when it still names a live instance, otherwise the first live instance.
# A long-lived shell can inherit a stale signature across a compositor
# restart; trusting it would point hyprctl at a socket that no longer
# exists (C5 fallback: `hyprctl -i 0`). Prints nothing when no compositor
# answers. Read-only; one `instances` query per call so a restart is seen
# at once.
hypr_instance() {
  local sig=${HYPRLAND_INSTANCE_SIGNATURE:-} instances
  instances=$(hyprctl -i 0 instances -j 2>/dev/null) || return 1
  if [[ -n $sig ]] && jq -e --arg sig "$sig" 'map(select(.instance == $sig)) | length > 0' <<<"$instances" >/dev/null; then
    echo "$sig"
  else
    jq -er '.[0].instance' <<<"$instances"
  fi
}

# hyprctl against the running compositor (C5): plain hyprctl already
# honours a live $HYPRLAND_INSTANCE_SIGNATURE, so use it only then;
# `hyprctl -i 0` when the signature is unset or stale.
hypr() {
  local live
  live=$(hypr_instance) || live=""
  if [[ -n $live && $live == "${HYPRLAND_INSTANCE_SIGNATURE:-}" ]]; then
    hyprctl "$@"
  else
    hyprctl -i 0 "$@"
  fi
}

hypr_event_socket() {
  local instance
  instance=$(hypr_instance) || return 1
  [[ -n $instance ]] || return 1
  echo "${XDG_RUNTIME_DIR:?}/hypr/$instance/.socket2.sock"
}

# Subscribes to the event stream and returns once the subscription is live:
# socat reports the connection, then a custom marker event is sent and read
# back, so nothing dispatched after this call can be missed. $1 is how many
# seconds the stream may live (0: until events_close). Lines are read from
# $EVENTS_FD; end of file means the bound passed or the compositor went away.
events_open() {
  local notes line marker="tandem-sync-$$-$RANDOM" socket
  socket=$(hypr_event_socket) || return 1
  notes=$(mktemp -u)
  mkfifo -m 600 "$notes"
  coproc EVENTS { exec timeout "$1" socat -d -d -u "UNIX-CONNECT:$socket" - 2>"$notes"; }
  # bash unsets EVENTS_PID by itself when socat ends; this copy outlives it.
  EVENTS_SOCAT=$EVENTS_PID
  # Both ends stay open here: socat must never write its notes into a closed
  # pipe, and a subshell can only inherit a duplicated coproc descriptor.
  exec {EVENTS_NOTES_FD}<"$notes" {EVENTS_FD}<&"${EVENTS[0]}"
  rm -f "$notes"
  while IFS= read -r line <&"$EVENTS_NOTES_FD"; do
    [[ $line == *"starting data transfer loop"* ]] && break
  done
  [[ $line == *"starting data transfer loop"* ]] || { events_close; return 1; }
  events_mark "$marker" && events_until "custom>>$marker" || { events_close; return 1; }
}

# Puts a marker into the event stream; reading up to it proves every earlier
# event has been read.
events_mark() {
  hypr dispatch "hl.dsp.event(\"$1\")" >/dev/null
}

# Reads events up to and including the line $1. Fails at end of file.
events_until() {
  local line
  while IFS= read -r line <&"$EVENTS_FD"; do
    [[ $line == "$1" ]] && return 0
  done
  return 1
}

events_close() {
  [[ -n ${EVENTS_SOCAT:-} ]] || return 0
  kill "$EVENTS_SOCAT" 2>/dev/null
  wait "$EVENTS_SOCAT" 2>/dev/null
  exec {EVENTS_NOTES_FD}<&- {EVENTS_FD}<&-
  EVENTS_SOCAT=""
}

# A process's start time in clock ticks since boot: with the pid, it names
# one process for good, where a pid alone can be handed to another later.
process_start() {
  local stat
  stat=$(cat "/proc/$1/stat" 2>/dev/null) || return 1
  # The command name, field 2, may hold spaces; nothing after its ")" does.
  read -ra stat <<<"${stat##*) }"
  echo "${stat[19]}"
}

# Ends a fixture's process group and returns only when none of its processes
# is left: TERM first, KILL for whatever ignores it.
end_group() {
  local pgid=$1 sig pid
  local -a members
  [[ $pgid =~ ^[0-9]+$ ]] && (( pgid > 1 )) || return 0
  for sig in TERM KILL; do
    mapfile -t members < <(pgrep -g "$pgid"; pgrep -s "$pgid")
    (( ${#members[@]} )) || return 0
    kill "-$sig" -- "-$pgid" "${members[@]}" 2>/dev/null
    for pid in "${members[@]}"; do
      timeout 5 tail --pid="$pid" -s 0.05 -f /dev/null
    done
  done
}

# Removes everything a fixture record names, then the record itself.
remove_record() {
  local record=$1 dir
  [[ -f $record ]] || return 0
  while IFS= read -r dir; do
    # Only directories this launcher made with mktemp are ever deleted.
    [[ $dir == "${TMPDIR:-/tmp}"/tandem-fixture.* ]] && rm -rf -- "$dir"
  done < <(jq -r '.temp_dirs[]?' "$record")
  rm -f -- "${record%.json}.pid" "${record%.json}.out" "$record"
}
