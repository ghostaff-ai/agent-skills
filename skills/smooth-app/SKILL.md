---
name: smooth-app
description: Make a part of a React Native app feel faster and smoother by measurement — play one flow on a production-style build, count the wait, late frames, freezes and memory (Android) or processor time and freezes (iOS Simulator), find the cause in the trace, fix the worst, measure again in turns with the build before, and keep only what helps without changing what anyone sees. Coordinates with other people's agents through claims, so several can work at once. Use when asked to speed up the app, make a screen smoother, "va lento", "va a tirones", fix jank, stutter, dropped frames or memory pressure, or run a smoothness pass. Not for refactors (`improve-codebase-architecture`) nor for a defect with a known wrong result (`fix-bug`).
---

# Make a flow smoother

One pass takes **one flow** (in `.agents/smooth.config.json`, or a file of its own in
`.agents/smooth/`) and runs a loop:
**pick → claim → measure → find the cause → fix one thing → measure → keep or drop → land → write it down → check it on people's phones.**

Two rules carry it:

- **No fix without a measured cause.** The wrap's stutter looked like animation
  code; the trace said 530 MB of oversized images in a 124 MB cache.
- **Nothing anyone sees changes.** A trade (an effect removed, a loading state
  that was not there, a photo at lower quality) is the owner's: list it in the
  flow's page under «To decide» and go on without it.

Every command below is the repo's own: `.agents/smooth.config.json` names them, and
README.md, «Smoothness passes», says what each key holds.

## 1. Pick what makes people wait, then look before you commit to it

When nobody named a flow, the phones of the people who use the app name it:

```bash
pnpm smooth:where                    # each screen: openings, people, how long its content took
```

It reads whatever the repo's `where.command` reads. Take the slowest screen that many
people open. «content» starts once the screen is drawn, so a screen that is heavy to
draw reads quick there: believe «tap» where it has numbers, and where it has none let
the quick look below decide. (An app that counts its waits in steps gets «waited» and
«slow» as shares of the openings: take the screen with the most slow waits.) A screen
that is not in the table does not report its
wait: that is something to add to the screen, not a quick screen. Crashes or
complaints go before any table.

**Exit 2 means the repo has no `where.command`**: nothing there records how long
screens make people wait. Then: a flow with crashes or complaints behind it, then the
most used, then the one whose page is oldest or missing. Say in the page that the
pick had no waits behind it.

**Then one quick look, before a pass or an agent is spent on it**, two minutes:
`smooth:measure run <flow> … --apk <build> --runs 1`. Nothing over 50 ms frozen, 300 ms of
JavaScript or 300 ms of wait, and the flow is already quick: write its page with that
one column and take the next. Two whole passes once ended with nothing changed.

**Read the code of the slow step before the trace**, ten minutes (the flow's `code`
says where). Most of what the first passes fixed could be seen there: a list drawn
whole (`.map()` in a `ScrollView`), cards drawn again when nothing in them changed,
something moving where nobody sees it, a closed modal that works. The causes are in
§5. What you find is a suspect: the trace still has to confirm it.

## 2. Claim, so two agents never do the same work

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

## 3. A device and a build that tell the truth

`commands.device` starts an emulator of your own and `commands.build` makes the
APK. What they must give, in any repo:

- **A release build** with test data and the JavaScript inside. `measure` refuses
  a dev client: its JavaScript is unoptimised. Anything that covers the screen by
  itself (tutorials, permission sheets) is off.
- **An emulator that draws with the computer's graphics card** (`-gpu host`).
  Software drawing makes every frame late and hides the real cause. The SDK's
  emulator 37.2.13 crashes doing it; 37.3.10 does not (2026-12-23).
- **An emulator image without Google Play** (`google_apis`, not `google_apis_playstore`):
  the tools ask the app to clean its memory up before reading it, and slow the
  phone down, and both need `su`. They stop with that message when it is missing.

`-gpu host` needs a desktop somebody is signed in to. With nobody there the emulator
waits and its log says «Failed to open display». Give it an invisible one, and `kill`
it with the emulator when you finish:

```bash
echo 'xwayland force' > <dir>/sway.conf
WLR_BACKENDS=headless WLR_LIBINPUT_NO_DEVICES=1 sway --unsupported-gpu -c <dir>/sway.conf &
export DISPLAY=:1        # the new one in /tmp/.X11-unix; `glxinfo -B` names the card, never llvmpipe
```

It needs `XDG_RUNTIME_DIR=/run/user/$(id -u)`, which a shell with no desktop lacks. On a
computer with two cards it takes the one built into the processor, and the emulator crashes
as the app opens: name the other with `WLR_RENDER_DRM_DEVICE=/dev/dri/renderD<n>` and check
`glxinfo -B` again.

Keep each build's APK: `before.apk` is needed again for every later measurement. The
tool signs in by itself, only on emulators, and wipes the app's data there when
somebody else was signed in. A real phone is refused: its session may be its owner's.
A device never used before covers the app with Google's «Location Accuracy» prompt;
the tool accepts it and signs in again.

**After the first build, one whose native side is the same is only its JavaScript**,
under a minute, where the config has `commands.buildJs` (it takes the new APK and the
one to put the JavaScript in, and refuses a base with another native side). Without
that key every build is a whole one.

**A change that lives in `app.json` alone** (an option of how the JavaScript is built, say)
is not seen by Gradle: the next whole build carries the old JavaScript, byte for byte. Delete
`android/app/build/generated/assets/createBundleReleaseJsAndAssets` first, and check that
the two APKs' `assets/index.android.bundle` differ before measuring one against the other.

**On a Mac**, when `commands.device` does not run there: use an iOS Simulator (below),
or start an emulator from Android Studio (an `arm64-v8a` image, graphics «Hardware»),
build for `arm64-v8a`, and pass its serial from `adb devices` as `--device`. Nobody has
run that emulator on a Mac yet: fix here whatever step does not hold.

**A measurement runs alone on its computer**: other sessions' work looks exactly
like jank. `smooth:measure` waits for its turn by itself, in one queue for every repo
on the computer; your test suites, typechecks and builds go through the same queue,
the leader's too:

```bash
pnpm smooth:turn work -- <the repo's typecheck, tests or build>
pnpm smooth:turn measure -- <anything else that must run alone>
```

The queue counts turns, not memory, and memory is what closes a computer: twice on
2026-12-29, first at a boot beside another session's render, then when one measurement's
test servers grew to 12.5 GB (85 processes) after its emulator had booted with room to
spare; the first time the kernel closed the desktop and every repo's databases. So:

- **Say what you are about to start** (a display, an emulator, a server), and stop exactly
  those when you finish or fail, by their process ids: never another session's.
- **Look at `MemAvailable` in `/proc/meminfo` before booting**: an emulator with its test
  server takes 6 to 8 GB.
- **The tool looks again before every play** and stops itself under the floor
  (`memory.floorMb` in the config, 4 GB when it says nothing): its own trace, proxy and
  driver, nothing of yours. What you started is then yours to stop; find what grew
  (`ps -eo rss,args --sort=-rss | head`) before measuring again.
- **`commands.server` starts only what the app needs to be measured**: the servers, with
  the data in them. Not a test suite beside them, not a watcher, not a second app.

A script of your own that taps by position checks first who is signed in and which
screen is up: one spent seven minutes tapping in another agent's data.

### No Android here: an iOS Simulator

It measures how long the app works, how long it cannot answer a tap, and memory.
It **cannot** count late frames (Instruments does not support that on a
Simulator), so a fix whose only gain is a smoother scroll needs Android.

It needs `ios.install` in the config: the repo's command that puts the app, with one
checkout's JavaScript in it, on a Simulator. `commands.iosBuild` makes the one native
Release build that serves every version you compare, and `commands.iosBundle` each
version's JavaScript. Use a Simulator of your own, in the language the repo's sign-in
flow expects. Then `--app <dir with the .app> --js <dir with the JavaScript>` in place
of `--apk`, or `--app … --before <js dir> --after <js dir>`.

This part was written on one repo's Mac and has been made to read its paths and the
app's name from the config since, with no Mac to run it on: **the first pass on a Mac
runs it once on a flow already measured, and fixes here what does not hold**, before
believing its numbers. A Simulator plays
`link` and `KEYCODE_BACK` (a finger from the left edge, or what the step says under `ios`),
and cannot play `launch` or another `key` yet.

## 4. Measure

Is this computer quiet enough to judge anything today? One build against itself:

```bash
pnpm smooth:measure noise <flow> --device <serial> --apk <dir>/before.apk --out <dir>/noise
```

It plays the same build as «first» and «second», in turns, and says per column whether
this computer showed a change where there was none. **A column it calls NOT QUIET is
not judged here today**: stop what else runs on the computer and check again, or judge
by the other columns. Once per sitting and per flow; keep it in `<dir>/noise`, beside
the measurements, where `compare` finds it.

Before the first fix, the flow as it is:

```bash
pnpm smooth:measure run <flow> --device <serial> --apk <dir>/before.apk --out <dir>/before
```

If the config has `commands.server`, put it in front of every `pnpm smooth:measure run`,
`noise` and `film`: the app there needs its test server running, or locked, beside it.
(An older config has `commands.measure` instead, which stands for `pnpm smooth:measure run`
alone.)

**Five plays from a fresh start at each speed**, so run it in the background: a
flow of a dozen steps takes over twenty minutes, and two builds in turns twice
that. A table with the median per step.
`--runs 1` is a quick look to find the cause, and `compare` refuses it as proof;
`--speeds fast` plays one speed. Look at the screenshots in `fast-1/` before believing
it: the right account, real content, nothing covering the screen. What each says:

| Column | Means | Usual cause when high |
|---|---|---|
| wait ms | what the person waited: from the tap until the content is on screen. «–» when the step opens no screen that says it is ready, or the config has no `ready.match` | its data arrives late, or too much is drawn before it shows |
| late frames, worst, frozen | the screen could not keep up | too much drawn or mounted at once |
| screen wait | late frames' wait for the screen to take them; in no other column, and never judged: an emulator goes in and out of it with one build | on a real phone, too much drawn |
| JS ms | how long a tap may wait | rendering what is not on screen, repeated work per row |
| MB, Java MB | the app nears the ceiling where Android kills it, read after a forced clean-up | big images, lists that are not virtualised |
| views | how much is mounted | hidden tabs, `.map()` over a growing list |
| requests, net KB | what the step asked its server for, and the bytes both ways; only where the config has `network` | reads one after another, the same read made twice, a whole list read to show its top |

On a Simulator:

| Column | Means |
|---|---|
| main ms, JS ms | how long each thread worked during the step |
| main stuck, JS stuck | the longest it went without a rest: a tap waits behind that |

**Every flow is played on a fast phone and on a slow one**, by itself: a step's second
row, «(slow)», is the same step with the app on about a quarter of the processor. The
computer is quicker than any phone, so its own row alone flatters every change. Two
speeds and no third: a change that helps at both ends does not break in the middle,
and each speed costs its own minutes. The slow one is an old phone more or less,
never one model: compare it with itself. A Simulator has only the fast one.

**Where the config has `network`, a third row, «(slow network)»**: the phone at full
speed and every answer from the server late, at the delay and the speed the config
gives. The test server is on this computer and answers at once, so without this row an
app whose waits are round trips reads quick on every emulator, and a fix that saves a
request shows no gain. Its «wait ms» is the number to read; like the slow phone, it is
one made-up network, compared only with itself. «requests» and «net KB» are counted on
every row, and they are the cause to look for when that wait is long: each request one
after another costs a round trip. Only what goes through `reversePorts` is slowed and
counted: a request to anywhere else is not in it. `--speeds network` plays that row alone.
A slow-network step lasts until the wire has been quiet for a second (30 more at most),
so its frames and JavaScript are counted over a longer stretch than the other rows': one
more reason to compare it only with itself. A «–» under «wait ms» there means the screen
showed what the app had kept and waited for nothing: read «net KB» for what it then
fetched behind it. And what an app keeps on the device (photos, a cache) outlives a
fresh start, so the first play of a sitting downloads what the others find kept.

## 5. Find the cause

```bash
pnpm smooth:measure why <dir>/before/fast-1 <step>     # or slow-1
```

**The worst step** is the one with the longest wait, the «(slow network)» rows included
(there, count its requests in the code before opening a trace: the time is spent
waiting, not working); with no wait over 300 ms, the
one with the most frozen ms; with no freeze over 50 ms, the one with the most JS ms;
then memory. If nothing passes 300 ms of wait, 50 ms frozen or 300 ms of JS, the flow
is already smooth: write its page and stop. In the longest frame, time **waiting** is not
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
- **Coming back to a tab costs as much as opening it**: the focus reads the same
  data again as new objects, and every mounted card draws again. Keep the old
  object when nothing in it changed, and `memo` the card.
- **`updateClippedSubviews` on the main thread**: React Native walks every mounted
  view of a scroll view each time something mounts. Mount fewer
  (`initialNumToRender`, `windowSize`).
- **A list drawn with `.map()` in a `ScrollView`**: `FlatList` or `SectionList`.
- **A list that draws every mounted row again** each time it mounts one more, a page
  arrives or a key is typed: `memo` rows, with props that hold still.
- **Something that moves forever where nobody sees it** (`withRepeat(…, -1)`): it
  draws 60 frames a second from below the fold. Stop it off screen. No step shows
  it; five seconds of touching nothing do: `adb shell dumpsys gfxinfo <package> reset`,
  wait, and read «Total frames rendered» in `adb shell dumpsys gfxinfo <package>`.
  A flow over such a screen says `"neverRests": true`: Android cannot read a screen
  that never stops, so the tool learns where its taps go with the animations off.
- **A closed modal that works all along**: it is mounted, so its sums run on every
  snapshot. Work them out once it has been opened.
- **A long wait on the slow network only**: reads that wait for each other (ask for
  them together, or keep what the second one needs), a read made again for what is
  already on the device, more rows read than are shown.

## 6. Fix one thing, then judge it

One cause per build, and **report only numbers from the code you commit**: a figure
from a build with one more change in it is not this fix's. Rebuild (`commands.buildJs`
when only JavaScript changed), and play both builds **in turns, in one command**:

```bash
pnpm smooth:measure run <flow> --device <serial> --before <dir>/before.apk --after <dir>/after.apk --out <dir>/fix-1
```

Before, after, before, after…, five plays of each at each speed, in one turn of the
computer: whatever else happens on it meanwhile falls on both. It leaves
`<dir>/fix-1/before` and `…/after` and prints the verdict, which
`pnpm smooth:measure compare <dir>/fix-1/before <dir>/fix-1/after --noise <dir>/noise`
prints again. Measuring «before» in the morning and «after» in the evening is not this:
`compare` says so when the two were not played in turns.

`+` and `!` appear only when the five plays of one do not overlap the five of the other
**and** the move is big enough to matter; a column the noise check found NOT QUIET gets
`?`, and a move no bigger than the one the build made against itself gets no mark. (A
measurement of three plays, from before five were asked for, still compares with
`--runs 3`, and the verdict says what that is worth: one number in ten parts by chance.)

The `+` to look for first is «wait ms»: it is the only column a person feels as such.
**Keep the change only with a `+` where you aimed, and with every `!` explained**:
more JS while scrolling is what a virtualised list costs, and is fine with no late
frames and no blank rows. Otherwise revert it and write down that it did not work.
Then compare the screenshots of both runs, step by step: any difference a person
could see means it is not finished.

**A gain on the fast phone that costs something on the slow one is not kept.** And a change
to *when* something mounts or loads needs its film, in both builds:

```bash
pnpm smooth:measure film <flow> --device <serial> --apk <dir>/after.apk --out <dir>/film-after [--step <step>]
```

It opens the screen and scrolls hard at once, at both speeds, and says for how long the page
was blank. No number and no still shows that. One screen with its lower part mounted later went
from 0.22 to 0.10 s to open, with nothing lost in the table; on the slow phone that scroll found
up to a second of blank page, and the change was dropped. (`film.top` and `film.bottom` in the
config say where the app's own bars end, when the default misses them.)

Two things a faster screen breaks without any number or screenshot saying so:

- **`memo` freezes text worked out from the clock.** «Today», «3 days ago» were right
  only because the row kept being drawn again. Work the text out outside and pass
  it as a string, with a test that moves the clock a day.
  React Compiler does the same to the whole app at once: it keeps what a call gave for as
  long as its arguments are the same, and the clock is not an argument.
- **A quicker tab change loses to a finger.** A fling 50 ms after tapping a tab can
  send a pager back while the tab stays lit. Try it a dozen times on both builds.

**Stop** when the worst step is no longer worth it, or after two fixes in a row
that did not help. Do not spend a third.

## 7. Land and write it down

- Each kept fix has a test that fails without it (what is mounted, what is drawn),
  because the numbers do not run in CI. See it fail with the fix taken out: twice in
  one batch a new test passed either way.
- Land it the way this repo lands any other change.
- Update the flow's page, `<pages>/<flow>.md`, in the same push. One page per flow, so
  two agents never edit the same one: the before/after table, what was wrong in
  plain words, what was tried and dropped, what still costs most, «To decide».
  A pass that changed nothing writes the same page with one column of numbers and
  «What to fix first».
- A cause that is not in [built-fast.md](built-fast.md) yet, or a fix that did not help, also
  goes there, in one or two lines with its numbers and no name from this app: it is what
  whoever builds the next screen reads, in every repo. It lives in agent-skills, so that
  line is a pull request there, under `component:SmoothTool`.
- `pnpm smooth:claim release <flow>` and every `component:` you took. Stop your
  device.
- Report the table in plain words. The emulator's or Simulator's numbers and films
  are the proof: do not ask anyone to try it on a phone or say how it feels.

## 8. After the release, see whether people got it

The emulator proves the fix, people's phones prove it arrived. Where the repo has a
`where.command`, once some days of people are on the new version, the same table with
the version before beside it:

```bash
pnpm smooth:where --before 0.47 --after 0.48
```

Write the flow's row in its page under «On people's phones», with both versions and how
many people. No better there: say so in the page, and look first at whether the emulator's
data was heavier than theirs. Whoever did the pass owes this check; if the release comes
after your session, leave it in the page under «To check after the release».

## Several agents at once

One leader, one flow per agent, one branch each, one joint PR.

- **The device is the limit, not the agents.** With one emulator, five agents waited 10
  to 30 minutes per measurement, over half their time, and five plays in turns take
  longer than three did. Two or three per device is enough. While one waits, it writes
  tests and its page.
- **No agent for a flow without its quick look** (§1), done by the leader, and one
  noise check (§4) before anybody's numbers are believed.
- The leader names each agent's flow, files and claims, and what it must not touch; gives
  everybody one `before.apk`; and keeps one notes file they all append to and reread
  before measuring: a trap found by one (a prompt, an empty fixture) hits the rest.
- Data two flows share is filled before anybody measures, never halfway.
- **The leader reads every diff** and asks what the old redraws were keeping right. That
  is where a frozen «Today» was found; every agent's own tests were green.
- A keep-or-drop rule for a doubtful gain is written down before its numbers are read.
- The joint branch runs the whole suite and the flows once more before the PR. Report
  that run's numbers: in one joint pass a gain did not show up again.
- A defect met on the way is not this pass's: it gets its own fix or its own plan.

## A new flow

Add it to `.agents/smooth.config.json` under `flows`, or as `.agents/smooth/<flow>.json`
(a file per flow, so two passes never edit the same one; a repo uses either or both, a
name only once): what a person does, on data heavy enough to hurt (say why), who signs
in (`as`), the `waitFor` testID that shows the app is ready, each step with one action
(`launch` from closed, `tap` a testID, `link`, `key`, `scroll` down n times (up when n
is negative), `swipe` a rail `{ "on": testID, "times": n }`) and the seconds to record.
`"neverRests": true` for a screen with something always moving. An app that waits for
a server gets `network` in the config once, for every flow. `pnpm smooth:measure check`
says whether it can be played.

Setting up a repo for the first time: README.md, «Smoothness passes».
