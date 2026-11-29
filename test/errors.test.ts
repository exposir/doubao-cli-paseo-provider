import { test } from "node:test";
import assert from "node:assert/strict";
import { DoubaoError, errorPayload, summarizeStderr, withErrorHint } from "../server/errors.js";

test("summarizeStderr drops CLI log noise", () => {
  const stderr = [
    '[cli-chat] {"level":"info","eventName":"im_request_started"}',
    "invalid_arguments: --model 参数非法",
    "",
  ].join("\n");
  assert.equal(summarizeStderr(stderr), "invalid_arguments: --model 参数非法");
});

test("summarizeStderr truncates very long output", () => {
  const summary = summarizeStderr("x".repeat(30), 10);
  assert.equal(summary, `${"x".repeat(10)}...`);
});

test("errorPayload keeps a provider error code", () => {
  assert.deepEqual(errorPayload(new DoubaoError("busy", "TURN_ACTIVE")), {
    message: "busy",
    code: "TURN_ACTIVE",
  });
  assert.deepEqual(errorPayload(new Error("boom")), {
    message: "boom",
    code: "DOUBAO_ERROR",
  });
});

test("summarizeStderr returns an empty string when only logs remain", () => {
  assert.equal(summarizeStderr('[cli-chat] {"level":"info"}\n\n  \n'), "");
});

test("summarizeStderr does not truncate output at exactly the limit", () => {
  assert.equal(summarizeStderr("x".repeat(10), 10), "x".repeat(10));
});

test("errorPayload handles thrown strings and unknown values", () => {
  assert.deepEqual(errorPayload("plain failure"), {
    message: "plain failure",
    code: "DOUBAO_ERROR",
  });
  assert.deepEqual(errorPayload({ nope: true }), {
    message: "[object Object]",
    code: "DOUBAO_ERROR",
  });
});

test("DoubaoError defaults to the generic code", () => {
  const error = new DoubaoError("nope");
  assert.equal(error.code, "DOUBAO_ERROR");
  assert.equal(error.name, "DoubaoError");
});

test("actionable error hints preserve the original message and code", () => {
  const login = "Run doubao login on the Paseo host, then try again.";
  const wait = "Pause before sending another request. Avoid retrying repeatedly.";
  const shorten = "Shorten or split the message, or remove an attachment, then send it again.";
  const cases = [
    ["EXIT_4", "CLI exited with code 4", login],
    ["DOUBAO_LOGIN_REQUIRED", "login_required", login],
    ["DOUBAO_LOGIN_REQUIRED", "Your session has expired. Run doubao login to sign in again.", ""],
    ["DOUBAO_CAPACITY_EXCEEDED", "Too many requests.", wait],
    ["DOUBAO_INTERNAL_ERROR", "Too many requests. Please try again later. (error code 710022004)", wait],
    ["DOUBAO_INTERNAL_ERROR", "The service is busy. Please try again later.\nDoubao stderr:\ncontext", wait],
    ["DOUBAO_INTERNAL_ERROR", "The server returned an error. (error code 710012004)", ""],
    ["DOUBAO_INTERNAL_ERROR", "Tool output mentions Too many requests. Please try again later.", ""],
    ["DOUBAO_INVALID_ARGUMENTS", "Invalid request parameters.", ""],
    ["DOUBAO_SESSION_BUSY", "The session is busy.", ""],
    ["PROMPT_TOO_LARGE", "Prompt is 20 bytes; the limit is 10", shorten],
    ["DOUBAO_MESSAGE_TOO_LONG", "标准输入超过 1048576 字节（1 MiB）。", shorten],
  ] as const;
  for (const [code, message, hint] of cases) {
    assert.deepEqual(withErrorHint({ message, code }), { code, message: hint ? `${message}\n${hint}` : message });
  }
});
