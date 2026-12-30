#!/usr/bin/env bash
# What a worktree's submodules hold that exists nowhere else. Sourced by the scripts that
# delete worktrees (agent-reap.sh, prune-merged-worktrees.sh); never executed directly.

# Prints a line per unpushed commit, on a branch or checked out on none (as submodules usually
# are), and per stash in any submodule of <worktree>.
# Fails when a submodule cannot be read: the caller must keep the worktree then too.
#
# These live in the worktree's own git dir and go with it, and `git status` shows neither
# once the submodule is back on its recorded commit.
submodule_unpushed_work() {
  # shellcheck disable=SC2016 # $displaypath is for `submodule foreach` to expand
  git -C "$1" submodule --quiet foreach --recursive '
    git log --format="$displaypath: unpushed commit %h %s" HEAD --branches --not --remotes &&
    git stash list --format="$displaypath: %gd %gs"' 2>/dev/null
}
