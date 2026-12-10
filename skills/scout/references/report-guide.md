# Report Guide

`report [session-id]`: write `report.md` in the session folder from [report-template.md](../assets/templates/report-template.md), readable by someone who did not run the session.

1. Resolve the session ([workspace-guide.md § Resolve a Session](workspace-guide.md#resolve-a-session)); read `session.json`, `charter.md`, `observations.md`.
2. Derive counts ([workspace-guide.md § Counts](workspace-guide.md#counts)).
3. Fill every template section; an empty section says so in one line (`No bugs found.`), never disappears.
   - **Confidence and Coverage:** the Session Summary's `Confidence:` and `Not covered:` lines, one row per area. A session with no Summary rates nothing and says `Not assessed: the session ended without a Session Summary`.
   - **Testing Notes:** a narrative per phase, from the phase-transition notes, or from entry order when the session logged none: what was explored, what was found, why the session moved on. Synthesise; never paste entries.
   - **Bugs:** one row per BUG entry, the oracle taken from its `Expected:`; the details block copies each full entry's Steps, Expected, Actual, Reproduced, Evidence, Environment, Investigation, Workaround.
   - **Usability:** CANDIDATE and OBSERVATION entries about confusing flows, missing feedback, accessibility.
   - **Documentation Discrepancies:** entries whose oracle is Claims and whose Actual differs, bug or not.
   - **Automation Tool Findings:** `Signal: tool` entries.
   - **Obstacles:** `Issue` entries with their minutes.
   - **Charter Ideas:** `Idea` entries as written; plan queues them.
   - **Time Breakdown:** investigation from the timestamps between each `Investigating:` note and its `Returning to charter` note; setup and overhead from the session start to the first Test, Bug or Flow entry, plus the minutes of `Issue` entries logged after it and outside an investigation, so no minute counts twice; the rest split between charter and opportunity in the ratio of the Focus tags.
4. Print: report path, bugs by tier, CANDIDATE count, confidence per area, next step `review`.

Aborted session: report what exists; `end_time` null → "session recorded no end time".
