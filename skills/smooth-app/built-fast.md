# Built fast the first time

Rules for whoever builds or changes a screen, a list or a read in an app that has
`.agents/smooth.config.json`. Each is a cause a `smooth-app` pass measured, with what it cost
there, on one emulator or one database. A pass that finds a new cause, or a fix that did not
help, adds its line here (SKILL.md §7), and keeps the page this short.

## Lists

- **A list that can grow is virtualised** (`FlatList`, `SectionList`), never `.map()` in a
  `ScrollView`. Two lists of 93 rows drawn whole: opening took 1.75 s of JavaScript, 5,397 views
  and 470 MB; virtualised, 1.21 s, 3,269 and 394 MB. Scrolling then costs JavaScript (0.04 to
  0.31 s), as rows are drawn when they arrive: fine with no late frame and no blank row on film.
- **Rows hold still**: `memo`, and props that keep their identity (no handler, array, `extraData`
  or separator component made anew on each render; data read again that says the same keeps its
  object). Else every mounted row draws again on each page, key or tab change: ten swipes down a
  list cost 3,057 ms of JavaScript, 827 after; a reply arriving in 30 pieces drew 343–600
  messages, 14–23 after; coming back to a tab, 202 ms, 82 after.
- **Mount what is near, not what exists.** A rail with ten cards mounted and two on screen:
  opening froze 174 ms, 319 MB after swiping; three mounted and two screens ahead, 62 ms and 198 MB.
- **Text worked out from the clock («Today», «3 days ago») goes in as a string**, with a test that
  moves the clock a day. A memoised row froze it: it was right only because rows kept redrawing.

## What nobody sees

- **Nothing moves forever off screen.** Badges floating below the fold (`withRepeat(…, -1)`) drew
  333 frames in 5 s of touching nothing, 690 ms of processor; resting when scrolled out, 1 and 60.
- **A closed modal does no work.** One worked out its sums on every snapshot while closed: 20 ms
  at one size of data, and at twice that the screen behind it never opened. Work it out on opening.
- **A tab nobody opened yet does not draw its whole list**, and the front tab mounts first, the
  others one by one with no pause: opening's longest freeze went from 0.17 to 0.10 s.
- **A pager goes to the page that was tapped even if a touch stops it on the way.** A fling 50 ms
  after the tap left the chip on one page over the rows of another, 4 tries of 16.
- **A list of cards with photos sets `windowSize`.** The default keeps ten screens each way,
  so a feed of 50 kept every card and its photo: 528 MB after scrolling, 629 views. Two screens
  each way (`windowSize={5}`): 423 MB and 341, same pixels, no blank stretch on film.

## Images

- **Ask for an image at the size it is drawn.** Oversized images once put 530 MB through a
  124 MB cache, and the stutter was that, not the animation. It saves the download and the cache,
  not what the app holds: with `expo-image` on Android a feed asking for 1080 px copies held
  what it held with 1600 px files (445 MB, 593 MB by the last tab). An
  `<Svg>` as big as the screen is a 9 MB bitmap: crop it to what it draws.
- **An image's link stays the same while it is the same image.** A new signed link per showing is
  a new address to every cache: scrolling back past 8 photos downloaded 3.5 MB again, then nothing.

## Reads

- **A screen shows what it had and refreshes underneath**, never empty first. A screen's later
  visits: 133–201 ms to content, 18–51 after. A launch that waited to renew a session it already
  kept: 1,602 ms, 121 opening from what the device has.
- **Reads do not wait for each other in a row** unless one needs the other's answer, and then the
  answer is remembered. Each round trip was 75–170 ms: a chat's first message, 424 ms to 257.
- **Ask for what changed, not the page again**: opening a chat asked for 900 messages and each
  send for 1,800; 380 and 240 after.
- **A database row policy calls no function per row**, and a list asks for no column no screen
  draws. 300 rows through four functions each: 181 ms, 5 with one lookup per query. A list with
  an unused column that read every message: 2,276 ms, 99.
- **A screen reports how long people waited for its content** (what the repo's `where.command`
  reads). One that does not is missing from the table the next pass picks from.

## Tried, and it did not help: don't bother

- **Mounting the lower part of a screen later.** It opened in half the time (217 to 101 ms), and a
  hard scroll on a slow phone found a blank page for up to 1.2 s. The same for a pause between
  tabs (400 ms): two quick swipes slid in an empty tab for half a second.
- **Mounting tabs in turn when the front tab is the heavy one**: nothing; fix its list.
- **`memo` on the sections of a screen that is not a list** (20–35 ms a step, more memory),
  **`removeClippedSubviews` on a screen's scroll view on iOS** (no difference), **stopping a light
  screen from redrawing on a tab change** (41 to 36 ms, inside the noise).
- **A smaller first page of a chat** (40 messages, not 300): on a slow network scrolling up stopped.
- **Mounting the first screen behind an intro video.** The video sets the wait, so only what the
  screen cost after it could be won: tap to screen 5.32 to 5.19 s, 6.52 to 6.28 on a slow phone,
  both inside the noise. And the screen's views going up held the video: filmed on the slow
  phone it stood still up to 0.18 s in four openings of nine, never over 0.12 before. What it
  did win there: the screen was complete 0.65 s sooner after the video. Film the video, not
  only the screen, and find a mount that does not hold the main thread before trying again.
- **React Compiler over an app whose text reads the clock.** Faster twice running (opening a
  screen, 0.40 to 0.29 s of JavaScript; its tab changes 50 to 150 ms shorter), and «in 45 min»
  stayed on screen ten minutes later, in about 20 places. It also left 204 of 1,257 components
  as they were, the heavy screens among them, and the tests never ran compiled code. First the
  clock text goes in as a string, and the tests run what the build runs.
