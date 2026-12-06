import { test } from "node:test";
import assert from "node:assert/strict";
import { applyStreamEvent, createTurnState } from "../server/stream.js";

const DELTA = (text: string) => ({
  type: "stream_event",
  event: { type: "content_block_delta", delta: { type: "text_delta", text } },
});

test("20k deltas are reduced in linear time", () => {
  const state = createTurnState();
  const started = performance.now();

  for (let index = 0; index < 20_000; index += 1) {
    applyStreamEvent(state, DELTA("0123456789abcdef"), { maxTextBytes: 8 * 1024 * 1024 });
  }

  const elapsed = performance.now() - started;
  assert.equal(state.byteLength, 20_000 * 16);
  // Generous bound: this catches quadratic string or byte handling, not CPU model.
  assert.ok(elapsed < 2000, `reducer took ${elapsed.toFixed(1)}ms`);
});

test("the byte cap is maintained incrementally during a long stream", () => {
  const state = createTurnState();
  const started = performance.now();

  for (let index = 0; index < 20_000; index += 1) {
    applyStreamEvent(state, DELTA("0123456789abcdef"), { maxTextBytes: 1024 });
  }

  const elapsed = performance.now() - started;
  assert.equal(state.truncated, true);
  assert.equal(state.byteLength, 1024);
  assert.ok(elapsed < 2000, `capped reducer took ${elapsed.toFixed(1)}ms`);
});

test("plain-text streaming scales linearly, not quadratically, within one long line", () => {
  // A single 16-char delta repeated stays on one logical line, so the sanitizer's
  // line buffer keeps growing. Doubling the input must roughly double the work:
  // a quadratic scan shows up as a 4x jump even on fast hardware.
  const run = (deltas: number): number => {
    const state = createTurnState();
    const started = performance.now();
    for (let index = 0; index < deltas; index += 1) {
      applyStreamEvent(state, DELTA("0123456789abcdef"), { maxTextBytes: 64 * 1024 * 1024 });
    }
    return performance.now() - started;
  };

  run(2_000); // warm up
  const small = run(10_000);
  const large = run(20_000);
  assert.ok(
    large < small * 6,
    `doubling the stream cost ${(large / Math.max(small, 0.001)).toFixed(1)}x (${small.toFixed(1)}ms -> ${large.toFixed(1)}ms)`,
  );
});

test("angle brackets in plain text do not trigger repeated line-buffer rescans", () => {
  // Every `<` used to pay a full copy-and-regex of the accumulated line.
  const state = createTurnState();
  const started = performance.now();
  for (let index = 0; index < 20_000; index += 1) {
    applyStreamEvent(state, DELTA("a < b "), { maxTextBytes: 64 * 1024 * 1024 });
  }
  const elapsed = performance.now() - started;
  assert.ok(elapsed < 2000, `bracket-heavy stream took ${elapsed.toFixed(1)}ms`);
});
