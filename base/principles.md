Lessons several repos paid for, each recorded as a decision there. They hold in any repo:

- **A rule holds only if something fails when it is broken.** When a decision or an incident gives a rule, add the test, lint or check that makes breaking it fail; prose alone drifts.
- **Guards fail closed.** A check that cannot find its input, a health probe that errors, an approval that times out: each answers "no", never "skipped" or "fine". A checker that says clean while the problem stands is worse than a noisy one.
- **One source per fact.** When two copies must exist (a mirrored list, a rule in code and in a config), a test compares them; separate tests for each copy let them drift.
- **Observe, don't infer.** Read state from the system that holds it, and say when. A green suite against a stub proves the stub; a real dependency gets a check against the real thing.
- **Non-production never reaches a real person.** Mail, push and messages from dev or beta are blocked by a check keyed on something environments never share.
- **Identifiers are permanent.** An id, slug or link once assigned, printed or shared is never reused or moved; when unsure whether two records are one, keep two.
- **Loops that spend need a stop and a pulse.** A background or paid loop stops itself after unproductive rounds, and shows it is alive; a silent crash looks like a quiet idle.
- **Amend the rule, not the margin.** When a decision changes, rewrite its rule; a note on top is what the next reader skips.
