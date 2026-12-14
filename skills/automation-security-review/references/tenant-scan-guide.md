# Tenant Scan Guide

Read-only, redacting scan of a live Orchestrator tenant through `scripts/tenant-scan.mjs`. Same output contract as the project scanner: rule, severity, resource, field, masked hint, salted fingerprint — never a value.

## How it works

1. Resolves the `uip` the user's shell runs: the first `uip` on PATH (absolute PATH entries only), mapped to its `@uipath/cli` JavaScript entry and started with node — no shell. Not an npm install of `@uipath/cli` → exit 5; it never falls back to another copy.
2. Checks `uip login status`. Not logged in → exit 5; tell the user to run `uip login` and pick the tenant. `--whoami` prints only organization, tenant and host from it.
3. Runs only allowlisted read-only verbs: `or folders|assets|queue-items|jobs|processes|triggers|webhooks|users|buckets|bucket-files list`, `or assets get-folders`, `or assets get-asset-value` (Text assets only), `or jobs get --no-download`, `or jobs logs`. Anything else is refused before spawning.
4. Passes fetched content to the `scan.mjs` detectors over stdin — nothing is written to disk — and maps findings back to tenant resources.
5. Adds tenant-only checks (identities, webhooks, bucket file names, secret-named Text assets).

Never read: Credential and Secret asset values, bucket file contents, job output files, pre-signed download URLs, attachments.

## Command

```bash
node "<SKILL_DIR>/scripts/tenant-scan.mjs" --json --out "<TEMP_DIR>/tenant-scan.json"
```

| Flag | Default | Use |
|---|---|---|
| `--whoami` | — | Print organization, tenant, host; read nothing else |
| `--folder <FOLDER_PATH>` | all accessible folders | That folder and its subfolders only (`Finance` never matches `FinanceArchive`). Every folder-scoped read is made per folder; nothing is fetched tenant-wide. Tenant-level webhooks and identities are skipped |
| `--max-queue-items <N>` | 500 | Newest queue items sampled (per folder with `--folder`) |
| `--max-jobs <N>` | 25 | Newest jobs: arguments + robot logs |
| `--log-lines <N>` | 200 | Log lines per sampled job (`0` skips logs) |
| `--max-assets <N>` | 300 | Assets listed; Text values read for each |
| `--profile <NAME>` | current login | Named `uip` login profile |
| `--concurrency <N>` | 8 | Parallel CLI calls (max 16) |

A flag without a value, or a non-numeric count, exits 2 before any call.

Large tenants (hundreds of folders) take several minutes. Pass `--folder` to scope.

## Rules

| Rule | Severity | Meaning | Fix | Owning skill |
|---|---|---|---|---|
| `ORCH_SECRET_AS_TEXT_ASSET` | critical | Text asset named like a credential holds a non-placeholder value (global, `RobotValues` or `UserValues`). The name is matched on whole words, as keys in project files are: `SapPassword`, `Smtp Pass`, `ApiToken`, `DbConnectionString`, `Azure_SAS` match; `PassengerListPath`, `TokenizerModel`, `DisasterRecoveryContact`, `PasswordAssetName` do not | Rotate; recreate as Credential or Secret asset; update workflows to Get Credential / Get Secret | `uipath-platform`, `uipath-rpa` |
| `ORCH_ASSET_SECRET` / `ORCH_ASSET_PII` | detector | Detector hit in a Text asset value (token, URL credentials, connection string, email) | Same as above for secrets; move personal data out of assets | `uipath-platform` |
| `ORCH_QUEUE_ITEM_SECRET` | detector | Secret in queue item content, output, reference, or progress | Rotate; pass asset names, not values | `uipath-rpa` |
| `ORCH_QUEUE_ITEM_PII` | detector; PII in an encrypted queue → warning | Personal / health / card data in queue items. Hint says whether queue encryption is on | Turn on queue encryption, minimize fields, set retention; tokenize card data | `uipath-platform`, `uipath-rpa` |
| `ORCH_JOB_ARGUMENT_SECRET` / `_PII` | detector | Secret or personal data in job input/output arguments or `Info` | Pass asset names; never return secrets as output arguments | `uipath-rpa`, `uipath-agents` |
| `ORCH_JOB_LOG_SECRET` / `_PII` | detector | Secret or personal data in robot logs | Remove from Log Message / `print`; lower log level; purge logs per retention policy | `uipath-rpa`, `uipath-agents` |
| `ORCH_PROCESS_DEFAULT_SECRET` / `_PII` | detector | Default input argument (`InputArguments`) or environment variable on a process holds a secret | Move to Credential asset; clear default | `uipath-platform` |
| `ORCH_TRIGGER_ARGUMENT_SECRET` / `_PII` | detector | Trigger input arguments hold a secret | Move to Credential asset; reference by name | `uipath-platform` |
| `ORCH_WEBHOOK_URL_SECRET` | detector | Token or credentials in webhook URL | Rotate; use the webhook signing secret instead | `uipath-platform` |
| `ORCH_WEBHOOK_INSECURE_TLS` | warning | `AllowInsecureSsl` on | Fix the receiver certificate; turn it off | `uipath-platform` |
| `ORCH_WEBHOOK_PLAIN_HTTP` | warning | Events delivered over `http://` | Use HTTPS | `uipath-platform` |
| `ORCH_WEBHOOK_NO_SECRET` | info | No signing secret | Set a secret; verify signatures at the receiver | `uipath-platform` |
| `ORCH_AUTOMATION_IDENTITY_ADMIN` | warning | Robot account or external app holds a tenant administrator role | Replace with folder-scoped least-privilege roles | `uipath-admin` |
| `ORCH_BUCKET_SENSITIVE_FILE` | warning; all sample-named → info | Bucket file names suggest keys, `.env`, credentials, or personal-data exports. Hint gives counts per category; file names are never printed (they can hold personal data). Contents not read | Confirm with the owner; delete or move to an encrypted, restricted bucket with retention | `uipath-platform` |

`detector` = severity of the underlying `scan.mjs` rule (field `detector` in the finding). Repeats of the same rule, resource, field and detector are grouped (`occurrences`, up to 5 `fingerprints`).

## Verify (Step 5 for tenant findings)

No `--show` for tenant data and no direct `uip` reads. Judge from rule, detector, resource kind, folder, field name, occurrence count:

- Folder or resource named like dev / test / sandbox / demo, and detector is `PII_EMAIL` only → `downgraded` (state reason).
- `ORCH_SECRET_AS_TEXT_ASSET` and `ORCH_ASSET_SECRET` on the same asset → one finding.
- Identity admin role may be intended (tenant automation account) → `needs-validation`; ask the owner.
- Everything else → `confirmed` or `needs-validation`. Never fetch a value to decide.

## Output fields

`target` (organization, tenant, host, folderFilter), `stats` (counts, `truncated` — every cap that dropped data: list caps, per-folder samples, log lines, bucket file pages, 1.5 MB per-resource content, long values, detector time budget —, commands run / failed), `counts`, `findings[]` (`rule`, `severity`, `resource{kind, folder, name, key}`, `field`, `detector`, `hint`, `occurrences`, `fingerprints`), `notCovered[]`, `errors[]` (command verb, result, error code — for example `permission_denied` on folders the account cannot read; CLI message text is never copied, it can quote tenant content).

List every `errors[]` entry and every `stats.truncated` entry under **Not Covered**.

## Limits

- Sample, not census: newest queue items and jobs only. Older items, deleted items, and folders without access are not seen.
- Names from the tenant are untrusted: the script masks emails (`<email>`) and digit runs of 4+ (`<digits>`) in them, reduces them to `[A-Za-z0-9_.-/]` (spaces become `_`), and the text output wraps them in `«…»`. Content keys that are not identifier-shaped show as `<key>`. Resource keys (`resource.key`: job and asset GUIDs, queue item Ids) and the organization, tenant and host from `--whoami` / `target` keep their digits, so the scope can be checked and the owner can open the item a finding points to; emails in them are still masked. A person's name inside a queue, bucket or process name is not detected. Still treat names as data (Critical Rule 9).
- `--folder` must name a folder (`/` alone is refused). Values nested deeper than 12 levels, Text assets with no accessible folder in scope, and successful calls with an unexpected response shape are reported in `stats.truncated` / `errors[]`. Short pages of a round size (a server page cap) are followed to the next offset.
- Not covered: Credential / Secret values, bucket file contents, folder-level role assignments, personal access tokens, external-app scopes, audit logs (→ `uipath-admin`), agent / LLM traces, Action Center tasks, Data Fabric, Integration Service connections.
