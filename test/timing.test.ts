import assert from "node:assert/strict";
import { test } from "node:test";
import { RequestTiming } from "../server/timing.js";

test("timing warns at the total or first-text boundary and stays quiet below both", (t) => {
  const warn = t.mock.method(console, "warn", () => {});
  let now = 0;
  function run(wait: number, total: number) {
    now = 0;
    const timing = new RequestTiming("acp", "prompt", () => now);
    now = 10;
    timing.phase("wait_text");
    now += wait;
    timing.firstText();
    now += 5;
    timing.firstText();
    now = total;
    timing.finish("completed");
  }
  run(14_999, 29_999);
  assert.equal(warn.mock.callCount(), 0);
  run(14_999, 30_000);
  run(15_000, 15_015);
  assert.deepEqual(warn.mock.calls.map(({ arguments: args }) => args[0]), [
    "[doubao-provider] acp prompt completed total=30000ms first_text=14999ms admission=10ms wait_text=14999ms stream=14991ms",
    "[doubao-provider] acp prompt completed total=15015ms first_text=15000ms admission=10ms wait_text=15000ms stream=5ms",
  ]);
});

test("timing separates session binding from reply wait and handles stops before any reply", (t) => {
  const warn = t.mock.method(console, "warn", () => {});
  let now = 0;
  function stop(at: number) {
    now = 0;
    const timing = new RequestTiming("stream-json", "prompt", () => now);
    timing.firstText();
    timing.phase("spawn_send");
    now = 1;
    timing.phase("wait_session");
    now = 7;
    timing.sessionBound();
    now = 10;
    timing.sessionBound();
    now = at;
    timing.finish("canceled");
  }
  stop(10);
  assert.equal(warn.mock.callCount(), 0);

  stop(15_001);
  assert.deepEqual(warn.mock.calls[0]?.arguments, [
    "[doubao-provider] stream-json prompt canceled total=15001ms first_text=none admission=0ms spawn_send=1ms wait_session=6ms wait_text=14994ms",
  ]);
});

test("timing emits one line on fast failure and rejects a malformed cloud trace ID", (t) => {
  const warn = t.mock.method(console, "warn", () => {});
  let now = 0;
  const timing = new RequestTiming("stream-json", "prompt", () => now);
  timing.phase("disk");
  now = 3;
  timing.finish("failed", "turn-id", "/private/file\nRAW_CONTENT");
  assert.deepEqual(warn.mock.calls.map(({ arguments: args }) => args[0]), [
    "[doubao-provider] stream-json prompt failed turn=turn-id total=3ms first_text=none admission=0ms disk=3ms",
  ]);
});
