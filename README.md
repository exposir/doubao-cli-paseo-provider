<div align="center">
  <img src="icon.png" width="112" alt="Doubao CLI provider for Paseo">
  <h1>Doubao CLI for Paseo</h1>

[![License: MITNC-1.1](https://img.shields.io/badge/License-MITNC--1.1-red.svg)](https://github.com/the-shop/mitnc/blob/v1.1/LICENSE)
  <p><strong>Bring ByteDance's official <code>doubao</code> coding agent into Paseo</strong> — streaming turns, native resume, dynamic model discovery, and a zero-dependency ACP v1 driver.</p>
  <p>
    <a href="https://paseo.sh/plugins/exposir/doubao-cli"><img alt="Paseo Plugin Registry: Listed" src="https://img.shields.io/badge/Paseo_Registry-listed-16a34a"></a>
    <a href="https://github.com/exposir/doubao-cli-paseo-provider/actions/workflows/ci.yml"><img alt="CI" src="https://github.com/exposir/doubao-cli-paseo-provider/actions/workflows/ci.yml/badge.svg"></a>
    <img alt="Paseo 0.15+" src="https://img.shields.io/badge/paseo-%3E%3D0.15-6f42c1.svg">
    <img alt="Node 22+" src="https://img.shields.io/badge/node-%3E%3D22-5fa04e.svg">
    <img alt="Zero Runtime Dependencies" src="https://img.shields.io/badge/runtime_deps-0-0ea5e9.svg">
    <img alt="License: MIT" src="https://img.shields.io/badge/license-MIT-blue.svg">
  </p>
  <p>
    <a href="https://paseo.sh/plugins/exposir/doubao-cli"><strong>Paseo Plugin Registry</strong></a> ·
    <a href="https://github.com/getpaseo/paseo/discussions/11458">Community Discussion</a> ·
    <a href="README.zh-CN.md">简体中文</a> ·
    <a href="docs/PRODUCTION.md">Production notes</a> ·
    <a href="docs/TESTING.md">Testing</a> ·
    <a href="CHANGELOG.md">Changelog</a>
  </p>
</div>

> [!TIP]
> **Listed in the official [Paseo Plugin Registry](https://paseo.sh/plugins/exposir/doubao-cli)** (`exposir/doubao-cli`). Install directly in Paseo (**Settings → Plugins**) or with one command: `paseo plugin add exposir/doubao-cli`.

<p align="center">
  <img src="docs/assets/demo.gif" width="860" alt="Doubao CLI running inside Paseo in ACP mode: streaming diagnosis, interactive Edit diff and Bash approvals, and verified fix">
  <br>
  <sub><em>Doubao 2.1 Pro running in Paseo (ACP mode): live bug diagnosis, interactive Edit diff &amp; Bash approvals, and verified output.</em></sub>
</p>

## Quick start

Make sure the official `doubao` CLI is installed and signed in on your Paseo daemon host (`doubao auth status` exits `0`), then install from the [Paseo Plugin Registry](https://paseo.sh/plugins/exposir/doubao-cli):

```bash
paseo plugin add exposir/doubao-cli
paseo plugin ls
paseo run --provider doubao "Reply with exactly: PONG"
```

Interactive Edit/Bash approval prompts, structured questions, image vision, slash commands, reasoning streams, and `stdio` MCP forwarding work out of the box via the default built-in **ACP** driver (`doubao acp serve`). Need the zero-idle-RSS per-turn headless CLI instead? Opt into `stream-json` in your daemon environment:

```bash
export DOUBAO_PASEO_TRANSPORT=stream-json
```

<details>
<summary>Install from source (local development)</summary>

```bash
git clone https://github.com/exposir/doubao-cli-paseo-provider.git
cd doubao-cli-paseo-provider
npm install
paseo plugin install .
```

</details>

---

## Why this exists

This plugin connects Paseo to Doubao CLI. The default native **ACP** transport connects to
`doubao acp serve` for interactive approval, slash commands and cloud skills, reasoning, plans,
image vision, and conversation replay. The optional `stream-json` transport runs one headless
process per turn and resumes with the session ID assigned by Doubao.

## Features

| | |
| --- | --- |
| **Streaming turns** | `stream_event` deltas are coalesced into a small number of timeline updates, not one per token. |
| **Native resume** | ACP restores bound cloud sessions with `session/load`. `stream-json` continues with `--resume`. |
| **Native ACP parity** | Default ACP supports interactive tool approvals, image files for Doubao Read vision, interactive questions, workspace text callbacks and `systemPrompt`. |
| **Dynamic catalogue** | Models, per-model effort levels and defaults come from `doubao model list --output-format json`. No hard-coded names, no locale-dependent parsing. |
| **Session discovery** | Paseo receives sessions from `doubao --list --output-format json` or ACP `session/list`. |
| **Tool cards** | `tool_use` / `tool_result` become Paseo tool cards (shell, read, write, edit, search, fetch) with running/completed/failed states. |
| **No global queue** | A long turn never blocks catalogue reads, configuration changes or other sessions. |
| **Resource guards** | Concurrency cap, turn deadline, stall watchdog, byte caps and a free-disk floor. |
| **Bounded discovery** | Every probe has a timeout, so a broken CLI cannot hang the provider catalogue. |
| **Clean teardown** | Children are tracked, signalled on exit, and swept on the next start after a hard kill. |

## How it works

```mermaid
flowchart LR
    A[Paseo client] -->|WebSocket| B[Paseo daemon]
    B --> C[doubao provider plugin]
    C -->|stream-json per turn or ACP stdio| D[doubao CLI]
    D -->|NDJSON / JSON-RPC 2.0| C
    C -->|timeline & permission events| B
    B --> A
```

Two transports are built in (zero extra runtime dependencies):

- **`acp` (default)** — speaks bidirectional JSON-RPC 2.0 directly to `doubao acp serve`, reclaims idle processes automatically, and transparently reloads bound cloud sessions via `session/load`.

- **`stream-json` (opt-in via `DOUBAO_PASEO_TRANSPORT=stream-json`)** — spawns one CLI process per turn with the prompt piped on stdin (`-p -`) and resumes via `--resume <native-id>`:

```bash
doubao --resume <native-id> -p - --output-format stream-json \
       -C <workspace> --model <id> --effort <level> --permission-mode <mode>
```

| Capability | `acp` (default) | `stream-json` (`DOUBAO_PASEO_TRANSPORT=stream-json`) |
| --- | --- | --- |
| Process model | Persistent stdio session, reclaimed after 5 min idle | 1 process per turn, 0 idle RSS |
| Native session resume | `session/load` (transparent hot reload) | `--resume <native-id>` |
| Interactive tool approvals | Yes (`session/request_permission` → `paseo permit`) | No (headless CLI auto-denies server approvals) |
| Interactive questions | Yes (`elicitation/create` → Paseo `question`) | No |
| Image input | Real Doubao Read vision via session-private temp files | Text summary |
| Workspace text & `systemPrompt` | `resource_link` + `fs/read_text_file` (64 KiB cap) & clean first-turn `systemPrompt` | Prompt text formatting |
| Slash commands, skills, plans, reasoning | Yes (`command` vs `skill` kinds, reasoning stream, plan updates) | No |
| `stdio` MCP forwarding | Yes | No |

## Requirements

| Requirement | Version |
| --- | --- |
| Paseo | >= 0.15.0 (typechecked against 0.15.0, 0.17.6, and 0.18.1) |
| Node | >= 22 |
| Doubao CLI | installed and logged in (`doubao auth status` exits 0) |

## Usage

```bash
# one shot
paseo run --provider doubao "Explain the architecture of this repository"

# pick a model and a reasoning level
paseo run --provider doubao --model <model-id> --thinking max "Refactor the data layer"

# continue an agent
paseo send <agent-id> "Add tests for the change"
```

Model ids and effort levels are whatever the CLI reports for your account:

```bash
doubao model list --output-format json
```

## Resource guards

Every limit is enforced in the provider, so a runaway turn cannot take the daemon's memory or
the host's disk with it.

| Limit | Default | When hit |
| --- | --- | --- |
| `maxConcurrentTurns` | 4 | active turns across both transports and all connections. Extra prompts fail with `TOO_MANY_TURNS` |
| `maxTurnMs` | 30 min | turn stops with `TURN_TIMEOUT` |
| `stallTimeoutMs` | 10 min | silent turn stops with `TURN_STALLED` (strictly above Doubao's 5 min tool wait). ACP pauses this timer while approval is pending |
| `idleRuntimeMs` (ACP) | 5 min | idle CLI process exits. The session reconnects on the next prompt or configuration change |
| `maxAssistantBytes` | 4 MiB | assistant text is capped across the whole turn, including across tool calls. ACP gives reasoning a separate budget of the same size. Truncation respects UTF-8 boundaries and adds a marker |
| `maxStderrBytes` | 64 KiB | error detail is cut and marked |
| `maxPromptBytes` | 1 MiB / 262,144 code points | rejected with `PROMPT_TOO_LARGE` |
| `minFreeDiskBytes` | 512 MiB | refused with `DISK_LOW` |

Tool card output is capped at 64 KiB per call, so a chatty command cannot bloat the daemon.
Both transports can cancel the wait for the disk probe. If `statfs` takes longer than five
seconds, the provider logs a warning and continues the turn.

Tune without rebuilding:

```bash
export DOUBAO_PASEO_MAX_TURNS=1
export DOUBAO_PASEO_MIN_FREE_DISK_MB=1024
```

| Environment variable | Limit |
| --- | --- |
| `DOUBAO_PASEO_TRANSPORT` | `acp` (default, `doubao acp serve`) or `stream-json` |
| `DOUBAO_PASEO_MAX_TURNS` | `maxConcurrentTurns` |
| `DOUBAO_PASEO_MAX_TURN_MS` | `maxTurnMs` |
| `DOUBAO_PASEO_STALL_MS` | `stallTimeoutMs` |
| `DOUBAO_PASEO_IDLE_MS` | `idleRuntimeMs` (ACP only, `0` disables idle reclamation) |
| `DOUBAO_PASEO_MAX_TEXT_BYTES` | `maxAssistantBytes` |
| `DOUBAO_PASEO_MAX_STDERR_BYTES` | `maxStderrBytes` |
| `DOUBAO_PASEO_MAX_PROMPT_BYTES` | `maxPromptBytes` |
| `DOUBAO_PASEO_MIN_FREE_DISK_MB` | `minFreeDiskBytes` |

### ACP mode (default)

By default (or explicitly via `DOUBAO_PASEO_TRANSPORT=acp` / `createDoubaoProvider({ transport: "acp" })`),
the plugin uses the self-owned Doubao-native ACP v1 driver. It speaks JSON-RPC 2.0 directly to `doubao acp serve` (2.38.4+)
with zero extra runtime dependencies and supports Paseo **0.15.0**, **0.17.6**, and **0.18.1**. Launch
wrapping is available when the host offers `session.launch_wrap`. Set `DOUBAO_PASEO_TRANSPORT=stream-json`
to switch back to the per-turn headless CLI transport.

<p align="center">
  <img src="docs/assets/acp-approval.png" width="760" alt="Interactive Edit diff approval prompt in Paseo ACP mode">
  <br>
  <sub><em>Interactive Edit diff approval surfaced natively in Paseo when running in ACP mode.</em></sub>
</p>

```bash
# run E2E against a throwaway daemon using ACP
DOUBAO_PASEO_TRANSPORT=acp npm run e2e

# approve interactive tool requests in another terminal
paseo permit ls
paseo permit allow <agent-id>
```

- Commands such as `/compact` and account skills appear as soon as a new session is ready.
  ACP also forwards `stdio` MCP servers, interactive tool approvals (with command/path summaries
  in `paseo permit ls`), reasoning, plans, and tool cards (`shell`, `read`, `write`, `edit`,
  `search`, `fetch`, `think`, `switch_mode`).
- After five minutes of inactivity, the provider reclaims the ACP process (~150 MB typical
  RSS). The next prompt or configuration change loads a bound session without replay and reapplies
  its selected configuration where the server still offers those choices. A
  zero-turn session gets a new native ID because Doubao persists it after its first completed turn.
- Interrupts, timeouts, and session close resolve pending approvals/questions and send
  `session/cancel`. After five seconds without a reply, the provider stops the local POSIX process
  group and retains the ID of any bound session for the next load. Startup and crash failures
  include bounded stderr.
- The negotiated `prompt.image` capability turns image attachments into session-private
  temporary files (up to 20 MiB decoded per image, `0600` files inside a `0700` directory,
  cleaned up on session close and process exit) referenced for Doubao's native Read tool.
  The provider checks the prompt with its system header and estimated attachment paths before
  writing any image, then checks the final prompt before sending it. Image inputs go over the wire as text paths.
- `elicitation/create` maps to Paseo interactive questions (`kind: "question"`), including
  single-select, multi-select, free text and custom `:text` answers. `fs/read_text_file` serves
  bounded workspace text, while `resource_link` attachments share a cumulative 64 KiB prompt
  budget and safely fall back to text summaries for binary, oversized, or out-of-workspace files.
- Built-in commands (`init`, `review`, `compact`, `agent-new`) are classified separately from
  cloud skills (`command` vs `skill`). A new unbound session injects `systemPrompt` once on its
  first plain prompt (keeping the user timeline clean); slash commands and resumed sessions skip
  that injection.
- Provider metadata exposes the documentation URL, install URL and a version-aware
  `installation.inspect` probe.

### Reply rendering and session recovery

- Consecutive assistant blocks without a tool boundary share one message, keeping the reply
  and its disclaimer visible when Paseo collapses a turn. This works in both live transports and
  in ACP with `history: "replay"`. A non-prefix `stream-json` revision gets its own message ID.
- Leaked `<interaction_ask>` blocks become Markdown as text streams in. The sanitizer preserves
  fenced code, inline code spans, and indented code blocks. Each update extends the text already shown.
- ACP replay budgets each text item separately and evicts older text first when the replay
  budget fills. It removes the exact `[System instructions]` wrapper for the configured prompt.
  If future CLI versions emit non-text reply chunks, resources and images with URIs get readable
  text or links, and audio and images without URIs get text placeholders.
- Both transports accept either saved session-ID field. Switching transport can resume the same
  native session as long as the CLI can still load it.
- ACP tool cards recognize fetch URLs, retain search results and file creation contents or diffs,
  and carry approval command details into later updates. Generic shell titles use the first line
  of the command.

## Security

Run the plugin with the permissions you want to grant to the Doubao CLI. In headless `-p` mode,
workspace operations execute without interactive confirmation (both `ask_risky` and `ask_always`
were observed writing files in the workspace without prompting on doubao 2.38.4), while actions
that trigger a server-side approval request are automatically denied by the CLI and surfaced via
`permission_denials`.

If you need isolation, run the daemon or the workspace in a container, a sandbox, or under a
dedicated user. Do not point this provider at a directory where unattended writes are
unacceptable.

In `stream-json`, the provider stops a turn if its tool call would start a nested Doubao or Paseo
turn (`doubao ... -p`, `doubao ... --resume`, or `paseo run/send/...`) and marks the tool card as
canceled. A dismissible banner at session start explains how approvals work. Set
`DOUBAO_PASEO_SUPPRESS_NOTICES=1` to hide it in controlled environments.

## Development

```bash
npm install
npm run typecheck
npm test          # unit tests, no CLI needed
npm run test:live # unit tests + five real CLI checks
npm run e2e       # throwaway daemon: install, run, resume
npm run e2e:draw  # three-turn drawing flow
npm run soak      # 20 real turns: RSS, leaked processes, restart resume
npm run scenarios # everyday tasks, image generation, long task, concurrency cap
```

| Suite | Covers |
| --- | --- |
| `stream.test.ts` | NDJSON framing, CRLF, split UTF-8, deltas, result precedence, caps |
| `sanitize.test.ts` | streamed question tags, code protection, monotonic output across 128 UTF-8 split runs |
| `catalog.test.ts` | model list mapping, duplicate ids, TTL, single-flight, failure fallback |
| `sessions.test.ts` | `--list` mapping, persisted native ids |
| `args.test.ts` | argument order for fresh and resumed turns |
| `prompt.test.ts` | text, image, file, PR/issue, review formatting |
| `errors.test.ts` | stderr cleanup, error codes |
| `session.test.ts` | state machine against a fake CLI: resume, interrupts, timeouts, close |
| `provider.test.ts` | registration, capabilities, dispatch, concurrency, failure paths |
| `cli.test.ts` | last-protocol-line extraction, ACP flag stripping, version and `installation.inspect` probes |
| `limits.test.ts` | env overrides, invalid values, UTF-8 truncation |
| `performance.test.ts` | 20k deltas stay linear |
| `reaper.test.ts` | orphan sweep touches marked processes only |
| `tools.test.ts` | tool_use/tool_result extraction, tool-card details, output caps |
| `acp.test.ts` | native JSON-RPC and stdio lifecycle, images, questions, filesystem callbacks, command kinds, system prompts, installation metadata, guards and process cleanup |

See [docs/TESTING.md](docs/TESTING.md) for the full matrix and environment variables.

## Capability status and boundaries

This plugin is verified for daily Paseo use on Linux and macOS against **Doubao CLI 2.38.4** and **Paseo SDK 0.15.0 / 0.17.6 / 0.18.1**.

### Implemented and verified (plugin side)

| Area | Status | Notes |
| --- | --- | --- |
| **Streaming & rendering** | Verified | Contiguous assistant blocks merge into one message across live streams and ACP `history: "replay"` so Paseo turn collapse keeps body + disclaimer visible; leaked `<interaction_ask>` tags stream to Markdown while preserving code blocks; non-prefix `stream-json` revisions switch item ID instead of duplicating text |
| **Approvals & questions** | Verified (ACP) | `session/request_permission` → `paseo permit` with command/path summary; `elicitation/create` single-select, comma-safe multi-select, free text, and `:text` custom answers |
| **Tool cards & commands** | Verified (ACP) | Typed `shell` (first-line command title & approval-frame command preservation), `read`, `write` (content/diff), `edit`, `search` (candidate links), `fetch` (URL classification), `think`, `switch_mode`; `plan` updates; `command` vs `skill` classification; `stdio` MCP forwarding |
| **Multimodal & attachments** | Verified (ACP) | Single/multi-image vision via `prompt.image` (session-private `0700`/`0600` temp files, pre-write prompt admission check, guaranteed cleanup); `resource_link` + `fs/read_text_file` (64 KiB cumulative budget); binary fallback; forward-compatible non-text ACP chunk fallbacks |
| **Sessions & resource guards** | Verified (both) | Cross-transport native session resume (`sessionId` ↔ `doubaoSessionId`); newest-first per-item replay budgeting + `[System instructions]` stripping; independent 4 MiB reply/reasoning budgets & whole-turn `stream-json` cap across tool calls; default 4 concurrent turns; cancellable 5 s disk probe; idle reclaim + transparent `session/load`; POSIX process-group cleanup with zero orphans |
| **Tests and coverage** | Verified | **317** unit tests, including **92** ACP tests, pass on SDK `0.17.6`/`0.18.1`. Prior live verification includes all **309/309** cases in the then-current suite on Linux (`swas`), daemon and ACP checks on Linux and macOS (`menglingyu`, Paseo `0.18.1`), 8/8 `stream-json` scenarios, a 20-turn soak (166 MB flat RSS), and a mid-turn interrupt. |

### Upstream Doubao CLI 2.38.4 boundaries (outside plugin control)

| Boundary | Behavior today | Reason |
| --- | --- | --- |
| **Rich media & business cards** | Generated images, HTML/PDF file deliveries, and stock/train/store cards arrive as text, links, or paths rather than native Paseo media cards or output attachments | Doubao CLI `2.38.4` emits only `text` ACP content blocks (54 of 85 internal `BLOCK_*` types are unmapped upstream). The plugin already converts non-text ACP chunks if a future CLI emits them. |
| **`auto` permission mode** | Unavailable over ACP; only `default`, `plan`, and `bypass_permissions` appear | Not exposed in Doubao CLI `2.38.4` ACP `availableModes` |
| **Missing ACP protocol features** | No token/context meter (`usage_update`), no mid-turn steering (`prompt.steer` returns `-32901 busy`), no `session/revert` or `session/archive` | Not yet implemented by Doubao CLI `2.38.4` ACP server |
| **HTTP / SSE MCP servers** | Filtered out by the plugin; only `stdio` MCP servers are forwarded | Doubao CLI `2.38.4` advertises `mcpCapabilities: {}` |
| **Cloud & workflow limits** | Very large single requests can be killed around 90–100 s; `planReview` and parallel sub-agent quotas are not wired over ACP | Enforced by Doubao cloud service / CLI `2.38.4` runtime; split large prompts into smaller steps |

### Transport and verification boundaries

- **`stream-json` headless mode**: Cannot route interactive approvals through Paseo (use ACP for `paseo permit`); image inputs stay text summaries; interrupt sends `SIGINT`, escalating to `SIGKILL` after 3 seconds.
- **Model catalogue cache**: Cached for 5 minutes per launch/cwd; account model changes can lag up to 5 minutes.
- **Frontend UI boundary**: Automated checks verify real daemons, 3 Paseo SDK versions, and byte-level simulation of Paseo `0.18.1` delta projection and `collapseTurns`, but do **not** run pixel-level regression inside the Paseo iOS/Web client UI.

## Troubleshooting

| Symptom | Cause | Fix |
| --- | --- | --- |
| `plugin ls` shows `disabled` | plugins globally off | `pluginsEnabled: true` in the daemon config |
| `Expected a relative path to a PNG` | manifest points at an SVG | point `icon` at `icon.png` (`node scripts/make-icon.mjs`) |
| `Unrecognized key: "listen"` | wrong config nesting | the key is `daemon.listen` |
| Follow-up loses context | native id not persisted | check for a `session.persistence` event |
| `Workspace not found` | stale workspace id | `--new-workspace local` in a fresh project |
| Turn fails with `DISK_LOW` | below the free-space floor | free space or lower `DOUBAO_PASEO_MIN_FREE_DISK_MB` |
| `SIGNAL_SIGKILL` on a long analysis | one request exceeded the CLI service budget | split the prompt into smaller steps |
| A `stream-json` failure includes `log_id` | Doubao returned a cloud trace ID | include the ID when investigating the failure |

## License

[MITNC-1.1](LICENSE)
