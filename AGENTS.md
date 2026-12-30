# AGENTS.md — agent-skills

The autonomous delivery contract (`skills/ship-a-feature/SKILL.md`), the landing state
machine behind it (`scripts/pr-land.js`, with its decision table in `scripts/decide.js`),
and the parallel-batch layer on top: `skills/orchestrate`, `skills/advance-plans`,
`skills/review-ideas`, `skills/enhance-repo`, `skills/harvest`, `scripts/plans-map.js`, `scripts/agent-env.sh` and the fleet scripts
(`agent-capacity.js`, `agent-dispatch.sh`, `agent-reap.sh`, `pr-land-bg.sh`, `ideas-review-order.js`,
`enhance-measure.js`, `agent-auto-mode.js`), plus `hooks/guard-lander-kill.sh`. `README.md` explains the wiring and every
field of `.agents/land.config.json` and `.agents/orchestrate.config.json`.

## Edits propagate to consumers

Other projects consume this repo as a git submodule at `.agents/_shared/`, symlinking
its skills and scripts into place; some vendor a copy of
`pr-land.js` and `decide.js` instead. A change here reaches every consumer on its next
submodule bump, so treat each one as a change to all of them.

A `base/` section reaches every repo that carries its markers on the owner's next sync,
and is loaded into every session there. Keep each one short and free of project facts.

## Rules

- **Procedure only.** Every project fact (Direct paths, hard-stop list, base branch,
  whether an approving review is required, session names, worker counts) belongs in the
  consuming repo's `AGENTS.md`, `.agents/land.config.json` and
  `.agents/orchestrate.config.json`, which win where they differ. A skill names a fact
  by the config key that holds it, never by one repo's value. If an edit here would only
  make one repo happy, put that value in that repo's config instead.
- Defaults fail closed: an absent config means an empty hard-stop list and
  `requireApprovingReview: true`. Keep it that way.
- The scripts use Node built-ins only; there is no `package.json`. `agent-env.sh` needs
  git, jq and perl.
- **Scripts resolve the consuming repo from the working directory** (`git rev-parse
  --show-toplevel`), never from their own location: consumers reach them through a symlink
  into the submodule, where `__dirname` is the submodule.
- `managing-plans-lifecycle` moved to agent-plans. Don't re-add it here.

## Layout

- `skills/ship-a-feature/SKILL.md`: the single-task delivery contract.
- `skills/orchestrate/SKILL.md`: the leader contract for parallel worker sessions.
- `skills/advance-plans/SKILL.md`: builds the approved pool on top of `orchestrate`.
- `skills/review-ideas/SKILL.md`: verifies `ideas/` against the code and asks for yeses.
- `skills/enhance-repo/SKILL.md`: files evidence-backed enhancement plans into `ideas/`.
- `skills/harvest/SKILL.md`: files a sibling repo's verified gaps as plans in the target, with a ledger.
- `skills/decision-deck/SKILL.md`: brings decisions to the human as a claude.ai deck of cards (`page.html`, `example-card.json`) and reads the answers back.
- `skills/smooth-app/SKILL.md`, `scripts/smooth/`: smoothness passes on a React Native app (and `built-fast.md`, what they found, as rules `ship-a-feature` points to when a screen is built) — claims (`claim.js`), where people wait (`where.js`), measurement in turns on a fast and a slow phone, stopped when memory runs short (`measure.js`, `slow.js`, `film.js`, `ios.js`, `analyze.py`), a slow network and the requests per step (`network.js`), the verdict and the noise check (`compare.js`), one queue per computer (`turn.js`).
- `scripts/pr-land.js`, `scripts/decide.js`: the landing loop (run as `pnpm pr:land` in consumers).
- `scripts/plans-map.js`: the plans map generator and block validator (agent-plans v2 spec).
- `scripts/decisions-index.js`: the decisions index generator and block validator (agent-plans `maintaining-decisions`); `--for <base>` lists the decisions a diff touches, `--due` the rechecks due.
- `scripts/agent-env.sh`, `scripts/lib/agent-slots.sh`: per-worktree slot allocation.
- `scripts/agent-capacity.js`, `scripts/agent-dispatch.sh`, `scripts/pr-land-bg.sh`,
  `scripts/agent-reap.sh`: admit, launch, land and reap a worker.
- `scripts/lib/submodule-work.sh`: what a worktree's submodules hold that exists nowhere else;
  both scripts that delete worktrees refuse on it.
- `scripts/ideas-review-order.js`: `review-ideas`' queue.
- `scripts/enhance-measure.js`: `enhance-repo`'s evidence — churn, fixes, co-change, backlog, size.
- `scripts/agent-auto-mode.js`: installs a repo's `.agents/auto-mode.json` classifier policy.
- `scripts/prune-merged-worktrees.sh`: sweeps clean, landed worktrees (a tool, not a gate).
- `scripts/check-*.js`: CI checks consumers run (workflow input injection, skill symlinks,
  Functions loaded memory, Maestro scroll-then-tap); their per-repo values live in the
  consumer's `.agents/checks.config.json` (`scripts/lib/checks-config.js`). The YAML ones read
  through `scripts/lib/mini-yaml.js`, which must throw on what it does not understand.
- `hooks/guard-lander-kill.sh`: `PreToolUse` guard against pattern-wide lander kills.
- `templates/plans-map.yml`: the workflow consumers copy.
- `base/*.md`: the guidance several repos' `AGENTS.md` share, one section per file. A repo
  carries a copy between `<!-- base:NAME -->` markers; the rules are in `base/README.md`.
- `scripts/__tests__/*.test.mjs`: tests.
- `.claude-plugin/plugin.json`: plugin manifest, though this repo is no longer a plugin
  marketplace and its description still mentions the plans lifecycle.

## Tests

    node --test scripts/__tests__/*.test.mjs

## Plans

None here: the workspace exempts this repo from the plans rule, and its work is planned
in the projects that consume it.
