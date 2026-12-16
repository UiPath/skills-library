# Heuristics Guide

What to try next. A toolkit drawn on per phase, never a checklist to complete.

## SFDIPOT

| Dimension | Ask | Phase |
|---|---|---|
| Structure | Controls on screen; navigation (menus, tabs, sidebar, back); hidden, collapsed, scrolled-off elements; things that look interactive but are not; anything `app-model.md` lacks | reconnaissance |
| Function | Core actions (create, read, update, delete, search, filter); undo and cancel paths; valid, invalid, empty input; shortcuts, context menus; feedback (spinners, messages); same action twice | reconnaissance, happy_paths |
| Data | Types (text, numbers, dates, currency, files); min and max; paste vs type; number and date formats; special characters; Unicode; validation on input vs on submit; accuracy of error messages | variations |
| Interfaces | Open, save-as, import and export dialogs; copy and paste within the application; drag-drop between its windows; print preview; actions that hand off to another application | happy_paths, variations |
| Platform | Resize, minimise, maximise, restore; behaviour at the current DPI and scaling; focus loss and return; mouse wheel vs scrollbar; Tab, Enter, Escape, arrows | stress |
| Operations | Main journey end to end; alternative paths; interrupt and resume; going back mid-flow; long operations and cancel; recovery after an error; step dependencies | happy_paths |
| Time | Persistence across close and reopen; idle timeouts; auto-save; behaviour as data grows; refresh when data changes; concurrent windows | stress |

Interfaces reach past the application, so they stay inside the session's limits: a file the application saves or exports goes into `<SESSION_DIR>/scratch/`, copied to `evidence/` when an entry cites it; print stops at the preview. An action that hands off to another application opens a window the session may not close, so it is a step that needs confirmation unless `safety.allowed_effects` lists it: check that the action is offered, and go no further. A listed hand-off is verified from a fresh window and tab list, nothing it opened is touched, and it is listed as left open.

## Boundaries

| Kind | Values |
|---|---|
| Empty | empty, spaces only |
| Minimal | one character, `1` |
| Maximal | max length, very large number, large file |
| Zero, negative | `0`, `0.0`, `-0`, `-1`, negative where positive expected |
| Special characters | `' " < > & \ / % @ # $ ! ? ; : ( ) { } [ ]` |
| Unicode | emoji, CJK, diacritics, right-to-left text |
| Whitespace | leading, trailing, tabs, newlines, repeated spaces |
| Format | wrong date format, letters in a number field, mixed case |
| Length | one under, at, one over the limit |
| Quantity | zero items, one item, many (100+), at the limit and limit + 1 |

## Consistency

- **Similar features:** same validation, messages, hover and click feedback, sorting and filtering?
- **Documentation:** labels, help text and shortcuts match `sources.documentation`?
- **Platform conventions:** Ctrl+C/V/Z, dialog button order, tab order, context menu items.
- **Error messages:** accurate, specific, actionable, in the right place (inline, dialog, toast)?
- **Repetition:** same result on first and repeated use, and after the data changes.

## Techniques

| Technique | How | Phase |
|---|---|---|
| CRUD walk | For each object `app-model.md` lists (order, contact, document): create it, find it in every view that shows it (list, detail, search, export), edit each field, delete it and confirm it is gone everywhere; delete one that others refer to. Only on records the session created | happy_paths, variations |
| Follow the data | Enter one marker value, e.g. `ZZ-Țestă-🙂-<b>x</b>-'0042`, then find it wherever the application shows, sorts, searches or exports it: unchanged, escaped, not truncated | variations |
| State and transitions | Name the states of a key object (draft, saved, submitted, closed); take each valid transition once, then invalid ones: step 3 before step 1, back mid-flow, editing in a second window what the first one changed | variations, stress |
| Undo and recover | Change, undo, check the full restore including totals and dependent fields; redo; undo after saving and after navigating away; cancel at each step of a wizard | variations |
| Never and always | Name what must never happen (typed data lost, a record duplicated by a double submit) and what must always happen (a prompt before discarding changes); try to break each | stress |
| Count and position | Totals, counters, badges and "n items" labels match the list; first, middle and last items behave alike; insert and delete at the start, middle and end | variations |
| Some, none, all | Select none, one and all in lists, filters and checkbox groups; run each bulk action on each | variations |
| Challenge the UI | Visible but disabled elements, keyboard on mouse-only controls, tooltip and label accuracy, resize during an operation | stress |
| Stress the edges | Scroll boundaries, partly visible elements, rapid clicks, elements that disappear mid-operation, very long text | stress |
| Vary one variable | List the obvious variables (inputs) and the subtle ones (step order, earlier actions, data age, sort order, window size, typing vs pasting); change one, hold the rest | any; the default when nothing else fits |

## Tours

A tour is a route through the application. A charter can name one as its resource: "Explore the order form with the Antisocial tour to discover how it handles reversed workflows".

| Tour | Route | Phase |
|---|---|---|
| Guidebook | Follow the documentation literally and check each claim | reconnaissance, happy_paths |
| Lonely Businessman | The screens furthest from the start | reconnaissance |
| Supermodel | Look only: layout, alignment, truncation, contrast, overlapping text | reconnaissance |
| Money | The features the application exists for, as a demo shows them, asking "what if" at each step | happy_paths |
| Antisocial | Wrong order, wrong data, reversed workflows | variations |
| All-Nighter | Keep one window open the whole session and watch for state that accumulates | whole session |

## When Stuck

When the area has no obvious next probe, or the same probe has given the same result three times with nothing varied, take the first step that applies:

1. Vary the last probe along a variable it has not changed (§ Techniques, Vary one variable).
2. Apply an SFDIPOT dimension the area has not had.
3. Take a tour the session has not used.
4. Move to the next untested area: an on-charter thread goes under Not covered in the Session Summary, an off-charter one becomes an Idea.

## When the Charter Tests the Automation Tool

For charters that test the automation tool itself, every call is also a probe of it:

- Same element through each input method and each UI framework the tool offers.
- Disabled, hidden, offscreen, partly visible and virtualised elements; dropdowns whose items load only when opened.
- Value, attribute and table reads against what the screen shows; grids with merged, empty and dynamic cells.
- Semantic or image-based detection where the element tree is thin.
- Selector quality, when the tool generates selectors: unique, stable across a re-capture, consistent across similar elements.
