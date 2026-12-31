#!/usr/bin/env bash
# Reap one finished orchestrated worker: lander, slot, window, worktree, branch.
#
#   scripts/agent-reap.sh <name>              # refuses unless the worktree is clean and merged
#   options: --session <tmux-session> (default <project>-fleet) · --dry-run (print, run nothing)
#
# <name> is the worker's address, as given to agent-dispatch.sh: the worktree is
# <worktreesDir>/<name>. <project>/<worktreesDir> come from
# .agents/orchestrate.config.json, <base> from .agents/land.config.json.
#
# Why a script: git refuses a plain `git worktree remove` in any repo with a
# submodule, and by hand that refusal is what tempts `--force` — past exactly
# the uncommitted or unmerged work the checks below exist to catch. A
# leader on 2026-11-20 reaped a whole batch with `worktree remove --force`
# while the skill said never to. The checks only hold if nobody types the
# steps by hand, so they live here.
#
# Exit: 0 reaped (or nothing left to reap) · 1 usage/config error ·
#       2 refused: the worktree is dirty, its HEAD is not on origin/<base>, a
#         submodule holds unpushed commits or a stash, one of these cannot be read, or
#         pr-land-bg.sh could not tell whether a lander is still running there.
set -euo pipefail

# Consumers reach this file through a symlink into the .agents/_shared submodule;
# resolve it so the library is found next to the real file.
_self="$(readlink -f "${BASH_SOURCE[0]}" 2>/dev/null || echo "${BASH_SOURCE[0]}")"
SCRIPTS_DIR="$(cd "$(dirname "$_self")" && pwd)"
# shellcheck source=lib/submodule-work.sh
source "$SCRIPTS_DIR/lib/submodule-work.sh"

usage() { sed -n '2,5p' "$0" | sed 's/^# \{0,1\}//'; }

SESSION=""
DRY_RUN=0
POSITIONAL=()
while [[ $# -gt 0 ]]; do
  case "$1" in
    --session) SESSION="$2"; shift 2 ;;
    --dry-run) DRY_RUN=1; shift ;;
    -h|--help) usage; exit 0 ;;
    -*) echo "agent-reap: unknown option $1" >&2; usage >&2; exit 1 ;;
    *) POSITIONAL+=("$1"); shift ;;
  esac
done
[[ ${#POSITIONAL[@]} -eq 1 ]] || { usage >&2; exit 1; }
NAME="${POSITIONAL[0]}"
[[ "$NAME" =~ ^[a-z0-9][a-z0-9-]*$ ]] || { echo "agent-reap: name must be kebab-case, got '$NAME'" >&2; exit 1; }

MAIN_ROOT="$(cd "$(git rev-parse --git-common-dir)/.." && pwd)"
config_value() {
  local file="$MAIN_ROOT/.agents/$1" query="$2" fallback="$3" v=""
  if [[ -f "$file" ]] && command -v jq >/dev/null; then v="$(jq -r "$query // empty" "$file")"; fi
  echo "${v:-$fallback}"
}
PROJECT="$(config_value orchestrate.config.json .project "$(basename "$MAIN_ROOT")")"
WORKTREES_DIR="$(config_value orchestrate.config.json .worktreesDir .claude/worktrees)"
BASE="$(config_value land.config.json .baseBranch develop)"
SESSION="${SESSION:-$PROJECT-fleet}"
WORKTREE="$MAIN_ROOT/$WORKTREES_DIR/$NAME"

run() {
  if [[ $DRY_RUN -eq 1 ]]; then printf '+'; printf ' %q' "$@"; printf '\n'; else "$@"; fi
}

if [[ ! -d "$WORKTREE" ]]; then
  echo "agent-reap: no worktree at $WORKTREE; closing its window and pruning only"
  run tmux kill-window -t "$SESSION:$NAME" 2>/dev/null || true
  run git -C "$MAIN_ROOT" worktree prune
  exit 0
fi

BRANCH="$(git -C "$WORKTREE" rev-parse --abbrev-ref HEAD)"
HEAD_SHA="$(git -C "$WORKTREE" rev-parse HEAD)"

# The checks. All are read-only, and all run before anything is touched.
git -C "$MAIN_ROOT" fetch --quiet origin "$BASE"
# `--ignore-submodules=none`: with `submodule.<name>.ignore = all` in the config, a plain
# status calls a submodule with edits in it clean, and the `rm -rf` below takes them.
if ! DIRTY="$(git -C "$WORKTREE" status --porcelain --ignore-submodules=none)"; then
  echo "agent-reap: REFUSED — the status of $WORKTREE cannot be read; not guessing" >&2
  exit 2
fi
if [[ -n "$DIRTY" ]]; then
  echo "agent-reap: REFUSED — $WORKTREE has uncommitted changes:" >&2
  echo "$DIRTY" | head -20 >&2
  exit 2
fi
if ! git -C "$MAIN_ROOT" merge-base --is-ancestor "$HEAD_SHA" "origin/$BASE"; then
  echo "agent-reap: REFUSED — $BRANCH ($HEAD_SHA) is not on origin/$BASE; report it, don't reap it" >&2
  exit 2
fi
if ! UNPUSHED="$(submodule_unpushed_work "$WORKTREE")"; then
  echo "agent-reap: REFUSED — a submodule of $WORKTREE cannot be read; not guessing" >&2
  exit 2
fi
if [[ -n "$UNPUSHED" ]]; then
  echo "agent-reap: REFUSED — $WORKTREE has work that exists only inside a submodule:" >&2
  echo "$UNPUSHED" | head -20 >&2
  exit 2
fi

# The lander first: a lander still polling would see its tree vanish. `--kill` exits 0 both
# when it stopped one and when there was none. Anything else (3: it cannot tell whose a lander
# is) leaves open that one is running here, so nothing is deleted. The script beside this one,
# not the worktree's: that copy is as old as its branch, and may not run on this machine.
LANDER_EXIT=0
run bash -c 'cd "$1" && bash "$2" --kill' _ "$WORKTREE" "$SCRIPTS_DIR/pr-land-bg.sh" || LANDER_EXIT=$?
if [[ $LANDER_EXIT -ne 0 ]]; then
  echo "agent-reap: REFUSED — cannot tell whether a lander is still running in $WORKTREE (pr-land-bg.sh --kill: exit $LANDER_EXIT, its reason is above); nothing was deleted" >&2
  exit 2
fi
if [[ -f "$WORKTREE/scripts/agent-env.sh" ]]; then
  run bash -c 'cd "$1" && source scripts/agent-env.sh --clean' _ "$WORKTREE" || true
fi
run tmux kill-window -t "$SESSION:$NAME" 2>/dev/null || true
run rm -rf "$WORKTREE"
run git -C "$MAIN_ROOT" worktree prune
# -d, never -D: it refuses an unmerged branch, which the check above already ruled out.
if [[ "$BRANCH" != "HEAD" ]]; then
  run git -C "$MAIN_ROOT" branch -d "$BRANCH" || true
fi
echo "agent-reap: reaped $NAME ($BRANCH at ${HEAD_SHA:0:8}, on origin/$BASE)"
