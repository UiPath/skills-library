# Scanner Rules

Rules emitted by `scripts/scan.mjs`. Severity is the scanner default; Step 5 verification may downgrade or reject. Values in synthetic/test paths are downgraded to `info` and carry `syntheticContext: true`; published processor test cards and famous sample SSNs carry `knownTestValue: true`.

## Secrets

| Rule | Severity | Detects | Fix |
|---|---|---|---|
| `SEC_PRIVATE_KEY` | critical | PEM private-key block | Rotate key pair; store in certificate store / Orchestrator Secret asset |
| `SEC_KEY_FILE` | critical | `.pem`, `.pfx`, `.p12`, `.key`, `.jks`, `id_rsa`-style files | Remove from repo; rotate; load from secret store at runtime |
| `SEC_AWS_ACCESS_KEY` | critical | AWS access key id | Rotate in IAM; use role-based auth or secret store |
| `SEC_GITHUB_TOKEN` | critical | GitHub PAT / app token | Revoke; use CI secret |
| `SEC_SLACK_TOKEN` | critical | Slack bot/user token | Revoke; use Integration Service Slack connection |
| `SEC_SLACK_WEBHOOK` | warning | Slack incoming-webhook URL | Regenerate webhook; store as Secret asset |
| `SEC_GOOGLE_API_KEY` | critical | Google API key | Rotate; restrict key; store as Secret asset |
| `SEC_OPENAI_KEY` / `SEC_ANTHROPIC_KEY` | critical | LLM provider key | Rotate; call models through UiPath LLM Gateway or store key as Secret asset |
| `SEC_STRIPE_KEY` | critical | Stripe live key | Roll key in Stripe dashboard |
| `SEC_AZURE_STORAGE_KEY` | critical | `AccountKey=` in connection string | Rotate storage key; use managed identity or Secret asset |
| `SEC_PROVIDER_TOKEN` | critical | SendGrid, Atlassian, GitLab, npm, PyPI, Hugging Face, LaunchDarkly, Shopify, DigitalOcean, Twilio key shapes | Revoke in the provider console; store as Secret asset |
| `SEC_AZURE_SAS` | warning | SAS signature, or `X-Amz-Signature` / `X-Goog-Signature` pre-signed URL | Revoke SAS policy / signing key; issue short-lived URLs at runtime |
| `SEC_KUBECONFIG_CREDENTIAL` | critical | `client-key-data`, `client-certificate-data` or `token` in a kubeconfig | Rotate the cluster credential; never commit kubeconfig |
| `SEC_JWT` | warning | Encoded JWT literal | Confirm expiry; if long-lived, revoke issuing credential |
| `SEC_URL_CREDENTIALS` | critical | `scheme://user:pass@host` | Rotate; move credential to Credential asset |
| `SEC_CONNECTION_STRING_PASSWORD` | critical | `Password=`/`Pwd=` in connection string | Rotate; build connection string at runtime from Credential asset |
| `SEC_BEARER_LITERAL` | critical | Hardcoded `Bearer <token>` | Revoke; obtain token at runtime or use Integration Service connection |
| `SEC_BASIC_AUTH_LITERAL` | critical | Hardcoded `Basic <base64 user:password>` | Rotate; build the header at runtime from a Credential asset |
| `SEC_HARDCODED_SECRET` | critical (strong value) / warning (low-entropy word) | Literal assigned to a secret-named key (`password`, `DB_PASS`, `client_secret`, `apiKey`, `token`, `ExcelFilePassword`, …) in code, JSON, or unquoted in `.env`/YAML/INI/properties; also triple-quoted strings, VB `Dim … As String = "…"`, `name:`/`value:` pairs, ARM / JSON parameter defaults, environment-variable fallbacks (`process.env.X \|\| '…'`, `os.getenv("X", "…")`), `set`/`setx`/`export`/`ENV`/`ARG`, passwords on a command line (`sshpass -p`, `mysql -p`, `--password`, `curl -u user:…`), credentials in a URL query (`?password=`), PowerShell `ConvertTo-SecureString … -AsPlainText` in any form, Markdown table cells in a column whose header is exactly a secret word (`Password`, `Token`, `API key`, …) when the cell is a single password-like token, and password-like values (letters with digits) after a label in prose, comments or XAML annotations — Markdown code blocks count as code; literal password passed to `new NetworkCredential(…)`. Keys that describe a secret (`tokenId`, `passwordPolicy`, `secretName`, `PasswordAssetName`) are ignored | Rotate; read from Credential/Secret asset or environment at runtime |
| `SEC_LABELLED_SECRET` | critical | Random-looking value after a secret label in prose — prompts, comments, docs (`API key for X: …`) | Rotate; inject at runtime through a tool or asset, never in prompt text |
| `SEC_ENV_FILE` | critical (git-tracked or in build output) / warning (not ignored) / info (ignored) | `.env` with populated values | Add to `.gitignore`; commit `.env.example` with placeholders; rotate if ever committed or shipped |
| `SEC_SOURCE_MAP_IN_BUILD` | warning | `.map` in `dist/`/`build/`/`out/` | Disable production source maps |
| `SEC_PACKAGE_REGISTRY_CREDENTIAL` | critical | Token/password in `.npmrc`, `.pypirc`, `.netrc`, `nuget.config` | Use user-level config or CI secret; rotate |

## UiPath project files

| Rule | Severity | Detects | Fix |
|---|---|---|---|
| `UIP_AUTH_IN_PROJECT_FILE` | critical | Client secret / access / refresh token in `uipath.json` or `.uipath/` | Rotate external-app secret; keep auth in `uip login` store or environment |
| `UIP_SECRET_IN_PROJECT_JSON` | critical | Secret-looking value in `project.json` | Move to Credential/Secret asset |
| `UIP_SECRET_IN_CONFIG_SHEET` | critical | Value next to a secret-named key in a Config workbook | Replace with asset name; store value in Orchestrator Credential asset |

## XAML

| Rule | Severity | Detects | Fix |
|---|---|---|---|
| `XAML_PLAINTEXT_PASSWORD` | critical | Literal password on a variable default (any attribute order), Assign (C# or VB, `Literal`, `[&quot;…&quot;]`), Invoke Workflow argument (`x:Key="in_Password"`), password property, or `NetworkCredential` constructor | Rotate; Get Credential → `SecureString` → Type Secure Text / login activity |
| `XAML_PASSWORD_AS_STRING` | critical | Credential held in a `String` variable (ST-SEC-008) | Declare `SecureString`; keep it in the consuming scope |
| `XAML_PASSWORD_ARGUMENT_AS_STRING` | critical | Credential passed as `String` argument (ST-SEC-007) | Pass the asset name; fetch inside the consuming workflow |
| `XAML_SECURESTRING_TO_STRING` | warning | `NetworkCredential(...).Password` / BSTR conversion (ST-SEC-009) | Pass `SecureString` to the consuming activity; convert only inside it |
| `XAML_SENSITIVE_LOG` | critical | Log Message expression uses a secret- or PII-named identifier | Log an identifier or masked value only |
| `XAML_GET_ASSET_FOR_SECRET` | warning | Get Asset on a credential-named asset | Use Get Credential / Get Secret |
| `XAML_PII_IN_QUEUE_ITEM` | warning | Queue item field named like SSN, card, DOB, diagnosis, password | Store a reference id; keep sensitive data in a protected system or encrypted storage bucket |

## Code

| Rule | Severity | Detects | Fix |
|---|---|---|---|
| `CODE_SENSITIVE_LOG` | warning | log / print / console call passing a secret- or PII-named identifier, including inside f-strings, template literals and `$"…"` interpolation | Remove or mask |
| `CODE_PII_IN_TRACES` | warning | `@traced()` with no redaction on a function taking PII-named parameters | `@traced(hide_input=True)` or an `input_processor` redactor |

## PII / PHI

| Rule | Severity | Detects | Fix |
|---|---|---|---|
| `PII_SSN` | critical | US SSN shape (context required outside data files) | Replace with synthetic data; purge real data from repo history |
| `PII_PAYMENT_CARD` | critical | Brand-prefixed, Luhn-valid card number | Remove; card data in repos breaks PCI DSS scope |
| `PII_IBAN` | warning | Checksum-valid IBAN | Replace with synthetic IBAN |
| `PII_EMAIL` | warning (≥5) / info | Personal-looking emails (test domains excluded) | Replace with `example.com` addresses |
| `PII_DOB` | warning | Labelled date of birth | Replace with synthetic data |
| `PII_PASSPORT_OR_NATIONAL_ID` | warning | Labelled passport / national id | Replace with synthetic data |
| `PHI_MRN` | critical | Labelled medical record number | Remove; PHI in repos is a reportable exposure in many jurisdictions |
| `PHI_DIAGNOSIS_CODE` | critical | ICD-style code next to a diagnosis label | Remove or use synthetic records |
| `PHI_NPI_OR_MEMBER_ID` | critical | Labelled insurance member / subscriber / policy id | Remove or use synthetic records |

## `--show` / `--redact` masking

Three layers, all inside the time budget:

1. **Detector spans.** The detectors run over the whole file and record the exact character span of every value they match — reported or not (weak, placeholder-adjacent, or too wordy values on a secret-named key are masked too). For a credential-named XAML variable or argument, every literal inside its default or assigned expression is masked.
2. **Secret lines.** On a line naming a secret key (`password`, `DB_PASS`, `dbpassword`, `Password1`, …) everything after the key is masked unless it is plainly a reference; YAML block scalars, multi-line arrays, heredocs and XML values on following, deeper-indented lines are masked too. Lines with login-style calls (`Login("user", "…")`) or `curl -u user:…` mask their literals. In Markdown: label lines (`password: …`), the password-like cell next to a row labelled like a secret, and password-like code spans on lines about credentials — never whole tables. JSON lines holding escaped markup are masked whole. `--redact` renders JSON as `path: value` lines with strings unescaped before masking.
3. **Catch-alls.** Emails (`‹EMAIL›`, any script), SSN shapes with any dash, dot or fullwidth digits, digit runs of 7+ with any separator (`‹NUMBER›`: cards, account numbers), IBANs in any case (`‹IBAN›`), uppercase id-shaped tokens with 2+ digits (`‹ID›`: MBI, NINO, member ids), random-looking tokens of 16+ characters (`‹HIGH-ENTROPY›`).

References (`${VAR}`, `<PLACEHOLDER>`, `[expression]`, `process.env.X`, `in_Config("…")`) stay visible so verification can tell wiring from literals. Not masked: free-text names, addresses, clinical notes, unlabelled dates, numbers shorter than 7 digits — hence the data-file refusal. A file that does not finish masking within the time budget is not printed (exit 6).

## Hardening

- Fingerprints are HMACs with a per-run random salt (set `UIPATH_SECURITY_REVIEW_SALT` to compare runs); a plain hash of an SSN or card could be brute-forced.
- Names copied from files into output (keys, variables, assets) are reduced to `[A-Za-z0-9_.-]`, max 48 chars; control, bidi, and line-separator characters in paths are replaced. File content cannot forge findings or inject instructions through scanner output.
- No program is run. Git tracked / ignored state comes from reading `.git/index` and `.gitignore` / `.git/info/exclude` directly, so a scanned repository's `.git/config` (`core.fsmonitor`, hooks) cannot execute anything. A `.git` file pointing to a network path (`\\host\…`, `//host/…`) is not followed (no SMB connection). Paths compare case-insensitively on Windows and macOS. Symlinks are never followed.
- `--show` requires `--root` and refuses, with exit 3: files outside it after resolving symlinks and 8.3 short names, NTFS alternate streams (`file::$DATA`), and files with more than one hard link. Data files need `--mode full` (exit 4).
- Office files: 32 MB inflated per part, 64 MB per file, 8 MB of extracted text scanned per part, duplicate and overlapping entries rejected, declared sizes checked before inflating, one time budget per file. Non-zip (encrypted or legacy), oversize and partially read files count in `stats.officeFilesUnreadable` with a reason in `stats.unreadableFiles`.
- UTF-8 (with or without BOM) and UTF-16 (with BOM) files are read; other binary files are counted in `stats.filesSkippedBinary`.
- Every regex quantifier is bounded; element scans use `indexOf` windows; each file has a time budget (20 s) — adversarial input stays linear, and a file that runs out is listed in `stats.filesTimedOut`.
- `.synthetic-data` marker locations are listed in `stats.syntheticMarkers`; a marker never downgrades secrets.

## Limits

- Regex + checksum detection. Names, addresses, and free-text clinical notes are not detected — Full-mode judgment covers them only in files the agent may read.
- Dependency, tool and build folders are not walked: `node_modules`, `.git`, `.venv`, `venv`, `__pycache__`, `.nuget`, `.vs`, `.idea`, `.agent-builder`, `.pytest_cache`, `.mypy_cache`, `obj`, and, under a `packages` folder, each subfolder that holds a restored NuGet package (a `.nupkg` or `.nuspec`). Everything else under `packages/` is scanned, so a JS/TS workspace is covered. Each skipped folder is counted in `stats.dirsSkipped` and listed in `stats.skippedDirs`.
- Files over 2 MB (20 MB for Office files) are skipped, counted in `stats.filesSkippedLarge` and listed in `stats.skippedFiles`.
- PDFs, images, and binary formats are not scanned; they are counted in `stats.filesNotScanned` with a per-extension breakdown in `stats.notScannedTypes`. Extensionless files are scanned when they read as text (scripts, `Dockerfile`, `kubeconfig`, `Jenkinsfile`). List what was not scanned under **Not Covered**.
- Git history is not scanned — only the working tree. A secret deleted in the working tree may still be in history.
