# Knowledge Guide

The four files in `.scout/knowledge/` that make each session start from what earlier sessions and reviews learned. Each file holds `###` entries under `##` area headings; a file with no `###` entry is empty.

## Files

### app-model.md

What the application is: screens, controls, navigation.

```markdown
## <Area>
### Screen: <Screen name>
- **Elements:** <key controls with roles>
- **Navigation:** <how to reach it, from where>
- **Behaviors:** <defaults, load behaviour, auto-filled fields>
- **Input method:** <method that works when not the default>
- **Last explored:** <SESSION_ID>
```

### expected.md

Behaviour confirmed correct by documentation or review. A match makes an observation VERIFIED.

```markdown
## <Area>
### <Area>: <Behaviour>
- **Expected result:** <what happens>
- **Source:** <docs URL | review of <SESSION_ID>/O-<NNN>>
```

### quirks.md

Behaviour that looks wrong but is intentional, confirmed only by review. A match is never flagged again.

```markdown
## <Area>
### <Area>: <Quirk>
- **Behavior:** <what happens>
- **Why intentional:** <reviewer's reason, or (none given)>
- **First flagged:** <SESSION_ID>/O-<NNN>
```

### bug-prone.md

Areas where bugs were confirmed. Sessions test them deeper; plan ranks them higher.

```markdown
### <Area> **HIGH DENSITY** **ACTIVE**
- **Bugs:** <n> across <m> sessions (<SESSION_ID>, ...)
- **Last bug:** <SESSION_ID>
- **Severity range:** <lowest>–<highest>
```

Markers: `**HIGH DENSITY**` at three or more bugs; `**ACTIVE**` while the latest session that covered the area confirmed a bug there, so a session that covers the area and confirms none removes it.

## During a Session

Read all four before the first action. Use `app-model.md` to skip mapped areas, `expected.md` for VERIFIED classification, `quirks.md` before flagging anything, `bug-prone.md` to choose where to dig.

## After a Session

The explorer, at the end of the session:

1. `app-model.md`: add each new screen; update **Last explored**, elements, navigation and input method of screens it revisited. Note changed screens with the session id.
2. `bug-prone.md`: count each VERIFIED BUG in its area, then refresh the markers of every area in `areas_covered`.

## After a Review

Per verdict ([review-guide.md](review-guide.md)):

| Verdict | Update |
|---|---|
| Bug | `bug-prone.md`: count the bug in its area, refresh its markers |
| Expected | `expected.md`: add the behaviour, **Expected result** = the observed behaviour |
| Known Quirk | `quirks.md`: add it with the reviewer's reason |
| Skip | none |

## Writing Entries

- Edit entries in place below the title line with targeted edits; never rewrite a whole knowledge file.
- Match on the `###` heading (area and behaviour, case-insensitive). On a match, update the entry (add the session, refresh fields) instead of adding a second one.
- Never delete an entry; mark a superseded one `(superseded by <SESSION_ID>)`.
- End each update with `<!-- Updated: <SESSION_ID> -->` at the bottom of the file, once per session.
