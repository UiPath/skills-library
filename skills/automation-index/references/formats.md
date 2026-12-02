# Impact, diff, landscape and export formats

These commands (`impact`, `diff`, `landscape`, `export`) read the index and nothing else, and need no login. They add no facts and change no findings. Like every command except `query`, they open `index.db` for writing, to bring its schema and derived tables (library closure, process links) up to date. Give them a writable copy.

## `impact`

```bash
node SKILL_DIR/scripts/automation-index.mjs --index-dir INDEX_DIR impact --kind KIND --name NAME [--format md|json]
node SKILL_DIR/scripts/automation-index.mjs --index-dir INDEX_DIR impact --top 20
```

| Kind | Matched against |
|---|---|
| `asset`, `credential` | `reads_*` and `writes_*` edges |
| `queue` | `uses_queue` edges; the `Mode` column shows `add` (writes) or `get` (reads) |
| `bucket`, `process`, `connection`, `database`, `connector-operation` | the edge of the same name (`invokes_process` for `process`) |
| `application` | `uses_application`; `outlook` and `C:\...\OUTLOOK.EXE` both match `outlook.exe` |
| `host` | `targets_url` and `calls_api`; pass a URL or a bare host |
| `library` | the dependency graph, through every indexed library in between |

A name with `*` or `?` is a glob. Matching ignores case. For `host`, a full URL is reduced to its host first, so the `?` of a query string is not read as a glob.

The output has four parts:

1. **Deployed processes** that reference the resource, directly or through a library (`Via library`). Each row has its folder, the number of references, the first `file:line`, total and 30-day runs, and enabled triggers. Runs and triggers are `null` ("unknown" in Markdown) when the last crawl did not read the job or trigger list; `unknowns.run_counts_current` and `unknowns.triggers_current` say which. Rows are sorted by recent runs.
2. **Other indexed packages**: libraries, source folders and packages that are not deployed.
3. **One hop away**: processes linked to an affected one through a queue handover or a process call (`v_process_link`). They do not reference the resource, but they may notice when an affected process stops.
4. **What the index cannot rule out**: references of the same kind built at runtime, packages not fully read (unreadable, compiled-only, partly read or stale packages, deployed packages not extracted yet, and pinned libraries that are not indexed), and matches that rest only on low-confidence DLL strings.

Risk grade, computed from those counts:

| Grade | When |
|---|---|
| `high` | 5 or more deployed processes, or 3 or more that ran in the last 30 days, or 3 or more folders |
| `medium` | 2 or more deployed processes, or 1 that ran in the last 30 days |
| `low` | one deployed process, or only packages that are not deployed |
| `none` | no reference found |

The grade is marked as a lower bound whenever part 4 is not empty. Runs count only when the latest crawl read the job list.

`impact --top N` ranks the resources shared by the most deployed processes: assets, queues, hosts, applications, connections and libraries, counting only high- and medium-confidence edges. `INDEX.md` carries the top 15.

## `landscape`

A page on the whole estate: what is automated and which automations run most. `--format json` prints the same data to stdout. `--top N` limits every table in both formats (default 50), and the `more` counts say how many rows were left out; raise `--top` to see them.

| Section | What it shows | Ranked by |
|---|---|---|
| Notes | Unfinished crawl, locked folders, a process or jobs list that was skipped or failed, run counts cut short by `--max-jobs`, an empty index | — |
| At a glance | Deployed processes by type, folders, how many were read from source, read only partly, compiled only, not readable, stale (the last read failed; their facts are left out of systems) or not indexed, systems, runs in the window, plus the runs with no process and of processes no longer deployed, automations run in the last 30 days (or the whole window if shorter), never run, accounts and host machines seen running jobs (debug runs left out), linked pairs | — |
| Runs per month | Every month of the job window, including months with no runs. Runs and faulted runs count every job: debug runs and runs of processes no longer deployed too. Automations run counts deployed processes only. The first and last months are labelled partial | month |
| Automations | Folder (or package, without a crawl), type, runs, recent runs, share of runs that succeeded (running and stopped jobs count as not successful), last run, the systems it works with, and whether its package could not be read, description | runs, then recent runs, then name |
| Systems automated | Integration Service connectors, applications, web hosts, databases and email domains, found in the workflows and their libraries. Low-confidence matches are left out | runs of the automations that use it, then how many use it |
| Folders | Automations per folder | same |
| Activity packages, libraries | Direct dependencies, with the versions in use | same |

An automation is a deployed process. Without a crawl, or when the process list could not be read on an index with no earlier processes, it is each indexed package that is not a library. A crawl that read an empty process list shows no automations, not the packages kept from before. Two automations with the same name are told apart by folder, or by package. Without current run data (no crawl, jobs skipped or failed, or a process list that could not be read), rows are listed by folder and name instead, and the run columns are left out.

Run counts cover the job window of the last crawl (`--jobs-days`, default 90). Months are UTC calendar months; the last one ends when the jobs were read. A crawl that read no jobs shows every month of the window with zero runs. Machines are left out (null) when the last crawl could not read the machine list. When the crawl stopped at `--max-jobs`, a note says that automations that look idle may have run. The At a glance counts then read "at least" or "at most". The run columns in the other tables are lower bounds, and so is the ranking.

Names and descriptions are escaped, so Markdown in them shows as typed, and line breaks never split a row. The page gives the date it was generated and the date Orchestrator was read. It is written to `reports/landscape-DATE.md`, so a second run on the same day replaces it. It has no text written by a language model.

## `diff`

```bash
node SKILL_DIR/scripts/automation-index.mjs --index-dir INDEX_DIR diff --package ID --from V1 --to V2
node SKILL_DIR/scripts/automation-index.mjs --index-dir INDEX_DIR diff --baseline fingerprints-DATE.jsonl [--package GLOB]
```

`diff` compares fingerprints (the `export` format), field by field:

- **Sets:** applications, hosts, assets, credentials, queue writes and reads, buckets, processes called, connections, databases, email domains, connector operations, entry points, libraries and activity packages (with version), upstream and downstream automations, project documents, findings, coverage, and deployments (process name, folder and key), so a package that stopped being deployed, moved folder, or was deployed again as a new process shows as changed.
- **Values:** version, sources present, target framework, Studio version, expression language, workflow count, complexity counts.

With `--baseline`, packages are matched by id, ignoring case. When a side holds several versions of one package, the deployed one stands for it, then the highest in NuGet order (a release outranks its prereleases). The **New external reach** section lists applications, hosts, credentials, connections, databases, email domains and connector operations that appear on the new side.

Fingerprints leave out runtime-built values and low-confidence DLL strings. A value that changed from a literal to an expression shows as removed, with nothing added. Check every change in the source tree before reporting it.

## `export --format sarif`

SARIF 2.1.0 with one run. `review` fills the `finding` table, so run it first; `export` warns when the table is empty.

- **Rules:** every rule in [findings.md](findings.md), with `shortDescription`, `fullDescription`, `help` and a default level: Critical is `error`, Warning is `warning`, Info is `note`. AI-SEC-001 and AI-GOV-001 carry the `security` tag and a `security-severity` (9.0 and 7.0).
- **Locations:** when the evidence names a file that exists inside the package (links are resolved, and a link that leaves the package is not followed), the result points at it with an absolute `file://` URI and its line. For a project indexed with `--source` that is the project folder itself; otherwise it is the package's copy under `INDEX_DIR/src/`. A finding inherited from a library points at the library's file: its evidence ends with `(in LIBRARY@VERSION)`. A package-level finding with no file points at the package's `project.json`. Findings that belong to no package (AI-LIB-001, AI-RES-004, queue handovers) have no location. GitHub code scanning does not display those; SARIF viewers do.
- **GitHub:** run the export from the repository checkout that holds the sources. GitHub turns absolute URIs under the checkout into repository paths. Files under `INDEX_DIR/src/` are not in the repository, so their results show without a code annotation.
- **Fingerprints:** `partialFingerprints["automationIndexFinding/v1"]` is a hash of rule, package id, subject, file and activity, plus an occurrence number for findings that are otherwise identical. The activity is named by its Studio `IdRef` alone, not its display name: it stays the same when lines move or the activity is renamed, so the fingerprint is the same across reviews and across versions of a package. A dashboard keeps one alert per finding. For an activity without an `IdRef` the label holds the line, so moving it opens a new alert.
- **Limits:** at most 25,000 results, Critical first. `runs[0].properties.truncated` says when more exist.
- Values are redacted exactly as in the index: no secret leaves through SARIF.

## `export --format cyclonedx`

A CycloneDX 1.6 JSON bill of materials:

| Element | From |
|---|---|
| `components`, type `application` | each indexed process package; `library` when it is a library |
| `components` for dependencies | every library and activity package in a `project.json`. A pinned version gets a `pkg:nuget/NAME@VERSION` purl. A version range gets the bom-ref `nuget-range:NAME@RANGE` and a `version_range` property, with no purl, because the version the robot loads is decided at runtime |
| `purl`, `hashes` | indexed `.nupkg` packages only: the SHA-256 of the package file. Source folders have the bom-ref `source:NAME@VERSION` (two checkouts of one project stay two components) and no purl |
| `properties` | `automation-index:kind`, `origin`, `layout`, `has_sources`, `coverage`, and `process` (`FOLDER/NAME`) for each deployment |
| `services` | each external host an automation reaches (`targets_url`, `calls_api`), from high- and medium-confidence edges, with the bom-ref `host:HOST` |
| `dependencies` | package to library, activity package and host, for indexed packages only. An indexed library that matches a pinned version, ignoring case as NuGet does, shares its ref, so the graph links through it. Libraries and activity packages that were never opened get no entry: their own dependencies are unknown, and an empty entry would claim they have none |
| `compositions` | an `incomplete` aggregate for the packages that were not fully read (their dependencies on hosts may be missing), and an `unknown` aggregate for the dependencies that were never opened |

The output validates against the official CycloneDX 1.6 schema.
