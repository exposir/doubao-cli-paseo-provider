# Testing

Four layers, cheapest first. Each layer is independently runnable.

| Layer | Command | Needs CLI | Needs login | Model calls |
| --- | --- | --- | --- | --- |
| Unit | `npm test` | no | no | 0 |
| Live CLI | `npm run test:live` | yes | yes | 3 turns + 2 CLI probes |
| Daemon E2E | `npm run e2e` | yes | yes | 2 text turns |
| Drawing E2E | `npm run e2e:draw` | yes | yes | 2 image turns + 1 text turn |

## Unit

`npm test` cleans `dist/`, compiles with `tsc`, and runs `node --test` over `dist/test/`.
There are 311 unit tests, including 91 ACP tests, and five live tests skipped by default.
Launch wrapping and request cancellation are exercised when the SDK advertises them.

| File | Covers |
| --- | --- |
| `stream.test.ts` | NDJSON framing, split UTF-8, deltas and snapshots, byte caps, error results, and cloud `result.log_id` extraction |
| `sanitize.test.ts` | Leaked question markup, quoted closing tags, fence/inline/indented code protection, and monotonic output across 128 UTF-8 byte splits |
| `catalog.test.ts` | model-list mapping, per-model effort levels, duplicate ids, malformed entries, cache keys, TTL/force, single-flight probing, failure fallback |
| `sessions.test.ts` | `--list` payload mapping, malformed rows, and both transports' persisted native ID fields |
| `args.test.ts` | CLI argument order for fresh and resumed turns |
| `prompt.test.ts` | text, image, uploaded file, GitHub and forge PR/issue formatting, review comments, unknown attachment types |
| `errors.test.ts` | stderr cleanup, truncation boundaries, and hints that preserve provider error codes and original text |
| `timing.test.ts` | exact total and first-text warning thresholds, fast and canceled requests, phase durations, and trace identifier filtering with a controlled clock |
| `session.test.ts` | stream-json lifecycle, cross-transport resume, multi-block merging, non-prefix revisions via Paseo delta and turn-collapse simulation, whole-turn UTF-8 budget across tools, bounded pipe drain, interrupts, prompt limits, result errors and `log_id`; fake CLI checks for session binding and result-only first text in timing logs |
| `provider.test.ts` | registration, version/launch validation, capability negotiation, catalogue and session-list dispatch, unknown sessions (prompt/configure/close), unnegotiated requests, idempotent close, cache keys, concurrency cap and slot release, catalogue failure fallback, session-list limit clamping |
| `cli.test.ts` | last-protocol-line extraction, auth and version probes, diagnostics, process-group cleanup |
| `limits.test.ts` | default concurrency and overrides, invalid-value fallback, disk floor, probe timeout and cancellation, UTF-8-safe truncation and bounded buffers |
| `tools.test.ts` | tool_use/tool_result extraction, shell/read/edit/search mapping, failed calls, thread_id scoping |
| `acp.test.ts` | ACP v1 over stdio to a fake CLI. Covers readiness, slashes and skills, config, MCP, auth, catalog, listing, launch wrapping, idle reload, cancellation and process cleanup. Verifies prompt checks before image writes, attachment budgets, question choices with commas, approvals and tool-card metadata, replay budgets and system-header removal, independent text budgets, non-text chunk fallbacks and timing for cold, warm and reloaded requests |
| `reaper.test.ts` | Marker ownership, orphan cleanup and process-group termination |
| `performance.test.ts` | 20k delta reduction stays linear, and the byte cap does not rescan the answer |

No network, no CLI, safe for CI.

### Coverage and SDK matrix

Run the full V8 coverage check after `npm test` compiles the sources:

```bash
DOUBAO_LIVE=0 node --test --experimental-test-coverage \
  --test-coverage-include='dist/server/*.js' \
  --test-coverage-lines=97 --test-coverage-branches=88 dist/test/*.test.js
```

On Node 22.23.5 this measured **97.20% lines, 89.69% branches, and 97.31% functions**
across the compiled server modules. The coverage run passed 311 tests and skipped five live tests.

For each SDK version, use a fresh temporary copy of the source tree (e.g., `/tmp/doubao-sdk-check-*`).
From inside that copy, set `version` to the SDK version and run:

```bash
npm ci
npm install --no-save --package-lock=false --no-audit --no-fund "@getpaseo/plugin@$version"
node -p "require('./node_modules/@getpaseo/plugin/package.json').version"
npm run typecheck && DOUBAO_LIVE=0 npm test
```

Use a per-copy temporary directory for test fixtures and remove the copy once the check finishes.
Each matrix run discovered 316 tests and passed type checking.

| `@getpaseo/plugin` | Passed | Failed | Skipped |
| --- | ---: | ---: | ---: |
| 0.15.0 | 310 | 0 | 6 |
| 0.17.6 | 311 | 0 | 5 |
| 0.18.1 | 311 | 0 | 5 |

All three skip five live tests. SDK 0.15.0 also skips the `request.cancel` test.

## Performance

The byte and timer checks run on the hot path:

- byte length is tracked incrementally; the cap check never re-scans accumulated text;
- timeline updates are coalesced on an 80 ms tick. The stream-json reducer also uses a
  256-byte growth floor and a 500 ms idle ceiling;
- the stall watchdog uses `timer.refresh()` instead of allocating a timer per chunk;
- stderr is byte-bounded as it is appended;
- the prefix check for a replacement runs when publishing a timeline update.

`test/performance.test.ts` reduces 20,000 deltas (320 KB) in ~30 ms on the development host, and
the capped variant in ~15 ms. A 2,000-delta burst produces fewer than 32 timeline updates.

## Live CLI

`npm run test:live` adds the tests gated by `DOUBAO_LIVE=1`:

- `live.test.ts` runs two real CLI probes for model and session lists.
- `live-provider.test.ts` runs three turns. It verifies replies and session persistence over both transports and exercises ACP installation probing, command and skill kinds, system instructions, workspace text attachments, PNG color recognition, and temporary image cleanup.

These tests need a logged-in CLI (`doubao auth status` exits 0).
The ACP suite uses a local stdio fixture and exercises process behavior with short,
per-test limits, including `idleRuntimeMs` (`DOUBAO_PASEO_IDLE_MS` in the daemon).

## Daemon E2E

`scripts/e2e.sh` starts a **throwaway Paseo daemon** on a free port with its own home, installs the plugin from the repo, and drives it through the real CLI:

1. daemon start and plugin reaches `running`
2. `doubao` provider registers
3. one agent turn produces the expected answer
4. a follow-up proves the native session was resumed

The temporary home is removed on exit. Its config is the minimum Paseo needs:

```json
{
  "version": 1,
  "daemon": {
    "listen": "127.0.0.1:<free port>",
    "relay": { "enabled": false }
  },
  "pluginsEnabled": true,
  "agents": { "providers": {} },
  "features": {}
}
```

Two details that are easy to miss:

- `pluginsEnabled` must be `true`, or the plugin installs but stays `disabled`.
- `paseo-plugin.json` `icon` must point at a **PNG**; Paseo rejects an SVG path.

## Drawing E2E

`scripts/e2e-drawing.sh` is the long flow:

1. starts the isolated daemon and installs the plugin
2. **paint** — asks for an image saved to an absolute path, then asserts:
   - file exists
   - PNG magic bytes
   - width ≥ 512
   - size ≥ 100 KB
3. **describe** — asks the agent to describe the image *without repainting*; the answer must mention the cat and the warm/sunset palette, which proves `--resume` kept the context
4. **repaint** — asks for a night version; asserts the second file is a valid PNG and has a different SHA-256 from the first
5. asserts all three prompts are present in the timeline

Artifacts are copied to `/tmp/doubao-drawing-artifacts` before cleanup.

## Soak

`scripts/soak.sh` runs `PASEO_SOAK_TURNS` real turns on a throwaway daemon, then:

- samples the daemon worker RSS at every turn and fails above `PASEO_SOAK_MAX_RSS_GROWTH_MB`;
- scans `/proc` for the provider's child marker after each turn and fails if any Doubao
  process survived;
- restarts the daemon and asks the agent for the previous token, which only works if
  `--resume` kept the native session.

Run it before a release and after any change to process handling or guards.

## General scenarios

`scripts/scenarios.sh` runs eight end-to-end scenarios on a throwaway daemon, each with an
explicit assertion:

| Scenario | Assertion |
| --- | --- |
| quick answer | the reply contains `PONG` |
| news search | a non-trivial answer with a source or link |
| file write | `hello.txt` exists with the requested content |
| code reading | the answer references the function's purpose |
| multi-turn | the secret from turn one is recalled in turn two |
| image | a valid PNG of at least 512×512 |
| concurrency cap | with an explicit one-turn limit, a second turn is rejected while the long task runs |
| long task | four files exist, `DONE` is reported, daemon RSS growth ≤ 150 MB |

The long task is capped at ten minutes. The suite costs seven model calls plus one image.

## Interrupt check

`scripts/interrupt-check.sh` starts a real image turn, stops the agent after eight
seconds, then asserts that zero Doubao processes carry the provider marker and that the
agent is back to `idle`. Costs one partial image generation.

### Environment variables

| Variable | Default | Meaning |
| --- | --- | --- |
| `PASEO_E2E_KEEP` | `0` | `1` keeps the temporary home (daemon logs, workspace) |
| `PASEO_DRAW_ARTIFACTS` | `/tmp/doubao-drawing-artifacts` | where the two PNGs are copied |
| `PASEO_E2E_EXPECT` | `E2E-OK` | expected string in the basic e2e |
| `PASEO_SOAK_TURNS` | `20` | turns in the soak script |
| `PASEO_SOAK_MAX_RSS_GROWTH_MB` | `150` | fail the soak above this daemon RSS growth |

## Troubleshooting

| Symptom | Cause | Fix |
| --- | --- | --- |
| `plugin ls` shows `disabled` | plugins are globally off | set `pluginsEnabled: true` in the home config and restart the daemon |
| `Expected a relative path to a PNG` | manifest points at an SVG | point `icon` at a PNG (`node scripts/make-icon.mjs` regenerates one) |
| `Unrecognized key: "listen"` | wrong config nesting | the key is `daemon.listen`, not a top-level `listen` |
| Follow-up loses context | native session id was not persisted | check the turn emitted `session.persistence`; run `npm run test:live` |
| `paseo run` says `Workspace not found` | the daemon knows a stale workspace id | use `--new-workspace local` in a fresh project directory |
| e2e times out | image turns can take ~60s each | raise the `timeout` around `paseo run` / `paseo send` |

## Cost and time

The unit suite takes about 22–28 seconds on the development host. The live provider
checks make three short completions. The drawing flow takes roughly 1.5–3 minutes because it
generates two images.
