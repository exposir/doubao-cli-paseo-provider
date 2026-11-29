import type { ProviderTimelineItem } from "@getpaseo/plugin/server/provider";
import { asRecord, buildAcpToolItem, field, records } from "./acp-protocol.js";
import { truncateUtf8 } from "./limits.js";
import { InteractionAskSanitizer } from "./sanitize.js";

type ToolItem = Extract<ProviderTimelineItem, { type: "tool_call" }>;
type TextKind = "user_message" | "assistant_message" | "reasoning";
type Update = Record<string, unknown>;
type TimelineOptions = {
  /** Exact system-prompt wrapper to remove from replayed user messages. */
  replayUserPrefix?: string;
  /** Maximum aggregate text retained while replay is buffered. 0 disables the cap. */
  maxReplayBytes?: number;
};

function mergeToolCall(previous: Update | undefined, update: Update | undefined): Update {
  if (!previous || !update) return { ...previous, ...update };
  const raw = { ...previous, ...update };
  const input = asRecord(update.rawInput);
  if (input) raw.rawInput = { ...asRecord(previous.rawInput), ...input };
  else if (update.rawInput == null) raw.rawInput = previous.rawInput;

  const locations = new Map<string, Update>();
  for (const location of [...records(previous.locations), ...records(update.locations)]) {
    locations.set(JSON.stringify([location.path, location.line]), location);
  }
  raw.locations = [...locations.values()];

  const content = records(update.content);
  const existing = records(previous.content);
  if (!content.length) raw.content = existing;
  else {
    // Text and diff snapshots can arrive in separate updates.
    const updatedTypes = new Set(content.map(({ type }) => type));
    raw.content = [...existing.filter(({ type }) => !updatedTypes.has(type)), ...content];
  }
  return raw;
}

const TEXT_FLUSH_MS = 80;
const MAX_DEFAULT_REPLAY_BYTES = 16 * 1024 * 1024;
const TEXT_KINDS = new Map<string, TextKind>([
  ["user_message_chunk", "user_message"],
  ["agent_message_chunk", "assistant_message"],
  ["agent_thought_chunk", "reasoning"],
]);

/** Coalesces contiguous text chunks and retains partial tool updates for one turn or replay. */
export class AcpTimeline {
  private version = 0;
  private emittedVersion = 0;
  private sequence = 0;
  private assistantBytes = 0;
  private reasoningBytes = 0;
  private userBytes = 0;
  private assistantTruncated = false;
  private reasoningTruncated = false;
  private userTruncated = false;
  private replayMode = false;
  private replayTextBytes = 0;
  private readonly replayBuffer: ProviderTimelineItem[] = [];
  private readonly replayUserPrefix?: string;
  private readonly maxReplayBytes: number;
  private flushTimer?: NodeJS.Timeout;
  private text?: {
    kind: TextKind;
    messageId?: string;
    lastMessageId?: string;
    id: string;
    value: string;
    sanitizer?: InteractionAskSanitizer;
    replayPrefixResolved?: boolean;
    replayPrefixBuffer?: string;
  };
  private readonly tools = new Map<string, { raw: Update; item?: ToolItem }>();

  constructor(
    private readonly scope: string,
    private readonly maxAssistantBytes: number,
    private readonly maxUserBytes: number,
    private readonly emit: (item: ProviderTimelineItem) => void,
    options: TimelineOptions = {},
  ) {
    this.replayUserPrefix = options.replayUserPrefix;
    this.maxReplayBytes = options.maxReplayBytes ?? defaultReplayBytes(maxAssistantBytes, maxUserBytes);
  }

  rememberTool(call: Update): void {
    const callId = field(call, "toolCallId");
    if (!callId) return;
    const previous = this.tools.get(callId);
    this.tools.set(callId, { raw: mergeToolCall(call, previous?.raw), item: previous?.item });
  }

  update(update: Update, replay = false): void {
    if (replay) this.replayMode = true;
    const type = field(update, "sessionUpdate") ?? "";
    const textKind = TEXT_KINDS.get(type);
    if (textKind) {
      if (textKind !== "user_message" || replay) this.append(textKind, update);
      return;
    }

    if (type === "tool_call" || type === "tool_call_update") {
      const callId = field(update, "toolCallId");
      if (!callId) return;
      this.endText();
      const raw = mergeToolCall(this.tools.get(callId)?.raw, update);
      const item = buildAcpToolItem(raw, `tool:${this.scope}:${callId}`);
      this.tools.set(callId, { raw, item });
      this.publish(item);
      return;
    }

    if (type === "plan") {
      this.endText();
      this.publish({
        type: "todo",
        id: `plan:${this.scope}`,
        items: records(update.entries).flatMap((entry) => {
          const text = field(entry, "content");
          if (!text) return [];
          const status = entry.status === "completed" || entry.status === "in_progress" ? entry.status : "pending";
          return [{ text, status, completed: status === "completed" }];
        }),
      });
    }
  }

  finish(state?: "completed" | "canceled" | "failed"): void {
    this.endText();
    if (state) {
      for (const { item } of this.tools.values()) {
        if (item?.status !== "running") continue;
        if (state === "failed") {
          this.publish({ ...item, status: "failed", error: { message: "Doubao turn failed" } });
        } else {
          this.publish({ ...item, status: "canceled", error: null });
        }
      }
    }
    this.tools.clear();
    const buffered = this.replayBuffer.splice(0);
    for (const item of buffered) this.emit(item);
    this.replayTextBytes = 0;
  }

  flush(): void {
    clearTimeout(this.flushTimer);
    this.flushTimer = undefined;
    if (!this.text || this.version === this.emittedVersion) return;
    const { kind, id, value, messageId } = this.text;
    this.emittedVersion = this.version;
    const item: ProviderTimelineItem = kind === "reasoning"
      ? { type: kind, id, text: value }
      : { type: kind, id, text: value, messageId };
    this.publish(item);
  }

  private endText(): void {
    if (this.text?.replayPrefixBuffer) {
      const pending = this.text.replayPrefixBuffer;
      this.text.replayPrefixBuffer = undefined;
      this.text.replayPrefixResolved = true;
      this.appendSettled(this.text.kind, pending);
    }
    if (this.text?.sanitizer) {
      const rest = this.text.sanitizer.finish();
      if (rest) this.appendSettled(this.text.kind, rest);
    }
    this.flush();
    this.text = undefined;
    if (this.replayMode) this.resetReplayTextBudget();
  }

  private append(kind: TextKind, update: Update): void {
    const chunk = chunkText(asRecord(update.content));
    if (!chunk) return;
    const messageId = field(update, "messageId", "message_id");
    let separator = "";
    if (this.text) {
      const sameKind = kind === this.text.kind;
      const sameBlock = messageId === this.text.lastMessageId;
      // Contiguous assistant/reasoning blocks with distinct ids (for example a reply
      // body followed immediately by a disclaimer block) belong to one timeline item
      // so turn-collapsing UIs do not hide the body behind the trailing block.
      const split = !sameKind
        || (kind === "user_message" && !sameBlock)
        || isTextRevision(this.text.lastMessageId, messageId);
      if (split) {
        this.endText();
      } else if (!sameBlock) {
        if (this.text.sanitizer) {
          const rest = this.text.sanitizer.finish();
          if (rest) this.appendSettled(kind, rest);
        }
        separator = blockSeparator(this.text.value, chunk);
        this.text.lastMessageId = messageId;
      }
    }

    if (this.isTruncated(kind)) return;
    this.text ??= {
      kind,
      messageId,
      lastMessageId: messageId,
      id: `${kind}:${this.scope}:${++this.sequence}`,
      value: "",
      sanitizer: kind === "assistant_message" ? new InteractionAskSanitizer() : undefined,
      replayPrefixResolved: false,
    };
    const raw = separator + chunk;
    const settled = this.text.sanitizer ? this.text.sanitizer.push(raw) : raw;
    if (!settled) return;
    this.appendSettled(kind, settled);
  }

  private appendSettled(kind: TextKind, piece: string): void {
    if (!this.text || !piece) return;
    piece = this.stripReplayUserPrefix(kind, piece);
    if (!piece) return;
    const user = kind === "user_message";
    const reasoning = kind === "reasoning";
    if (this.isTruncated(kind)) return;
    const max = user ? this.maxUserBytes : this.maxAssistantBytes;
    const used = user ? this.userBytes : reasoning ? this.reasoningBytes : this.assistantBytes;
    const bytes = Buffer.byteLength(piece);
    const truncated = max > 0 && used + bytes > max;
    const text = truncated ? truncateUtf8(piece, max - used) + "\n[truncated]" : piece;
    if (user) {
      this.userBytes += bytes;
      this.userTruncated = truncated;
    } else if (reasoning) {
      this.reasoningBytes += bytes;
      this.reasoningTruncated = truncated;
    } else {
      this.assistantBytes += bytes;
      this.assistantTruncated = truncated;
    }
    this.text.value += text;
    this.version += 1;
    this.flushTimer ??= setTimeout(() => this.flush(), TEXT_FLUSH_MS);
  }

  private isTruncated(kind: TextKind): boolean {
    if (kind === "user_message") return this.userTruncated;
    return kind === "reasoning" ? this.reasoningTruncated : this.assistantTruncated;
  }

  private stripReplayUserPrefix(kind: TextKind, piece: string): string {
    if (!this.replayMode || kind !== "user_message" || !this.replayUserPrefix || !this.text
      || this.text.replayPrefixResolved) return piece;
    const candidate = (this.text.replayPrefixBuffer ?? "") + piece;
    if (candidate.length < this.replayUserPrefix.length && this.replayUserPrefix.startsWith(candidate)) {
      this.text.replayPrefixBuffer = candidate;
      return "";
    }
    this.text.replayPrefixResolved = true;
    this.text.replayPrefixBuffer = undefined;
    return candidate.startsWith(this.replayUserPrefix)
      ? candidate.slice(this.replayUserPrefix.length)
      : candidate;
  }

  private resetReplayTextBudget(): void {
    this.userBytes = 0;
    this.assistantBytes = 0;
    this.reasoningBytes = 0;
    this.userTruncated = false;
    this.assistantTruncated = false;
    this.reasoningTruncated = false;
  }

  private publish(item: ProviderTimelineItem): void {
    if (!this.replayMode) {
      this.emit(item);
      return;
    }
    const textBytes = timelineTextBytes(item);
    const textId = textBytes > 0 ? item.id : undefined;
    const existing = textId ? this.replayBuffer.findIndex((entry) => entry.id === textId) : -1;
    if (existing >= 0) {
      this.replayTextBytes -= timelineTextBytes(this.replayBuffer[existing]);
      this.replayBuffer[existing] = item;
      this.replayTextBytes += textBytes;
    } else {
      this.replayBuffer.push(item);
      this.replayTextBytes += textBytes;
    }
    this.trimReplayBuffer();
  }

  private trimReplayBuffer(): void {
    if (this.maxReplayBytes <= 0) return;
    while (this.replayTextBytes > this.maxReplayBytes) {
      const textIndexes = this.replayBuffer.flatMap((item, index) =>
        timelineTextBytes(item) > 0 ? [index] : []);
      if (textIndexes.length <= 1) return;
      const [oldest] = textIndexes;
      this.replayTextBytes -= timelineTextBytes(this.replayBuffer[oldest]);
      this.replayBuffer.splice(oldest, 1);
    }
  }
}

function chunkText(content: Update | undefined): string | undefined {
  const uri = field(content, "uri");
  const mimeType = field(content, "mimeType");
  switch (content?.type) {
    case "text":
      return field(content, "text");
    case "resource_link":
      return uri ? `[${field(content, "name") || uri}](${uri})` : undefined;
    case "resource": {
      const resource = asRecord(content.resource);
      return field(resource, "text") || field(resource, "uri");
    }
    case "image":
      if (uri) return `![image](${uri})`;
      return mimeType ? `[image (${mimeType})]` : "[image]";
    case "audio":
      return mimeType ? `[audio (${mimeType})]` : "[audio]";
  }
}

function defaultReplayBytes(maxAssistantBytes: number, maxUserBytes: number): number {
  const configured = Math.max(maxAssistantBytes * 2, maxUserBytes);
  return configured > 0 ? Math.min(configured, MAX_DEFAULT_REPLAY_BYTES) : 0;
}

function timelineTextBytes(item: ProviderTimelineItem): number {
  return item.type === "user_message" || item.type === "assistant_message" || item.type === "reasoning"
    ? Buffer.byteLength(item.text)
    : 0;
}

function revisionBase(id: string): { base: string; revision: number } {
  const match = /^(.*)\/([1-9]\d*)$/.exec(id);
  return match ? { base: match[1], revision: Number(match[2]) } : { base: id, revision: 0 };
}

function isTextRevision(previous: string | undefined, next: string | undefined): boolean {
  if (!previous || !next || previous === next) return false;
  const prev = revisionBase(previous);
  const curr = revisionBase(next);
  return prev.base === curr.base && curr.revision > prev.revision;
}

function blockSeparator(previous: string, next: string): string {
  if (!previous || !next) return "";
  if (previous.endsWith("\n\n") || next.startsWith("\n\n")) return "";
  if (previous.endsWith("\n") || next.startsWith("\n")) return "\n";
  return "\n\n";
}
