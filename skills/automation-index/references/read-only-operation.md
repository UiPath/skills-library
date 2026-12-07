# Read-only operation

## Commands the indexer runs

These are the only `uip` commands in `scripts/automation-index.mjs`. All of them are reads. They are started with an argument list, never through a shell, because arguments include names that come from Orchestrator.

| Command | Why |
|---|---|
| `uip login status` | Confirm a session exists, on Automation Cloud or Automation Suite. The indexer never logs in |
| `uip or folders list --all` | Folder tree |
| `uip or folders list` | Folders the crawling account can open. Compared with the full tree, it shows locked folders before any per-folder call |
| `uip or processes list --all-folders --all-fields` | Deployed processes, package versions, feed ids |
| `uip or assets list --folder-key K --output-filter ...` | Asset names, types and scope. The output filter keeps only those fields, so the values of non-secret assets, which the list would otherwise return, never reach the indexer |
| `uip or queues list`, `uip or buckets list`, `uip or triggers list --type T`, `uip or machines list --output-filter ...` | Resource inventory. The machine list is filtered to name, type and scope, so license keys never reach the indexer; tokens and secrets in the other lists are dropped before saving, and removed from indexes written by earlier versions |
| `uip or jobs list --all-folders --all-fields --created-after D` | Aggregated into run counts and identities. Job payloads are not stored |
| `uip or jobs get KEY --no-download` | Only with `--resolve-identities`: one call per distinct identity, to read the Orchestrator robot identity. `--no-download` stops the CLI from saving the job's output file to the current directory |
| `uip or packages list --folder-key K --limit 1` | For a process that names no feed: which feed its folder uses (the CLI reports it with each package). Needs `uip` 1.207 or later; with an older CLI, such a package is downloaded again on every crawl, since its feed cannot be checked |
| `uip or packages download ID:VERSION --feed-id F` | The deployed package, from the feed the process uses (or its folder), including folder feeds. A copy is accepted only from the feed it should come from: the folder route is used when the CLI reports that it resolved to the process's feed, and the tenant feed only for a process in no folder with no feed of its own. A package deployed from several feeds or folders is downloaded from each and compared; a copy is downloaded again when its process moves |
| `uip or feeds list`, `uip or libraries download ID:VERSION` | Custom libraries pinned by deployed packages |
| `uip rpa analyze COPY_DIR` | Only in the `analyze` step, on a throwaway copy |

`uip rpa analyze` restores NuGet dependencies, writes into the project's `.local/` folder, and packs the project internally to validate it. It publishes nothing. The indexer runs it on a temporary copy under `INDEX_DIR/work/` and deletes the copy afterwards.

## Commands the agent must not run while using this skill

- Anything that changes Orchestrator: `create`, `update`, `delete`, `start`, `stop`, `restart`, `resume`, `share`, `unshare`, `assign`, `upload`, `publish`, `deploy`, `rollback`, `update-version`
- `uip or assets get-asset-value`, or `assets list` without the output filter: they read asset values
- `uip rpa build`, `pack`, `publish`, `run`, `debug`, `remote`, `cleanup` (without `--dry-run`), `uip solution` lifecycle commands
- `uip login`: a human logs in

## Making read-only enforceable

A skill is guidance, and an agent can step outside it. Enforce read-only outside the skill:

1. **Credentials.** Crawl with an Orchestrator external application or account that has view permissions only (folders, processes, packages, assets, queues, buckets, triggers, machines, jobs). With no write permission, a mutating command fails at the server whatever the agent does.
2. **No credentials for question-answering.** Run `crawl` on a schedule from a service account. Give analysts and agents only `INDEX_DIR`. `extract`, `review`, `cards`, `query`, `status`, `impact`, `diff` and `export` need no login.
3. **Agent permission settings.** Most coding agents can deny shell commands by pattern. Deny the commands listed above and allow `node .../automation-index.mjs` and read-only `uip or ... list|get` commands.
4. **The `query` command** accepts exactly one `SELECT`, `WITH`, `VALUES` or `EXPLAIN` statement, or a `PRAGMA` from a read-only list (`table_info`, `table_list`, `index_list` and similar). Before running it, SQLite's own plan for the statement is checked: one that would write (a `WITH ... DELETE`, for example) is refused. It opens the database read-only, with `PRAGMA query_only` and in-memory temporary storage. `VACUUM INTO`, `ATTACH`, checkpoints, multiple statements and writes are refused.

## What the index contains

- `index.db`: facts, names of Orchestrator objects, account names that ran jobs, and Config values with credential-like values redacted.
- `src/`: a copy of each package's project tree, including any hard-coded secrets that AI-SEC-001 reports. Left out of the copy: images, files over 50 MB, and names Windows cannot hold or that differ only by case (the coverage detail lists them). Packages with no `project.json` (agents, flows) have no copy; their card says so.
- `packages/`: the downloaded `.nupkg` files.

Treat `INDEX_DIR` like the source repository: same access controls, same retention. Do not paste rows from it into external services.

The script refuses to write through symbolic links inside `INDEX_DIR` (`src/`, `packages/`, `work/`, `reports/`, `cards/`), and never reads `INDEX_DIR` back as source when it sits inside a source tree. `INDEX_DIR` belongs to the tool: anything placed inside its `src/`, `packages/`, `marks/`, `work/`, `cards/` or `reports/` folders may be replaced or removed, and a re-export replaces edits made to an earlier export. Keep notes and other files outside it. Outside those folders, it writes and deletes only what it owns:

- Only `crawl` and `extract` create an index, and only in a new or empty folder. A folder holding anything else is refused, and every other command refuses a folder with no index.
- `cards` removes only files that are cards and that it listed as written last time (`cards/.cards-written`), never a folder, and never writes through a link. It checks `INDEX.md` and every card name before removing anything, and stops when a name is taken by a file it did not write.
- `export --out` never writes through a link, into a file with other hard links, onto a file of the index (`index.db`, `index.lock`, `INDEX.md`, `src/`, `packages/`, `work/`, `cards/`, `marks/`), or onto an input of the index (a supplied package, or a file in an indexed source folder). An existing file is replaced only if it is an earlier export of this tool (a fingerprint file, SARIF log or CycloneDX bill of materials it wrote) or empty.
- A source tree is written to a staging folder and swapped in only when complete. `marks/` records, for each copy in `src/`, the digest of the package it was copied from and the paths and file hashes it holds: a copy that does not match, or was changed, is rebuilt.
- One writing command (`crawl`, `extract`, `analyze`, `review`, `cards`, `summary`) runs at a time per index. The lock is an exclusive SQLite lock on `INDEX_DIR/index.lock`, which the operating system releases when the process ends, however it ends; `index.lock.info` names the holder. An index written by an earlier version is upgraded once, under the same lock, by the first command that opens it. A folder or link named `index.lock` is refused, never removed. On a network file system that does not support file locks, run one writing command at a time yourself.
- An index holds one tenant: by organization and tenant id once the CLI has reported them (a later login that does not report them is refused), else by name, and by host when known. A crawl logged in to another tenant is refused.
- A reading command (`status`, `query`, `impact`, `landscape`, `export`, `diff`) on an index at the current schema writes nothing to `index.db`. On an older index, the first of them upgrades it once (`query` only after accepting the statement). `landscape` writes its page to `reports/`, and `export --out` writes the file named.
- An `index.db` that is a SQLite database but not an index is refused, never changed. A new index is set up in one transaction, so a first run that stops part way leaves an empty database, not a half-made one.
- `--nupkg DIR` reads only regular files: a link named like a package is skipped.

## When a crawl partly fails

Each inventory (processes, assets, queues, buckets, triggers, machines, jobs) is replaced only when all of its list calls succeed. On a failure the previous rows stay, `status` lists the error with the CLI's reason, and `meta.inventory_<type>_ok = 0` makes the review rules that depend on it skip themselves rather than report everything as missing. The review report lists those rules as `skipped:` with the reason, not as 0.

When the account cannot open some folders, the per-folder stage is skipped (one locked folder already makes those lists incomplete). `crawl`, `status`, the review report and `INDEX.md` say how many folders were locked and which rules that switched off.

A crawl that is stopped part way is never mistaken for a finished one. Each crawl clears the previous finish time and marks every inventory unread when it starts, and saves its stage and errors as it goes. `status`, the review report and `INDEX.md` then open with "Crawl started T did not finish (stopped during: STAGE)", and every check that needs Orchestrator data is skipped, even those whose own list was read.

Counts from an inventory the last crawl did not read are shown as unknown, not as the previous crawl's numbers: run counts and enabled triggers in `impact`, cards and `INDEX.md`, and machines in `landscape`. A job list cut at `--max-jobs` turns off AI-RUN-001 and AI-RUN-002: a capped list cannot show that a process is idle, nor its failure rate.
