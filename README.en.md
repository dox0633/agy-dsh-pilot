# agy-dsh-pilot

**Zero-dependency commander bridge & MCP server** enabling **Antigravity, Claude Code, and Codex** to orchestrate a local **DeepSeek Harness (DSH) Desktop** instance as a live, visible execution sub-agent.

[简体中文](./README.md)

---

## Key Capabilities

1. **Zero Dependencies, Cross-Platform Ready**: Built purely on Node.js 22+ built-in modules (`node:http`, `node:crypto`, `node:fs`, `node:readline`). Works identically on Windows, macOS, and Linux.
2. **Non-Intrusive Concurrent Model Probing (`pilot_probe_models`)**: Probes candidate models directly via Harness `ctx.llm.stream` without creating junk sessions. Aborts on first token to save credits, classifies failures (`quota_exhausted`, `rate_limited`, `auth_failed`, `model_unavailable`, `network_error`), and ranks healthy models fastest-first.
3. **Cross-Provider `high+` Reasoning Alignment**: Pass `reasoning_effort: "high+"` to automatically select each provider's highest supported reasoning tier (`max` → `ultra` → `xhigh` → `extra_high` → `high` → `on`, gracefully omitted if unsupported).
4. **Seamless Mid-Run Model Failover (`fallback_models`)**: If the active model hits quota exhaustion, HTTP 429 rate limits, or transient 503 errors mid-run, the plugin automatically switches the **same Harness Desktop session** to the next backup model (inheriting aligned `high+` reasoning), resumes in place, and returns a full `model_switches` audit trail. User-aborted turns never auto-resume.
5. **Evidence & Local Checks**: Snapshots workspace files before dispatch, reports `created` / `modified` / `deleted` files on completion, and executes your `checks` commands automatically.

---

## Quick Start (2 Steps)

### Option A: Install directly inside DeepSeek Harness Desktop

1. Open **DeepSeek Harness Desktop** → **Plugins** → **Add plugin**.
2. Enter the repository reference (`github:dox0633/agy-dsh-pilot`) or paste the local cloned folder path, click **Install**, and **Enable**.
   - On activation, the plugin automatically registers `agy-dsh-pilot` into detected Antigravity, Claude Code, and Codex MCP configs (creating `.bak-agy-dsh-pilot` backups first).
3. **Restart Antigravity once** (or open a new chat in Claude Code / Codex).

### Option B: Clone & Run Setup via CLI

```bash
git clone https://github.com/dox0633/agy-dsh-pilot.git
cd agy-dsh-pilot

# Register MCP server for Antigravity, Claude Code & Codex
npm run setup

# Add the cloned folder in Harness Desktop → Plugins → Add plugin and enable it
# Verify live connectivity
npm run doctor
```

To uninstall cleanly: remove the plugin in Harness Desktop and run `npm run remove`.

---

## Exposed MCP Tools (`pilot_*`)

| Tool | Purpose |
| :--- | :--- |
| `pilot_health` | Check live host plugin connectivity, version, PID, and features |
| `pilot_list_workspaces` | List workspaces registered in Harness Desktop sidebar |
| `pilot_ensure_workspace` | Create (optional) and register/rename a workspace folder |
| `pilot_list_models` | List all configured providers, models, and reasoning tiers |
| `pilot_probe_models` | Concurrently probe candidate models and rank healthy ones by TTFT |
| `pilot_dispatch` | Dispatch tasks or follow-ups (`followup` / `steer`) with `high+` reasoning, `fallback_models` failover, and `checks` |
| `pilot_wait` | Wait for completion or user input; returns `final_text`, `model_switches`, and `evidence` |
| `pilot_status` | Non-blocking run status, active model, switches, and recent events |
| `pilot_read_session` | Read recent messages and tool calls of a Harness session |
| `pilot_cancel` | Cancel an active run/session and clear pending fallback models |

---

## Security Model

- **Loopback-only HTTP (`127.0.0.1`)** on a dynamic ephemeral port with a fresh **256-bit random Bearer token** per launch written to `~/.agy-dsh-pilot/runtime.json` (`0600`) and cleaned up on exit.
- **No credential access**: Never reads, copies, or stores your API keys. All inference runs strictly through your local Harness Desktop configuration.

---

## Tests

```bash
npm test
```

## License

[MIT](./LICENSE)
