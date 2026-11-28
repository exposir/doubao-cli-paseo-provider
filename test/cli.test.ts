import { test } from "node:test";
import assert from "node:assert/strict";
import { chmodSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ProviderLaunch } from "@getpaseo/plugin/server/provider";
import {
  baseCliArgs,
  doubaoProviderInstallation,
  hasAcpFlag,
  inspectDoubaoInstallation,
  lastJsonObject,
  readDoubaoVersion,
} from "../server/cli.js";

test("lastJsonObject takes the last protocol line, not the first", () => {
  const stdout = [
    '{"type":"system","session_id":"s1"}',
    '{"type":"result","subtype":"success","result":{"type":"text","content":"done"}}',
    "",
  ].join("\n");
  assert.deepEqual(lastJsonObject(stdout), {
    type: "result",
    subtype: "success",
    result: { type: "text", content: "done" },
  });
});

test("lastJsonObject ignores CLI log lines", () => {
  const stdout = [
    '[cli-chat] {"level":"info","eventName":"cli_task_started"}',
    "some human text",
    '{"type":"result","subtype":"success"}',
  ].join("\n");
  assert.deepEqual(lastJsonObject(stdout), { type: "result", subtype: "success" });
});

test("lastJsonObject falls back past a malformed trailing object", () => {
  const stdout = ['{"type":"result","ok":true}', '{"type":"result", broken'].join("\n");
  assert.deepEqual(lastJsonObject(stdout), { type: "result", ok: true });
});

test("lastJsonObject returns null when the output has no JSON", () => {
  assert.equal(lastJsonObject(""), null);
  assert.equal(lastJsonObject("[cli-chat] nothing here\nplain text"), null);
});

test("lastJsonObject ignores JSON arrays", () => {
  assert.equal(lastJsonObject("[1,2,3]"), null);
});

test("ACP flags are removed from any argument position without losing unrelated options", () => {
  assert.deepEqual(baseCliArgs(["acp", "serve", "--model", "m1"]), ["--model", "m1"]);
  assert.deepEqual(
    baseCliArgs(["--flag", "acp", "serve", "--effort", "high"]),
    ["--flag", "--effort", "high"],
  );
  assert.deepEqual(baseCliArgs(["--model", "m1", "acp", "serve"]), ["--model", "m1"]);
  assert.deepEqual(baseCliArgs(["--acp", "--model", "m1"]), ["--model", "m1"]);
  assert.deepEqual(baseCliArgs(["--model", "m1", "--acp", "--effort", "high"]), ["--model", "m1", "--effort", "high"]);
  assert.deepEqual(baseCliArgs(["--model", "m1", "--effort", "high", "--acp"]), ["--model", "m1", "--effort", "high"]);

  assert.equal(hasAcpFlag(["acp", "serve", "--model", "m1"]), true);
  assert.equal(hasAcpFlag(["--model", "m1", "acp", "serve"]), true);
  assert.equal(hasAcpFlag(["--flag", "acp", "serve", "--effort", "high"]), true);
  assert.equal(hasAcpFlag(["--model", "m1", "--acp", "--effort", "high"]), true);
  assert.equal(hasAcpFlag(["--model", "m1", "--acp"]), true);
  assert.equal(hasAcpFlag(["--model", "m1", "--effort", "high"]), false);
});

test("installation inspection reports versions from a stripped ACP launch", async () => {
  const { launch, readArgs, readUpdateCheck } = versionCli(0, "doubao 2.38.4\n");
  assert.equal(await readDoubaoVersion(launch), "2.38.4");
  assert.deepEqual(readArgs(), ["--model", "m1", "--version"]);
  assert.equal(readUpdateCheck(), "1");

  const installation = doubaoProviderInstallation();
  assert.equal(installation.installUrl, "https://github.com/exposir/doubao-cli-paseo-provider#install");
  assert.ok(installation.inspect);
  assert.deepEqual(await installation.inspect({
    launch: { ...launch, resolved: true },
    signal: new AbortController().signal,
  }), { status: "installed", version: "2.38.4" });
});

test("installation inspection reports missing binaries and tolerates an unavailable version probe", async () => {
  assert.equal(await readDoubaoVersion(undefined), undefined);
  assert.deepEqual(await inspectDoubaoInstallation({
    signal: new AbortController().signal,
  }), { status: "not_installed" });

  const { launch } = versionCli(1, "");
  assert.deepEqual(await inspectDoubaoInstallation({
    launch: { ...launch, resolved: false },
    signal: new AbortController().signal,
  }), { status: "not_installed" });
  assert.deepEqual(await inspectDoubaoInstallation({
    launch: { ...launch, resolved: true },
    signal: new AbortController().signal,
  }), { status: "installed" });
});

test("version probes rethrow an aborted signal", async () => {
  const { launch } = versionCli(0, "doubao 2.38.4\n");
  const controller = new AbortController();
  const reason = new Error("version probe aborted");
  controller.abort(reason);
  const abortError = { name: "AbortError", code: "ABORT_ERR", cause: reason };
  await assert.rejects(readDoubaoVersion(launch, controller.signal), abortError);
  await assert.rejects(inspectDoubaoInstallation({
    launch: { ...launch, resolved: true },
    signal: controller.signal,
  }), abortError);
});

function versionCli(exitCode: number, output: string) {
  const dir = mkdtempSync(join(tmpdir(), "doubao-version-"));
  const command = join(dir, "doubao");
  const argsPath = join(dir, "args.txt");
  const updatePath = join(dir, "update.txt");
  writeFileSync(
    command,
    `#!/bin/sh
printf '%s\\n' "$@" > "${argsPath}"
printf '%s\\n' "\${DOUBAO_CLI_NO_UPDATE_CHECK:-}" > "${updatePath}"
if [ "${exitCode}" -eq 0 ]; then
  printf '%s' '${output.replace(/'/g, "'\\\''")}'
fi
exit ${exitCode}
`,
  );
  chmodSync(command, 0o755);
  const launch: ProviderLaunch = {
    command, args: ["acp", "serve", "--model", "m1"], env: {},
  };
  return {
    launch,
    readArgs: () => readFileSync(argsPath, "utf8").trim().split("\n"),
    readUpdateCheck: () => readFileSync(updatePath, "utf8").trim(),
  };
}
