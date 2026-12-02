# Index schema and example queries

The index is one SQLite file, `INDEX_DIR/index.db`. Query it only with the `query` command, which opens it read-only. For change impact and version comparisons, try `impact` and `diff` first ([formats.md](formats.md)). They run the joins below and report what they cannot see.

```bash
node SKILL_DIR/scripts/automation-index.mjs --index-dir INDEX_DIR query "SELECT ..." [--format table|json|csv] [--limit N] [--timeout SECONDS]
```

`--limit` (default 500) bounds the rows printed, not the work SQLite does before the first row: a `count(*)`, `ORDER BY` or `DISTINCT` over a large join still reads all of it, and a join missing its `ON` condition can run for hours. `--timeout` (default 60 seconds, `0` for none) stops such a statement. Filter on an indexed column first: `edge (kind, normalized)`, `edge (package_id, version, kind, normalized)`, and `package_id, version` on the per-package tables.

## Tables

### From Orchestrator (the `crawl` command)

| Table | One row per | Key columns |
|---|---|---|
| `folder` | folder, including personal workspaces and solution folders found through processes | `key`, `path`, `type` |
| `process` | deployed process (a package bound to a folder) | `key` (upper-case GUID), `name`, `folder_path`, `package_id`, `version`, `process_type`, `target_framework`, `feed_id` |
| `orch_asset` | asset in a folder. **Names, types and scope only. Values are never stored**: `assets list` returns the values of text, number and true/false assets, and the crawl drops them before saving. | `name`, `folder_path`, `value_type`, `value_scope` |
| `orch_queue`, `orch_bucket` | queue or storage bucket in a folder | `name`, `folder_path` |
| `orch_trigger` | time, queue or API trigger | `trigger_type`, `name`, `process_name`, `process_key`, `enabled` |
| `orch_machine` | machine template | `name`, `type`, `scope`. License keys and tokens are never stored |
| `job_summary` | process × folder in the job window | `runs`, `runs_30d`, `faulted`, `last_run`, `last_success`, `window_days` |
| `job_month` | process × calendar month (UTC, by job start) in the job window | `month` (`YYYY-MM`), `runs`, `faulted`, `successful`. The first and last months are partial |
| `job_identity` | process × local account × host machine | `local_account`, `host_machine`, `orchestrator_identity` (only with `--resolve-identities`), `runs` |

`job_summary.process_key = ''` means jobs with no process (Studio debug runs, deleted processes).

### From packages (the `extract` command)

| Table | One row per | Key columns |
|---|---|---|
| `package` | package version read, or project folder read | `package_id`, `version` (the package version, or `source:PATH` for a project folder), `kind` (process/library/other), `origin` (download/supplied/source), `layout` (modern/legacy/source/compiled), `has_sources`, `framework` (`REFramework` when its standard files are present), `target_framework`, `studio_version`, `sha256`, `solution` (folder of the enclosing `.uipx`, for sources), `file_path` |
| `coverage` | package × stage | `stage` (download/extract), `status`, `detail`. Download: `ok`, `download_failed`, or `ambiguous` (one id and version deployed from several feeds or folders whose contents differ, or one of which could not be read; the facts come from one copy). Extract: `indexed`, `partial` (an unreadable `project.json` or workflow, or files over the size limit), `compiled_only`, `unsupported`, `parse_error`, or `stale` (the last read of the same file failed; the facts are from an earlier read) |
| `dependency` | package dependency | `dep_name`, `dep_spec`, `dep_version` (exact when pinned, else NULL), `is_activity_pack` |
| `entry_point` | entry point | `path`, `source` |
| `workflow` | `.xaml`/`.cs` file, or a workflow name recovered from a compiled DLL | `path`, `kind` (xaml/cs/compiled), `activities`, `reachable` (1 yes, 0 no, NULL unknown), `parse_error` |
| `invocation` | Invoke Workflow / Invoke Process call | `from_path`, `line`, `kind`, `target_raw`, `target_path`, `static` |
| `edge` | fact: the automation touches something | see below |
| `config_key` | Config.xlsx / config JSON key | `sheet`, `name`, `value` (credential-like values redacted), `redacted` |
| `binding` | resource in `bindings_v2.json`, also read from Maestro, Flow and agent packages | `resource`, `name`, `folder_path` |
| `document` | document shipped with a package or project | `path`, `kind` (pdd, sdd, readme, agent_context, runbook, template, other), `format`, `template` (1 for stock framework documents), `title`, `text` (Markdown, text and .docx; PDFs are read directly from the source tree) |
| `activity_use` | activity type per package | `activity` (Studio type name, such as `If`, `TryCatch`, `NClick`), `count` |
| `dll_match_basis` | compiled-only package | `inventory_digest`: the Orchestrator names its assembly strings were matched against. When they change, `extract` reads the package again |

### From analysis and review

| Table | Contents |
|---|---|
| `analyzer_run` | one row per package: `status` (ok/failed/skipped_platform/skipped_no_source_tree), counts, `policy` (policy file name, type and content hash, and the governance product). A result is reused only for the same policy file; with the tenant's published policy, which can change unseen, every run analyzes again |
| `analyzer_finding` | Workflow Analyzer output, verbatim: `level`, `rule`, `file`, `activity_id`, `description` |
| `finding` | review findings: `rule`, `severity`, `subject`, `detail`, `evidence`, `process_key` |
| `ai_summary` | summaries written by an agent: `model`, `text`, `source_sha256`, and the claim-by-claim `review` they passed. Non-authoritative. |
| `process_link` | links between deployed processes: `from_key`, `to_key`, `via`, `resource`, evidence on both sides. A link needs the same queue or process name in the same folder: the folder the activity names, or the process's own. `via` is `queue` or `process`, or `queue (folder not proven)` / `process (folder not proven)` when the folder is set at runtime. Rebuilt by every `crawl` and `extract` |
| `meta` | `crawl_started`, `crawl_finished` (cleared when a crawl starts), `crawl_stage`, `crawl_tenant`, `folders_locked`, `jobs_window_days`, `jobs_since`, `jobs_until` (when the jobs were read), `jobs_truncated` (cleared by a crawl that reads every job), `crawl_errors` (saved as the crawl goes), `inventory_<type>_ok` (process, asset, queue, bucket, trigger, machine, jobs), `crawl_tenant_id` (organization and tenant id), `crawl_base_url`, `download_feeds:PACKAGE@VERSION` (the feeds a downloaded copy came from), `schema_version`, `schema_digest`, tool versions |

## The `edge` table

| Column | Meaning |
|---|---|
| `kind` | what is touched (list below) |
| `value` | the value as written, or as resolved |
| `normalized` | the comparison key: lower-case host for URLs, lower-case executable for apps, `<dynamic>` when unknown until runtime |
| `detail` | how it was found, for example `TargetApp.Url`, `selector <html>`, `via Config key 'X'`, `traced <- argument ...` |
| `static` | 1 when the value is written literally in the source, 0 when resolved or dynamic |
| `file`, `line`, `activity` | where it was found. `activity` is the Studio IdRef plus the display name |
| `extractor` | what found it (see [extractors.md](extractors.md)) |
| `confidence` | `high`, `medium` or `low` |

There is one row per distinct value per activity. Where there is no activity (coded workflow lines, Config rows, DLL strings), there is one row per value per line. Values are scrubbed of credential material before they are stored.

Edge kinds: `uses_application`, `targets_url`, `calls_api`, `reads_asset`, `writes_asset`, `reads_credential`, `writes_credential`, `uses_queue` (detail contains `mode=add` or `mode=get`, in coded workflows too), `uses_test_data_queue` (a test data queue: a separate Orchestrator object from a work queue of the same name), `uses_bucket`, `invokes_process`, `uses_connection` (Integration Service), `uses_connector_operation` (connector, operation and object from the activity's configuration, e.g. `uipath-salesforce-sfdc Create Account`), `uses_database`, `sends_email_to_domain`, `uses_mail_server`, `runs_code`, `ui_technology` (selector root tag: `wnd`, `html`, `sap`, `java`, `uia`, `citrix`...), `window_title`, `uses_file`, `uses_config_key`, `uses_or_descriptor`, `hardcoded_secret` (value always redacted).

## Views

| View | Use it for |
|---|---|
| `v_automation` | one row per deployed process with package, sources flag, runs, failures and coverage |
| `v_edge_all` | every edge of a package **including edges inherited from its libraries**; `via` shows the library path, empty for direct edges |
| `v_process_edge` | `v_edge_all` joined to deployed processes: the usual starting point for a question |
| `v_dep_closure` | transitive library dependencies (pinned versions only) |
| `v_process_link` | which automation feeds which: queue handovers (one writes, another reads) and process calls, including calls from Maestro and Flow packages |

## Example queries

Which applications do our robots use, and how many automations use each?

```sql
SELECT normalized AS application, count(DISTINCT process_key) AS automations,
       group_concat(DISTINCT extractor) AS found_by, min(confidence) AS weakest
FROM v_process_edge WHERE kind = 'uses_application'
GROUP BY normalized ORDER BY automations DESC;
```

Which hosts do they reach, by browser or by API?

```sql
SELECT normalized AS host, kind, count(DISTINCT process_key) AS automations
FROM v_process_edge WHERE kind IN ('targets_url', 'calls_api') AND normalized <> '<dynamic>'
GROUP BY normalized, kind ORDER BY automations DESC;
```

How many robot accounts run a given automation?

```sql
SELECT p.name, p.folder_path, count(DISTINCT j.local_account) AS accounts,
       group_concat(DISTINCT j.local_account) AS account_list, sum(j.runs) AS runs
FROM process p JOIN job_identity j ON j.process_key = p.key
WHERE p.name LIKE '%PROCESS_NAME%' GROUP BY p.key;
```

Impact of a change: which automations touch an application or host, through which file and activity, including through libraries?

```sql
SELECT process_name, folder_path, kind, value, file, line, activity, via, confidence
FROM v_process_edge
WHERE normalized IN ('APP_EXE_LOWERCASE', 'HOST_LOWERCASE')
ORDER BY process_name, file, line;
```

Which processes read an asset or credential?

```sql
SELECT DISTINCT process_name, folder_path, kind, value, extractor, file, line
FROM v_process_edge WHERE kind IN ('reads_asset', 'reads_credential') AND normalized = lower('ASSET_NAME');
```

Which processes use library X, and at which version?

```sql
SELECT p.name, p.folder_path, d.dep_spec FROM process p
JOIN dependency d ON d.package_id = p.package_id AND d.version = p.version
WHERE d.dep_name = 'LIBRARY_ID' ORDER BY d.dep_spec;
```

Projects per solution, for an index built from a repository:

```sql
SELECT COALESCE(solution, '(no solution)') AS solution, count(*) AS projects,
       group_concat(package_id, ', ') AS names
FROM package WHERE origin = 'source' AND kind <> 'other' GROUP BY solution;
```

What runs downstream of an automation, and what feeds it?

```sql
SELECT p1.name AS from_automation, l.via, l.resource, p2.name AS to_automation, l.from_evidence
FROM v_process_link l JOIN process p1 ON p1.key = l.from_key JOIN process p2 ON p2.key = l.to_key
WHERE p1.name = 'PROCESS_NAME' OR p2.name = 'PROCESS_NAME';
```

What is unknown? Run this before you answer "none" or "all":

```sql
SELECT stage, status, count(*) FROM coverage GROUP BY stage, status;
SELECT kind, count(*) FROM edge WHERE normalized = '<dynamic>' GROUP BY kind;
```
