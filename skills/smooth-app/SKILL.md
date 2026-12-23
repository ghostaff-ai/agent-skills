---
name: smooth-app
description: Make a part of a React Native app feel faster and smoother by measurement — play one flow on a production-style build, count late frames, freezes and memory, find the cause in the trace, fix the worst, measure again, and keep only what helps without changing what anyone sees. Coordinates with other people's agents through claims, so several can work at once. Use when asked to speed up the app, make a screen smoother, "va lento", "va a tirones", fix jank, stutter, dropped frames or memory pressure, or run a smoothness pass. Not for refactors (`improve-codebase-architecture`) nor for a defect with a known wrong result (`fix-bug`).
---

# Make a flow smoother

One pass takes **one flow** (`.agents/smooth.config.json`) and runs a loop:
**claim → measure → find the cause → fix one thing → measure → keep or drop → land → write it down.**

Two rules carry it:

- **No fix without a measured cause.** The wrap's stutter looked like animation
  code; the trace said 530 MB of oversized images in a 124 MB cache.
- **Nothing anyone sees changes.** A trade (an effect removed, a loading state
  that was not there, a photo at lower quality) is the owner's: list it in the
  flow's page under «To decide» and go on without it.

## 1. Claim, so two agents never do the same work

Several people's agents may run this at the same time, on different computers.
The claims are refs on `origin`, so all of them see them:

```bash
pnpm smooth:claim list               # who is on what
pnpm smooth:claim take tournament    # exit 3: held, pick another flow
```

- **A flow that is not in the config yet** goes in first (see «A new flow»), then
  you claim it: `take` refuses a name it does not know.
- **No claim, no work.** Exit 1 means it could not tell: stop, do not start.
- **A fix that edits a component other flows draw** (a card, an
  avatar, a list shell) also takes `component:<Name>` before the edit. Held? Fix something else
  in your flow first, and say so in the page if it is what is left.
- **Changing the tools or this skill** takes `component:SmoothTool` first, and a look at the
  open pull requests of agent-skills, where they live: claims are per repo, so they do not
  show somebody changing the tools from another one. Two agents once rewrote them the same night.
- A claim lasts 8 hours; `take` again renews it. Release it when you land or stop.
- Read the flow's page first (`pages` in the config is their folder): what was tried and did
  not help is there, so nobody tries it twice.

Which flow, when nobody named one: one with crashes or complaints behind it, then
the most used, then the one whose page is oldest or missing.

## 2. A device and a build that tell the truth

`commands.device` starts an emulator of your own and `commands.build` makes the
APK, both in `.agents/smooth.config.json`. What they must give, in any repo:

- **A release build** with test data and the JavaScript inside. `measure` refuses
  a dev client: its JavaScript is unoptimised. Anything that covers the screen by
  itself (tutorials, permission sheets) is off.
- **An emulator that draws with the computer's graphics card** (`-gpu host`).
  Software drawing makes every frame late and hides the real cause. The SDK's
  emulator 37.2.13 crashes doing it; 37.3.10 does not (2026-12-23).

Keep each build's APK: `before.apk` is needed again if a number looks wrong. The
tool signs in by itself, only on emulators, and wipes the app's data there when
somebody else was signed in.

**On a Mac**, when `commands.device` does not run there: start an emulator from
Android Studio (an `arm64-v8a` image, graphics «Hardware»), build for
`arm64-v8a`, and pass its serial from `adb devices` as `--device`. Nobody has run
this skill on a Mac yet: fix here whatever step does not hold.

One measurement at a time per computer, and no build running beside it. Measure
before and after one straight after the other: `compare` does not judge times
from a busy computer, because other sessions' work looks exactly like jank.

## 3. Measure

```bash
pnpm smooth:measure run tournament --device <serial> --apk before.apk --out <dir>/before
```

If the config has `commands.measure`, use it in place of `pnpm smooth:measure run`:
the app there needs its test server running, or locked, beside it.

Three plays from a fresh start, about 4 minutes, so run it in the background; a
table with the median per step (`--runs 1` is a quick look to find the cause;
`compare` refuses it as proof). Look at the screenshots in `run-1/` before
believing it: the right account, real content, nothing covering the screen. What each says:

| Column | Means | Usual cause when high |
|---|---|---|
| late frames, worst, frozen | the screen could not keep up | too much drawn or mounted at once |
| JS ms | how long a tap may wait | rendering what is not on screen, repeated work per row |
| MB, Java MB | the app nears the ceiling where Android kills it | big images, lists that are not virtualised |
| views | how much is mounted | hidden tabs, `.map()` over a growing list |

## 4. Find the cause

```bash
pnpm smooth:measure why <dir>/before/run-1 <step>
```

**The worst step** is the one
with the most frozen ms; with no freeze over 50 ms, the one with the most JS ms;
then memory. If nothing passes 50 ms frozen or 300 ms of JS, the flow is already
smooth: write its page and stop. In the longest frame, time **waiting** is not
solved by doing less work: look for what it waits on. Take the worst step and say
in one sentence what the time went on before opening an editor. Then check that
sentence against the code.

Causes seen so far, with their fix:

- **`<Svg>` as big as the screen**: each one is a bitmap of its own box, 9 MB full
  screen. Crop it to what it draws; a gradient goes in `backgroundImage`.
- **«Texture upload» thousands of times**: the image cache (about 124 MB) is over
  full. Fewer or smaller images on screen, nothing drawn behind a modal.
- **Neighbour pages drawn or animating while hidden**: `display: 'none'` until a
  touch begins, and pause the animation.
- **A list drawn with `.map()` in a `ScrollView`**: `FlatList` or `SectionList`.

## 5. Fix one thing, then judge it

One cause per build. Rebuild, measure to `<dir>/after`, and:

```bash
pnpm smooth:measure compare <dir>/before <dir>/after
```

`+` and `!` appear only when the three plays do not overlap and the move is big
enough to matter. **Keep the change only with a `+` where you aimed, and with
every `!` explained**: more JS while scrolling is what a virtualised list costs,
and is fine with no late frames and no blank rows (record the hardest fling you
can with `screenrecord` and look at the frames). Otherwise revert it and write
down that it did not work. Then compare
the screenshots of both runs, step by step: any difference a person could see
means it is not finished. A change to *when* something mounts needs a film too:
`screenrecord` the fastest taps and swipes right after opening, in both builds,
and look at the frames. Stills taken after each step never show a blank page.

**Stop** when the worst step is no longer worth it, or after two fixes in a row
that did not help. Do not spend a third.

## 6. Land and write it down

- Each kept fix has a test that fails without it (what is mounted, what is drawn),
  because the numbers do not run in CI.
- Land it the way this repo lands any other change.
- Update the flow's page, `<pages>/<flow>.md`, in the same push. One page per flow, so
  two agents never edit the same one: the before/after table, what was wrong in
  plain words, what was tried and dropped, what still costs most, «To decide».
  A pass that changed nothing writes the same page with one column of numbers and
  «What to fix first».
- `pnpm smooth:claim release <flow>` and every `component:` you took. Stop your
  device.
- Report the table in plain words. The emulator's numbers and films are the
  proof: do not ask anyone to try it on a phone or say how it feels.

## A new flow

Add it to `.agents/smooth.config.json`: what a person does, on data heavy enough
to hurt (say why), who signs in (`as`), the `waitFor` testID that shows the app
is ready, each step with one action (`launch` from closed, `tap` a
testID, `link`, `key`, `scroll` down n times) and the seconds to record. `pnpm smooth:measure check`
says whether it can be played.

Setting up a repo for the first time: README.md, «Smoothness passes».
