#!/bin/bash
# Runs one live-QA command and judges whether the run stayed off the owner's
# desk: it refuses to start while the display is off or locked, serialises
# live runs, and fails the run if focus went to a window the tests own.
#
# The last line on stdout is the verdict:
#   GUARD INCONCLUSIVE  exit 11  display off or locked; the command never ran
#   GUARD FAIL          exit 12  a fixture, owned or seat window became active
#   GUARD PASS          the command's own exit status
# (11 and 12 are INCONCLUSIVE and GUARD_FAIL in src/core/exit.ts.)
#
# Only the compositor's own focus events are judged. The pointer is the
# owner's and is never read.
#
# TANDEM_GUARD_FAKE_MONITORS: a file read instead of `hyprctl -j monitors`.
# TANDEM_GUARD_FAKE_EVENTS: a file of event lines read instead of the stream.
set -uo pipefail
source "$(dirname "${BASH_SOURCE[0]}")/../fixtures/lib.sh"

if [[ ${1:-} != run || ${2:-} != -- || $# -lt 3 ]]; then
  echo "Usage: test/live/guard.sh run -- <command...>" >&2
  exit 2
fi
shift 2

inconclusive() {
  echo "guard.sh: $1" >&2
  echo "GUARD INCONCLUSIVE"
  exit 11
}

fake_monitors=${TANDEM_GUARD_FAKE_MONITORS:-}
fake_events=${TANDEM_GUARD_FAKE_EVENTS:-}

if [[ -n $fake_monitors ]]; then
  monitors=$(cat "$fake_monitors")
else
  monitors=$(hypr -j monitors)
fi
jq -e 'type == "array" and length > 0 and all(.[]; .dpmsStatus == true)' <<<"$monitors" >/dev/null 2>&1 ||
  inconclusive "a display is off, or the monitors could not be read"
if [[ -z $fake_monitors && -z $fake_events ]] && pgrep -x hyprlock >/dev/null; then
  inconclusive "the session is locked"
fi

# Addresses of windows the tests own, as recorded by launch.sh and by Tandem.
owned_file=${TANDEM_RUNTIME_DIR:-${XDG_RUNTIME_DIR:-/tmp}/tandem}/owned.json
tracked_addresses() {
  local file
  shopt -s nullglob
  for file in "$owned_file" "$FIXTURE_DIR"/*.json; do
    [[ -f $file ]] && jq -r '.. | strings | select(test("^0x[0-9a-f]+$"))' "$file" 2>/dev/null
  done
}

mkdir -p "$FIXTURE_ROOT/spikes/tmp"
exec 9>"$FIXTURE_ROOT/spikes/tmp/live.lock"
flock 9

captured=$(mktemp)
trap 'events_close; rm -f "$captured"' EXIT
trap 'exit 130' INT TERM
tracked=$(tracked_addresses)

# The command gets none of the guard's descriptors: a fixture it leaves
# running must not keep the lock or the event stream open.
if [[ -n $fake_events ]]; then
  cat "$fake_events" >"$captured"
  ( exec 9>&-; exec "$@" )
  status=$?
else
  events_open 0 || inconclusive "cannot read the compositor's event stream"
  end="tandem-guard-end-$$-$RANDOM"
  (
    exec 9>&-
    while IFS= read -r line <&"$EVENTS_FD"; do
      [[ $line == "custom>>$end" ]] && break
      printf '%s\n' "$line"
    done >"$captured"
  ) &
  drain=$!
  ( exec 9>&- {EVENTS_FD}<&- {EVENTS_NOTES_FD}<&-; exec "$@" )
  status=$?
  # Every event the command caused precedes this marker in the stream.
  events_mark "$end" || events_close
  wait "$drain"
  events_close
fi
tracked+=$'\n'$(tracked_addresses)

offender=""
while IFS= read -r line; do
  case $line in
    "activewindow>>"*)
      window=${line#"activewindow>>"}
      class=${window%%,*}
      title=${window#*,}
      if [[ $class == org.tandem.* || $title == tandem-fixture-* || $class == *tandem-seat* || $title == *tandem-seat* ]]; then
        offender=$line
      fi
      ;;
    "activewindowv2>>"?*)
      grep -qxF "0x${line#"activewindowv2>>"}" <<<"$tracked" && offender=$line
      ;;
  esac
done <"$captured"

if [[ -n $offender ]]; then
  echo "guard.sh: a test window became the active window: $offender" >&2
  echo "GUARD FAIL"
  exit 12
fi
echo "GUARD PASS"
exit "$status"
