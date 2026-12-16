# Workspace Guide

Per-app workspace: config, scaffold, test project, sessions, session lookup, counts.

## Layout

```
<APP_FOLDER>/
├── .scout/
│   ├── config.json                 # user-owned
│   ├── charters.md                 # plan output
│   ├── tests.md                    # test case index (tests, publish)
│   ├── knowledge/                  # app-model.md, expected.md, quirks.md, bug-prone.md
│   └── sessions/<SESSION_ID>/
│       ├── session.json, charter.md, observations.md
│       ├── evidence/               # snapshots/<SNAPSHOT_NNN>/, O-<NNN>-<n>.png
│       ├── scratch/                # captures of other windows, scripts, logs; deleted at session end
│       └── report.md, review.md, test-specs.md, published.md   # later modes
└── <TEST_PROJECT_DIR>/             # UiPath Tests project, path in tests.project_dir
    └── .local/scout/               # uipath-rpa's snapshots, logs and scratch files in tests mode
```

## Config

`.scout/config.json`, starting from [config-template.json](../assets/templates/config-template.json):

| Field | Required | Meaning |
|---|---|---|
| `project` | yes | Application name; names the test project and reports |
| `target.process` | one of process/url | Process name as the automation tool reports it, e.g. `orderentry.exe` |
| `target.url` | one of process/url | Start URL of a web application |
| `target.title` | no | Window title, when the process shows several windows |
| `target.launch` | no | Executable path for a desktop app not running at session start |
| `sources.repositories` | no | Local clones of the application's source; plan reads their git history |
| `sources.documentation` | no | Documentation URLs or local file paths; plan turns them into verification charters, sessions check behaviour against them |
| `safety.allowed_processes` | yes, non-empty unless `allowed_urls` set | Processes whose windows the explorer may act on |
| `safety.allowed_urls` | no | Origins, optionally with a path, of browser tabs the explorer may act on |
| `safety.allowed_effects` | no | Effects outside the app the charter may trigger, in words (e.g. "submit orders to the test backend") |
| `session.automation_tool` | yes | Tool the explorer inspects and drives the application with (§ Automation Tool) |
| `session.time_limit_minutes` | no, default 30 | Session time box |
| `tests.project_dir` | yes | Absolute path of the UiPath Tests project |
| `tests.mode` | no, default `xaml` | `xaml` or `coded`, passed to `uipath-rpa` when it authors test cases |
| `test_manager.project_key` | no | Test Manager project for planning and publish |

Invalid or missing required field → name the field, show the template, stop.

### Setup

Config missing: ask the user for the application name (offer one derived from the process name or URL host), the target (process name or URL), how to launch it, the automation tool (offer the qualifying tools this session has, § Automation Tool), documentation to check against, and where the test project goes (default `<APP_FOLDER>/<PROJECT>Tests`). Write `config.json` from the template with those answers; allow only the target process, or the target URL's origin. Show the file and tell the user it is theirs to edit.

### Automation Tool

`session.automation_tool` names the tool the explorer inspects and drives the application with. A tool qualifies when it can list top-level windows and browser tabs with their process or URL, capture a window or tab as an element tree or screenshot, act on its elements, read their values, and save a screenshot to a file.

| Value | Tool |
|---|---|
| `UiPath UI Automation` | UiPath UI Automation, driven through the `uipath-rpa` skill in the test project |
| name of an MCP server or CLI | that tool, e.g. a browser automation server |

## Scaffold

Create what is missing; never overwrite:

- `.scout/sessions/`, `.scout/knowledge/`.
- Knowledge files, each holding only its title line: `# App Model`, `# Expected Behaviors`, `# Known Quirks`, `# Bug-Prone Areas` ([knowledge-guide.md](knowledge-guide.md) holds their entry formats).

## Test Project

The test project holds the generated test cases. With UiPath UI Automation as the automation tool it is also the UiPath project `uipath-rpa` explores in, so it is ensured before the first session; with any other tool, at the first `tests` run.

1. Ready when `<TEST_PROJECT_DIR>/project.json` exists and lists `UiPath.UIAutomation.Activities`.
2. Not ready → invoke the `uipath-rpa` skill: create a UiPath Tests project named `<PROJECT>Tests` at `tests.project_dir` for automating the target application, with `UiPath.UIAutomation.Activities` at or above the minimum version it requires. It owns the template, framework, language and version choices, and asks the user where they are theirs.
3. `uipath-rpa` unavailable → stop: Scout needs the core skill `uipath-rpa`, installed with `uip skills install`.
4. A licence error from project creation (`No Studio licence is available`) needs a Studio-licensed login; tell the user and stop.

## Session

Session id `<YYYY-MM-DD>-<NNN>`: today's date, next free three-digit number among today's folders, starting at `001`. Create in `.scout/sessions/<SESSION_ID>/`:

- `session.json`:

  ```json
  {
    "id": "<SESSION_ID>",
    "charter": "<CHARTER_TEXT>",
    "target": "<PROCESS_OR_URL>",
    "automation_tool": "<AUTOMATION_TOOL>",
    "test_project_dir": "<TEST_PROJECT_DIR>",
    "start_time": "<ISO_8601_TIMESTAMP>",
    "end_time": null,
    "time_limit_minutes": <TIME_LIMIT_MINUTES>,
    "status": "active",
    "phase": "reconnaissance",
    "areas_covered": [],
    "baseline": []
  }
  ```

  `time_limit_minutes`: `session.time_limit_minutes`, default 30. `status`: `active` → `complete` (time box or charter done) or `aborted` (stopped early; `abort_reason` added). `phase`: `reconnaissance`, `happy_paths`, `variations`, `stress`. `baseline`: one `{ "title", "process", "url" }` per allowlisted window and tab in the session's first window and tab list; an allowlisted window absent from it at the end appeared during the session. Other windows are never recorded. The explorer fills `baseline` and updates `phase`, `areas_covered`, `status`, `end_time`.
- `charter.md`: `# Charter`, the charter text, then `Focus:` and `Out of scope:` lines derived from it.
- `observations.md`: `# Session <SESSION_ID>`, then `Charter:`, `Target:`, `Time box:`, `Started:` lines and a `---` rule. Entries follow [observations-guide.md](observations-guide.md).
- `evidence/`.

## Resolve a Session

Session id given → `.scout/sessions/<SESSION_ID>/`. Omitted → the last folder in name order. Stop with the reason when `.scout/sessions/` is missing or empty, the id is unknown, or `observations.md` is absent.

## Counts

Derive every count from `observations.md` when it is needed; nothing keeps counters.

| Count | Rule |
|---|---|
| Observations | entries whose heading starts `### O-` |
| By tier | `Tier: VERIFIED` / `CANDIDATE` / `OBSERVATION`, on Test, Bug and Flow entries |
| Bugs | `Verdict: BUG`, split by `Severity:` and tier |
| By area | `Area:` |
| Charter adherence | `Focus: charter` vs `Focus: opportunity` |
| Automation tool findings | `Signal: tool` |
| Duration | `session.json` `end_time` − `start_time` |
