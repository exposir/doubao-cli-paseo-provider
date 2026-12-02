# Changelog

## 0.3.0 — 2026-12-02

### Changed

- Switched the default transport from headless `stream-json` (`doubao -p`) to the native **ACP** driver (`doubao acp serve`), giving all sessions interactive tool approvals, structured questions, image vision, reasoning streams, slash commands/skills, and `stdio` MCP forwarding out of the box — without the headless no-approval-gate warning banner. Set `DOUBAO_PASEO_TRANSPORT=stream-json` to opt back into the per-turn headless CLI transport.
- Normalized saved `stream-json` permission modes when resuming existing sessions over ACP (`always_allow` → `bypass_permissions`; `ask_risky` / `ask_always` → `default`), mirroring the existing ACP → `stream-json` normalization.

## 0.2.1 — 2026-12-02

### Fixed

- `stream-json` no longer re-emits the `headless-approvals` warning notice when Paseo restores a persisted session (`persistence` + `history: "skip"`). This eliminates duplicate warning banners on session wake/restart and prevents the newly appended notice from stretching the previous turn's reported duration in Paseo's timeline. Initial opens and external CLI session imports (`history: "replay"`) still emit the warning once.

## 0.2.0 — 2026-11-30

### Added

- Published to the official [Paseo Plugin Registry](https://paseo.sh/plugins/exposir/doubao-cli) (`exposir/doubao-cli`) with `OVERVIEW.md`, `OVERVIEW.zh-CN.md`, `zh-CN` manifest translations, manifest `media` declarations, and live ACP demo assets (`docs/assets/demo.gif`, `docs/assets/acp-approval.png`).

- Self-owned Doubao-native ACP v1 driver (`DOUBAO_PASEO_TRANSPORT=acp` or
  `createDoubaoProvider({ transport: "acp" })`), zero extra runtime dependencies, compatible
  with Paseo **0.15.0**, **0.17.6**, and **0.18.1**:
  - Bidirectional NDJSON JSON-RPC 2.0 over stdio (`server/acp-protocol.ts`,
    `server/acp-runtime.ts`, `server/acp-session.ts`, `server/acp-timeline.ts`,
    `server/acp.ts`) with early `available_commands_update` buffering during `session/new`.
  - Interactive tool approvals (`session/request_permission`) with command/path descriptions,
    plus interactive question forms (`elicitation/create` ↔ Paseo `kind: "question"`).
  - Real multimodal image support (`prompt.image`) via session-private temporary files
    (`0700`/`0600`) inspected by Doubao's native Read tool and cleaned up on close/exit.
  - Native `fs/read_text_file` workspace callback with realpath confinement, line slicing,
    and cumulative 64 KiB `resource_link` budgeting.
  - Built-in command vs cloud skill classification (`init`, `review`, `compact`, `agent-new`
    vs cloud skills), first-turn `systemPrompt` injection, `session.launch_wrap`, paginated
    `session/list`, `request.cancel`, idle runtime reclamation (`DOUBAO_PASEO_IDLE_MS`) with
    transparent `session/load` hot reload, and graceful `session/cancel` escalation.
- Provider `docsUrl` and `installation.inspect` (`doubao --version`) across both transports.
- ACP has a text fallback for resource, image, and audio chunks. It renders available
  text and links and uses short placeholders for audio and images without a URI.
- Slow or failed ACP opens and admitted prompts get one timing summary. It separates
  local preparation, session setup or recovery, first assistant text, and the remaining
  stream without logging prompt or attachment content.
- Tool calls are rendered as Paseo cards (`shell`, `read`, `write`, `edit`, `search`, `fetch`,
  `think`, `switch_mode`) with running/completed/failed states and sub-agent `thread_id` scoping.
- A dismissible warning at `stream-json` session start explains that headless Doubao cannot
  route interactive approvals through Paseo.
- Recursive `doubao -p/--resume` and `paseo run/send/...` tool calls are blocked at tool-call
  time; the card is marked canceled and the turn stops with a warning.
- `npm run scenarios`: eight end-to-end scenarios — quick answer, news search, file
  write, code reading, multi-turn recall, image generation, long multi-step task and a
  live concurrency probe.

### Fixed

- Login failures, reported capacity limits and oversized prompts give a concrete next
  step in Paseo while preserving the original error text and code.
- `stream-json` now passes prompts over stdin (`-p -`) instead of argv, avoiding Linux
  128 KiB `MAX_ARG_STRLEN` `E2BIG` failures and command-line leakage.
- `stream-json` now parses real Doubao CLI error payloads (`errors[]`, `error.code`,
  `permission_denials`, `log_id`), preserves persisted session IDs on `exit 4`
  (`login_required`), bounds NDJSON lines at 16 MiB (`STREAM_LINE_TOO_LARGE`), tracks text
  flushes with a monotonic version counter,
  and preserves `ProviderTextAttachment` titles and `externalResource` headers.
- Consecutive reply blocks share one timeline item in both live transports and in ACP
  replay. This keeps the main reply and any trailing disclaimer visible when Paseo
  collapses a turn. Non-prefix `stream-json` revisions use a new item ID to avoid
  appending a replacement to the old reply.
- Streamed `<interaction_ask>` tags render as Markdown. The sanitizer preserves fenced,
  inline and indented code, handles closing-tag literals inside JSON strings, and
  only appends to text it has already emitted.
- Publish ACP `session.ready` after releasing the session lock so a prompt sent on readiness
  can start immediately.
- ACP tracks separate reply and reasoning byte budgets. Replay budgets each item separately
  and favors recent text under its total cap. It strips the exact internal system prompt wrapper
  from replayed user text. `stream-json` now enforces one reply budget across tool boundaries
  and visible revisions.
- ACP multi-select questions preserve commas inside known option labels, reject unknown
  selections for questions that disallow free text, and accept custom-only `allowOther`
  answers without canceling the prompt.
- Switching back from ACP to `stream-json` normalizes saved ACP permission modes
  (`bypass_permissions` → `always_allow`; `default`/`plan` omitted) so the CLI never rejects
  an unsupported `--permission-mode`.
- `stream-json` now transitions unfinished `running` tool cards to `failed`/`canceled` at turn
  end, flushes buffered `<interaction_ask>` sanitizer state before tool boundaries, and caps the
  in-memory model catalogue cache at 64 entries with stale-entry pruning.
- ACP `history: "replay"` coalesces repeated `tool_call_update` snapshots by item ID and counts
  non-text items toward `maxReplayBytes` so tool-heavy histories stay memory-bounded.
- Disk probes in either transport can be canceled. A five-second timeout logs a warning
  and lets the turn proceed. A confirmed low-disk result still raises `DISK_LOW`.
- Both transports read either native session-ID field so an existing conversation can resume
  after switching transport. Process failures preserve the ID. A confirmed session-not-found
  clears a stale ID.
- The concurrency cap defaults to four active turns across all connections and both transports.
- ACP cards recognize fetch URLs without mistaking a domain or path for an edit command,
  retain search results and file creation content or diffs, and preserve tool metadata
  from approval frames across subsequent updates. Generic shell titles use a short
  summary of the command.
- ACP checks the wrapped prompt and image path budget before writing any image attachment.
  It checks the actual prompt again before sending it.
- Removed prompt-mutating safety note injection and non-functional `-p` slash commands.
- Process-group teardown (`detached: true`, `-pid` kill) and live-owner orphan reaping work
  on both Linux (`/proc`) and macOS (`ps -axww -E`), and empty model-list probes are no longer
  pinned in the TTL cache.
- Turns killed by a signal now fail with `SIGNAL_<name>` and the stderr tail instead of
  the opaque `EXIT_null`.
- `npm test` cleans `dist` first, so deleted tests cannot run from stale build output.
- Prompts are checked against the CLI's 262,144 code point limit, not only the byte cap.
- Tool output is capped at 64 KiB per card so a huge command cannot bloat the daemon.

## 0.1.0 — 2026-11-27

First release.

### Provider

- Direct provider on `doubao --output-format stream-json`; one process per turn, no ACP.
- Streaming assistant text, coalesced into at most a few timeline updates per turn.
- Native session id persistence and `--resume` for follow-up turns.
- Model catalogue from `doubao model list --output-format json`, including per-model
  effort levels and defaults.
- Session discovery through `doubao --list --output-format json`.

### Resource guards

- Per-connection concurrency cap (default 2), per-turn deadline (30 min) and stall
  watchdog (5 min).
- Byte caps for assistant text, stderr and prompts, truncated on UTF-8 boundaries.
- Free-disk floor before starting a turn.
- Tracked children are `SIGKILL`ed on daemon exit; a marker-based sweep on startup
  cleans up after a daemon that was killed hard.
- Limit overrides through `DOUBAO_PASEO_*` environment variables.

### Quality

- 140 tests: unit coverage for parsing, catalogue, sessions, provider dispatch,
  guards, performance and orphan reaping, plus live CLI tests.
- Throwaway-daemon E2E for a basic two-turn flow and a three-turn drawing flow.
- 20-turn soak with RSS and orphan checks and a restart-resume assertion.
- Typechecked against Paseo plugin SDK 0.15.0 and 0.17.6.

### Known limitations

- Text-only timeline; tool calls are not rendered as Paseo cards.
- Headless permission modes are advisory; the CLI auto-approves.
