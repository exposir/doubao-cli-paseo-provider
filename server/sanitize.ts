const MAX_PENDING_TAG_BYTES = 32 * 1024;

interface ParsedOption {
  label: string;
  description?: string;
}

interface ParsedQuestion {
  prompt?: string;
  options: ParsedOption[];
}

interface DeliveredFile {
  source: string;
  name?: string;
}

/**
 * A pseudo-XML block Doubao emits as assistant text instead of calling a tool.
 * `render` returns the replacement text, or null when the payload does not match
 * the schema, in which case the raw tag is preserved verbatim.
 */
interface LeakedTag {
  readonly open: string;
  readonly close: string;
  readonly render: (payload: string) => string | null;
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function textField(record: Record<string, unknown>, ...keys: string[]): string | undefined {
  for (const key of keys) {
    const value = record[key];
    if (typeof value === "string" && value.trim()) return value.trim();
  }
  return undefined;
}

function parseInteractionAsk(payload: string): ParsedQuestion[] | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(payload);
  } catch {
    return null;
  }
  const root = asRecord(parsed);
  if (!root || !Array.isArray(root.questions) || root.questions.length === 0) return null;

  const questions: ParsedQuestion[] = [];
  for (const entry of root.questions) {
    const record = asRecord(entry);
    if (!record) return null;
    const prompt = textField(record, "display_message", "displayMessage", "question", "title", "prompt");
    const rawOptions = Array.isArray(record.options)
      ? record.options
      : Array.isArray(record.display_option)
        ? record.display_option
        : [];
    const options: ParsedOption[] = [];
    for (const option of rawOptions) {
      if (typeof option === "string" && option.trim()) {
        options.push({ label: option.trim() });
        continue;
      }
      const optRecord = asRecord(option);
      if (!optRecord) continue;
      const label = textField(optRecord, "label", "title", "text", "value", "optionId");
      if (!label) continue;
      const description = textField(optRecord, "description", "detail");
      options.push({ label, description });
    }
    if (!prompt && options.length === 0) return null;
    questions.push({ prompt, options });
  }
  return questions;
}

function renderInteractionAsk(questions: readonly ParsedQuestion[]): string {
  const blocks: string[] = [];
  for (const question of questions) {
    const lines: string[] = [];
    if (question.prompt) lines.push(`**${question.prompt}**`);
    if (question.options.length > 0) {
      if (lines.length > 0) lines.push("");
      for (const option of question.options) {
        lines.push(option.description ? `- **${option.label}** — ${option.description}` : `- **${option.label}**`);
      }
    }
    blocks.push(lines.join("\n"));
  }
  return blocks.join("\n\n");
}

function parsePresentFiles(payload: string): DeliveredFile[] | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(payload);
  } catch {
    return null;
  }
  const root = asRecord(parsed);
  if (!root) return null;
  const raw = Array.isArray(root.artifacts)
    ? root.artifacts
    : Array.isArray(root.files)
      ? root.files
      : null;
  if (!raw || raw.length === 0) return null;

  const files: DeliveredFile[] = [];
  for (const entry of raw) {
    if (typeof entry === "string" && entry.trim()) {
      files.push({ source: entry.trim() });
      continue;
    }
    const record = asRecord(entry);
    if (!record) return null;
    const source = textField(record, "source", "path", "file", "url");
    if (!source) return null;
    const name = textField(record, "name", "title", "label");
    files.push(name ? { source, name } : { source });
  }
  return files.length > 0 ? files : null;
}

function renderPresentFiles(files: readonly DeliveredFile[]): string {
  const lines = ["**交付文件**"];
  for (const file of files) {
    lines.push(file.name ? `- ${file.name}：\`${file.source}\`` : `- \`${file.source}\``);
  }
  return lines.join("\n");
}

const INTERACTION_ASK: LeakedTag = {
  open: "<interaction_ask>",
  close: "</interaction_ask>",
  render: (payload) => {
    const questions = parseInteractionAsk(payload);
    return questions ? renderInteractionAsk(questions) : null;
  },
};

const PRESENT_FILES: LeakedTag = {
  open: "<present_files>",
  close: "</present_files>",
  render: (payload) => {
    const files = parsePresentFiles(payload);
    return files ? renderPresentFiles(files) : null;
  },
};

const LEAKED_TAGS: readonly LeakedTag[] = [INTERACTION_ASK, PRESENT_FILES];

function matchOpenTag(input: string): LeakedTag | null {
  for (const tag of LEAKED_TAGS) {
    if (input.startsWith(tag.open)) return tag;
  }
  return null;
}

function isPartialOpenTag(input: string): boolean {
  return LEAKED_TAGS.some((tag) => input.length < tag.open.length && tag.open.startsWith(input));
}

/**
 * Streaming-safe sanitizer for pseudo-XML blocks Doubao leaks into assistant text
 * instead of calling a tool (`<interaction_ask>` questions, `<present_files>`
 * deliveries). It holds back only a potential unclosed tag outside fenced code
 * blocks so emitted timeline text remains strictly append-only (monotonic prefix)
 * for Paseo.
 */
export class AssistantTextSanitizer {
  private pending = "";
  private afterTagPending = "";
  private lineBuffer = "";
  private fence: { char: "`" | "~"; length: number } | null = null;
  private inlineCodeTicks: number | null = null;
  private backtickRun = 0;
  private lastChar = "";

  push(chunk: string): string {
    if (!chunk) return "";
    let out = "";
    if (this.afterTagPending) {
      const rendered = this.afterTagPending;
      this.afterTagPending = "";
      out += this.emitRaw(rendered);
      if (!startsWithNewline(chunk)) out += this.emitRaw("\n\n");
    }

    let input = this.pending + chunk;
    this.pending = "";

    while (input.length > 0) {
      // Fast path: plain text carries no tag and must not pay for code-context
      // scanning, which copies the growing line buffer on every call.
      if (input[0] !== "<") {
        const nextTag = input.indexOf("<");
        if (nextTag < 0) {
          out += this.emitRaw(input);
          break;
        }
        out += this.emitRaw(input.slice(0, nextTag));
        input = input.slice(nextTag);
      }

      // Currently buffering inside an opened leaked tag.
      const tag = matchOpenTag(input);
      if (tag) {
        // Only a real tag pays for code-context detection: it scans the line buffer,
        // which grows with the message, so calling it per chunk would be quadratic.
        if (this.isProtectedCodeContext()) {
          out += this.emitRaw("<");
          input = input.slice(1);
          continue;
        }
        const closeIndex = findJsonCloseTag(input, tag.open.length, tag.close);
        if (closeIndex < 0) {
          if (Buffer.byteLength(input) <= MAX_PENDING_TAG_BYTES) {
            this.pending = input;
            break;
          }
          // Oversized unclosed tag: release the open tag verbatim and continue scanning.
          out += this.emitRaw(tag.open);
          input = input.slice(tag.open.length);
          continue;
        }
        const payload = input.slice(tag.open.length, closeIndex);
        const rawTag = input.slice(0, closeIndex + tag.close.length);
        const rendered = tag.render(payload);
        input = input.slice(closeIndex + tag.close.length);
        if (rendered !== null) {
          const block = `${this.lastChar && this.lastChar !== "\n" ? "\n\n" : ""}${rendered}`;
          if (!input) {
            this.afterTagPending = block;
            break;
          }
          out += this.emitRaw(block + (startsWithNewline(input) ? "" : "\n\n"));
        } else {
          out += this.emitRaw(rawTag);
        }
        continue;
      }

      // Not a leaked tag: `input` starts with `<` that may open something else.
      // Preserve code fences, inline code spans, and four-space code blocks verbatim.
      if (this.isProtectedCodeContext()) {
        out += this.emitRaw("<");
        input = input.slice(1);
        continue;
      }

      // Hold back if `input` is a genuine prefix of any leaked open tag.
      if (isPartialOpenTag(input)) {
        this.pending = input;
        break;
      }

      out += this.emitRaw("<");
      input = input.slice(1);
    }

    return out;
  }

  finish(): string {
    let rest = this.afterTagPending + this.pending;
    this.afterTagPending = "";
    this.pending = "";
    if (!rest) return "";
    return this.emitRaw(rest);
  }

  reset(): void {
    this.pending = "";
    this.afterTagPending = "";
    this.lineBuffer = "";
    this.fence = null;
    this.inlineCodeTicks = null;
    this.backtickRun = 0;
    this.lastChar = "";
  }

  private emitRaw(text: string): string {
    if (!text) return "";
    for (let i = 0; i < text.length; i += 1) {
      const ch = text[i];
      this.lastChar = ch;
      if (ch === "\n") {
        this.finishBacktickRun();
        this.updateFence(this.lineBuffer);
        this.lineBuffer = "";
        this.inlineCodeTicks = null;
        this.backtickRun = 0;
      } else if (ch === "`") {
        this.lineBuffer += ch;
        this.backtickRun += 1;
      } else {
        this.finishBacktickRun();
        this.lineBuffer += ch;
      }
    }
    return text;
  }

  private isProtectedCodeContext(): boolean {
    this.finishBacktickRun();
    return Boolean(this.fence || this.inlineCodeTicks !== null || isIndentedCodeLine(this.lineBuffer));
  }

  private finishBacktickRun(): void {
    if (this.backtickRun <= 0) return;
    if (this.inlineCodeTicks === null) {
      this.inlineCodeTicks = this.backtickRun;
    } else if (this.backtickRun === this.inlineCodeTicks) {
      this.inlineCodeTicks = null;
    }
    this.backtickRun = 0;
  }

  private updateFence(line: string): void {
    const trimmed = line.replace(/\r$/, "");
    if (!this.fence) {
      const open = /^\s{0,3}(`{3,}|~{3,})/.exec(trimmed);
      if (open) {
        const marker = open[1];
        const char = marker[0] as "`" | "~";
        // Backtick info strings cannot contain backticks in CommonMark.
        if (char === "~" || !trimmed.slice(open[0].length).includes("`")) {
          this.fence = { char, length: marker.length };
        }
      }
      return;
    }
    const close = /^\s{0,3}(`{3,}|~{3,})\s*$/.exec(trimmed);
    if (close && close[1][0] === this.fence.char && close[1].length >= this.fence.length) {
      this.fence = null;
    }
  }
}

function findJsonCloseTag(input: string, start: number, closeTag: string): number {
  let inString = false;
  let escaped = false;
  for (let index = start; index < input.length; index += 1) {
    const ch = input[index];
    if (inString) {
      if (escaped) {
        escaped = false;
      } else if (ch === "\\") {
        escaped = true;
      } else if (ch === '"') {
        inString = false;
      }
      continue;
    }
    if (ch === '"') {
      inString = true;
      continue;
    }
    if (input.startsWith(closeTag, index)) return index;
  }
  return -1;
}

function startsWithNewline(text: string): boolean {
  return text.startsWith("\n") || text.startsWith("\r");
}

function isIndentedCodeLine(line: string): boolean {
  const trimmed = line.replace(/\r$/, "");
  if (trimmed.startsWith("\t")) return true;
  if (!trimmed.startsWith("    ")) return false;
  return !/^(?:[-+*]|\d+[.)])\s+/.test(trimmed.slice(4));
}

/** One-shot helper for complete assistant snapshots (e.g. stream-json assistant/result). */
export function sanitizeAssistantText(text: string): string {
  if (!LEAKED_TAGS.some((tag) => text.includes(tag.open))) return text;
  const sanitizer = new AssistantTextSanitizer();
  return sanitizer.push(text) + sanitizer.finish();
}
