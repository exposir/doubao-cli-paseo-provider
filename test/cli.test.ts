import { test } from "node:test";
import assert from "node:assert/strict";
import { once } from "node:events";
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import type { ProviderLaunch } from "@getpaseo/plugin/server/provider";
import {
  baseCliArgs,
  checkDoubaoAuth,
  doubaoProviderInstallation,
  hasAcpFlag,
  inspectDoubaoInstallation,
  lastJsonObject,
  readDoubaoVersion,
  spawnTurn,
  stopProcess,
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

test("discovery tolerates slow startup and separates auth timeouts from expired login", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "doubao-auth-probe-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const command = join(dir, "doubao");
  writeFileSync(command, `#!/bin/sh
case "$CASE" in
  cold-auth) exec /bin/sleep 5.5 ;;
  slow-version) /bin/sleep 5.5 && echo "doubao 2.38.4" ;;
  auth-timeout) exec /bin/sleep 30 ;;
  signed-out) echo login_required >&2; exit 4 ;;
esac
`, { mode: 0o700 });
  const launch = (scenario: string) => ({ command, args: ["acp", "serve"], env: { CASE: scenario } });
  const [cold, version, timeout, signedOut] = await Promise.all([
    checkDoubaoAuth(launch("cold-auth")),
    readDoubaoVersion(launch("slow-version")),
    checkDoubaoAuth(launch("auth-timeout")),
    checkDoubaoAuth(launch("signed-out")),
  ]);
  assert.deepEqual(cold, { available: true });
  assert.equal(version, "2.38.4");
  assert.equal(timeout.available, false);
  assert.match(timeout.diagnostic ?? "", /timed out after 15000 ms.*service may still be starting/);
  assert.doesNotMatch(timeout.diagnostic ?? "", /doubao login/);
  assert.equal(signedOut.available, false);
  assert.match(signedOut.diagnostic ?? "", /doubao login/);
});

test("stopProcess signals the group even when the launcher has already exited", {
  skip: process.platform === "win32",
}, async () => {
  const child = spawnTurn({ command: "/bin/sh", args: ["-c", "/bin/sleep 3 & exit 0"], env: {} }, []);
  const closed = once(child, "close");
  await once(child, "exit");
  await stopProcess(child);
  assert.equal(await Promise.race([
    closed.then(() => true), delay(1800, false, { ref: false }),
  ]), true);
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
