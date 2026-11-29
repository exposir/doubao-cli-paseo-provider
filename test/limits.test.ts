import { test } from "node:test";
import assert from "node:assert/strict";
import fsPromises from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  BoundedText,
  DEFAULT_LIMITS,
  freeDiskBytes,
  requireFreeDisk,
  resolveLimits,
  truncateUtf8,
} from "../server/limits.js";

test("resolveLimits merges overrides over the defaults", () => {
  const limits = resolveLimits({ maxConcurrentTurns: 1, maxTurnMs: 0 });
  assert.equal(limits.maxConcurrentTurns, 1);
  assert.equal(limits.maxTurnMs, 0);
  assert.equal(DEFAULT_LIMITS.maxConcurrentTurns, 4);
  assert.equal(limits.maxStderrBytes, DEFAULT_LIMITS.maxStderrBytes);
  // Keep outer stall watchdog strictly above Doubao CLI's 300 s tool wait timeout.
  assert.ok(DEFAULT_LIMITS.stallTimeoutMs > 5 * 60_000);
});

test("resolveLimits rejects negative, NaN and infinite values", () => {
  const limits = resolveLimits({
    maxConcurrentTurns: -1,
    maxTurnMs: Number.NaN,
    maxPromptBytes: Number.POSITIVE_INFINITY,
  });

  assert.equal(limits.maxConcurrentTurns, DEFAULT_LIMITS.maxConcurrentTurns);
  assert.equal(limits.maxTurnMs, DEFAULT_LIMITS.maxTurnMs);
  assert.equal(limits.maxPromptBytes, DEFAULT_LIMITS.maxPromptBytes);
});

test("turn, stall and idle timeouts stay within Node's timer range", () => {
  const limits = resolveLimits({
    maxTurnMs: 2 ** 32,
    stallTimeoutMs: 2 ** 33,
    idleRuntimeMs: Number.MAX_SAFE_INTEGER,
  });
  assert.equal(limits.maxTurnMs, 2_147_483_647);
  assert.equal(limits.stallTimeoutMs, 2_147_483_647);
  assert.equal(limits.idleRuntimeMs, 2_147_483_647);
});

test("truncateUtf8 leaves short text alone", () => {
  assert.equal(truncateUtf8("橘猫", 100), "橘猫");
});

test("truncateUtf8 never returns a broken trailing character", () => {
  const cut = truncateUtf8("橘猫", 4);
  assert.equal(cut, "橘");
  assert.ok(!cut.includes("\uFFFD"));
});

test("BoundedText keeps text under the byte ceiling", () => {
  const buffer = new BoundedText(10);
  buffer.append("hello");
  buffer.append(" worl");
  assert.equal(buffer.isTruncated, false);
  assert.equal(buffer.toString(), "hello worl");
});

test("BoundedText adds one marker and ignores later appends", () => {
  const buffer = new BoundedText(5);
  buffer.append("abcdefgh");
  buffer.append("more");
  assert.equal(buffer.toString(), "abcde\n[truncated]");
});

test("BoundedText keeps multi-byte text valid at the cut", () => {
  const buffer = new BoundedText(5);
  buffer.append("你好");
  assert.ok(!buffer.toString().includes("\uFFFD"));
  assert.equal(buffer.toString(), "你\n[truncated]");
});

test("BoundedText reassembles a multi-byte character split across Buffer chunks", () => {
  const bytes = Buffer.from("橘猫", "utf8");
  const buffer = new BoundedText(100);
  buffer.append(bytes.subarray(0, 2));
  buffer.append(bytes.subarray(2));
  assert.equal(buffer.toString(), "橘猫");
  assert.ok(!buffer.toString().includes("\uFFFD"));
});

test("BoundedText with a zero ceiling stores nothing", () => {
  const buffer = new BoundedText(0);
  buffer.append("anything");
  assert.equal(buffer.toString(), "");
  assert.equal(buffer.isTruncated, false);
});

test("environment variables override the defaults", () => {
  const saved = {
    turns: process.env.DOUBAO_PASEO_MAX_TURNS,
    turnMs: process.env.DOUBAO_PASEO_MAX_TURN_MS,
    idle: process.env.DOUBAO_PASEO_IDLE_MS,
    disk: process.env.DOUBAO_PASEO_MIN_FREE_DISK_MB,
  };

  process.env.DOUBAO_PASEO_MAX_TURNS = "3";
  process.env.DOUBAO_PASEO_MAX_TURN_MS = "1000";
  process.env.DOUBAO_PASEO_IDLE_MS = "0";
  process.env.DOUBAO_PASEO_MIN_FREE_DISK_MB = "10";

  try {
    const limits = resolveLimits();
    assert.equal(limits.maxConcurrentTurns, 3);
    assert.equal(limits.maxTurnMs, 1000);
    assert.equal(limits.idleRuntimeMs, 0);
    assert.equal(limits.minFreeDiskBytes, 10 * 1024 * 1024);
  } finally {
    restore("DOUBAO_PASEO_MAX_TURNS", saved.turns);
    restore("DOUBAO_PASEO_MAX_TURN_MS", saved.turnMs);
    restore("DOUBAO_PASEO_IDLE_MS", saved.idle);
    restore("DOUBAO_PASEO_MIN_FREE_DISK_MB", saved.disk);
  }
});

test("invalid environment values are ignored", () => {
  process.env.DOUBAO_PASEO_MAX_TURNS = "nope";
  try {
    assert.equal(resolveLimits().maxConcurrentTurns, DEFAULT_LIMITS.maxConcurrentTurns);
  } finally {
    restore("DOUBAO_PASEO_MAX_TURNS", undefined);
  }
});

test("freeDiskBytes reports a real filesystem and tolerates a missing path", async () => {
  assert.ok((await freeDiskBytes(tmpdir())) > 0);
  assert.equal(await freeDiskBytes(join(tmpdir(), "definitely-missing-xyz")), Number.POSITIVE_INFINITY);
});

test("requireFreeDisk degrades on a bounded probe and obeys AbortSignal", async (t) => {
  const originalStatfs = fsPromises.statfs;
  const warn = t.mock.method(console, "warn", () => {});
  fsPromises.statfs = (() => new Promise(() => {})) as typeof fsPromises.statfs;
  syncBuiltinESMExports();
  try {
    await requireFreeDisk(tmpdir(), 1, { timeoutMs: 12 });
    assert.ok(warn.mock.calls.some(({ arguments: args }) =>
      String(args[0]).includes("exceeded 12 ms")));

    const controller = new AbortController();
    const reason = new Error("cancel disk probe");
    const pending = requireFreeDisk(tmpdir(), 1, {
      signal: controller.signal,
      timeoutMs: 10_000,
    });
    controller.abort(reason);
    await assert.rejects(pending, reason);
  } finally {
    fsPromises.statfs = originalStatfs;
    syncBuiltinESMExports();
  }
});

test("requireFreeDisk still rejects a known low-disk filesystem immediately", async () => {
  const originalStatfs = fsPromises.statfs;
  fsPromises.statfs = (async () => ({
    bavail: 0,
    bsize: 4096,
  })) as unknown as typeof fsPromises.statfs;
  syncBuiltinESMExports();
  try {
    await assert.rejects(
      requireFreeDisk(tmpdir(), 1),
      (error: unknown) => error instanceof Error && "code" in error && error.code === "DISK_LOW",
    );
  } finally {
    fsPromises.statfs = originalStatfs;
    syncBuiltinESMExports();
  }
});

function restore(key: string, value: string | undefined): void {
  if (value === undefined) delete process.env[key];
  else process.env[key] = value;
}
