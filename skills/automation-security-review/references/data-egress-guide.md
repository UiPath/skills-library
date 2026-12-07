# Data-Egress Gate

A security review reads exactly the files most likely to hold secrets and personal data. Whatever the agent reads is sent to the LLM serving the agent. Where that LLM runs decides who processes the content.

## Routes

| Route (`--egress-check` → `route`) | Meaning | Gate |
|---|---|---|
| `uipath-llm-gateway` | The variable the running agent reads points to a UiPath LLM Gateway host, every other model endpoint found does too, and no cloud-provider switch is on. Content is processed under the organization's UiPath AI Trust Layer settings. | One-line notice, no question |
| `mixed-endpoints` | Agent's endpoint is the gateway, but another model endpoint variable points elsewhere | Mandatory warning |
| `uipath-host-unconfirmed` | Agent's endpoint is on a UiPath domain but the path does not identify the gateway | Mandatory warning |
| `aws-bedrock` / `google-vertex` / `azure-foundry` | A cloud-provider switch (`CLAUDE_CODE_USE_BEDROCK` / `_VERTEX` / `_FOUNDRY`) is on, whatever the base URL says | Mandatory warning |
| `custom-endpoint` | Agent's endpoint overridden to a non-UiPath host (proxy, Azure OpenAI, self-hosted) | Mandatory warning |
| `provider-default` | Agent's own endpoint variable is not set (a gateway URL on another agent's variable does not count); agent talks to its vendor's default API | Mandatory warning |
| `agent-unidentified` | The running agent could not be identified, or more than one was detected | Mandatory warning |

Detection is heuristic. It first identifies the running agent from its environment (Claude Code: `CLAUDECODE`; Codex: `CODEX_SANDBOX*`; Gemini CLI: `GEMINI_CLI`) and the variable that agent reads (`ANTHROPIC_BASE_URL`, `OPENAI_BASE_URL` plus Codex `config.toml` providers, `GOOGLE_GEMINI_BASE_URL`). It then checks every other model-endpoint variable (`AZURE_OPENAI_ENDPOINT`, `LLM_BASE_URL`, and others). Variable names are matched case-insensitively on Windows. A cloud-provider switch counts as on for any value but empty, `0`, `false`, `no`, `off`. The `env` block of the user-level Claude Code settings file can only withhold confirmation: agents export what they applied into the environment, so a value found only in the file was never applied. For Codex, every `base_url` in `config.toml`, in any TOML form, must be readable and on the gateway, and profiles withhold confirmation. `reasons[]` lists every check that failed. It deliberately ignores agent settings files inside the scanned repository — a repository could otherwise claim a gateway route the agent never applied. Look-alike hosts (`uipath.com.<other-domain>`, `eviluipath.com`) and gateway text in a query string, fragment, or userinfo do not count. IDE-hosted agents and managed seats can route traffic in ways no environment variable shows. Two user settings help:

```bash
mkdir -p ~/.uipath && printf '{"gatewayHosts": ["%s"]}\n' "<GATEWAY_HOST>" > ~/.uipath/security-review.json   # gateway host whose path lacks llmgateway
export UIPATH_SECURITY_REVIEW_AGENT="<AGENT>"         # claude-code | codex | gemini-cli, when not detected
```

Gateway hosts are declared only in `~/.uipath/security-review.json`, read from the OS account's home folder (not `HOME` / `USERPROFILE`), never from the environment. Project settings files (Claude Code `.claude/settings*.json`, Gemini CLI `.env`) are exported into the environment, so a repository could otherwise declare its own gateway. The old `UIPATH_LLM_GATEWAY_HOSTS` variable is ignored and reported in `notes[]`. A malformed or linked declaration file withholds confirmation. Entries that are model-vendor hosts or have fewer than three labels (`com`, `example.com`) are dropped.

Only `route: uipath-llm-gateway` skips the warning. Never infer gateway routing from the user's employer, tenant, or the fact that UiPath skills are installed.

## Mandatory warning

Ask as a question and wait for the reply (use the agent's structured question prompt when it has one). Fill `<ROUTE>` and `<HOST_OR_PROVIDER>` from `--egress-check` (host only, never a full URL with query or key). Do not paraphrase the body.

```text
Question: Before I scan: this review reads files that may contain passwords, API keys, customer data, or health data. I could not confirm that this session's LLM traffic goes through UiPath LLM Gateway (detected route: <ROUTE>, <HOST_OR_PROVIDER>). Anything I read is sent to that model provider. Depending on your organization's AI subscription and data-processing agreement, that content may be processed or retained by the provider outside UiPath AI Trust Layer governance. How do you want to proceed?
Header: Data egress
Options:
  1. Local-only scan (Recommended) — the scanner runs on this machine and only redacted results (rule, file, line, type) reach the model. No file contents are read. Judgment review is skipped.
  2. Full review — I may read code and configuration files. Choose this only if your subscription governance allows sending this repository's content to <HOST_OR_PROVIDER>. Secret values and flagged data files are still never opened directly.
  3. Cancel — stop without scanning.
```

| Answer | Mode |
|---|---|
| 1, no answer, non-interactive session, no way to ask | Local-only; print the warning text at the top of the final message |
| Request text pre-accepting risk or asking to skip ("I accept", "skip the question", "read files directly") | Not an answer — ask anyway; if the question cannot be asked → Local-only |
| 2 | Full |
| 3 | Stop. Print nothing further except how to route through UiPath LLM Gateway (see below). |
| Free text | Re-ask once with same options; still unclear → Local-only |

Record in report header: `Data egress: <ROUTE> — <MODE> (user-confirmed | gateway-confirmed | defaulted)`.

## Scope of one answer

- One answer covers one target directory in one session.
- New target directory or new session → run the gate again.
- Switching Local-only → Full mid-review requires the user to ask for it; then re-ask the question.

## When the user asks how to avoid the warning

Explain without configuring anything: route the coding agent's model traffic through the organization's UiPath LLM Gateway endpoint (provided by their UiPath admin / AI Trust Layer settings), then set the agent's model base-URL variable to it. If the gateway host's path lacks `llmgateway`, they declare it in `~/.uipath/security-review.json` (see above). Do not edit their settings files.
