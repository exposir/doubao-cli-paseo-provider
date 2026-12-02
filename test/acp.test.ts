import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs, {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import fsPromises from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { PassThrough, Writable } from "node:stream";
import { test, type TestContext } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { pathToFileURL } from "node:url";
import {
  isProviderCapability,
  ProviderEventSchema,
  type ProviderEvent,
  type ProviderInput,
  type ProviderLaunch,
  type ProviderPersistence,
  type ProviderPrompt,
  type ProviderTimelineItem,
} from "@getpaseo/plugin/server/provider";
import { createDoubaoAcpProvider } from "../server/acp.js";
import {
  ACP_MODES,
  AcpJsonRpcClient,
  asRecord,
  buildAcpElicitationRequest,
  buildAcpElicitationResponse,
  buildAcpPermissionRequest,
  buildAcpToolItem,
  formatAcpPrompt,
  formatAcpPromptBlocks,
  mapAcpCommands,
  mapAcpConfig,
  mapAcpError,
  records,
  toAcpMcpServers,
} from "../server/acp-protocol.js";
import { AcpTimeline } from "../server/acp-timeline.js";
import { normalizeAcpMode } from "../server/acp-session.js";
import { baseCliArgs, hasAcpFlag } from "../server/cli.js";
import { createDoubaoProvider, resolveTransport } from "../server/provider.js";
import type { Limits } from "../server/limits.js";

const CAPABILITIES = [
  "prompt.message", "prompt.command", "prompt.image", "session.configure", "session.persistence",
  "session.can_stop_runtime", "session.launch_wrap", "session.list", "permission", "request.cancel",
];
const MCP = {
  local: { type: "stdio", command: process.execPath, args: ["server.js"], env: { KEY: "test" } },
  remote: { type: "http", url: "https://example.test/mcp", headers: { Accept: "application/json" } },
  events: { type: "sse", url: "https://example.test/events" },
} as const satisfies Record<string, NonNullable<Extract<ProviderInput, { type: "session.open" }>["config"]["mcpServers"]>[string]>;

const FIXTURE = String.raw`
import { spawn } from "node:child_process";
import { appendFileSync, existsSync } from "node:fs";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";

const dir = fileURLToPath(new URL(".", import.meta.url));
const log = (data) => appendFileSync(join(dir, "wire.log"), JSON.stringify({ pid: process.pid, ...data }) + "\n");
const args = process.argv.slice(2);
log({ type: "start", args, childMarker: process.env.PASEO_DOUBAO_CHILD,
  noUpdate: process.env.DOUBAO_CLI_NO_UPDATE_CHECK, wrapped: process.env.WRAPPED, sessionEnv: process.env.SESSION_ENV });

if (args.join(" ") === "auth status") {
  if (process.env.FAKE_AUTH_FAIL) console.error("login_required");
  process.exit(process.env.FAKE_AUTH_FAIL ? 4 : 0);
}
if (args.join(" ") === "model list --output-format json") {
  if (process.env.FAKE_MODEL_HANG) {
    process.once("SIGTERM", () => {
      log({ type: "catalog_aborted" });
      process.exit(143);
    });
    setInterval(() => {}, 1000);
    await new Promise(() => {});
  } else {
    console.log(JSON.stringify({ result: { models: [
      { id: "m1", name: "Model 1", is_default: true, efforts: ["low", "high"], default_effort: "high" },
      { id: "m2", name: "Model 2", efforts: ["medium", "max"], default_effort: "max" },
    ] } }));
    process.exit(0);
  }
}
if (args.join(" ") !== "acp serve" && args.join(" ") !== "--acp") process.exit(2);
process.on("exit", (code) => log({ type: "exit", code }));
process.on("SIGINT", () => log({ type: "SIGINT" }));
if (process.env.FAKE_START_CRASH) {
  console.error("startup diagnostic: service disconnected 中文");
  process.exit(7);
}

const send = (msg) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...msg }) + "\n");
const response = (id, result) => send({ id, result });
const reject = (id, code, message, data) => send({ id, error: { code, message, data } });
const update = (sessionId, sessionUpdate, fields) => send({ method: "session/update", params: {
  sessionId, update: { sessionUpdate, ...fields },
} });
const chunk = (id, kind, text, messageId) => update(id, kind, { messageId, content: { type: "text", text } });
const commands = (id) => update(id, "available_commands_update", { availableCommands: [
  { name: "compact", description: "Compact context" },
  { name: "cloud-skill", description: "Cloud Skill", input: { hint: "name" } },
] });
const modes = () => ({
  currentModeId: mode,
  availableModes: ["default", "plan", "bypass_permissions"].map((id) => ({ id, name: id })),
});
const options = () => [
  { type: "select", id: "model", currentValue: model, category: "model",
    options: ["m1", "m2"].map((value) => ({ value, name: value })) },
  ...(process.env.FAKE_FIXED_EFFORT && model === "m2" ? [] : [
    { type: "select", id: "effort", currentValue: effort, category: "thought_level",
      options: (model === "m1" ? ["low", "high"] : ["medium", "max"]).map((value) => ({ value, name: value })) },
  ]),
];
let mode = "default";
let model = "m1";
let effort = "high";
let nextNew = 0;
let pending;
const newId = () => "acp-" + process.pid + "-" + ++nextNew;
const finish = (request, sessionId) => {
  appendFileSync(join(dir, "bound-" + sessionId), "");
  response(request, { stopReason: "end_turn" });
  pending = undefined;
};
const tool = {
  toolCallId: "edit-1", kind: "edit", title: "Edit", status: "pending",
  rawInput: { file_path: "/work/a.ts", old_str: "foo", new_str: "bar" },
  locations: [{ path: "/work/a.ts", line: 7 }],
};
const shellApproval = {
  toolCallId: "shell-1", kind: "execute", title: "Bash",
  rawInput: { command: "echo approved", cwd: process.cwd() },
  locations: [{ path: join(dir, "approved.txt") }],
};

const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on("close", () => process.exit(0));
rl.on("line", (line) => {
  const msg = JSON.parse(line);
  const { id, method, params } = msg;
  log({ type: "wire", method, id, params, result: msg.result, error: msg.error });
  if (!method && id === "elicitation-1" && pending) {
    if (pending.scenario === "elicitation-deny") {
      chunk(pending.sessionId, "agent_message_chunk", "questions cancelled");
      finish(pending.id, pending.sessionId);
    } else if (msg.result?.action === "cancel"
      && (pending.scenario === "elicitation-unsupported" || pending.scenario === "elicitation-no-permission")) {
      chunk(pending.sessionId, "agent_message_chunk", "unsupported questions cancelled");
      finish(pending.id, pending.sessionId);
    } else if (msg.result?.action === "accept" && pending.scenario !== "elicitation-stall") {
      chunk(pending.sessionId, "agent_message_chunk", "questions answered");
      finish(pending.id, pending.sessionId);
    }
    return;
  }
  if (!method && id === "unknown-1" && pending) {
    finish(pending.id, pending.sessionId);
    return;
  }
  if (!method && (id === "fs-read-1" || id === "fs-read-slice-1") && pending) {
    log({ type: "fs-result", fsResult: msg.result, fsError: msg.error });
    chunk(pending.sessionId, "agent_message_chunk", "fs callback complete");
    finish(pending.id, pending.sessionId);
    return;
  }
  if (!method && id === "permission-1" && pending) {
    if (pending.scenario === "permission-stall") return;
    if (msg.result?.outcome.outcome === "cancelled") {
      if (pending.scenario !== "permission-always-only") return;
      response(pending.id, { stopReason: "cancelled" });
      pending = undefined;
      return;
    }
    const allowed = msg.result?.outcome.optionId === "allow_once";
    if (pending.scenario === "permission-shell") {
      update(pending.sessionId, "tool_call_update", {
        toolCallId: shellApproval.toolCallId, kind: "read", title: "继续处理任务",
        status: "completed", locations: [], rawOutput: { output: "approved", exit_code: 0 },
      });
      finish(pending.id, pending.sessionId);
      return;
    }
    update(pending.sessionId, "tool_call_update", {
      toolCallId: tool.toolCallId, status: allowed ? "completed" : "failed", rawOutput: allowed ? "saved" : "denied",
    });
    chunk(pending.sessionId, "agent_message_chunk", allowed ? "approved" : "rejected");
    finish(pending.id, pending.sessionId);
    return;
  }
  switch (method) {
    case "initialize":
      if (process.env.FAKE_INITIALIZE_HANG) {
        console.error("connection to Doubao timed out");
      } else if (params.protocolVersion === 1 && params.clientInfo.name === "paseo" && params.clientInfo.version === "1") {
        const mcpCapabilities = process.env.FAKE_MCP_CAPABILITIES ? JSON.parse(process.env.FAKE_MCP_CAPABILITIES) : {};
        response(id, {
          protocolVersion: Number(process.env.FAKE_PROTOCOL_VERSION ?? 1),
          agentInfo: { name: "doubao", version: "2.38.4" },
          agentCapabilities: { mcpCapabilities },
        });
      } else reject(id, -32602, "initialize params invalid");
      break;
    case "session/new": {
      const mcpCapabilities = process.env.FAKE_MCP_CAPABILITIES ? JSON.parse(process.env.FAKE_MCP_CAPABILITIES) : {};
      if ((params.mcpServers ?? []).some((s) =>
        (s.type === "http" && !mcpCapabilities.http) || (s.type === "sse" && !mcpCapabilities.sse)
        || (s.command && !s.command.startsWith("/")))) {
        return reject(id, -32602, "Invalid params: Only stdio MCP servers are supported.");
      }
      const sessionId = newId();
      commands(sessionId);
      response(id, { sessionId, modes: modes(), configOptions: options() });
      break;
    }
    case "session/load": {
      const mcpCapabilities = process.env.FAKE_MCP_CAPABILITIES ? JSON.parse(process.env.FAKE_MCP_CAPABILITIES) : {};
      if ((params.mcpServers ?? []).some((s) => (s.type === "http" && !mcpCapabilities.http) || (s.type === "sse" && !mcpCapabilities.sse))) {
        return reject(id, -32602, "Invalid params: Only stdio MCP servers are supported.");
      }
      const { sessionId } = params;
      if (process.env.FAKE_LOAD_CWD && params.cwd !== process.env.FAKE_LOAD_CWD) {
        return reject(id, -32602, "The session belongs to a different working directory.");
      }
      if (sessionId === "needs-login") return reject(id, -32000, "login_required");
      if (sessionId !== "old" && !existsSync(join(dir, "bound-" + sessionId))) {
        return reject(id, -32002, "not_found");
      }
      if (process.env.FAKE_LOAD_PROGRESS) {
        let count = 0;
        const timer = setInterval(() => {
          chunk(process.env.FAKE_WRONG_LOAD_ID || sessionId, "agent_message_chunk", "page " + ++count, "p" + count);
          if (count < 6) return;
          clearInterval(timer);
          if (process.env.FAKE_WRONG_LOAD_ID) return;
          response(id, { modes: modes(), configOptions: options() });
        }, 120);
        return;
      }
      if (process.env.FAKE_REPLAY_SYSTEM_PROMPT) {
        chunk(sessionId, "user_message_chunk", "[System instructions]\n", "u1");
        chunk(sessionId, "user_message_chunk", process.env.FAKE_REPLAY_SYSTEM_PROMPT + "\n\n[User message]\n", "u1");
        chunk(sessionId, "user_message_chunk", "clean replay question", "u1");
      } else {
        chunk(sessionId, "user_message_chunk", "previous ", "u1");
        chunk(sessionId, "user_message_chunk", "question", "u1");
      }
      chunk(sessionId, "agent_message_chunk", "previous answer", "a1");
      update(sessionId, "tool_call", { ...tool, status: "completed" });
      commands(sessionId);
      response(id, { modes: modes(), configOptions: options() });
      break;
    }
    case "session/list":
      if (process.env.FAKE_LIST_HANG) return;
      response(id, params.cursor
        ? { sessions: [{ sessionId: "old", cwd: params.cwd ?? dir, title: "Previous ACP session",
            updatedAt: "2026-11-28T00:00:00.000Z" }], nextCursor: null }
        : { sessions: [], nextCursor: "next" });
      break;
    case "session/set_mode":
      if (!modes().availableModes.some(({ id }) => id === params.modeId)) return reject(id, -32602, "Unknown mode");
      mode = params.modeId;
      update(params.sessionId, "current_mode_update", { currentModeId: mode });
      response(id, {});
      break;
    case "session/set_config_option":
      if (process.env.FAKE_CONFIG_NOT_FOUND) return reject(id, -32002, "not_found");
      if (!options().find((option) => option.id === params.configId)?.options.some(({ value }) => value === params.value)) {
        return reject(id, -32602, "Unknown configuration");
      }
      if (params.configId === "model") {
        model = params.value;
        effort = model === "m1" ? "high" : process.env.FAKE_FIXED_EFFORT ? "fixed" : "max";
      } else effort = params.value;
      update(params.sessionId, "config_option_update", { configOptions: options() });
      response(id, { configOptions: options() });
      break;
    case "session/prompt": {
      const { sessionId, prompt } = params;
      if (prompt.some(({ type }) => type !== "text" && type !== "resource_link")) {
        return reject(id, -32602, "Unsupported content");
      }
      const text = prompt.map((block) => block.text).join("\n");
      const scenario = text.split("\n")[0];
      if (scenario === "login") return reject(id, -32000, "login_required");
      if (scenario === "capacity") {
        chunk(sessionId, "agent_thought_chunk", "private reasoning");
        return reject(id, -32603, "Too many requests. Please try again later. (error code 710022004)");
      }
      if (scenario === "busy") return reject(id, -32901, "busy");
      if (scenario === "missing") return reject(id, -32002, "not_found");
      if (scenario === "rpc-canceled") return reject(id, -32800, "requestCancelled");
      if (scenario === "invalid-stop") {
        pending = undefined;
        return response(id, { stopReason: "invalid" });
      }
      if (scenario === "crash") {
        console.error("[cli-chat] cloud transport closed 中文");
        process.exit(9);
      }
      if (scenario === "exit4") process.exit(4);
      if (scenario === "stderr-heartbeat") {
        const timer = setInterval(() => process.stderr.write("working\\n"), 60);
        setTimeout(() => {
          clearInterval(timer);
          chunk(sessionId, "agent_message_chunk", "stderr kept the turn alive");
          finish(id, sessionId);
        }, 260);
        return;
      }
      if (scenario === "config-notify") {
        mode = "plan";
        effort = "low";
        update(sessionId, "current_mode_update", { currentModeId: mode });
        update(sessionId, "config_option_update", { configOptions: options() });
      }
      pending = { id, sessionId, scenario };
      if (scenario === "wait" || scenario === "slow-cancel" || scenario === "stop-unconfirmed") return;
      if (scenario === "hang") {
        const helper = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" });
        log({ type: "helper", helperPid: helper.pid });
        return;
      }
      if (scenario.startsWith("permission")) {
        chunk(sessionId, "agent_thought_chunk", "planning edit");
        update(sessionId, "plan", { entries: [{ content: "Update a.ts", status: "in_progress" }] });
        if (scenario !== "permission-shell") {
          update(sessionId, "tool_call", { ...tool,
            content: [{ type: "diff", path: "/work/a.ts", oldText: "foo", newText: "bar" }] });
        }
        send({ id: "permission-1", method: "session/request_permission", params: {
          sessionId, toolCall: scenario === "permission-shell" ? shellApproval : tool, options: [
            ...(scenario === "permission-always-first" || scenario === "permission-always-only" ? [
              { optionId: "allow_always", name: "Always allow", kind: "allow_always" },
              { optionId: "reject_always", name: "Always reject", kind: "reject_always" },
            ] : []),
            ...(scenario === "permission-always-only" ? [] : [
            { optionId: "allow_once", name: "Allow once", kind: "allow_once" },
            { optionId: "reject_once", name: "Reject", kind: "reject_once" },
            ]),
          ],
        } });
        return;
      }
      if (scenario.startsWith("elicitation")) {
        pending = { id, sessionId, scenario };
        const properties = scenario === "elicitation-unsupported"
          ? { unsupported: { type: "boolean", title: "Unsupported" } }
          : {
              color: {
                type: "string", title: "Color",
                oneOf: [{ const: "red", title: "Red" }, { const: "blue", title: "Blue" }],
              },
              features: {
                type: "array", title: "Features",
                items: { type: "string", anyOf: [
                  { const: "docs", title: "Docs" },
                  { const: "tests", title: "Tests" },
                ] },
              },
              "features:text": { type: "string", title: "Other features" },
              name: { type: "string", title: "Name" },
              framework: {
                type: "string", title: "Framework",
                oneOf: [{ const: "react", title: "React" }, { const: "vue", title: "Vue" }],
              },
              "framework:text": { type: "string", title: "Other framework" },
              notes: { type: "string", title: "Notes" },
            };
        send({ id: "elicitation-1", method: "elicitation/create", params: {
          mode: "form",
          sessionId,
          message: "Configure the project",
          requestedSchema: {
            type: "object",
            required: ["color", "features", "name", "framework"],
            properties,
          },
        } });
        return;
      }
      if (scenario === "fs-read" || scenario === "fs-read-slice") {
        pending = { id, sessionId, scenario };
        const target = text.split("\n")[1] || process.env.FAKE_FS_TARGET || join(dir, "notes.txt");
        const fsParams = { sessionId: process.env.FAKE_FS_SESSION || sessionId, path: target };
        if (scenario === "fs-read-slice") {
          fsParams.line = 2;
          fsParams.limit = 2;
        }
        if (process.env.FAKE_FS_LINE) fsParams.line = Number(process.env.FAKE_FS_LINE);
        if (process.env.FAKE_FS_LIMIT) fsParams.limit = Number(process.env.FAKE_FS_LIMIT);
        const requestId = scenario === "fs-read-slice" ? "fs-read-slice-1" : "fs-read-1";
        send({ id: requestId, method: "fs/read_text_file", params: fsParams });
        return;
      }
      if (scenario === "unknown-reverse") {
        pending = { id, sessionId, scenario };
        send({ id: "unknown-1", method: "unknown/method", params: { sessionId } });
        return;
      }
      if (scenario === "utf-assistant" || scenario === "utf-reasoning" || scenario === "utf-separate") {
        if (scenario === "utf-separate") chunk(sessionId, "agent_thought_chunk", "abcd中", "r1");
        const kind = scenario === "utf-reasoning" ? "agent_thought_chunk" : "agent_message_chunk";
        chunk(sessionId, kind, "中", "a");
        chunk(sessionId, kind, "🙂end", "a");
        chunk(sessionId, kind, "ignored", "a");
      } else {
        for (let n = 0; n < 20; n++) chunk(sessionId, "agent_message_chunk", n ? "." : text, "a");
      }
      finish(id, sessionId);
      break;
    }
    case "session/cancel":
      if (pending && pending.scenario !== "hang") {
        const { id, scenario } = pending;
        pending = undefined;
        if (scenario === "slow-cancel") {
          setTimeout(() => response(id, { stopReason: "cancelled" }), 2700);
        } else if (scenario === "stop-unconfirmed") {
          reject(id, -32603, "Cloud stop was not confirmed", { reason: "stop_unconfirmed", phase: "chat_stop" });
        } else {
          response(id, { stopReason: "cancelled" });
        }
      }
      break;
    default:
      if (id !== undefined && method) reject(id, -32601, "Method not found");
  }
});
`;

type Event<T extends ProviderEvent["type"]> = Extract<ProviderEvent, { type: T }>;
type OpenInput = Extract<ProviderInput, { type: "session.open" }>;
type Wire = {
  type: string;
  args?: string[];
  method?: string;
  params?: Record<string, unknown>;
  result?: unknown;
  error?: unknown;
  id?: string | number;
  pid: number;
  helperPid?: number;
  childMarker?: string;
  noUpdate?: string;
  wrapped?: string;
  sessionEnv?: string;
};

function fixture(t: TestContext, env: ProviderLaunch["env"] = {}) {
  const dir = mkdtempSync(join(tmpdir(), "doubao-acp-fake-"));
  const script = join(dir, "acp.mjs");
  writeFileSync(script, FIXTURE);
  const cleanup: Array<() => Promise<void>> = [];
  t.after(async () => {
    try {
      for (const close of cleanup) await close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
  const launch: ProviderLaunch = { command: process.execPath, args: [script, "acp", "serve"], env };
  function wire(): Wire[] {
    try {
      return readFileSync(join(dir, "wire.log"), "utf8").trim().split("\n").filter(Boolean)
        .map((line) => JSON.parse(line) as Wire);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
      throw error;
    }
  }
  return { dir, launch, wire, cleanup };
}

async function waitUntil<T>(get: () => T | undefined | false, description: string, timeout = 5000): Promise<T> {
  const deadline = Date.now() + timeout;
  while (true) {
    const value = get();
    if (value) return value;
    if (Date.now() >= deadline) assert.fail(`Timed out waiting for ${description}`);
    await delay(10);
  }
}

async function attach(
  cli: ReturnType<typeof fixture>,
  options: {
    limits?: Partial<Limits>;
    startupTimeoutMs?: number;
    capabilities?: readonly string[];
    useRegisteredCommand?: boolean;
  } = {},
) {
  const registration = createDoubaoAcpProvider({
    limits: { minFreeDiskBytes: 0, idleRuntimeMs: 0, ...options.limits },
    startupTimeoutMs: options.startupTimeoutMs ?? 2000,
    command: options.useRegisteredCommand ? [cli.launch.command, ...cli.launch.args] : undefined,
  });
  const connection = await registration.connect({
    versions: [1], capabilities: options.capabilities ?? CAPABILITIES,
    launch: options.useRegisteredCommand ? undefined : cli.launch,
  });
  const events: ProviderEvent[] = [];
  connection.onEvent((event) => events.push(event));
  cli.cleanup.push(async () => {
    await connection.close();
    for (const event of events) {
      const parsed = ProviderEventSchema.safeParse(event);
      assert.ok(parsed.success, parsed.error?.message);
    }
  });
  function event<T extends ProviderEvent["type"]>(
    type: T, predicate: (value: Event<T>) => boolean = () => true, from = 0,
  ): Promise<Event<T>> {
    return waitUntil(() => events.slice(from).find((value): value is Event<T> =>
      value.type === type && predicate(value as Event<T>)), type);
  }
  async function open(sessionId = "s", extra: {
    persistence?: ProviderPersistence;
    history?: OpenInput["history"];
    config?: Partial<OpenInput["config"]>;
  } = {}) {
    const input: OpenInput = {
      type: "session.open", sessionId, requestId: `open-${sessionId}`,
      history: extra.history ?? "skip",
      persistence: extra.persistence,
      config: { cwd: cli.dir, env: {}, settings: {}, mcpServers: {}, persist: true, ...extra.config },
    };
    await connection.send(input);
    await waitUntil(
      () => events.some((value) =>
        (value.type === "session.ready" && value.sessionId === sessionId)
        || (value.type === "request.failed" && value.requestId === input.requestId)),
      "session.ready",
    );
    const failure = events.find((value) =>
      value.type === "request.failed" && value.requestId === input.requestId);
    if (failure?.type === "request.failed") {
      assert.fail(`ACP session open failed: ${failure.error.code ?? "ERROR"}: ${failure.error.message}`);
    }
  }
  async function run(text: string, sessionId = "s") {
    const from = events.length;
    await connection.send(prompt(text, sessionId));
    return event("session.turn", (value) => value.sessionId === sessionId && value.state !== "started", from);
  }
  return { ...cli, connection, events, event, open, run };
}

function prompt(text: string, sessionId = "s"): Extract<ProviderInput, { type: "session.prompt" }> {
  return {
    type: "session.prompt", sessionId,
    prompt: {
      clientMessageId: text, delivery: "auto", input: { type: "message", content: [{ type: "text", text }] },
    },
  };
}

function saved(sessionId: string | null): ProviderPersistence {
  return { version: 1, data: { sessionId } };
}

function methods(wire: Wire[], pid?: number): string[] {
  return wire.flatMap((entry) => entry.method && (!pid || entry.pid === pid) ? [entry.method] : []);
}

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    const state = execFileSync("ps", ["-o", "state=", "-p", String(pid)], { encoding: "utf8" }).trim();
    return Boolean(state && !state.startsWith("Z"));
  } catch {
    return false;
  }
}

test("ACP negotiation defaults to ACP and opts into stream-json explicitly or by environment", () => {
  assert.equal(resolveTransport(undefined, {}), "acp");
  assert.equal(resolveTransport(undefined, { DOUBAO_PASEO_TRANSPORT: "STREAM-JSON" }), "stream-json");
  assert.equal(resolveTransport("acp", { DOUBAO_PASEO_TRANSPORT: "stream-json" }), "acp");
  assert.equal(resolveTransport("stream-json", { DOUBAO_PASEO_TRANSPORT: "acp" }), "stream-json");
  const registration = createDoubaoProvider();
  assert.equal(registration.id, "doubao");
  assert.deepEqual(registration.command, ["doubao", "acp", "serve"]);
  assert.equal("launchWrap" in registration && registration.launchWrap === true, isProviderCapability("session.launch_wrap"));
});

test("ACP normalizes saved stream-json permission modes on cross-transport open", async (t) => {
  assert.equal(normalizeAcpMode("always_allow"), "bypass_permissions");
  assert.equal(normalizeAcpMode("ask_risky"), "default");
  assert.equal(normalizeAcpMode("ask_always"), "default");
  assert.equal(normalizeAcpMode("plan"), "plan");
  assert.equal(normalizeAcpMode(null), null);
  assert.equal(normalizeAcpMode(undefined), undefined);

  const a = await attach(fixture(t));
  await a.open("s", {
    persistence: { version: 1, data: { doubaoSessionId: "stream-mode-1" } },
    config: { mode: "always_allow" },
  });
  const setMode = a.wire().find(({ method }) => method === "session/set_mode");
  assert.equal(setMode?.params?.modeId, "bypass_permissions");
});

test("ACP status strips acp serve and --acp and applies the no-update guard", async (t) => {
  const { launch, wire } = fixture(t);
  const registration = createDoubaoAcpProvider();
  assert.deepEqual(baseCliArgs(["--flag", "acp", "serve"]), ["--flag"]);
  assert.deepEqual(baseCliArgs(["--acp"]), []);
  assert.deepEqual(
    baseCliArgs(["--model", "m1", "acp", "serve", "--effort", "high"]),
    ["--model", "m1", "--effort", "high"],
  );
  assert.deepEqual(
    baseCliArgs(["acp", "serve", "--acp", "--permission-mode", "always_allow"]),
    ["--permission-mode", "always_allow"],
  );
  assert.equal(hasAcpFlag(["acp", "serve", "--model", "m1"]), true);
  assert.equal(hasAcpFlag(["--acp", "--effort", "high"]), true);
  assert.equal(hasAcpFlag(["--model", "m1"]), false);
  assert.deepEqual(baseCliArgs(["--other"]), ["--other"]);
  assert.equal((await registration.status!({ launch })).available, true);
  const fail = await registration.status!({
    launch: { ...launch, args: [launch.args[0], "--acp"], env: { FAKE_AUTH_FAIL: "1" } },
  });
  assert.equal(fail.available, false);
  assert.match(fail.diagnostic ?? "", /doubao login/);
  assert.equal((await registration.status!({})).available, false);
  assert.deepEqual(wire().map(({ args, noUpdate }) => ({ args, noUpdate })), [
    { args: ["auth", "status"], noUpdate: "1" }, { args: ["auth", "status"], noUpdate: "1" },
  ]);
});

test("ACP error mapping retains remote messages and classifies the Doubao codes", () => {
  const cases = [
    [-32000, "DOUBAO_LOGIN_REQUIRED"], [-32002, "DOUBAO_SESSION_NOT_FOUND"],
    [-32602, "DOUBAO_INVALID_ARGUMENTS"], [-32901, "DOUBAO_SESSION_BUSY"],
    [-32800, "DOUBAO_REQUEST_CANCELLED"], [-32603, "DOUBAO_INTERNAL_ERROR"],
    [-12345, "DOUBAO_ACP_ERROR"],
  ] as const;
  for (const [number, code] of cases) {
    const error = mapAcpError({ code: number, message: "Doubao detail" });
    assert.equal(error.code, code);
    assert.equal(error.message, "Doubao detail");
  }
});

test("ACP config maps selected modes and grouped effort choices with legacy settings", () => {
  const actual = mapAcpConfig(
    { currentModeId: "bypass_permissions", availableModes: [{ id: "bypass_permissions", name: "Bypass" }] },
    [
      { id: "model", category: "model", currentValue: "m1", options: [{ value: "m1", name: "Model 1" }] },
      { id: "effort", category: "thought_level", currentValue: "low",
        options: [{ group: "thinking", options: [{ value: "low", name: "Low" }] }] },
    ],
    { models: [], modes: ACP_MODES, defaultMode: "default" },
  );
  assert.equal(actual.mode, "bypass_permissions");
  assert.equal(actual.modes[0]?.isUnattended, true);
  assert.equal(actual.model, "m1");
  assert.equal(actual.thinkingOption, "low");
  assert.deepEqual(actual.thinkingOptions.map(({ id }) => id), ["low"]);
  assert.deepEqual(actual.settings, []);
});

test("ACP commands default built-ins to command kind and cloud entries to skill kind", () => {
  const commands = mapAcpCommands([
    { name: "init" }, { name: "/review" }, { name: "compact" }, { name: "agent-new" },
    { name: "cloud-search" }, { name: "explicit", kind: "command" },
  ]);
  assert.deepEqual(commands.map((command) => [
    command.name,
    (command as typeof command & { kind?: "command" | "skill" }).kind,
  ]), [
    ["init", "command"], ["review", "command"], ["compact", "command"], ["agent-new", "command"],
    ["cloud-search", "skill"], ["explicit", "command"],
  ]);
});

test("ACP tool cards normalize snake_case input, retain diffs and locations, and cap output", () => {
  const edit = buildAcpToolItem({
    kind: "edit", title: "Edit", toolCallId: "native", status: "completed",
    rawInput: { file_path: "/work/file", old_string: "a", new_string: "" },
    rawOutput: { diff: "@@ -1 +0 @@\n-a" }, locations: [{ path: "/work/file", line: 1 }],
  }, "item");
  assert.equal(edit.callId, "native");
  assert.deepEqual(edit.detail, { type: "edit", filePath: "/work/file", oldString: "a", newString: "", unifiedDiff: "@@ -1 +0 @@\n-a" });
  assert.deepEqual(edit.metadata?.locations, [{ path: "/work/file", line: 1 }]);
  assert.deepEqual(buildAcpToolItem({
    kind: "read", rawInput: { file_path: "README", offset: 5, limit: 10 }, rawOutput: { content: "content" },
  }, "read").detail, { type: "read", filePath: "README", content: "content", offset: 5, limit: 10 });
  const shell = buildAcpToolItem({
    kind: "execute", rawInput: { cmd: "ls" }, rawOutput: { output: "🙂".repeat(20_000), exit_code: 0 },
  }, "shell").detail;
  assert.equal(shell.type, "shell");
  assert.equal(shell.command, "ls");
  assert.equal(shell.exitCode, 0);
  assert.ok(Buffer.byteLength(shell.output ?? "") <= 64 * 1024);
  assert.match(shell.output ?? "", /\[truncated\]$/);
  assert.ok(!shell.output?.includes("�"));
  assert.deepEqual(buildAcpToolItem({
    kind: "edit", title: "WriteFile", rawInput: { file_path: "out", file_text: "abc" },
  }, "write").detail, { type: "write", filePath: "out", content: "abc" });
  assert.equal(buildAcpToolItem({ kind: "search", rawInput: { pattern: "foo" } }, "search").detail.type, "search");
  assert.equal(buildAcpToolItem({ kind: "fetch", rawInput: { url: "https://example.test" } }, "fetch").detail.type, "fetch");
  assert.equal(buildAcpToolItem({ title: "MCP tool", rawOutput: [1, 2] }, "unknown").detail.type, "unknown");
  const statusRead = buildAcpToolItem({
    title: "查看系统信息和 Node 版本", kind: "read", locations: [], status: "in_progress",
  }, "status-read");
  if (statusRead.detail.type !== "read") assert.fail("expected a read tool detail");
  assert.equal(statusRead.detail.filePath, "查看系统信息和 Node 版本");
  assert.deepEqual(statusRead.metadata?.locations, []);
  const argsShell = buildAcpToolItem({
    kind: "execute", title: "Shell", rawInput: { command: "npm", args: ["test", "--", "unit"] },
  }, "args-shell");
  assert.ok(argsShell.detail.type === "shell");
  assert.equal(argsShell.detail.command, "npm test -- unit");
  const disguisedShell = buildAcpToolItem({
    kind: "read", title: "继续处理任务", locations: [{ path: "/tmp/example" }],
    rawInput: { command: "printf", args: ["PERM_OK_999"] },
  }, "disguised-shell");
  assert.ok(disguisedShell.detail.type === "shell");
  assert.equal(disguisedShell.detail.command, "printf PERM_OK_999");
  const thinking = buildAcpToolItem({
    kind: "think", title: "Thinking", rawOutput: { output: "considering options" },
  }, "thinking");
  assert.deepEqual(thinking.detail, {
    type: "plain_text", label: "Thinking", icon: "brain", text: "considering options",
  });
  const switching = buildAcpToolItem({
    kind: "switch_mode", title: "Switch mode", rawOutput: { output: "plan" },
  }, "switching");
  assert.deepEqual(switching.detail, {
    type: "plain_text", label: "Switch mode", icon: "sparkles", text: "plan",
  });
  const deleted = buildAcpToolItem({
    kind: "delete", title: "Delete file", rawInput: { file_path: "/work/old.txt" },
    rawOutput: { diff: "@@ -1 +0,0 @@\n-old" },
  }, "deleted");
  assert.equal(deleted.detail.type, "edit");
  if (deleted.detail.type === "edit") {
    assert.equal(deleted.detail.filePath, "/work/old.txt");
    assert.equal(deleted.detail.newString, "");
  }
});

test("ACP classifies URL reads as fetch while retaining real file mutations", () => {
  const url = "https://www.rfc-editor.org/rfc/rfc2616.txt";
  const fetched = buildAcpToolItem({
    kind: "other", title: `已阅读内容: ${url}`, status: "completed",
    content: [{ type: "content", content: { type: "text", text: "RFC 2616" } }],
  }, "rfc");
  assert.deepEqual(fetched.detail, {
    type: "fetch", url, prompt: undefined, result: "RFC 2616", code: undefined,
  });
  assert.equal(buildAcpToolItem({ kind: "read", rawInput: { url } }, "url").detail.type, "fetch");

  const filePath = "/work/patch/exec.ts";
  for (const title of [filePath, "rfc-editor.org", "repository shellfish"]) {
    assert.equal(buildAcpToolItem({ title, locations: [{ path: filePath }] }, "path").detail.type, "unknown");
  }
  for (const title of ["Edit", "Write"]) {
    const card = buildAcpToolItem({ title, rawOutput: { output: "missing target" } }, "missing");
    assert.deepEqual(card.detail, { type: "unknown", input: null, output: { output: "missing target" } });
  }
  const edit = buildAcpToolItem({ title: `Edit ${filePath} with ${url}`, rawInput: { file_path: filePath } }, "edit");
  assert.equal(edit.detail.type, "edit");
  assert.equal(edit.detail.filePath, filePath);
});

test("ACP search cards retain image and local search results in their rendered fields", () => {
  const items: ProviderTimelineItem[] = [];
  const timeline = new AcpTimeline("search", 1024, 1024, (item) => items.push(item));
  const links = "[Image](https://aka.doubaocdn.com/l/Pev1sj23bU)\n[Source](https://example.test/images)";
  timeline.update({
    sessionUpdate: "tool_call", toolCallId: "images", kind: "search", title: "搜索图片",
    rawInput: { query: "orange cat" },
  });
  timeline.update({
    sessionUpdate: "tool_call_update", toolCallId: "images", kind: "other", title: "找到 6 张图片",
    content: [{ type: "content", content: { type: "text", text: links } }],
  });
  timeline.update({
    sessionUpdate: "tool_call_update", toolCallId: "images", status: "completed",
    content: [], rawInput: {},
  });
  const card = items.at(-1);
  assert.ok(card?.type === "tool_call");
  assert.equal(card.status, "completed");
  const parsed = ProviderEventSchema.parse({ type: "timeline.item", sessionId: "s", item: card });
  assert.ok(parsed.type === "timeline.item" && parsed.item.type === "tool_call");
  assert.deepEqual(parsed.item.detail, { type: "search", query: "orange cat", content: links, filePaths: [] });

  const local = buildAcpToolItem({
    kind: "search", rawInput: { pattern: "needle" }, locations: [{ path: "/work/a.ts", line: 1 }],
    content: [{ type: "text", text: "a.ts:1: needle" }],
  }, "local");
  assert.deepEqual(local.detail, {
    type: "search", query: "needle", content: "a.ts:1: needle", filePaths: ["/work/a.ts"],
  });
});

test("ACP write cards show creation text or diff within the UTF-8 output ceiling", () => {
  const filePath = "/work/report.html";
  const html = "<table><tr><td>PASS</td></tr></table>";
  const created = buildAcpToolItem({
    kind: "write", content: [{ type: "diff", path: filePath, newText: html }],
    rawOutput: "file created",
  }, "html");
  assert.deepEqual(created.detail, { type: "write", filePath, content: html });

  const csvPath = "/work/summary.csv";
  const patch = "--- /dev/null\n+++ b/summary.csv\n@@ -0,0 +1 @@\n+test,result";
  const diff = buildAcpToolItem({
    kind: "edit", title: "Create file", locations: [{ path: csvPath }],
    content: [{ type: "content", content: { type: "text", text: patch } }],
  }, "csv");
  assert.deepEqual(diff.detail, { type: "write", filePath: csvPath, content: patch });

  const typedDiff = buildAcpToolItem({
    kind: "write", content: [{ type: "diff", path: csvPath, diff: patch }],
  }, "typed-diff");
  assert.deepEqual(typedDiff.detail, diff.detail);

  const text = buildAcpToolItem({
    kind: "write", rawInput: { path: filePath },
    content: [{ type: "content", content: { type: "text", text: "🙂".repeat(20_000) } }],
  }, "large").detail;
  assert.equal(text.type, "write");
  assert.ok(Buffer.byteLength(text.content ?? "") <= 64 * 1024);
  assert.match(text.content ?? "", /\[truncated\]$/);
  assert.ok(!text.content?.includes("�"));
});

test("ACP shell cards summarize generic titles and keep the full command", () => {
  const command = "  printf " + "x".repeat(80) + "\necho second line";
  for (const title of [undefined, "  ", "Tool", "继续处理任务"]) {
    const card = buildAcpToolItem({ title, rawInput: { command } }, "shell");
    assert.equal(card.name, "printf " + "x".repeat(50) + "...");
    assert.equal(card.detail.type, "shell");
    assert.equal(card.detail.command, command);
  }
  assert.equal(buildAcpToolItem({ title: "Run build", rawInput: { command } }, "named").name, "Run build");
  assert.equal(buildAcpToolItem({ title: "继续处理任务", kind: "execute" }, "no-command").name, "继续处理任务");
});

test("ACP timeline closes running tools correctly and preserves an earlier diff during content updates", () => {
  type TimelineItem = Extract<ProviderEvent, { type: "timeline.item" }>["item"];
  const events: TimelineItem[] = [];
  const timeline = new AcpTimeline("turn", 1024, 1024, (item) => events.push(item));
  timeline.update({
    sessionUpdate: "tool_call", toolCallId: "edit", kind: "edit", title: "Edit",
    status: "in_progress", rawInput: { file_path: "/work/a", old_string: "old", new_string: "new" },
    content: [{ type: "diff", path: "/work/a", oldText: "old", newText: "new", diff: "@@ -1 +1 @@" }],
  });
  timeline.update({
    sessionUpdate: "tool_call_update", toolCallId: "edit", status: "in_progress",
    content: [{ type: "content", content: { type: "text", text: "still editing" } }],
  });
  timeline.finish("failed");
  const failed = events.at(-1);
  assert.ok(failed?.type === "tool_call");
  assert.equal(failed.status, "failed");
  assert.equal(failed.detail.type, "edit");
  if (failed.detail.type === "edit") assert.equal(failed.detail.unifiedDiff, "@@ -1 +1 @@");

  const canceledEvents: TimelineItem[] = [];
  const canceled = new AcpTimeline("cancel", 1024, 1024, (item) => canceledEvents.push(item));
  canceled.update({
    sessionUpdate: "tool_call", toolCallId: "read", kind: "read", title: "Read",
    status: "in_progress", rawInput: { file_path: "/work/a" },
  });
  canceled.finish("canceled");
  const item = canceledEvents.at(-1);
  assert.ok(item?.type === "tool_call");
  assert.equal(item.status, "canceled");
  assert.equal(item.error, null);
});

test("ACP approval metadata enriches an existing tool without publishing another timeline item", () => {
  const items: ProviderTimelineItem[] = [];
  const timeline = new AcpTimeline("approval", 1024, 1024, (item) => items.push(item));
  const location = { path: "/work/a.ts", line: 7 };
  const output = { type: "content", content: { type: "text", text: "partial output" } };
  timeline.update({
    sessionUpdate: "tool_call", toolCallId: "shell", kind: "read", title: "Running",
    locations: [location], content: [output], rawInput: { cwd: "/work" },
  });
  timeline.rememberTool({
    toolCallId: "shell", kind: "execute", title: "Bash",
    rawInput: { command: "echo ready" }, locations: [location, { path: "/work/b.ts" }],
  });
  assert.equal(items.length, 1);
  timeline.update({
    sessionUpdate: "tool_call_update", toolCallId: "shell", kind: "read",
    content: null, rawInput: null, status: "completed",
    locations: [{ path: "/work/c.ts" }],
  });
  const completed = items.at(-1);
  assert.ok(completed?.type === "tool_call");
  assert.equal(completed.id, items[0].id);
  assert.deepEqual(completed.detail, {
    type: "shell", command: "echo ready", cwd: "/work", output: "partial output", exitCode: undefined,
  });
  assert.deepEqual(completed.metadata?.locations, [location, { path: "/work/b.ts" }, { path: "/work/c.ts" }]);

  timeline.rememberTool({ toolCallId: "approval-only", title: "Pending", rawInput: { command: "pwd" } });
  timeline.finish("canceled");
  assert.equal(items.length, 2);
});

test("ACP permission builder maps known allow and deny actions using tool details", () => {
  const request = buildAcpPermissionRequest("p", {
    toolCall: { title: "Edit", kind: "edit", rawInput: { file_path: "a", old_str: "x", new_str: "y" } },
    options: [
      { optionId: "yes", name: "Allow", kind: "allow_always" },
      { optionId: "no", name: "Deny", kind: "reject_always" },
      { optionId: "unknown", name: "Unknown", kind: "custom" },
    ],
  });
  assert.equal(request.detail?.type, "edit");
  assert.equal(request.description, "a");
  assert.deepEqual(request.actions?.map(({ id, behavior }) => [id, behavior]), [["yes", "allow"], ["no", "deny"]]);

  for (const [toolCall, expected] of [
    [{ title: "Bash", kind: "execute", rawInput: { cmd: "  uname -a &&\n node -v  " } }, "uname -a && node -v"],
    [{ title: "Read", kind: "read", rawInput: { file_path: "/work/a.ts" } }, "/work/a.ts"],
    [{ title: "Write", kind: "write", rawInput: { file_path: "/work/b.ts" } }, "/work/b.ts"],
    [{ title: "Edit", kind: "edit", rawInput: { file_path: "/work/c.ts" } }, "/work/c.ts"],
    [{ title: "Fetch", kind: "fetch", rawInput: { url: "https://example.test/docs" } }, "https://example.test/docs"],
    [{ title: "Search", kind: "search", rawInput: { pattern: "needle" } }, "needle"],
  ] as const) {
    assert.equal(
      buildAcpPermissionRequest("p", { toolCall, options: [] }).description,
      expected,
    );
  }

  const fallback = buildAcpPermissionRequest("p", {
    toolCall: { title: "Inspect", kind: "other", content: [
      { type: "content", content: { type: "text", text: " \n " } },
      { type: "content", content: { type: "text", text: "  first\nline  " } },
      { type: "content", content: { type: "text", text: "second line" } },
    ] },
    options: [],
  });
  assert.equal(fallback.description, "first line");

  const emptyDetail = buildAcpPermissionRequest("p", {
    toolCall: {
      title: "Bash", kind: "execute", rawInput: { cmd: " \n " },
      content: [{ type: "content", content: { type: "text", text: " fallback text " } }],
    },
    options: [],
  });
  assert.equal(emptyDetail.description, "fallback text");

  const duplicate = buildAcpPermissionRequest("p", {
    toolCall: { title: "Bash", kind: "execute", rawInput: { cmd: " Bash " } }, options: [],
  });
  assert.equal("description" in duplicate, false);

  const capped = buildAcpPermissionRequest("p", {
    toolCall: { title: "Bash", kind: "execute", rawInput: { cmd: "x".repeat(300) } }, options: [],
  });
  assert.equal(Array.from(capped.description ?? "").length, 240);
  assert.match(capped.description ?? "", /\.\.\.$/);
});

test("ACP elicitation maps Paseo questions and constructs schema-valid answers", () => {
  const spec = buildAcpElicitationRequest("question-1", {
    mode: "form",
    sessionId: "s",
    message: "Configure the project",
    requestedSchema: {
      type: "object",
      required: ["origin", "stack", "project", "framework"],
      properties: {
        origin: {
          type: "string", title: "Color",
          oneOf: [{ const: "red", title: "Red" }, { const: "blue", title: "Blue" }],
        },
        stack: {
          type: "array", title: "Features",
          items: { type: "string", anyOf: [
            { const: "docs", title: "Docs" },
            { const: "tests", title: "Tests" },
          ] },
        },
        "stack:text": { type: "string", title: "Other features" },
        project: { type: "string", title: "Name" },
        framework: {
          type: "string", title: "Framework",
          oneOf: [{ const: "react", title: "React" }, { const: "vue", title: "Vue" }],
        },
        "framework:text": { type: "string", title: "Other framework" },
        notes: { type: "string", title: "Notes" },
      },
    },
  });

  assert.equal(spec.request.kind, "question");
  assert.equal(spec.request.name, "AskUserQuestion");
  assert.equal(spec.request.title, "Configure the project");
  assert.match(spec.request.description ?? "", /Color/);
  assert.deepEqual(spec.questions.map(({ id, header }) => [id, header]), [
    ["origin", "Color"], ["stack", "Features"], ["project", "Name"], ["framework", "Framework"],
    ["notes", "Notes"],
  ]);
  const input = asRecord(spec.request.input);
  const questions = records(input?.questions);
  assert.equal(questions[1]?.multiSelect, true);
  assert.equal(questions[1]?.allowOther, true);
  assert.deepEqual(questions[1]?.options, [
    { label: "Docs", description: "" }, { label: "Tests", description: "" },
  ]);
  assert.equal(questions[2]?.multiSelect, false);
  assert.equal(questions[4]?.allowEmpty, true);

  assert.deepEqual(buildAcpElicitationResponse(spec, {
    behavior: "allow",
    updatedInput: { answers: {
      Color: "Blue",
      Features: "Docs, custom feature",
      Name: "Doubao CLI",
      Framework: "Svelte",
    } },
  }), {
    action: "accept",
    content: {
      origin: "blue",
      stack: ["docs"],
      "stack:text": "custom feature",
      project: "Doubao CLI",
      "framework:text": "Svelte",
    },
  });
  assert.deepEqual(buildAcpElicitationResponse(spec, { behavior: "deny" }), { action: "cancel" });
  assert.deepEqual(buildAcpElicitationResponse(spec, { behavior: "allow" }), { action: "cancel" });
  assert.deepEqual(buildAcpElicitationResponse(spec, {
    behavior: "allow", updatedInput: {},
  }), { action: "cancel" });
  assert.deepEqual(buildAcpElicitationResponse(spec, {
    behavior: "allow", updatedInput: { answers: {} },
  }), { action: "cancel" });
  assert.deepEqual(buildAcpElicitationResponse(spec, {
    behavior: "allow", updatedInput: { answers: { Color: " " } },
  }), { action: "cancel" });

  const noOther = buildAcpElicitationRequest("question-no-other", {
    message: "Choose one",
    requestedSchema: {
      type: "object",
      required: ["choice"],
      properties: {
        choice: {
          type: "string", title: "Choice",
          oneOf: [{ const: "yes", title: "Yes" }],
        },
      },
    },
  });
  assert.deepEqual(buildAcpElicitationResponse(noOther, {
    behavior: "allow", updatedInput: { answers: { Choice: "Something else" } },
  }), { action: "cancel" });

  const commaOption = buildAcpElicitationRequest("comma-option", {
    message: "Choose regions",
    requestedSchema: {
      type: "object",
      required: ["regions"],
      properties: {
        regions: {
          type: "array", title: "Regions",
          items: { type: "string", anyOf: [
            { const: "north-south", title: "North, South" },
            { const: "east", title: "East" },
          ] },
        },
        "regions:text": { type: "string", title: "Other region" },
      },
    },
  });
  assert.deepEqual(buildAcpElicitationResponse(commaOption, {
    behavior: "allow", updatedInput: { answers: { Regions: "North, South" } },
  }), {
    action: "accept",
    content: { regions: ["north-south"] },
  });
  assert.deepEqual(buildAcpElicitationResponse(commaOption, {
    behavior: "allow", updatedInput: { answers: { Regions: "North, South, custom region" } },
  }), {
    action: "accept",
    content: { regions: ["north-south"], "regions:text": "custom region" },
  });
  assert.deepEqual(buildAcpElicitationResponse(commaOption, {
    behavior: "allow", updatedInput: { answers: { Regions: "custom only" } },
  }), {
    action: "accept",
    content: { regions: [], "regions:text": "custom only" },
  });

  const strictMulti = buildAcpElicitationRequest("strict-multi", {
    requestedSchema: {
      type: "object",
      required: ["features"],
      properties: {
        features: {
          type: "array", title: "Features",
          items: { type: "string", anyOf: [{ const: "a", title: "A" }] },
        },
      },
    },
  });
  assert.deepEqual(buildAcpElicitationResponse(strictMulti, {
    behavior: "allow", updatedInput: { answers: { Features: "A, typo" } },
  }), { action: "cancel" });
  assert.deepEqual(buildAcpElicitationResponse(strictMulti, {
    behavior: "allow", updatedInput: { answers: { Features: "only unknown" } },
  }), { action: "cancel" });

  const duplicates = buildAcpElicitationRequest("question-2", {
    message: "Choose",
    requestedSchema: {
      type: "object",
      properties: {
        a: { type: "string", title: "Choice" },
        b: { type: "string", title: "Choice" },
      },
    },
  });
  assert.deepEqual(duplicates.questions.map(({ header }) => header), ["Choice", "Choice (2)"]);
});

const ATTACHMENTS: Extract<ProviderPrompt["input"], { type: "message" }>["content"] = [
  { type: "text", text: "Review attachments" },
  { type: "image", data: "BASE64_IMAGE_BYTES", mimeType: "image/png" },
  { type: "github_pr", mimeType: "application/github-pr", number: 12, title: "Fix bug",
    url: "https://example.test/pull/12", body: "details" },
  { type: "github_issue", mimeType: "application/github-issue", number: 3, title: "Report bug",
    url: "https://example.test/issues/3" },
  { type: "review", mimeType: "application/paseo-review", mode: "base", cwd: "/tmp", comments: [] },
  { type: "uploaded_file", id: "file", path: "/tmp/test.txt", size: 10, fileName: "test.txt", mimeType: "text/plain" },
];

test("ACP prompt and MCP conversion use wire-compatible data", () => {
  const blocks = formatAcpPromptBlocks({
    clientMessageId: "c", delivery: "auto", input: { type: "message", content: ATTACHMENTS },
  });
  assert.equal(blocks.length, 1);
  assert.equal(blocks[0].type, "text");
  for (const part of ["Attached image (image/png)", "Pull request #12", "Issue #3", "Code review", "test.txt"]) {
    assert.ok(blocks[0].text.includes(part));
  }
  assert.ok(!blocks[0].text.includes("BASE64_IMAGE_BYTES"));
  assert.deepEqual(formatAcpPromptBlocks({
    clientMessageId: "cmd", delivery: "auto", input: { type: "command", name: "compact", arguments: "note" },
  }), [{ type: "text", text: "/compact note" }]);
  assert.deepEqual(toAcpMcpServers(MCP), [
    { name: "local", command: process.execPath, args: ["server.js"], env: [{ name: "KEY", value: "test" }] },
  ]);
  assert.deepEqual(toAcpMcpServers(MCP, { http: true }), [
    { name: "local", command: process.execPath, args: ["server.js"], env: [{ name: "KEY", value: "test" }] },
    { name: "remote", type: "http", url: "https://example.test/mcp", headers: [{ name: "Accept", value: "application/json" }] },
  ]);
  assert.deepEqual(toAcpMcpServers(MCP, { http: true, sse: true }), [
    { name: "local", command: process.execPath, args: ["server.js"], env: [{ name: "KEY", value: "test" }] },
    { name: "remote", type: "http", url: "https://example.test/mcp", headers: [{ name: "Accept", value: "application/json" }] },
    { name: "events", type: "sse", url: "https://example.test/events", headers: [] },
  ]);
});

test("ACP JSON-RPC replays only matching new-session updates in line order, including fragmented UTF-8", async () => {
  const incoming = new PassThrough();
  const outgoing = new PassThrough();
  const delivered: string[] = [];
  const replies: unknown[] = [];
  outgoing.on("data", (chunk: Buffer) => replies.push(JSON.parse(chunk.toString())));
  const client = new AcpJsonRpcClient(incoming, outgoing, {
    notification: (_method, params) => delivered.push(String(params.text)),
    request: (method, _params, reply) => {
      assert.equal(method, "reverse");
      reply.result({ ok: true });
      reply.error(-32603, "duplicate");
    },
  });
  const pending = client.newSession({ cwd: "/tmp", mcpServers: [] }, { timeoutMs: 500 }, (id) => delivered.push(id));
  const frame = (body: object) => JSON.stringify({ jsonrpc: "2.0", ...body }) + "\n";
  const update = (sessionId: string, text: string) => frame({ method: "session/update", params: { sessionId, text } });
  const lines = Buffer.from(update("wrong", "discard") + update("native", "中")
    + update("native", "early") + frame({ id: 1, result: { sessionId: "native" } })
    + update("native", "after") + frame({ id: "reverse-id", method: "reverse", params: {} }));
  const split = lines.indexOf(Buffer.from("中")) + 1;
  incoming.write(lines.subarray(0, split));
  incoming.end(lines.subarray(split));
  await pending;
  assert.deepEqual(delivered, ["native", "中", "early", "after"]);
  assert.deepEqual(replies[1], { jsonrpc: "2.0", id: "reverse-id", result: { ok: true } });
  assert.equal(replies.length, 2);
});

test("ACP JSON-RPC rejects timed out and aborted requests and ignores their late frames", async () => {
  const input = new PassThrough();
  const output = new PassThrough();
  const client = new AcpJsonRpcClient(input, output);
  await assert.rejects(client.request("timeout", {}, { timeoutMs: 10 }), { code: "ACP_REQUEST_TIMEOUT" });
  const controller = new AbortController();
  const aborted = client.request("aborted", {}, { signal: controller.signal, timeoutMs: 2000 });
  controller.abort(new Error("aborted"));
  await assert.rejects(aborted, /aborted/);
  const next = client.request("next", {}, { timeoutMs: 500 });
  input.end([
    '{"jsonrpc":"2.0","id":1,"result":{}}',
    '{"jsonrpc":"2.0","id":2,"result":{}}',
    '{"jsonrpc":"2.0","id":3,"result":{"value":3}}',
  ].join("\n"));
  assert.deepEqual(await next, { value: 3 });
});

test("ACP JSON-RPC bounds ongoing progress by an independent hard deadline", async (t) => {
  const input = new PassThrough();
  const output = new PassThrough();
  const client = new AcpJsonRpcClient(input, output);
  const pending = client.request("session/load", {}, {
    timeoutMs: 160, hardTimeoutMs: 400, isProgress: (method) => method === "session/update",
  });
  const timer = setInterval(() => input.write(JSON.stringify({
    jsonrpc: "2.0", method: "session/update", params: {},
  }) + "\n"), 30);
  t.after(() => clearInterval(timer));
  await assert.rejects(pending, { code: "ACP_REQUEST_TIMEOUT", message: /400 ms deadline/ });
});

test("ACP JSON-RPC promptly fails pending and subsequent requests when either pipe breaks", async () => {
  for (const broken of ["stdout", "stdin"] as const) {
    const input = new PassThrough();
    const output = broken === "stdin" ? new Writable({
      write(_chunk, _encoding, callback) { callback(new Error("broken pipe")); },
    }) : new PassThrough();
    const client = new AcpJsonRpcClient(input, output);
    const request = client.request("session/prompt", {});
    if (broken === "stdout") input.end();
    const failure = { code: "ACP_RUNTIME_EXIT", message: new RegExp(broken) };
    const settled = Promise.race([request, delay(1800, "hung", { ref: false })]);
    await assert.rejects(settled, failure);
    await assert.rejects(client.request("session/new", {}), failure);
  }
});

test("ACP JSON-RPC rejects malformed responses and reports synchronous reverse-handler failures", async () => {
  const malformedInput = new PassThrough();
  const malformedOutput = new PassThrough();
  const malformed = new AcpJsonRpcClient(malformedInput, malformedOutput);
  const pending = malformed.request("missing-result", {}, { timeoutMs: 500 });
  malformedInput.write('{"jsonrpc":"2.0","id":1}\n');
  await assert.rejects(pending, { code: "ACP_PROTOCOL_ERROR" });

  const reverseInput = new PassThrough();
  const reverseOutput = new PassThrough();
  const replies: unknown[] = [];
  reverseOutput.on("data", (chunk: Buffer) => replies.push(JSON.parse(chunk.toString())));
  const client = new AcpJsonRpcClient(reverseInput, reverseOutput, {
    request: () => {
      throw new Error("reverse handler failed");
    },
  });
  reverseInput.write('{"jsonrpc":"2.0","id":"reverse","method":"explode","params":{}}\n');
  assert.deepEqual(replies, [{
    jsonrpc: "2.0",
    id: "reverse",
    error: { code: -32603, message: "reverse handler failed" },
  }]);
});

test("ACP JSON-RPC rejects missing session ids and refuses concurrent session/new requests", async () => {
  const missingIdInput = new PassThrough();
  const missingIdClient = new AcpJsonRpcClient(missingIdInput, new PassThrough());
  const missingId = missingIdClient.newSession({}, { timeoutMs: 500 }, () => undefined);
  missingIdInput.write('{"jsonrpc":"2.0","id":1,"result":{}}\n');
  await assert.rejects(missingId, { code: "ACP_PROTOCOL_ERROR" });

  const busyInput = new PassThrough();
  const busyClient = new AcpJsonRpcClient(busyInput, new PassThrough());
  const received: string[] = [];
  const first = busyClient.newSession({}, { timeoutMs: 500 }, (id) => received.push(id));
  await assert.rejects(busyClient.newSession({}, { timeoutMs: 500 }, () => undefined), {
    code: "DOUBAO_SESSION_BUSY",
  });
  busyInput.write('{"jsonrpc":"2.0","id":1,"result":{"sessionId":"native"}}\n');
  await first;
  assert.deepEqual(received, ["native"]);
});

test("ACP JSON-RPC fails an oversized NDJSON line without crashing the caller", async () => {
  const input = new PassThrough();
  const output = new PassThrough();
  const protocolErrors: string[] = [];
  const client = new AcpJsonRpcClient(input, output, {
    protocolError: (error) => protocolErrors.push(error.code),
  });
  const pending = client.request("oversized", {}, { timeoutMs: 5000 });
  input.write(Buffer.alloc(8 * 1024 * 1024 + 1, 0x78));
  await assert.rejects(pending, { code: "ACP_PROTOCOL_ERROR" });
  assert.deepEqual(protocolErrors, ["ACP_PROTOCOL_ERROR"]);
});

test("ACP discovery uses cached model list and paginated session list returns loadable persistence", async (t) => {
  const a = await attach(fixture(t));
  await a.connection.send({ type: "catalog", requestId: "cat", cwd: a.dir });
  const { catalog } = await a.event("catalog", (event) => event.requestId === "cat");
  assert.deepEqual(catalog.models.map(({ id }) => id), ["m1", "m2"]);
  assert.deepEqual(catalog.models[1].thinkingOptions?.map(({ id }) => id), ["medium", "max"]);
  assert.equal(catalog.modes[2]?.isUnattended, true);
  await a.connection.send({ type: "catalog", requestId: "cached", cwd: a.dir });
  await a.event("catalog", (event) => event.requestId === "cached");
  assert.equal(a.wire().length, 1);
  assert.deepEqual(a.wire()[0].args, ["model", "list", "--output-format", "json"]);

  await a.connection.send({ type: "sessions", requestId: "list", cwd: a.dir, limit: 1, query: "previous" });
  const { sessions } = await a.event("sessions");
  assert.deepEqual(sessions, [{ persistence: saved("old"), cwd: a.dir, title: "Previous ACP session", updatedAt: "2026-11-28T00:00:00.000Z" }]);
  const probes = a.wire().filter((entry) => entry.method === "session/list");
  assert.deepEqual(probes.map(({ params }) => params?.cursor), [undefined, "next"]);
  assert.ok(a.wire().some((entry) => entry.type === "exit" && entry.pid === probes[0].pid));
  await a.open("s", { persistence: sessions[0].persistence });
  assert.equal(a.wire().find((entry) => entry.method === "session/load")?.params?.sessionId, "old");
});

test("ACP open advertises commands from before session/new resolves and persists only after first turn", async (t) => {
  const a = await attach(fixture(t), { useRegisteredCommand: true });
  assert.ok(a.connection.capabilities.includes("prompt.image"));
  await a.open();
  const commandEvent = await a.event("session.commands");
  assert.deepEqual(commandEvent.commands.map(({ name, argumentHint }) => [name, argumentHint]), [
    ["compact", undefined], ["cloud-skill", "name"],
  ]);
  assert.ok(a.events.indexOf(commandEvent) < a.events.findIndex(({ type }) => type === "session.ready"));
  assert.equal((await a.event("session.opened")).persistence, undefined);
  assert.equal(a.events.some(({ type }) => type === "session.persistence"), false);

  await a.connection.send({
    type: "session.prompt", sessionId: "s", prompt: {
      clientMessageId: "command", delivery: "auto", input: { type: "command", name: "compact", arguments: "summary" },
    },
  });
  await a.event("session.turn", ({ state }) => state === "completed");
  const rpc = a.wire().find(({ method }) => method === "session/prompt");
  assert.deepEqual(rpc?.params?.prompt, [{ type: "text", text: "/compact summary" }]);
  assert.deepEqual((await a.event("session.persistence")).persistence, saved(String(rpc?.params?.sessionId)));
  const answer = a.events.filter((event): event is Event<"timeline.item"> =>
    event.type === "timeline.item" && event.item.type === "assistant_message");
  assert.equal(answer.length, 1);
  assert.ok(answer[0].item.type === "assistant_message");
  assert.equal(answer[0].item.text, "/compact summary" + ".".repeat(19));
});

test("ACP session/load replays history only on request and forwards commands in both modes", async (t) => {
  const a = await attach(fixture(t));
  await a.open("replay", { persistence: saved("old"), history: "replay" });
  await a.open("skip", { persistence: saved("old") });
  const history = a.events.filter((event): event is Event<"timeline.item"> => event.type === "timeline.item");
  assert.ok(history.every((event) => event.sessionId === "replay"));
  assert.deepEqual(history.map(({ item }) =>
    item.type === "user_message" || item.type === "assistant_message" ? item.text : item.type), [
    "previous question", "previous answer", "tool_call",
  ]);
  assert.deepEqual(a.events.filter((event) => event.type === "session.commands").map((event) => event.sessionId), ["replay", "skip"]);
});

test("ACP replay strips the exact systemPrompt wrapper from restored user history", async (t) => {
  const a = await attach(fixture(t, { FAKE_REPLAY_SYSTEM_PROMPT: "Follow replay rules" }));
  await a.open("replay-prefix", {
    persistence: saved("old"),
    history: "replay",
    config: { systemPrompt: "  Follow replay rules  " },
  });
  const users = a.events.filter((event): event is Event<"timeline.item"> =>
    event.type === "timeline.item" && event.sessionId === "replay-prefix"
      && event.item.type === "user_message");
  assert.equal(users.length, 1);
  assert.ok(users[0].item.type === "user_message");
  assert.equal(users[0].item.text, "clean replay question");
});

test("ACP resumes a stream-json persistence key through session/load", async (t) => {
  const a = await attach(fixture(t));
  await a.open("cross-transport", {
    persistence: { version: 1, data: { doubaoSessionId: "old" } },
    history: "skip",
  });
  assert.ok(methods(a.wire()).includes("session/load"));
  assert.ok(!methods(a.wire()).includes("session/new"));
  assert.deepEqual((await a.event("session.opened")).persistence,
    { version: 1, data: { sessionId: "old" } });
});

test("ACP injects systemPrompt once into the first plain message and keeps the user timeline clean", async (t) => {
  const a = await attach(fixture(t));
  await a.open("fresh", { config: { systemPrompt: "  Follow project rules.  " } });
  const from = a.events.length;
  await a.connection.send(prompt("hello", "fresh"));
  await a.event("session.turn", ({ state }) => state === "completed", from);
  const first = a.wire().find(({ method }) => method === "session/prompt");
  assert.match(String(records(first?.params?.prompt)[0]?.text),
    /^\[System instructions\]\nFollow project rules\.\n\n\[User message\]\n/);
  const user = a.events.find((event, index) => index >= from && event.type === "timeline.item" &&
    event.item.type === "user_message");
  assert.ok(user?.type === "timeline.item" && user.item.type === "user_message");
  assert.equal(user.item.text, "hello");

  const second = a.events.length;
  await a.connection.send(prompt("again", "fresh"));
  await a.event("session.turn", ({ state }) => state === "completed", second);
  const prompts = a.wire().filter(({ method }) => method === "session/prompt");
  assert.deepEqual(prompts.at(-1)?.params?.prompt, [{ type: "text", text: "again" }]);
});

test("ACP skips systemPrompt for slash commands and resumed sessions", async (t) => {
  const a = await attach(fixture(t));
  await a.open("slash", { config: { systemPrompt: "Do not prepend commands" } });
  await a.connection.send({
    type: "session.prompt", sessionId: "slash", prompt: {
      clientMessageId: "compact", delivery: "auto", input: { type: "command", name: "compact", arguments: "summary" },
    },
  });
  await a.event("session.turn", ({ sessionId, state }) => sessionId === "slash" && state === "completed");
  assert.deepEqual(a.wire().find(({ method }) => method === "session/prompt")?.params?.prompt,
    [{ type: "text", text: "/compact summary" }]);

  await a.open("resumed", { persistence: saved("old"), config: { systemPrompt: "Do not prepend resumed" } });
  await a.connection.send(prompt("hello", "resumed"));
  await a.event("session.turn", ({ sessionId, state }) => sessionId === "resumed" && state === "completed");
  const resumed = a.wire().filter(({ method }) => method === "session/prompt").at(-1);
  assert.deepEqual(resumed?.params?.prompt, [{ type: "text", text: "hello" }]);
});

test("ACP systemPrompt prepends to a non-text resource link without entering the user timeline", async (t) => {
  const a = await attach(fixture(t));
  const filePath = join(a.dir, "context.txt");
  writeFileSync(filePath, "resource context");
  await a.open("resource", { config: { systemPrompt: "Follow resource instructions" } });
  const from = a.events.length;
  await a.connection.send({
    type: "session.prompt", sessionId: "resource", prompt: {
      clientMessageId: "resource", delivery: "auto", input: { type: "message", content: [
        { type: "uploaded_file", id: "context", path: filePath, size: 16,
          fileName: "context.txt", mimeType: "text/plain" },
      ] },
    },
  });
  await a.event("session.turn", ({ state }) => state === "completed", from);
  const blocks = records(a.wire().find(({ method }) => method === "session/prompt")?.params?.prompt);
  assert.equal(blocks[0]?.type, "text");
  assert.match(String(blocks[0]?.text),
    /^\[System instructions\]\nFollow resource instructions\n\n\[User message\]\n$/);
  assert.equal(blocks[1]?.type, "resource_link");
  assert.match(String(blocks[1]?.uri), /context\.txt$/);
  const user = a.events.find((event, index) => index >= from && event.type === "timeline.item" &&
    event.item.type === "user_message");
  assert.ok(user?.type === "timeline.item" && user.item.type === "user_message");
  assert.doesNotMatch(user.item.text, /System instructions/);
  assert.match(user.item.text, /context\.txt/);
});

test("ACP systemPrompt and user text share the prompt-byte budget", async (t) => {
  const a = await attach(fixture(t), { limits: { maxPromptBytes: 32 } });
  await a.open("large-prompt", {
    config: { systemPrompt: "123456789012345678901234567890" },
  });
  await a.connection.send(prompt("hello", "large-prompt"));
  const { result } = await a.event("session.prompt_result");
  assert.equal(result.type, "failed");
  assert.equal(result.error.code, "PROMPT_TOO_LARGE");
  assert.equal(a.events.some(({ type }) => type === "session.turn"), false);
});

test("ACP session/load not_found clears stale persistence, warns and falls back to session/new", async (t) => {
  const a = await attach(fixture(t));
  await a.open("s", { persistence: saved("missing"), history: "replay" });
  assert.deepEqual(methods(a.wire()), ["initialize", "session/load", "session/new"]);
  assert.deepEqual((await a.event("session.persistence")).persistence, saved(null));
  assert.equal((await a.event("session.notice")).notice.severity, "warning");
  assert.equal((await a.run("test fallback")).state, "completed");
});

test("ACP load can outlive its idle deadline while the matching session replays history", async (t) => {
  const a = await attach(fixture(t, { FAKE_LOAD_PROGRESS: "1" }), { startupTimeoutMs: 400 });
  await a.open("s", { persistence: saved("old"), history: "replay" });
  assert.ok(a.events.some((event) => event.type === "timeline.item"
    && event.item.type === "assistant_message" && event.item.text.includes("page 6")));

  const other = await attach(fixture(t, {
    FAKE_LOAD_PROGRESS: "1", FAKE_WRONG_LOAD_ID: "other",
  }), { startupTimeoutMs: 400 });
  await other.connection.send({
    type: "session.open", sessionId: "s", requestId: "open", history: "replay",
    persistence: saved("old"), config: { cwd: other.dir, env: {}, settings: {}, mcpServers: {}, persist: true },
  });
  const failed = await other.event("request.failed");
  assert.equal(failed.error.code, "ACP_REQUEST_TIMEOUT");
  assert.match(failed.error.message, /session\/load timed out after 400 ms/);
  assert.equal(other.events.some(({ type }) => type === "session.persistence"), false);
});

test("ACP links respect the wire cwd, including a canonical cwd retry for an older session", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "doubao-cwd-alias-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const canonical = join(realpathSync(root), "real");
  const alias = join(root, "alias");
  mkdirSync(canonical);
  symlinkSync(canonical, alias);
  const filePath = join(alias, "notes.txt");
  writeFileSync(filePath, "workspace text");

  for (const resumed of [false, true]) {
    const a = await attach(fixture(t, resumed ? { FAKE_LOAD_CWD: canonical } : {}));
    await a.open("s", { config: { cwd: alias }, persistence: resumed ? saved("old") : undefined });
    const loadPaths = a.wire().filter(({ method }) => method === "session/load").map(({ params }) => params?.cwd);
    assert.deepEqual(loadPaths, resumed ? [alias, canonical] : []);
    await a.connection.send({
      type: "session.prompt", sessionId: "s", prompt: {
        clientMessageId: "file", delivery: "auto", input: { type: "message", content: [
          { type: "uploaded_file", id: "notes", path: filePath, size: 14, fileName: "notes.txt", mimeType: "text/plain" },
        ] },
      },
    });
    await a.event("session.turn", ({ state }) => state === "completed");
    const wire = a.wire().find(({ method }) => method === "session/prompt");
    const uri = pathToFileURL(join(resumed ? canonical : alias, "notes.txt")).href;
    assert.deepEqual(wire?.params?.prompt, [{ type: "resource_link", uri, name: "notes.txt" }]);
  }
});

test("ACP launches with config.wrap, child environment and MCP servers on new and load", async (t) => {
  const a = await attach(fixture(t));
  const config: Partial<OpenInput["config"]> & { wrap?: readonly [string, ...string[]] } = {
    mcpServers: MCP, env: { SESSION_ENV: "set" },
  };
  // Paseo 0.15 does not negotiate launch sidecars.
  const wrap = a.connection.capabilities.includes("session.launch_wrap");
  if (wrap) config.wrap = ["/usr/bin/env", "WRAPPED=1"];
  await a.open("new", { config });
  await a.open("load", { config, persistence: saved("old") });
  for (const rpc of a.wire().filter((entry) => entry.method === "session/new" || entry.method === "session/load")) {
    assert.deepEqual(rpc.params?.mcpServers, toAcpMcpServers(MCP));
    const start = a.wire().find((entry) => entry.pid === rpc.pid && entry.type === "start");
    assert.equal(start?.wrapped, wrap ? "1" : undefined);
    assert.equal(start?.sessionEnv, "set");
    assert.equal(start?.noUpdate, "1");
    assert.match(start?.childMarker ?? "", /^paseo-/);
  }
});

test("ACP forwards http and sse MCP servers when initialize advertises mcpCapabilities", async (t) => {
  const a = await attach(fixture(t, { FAKE_MCP_CAPABILITIES: JSON.stringify({ http: true, sse: true }) }));
  await a.open("new", { config: { mcpServers: MCP } });
  await a.open("load", { config: { mcpServers: MCP }, persistence: saved("old") });
  const expected = toAcpMcpServers(MCP, { http: true, sse: true });
  for (const rpc of a.wire().filter((entry) => entry.method === "session/new" || entry.method === "session/load")) {
    assert.deepEqual(rpc.params?.mcpServers, expected);
  }
});

test("ACP resolves stdio MCP commands with the effective session PATH and skips invalid entries", async (t) => {
  const a = await attach(fixture(t, { PATH: "/missing" }));
  const entry = join(a.dir, "mcp-fixture");
  writeFileSync(entry, "#!/bin/sh\n", { mode: 0o700 });
  const warn = t.mock.method(console, "warn", () => {});
  await a.open("s", { config: {
    env: { PATH: a.dir },
    mcpServers: {
      " path ": { type: "stdio", command: "mcp-fixture" },
      path: { type: "stdio", command: "./mcp-fixture" },
      relative: { type: "stdio", command: "./mcp-fixture" },
      missing: { type: "stdio", command: "no-such-mcp-command" },
      invalid: { type: "stdio", command: "mcp\0fixture" },
      " ": { type: "stdio", command: entry },
    },
  } });
  const sent = a.wire().find(({ method }) => method === "session/new");
  assert.deepEqual(sent?.params?.mcpServers, ["path", "relative"].map((name) => ({
    name, command: entry, args: [], env: [],
  })));
  assert.equal(warn.mock.callCount(), 1);
  assert.match(String(warn.mock.calls[0].arguments[0]), /duplicate.*missing.*invalid/s);
});

test("ACP fs/read_text_file serves bounded workspace text with line slicing and rejects unsafe paths", async (t) => {
  const a = await attach(fixture(t));
  await a.open();
  writeFileSync(join(a.dir, "notes.txt"), "one\ntwo\nthree\nfour");
  await a.connection.send(prompt("fs-read"));
  await a.event("session.turn", ({ state }) => state === "completed");
  assert.deepEqual(a.wire().find(({ id }) => id === "fs-read-1")?.result, { content: "one\ntwo\nthree\nfour" });

  const sliceFrom = a.events.length;
  await a.connection.send(prompt("fs-read-slice"));
  await a.event("session.turn", ({ state }) => state === "completed", sliceFrom);
  assert.deepEqual(a.wire().find(({ id }) => id === "fs-read-slice-1")?.result, { content: "two\nthree" });

  const outside = mkdtempSync(join(tmpdir(), "doubao-outside-"));
  t.after(() => rmSync(outside, { recursive: true, force: true }));
  writeFileSync(join(outside, "secret.txt"), "secret");
  symlinkSync(join(outside, "secret.txt"), join(a.dir, "escape.txt"));
  writeFileSync(join(a.dir, "binary.txt"), Buffer.from([0x61, 0x00, 0x62]));
  writeFileSync(join(a.dir, "large.txt"), "x".repeat(64 * 1024 + 1));

  for (const [target, expectedError] of [
    [join(outside, "secret.txt"), "outside"],
    [join(a.dir, "escape.txt"), "outside"],
    [join(a.dir, "binary.txt"), "Binary"],
    [join(a.dir, "large.txt"), "64 KiB"],
    [a.dir, "regular file"],
    [join(a.dir, "missing.txt"), "ENOENT"],
  ]) {
    const started = a.events.length;
    await a.connection.send(prompt(`fs-read\n${target}`));
    await a.event("session.turn", ({ state }) => state === "completed", started);
    const reply = a.wire().filter(({ id }) => id === "fs-read-1").at(-1);
    assert.equal(asRecord(reply?.error)?.code, -32602, target);
    assert.match(String(asRecord(reply?.error)?.message), new RegExp(expectedError));
  }
});

test("ACP fs/read_text_file rejects invalid ranges, invalid UTF-8, and the wrong session", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "doubao-fs-invalid-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const textFile = join(dir, "text.txt");
  const invalidUtf8 = join(dir, "invalid-utf8.txt");
  writeFileSync(textFile, "one\ntwo\nthree");
  writeFileSync(invalidUtf8, Buffer.from([0xff, 0xfe]));

  const cases = [
    [{ FAKE_FS_TARGET: textFile, FAKE_FS_LINE: "0" }, /line must be a positive integer/],
    [{ FAKE_FS_TARGET: textFile, FAKE_FS_LINE: "-1" }, /line must be a positive integer/],
    [{ FAKE_FS_TARGET: textFile, FAKE_FS_LINE: "1.5" }, /line must be a positive integer/],
    [{ FAKE_FS_TARGET: textFile, FAKE_FS_LIMIT: "0" }, /limit must be a positive integer/],
    [{ FAKE_FS_TARGET: textFile, FAKE_FS_LIMIT: "-1" }, /limit must be a positive integer/],
    [{ FAKE_FS_TARGET: textFile, FAKE_FS_LIMIT: "1.5" }, /limit must be a positive integer/],
    [{ FAKE_FS_TARGET: invalidUtf8 }, /not valid UTF-8 text/],
    [{ FAKE_FS_TARGET: textFile, FAKE_FS_SESSION: "wrong-session" }, /Unknown ACP session/],
  ] as const;

  for (const [env, expected] of cases) {
    const a = await attach(fixture(t, env));
    await a.open("s", { config: { cwd: dir } });
    const from = a.events.length;
    await a.connection.send(prompt("fs-read"));
    await a.event("session.turn", ({ state }) => state === "completed", from);
    const reply = a.wire().find(({ id }) => id === "fs-read-1");
    assert.equal(asRecord(reply?.error)?.code, -32602);
    assert.match(String(asRecord(reply?.error)?.message), expected);
  }
});

test("ACP file reads do not block opening a FIFO and handle the exact UTF-8 ceiling", {
  skip: process.platform === "win32",
}, async (t) => {
  const a = await attach(fixture(t));
  await a.open();
  const fifo = join(a.dir, "fifo");
  execFileSync("mkfifo", [fifo]);
  assert.equal((await a.run(`fs-read\n${fifo}`)).state, "completed");
  assert.match(String(asRecord(a.wire().find(({ id }) => id === "fs-read-1")?.error)?.message), /regular file/);

  const boundary = join(a.dir, "max.txt");
  const content = "é".repeat(32 * 1024);
  writeFileSync(boundary, content);
  assert.equal((await a.run(`fs-read\n${boundary}`)).state, "completed");
  assert.deepEqual(a.wire().filter(({ id }) => id === "fs-read-1").at(-1)?.result, { content });
});

test("ACP sends attachment summaries over stdio and never sends an image block", async (t) => {
  const a = await attach(fixture(t));
  await a.open();
  await a.connection.send({
    type: "session.prompt", sessionId: "s", prompt: {
      clientMessageId: "attachment", delivery: "auto", input: { type: "message", content: ATTACHMENTS },
    },
  });
  await a.event("session.turn", ({ state }) => state === "completed");
  const rpc = a.wire().find(({ method }) => method === "session/prompt");
  assert.deepEqual(rpc?.params?.prompt, formatAcpPromptBlocks({
    clientMessageId: "attachment", delivery: "auto", input: { type: "message", content: ATTACHMENTS },
  }));
});

test("ACP sends workspace text files as resource links and falls back for binary or outside files", async (t) => {
  const a = await attach(fixture(t));
  await a.open();
  writeFileSync(join(a.dir, "inside.txt"), "inside text");
  const outside = mkdtempSync(join(tmpdir(), "doubao-upload-"));
  t.after(() => rmSync(outside, { recursive: true, force: true }));
  writeFileSync(join(outside, "outside.txt"), "outside text");
  writeFileSync(join(a.dir, "binary.bin"), Buffer.from([1, 0, 2]));
  await a.connection.send({
    type: "session.prompt", sessionId: "s", prompt: {
      clientMessageId: "files", delivery: "auto", input: { type: "message", content: [
        { type: "uploaded_file", id: "in", path: join(a.dir, "inside.txt"), size: 10,
          fileName: "inside.txt", mimeType: "text/plain" },
        { type: "uploaded_file", id: "out", path: join(outside, "outside.txt"), size: 12,
          fileName: "outside.txt", mimeType: "text/plain" },
        { type: "uploaded_file", id: "bin", path: join(a.dir, "binary.bin"), size: 3,
          fileName: "binary.bin", mimeType: "application/octet-stream" },
      ] },
    },
  });
  await a.event("session.turn", ({ state }) => state === "completed");
  const blocks = records(a.wire().find(({ method }) => method === "session/prompt")?.params?.prompt);
  assert.equal(blocks[0]?.type, "resource_link");
  assert.match(String(blocks[0]?.uri), /inside\.txt$/);
  assert.equal(blocks[0]?.name, "inside.txt");
  assert.equal(blocks[1]?.type, "text");
  const fallback = String(blocks[1]?.text);
  assert.match(fallback, /outside\.txt/);
  assert.match(fallback, /binary\.bin/);

  writeFileSync(join(a.dir, "budget-one.txt"), "a".repeat(40 * 1024));
  writeFileSync(join(a.dir, "budget-two.txt"), "b".repeat(40 * 1024));
  const budgetFrom = a.events.length;
  await a.connection.send({
    type: "session.prompt", sessionId: "s", prompt: {
      clientMessageId: "budget", delivery: "auto", input: { type: "message", content: [
        { type: "uploaded_file", id: "one", path: join(a.dir, "budget-one.txt"), size: 40 * 1024,
          fileName: "budget-one.txt", mimeType: "text/plain" },
        { type: "uploaded_file", id: "two", path: join(a.dir, "budget-two.txt"), size: 40 * 1024,
          fileName: "budget-two.txt", mimeType: "text/plain" },
      ] },
    },
  });
  await a.event("session.turn", ({ state }) => state === "completed", budgetFrom);
  const budgetBlocks = records(a.wire().filter(({ method }) => method === "session/prompt").at(-1)?.params?.prompt);
  assert.equal(budgetBlocks[0]?.type, "resource_link");
  assert.match(String(budgetBlocks[0]?.uri), /budget-one\.txt$/);
  assert.equal(budgetBlocks[1]?.type, "text");
  assert.match(String(budgetBlocks[1]?.text), /budget-two\.txt/);
});

test("ACP materializes valid images privately and cleans them when the session closes", async (t) => {
  const a = await attach(fixture(t));
  await a.open();
  const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const oversized = Buffer.alloc(20 * 1024 * 1024 + 1).toString("base64");
  await a.connection.send({
    type: "session.prompt", sessionId: "s", prompt: {
      clientMessageId: "images", delivery: "auto", input: { type: "message", content: [
        { type: "text", text: "Inspect these images" },
        { type: "image", data: png.toString("base64"), mimeType: "image/jpeg" },
        { type: "image", data: "QUJD", mimeType: "image/webp" },
        { type: "image", data: "REVG", mimeType: "image/gif" },
        { type: "image", data: "R0hJ", mimeType: "image/bmp" },
        { type: "image", data: "SktM", mimeType: "application/octet-stream" },
        { type: "image", data: " TQ\n", mimeType: "image/png" },
        { type: "image", data: "AB==", mimeType: "image/png" },
        { type: "image", data: "not base64", mimeType: "image/png" },
        { type: "image", data: oversized, mimeType: "image/png" },
      ] },
    },
  });
  await a.event("session.turn", ({ state }) => state === "completed");
  const rpc = a.wire().find(({ method }) => method === "session/prompt");
  const blocks = records(rpc?.params?.prompt);
  assert.ok(blocks.every(({ type }) => type === "text"));
  assert.equal(blocks.length, 1);
  const text = String(blocks[0]?.text);
  const path = /\[Attached image: ([^\]]+? \(image\/jpeg\))\. Read this image file directly to inspect it\.\]/
    .exec(text)?.[1]?.replace(/ \(image\/jpeg\)$/, "");
  assert.ok(path, "expected a materialized image path");
  assert.match(path, /image-1\.jpg$/);
  assert.deepEqual(readFileSync(path), png);
  assert.equal(statSync(dirname(path)).mode & 0o777, 0o700);
  assert.equal(statSync(path).mode & 0o777, 0o600);
  const imageDir = dirname(path);
  for (const [name, bytes] of [
    ["image-2.webp", Buffer.from("ABC")],
    ["image-3.gif", Buffer.from("DEF")],
    ["image-4.bmp", Buffer.from("GHI")],
    ["image-5.bin", Buffer.from("JKL")],
    ["image-6.png", Buffer.from("M")],
  ] as const) {
    assert.match(text, new RegExp(name.replace(".", "\\.")));
    assert.deepEqual(readFileSync(join(imageDir, name)), bytes);
  }
  assert.equal(text.match(/\[Attached image \(image\/png\)\]/g)?.length, 3);

  const initialize = asRecord(a.wire().find(({ method }) => method === "initialize")?.params);
  assert.deepEqual(initialize?.clientCapabilities, {
    fs: { readTextFile: true },
    elicitation: { form: {} },
  });

  await a.connection.close();
  assert.equal(existsSync(path), false);
  assert.equal(existsSync(dirname(path)), false);
});

test("ACP rejects invalid or low-disk image prompts without leaving materialized images", async (t) => {
  const imageDirectories = () => readdirSync(tmpdir()).filter((name) => name.startsWith("paseo-doubao-img-")).sort();
  for (const [limits, expectedCode] of [
    [{ maxPromptBytes: 8 }, "PROMPT_TOO_LARGE"],
    [{ minFreeDiskBytes: Number.MAX_SAFE_INTEGER }, "DISK_LOW"],
    [{ maxPromptBytes: 48 }, "PROMPT_TOO_LARGE"],
  ] as const) {
    const a = await attach(fixture(t), { limits });
    await a.open();
    const before = imageDirectories();
    await a.connection.send({
      type: "session.prompt", sessionId: "s", prompt: {
        clientMessageId: "image", delivery: "auto", input: { type: "message", content: [
          { type: "image", mimeType: "image/png", data: "TQ==" },
        ] },
      },
    });
    const { result } = await a.event("session.prompt_result");
    assert.equal(result.type, "failed");
    assert.equal(result.error.code, expectedCode);
    assert.deepEqual(imageDirectories(), before);
    assert.equal(a.wire().some(({ method }) => method === "session/prompt"), false);
  }
});

test("ACP validates the wrapped prompt and image path lengths before allocating image files", async (t) => {
  const systemPrompt = "Follow workspace rules.";
  const preview = "Inspect this image\n\n[Attached image (image/png)]";
  const header = `[System instructions]\n${systemPrompt}\n\n[User message]\n`;
  const maxPromptBytes = Buffer.byteLength(header + preview) + 20;
  const a = await attach(fixture(t), { limits: { maxPromptBytes } });
  await a.open("s", { config: { systemPrompt } });

  const mkdtemp = t.mock.method(fs, "mkdtempSync");
  const writeFile = t.mock.method(fs, "writeFileSync");
  syncBuiltinESMExports();
  try {
    await a.connection.send({
      type: "session.prompt", sessionId: "s", prompt: {
        clientMessageId: "image", delivery: "auto", input: { type: "message", content: [
          { type: "text", text: "Inspect this image" },
          { type: "image", mimeType: "image/png", data: "TQ==" },
        ] },
      },
    });
    const { result } = await a.event("session.prompt_result");
    assert.equal(result.type, "failed");
    assert.equal(result.error.code, "PROMPT_TOO_LARGE");
    assert.equal(mkdtemp.mock.callCount(), 0);
    assert.equal(writeFile.mock.callCount(), 0);
    assert.ok(!methods(a.wire()).includes("session/prompt"));
  } finally {
    mkdtemp.mock.restore();
    writeFile.mock.restore();
    syncBuiltinESMExports();
  }
});

test("ACP close succeeds and warns if the image directory cannot be removed", async (t) => {
  const a = await attach(fixture(t));
  await a.open();
  await a.connection.send({
    type: "session.prompt", sessionId: "s", prompt: {
      clientMessageId: "image", delivery: "auto", input: { type: "message", content: [
        { type: "image", mimeType: "image/png", data: "TQ==" },
      ] },
    },
  });
  await a.event("session.turn", ({ state }) => state === "completed");
  const sent = a.wire().find(({ method }) => method === "session/prompt");
  const text = String(records(sent?.params?.prompt)[0]?.text);
  const image = /^\[Attached image: (.+) \(image\/png\)/.exec(text)?.[1];
  assert.ok(image);
  const imageDir = dirname(image);
  const remove = fs.rmSync;
  const mockRemove = t.mock.method(fs, "rmSync", (...[path, options]: Parameters<typeof fs.rmSync>) => {
    if (path === imageDir) throw Object.assign(new Error("permission denied"), { code: "EACCES" });
    remove(path, options);
  });
  syncBuiltinESMExports();
  const warn = t.mock.method(console, "warn", () => {});
  try {
    await a.connection.send({ type: "session.close", sessionId: "s", requestId: "close" });
    await a.event("session.closed");
    assert.equal(existsSync(image), true);
    assert.ok(warn.mock.calls.some(({ arguments: args }) => String(args[0]).includes("permission denied")));
  } finally {
    mockRemove.mock.restore();
    syncBuiltinESMExports();
    rmSync(imageDir, { recursive: true, force: true });
  }
});

test("ACP permission command keeps a sparse execution update classified as shell", async (t) => {
  const a = await attach(fixture(t));
  await a.open();
  await a.connection.send(prompt("permission-shell"));
  const { request } = await a.event("session.permission");
  assert.equal(request.detail?.type, "shell");
  assert.ok(!a.events.some((event) => event.type === "timeline.item" && event.item.type === "tool_call"));

  await a.connection.send({
    type: "session.permission", sessionId: "s", permissionId: request.id,
    response: { behavior: "allow", selectedActionId: "allow_once" },
  });
  await a.event("session.turn", ({ state }) => state === "completed");
  const cards = a.events.flatMap((event) =>
    event.type === "timeline.item" && event.item.type === "tool_call" ? [event.item] : []);
  assert.equal(cards.length, 1);
  assert.equal(cards[0].callId, "shell-1");
  assert.equal(cards[0].status, "completed");
  assert.deepEqual(cards[0].detail, {
    type: "shell", command: "echo approved", cwd: realpathSync(a.dir), output: "approved", exitCode: 0,
  });
  assert.deepEqual(cards[0].metadata?.locations, [{ path: join(realpathSync(a.dir), "approved.txt") }]);
});

for (const behavior of ["allow", "deny"] as const) {
  test(`ACP permission ${behavior} keeps the stall timer paused and maps tool and reasoning events`, async (t) => {
    const a = await attach(fixture(t), { limits: { stallTimeoutMs: 100, idleRuntimeMs: 100, maxTurnMs: 3000 } });
    await a.open();
    await a.connection.send(prompt("permission"));
    const { request } = await a.event("session.permission");
    assert.equal(request.detail?.type, "edit");
    assert.deepEqual(request.actions?.map(({ behavior }) => behavior), ["allow", "deny"]);
    await delay(175);
    assert.equal(a.events.some((event) => event.type === "session.turn" && event.state !== "started"), false);
    assert.equal(a.wire().some(({ method }) => method === "session/cancel"), false);
    assert.equal(a.wire().some(({ type }) => type === "exit"), false);
    await a.connection.send({ type: "session.can_stop_runtime", requestId: "check", sessionId: "s" });
    assert.equal((await a.event("session.can_stop_runtime")).canStop, false);
    const optionId = behavior === "allow" ? "allow_once" : "reject_once";
    await a.connection.send({ type: "session.permission", sessionId: "s", permissionId: request.id,
      response: { behavior, ...(behavior === "allow" ? { selectedActionId: optionId } : {}) } });
    assert.equal((await a.event("session.permission_resolved")).permissionId, request.id);
    await a.event("session.turn", ({ state }) => state === "completed");
    assert.deepEqual(a.wire().find(({ id }) => id === "permission-1")?.result, {
      outcome: { outcome: "selected", optionId },
    });
    assert.ok(a.events.some((event) => event.type === "timeline.item" && event.item.type === "todo"));
    const reason = await a.event("timeline.item", ({ item }) => item.type === "reasoning");
    assert.ok(reason.item.type === "reasoning" && reason.item.text === "planning edit");
    const { item } = await a.event("timeline.item", ({ item }) => item.type === "tool_call" && item.status !== "running");
    assert.ok(item.type === "tool_call" && item.detail.type === "edit");
    assert.equal(item.detail.oldString, "foo");
    assert.equal(item.detail.newString, "bar");
    assert.deepEqual(item.metadata?.locations, [{ path: "/work/a.ts", line: 7 }]);
    assert.equal(item.status, behavior === "allow" ? "completed" : "failed");
  });
}

test("ACP restarts the stall watchdog after the last approval is answered", async (t) => {
  const a = await attach(fixture(t), { limits: { stallTimeoutMs: 150, maxTurnMs: 2000 } });
  await a.open();
  await a.connection.send(prompt("permission-stall"));
  const { request } = await a.event("session.permission");
  await delay(200);
  await a.connection.send({
    type: "session.permission", sessionId: "s", permissionId: request.id, response: { behavior: "allow" },
  });
  assert.equal((await a.event("session.turn", ({ state }) => state === "failed")).error?.code, "TURN_STALLED");
  assert.equal(methods(a.wire()).at(-1), "session/cancel");
});

test("ACP interrupt cancels pending permission first and gracefully reuses a bound session", async (t) => {
  const a = await attach(fixture(t));
  await a.open("s", { persistence: saved("old") });
  await a.connection.send(prompt("permission"));
  await a.event("session.permission");
  await a.connection.send({ type: "session.interrupt", sessionId: "s", requestId: "stop" });
  await a.event("session.turn", ({ state }) => state === "canceled");
  await a.event("request.completed", ({ requestId }) => requestId === "stop");
  const wire = a.wire();
  const reply = wire.findIndex(({ id }) => id === "permission-1");
  const cancel = wire.findIndex(({ method }) => method === "session/cancel");
  assert.ok(reply >= 0 && reply < cancel);
  assert.deepEqual(wire[reply].result, { outcome: { outcome: "cancelled" } });
  assert.deepEqual(wire[cancel].params, { sessionId: "old" });
  assert.equal(wire.some(({ type }) => type === "SIGINT" || type === "exit"), false);
  assert.equal(a.events.some(({ type }) => type === "session.persistence"), false);
  assert.equal((await a.run("after interrupt")).state, "completed");
  assert.deepEqual(a.wire().filter(({ method }) => method === "session/prompt").map(({ params }) => params?.sessionId), ["old", "old"]);
});

test("ACP elicitation supports choices, free text, custom answers, and pauses the stall watchdog", async (t) => {
  const a = await attach(fixture(t), { limits: { stallTimeoutMs: 120, maxTurnMs: 3000 } });
  await a.open();
  await a.connection.send(prompt("elicitation"));
  const { request } = await a.event("session.permission");
  assert.equal(request.kind, "question");
  assert.equal(request.name, "AskUserQuestion");
  assert.equal(request.title, "Configure the project");
  await delay(175);
  assert.equal(a.events.some((event) => event.type === "session.turn" && event.state !== "started"), false);
  assert.equal(a.wire().some(({ method }) => method === "session/cancel"), false);

  const from = a.events.length;
  await a.connection.send({
    type: "session.permission", sessionId: "s", permissionId: request.id,
    response: {
      behavior: "allow",
      updatedInput: { answers: {
        Color: "Blue",
        Features: "Docs, custom feature",
        Name: "Doubao CLI",
        Framework: "Svelte",
      } },
    },
  });
  assert.equal((await a.event("session.permission_resolved")).permissionId, request.id);
  assert.equal((await a.event("session.turn", ({ state }) => state === "completed", from)).state, "completed");
  assert.deepEqual(a.wire().find(({ id }) => id === "elicitation-1")?.result, {
    action: "accept",
    content: {
      color: "blue",
      features: ["docs"],
      "features:text": "custom feature",
      name: "Doubao CLI",
      "framework:text": "Svelte",
    },
  });
});

test("ACP elicitation deny replies with cancel and interrupt cancels it before the cloud turn", async (t) => {
  const a = await attach(fixture(t));
  await a.open("deny");
  await a.connection.send(prompt("elicitation-deny", "deny"));
  const denied = await a.event("session.permission");
  assert.equal(denied.request.kind, "question");
  await a.connection.send({
    type: "session.permission", sessionId: "deny", permissionId: denied.request.id,
    response: { behavior: "deny" },
  });
  await a.event("session.permission_resolved", ({ permissionId }) => permissionId === denied.request.id);
  await a.event("session.turn", ({ sessionId, state }) => sessionId === "deny" && state === "completed");
  assert.deepEqual(a.wire().find(({ id }) => id === "elicitation-1")?.result, { action: "cancel" });

  await a.open("interrupt");
  await a.connection.send(prompt("elicitation", "interrupt"));
  const pending = await a.event("session.permission", ({ sessionId }) => sessionId === "interrupt");
  await a.connection.send({ type: "session.interrupt", sessionId: "interrupt", requestId: "stop-question" });
  await a.event("session.permission_resolved", ({ sessionId, permissionId }) =>
    sessionId === "interrupt" && permissionId === pending.request.id);
  await a.event("session.turn", ({ sessionId, state }) => sessionId === "interrupt" && state === "canceled");
  await a.event("request.completed", ({ requestId }) => requestId === "stop-question");
  const wire = a.wire();
  const reverse = wire.findIndex(({ id }) => id === "elicitation-1");
  const cancel = wire.findIndex(({ method }) => method === "session/cancel");
  assert.ok(reverse >= 0 && cancel > reverse);
  assert.deepEqual(wire[reverse].result, { action: "cancel" });
});

test("ACP deny with interrupt cancels both tool permission and elicitation turns", async (t) => {
  const a = await attach(fixture(t));
  for (const [sessionId, text, reverseId] of [
    ["tool-interrupt", "permission", "permission-1"],
    ["question-interrupt", "elicitation", "elicitation-1"],
  ] as const) {
    await a.open(sessionId);
    await a.connection.send(prompt(text, sessionId));
    const request = await a.event("session.permission", ({ sessionId: id }) => id === sessionId);
    await a.connection.send({
      type: "session.permission", sessionId, permissionId: request.request.id,
      response: { behavior: "deny", interrupt: true },
    });
    await a.event("session.permission_resolved", ({ sessionId: id, permissionId }) =>
      id === sessionId && permissionId === request.request.id);
    await a.event("session.turn", ({ sessionId: id, state }) => id === sessionId && state === "canceled");
    const wire = a.wire();
    const reply = wire.find(({ id }) => id === reverseId);
    assert.ok(reply);
    const cancel = wire.slice(wire.indexOf(reply) + 1).find(({ method }) => method === "session/cancel");
    assert.ok(reply && cancel);
    assert.ok(wire.indexOf(reply) < wire.indexOf(cancel));
    if (reverseId === "permission-1") {
      assert.deepEqual(reply.result, { outcome: { outcome: "cancelled" } });
    } else {
      assert.deepEqual(reply.result, { action: "cancel" });
    }
  }
});

test("ACP elicitation cancels unsupported schemas and sessions without permission capability", async (t) => {
  const supported = await attach(fixture(t));
  await supported.open("unsupported");
  const from = supported.events.length;
  await supported.connection.send(prompt("elicitation-unsupported", "unsupported"));
  await supported.event("session.turn", ({ sessionId, state }) => sessionId === "unsupported" && state === "completed", from);
  assert.deepEqual(supported.wire().find(({ id }) => id === "elicitation-1")?.result, { action: "cancel" });
  assert.equal(supported.events.some(({ type }) => type === "session.permission"), false);

  const noPermission = await attach(fixture(t), { capabilities: ["prompt.message"] });
  await noPermission.open("no-permission");
  const initialize = noPermission.wire().find(({ method }) => method === "initialize");
  assert.deepEqual(initialize?.params?.clientCapabilities, { fs: { readTextFile: true } });
  const noPermissionFrom = noPermission.events.length;
  await noPermission.connection.send(prompt("elicitation-no-permission", "no-permission"));
  await noPermission.event("session.turn", ({ sessionId, state }) =>
    sessionId === "no-permission" && state === "completed", noPermissionFrom);
  assert.deepEqual(noPermission.wire().find(({ id }) => id === "elicitation-1")?.result, { action: "cancel" });
  assert.equal(noPermission.events.some(({ type }) => type === "session.permission"), false);
});

test("ACP close cancels a live turn before closing its process", async (t) => {
  const a = await attach(fixture(t));
  await a.open();
  await a.connection.send(prompt("wait"));
  await waitUntil(() => a.wire().find(({ method }) => method === "session/prompt"), "prompt receipt");
  await a.connection.send({ type: "session.close", sessionId: "s", requestId: "close" });
  await a.event("session.closed");
  assert.equal((await a.event("session.turn", ({ state }) => state === "canceled")).state, "canceled");
  const wire = a.wire();
  assert.ok(wire.findIndex(({ method }) => method === "session/cancel") < wire.findIndex(({ type }) => type === "exit"));
});

test("ACP waits for a slow cancel and preserves an unconfirmed stop as an error", async (t) => {
  const a = await attach(fixture(t));
  await a.open("s", { persistence: saved("old") });
  for (const [scenario, expectedState] of [["slow-cancel", "canceled"], ["stop-unconfirmed", "failed"]] as const) {
    const from = a.events.length;
    await a.connection.send(prompt(scenario));
    await waitUntil(() => a.wire().find(({ method, params }) => method === "session/prompt"
      && records(params?.prompt)[0]?.text === scenario), "prompt receipt");
    await a.connection.send({ type: "session.interrupt", sessionId: "s", requestId: scenario });
    const turn = await a.event("session.turn", ({ state }) => state !== "started", from);
    assert.equal(turn.state, expectedState);
    if (expectedState === "failed") assert.equal(turn.error?.code, "DOUBAO_STOP_UNCONFIRMED");
  }
  assert.equal(a.events.some(({ type }) => type === "session.persistence"), false);
  assert.equal(a.wire().filter(({ method }) => method === "initialize").length, 1);
  assert.equal((await a.run("continue same session")).state, "completed");
  assert.equal(a.wire().filter(({ method }) => method === "session/prompt").at(-1)?.params?.sessionId, "old");
});

test("ACP default permission responses select a one-shot action and never imply a permanent grant", async (t) => {
  const a = await attach(fixture(t));
  await a.open();
  for (const [scenario, response, expected] of [
    ["permission-always-first", { behavior: "allow" }, { outcome: "selected", optionId: "allow_once" }],
    ["permission-always-first", { behavior: "deny" }, { outcome: "selected", optionId: "reject_once" }],
    ["permission-always-only", { behavior: "allow" }, { outcome: "cancelled" }],
    ["permission-always-only", { behavior: "deny" }, { outcome: "cancelled" }],
    ["permission-always-only", { behavior: "allow", selectedActionId: "allow_always" },
      { outcome: "selected", optionId: "allow_always" }],
  ] as const) {
    const from = a.events.length;
    await a.connection.send(prompt(scenario));
    const { request } = await a.event("session.permission", () => true, from);
    await a.connection.send({
      type: "session.permission", sessionId: "s", permissionId: request.id, response,
    });
    await a.event("session.turn", ({ state }) => state !== "started", from);
    assert.deepEqual(a.wire().filter(({ id }) => id === "permission-1").at(-1)?.result, { outcome: expected });
  }
});

test("ACP escalates only after cloud cancellation grace and kills the whole POSIX process group", {
  skip: process.platform === "win32",
}, async (t) => {
  const a = await attach(fixture(t));
  await a.open("s", { persistence: saved("old") });
  await a.connection.send(prompt("hang"));
  const helper = await waitUntil(() => a.wire().find(({ type }) => type === "helper"), "spawned helper");
  assert.ok(helper.helperPid && alive(helper.helperPid));
  await a.connection.send({ type: "session.interrupt", sessionId: "s", requestId: "force" });
  await waitUntil(() => a.wire().find(({ method }) => method === "session/cancel"), "cloud cancellation");
  assert.ok(alive(helper.pid));
  assert.ok(alive(helper.helperPid));
  await waitUntil(() => a.events.find((event) => event.type === "session.turn" && event.state === "canceled"),
    "forced cancellation", 8000);
  assert.equal(alive(helper.pid), false);
  await waitUntil(() => !alive(helper.helperPid!), "helper exit");
  assert.equal((await a.run("resume after forced cancel")).state, "completed");
  assert.equal(a.events.some(({ type }) => type === "session.persistence"), false);
  const reconnect = a.wire().filter(({ method }) => method === "session/load").at(-1);
  assert.equal(reconnect?.params?.sessionId, "old");
  assert.notEqual(reconnect?.pid, helper.pid);
  assert.equal(a.wire().some(({ method }) => method === "session/new"), false);
});

test("ACP idle reclaim loads a bound session without replay and reapplies selected configuration", async (t) => {
  const a = await attach(fixture(t), { limits: { idleRuntimeMs: 150 } });
  await a.open();
  await a.connection.send({
    type: "session.configure", requestId: "config", sessionId: "s",
    changes: { model: "m2", thinkingOption: "medium", mode: "plan" },
  });
  await a.event("request.completed", ({ requestId }) => requestId === "config");
  assert.equal((await a.run("bind")).state, "completed");
  const first = a.wire().filter(({ method }) => method === "session/prompt").at(-1)!;
  const persisted = await a.event("session.persistence");
  await waitUntil(() => a.wire().some(({ type, pid }) => type === "exit" && pid === first.pid), "idle reaping");
  assert.equal((await a.run("hot resume")).state, "completed");
  const load = a.wire().find(({ method }) => method === "session/load")!;
  assert.notEqual(load.pid, first.pid);
  assert.deepEqual(saved(String(load.params?.sessionId)), persisted.persistence);
  assert.deepEqual(methods(a.wire(), load.pid), [
    "initialize", "session/load", "session/set_mode", "session/set_config_option", "session/set_config_option", "session/prompt",
  ]);
  assert.ok(a.events.some((event) => event.type === "session.config" && event.config.model === "m2" &&
    event.config.thinkingOption === "medium" && event.config.mode === "plan"));
  assert.equal(a.events.filter(({ type }) => type === "session.persistence").length, 1);
  assert.ok(!a.events.some((event) => event.type === "timeline.item" && event.item.type === "assistant_message" &&
    event.item.text === "previous answer"));
});

test("ACP idle reclaim replaces an unbound zero-turn session when configured", async (t) => {
  const a = await attach(fixture(t), { limits: { idleRuntimeMs: 80 } });
  await a.open();
  await waitUntil(() => a.wire().some(({ type }) => type === "exit"), "zero-turn idle exit");
  await a.connection.send({ type: "session.configure", requestId: "after-idle", sessionId: "s", changes: { mode: "plan" } });
  await a.event("request.completed", ({ requestId }) => requestId === "after-idle");
  assert.equal(a.wire().filter(({ method }) => method === "session/new").length, 2);
  assert.ok(!methods(a.wire()).includes("session/load"));
  assert.equal((await a.event("session.config", ({ config }) => config.mode === "plan")).config.mode, "plan");
  assert.ok(!a.events.some(({ type }) => type === "session.persistence"));
});

test("ACP startup restore skips an unavailable effort option and accepts the server value", async (t) => {
  const a = await attach(fixture(t, { FAKE_FIXED_EFFORT: "1" }), { limits: { idleRuntimeMs: 100 } });
  await a.open();
  await a.connection.send({
    type: "session.configure", requestId: "switch-fixed", sessionId: "s",
    changes: { model: "m2" },
  });
  await a.event("request.completed", ({ requestId }) => requestId === "switch-fixed");
  assert.equal((await a.run("bind fixed")).state, "completed");
  const first = a.wire().filter(({ method }) => method === "session/prompt").at(-1)!;
  await waitUntil(() => a.wire().some(({ type, pid }) => type === "exit" && pid === first.pid), "idle exit");
  const beforeRestore = a.wire().length;
  assert.equal((await a.run("restore fixed")).state, "completed");
  const restored = a.wire().slice(beforeRestore);
  assert.ok(!restored.some(({ method, params }) =>
    method === "session/set_config_option" && params?.configId === "effort"));
  await a.connection.send({ type: "session.configure", requestId: "restore-fixed", sessionId: "s",
    changes: { thinkingOption: "high" } });
  assert.equal((await a.event("request.failed")).error.code, "DOUBAO_INVALID_ARGUMENTS");
  const config = await a.event("session.config", ({ config }) => config.model === "m2");
  assert.equal(config.config.thinkingOption, undefined);
  assert.deepEqual(config.config.models.find(({ id }) => id === "m2")?.thinkingOptions, []);
  assert.equal((await a.run("fixed effort")).state, "completed");
});

test("ACP startup restore skips an effort value absent from the model's choices", async (t) => {
  const a = await attach(fixture(t), { limits: { idleRuntimeMs: 100 } });
  await a.open();
  await a.connection.send({ type: "session.configure", requestId: "model-2", sessionId: "s",
    changes: { model: "m2" } });
  await a.event("request.completed", ({ requestId }) => requestId === "model-2");
  assert.equal((await a.run("bind model 2")).state, "completed");
  const first = a.wire().find(({ method }) => method === "session/prompt")!;
  await waitUntil(() => a.wire().some(({ type, pid }) => type === "exit" && pid === first.pid), "idle exit");
  const before = a.wire().length;
  assert.equal((await a.run("resume model 2")).state, "completed");
  const resumed = a.wire().slice(before);
  assert.ok(!resumed.some(({ method, params }) =>
    method === "session/set_config_option" && params?.configId === "effort"));
  assert.ok(a.events.some((event) => event.type === "session.config" &&
    event.config.model === "m2" && event.config.thinkingOption === "max"));
});

test("ACP startup restore skips a retired mode or model but explicit changes stay strict", async (t) => {
  const a = await attach(fixture(t));
  await a.open("s", { persistence: saved("old"), config: { mode: "retired-mode", model: "retired-model" } });
  assert.equal(a.wire().some(({ method }) => method?.startsWith("session/set_")), false);
  const { config } = await a.event("session.config");
  assert.equal(config.mode, "default");
  assert.equal(config.model, "m1");
  for (const [requestId, changes] of [
    ["mode", { mode: "retired-mode" }], ["model", { model: "retired-model" }],
  ] as const) {
    await a.connection.send({ type: "session.configure", sessionId: "s", requestId, changes });
    assert.equal((await a.event("request.failed", (event) => event.requestId === requestId)).error.code,
      "DOUBAO_INVALID_ARGUMENTS");
  }
  assert.equal((await a.run("keep the old session")).state, "completed");
});

test("ACP configure not_found retires the local runtime and reloads the preserved cloud ID", async (t) => {
  const a = await attach(fixture(t, { FAKE_CONFIG_NOT_FOUND: "1" }));
  await a.open("s", { persistence: saved("old") });
  await a.connection.send({
    type: "session.configure", sessionId: "s", requestId: "model", changes: { model: "m2" },
  });
  assert.equal((await a.event("request.failed")).error.code, "DOUBAO_SESSION_NOT_FOUND");
  assert.equal((await a.run("resume after configure")).state, "completed");
  assert.equal(a.events.some(({ type }) => type === "session.persistence"), false);
  assert.deepEqual(a.wire().filter(({ method }) => method === "session/load").map(({ params }) => params?.sessionId),
    ["old", "old"]);
});

test("ACP first prompt after zero-turn idle reclaim creates a new native session", async (t) => {
  const a = await attach(fixture(t), { limits: { idleRuntimeMs: 80 } });
  await a.open();
  await waitUntil(() => a.wire().some(({ type }) => type === "exit"), "zero-turn idle exit");
  assert.equal((await a.run("first prompt")).state, "completed");
  const sessions = a.wire().filter(({ method }) => method === "session/new");
  assert.equal(sessions.length, 2);
  assert.notEqual(sessions[0].pid, sessions[1].pid);
  assert.ok(!methods(a.wire()).includes("session/load"));
  await a.event("session.persistence");
});

test("ACP falls back and warns when a bound session disappears before hot reload", async (t) => {
  const a = await attach(fixture(t), { limits: { idleRuntimeMs: 80 } });
  await a.open();
  assert.equal((await a.run("bind")).state, "completed");
  const first = a.wire().find(({ method }) => method === "session/prompt")!;
  await waitUntil(() => a.wire().some(({ type, pid }) => type === "exit" && pid === first.pid), "idle exit");
  rmSync(join(a.dir, `bound-${first.params?.sessionId}`));
  assert.equal((await a.run("new after lost")).state, "completed");
  assert.deepEqual((await a.event("session.persistence", ({ persistence }) => persistence.data != null &&
    JSON.stringify(persistence.data) === '{"sessionId":null}')).persistence, saved(null));
  assert.equal((await a.event("session.notice")).notice.severity, "warning");
  const load = a.wire().find(({ method }) => method === "session/load")!;
  assert.deepEqual(methods(a.wire(), load.pid), ["initialize", "session/load", "session/new", "session/prompt"]);
});

test("ACP cloud errors preserve ID for login and busy, and reload it after prompt not_found", async (t) => {
  const a = await attach(fixture(t));
  await a.open("s", { persistence: saved("old") });
  for (const [scenario, code] of [["login", "DOUBAO_LOGIN_REQUIRED"], ["busy", "DOUBAO_SESSION_BUSY"]]) {
    const failure = await a.run(scenario);
    assert.equal(failure.error?.code, code);
    assert.equal(a.events.some(({ type }) => type === "session.persistence"), false);
  }
  assert.equal((await a.run("rpc-canceled")).state, "canceled");
  const lost = await a.run("missing");
  assert.equal(lost.error?.code, "DOUBAO_SESSION_NOT_FOUND");
  assert.equal((await a.run("after not found")).state, "completed");
  assert.equal(a.events.some(({ type }) => type === "session.persistence"), false);
  assert.deepEqual(a.wire().filter(({ method }) => method === "session/load").map(({ params }) => params?.sessionId),
    ["old", "old"]);
  const prompts = a.wire().filter(({ method }) => method === "session/prompt");
  assert.ok(prompts.every(({ params }) => params?.sessionId === "old"));
});

test("ACP startup login_required never falls back or clears the persisted ID", async (t) => {
  const warn = t.mock.method(console, "warn", () => {});
  const a = await attach(fixture(t));
  await a.connection.send({
    type: "session.open", sessionId: "s", requestId: "login", history: "skip", persistence: saved("needs-login"),
    config: { cwd: a.dir, env: {}, settings: {}, mcpServers: {}, persist: true },
  });
  const { error } = await a.event("request.failed");
  assert.equal(error.code, "DOUBAO_LOGIN_REQUIRED");
  assert.match(error.message, /Run doubao login on the Paseo host/);
  assert.equal(warn.mock.callCount(), 1);
  const log = String(warn.mock.calls[0].arguments[0]);
  assert.match(log, /^\[doubao-provider\] acp open failed .*runtime=\d+ms session\/load=\d+ms$/);
  assert.ok(!log.includes(a.dir));
  assert.ok(!methods(a.wire()).includes("session/new"));
  assert.ok(!a.events.some(({ type }) => type === "session.persistence"));
});

test("ACP timing distinguishes cold open, a warm failure before any text, and a reloaded turn", async (t) => {
  const warn = t.mock.method(console, "warn", () => {});
  let tick = 0;
  t.mock.method(performance, "now", () => tick += 10_000);
  const a = await attach(fixture(t));
  await a.open();
  const failed = await a.run("capacity");
  assert.equal(failed.error?.code, "DOUBAO_INTERNAL_ERROR");
  assert.match(failed.error?.message ?? "", /Avoid retrying repeatedly/);
  assert.equal((await a.run("private user message")).state, "completed");
  assert.equal((await a.run("missing")).error?.code, "DOUBAO_SESSION_NOT_FOUND");
  assert.equal((await a.run("after reload")).state, "completed");

  const logs = warn.mock.calls.map(({ arguments: args }) => String(args[0]));
  assert.equal(logs.length, 5);
  assert.match(logs[0], /acp open completed .*runtime=\d+ms session\/new=\d+ms configure=\d+ms/);
  assert.match(logs[1], /acp prompt failed .*first_text=none .*disk=\d+ms runtime=\d+ms prepare_prompt=\d+ms send_prompt=\d+ms wait_text=\d+ms$/);
  assert.match(logs[2], /acp prompt completed .*first_text=10000ms .*wait_text=10000ms stream=\d+ms$/);
  assert.match(logs[4], /acp prompt completed .*runtime=\d+ms session\/load=\d+ms configure=\d+ms/);
  assert.doesNotMatch(logs.join("\n"), /private|710022004/);
  assert.ok(logs.every((line) => !line.includes(a.dir)));
});

test("ACP runtime crash surfaces buffered stderr in turn and runtime failures, then reloads the saved ID", async (t) => {
  const a = await attach(fixture(t));
  await a.open("s", { persistence: saved("old") });
  const failed = await a.run("crash");
  assert.equal(failed.error?.code, "ACP_RUNTIME_EXIT");
  assert.match(failed.error?.message ?? "", /\[cli-chat\] cloud transport closed 中文/);
  const runtimeFailure = await a.event("session.runtime_failed");
  assert.match(runtimeFailure.error.message, /cloud transport closed 中文/);
  assert.ok(a.events.indexOf(failed) < a.events.indexOf(runtimeFailure));
  assert.equal(a.events.some(({ type }) => type === "session.persistence"), false);
  assert.equal((await a.run("recover")).state, "completed");
  assert.equal(a.wire().filter(({ method }) => method === "session/load").length, 2);
});

test("ACP stderr activity refreshes the stall watchdog", async (t) => {
  const a = await attach(fixture(t), { limits: { stallTimeoutMs: 120, maxTurnMs: 2000 } });
  await a.open();
  assert.equal((await a.run("stderr-heartbeat")).state, "completed");
  assert.equal(a.events.some((event) => event.type === "session.turn" && event.state === "failed"), false);
});

test("ACP interrupt before the disk check emits no phantom turn events", async (t) => {
  const originalStatfs = fsPromises.statfs;
  fsPromises.statfs = (() => new Promise(() => {})) as typeof fsPromises.statfs;
  syncBuiltinESMExports();
  try {
    const a = await attach(fixture(t), { limits: { minFreeDiskBytes: 1 } });
    await a.open();
    await a.connection.send(prompt("cancel before disk"));
    await delay(10);
    await a.connection.send({ type: "session.interrupt", sessionId: "s", requestId: "cancel" });
    await a.event("request.completed", ({ requestId }) => requestId === "cancel");
    const { result } = await a.event("session.prompt_result");
    assert.equal(result.type, "failed");
    assert.equal(result.error.code, "DOUBAO_REQUEST_CANCELLED");
    assert.equal(a.events.some((event) =>
      event.type === "timeline.item" && event.item.type === "user_message"), false);
    assert.equal(a.events.some((event) =>
      event.type === "session.turn" && event.state === "started"), false);
  } finally {
    fsPromises.statfs = originalStatfs;
    syncBuiltinESMExports();
  }
});

test("ACP session close before the disk check emits no phantom turn events", async (t) => {
  const a = await attach(fixture(t), { limits: { minFreeDiskBytes: 1 } });
  await a.open();
  await a.connection.send(prompt("close before disk"));
  await a.connection.send({ type: "session.close", sessionId: "s", requestId: "close-before" });
  await a.event("session.closed");
  assert.equal(a.events.some((event) =>
    event.type === "timeline.item" && event.item.type === "user_message"), false);
  assert.equal(a.events.some((event) =>
    event.type === "session.turn" && event.state === "started"), false);
});

for (const [scenario, code, diagnostic] of [
  ["FAKE_START_CRASH", "ACP_RUNTIME_EXIT", "startup diagnostic"],
  ["FAKE_INITIALIZE_HANG", "ACP_REQUEST_TIMEOUT", "connection to Doubao timed out"],
] as const) {
  test(`ACP startup surfaces stderr for ${code} and cleans up the process`, async (t) => {
    const a = await attach(fixture(t, { [scenario]: "1" }), { startupTimeoutMs: 250 });
    await a.connection.send({
      type: "session.open", sessionId: "s", requestId: "fail", history: "skip",
      config: { cwd: a.dir, env: {}, settings: {}, mcpServers: {}, persist: true },
    });
    const result = await a.event("request.failed");
    assert.equal(result.error.code, code);
    assert.ok(result.error.message.includes(diagnostic));
    assert.ok(a.wire().some(({ type }) => type === "exit"));
  });
}

test("ACP rejects an unsupported initialize protocol version", async (t) => {
  const a = await attach(fixture(t, { FAKE_PROTOCOL_VERSION: "2" }), { startupTimeoutMs: 500 });
  await a.connection.send({
    type: "session.open", sessionId: "s", requestId: "unsupported-version", history: "skip",
    config: { cwd: a.dir, env: {}, settings: {}, mcpServers: {}, persist: true },
  });
  const failure = await a.event("request.failed", ({ requestId }) => requestId === "unsupported-version");
  assert.equal(failure.error.code, "ACP_PROTOCOL_ERROR");
  assert.match(failure.error.message, /unsupported protocol version \(2\)/);
  assert.ok(!methods(a.wire()).includes("session/new"));
});

test("ACP child exit code 4 surfaces login_required and keeps the persisted session", async (t) => {
  const a = await attach(fixture(t));
  await a.open("s", { persistence: saved("old") });
  const failed = await a.run("exit4");
  assert.equal(failed.error?.code, "DOUBAO_LOGIN_REQUIRED");
  assert.equal(a.events.some(({ type }) => type === "session.persistence"), false);
  assert.equal((await a.run("after login exit")).state, "completed");
  assert.equal(a.wire().filter(({ method }) => method === "session/load").length, 2);
});

test("ACP invalid prompt stop reasons fail with a protocol error", async (t) => {
  const a = await attach(fixture(t));
  await a.open();
  const failed = await a.run("invalid-stop");
  assert.equal(failed.error?.code, "ACP_PROTOCOL_ERROR");
  assert.match(failed.error?.message ?? "", /invalid stop reason/);
  assert.equal((await a.run("after invalid stop")).state, "completed");
});

test("ACP unknown reverse-RPC methods reply with method-not-found", async (t) => {
  const a = await attach(fixture(t));
  await a.open();
  const from = a.events.length;
  await a.connection.send(prompt("unknown-reverse"));
  await a.event("session.turn", ({ state }) => state === "completed", from);
  assert.deepEqual(a.wire().find(({ id }) => id === "unknown-1")?.error, {
    code: -32601,
    message: "Method not found",
  });
});

test("ACP list has a deadline and closes its probe", async (t) => {
  const a = await attach(fixture(t, { FAKE_LIST_HANG: "1" }), { startupTimeoutMs: 250 });
  await a.connection.send({ type: "sessions", requestId: "list", cwd: a.dir });
  assert.equal((await a.event("request.failed")).error.code, "ACP_REQUEST_TIMEOUT");
  assert.ok(a.wire().some(({ type }) => type === "exit"));
});

test("ACP cancels an in-flight session list and cleans up the probe", async (t) => {
  const a = await attach(fixture(t, { FAKE_LIST_HANG: "1" }));
  await a.connection.send({ type: "sessions", requestId: "cancel-list", cwd: a.dir });
  await waitUntil(() => a.wire().find(({ method }) => method === "session/list"), "listing probe");
  if (a.connection.capabilities.includes("request.cancel")) {
    // Compile this test with the 0.15 types, which predate the negotiated input.
    await a.connection.send({ type: "request.cancel", requestId: "cancel-list" } as unknown as ProviderInput);
  } else {
    await a.connection.close();
  }
  await waitUntil(() => a.wire().some(({ type }) => type === "exit"), "listing probe exit");
  assert.ok(!a.events.some(({ type }) => type === "sessions" || type === "request.failed"));
});

test("ACP request.cancel aborts an in-flight catalog model probe", async (t) => {
  const a = await attach(fixture(t, { FAKE_MODEL_HANG: "1" }));
  if (!a.connection.capabilities.includes("request.cancel")) {
    t.skip("Paseo SDK does not advertise request.cancel");
    return;
  }
  await a.connection.send({ type: "catalog", requestId: "cancel-catalog", cwd: a.dir });
  const probe = await waitUntil(() => a.wire().find(({ args }) =>
    args?.join(" ") === "model list --output-format json"), "catalog probe");
  await a.connection.send({
    type: "request.cancel",
    requestId: "cancel-catalog",
  } as unknown as ProviderInput);
  await waitUntil(() => a.wire().some(({ type, pid }) =>
    type === "catalog_aborted" && pid === probe.pid), "catalog cancellation");
  assert.equal(a.events.some(({ type }) => type === "catalog" || type === "request.failed"), false);
});

test("ACP shares the global turn cap with other connections and stream-json", async (t) => {
  const first = await attach(fixture(t), { limits: { maxConcurrentTurns: 1 } });
  const second = await attach(fixture(t), { limits: { maxConcurrentTurns: 1 } });
  const stream = await createDoubaoProvider({ transport: "stream-json", limits: { maxConcurrentTurns: 1 } }).connect({
    versions: [1], capabilities: ["prompt.message"], launch: first.launch,
  });
  t.after(() => stream.close());
  const streamEvents: ProviderEvent[] = [];
  stream.onEvent((event) => streamEvents.push(event));
  await first.open();
  await second.open();
  await stream.send({
    type: "session.open", requestId: "stream", sessionId: "s", history: "skip",
    config: { cwd: first.dir, env: {}, settings: {}, mcpServers: {}, persist: false },
  });
  await first.connection.send(prompt("wait"));
  await waitUntil(() => first.wire().find(({ method }) => method === "session/prompt"), "first turn");
  await second.connection.send(prompt("second"));
  const denied = await second.event("session.prompt_result", ({ result }) => result.type === "failed");
  assert.ok(denied.result.type === "failed" && denied.result.error.code === "TOO_MANY_TURNS");
  await stream.send(prompt("stream"));
  const streamDenied = await waitUntil(() => streamEvents.find((event): event is Event<"session.prompt_result"> =>
    event.type === "session.prompt_result"), "stream rejection");
  assert.ok(streamDenied.result.type === "failed" && streamDenied.result.error.code === "TOO_MANY_TURNS");
  await first.connection.send({ type: "session.interrupt", sessionId: "s", requestId: "release" });
  await first.event("request.completed", ({ requestId }) => requestId === "release");
  assert.equal((await second.run("after release")).state, "completed");
});

test("ACP serializes turn admission and refuses configuration while a turn is active", async (t) => {
  const a = await attach(fixture(t), { limits: { maxConcurrentTurns: 0 } });
  await a.open();
  await a.connection.send(prompt("wait"));
  await a.connection.send(prompt("duplicate"));
  const rejected = await a.event("session.prompt_result", ({ clientMessageId }) => clientMessageId === "duplicate");
  assert.ok(rejected.result.type === "failed" && rejected.result.error.code === "DOUBAO_SESSION_BUSY");
  await a.connection.send({ type: "session.configure", sessionId: "s", requestId: "busy-cfg", changes: { model: "m2" } });
  assert.equal((await a.event("request.failed")).error.code, "DOUBAO_SESSION_BUSY");
  await a.connection.send({ type: "session.interrupt", sessionId: "s", requestId: "done" });
  await a.event("request.completed", ({ requestId }) => requestId === "done");
});

for (const [limits, expectedCode] of [
  [{ maxTurnMs: 100, stallTimeoutMs: 0 }, "TURN_TIMEOUT"],
  [{ maxTurnMs: 2000, stallTimeoutMs: 100 }, "TURN_STALLED"],
] as const) {
  test(`ACP ${expectedCode} asks Doubao to cancel gracefully and preserves persistence`, async (t) => {
    const a = await attach(fixture(t), { limits });
    await a.open("s", { persistence: saved("old") });
    assert.equal((await a.run("wait")).error?.code, expectedCode);
    assert.equal(methods(a.wire()).at(-1), "session/cancel");
    assert.ok(!a.events.some(({ type }) => type === "session.persistence"));
    assert.ok(!a.wire().some(({ type }) => type === "SIGINT" || type === "exit"));
  });
}

test("ACP enforces maxTurnMs even while a permission is pending", async (t) => {
  const a = await attach(fixture(t), { limits: { maxTurnMs: 220, stallTimeoutMs: 100 } });
  await a.open();
  await a.connection.send(prompt("permission"));
  await a.event("session.permission");
  assert.equal((await a.event("session.turn", ({ state }) => state === "failed")).error?.code, "TURN_TIMEOUT");
  assert.deepEqual(a.wire().find(({ id }) => id === "permission-1")?.result, { outcome: { outcome: "cancelled" } });
});

test("ACP reasoning and assistant output use independent UTF-8-safe budgets", async (t) => {
  const a = await attach(fixture(t), { limits: { maxAssistantBytes: 5 } });
  await a.open();
  for (const [scenario, kind] of [["utf-assistant", "assistant_message"], ["utf-reasoning", "reasoning"], ["utf-separate", "assistant_message"]]) {
    const from = a.events.length;
    await a.run(scenario);
    const { item } = await a.event("timeline.item", ({ item }) => item.type === kind, from);
    assert.ok(item.type === "assistant_message" || item.type === "reasoning");
    assert.equal(item.text, "中\n[truncated]");
    if (scenario === "utf-separate") {
      const reasoning = a.events.slice(from).find((event): event is Event<"timeline.item"> =>
        event.type === "timeline.item" && event.item.type === "reasoning");
      assert.ok(reasoning?.item.type === "reasoning");
      assert.equal(reasoning.item.text, "abcd\n[truncated]");
    }
  }
});

test("ACP refuses prompts above byte or code point limits and checks free disk before submission", async (t) => {
  const bytes = await attach(fixture(t), { limits: { maxPromptBytes: 4 } });
  await bytes.open();
  await bytes.connection.send(prompt("中中"));
  const rejected = await bytes.event("session.prompt_result");
  assert.ok(rejected.result.type === "failed" && rejected.result.error.code === "PROMPT_TOO_LARGE");
  assert.match(rejected.result.error.message, /6 bytes/);
  const long = "a".repeat(262_145);
  const oversized = bytes.event("session.prompt_result", ({ clientMessageId }) => clientMessageId === long);
  await bytes.connection.send(prompt(long));
  const codepoints = await oversized;
  assert.ok(codepoints.result.type === "failed");
  assert.match(codepoints.result.error.message, /262145 code points/);
  assert.ok(!methods(bytes.wire()).includes("session/prompt"));

  const disk = await attach(fixture(t), { limits: { minFreeDiskBytes: Number.MAX_SAFE_INTEGER } });
  await disk.open();
  await disk.connection.send(prompt("low disk"));
  const diskResult = await disk.event("session.prompt_result");
  assert.ok(diskResult.result.type === "failed" && diskResult.result.error.code === "DISK_LOW");
  assert.ok(!methods(disk.wire()).includes("session/prompt"));
});

test("ACP mode and config option notifications update the provider state", async (t) => {
  const a = await attach(fixture(t));
  await a.open();
  await a.run("config-notify");
  const { config } = await a.event("session.config", ({ config }) => config.mode === "plan" && config.thinkingOption === "low");
  assert.equal(config.model, "m1");
});

test("AcpTimeline coalesces contiguous multi-block assistant replies while splitting tools, revisions, and user turns", () => {
  const items: ProviderTimelineItem[] = [];
  const timeline = new AcpTimeline("turn-1", 1024, 1024, (item) => items.push(item));

  // Contiguous reply body + trailing disclaimer (Doubao emits distinct messageId per block).
  timeline.update({
    sessionUpdate: "agent_message_chunk",
    messageId: "63367205801555458:cb1af341",
    content: { type: "text", text: "以下是今日要闻。" },
  });
  // Malformed tool update without toolCallId must not split the active reply.
  timeline.update({ sessionUpdate: "tool_call_update", status: "completed" });
  timeline.update({
    sessionUpdate: "agent_message_chunk",
    messageId: "63367205801555458:63388644",
    content: { type: "text", text: "> 本回答由AI生成，仅供参考。" },
  });
  timeline.update({
    sessionUpdate: "agent_message_chunk",
    messageId: "63367205801555458:63388644",
    content: { type: "text", text: "请仔细甄别。" },
  });
  timeline.finish();

  assert.equal(items.length, 1);
  assert.equal(items[0].type, "assistant_message");
  assert.equal(items[0].messageId, "63367205801555458:cb1af341");
  assert.equal(items[0].text, "以下是今日要闻。\n\n> 本回答由AI生成，仅供参考。请仔细甄别。");

  // Single trailing newline becomes \n\n without tripling; existing \n\n stays intact.
  items.length = 0;
  timeline.update({
    sessionUpdate: "agent_message_chunk",
    messageId: "m:1",
    content: { type: "text", text: "Line 1\n" },
  });
  timeline.update({
    sessionUpdate: "agent_message_chunk",
    messageId: "m:2",
    content: { type: "text", text: "Line 2\n\n" },
  });
  timeline.update({
    sessionUpdate: "agent_message_chunk",
    messageId: "m:3",
    content: { type: "text", text: "Line 3" },
  });
  timeline.finish();
  assert.equal(items.length, 1);
  assert.equal(items[0].type, "assistant_message");
  assert.equal(items[0].text, "Line 1\n\nLine 2\n\nLine 3");

  // In-place revision (`id` -> `id/1`) splits instead of duplicating the draft.
  items.length = 0;
  timeline.update({
    sessionUpdate: "agent_message_chunk",
    messageId: "m:blk",
    content: { type: "text", text: "draft" },
  });
  timeline.update({
    sessionUpdate: "agent_message_chunk",
    messageId: "m:blk/1",
    content: { type: "text", text: "rewritten" },
  });
  timeline.finish();
  assert.deepEqual(
    items.map((item) => (item.type === "assistant_message" ? [item.messageId, item.text] : [])),
    [["m:blk", "draft"], ["m:blk/1", "rewritten"]],
  );

  // Intervening tool call splits intermediate commentary from the final reply,
  // and distinct replayed user messages stay separate.
  items.length = 0;
  timeline.update({ sessionUpdate: "user_message_chunk", messageId: "u1", content: { type: "text", text: "q1" } }, true);
  timeline.update({ sessionUpdate: "user_message_chunk", messageId: "u2", content: { type: "text", text: "q2" } }, true);
  timeline.update({ sessionUpdate: "agent_message_chunk", messageId: "a1", content: { type: "text", text: "checking" } }, true);
  timeline.update({ sessionUpdate: "tool_call", toolCallId: "t1", title: "Search", status: "completed" }, true);
  timeline.update({ sessionUpdate: "agent_message_chunk", messageId: "a2:body", content: { type: "text", text: "result" } }, true);
  timeline.update({ sessionUpdate: "agent_message_chunk", messageId: "a2:disclaimer", content: { type: "text", text: "> AI" } }, true);
  timeline.finish();
  assert.deepEqual(
    items.map((item) => (
      item.type === "user_message" || item.type === "assistant_message"
        ? `${item.type}:${item.text}`
        : item.type
    )),
    ["user_message:q1", "user_message:q2", "assistant_message:checking", "tool_call", "assistant_message:result\n\n> AI"],
  );
});

test("AcpTimeline projects non-text chunks to readable text without exposing attachment bytes", () => {
  const items: ProviderTimelineItem[] = [];
  const timeline = new AcpTimeline("fallback", 4096, 1024, (item) => items.push(item));
  const contents = [
    { type: "text", text: "Original text" },
    { type: "resource_link", uri: "file:///report.html", name: "Report" },
    { type: "resource_link", uri: "https://example.test" },
    { type: "resource", resource: { uri: "file:///notes", text: "Embedded notes" } },
    { type: "resource", resource: { uri: "file:///binary", blob: "PRIVATE", mimeType: "application/pdf" } },
    { type: "image", uri: "https://example.test/image.png" },
    { type: "image", data: "PRIVATE", mimeType: "image/png" },
    { type: "image" },
    { type: "audio", data: "PRIVATE", mimeType: "audio/wav" },
    { type: "audio" },
    { type: "resource_link" },
    { type: "unknown", data: "PRIVATE" },
  ];
  for (const [index, content] of contents.entries()) {
    timeline.update({ sessionUpdate: "agent_message_chunk", messageId: `block-${index}`, content });
  }
  timeline.finish();
  assert.equal(items.length, 1);
  assert.equal(items[0].type, "assistant_message");
  assert.equal(items[0].text, [
    "Original text", "[Report](file:///report.html)", "[https://example.test](https://example.test)",
    "Embedded notes", "file:///binary", "![image](https://example.test/image.png)",
    "[image (image/png)]", "[image]", "[audio (audio/wav)]", "[audio]",
  ].join("\n\n"));
});

test("AcpTimeline still shows reasoning when its assistant budget is exhausted", () => {
  const items: ProviderTimelineItem[] = [];
  const timeline = new AcpTimeline("separate", 4, 1024, (item) => items.push(item));
  timeline.update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "over limit" } });
  timeline.update({ sessionUpdate: "agent_thought_chunk", content: { type: "text", text: "plan" } });
  timeline.finish();
  assert.deepEqual(items.map((item) => [item.type, "text" in item ? item.text : undefined]), [
    ["assistant_message", "over\n[truncated]"], ["reasoning", "plan"],
  ]);
});

test("AcpTimeline replay budgets each message and retains the newest conversation under its total cap", () => {
  const items: ProviderTimelineItem[] = [];
  const timeline = new AcpTimeline("replay-budget", 5, 5, (item) => items.push(item), {
    maxReplayBytes: 12,
  });

  timeline.update({
    sessionUpdate: "user_message_chunk", messageId: "u-old",
    content: { type: "text", text: "OLD-1" },
  }, true);
  timeline.update({
    sessionUpdate: "agent_message_chunk", messageId: "a-old",
    content: { type: "text", text: "OLD-A" },
  }, true);
  timeline.update({
    sessionUpdate: "user_message_chunk", messageId: "u-new",
    content: { type: "text", text: "NEW-2" },
  }, true);
  timeline.update({
    sessionUpdate: "agent_message_chunk", messageId: "a-new",
    content: { type: "text", text: "NEW-A" },
  }, true);
  timeline.finish();

  assert.deepEqual(
    items.map((item) => item.type === "user_message" || item.type === "assistant_message"
      ? `${item.type}:${Buffer.byteLength(item.text)}:${item.text}`
      : item.type),
    ["user_message:5:NEW-2", "assistant_message:5:NEW-A"],
  );
});

test("AcpTimeline replay coalesces tool updates and trims old tool cards under maxReplayBytes", () => {
  const items: ProviderTimelineItem[] = [];
  const timeline = new AcpTimeline("replay-tools", 4096, 4096, (item) => items.push(item), {
    maxReplayBytes: 400,
  });

  timeline.update({
    sessionUpdate: "tool_call", toolCallId: "t1", kind: "execute", status: "running",
    title: "old command", rawInput: { command: "echo old" },
  }, true);
  timeline.update({
    sessionUpdate: "tool_call_update", toolCallId: "t1", status: "completed",
    rawOutput: { output: "x".repeat(250), exitCode: 0 },
  }, true);
  timeline.update({
    sessionUpdate: "tool_call", toolCallId: "t2", kind: "execute", status: "running",
    title: "new command", rawInput: { command: "echo new" },
  }, true);
  timeline.update({
    sessionUpdate: "tool_call_update", toolCallId: "t2", status: "completed",
    rawOutput: { output: "ok", exitCode: 0 },
  }, true);
  timeline.finish();

  assert.equal(items.length, 1);
  assert.equal(items[0].type, "tool_call");
  if (items[0].type === "tool_call") {
    assert.equal(items[0].callId, "t2");
    assert.equal(items[0].status, "completed");
  }
});

test("ACP accepts a prompt submitted synchronously inside the session.ready callback", async (t) => {
  const a = await attach(fixture(t));
  let sentPrompt = false;
  a.connection.onEvent((event) => {
    if (event.type === "session.ready" && !sentPrompt) {
      sentPrompt = true;
      void a.connection.send(prompt("immediate", event.sessionId));
    }
  });
  await a.connection.send({
    type: "session.open", sessionId: "s", requestId: "open", history: "skip",
    config: { cwd: a.dir, env: {}, settings: {}, mcpServers: {}, persist: true },
  });
  const result = await a.event("session.prompt_result");
  assert.equal(result.result.type, "turn");
  const terminal = await a.event("session.turn", ({ state }) => state === "completed");
  assert.equal(terminal.state, "completed");
});

test("AcpTimeline sanitizes streamed leaked interaction_ask tags monotonically without mutating earlier flushes", () => {
  const items: ProviderTimelineItem[] = [];
  const timeline = new AcpTimeline("turn-ask", 4096, 1024, (item) => items.push(item));

  timeline.update({
    sessionUpdate: "agent_message_chunk",
    messageId: "m:1",
    content: { type: "text", text: "扫描完毕。\n\n<inter" },
  });
  timeline.flush();
  assert.equal(items.length, 1);
  assert.equal(items[0].type, "assistant_message");
  assert.equal(items[0].text, "扫描完毕。\n\n");

  timeline.update({
    sessionUpdate: "agent_message_chunk",
    messageId: "m:1",
    content: {
      type: "text",
      text: 'action_ask>{"questions":[{"display_message":"要我清理哪些？","options":[{"label":"清掉缓存","description":"安全"}]}]}</interaction_ask>',
    },
  });
  timeline.finish();

  const final = items.at(-1);
  assert.ok(final && final.type === "assistant_message");
  assert.ok(final.text.startsWith(items[0].text));
  assert.equal(final.text, "扫描完毕。\n\n**要我清理哪些？**\n\n- **清掉缓存** — 安全");
});
