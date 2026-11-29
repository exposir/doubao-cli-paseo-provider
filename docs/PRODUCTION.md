# Production notes

Operational checklist for running the Doubao provider on a shared host.

## Compatibility

| Component | Verified |
| --- | --- |
| Paseo plugin SDK | 0.15.0, 0.17.6, and 0.18.1 for both transports |
| Paseo daemon | 0.17.6 for the published `stream-json` E2E and soak results. Live ACP also verified with 0.18.1 on Linux and macOS |
| Doubao CLI | 2.38.4; `stream-json` or ACP v1 over stdio |

The daemon defaults to `stream-json`. Set `DOUBAO_PASEO_TRANSPORT=acp` to enable the native
driver, which uses the provider interfaces available in Paseo 0.15.0. Paseo hosts that offer
`session.launch_wrap` can wrap the ACP subprocess. Both transports allow 15 seconds for
`doubao auth status` and 10 seconds for version detection. An auth timeout reports that
the CLI service may still be starting.

## Capacity

| Item | Value |
| --- | --- |
| One Doubao turn process | ~150 MB RSS (plus short-lived helpers) |
| Default concurrent turns | 4 across all connections and both transports, about 600 MB for four active CLI processes |
| Inactive ACP process | Reclaimed after five minutes by default |
| Assistant text kept per turn | 4 MiB across tool boundaries in both transports. ACP allows a separate 4 MiB for reasoning |
| Worst-case stderr kept | 64 KiB |

On a 1.6 GB host, keep `DOUBAO_PASEO_MAX_TURNS=1` if the Paseo daemon and other
agents already use more than 600 MB. When using ACP, also budget for recently used
and newly opened sessions during their idle window, plus the daemon and other host services.
The turn cap counts active turns.

Disk is not fully under the plugin's control: files the agent creates (images,
generated projects) are written by the CLI. The provider refuses to start a turn
when free space is below `minFreeDiskBytes` (default 512 MiB). The `statfs` wait is
cancellable and gives up after five seconds with a warning. The turn proceeds if the
probe times out. Long-lived workspaces need external cleanup or quotas.

## Limits

| Limit | Default | Environment variable |
| --- | --- | --- |
| `maxConcurrentTurns` | 4 | `DOUBAO_PASEO_MAX_TURNS` |
| `maxTurnMs` | 30 min | `DOUBAO_PASEO_MAX_TURN_MS` |
| `stallTimeoutMs` | 10 min | `DOUBAO_PASEO_STALL_MS` |
| `idleRuntimeMs` (ACP only) | 5 min | `DOUBAO_PASEO_IDLE_MS` |
| `maxAssistantBytes` | 4 MiB | `DOUBAO_PASEO_MAX_TEXT_BYTES` |
| `maxStderrBytes` | 64 KiB | `DOUBAO_PASEO_MAX_STDERR_BYTES` |
| `maxPromptBytes` | 1 MiB | `DOUBAO_PASEO_MAX_PROMPT_BYTES` |
| `minFreeDiskBytes` | 512 MiB | `DOUBAO_PASEO_MIN_FREE_DISK_MB` |

Negative and non-finite overrides fall back to the default. A zero duration disables the
corresponding watchdog. Zero turn, assistant, prompt-byte, or disk limits disable those caps.
Zero stderr bytes disable collection. The CLI prompt ceiling of 262,144 Unicode code points
still applies, and tool output is capped at 64 KiB per card.

## ACP lifecycle

- Catalogue discovery shares a five-minute `doubao model list` cache per launch and working directory. `session/list`
  uses a separate, time-bounded subprocess and returns IDs accepted by `session/load`.
- Commands that arrive during `session/new` are delivered before the session is ready.
  The provider publishes `session.ready` after releasing the session lock so the first
  prompt can follow immediately. Initial history replay is opt-in via Paseo's
  `history: "replay"`. Replay budgets each text item separately and drops older text first
  under the total text budget. It removes the exact wrapper for the configured system prompt.
- A pending approval pauses the stall watchdog. The hard turn deadline continues to run.
  Interrupt, timeout, stall and close cancel pending approval requests and send `session/cancel`.
  After a five-second grace period, an unresponsive turn is stopped with a process-group kill.
  A bound session keeps its native ID for the next load. An unconfirmed remote stop surfaces
  as `DOUBAO_STOP_UNCONFIRMED`.
- ACP startup requests default to 35 seconds. During `session/load`, progress for the
  matching session refreshes the idle deadline. The hard load deadline defaults to 105 seconds.
- Relative stdio MCP commands are resolved against the session PATH or cwd. Invalid entries
  are skipped with a warning. Generic approvals select only a one-shot action.
- The negotiated `prompt.image` capability decodes and stores image inputs one file at a time
  under a session-private `0700` directory with `0600` files. The prompt references absolute
  paths for Doubao's native Read tool and removes the directory when the session closes.
  Invalid or oversized images use a text fallback. Before writing files, the provider validates
  the wrapped prompt with an upper bound on the image paths. It checks the final text again
  before sending the prompt.
- `elicitation/create` questions share the approval lifecycle, including a paused stall timer,
  cancellation and `canStopRuntime = false` while an answer is pending. The requested
  `fs/read_text_file` callback serves only real regular files inside the workspace and limits
  each response to 64 KiB.
- Uploaded workspace text files become ACP `resource_link` blocks while a cumulative 64 KiB
  prompt budget remains. Binary, unreadable, oversized and out-of-workspace files fall back to
  text summaries.
- Built-in and cloud command entries are classified separately. A new unbound session can carry
  `systemPrompt` once on its first plain message without changing slash-command behavior or
  resumed sessions. Provider registration also exposes install/docs URLs and version inspection.
- Idle reclamation closes the CLI subprocess while keeping the selected model, reasoning
  level, and mode. The next prompt or config change reloads a bound session without replay.
  Doubao only persists a new session after its first completed turn, so a zero-turn session
  is recreated on reconnect.
- `login_required`, `busy`, and local process failures preserve an ACP session ID. A
  `not_found` response to `session/load` clears the stale ID and falls back with a warning.
  In `stream-json`, an explicit session-not-found result from a resumed turn clears the ID.
  After the stream-json launcher exits, its pipes have 500 ms to drain before the
  provider forces cleanup and releases the turn slot.
- ACP reads the `doubaoSessionId` field saved by `stream-json`. Likewise, `stream-json`
  accepts ACP's `sessionId`. Switching transports keeps the same native session if Doubao
  still accepts the ID. Each transport continues to write its own version-1 persistence format.

## Security

- The plugin runs with daemon-level trust and does not sandbox the CLI.
- In headless `-p` mode, Paseo cannot gate tool approvals: workspace writes execute without
  confirmation (`ask_risky` and `ask_always` both wrote files without a prompt in testing),
  while server-side approval requests are automatically denied by the CLI (`permission_denials`).
  Treat every turn as unattended workspace write access.
- Run the daemon in a container or under a dedicated user when the workspace contains
  anything you would not let an unattended agent modify.
- Spawned CLI runtimes run in their own POSIX process group and carry a per-home marker
  (`PASEO_DOUBAO_CHILD`). On startup the plugin sweeps for that marker (via `/proc` on Linux
  or `ps -E` on macOS) and reaps orphaned processes. The owner's PID
  (`PASEO_DOUBAO_OWNER`) keeps the sweep from signaling children managed by a live provider.

## Observability

Guard events that are written to the daemon log use a `[doubao-provider]` prefix.
An ACP session open or a prompt that passes local input validation produces one timing
summary on failure, at 30 seconds of total elapsed time, or at 15 seconds of waiting for
assistant text. Fast turns have no timing summary. The summary contains elapsed times,
the outcome and the provider-generated turn ID when available. It contains no prompt,
attachment, workspace path or raw error message. Failed `stream-json` turns still show
`result.log_id` in Paseo when present. The summary includes the cloud trace ID if it uses
the expected identifier characters. ACP crash and startup failures include buffered CLI
stderr in the Paseo error.

```
[doubao-provider] acp prompt completed turn=... total=31404ms first_text=20000ms admission=0ms disk=3ms runtime=1100ms session/load=2600ms configure=100ms prepare_prompt=300ms send_prompt=1ms wait_text=20000ms stream=7300ms
```

- In ACP, `runtime` covers process startup and initialization when needed. Separate
  `session/new` and `session/load` times distinguish creation from recovery. A prompt on a
  warm runtime skips those RPCs. `prepare_prompt` covers attachment handling, including
  image writes. `send_prompt` covers local serialization and queuing to the CLI pipe.
- In `stream-json`, `spawn_send` covers launching the child and queuing stdin.
  `wait_session` runs until the CLI reports a native session ID or returns assistant text.
- `first_text` measures from local submission to the first assistant text received or
  extracted from a final result. It can include tool or approval time and CLI startup.
  `first_text=none` means no assistant text arrived. After the first text, `stream`
  measures the remainder of the request, including any later tools.

Other guard warnings include the following:

```
[doubao-provider] assistant output truncated at 4194304 bytes (session ...)
[doubao-provider] turn ... exceeded 1800000 ms and was stopped (session ...)
[doubao-provider] turn ... produced no output for 600000 ms (session ...)
[doubao-provider] refusing turn: 4 running, limit 4
[doubao-provider] refusing turn in /path: 120 MB free, 512 MB required
[doubao-provider] filesystem probe in /path exceeded 5000 ms; continuing without a disk guard
[doubao-provider] reaped N stale child process(es) from a previous daemon
```

Failure codes surfaced to Paseo:

| Code | Meaning |
| --- | --- |
| `TURN_TIMEOUT` | exceeded `maxTurnMs` |
| `TURN_STALLED` | no output within `stallTimeoutMs` |
| `TOO_MANY_TURNS` | concurrency cap reached |
| `DISK_LOW` | workspace filesystem below the floor |
| `PROMPT_TOO_LARGE` / `DOUBAO_MESSAGE_TOO_LONG` | shorten or split the input, or remove an attachment |
| `EXIT_n` | CLI exited non-zero |
| `SPAWN_ERROR` | CLI could not be started |
| `DOUBAO_RESULT_ERROR` | `result` event reported an error |
| `DOUBAO_LOGIN_REQUIRED` / `EXIT_4` | run `doubao login` on the Paseo host |
| `DOUBAO_CAPACITY_EXCEEDED` | pause before sending another request and avoid repeated retries |
| `DOUBAO_SESSION_BUSY` | another turn or configuration change is active |
| `DOUBAO_SESSION_NOT_FOUND` | the cloud session no longer exists |
| `DOUBAO_INVALID_ARGUMENTS` | Doubao rejected the ACP request parameters |
| `DOUBAO_INTERNAL_ERROR` | Doubao reported an internal ACP error |
| `DOUBAO_STOP_UNCONFIRMED` | Doubao could not confirm that the remote turn stopped |
| `ACP_REQUEST_TIMEOUT` | startup, configuration, or listing exceeded the RPC deadline |
| `ACP_RUNTIME_EXIT` | the CLI exited unexpectedly |
| `UNKNOWN_SESSION` | request for a session that is not open |
| `SESSION_EXISTS` | duplicate `session.open` |

The displayed hint preserves the original error and provider code. Doubao CLI 2.38.4
normalizes cloud errors before serialization. For example, `710012001` becomes
`login_required` (`-32000` in ACP) and the original number is dropped. `710022004` is
reported as `capacity_exceeded` in `stream-json` and as ACP `-32603` with the CLI's
“Too many requests” message. That documented message also gets the pause hint in ACP.
A generic ACP internal error or an unmapped number alone does not establish why the
service refused the request.

## Verification

```bash
npm run typecheck       # default SDK 0.17.6
npm test                # 311 unit tests, including 91 ACP tests
npm run test:live       # + 5 live tests
npm run e2e             # throwaway daemon, 2 turns
npm run e2e:draw        # 3-turn drawing flow
npm run soak            # 20 real turns, RSS and orphan checks, restart resume
npm run scenarios       # everyday tasks, image, long task, concurrency cap
```

The `stream-json` soak script samples the daemon worker's RSS at every turn, fails if any Doubao
process survives a turn, and after a daemon restart asks the agent for the previous
token to prove the native session was resumed.

Measured on 2026-11-27 (1.6 GB host, doubao 2.38.4): 20 turns, 8–9 s per turn, daemon
RSS 166 MB peak with no growth across the run, zero leaked processes after every turn,
and the restart follow-up returned the previous token.

Real interrupt (same host): during an image turn two Doubao processes were running;
`paseo stop` left zero within two seconds and the agent returned to `idle`
(`scripts/interrupt-check.sh`).

Scenario suite (same host): quick answer 13 s, news search 25 s, file write 32 s, code
reading 18 s, multi-turn recall 32 s, image 66 s, long four-file task 24 s with 0 MB RSS
growth, and the second turn was rejected under the script's explicit one-turn limit.

Linux (`swas`) passed the full **309/309** live CLI suite (`npm run test:live`) and 8/8
isolated-daemon checks (news with disclaimer, file tools, reload/resume, approvals, cancellation,
vision, `/compact`, and `stream-json` smoke), plus Paseo 0.18.1 checks for structured questions,
multi-image/mixed attachments, and generated-file delivery via text paths.

macOS (`menglingyu`, Paseo 0.18.1, Doubao CLI 2.38.4) verified slash commands, cloud skills,
stdio MCP with HTTP/SSE filtering, paginated session listing, four model families, and live
`history: "replay"` with system-prompt wrapper stripping and multi-block merging. See
[Testing](TESTING.md) for current unit, coverage, and SDK matrix figures.

## Upgrade and rollback

The plugin has no persisted config of its own. Provider state lives in Paseo's agent files.
After selecting the new source ref on each host, run `npm ci` and `npm run build` in its
plugin directory before `paseo plugin reload doubao-cli-paseo`. This keeps `dist/` in sync
for any launcher that uses the compiled entry point. To roll back, select the previous ref,
rebuild it and reload. Existing agents keep their native IDs as long as Doubao accepts them.

## Boundaries and limitations

### Upstream Doubao CLI 2.38.4 boundaries

- **Text-only ACP output**: Doubao CLI 2.38.4 emits only `text` content blocks over ACP (54 of 85
  internal `BLOCK_*` types are unmapped upstream). Generated images, file deliveries, and
  business-card results arrive as text, links, or paths rather than native output attachments; tool
  cards show a diff only when the CLI supplies one.
- **Permission modes**: ACP `availableModes` exposes `default`, `plan`, and `bypass_permissions`
  only; standalone CLI `auto` mode is unavailable via ACP.
- **Missing ACP RPCs and remote MCP**: `usage_update`, mid-turn `prompt.steer` (`-32901 busy`),
  `session/revert`, `session/archive`, HTTP/SSE MCP (`mcpCapabilities: {}`), `planReview`, and
  parallel sub-agent workflows are not exposed by CLI 2.38.4 over ACP.
- **Cloud turn budget**: A single oversized model request can be terminated by the CLI service
  around 90–100 s. Split large analyses into smaller prompts.

### Operational and transport boundaries

- **`stream-json` transport**: Headless approval modes are advisory (use ACP for interactive
  `paseo permit` prompts); images remain text summaries; interrupt sends `SIGINT` then `SIGKILL`
  after 3 seconds.
- **Catalogue cache**: Model lists are cached for 5 minutes; account model changes can lag.
- **Verification scope**: Automated checks cover real daemons, 3 Paseo SDK versions, and byte-level
  simulation of Paseo 0.18.1 delta/turn-collapse behavior, not pixel-level Paseo UI testing.
