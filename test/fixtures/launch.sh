#!/bin/bash
# Starts one fixture app and prints one JSON line describing its window.
#
# On the host the window opens hidden on special:tandem-spike, floating and
# without focus (or, with --visible, as a 320x200 window in the bottom-right
# corner of the active workspace, still without focus). With --seat the app
# starts inside that nested Wayland display instead and the host compositor
# is not asked anything.
#
# --app-id sets the gtk4 fixture's application id (its window class); the
# other apps name their own class. --a11y turns on each toolkit's
# accessibility tree. rexy shows the Rex session given with --session.
#
# Exit codes: 0 opened, 1 failure, 2 usage, 3 no window within the bound.
# The bound is 15 s (chromium's cold start); TANDEM_FIXTURE_TIMEOUT_S
# overrides it. TANDEM_FIXTURE_CMD replaces the app's command line, for the
# case of a program that never maps a window.
set -uo pipefail
source "$(dirname "${BASH_SOURCE[0]}")/lib.sh"

usage() {
  [[ $# -gt 0 ]] && echo "launch.sh: $*" >&2
  echo "Usage: test/fixtures/launch.sh <gtk4|qt|chromium|foot|rexy> --id ID [--seat DISPLAY] [--a11y] [--visible] [--app-id ID] [--session SID]" >&2
  exit 2
}

# Every value below ends up in a command line or a Lua expression, so only
# plain tokens are accepted (Rex session ids also carry ':').
token() {
  [[ ${2:-} =~ ^[A-Za-z0-9._${3:-}-]+$ ]] || usage "$1 needs a value made of letters, digits, '.', '_' or '-'"
  echo "$2"
}

app=${1:-}
case $app in
  gtk4 | qt | chromium | foot | rexy) shift ;;
  *) usage "unknown app kind '${app}'" ;;
esac

id="" seat="" a11y=0 visible=0 app_id=org.tandem.fixture session=""
while (( $# )); do
  case $1 in
    --id) id=$(token --id "${2:-}") || exit 2; shift 2 ;;
    --seat) seat=$(token --seat "${2:-}") || exit 2; shift 2 ;;
    --app-id) app_id=$(token --app-id "${2:-}") || exit 2; shift 2 ;;
    --session) session=$(token --session "${2:-}" :) || exit 2; shift 2 ;;
    --a11y) a11y=1; shift ;;
    --visible) visible=1; shift ;;
    *) usage "unknown argument '$1'" ;;
  esac
done
[[ -n $id ]] || usage "--id is required"
if [[ $app == rexy ]]; then
  [[ -n $session ]] || usage "rexy needs --session SID"
  [[ -z $seat ]] || usage "rexy runs on the host only"
fi
bound=${TANDEM_FIXTURE_TIMEOUT_S:-15}
[[ $bound =~ ^[0-9]+$ ]] && (( bound > 0 )) || usage "TANDEM_FIXTURE_TIMEOUT_S must be a positive number of seconds"

apps=$FIXTURE_ROOT/test/fixtures/apps
record=$FIXTURE_DIR/$id.json
pidfile=$FIXTURE_DIR/$id.pid
log=$FIXTURE_DIR/$id.log
out=$FIXTURE_DIR/$id.out
mkdir -p "$FIXTURE_DIR"
if [[ -e $record ]]; then
  echo "launch.sh: fixture '$id' is already recorded; run test/fixtures/kill.sh --id $id first" >&2
  exit 1
fi

root="" opened=0
temp_dirs=()
envs=()

write_record() {
  jq -n --arg id "$id" --arg app "$app" --arg log "$log" --arg started "$(process_start "${root:-0}")" \
    --argjson pid "${root:-null}" --argjson window "${1:-null}" '
    { id: $id, app: $app, pid: $pid, pgid: $pid, started: $started,
      stableId: $window.stableId, address: $window.address, class: $window.class,
      log: $log, temp_dirs: $ARGS.positional }' --args "${temp_dirs[@]}" >"$record"
}

# A launch that did not end with an open window leaves nothing behind.
cleanup() {
  (( opened )) && return
  events_close
  [[ -n $root ]] || root=$(cat "$pidfile" 2>/dev/null)
  end_group "$root"
  remove_record "$record"
  rm -f "$log"
}
trap cleanup EXIT
trap 'exit 130' INT TERM

write_record
: >"$log"
[[ $a11y == 1 ]] && envs+=(GTK_A11Y=atspi QT_LINUX_ACCESSIBILITY_ALWAYS_ON=1)
[[ -n $seat ]] && envs+=("WAYLAND_DISPLAY=$seat" GDK_BACKEND=wayland QT_QPA_PLATFORM=wayland)

case $app in
  gtk4)
    cmd=(python3 "$apps/gtk4_fixture.py" --id "$id" --log "$log" --app-id "$app_id")
    ;;
  qt)
    # console.log is Qt's message stream: bare messages, on stderr, into the log.
    envs+=('QT_MESSAGE_PATTERN=%{message}' QT_FORCE_STDERR_LOGGING=1)
    out=$log
    cmd=(qml6 "$apps/qt_fixture.qml" -- --id "$id")
    ;;
  chromium)
    # Always a throwaway profile, never the owner's browser profile.
    profile=$(mktemp -d -t tandem-fixture.XXXXXXXX) || exit 1
    temp_dirs+=("$profile")
    cmd=(chromium "--user-data-dir=$profile" --no-first-run)
    [[ $a11y == 1 ]] && cmd+=(--force-renderer-accessibility)
    [[ -n $seat ]] && cmd+=(--ozone-platform=wayland)
    cmd+=("--app=file://$apps/fixture.html?id=$id")
    ;;
  foot)
    cmd=(foot --title "tandem-fixture-$id" -e sh -c 'stty raw -echo; cat > "$1"' _ "$log")
    ;;
  rexy)
    # The same state file the owner's drawer launcher writes, in a state home
    # of its own: this window shows the scratch session and nothing else.
    server="unix://${XDG_RUNTIME_DIR:?}/rex/server.sock"
    state=$(mktemp -d -t tandem-fixture.XXXXXXXX) || exit 1
    temp_dirs+=("$state")
    mkdir -p "$state/rexy"
    jq -n --arg server "$server" --arg session "$session" \
      '{ sidebar: false, shown: { ($server): [$session, ""] } }' >"$state/rexy/state.json"
    envs+=("XDG_STATE_HOME=$state")
    cmd=(rexy --server "$server")
    ;;
esac
[[ -n ${TANDEM_FIXTURE_CMD:-} ]] && read -ra cmd <<<"$TANDEM_FIXTURE_CMD"
write_record

# The app runs in a session of its own, whose id is the pid it records: that
# is how its window is told from any other and how kill.sh ends all of it.
command="echo \$\$ >${pidfile@Q}; cd ${FIXTURE_ROOT@Q} && exec env ${envs[*]@Q} HOME=${HOME@Q} PATH=${PATH@Q} ${cmd[*]@Q} >${out@Q} 2>&1 </dev/null"

if [[ -n $seat ]]; then
  # A background job is never a process group leader, so setsid execs in
  # place and $! is the session leader.
  setsid bash -c "$command" </dev/null >/dev/null 2>&1 &
  root=$!
  write_record
  opened=1
  jq -c '{pid, stableId, address, class, log}' "$record"
  exit 0
fi

# Whether a process is the launched program or one it started: in its
# session, or, for one that started a session of its own, below it.
launched() {
  local pid=$1
  root=$(cat "$pidfile" 2>/dev/null)
  [[ -n $root && $pid =~ ^[0-9]+$ ]] || return 1
  [[ $(ps -o sid= -p "$pid" | tr -d ' ') == "$root" ]] && return 0
  while [[ $pid =~ ^[0-9]+$ ]] && (( pid > 1 )); do
    (( pid == root )) && return 0
    pid=$(ps -o ppid= -p "$pid" | tr -d ' ')
  done
  return 1
}

rules='workspace = "special:tandem-spike silent", float = true, no_initial_focus = true, size = { 640, 480 }'
if (( visible )); then
  read -r workspace x y < <(hypr -j monitors | jq -r '
    .[] | select(.focused)
    | (if .transform % 2 == 1 then [.height, .width] else [.width, .height] end) as [$w, $h]
    | "\(.activeWorkspace.id) \(.x + $w / .scale - .reserved[2] - 336 | floor) \(.y + $h / .scale - .reserved[3] - 216 | floor)"')
  [[ $workspace =~ ^-?[0-9]+$ ]] || { echo "launch.sh: no focused monitor to place a visible fixture on" >&2; exit 1; }
  rules="workspace = \"$workspace silent\", float = true, no_initial_focus = true, size = { 320, 200 }, move = { $x, $y }"
fi

# Subscribed before the launch, so the open event cannot be missed.
events_open "$bound" || { echo "launch.sh: cannot read the compositor's event stream" >&2; exit 1; }
started_ms=$(date +%s%3N)
hypr dispatch "hl.dsp.exec_cmd($(jq -Rn --arg c "setsid bash -c ${command@Q}" '$c'), { $rules })" >/dev/null

window=""
while IFS= read -r line <&"$EVENTS_FD"; do
  [[ $line == "openwindow>>"* ]] || continue
  address=${line#"openwindow>>"}
  window=$(hypr -j clients | jq -c --arg a "0x${address%%,*}" '.[] | select(.address == $a) | {pid, stableId, address, class}')
  [[ -n $window ]] && launched "$(jq -r .pid <<<"$window")" && break
  window=""
done
events_close
if [[ -z $window ]]; then
  echo "launch.sh: '$app' opened no window of its own within $bound seconds" >&2
  exit 3
fi

elapsed_ms=$(( $(date +%s%3N) - started_ms ))
write_record "$window"
echo "$id $app $elapsed_ms" >>"$FIXTURE_DIR/open-times.txt"
opened=1
# pid is the window's process; the record keeps the session leader too.
jq -c --argjson window "$window" '{pid: $window.pid, stableId, address, class, log}' "$record"
