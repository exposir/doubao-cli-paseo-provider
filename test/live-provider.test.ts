import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { deflateSync } from "node:zlib";
import type { ProviderEvent } from "@getpaseo/plugin/server/provider";
import { createDoubaoAcpProvider } from "../server/acp.js";
import { createDoubaoProvider } from "../server/provider.js";

const LIVE = process.env.DOUBAO_LIVE === "1";

/**
 * End-to-end check of the provider connection against the real CLI.
 * Run with `npm run test:live`; it sends one tiny prompt.
 */
test(
  "live: a turn streams text and stores the native session id",
  { skip: !LIVE, timeout: 180_000 },
  async () => {
    const registration = createDoubaoProvider({ transport: "stream-json" });
    const connection = await registration.connect({
      versions: [1],
      capabilities: [
        "prompt.message",
        "session.configure",
        "session.persistence",
        "session.can_stop_runtime",
        "session.list",
      ],
      launch: { command: "doubao", args: [], env: env() },
    });

    const events: ProviderEvent[] = [];
    connection.onEvent((event) => events.push(event));

    const sessionId = `test-${Date.now()}`;
    await connection.send({
      type: "session.open",
      requestId: "open-1",
      sessionId,
      history: "skip",
      config: {
        cwd: "/tmp",
        env: {},
        mcpServers: {},
        settings: {},
        persist: true,
      },
    });

    await connection.send({
      type: "session.prompt",
      sessionId,
      prompt: {
        clientMessageId: "msg-1",
        delivery: "auto",
        input: { type: "message", content: [{ type: "text", text: "只回复两个英文字母：OK" }] },
      },
    });

    await waitFor(
      () =>
        events.some(
          (event) => event.type === "session.turn" && event.state === "completed",
        ),
      150_000,
    );

    const text = events
      .filter(
        (event) => event.type === "timeline.item" && event.item.type === "assistant_message",
      )
      .map((event) => (event.type === "timeline.item" && event.item.type === "assistant_message" ? event.item.text : ""))
      .join("");

    assert.match(text, /OK/);
    assert.ok(
      events.some((event) => event.type === "session.persistence"),
      "expected the native doubao session id to be persisted",
    );

    await connection.close();
  },
);

test(
 "live ACP: a turn replies and persists a loadable session id",
  { skip: !LIVE, timeout: 180_000 },
  async () => {
    const registration = createDoubaoAcpProvider();
    const connection = await registration.connect({
      versions: [1],
      capabilities: [
        "prompt.message",
        "session.configure",
        "session.persistence",
        "session.can_stop_runtime",
        "session.list",
        "permission",
        "request.cancel",
      ],
      launch: { command: "doubao", args: ["acp", "serve"], env: env() },
    });
    const events: ProviderEvent[] = [];
    connection.onEvent((event) => events.push(event));
    const sessionId = `acp-test-${Date.now()}`;

    try {
      await connection.send({
        type: "session.open",
        requestId: "acp-open",
        sessionId,
        history: "skip",
        config: { cwd: "/tmp", env: {}, mcpServers: {}, settings: {}, persist: true },
      });
      await waitFor(
        () => events.some((event) => event.type === "session.ready" && event.sessionId === sessionId),
        60_000,
      );
      await connection.send({
        type: "session.prompt",
        sessionId,
        prompt: {
          clientMessageId: "acp-message",
          delivery: "auto",
          input: { type: "message", content: [{ type: "text", text: "只回复两个字母：AC" }] },
        },
      });
      await waitFor(
        () => events.some((event) => event.type === "session.turn" &&
          event.sessionId === sessionId &&
          event.state === "completed"),
        150_000,
      );

      const text = events
        .filter((event) => event.type === "timeline.item" &&
          event.item.type === "assistant_message")
        .map((event) => event.type === "timeline.item" &&
          event.item.type === "assistant_message" ? event.item.text : "")
        .join("");
      assert.match(text, /AC/);

      const persisted = events.find((event) => event.type === "session.persistence");
      assert.ok(persisted && persisted.type === "session.persistence");
      assert.equal(typeof (persisted.persistence.data as { sessionId?: unknown }).sessionId, "string");
    } finally {
      await connection.close();
    }
  },
);

test(
  "live ACP: supports installation probe, command/skill kinds, systemPrompt, resource_link, and image vision",
  { skip: !LIVE, timeout: 240_000 },
  async () => {
    const registration = createDoubaoAcpProvider();
    assert.equal(registration.docsUrl, "https://github.com/exposir/doubao-cli-paseo-provider");
    assert.ok(registration.installation?.inspect);
    const inspection = await registration.installation.inspect({
      launch: {
        command: "doubao",
        args: ["acp", "serve"],
        env: env(),
        resolved: true,
      },
      signal: new AbortController().signal,
    });
    assert.equal(inspection.status, "installed");
    assert.match("version" in inspection ? inspection.version ?? "" : "", /^\d+\.\d+\.\d+/);

    const cwd = mkdtempSync(join(tmpdir(), "doubao-live-parity-"));
    const filePath = join(cwd, "resource.txt");
    writeFileSync(filePath, "LIVE-ACP-FILE-TOKEN");
    const imageData = bluePng().toString("base64");
    const connection = await registration.connect({
      versions: [1],
      capabilities: [
        "prompt.message", "prompt.image", "session.configure", "session.persistence",
        "session.can_stop_runtime", "session.list", "permission", "request.cancel",
      ],
      launch: { command: "doubao", args: ["acp", "serve"], env: env() },
    });
    const events: ProviderEvent[] = [];
    connection.onEvent((event) => {
      events.push(event);
      if (event.type === "session.permission") {
        const allow = event.request.actions?.find((action) => action.behavior === "allow");
        void connection.send({
          type: "session.permission",
          sessionId: event.sessionId,
          permissionId: event.request.id,
          response: { behavior: "allow", ...(allow ? { selectedActionId: allow.id } : {}) },
        });
      }
    });
    const sessionId = `acp-parity-${Date.now()}`;
    const userText = "Read the attached workspace file and inspect the PNG. Report the file token and the color you see in the image.";
    let imagePath: string | undefined;

    try {
      await connection.send({
        type: "session.open",
        requestId: "parity-open",
        sessionId,
        history: "skip",
        config: {
          cwd,
          env: {},
          mcpServers: {},
          settings: {},
          persist: true,
          systemPrompt: "Read the attached text and PNG directly. Include SYSTEM-PROMPT-ACTIVE in your reply.",
        },
      });
      await waitFor(() => events.some((event) =>
        event.type === "session.ready" && event.sessionId === sessionId), 60_000);
      const commands = events.find((event) =>
        event.type === "session.commands" && event.sessionId === sessionId);
      assert.ok(commands?.type === "session.commands");
      const builtins = ["init", "review", "compact", "agent-new"];
      const available = commands.commands as readonly { name: string; kind?: string }[];
      assert.ok(available.some(({ name }) => name === "compact"));
      assert.ok(available.some(({ name }) => name === "init"));
      assert.ok(available.some(({ kind }) => kind === "skill"));
      for (const { name, kind } of available) {
        assert.equal(kind, builtins.includes(name) ? "command" : "skill", name);
      }

      await connection.send({
        type: "session.prompt",
        sessionId,
        prompt: {
          clientMessageId: "parity-message",
          delivery: "auto",
          input: { type: "message", content: [
            { type: "text", text: userText },
            { type: "uploaded_file", id: "resource", fileName: "resource.txt", mimeType: "text/plain",
              size: 21, path: filePath },
            { type: "image", data: imageData, mimeType: "image/png" },
          ] },
        },
      });
      await waitFor(() => events.some((event) =>
        event.type === "session.turn" && event.sessionId === sessionId
        && event.state === "completed"), 180_000);
      const user = events.find((event) => event.type === "timeline.item"
        && event.sessionId === sessionId && event.item.type === "user_message");
      assert.ok(user?.type === "timeline.item" && user.item.type === "user_message");
      assert.ok(user.item.text.includes(userText));
      assert.doesNotMatch(user.item.text, /System instructions/);
      imagePath = /\[Attached image: ([^\]]+? \(image\/png\))\. Read/.exec(user.item.text)?.[1]
        ?.replace(/ \(image\/png\)$/, "");
      assert.ok(imagePath);
      assert.equal(existsSync(imagePath), true);

      const answer = events
        .filter((event) => event.type === "timeline.item" && event.sessionId === sessionId
          && event.item.type === "assistant_message")
        .map((event) => event.type === "timeline.item" && event.item.type === "assistant_message"
          ? event.item.text : "")
        .join("");
      assert.match(answer, /LIVE-ACP-FILE-TOKEN/);
      assert.match(answer, /SYSTEM-PROMPT-ACTIVE/);
      assert.match(answer, /蓝|blue/i);
    } finally {
      const imageDirectory = imagePath ? dirname(imagePath) : undefined;
      await connection.close();
      rmSync(cwd, { recursive: true, force: true });
      if (imagePath) assert.equal(existsSync(imagePath), false);
      if (imageDirectory) assert.equal(existsSync(imageDirectory), false);
    }
  },
);

function bluePng(): Buffer {
  const size = 64;
  const header = Buffer.alloc(13);
  header.writeUInt32BE(size, 0);
  header.writeUInt32BE(size, 4);
  header[8] = 8; // Bits per channel.
  header[9] = 2; // RGB.

  const stride = 1 + size * 3; // Each row starts with a zero PNG filter byte.
  const pixels = Buffer.alloc(stride * size);
  for (let row = 0; row < size; row++) {
    for (let column = 0; column < size; column++) {
      pixels[row * stride + 1 + column * 3 + 2] = 255;
    }
  }

  return Buffer.concat([
    Buffer.from("89504e470d0a1a0a", "hex"),
    pngChunk("IHDR", header),
    pngChunk("IDAT", deflateSync(pixels)),
    pngChunk("IEND", Buffer.alloc(0)),
  ]);
}

function pngChunk(type: string, data: Buffer): Buffer {
  const payload = Buffer.concat([Buffer.from(type, "ascii"), data]);
  const length = Buffer.alloc(4);
  length.writeUInt32BE(data.length);
  let crc = 0xffffffff;
  for (const byte of payload) {
    crc ^= byte;
    for (let bit = 0; bit < 8; bit++) {
      crc = (crc >>> 1) ^ (crc & 1 ? 0xedb88320 : 0);
    }
  }
  const checksum = Buffer.alloc(4);
  checksum.writeUInt32BE((crc ^ 0xffffffff) >>> 0);
  return Buffer.concat([length, payload, checksum]);
}

async function waitFor(predicate: () => boolean, timeoutMs: number): Promise<void> {
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    if (predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  throw new Error("Timed out waiting for the turn to finish");
}

function env(): Record<string, string> {
  return Object.fromEntries(
    Object.entries(process.env).filter((entry): entry is [string, string] => entry[1] !== undefined),
  );
}
