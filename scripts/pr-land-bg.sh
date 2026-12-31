#!/usr/bin/env bash
# Run `pnpm pr:land` so it survives, and stop it without hitting anyone else's.
#
#   scripts/pr-land-bg.sh            # launch in a tmux window, print how to watch it
#   scripts/pr-land-bg.sh --status   # is a lander running for THIS worktree?
#   scripts/pr-land-bg.sh --kill     # stop THIS worktree's lander, wrapper and child
#   scripts/pr-land-bg.sh --attach   # watch the window
#   exit 3: could not tell whether a lander is this worktree's; nothing was guessed
#
# Two things this exists to stop, both of which cost a real batch real hours:
#
# 1. A backgrounded lander gets reaped. `pnpm pr:land` polls CI for as long as the
#    heavy lane makes it, and `setsid nohup … &` did NOT survive — three landers
#    died mid-poll in one night, each leaving `EXIT=143` in a log. 143 is SIGTERM:
#    it says the process was killed, NOT that the PR reached a state. A tmux
#    window survives, and keeps the output to read afterwards.
#
# 2. Killing a lander by pattern kills everybody's. `pkill -f`/`pgrep -f` match
#    the calling shell too (that is the mystery exit 144), and every worktree on
#    this machine runs its own lander during a batch — one sweep took out three.
#    Worse, killing the pnpm wrapper alone ORPHANS the `node scripts/pr-land.js`
#    child, which keeps polling and can merge a head that lacks your latest
#    commit while your log says the run died.
set -euo pipefail

# The lander as it appears in argv, not as a substring of a command line.
readonly LANDER='scripts/pr-land.js'

usage() { sed -n '2,8p' "$0" | sed 's/^# \{0,1\}//'; }

# Exit code for "cannot tell", so that it is never read as "no lander".
readonly CANNOT_TELL=3

# A stable tmux session name per worktree. The folder name is for whoever reads the
# list; the checksum of the whole path is what keeps two clones with a worktree of
# the same name apart. tmux allows neither `.` nor `:` in a session name.
#
# Always address it as `=name`: a bare `-t land-fix` also matches `land-fix-login`,
# which is another worktree's session.
session_name() {
  echo "land-$(basename "$ROOT" | tr '.:' '__')-$(printf '%s' "$ROOT" | cksum | cut -d' ' -f1)"
}

# This user's lander processes, one per line, newest first: `<pid> ours` for this
# worktree's, `<pid> unknown` when its worktree cannot be read. Other worktrees'
# are left out.
#
# Selection is deliberately NOT a substring match on the command line.
# `pgrep -f scripts/pr-land.js` also matches any process that merely MENTIONS the
# path — an editor, a grep, and (measured, which is how this was caught before it
# shipped) a Claude session carrying these very instructions in its prompt. A
# --kill built on that would kill the agent instead of the lander. So the whole
# command line has to be a lander's (`is_lander`), and then the folder decides.
#
# macOS ships bash 3.2 (no `mapfile`; an empty "${array[@]}" is an error under
# `set -u`) and has neither /proc nor `tac`: keep this to what both platforms have.
find_landers() {
  local me pid uid args
  me="$(id -u)"
  ps -A -ww -o pid= -o uid= -o args= | while read -r pid uid args; do
    [[ "$uid" == "$me" ]] || continue
    is_lander "$args" || continue
    case "$(owner_of "$pid")" in
      ours) echo "$pid ours" ;;
      unknown) echo "$pid unknown" ;;
    esac
  done | sort -rn
}

# Is this command line, as `ps` joins it, a lander? Two shapes: the node process
# (`node [--flags] [<dir>/]scripts/pr-land.js …`), and the `sh -c` pnpm wraps it in.
# Nothing may come before the script but flags, so `node -e … scripts/pr-land.js`
# is not one; nor is it when a flag has node run something else (`--eval=…`).
# `ps` does not say where an argument ends, so a <dir> with spaces is only
# understood when it is this worktree's own.
is_lander() {
  [[ "$1" == *"$LANDER"* ]] || return 1
  local args="${1/"$ROOT/$LANDER"/$LANDER}"
  local node='([^ ]*/)?(node|nodejs)(( --[^ ]+)*) ([^ ]*/)?scripts/pr-land\.js'
  local process="^${node}( .*)?$"
  local wrapper="^([^ ]*/)?(sh|bash|dash) -c ${node}( [^;&|<>]*)?$"
  local flags
  if [[ "$args" =~ $process ]]; then flags="${BASH_REMATCH[3]}"
  elif [[ "$args" =~ $wrapper ]]; then flags="${BASH_REMATCH[5]}"
  else return 1
  fi
  local runs_something_else=' --(eval|print|interactive)[= ]'
  [[ ! "$flags " =~ $runs_something_else ]]
}

# ours | other | gone | unknown. A worktree nested in this one (.claude/worktrees/x
# in the main checkout) is `other`: git says which worktree a folder is in, the
# path prefix does not.
owner_of() {
  local cwd top
  if ! cwd="$(process_cwd "$1")"; then
    # One that ended since the list was read has no folder: Z until its parent collects
    # it, E on a Mac while it exits. A state that cannot be read is not one of them.
    kill -0 "$1" 2>/dev/null || { echo gone; return; }
    case "$(ps -o stat= -p "$1" 2>/dev/null)" in
      Z*|*E*) echo gone ;;
      *) echo unknown ;;
    esac
    return
  fi
  case "$cwd" in
    "$ROOT"|"$ROOT"/*) ;;
    *) echo other; return ;;
  esac
  if ! top="$(git -C "$cwd" rev-parse --show-toplevel 2>/dev/null)"; then echo unknown
  elif [[ "$top" == "$ROOT" ]]; then echo ours
  else echo other
  fi
}

process_cwd() {
  local lsof cwd
  if [[ -d /proc/self ]]; then
    readlink "/proc/$1/cwd" 2>/dev/null
    return
  fi
  # /usr/sbin is not in every agent's PATH.
  lsof="$(command -v lsof || echo /usr/sbin/lsof)"
  # In the C locale lsof escapes what is not ASCII (`\xc3\xb3`), and a backslash in
  # any: fixed to C so that `%b` always undoes it.
  cwd="$(LC_ALL=C "$lsof" -a -p "$1" -d cwd -Fn 2>/dev/null | sed -n 's/^n//p')" || true
  [[ "$cwd" == /* ]] || return 1
  printf '%b' "$cwd"
}

# Sets OURS and UNKNOWN, each a list of pids separated by newlines.
OURS=''
UNKNOWN=''
look_for_landers() {
  local found
  if ! found="$(find_landers)"; then
    echo "cannot read the process list, so cannot tell whether a lander is running for $ROOT" >&2
    exit "$CANNOT_TELL"
  fi
  OURS="$(awk '$2 == "ours" { print $1 }' <<<"$found")"
  UNKNOWN="$(awk '$2 == "unknown" { print $1 }' <<<"$found")"
}

show() { ps -ww -o pid=,etime=,args= -p "$(paste -sd, - <<<"$1")"; }

stop_on_unknown() {
  [[ -n "$UNKNOWN" ]] || return 0
  {
    echo "cannot tell whose these landers are, so they were left alone:"
    show "$UNKNOWN" || true
    echo "  find the folder of each (macOS: lsof -a -p <pid> -d cwd · Linux: readlink /proc/<pid>/cwd)"
  } >&2
  exit "$CANNOT_TELL"
}

case "${1:-}" in
  ''|--status|--kill|--attach)
    # Read once, and before anything else: an empty root would match every lander
    # on the machine.
    ROOT="$(git rev-parse --show-toplevel)"
    [[ -n "$ROOT" ]] || exit 1
    ;;
esac

case "${1:-}" in
  --help|-h) usage; exit 0 ;;

  --status)
    look_for_landers
    if [[ -n "$OURS" ]]; then
      echo "lander running for $ROOT:"
      show "$OURS"
      exit 0
    fi
    stop_on_unknown
    echo "no lander running for $ROOT"
    exit 1
    ;;

  --kill)
    look_for_landers
    if [[ -n "$OURS" ]]; then
      # TERM the child before its wrapper: the reverse order is what orphans it.
      for pid in $OURS; do
        kill "$pid" 2>/dev/null && echo "stopped $pid" || true
      done
      sleep 1
      look_for_landers
      if [[ -n "$OURS" ]]; then
        echo "still alive after TERM, sending KILL:" $OURS
        kill -9 $OURS 2>/dev/null || true
      fi
      stop_on_unknown
    else
      stop_on_unknown
      echo "no lander of this worktree to kill (other worktrees' landers left alone)"
    fi
    tmux kill-session -t "=$(session_name)" 2>/dev/null || true
    ;;

  --attach) exec tmux attach -t "=$(session_name)" ;;

  '')
    win="$(session_name)"

    look_for_landers
    if [[ -n "$OURS" ]]; then
      echo "a lander is already polling for $ROOT — not starting a second one." >&2
      echo "  watch it:  $0 --attach        stop it:  $0 --kill" >&2
      exit 1
    fi
    stop_on_unknown
    # A lander commits and pushes; a tree changing under it is how a run exits 40.
    if [[ -n "$(git status --porcelain)" ]]; then
      echo "working tree is dirty — commit first, then land." >&2
      git status --short >&2
      exit 1
    fi

    tmux has-session -t "=$win" 2>/dev/null || tmux new-session -d -s "$win" -c "$ROOT"
    # `-c` alone is not enough: a tmux server whose own directory was deleted (a
    # reaped worktree) starts panes there, and the lander dies on uv_cwd ENOENT.
    tmux new-window -t "=$win:" -c "$ROOT" \
      "cd $(printf '%q' "$ROOT") && pnpm pr:land; code=\$?; echo; echo \"=== pr:land exit \$code ===\"; \
       echo '0 merged · 10 CI red · 20 changes requested · 30 hand to a human · 40 preflight'; \
       echo '143 is SIGTERM — not an outcome. Read GitHub: gh pr view <n> --json state,mergedAt'; \
       sleep 100000"
    echo "landing in tmux session '$win' (cwd $ROOT)"
    echo "  watch:  $0 --attach"
    echo "  stop:   $0 --kill"
    echo "  state:  gh pr view <n> --json state,mergedAt   # never trust the log alone"
    ;;

  *) usage >&2; exit 2 ;;
esac
