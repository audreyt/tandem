#!/bin/bash
# Ends recorded fixtures and removes everything launch.sh made for them.
# Returns only when every recorded process is gone and the compositor has
# closed their windows. Exit codes: 0 done, 1 a process survived, 2 usage.
set -uo pipefail
source "$(dirname "${BASH_SOURCE[0]}")/lib.sh"

usage() {
  echo "Usage: test/fixtures/kill.sh --id ID | --all" >&2
  exit 2
}

shopt -s nullglob
case ${1:-} in
  --all)
    [[ $# -eq 1 ]] || usage
    records=("$FIXTURE_DIR"/*.json)
    ;;
  --id)
    [[ $# -eq 2 && $2 =~ ^[A-Za-z0-9._-]+$ ]] || usage
    records=()
    [[ -f $FIXTURE_DIR/$2.json ]] && records=("$FIXTURE_DIR/$2.json")
    ;;
  *) usage ;;
esac
(( ${#records[@]} )) || exit 0

# Host windows that are still open: their close events are awaited below, so
# a caller that lists windows right after this script sees none of them.
pending=()
mapfile -t recorded < <(jq -r '.address // empty' "${records[@]}")
if (( ${#recorded[@]} )) && events_open 10; then
  open=$(hypr -j clients | jq -r '.[].address')
  for address in "${recorded[@]}"; do
    grep -qxF "$address" <<<"$open" && pending+=("$address")
  done
fi

survivors=0
for record in "${records[@]}"; do
  pgid=$(jq -r '.pgid // empty' "$record")
  # A leader with another start time is an unrelated process that was given
  # the same pid after the fixture died: not ours to kill.
  if [[ -n $pgid && -d /proc/$pgid && $(process_start "$pgid") != "$(jq -r .started "$record")" ]]; then
    echo "kill.sh: pid $pgid is no longer the fixture in ${record##*/}; leaving it alone" >&2
  else
    end_group "$pgid"
    if [[ -n $pgid ]] && { pgrep -g "$pgid" || pgrep -s "$pgid"; } >/dev/null; then
      echo "kill.sh: process group $pgid survived SIGKILL" >&2
      survivors=1
    fi
  fi
  remove_record "$record"
done

while (( ${#pending[@]} )) && IFS= read -r line <&"$EVENTS_FD"; do
  [[ $line == "closewindow>>"* ]] || continue
  closed=0x${line#"closewindow>>"}
  for i in "${!pending[@]}"; do
    [[ ${pending[i]} == "$closed" ]] && unset "pending[i]"
  done
done
events_close
exit "$survivors"
