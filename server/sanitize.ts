const OPEN_TAG = "<interaction_ask>";
const CLOSE_TAG = "</interaction_ask>";
const MAX_PENDING_TAG_BYTES = 32 * 1024;

interface ParsedOption {
  label: string;
  description?: string;
}

interface ParsedQuestion {
  prompt?: string;
  options: ParsedOption[];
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

/**
 * Streaming-safe sanitizer for Doubao's leaked `<interaction_ask>{...}</interaction_ask>`
 * XML+JSON blocks. It holds back only a potential unclosed tag outside fenced code blocks
 * so emitted timeline text remains strictly append-only (monotonic prefix) for Paseo.
 */
export class InteractionAskSanitizer {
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
      // Currently buffering inside an opened <interaction_ask> tag.
      if (input.startsWith(OPEN_TAG) && !this.isProtectedCodeContext()) {
        const closeIndex = findJsonCloseTag(input, OPEN_TAG.length);
        if (closeIndex < 0) {
          if (Buffer.byteLength(input) <= MAX_PENDING_TAG_BYTES) {
            this.pending = input;
            break;
          }
          // Oversized unclosed tag: release the open tag verbatim and continue scanning.
          out += this.emitRaw(OPEN_TAG);
          input = input.slice(OPEN_TAG.length);
          continue;
        }
        const payload = input.slice(OPEN_TAG.length, closeIndex);
        const rawTag = input.slice(0, closeIndex + CLOSE_TAG.length);
        const questions = parseInteractionAsk(payload);
        const rendered = questions
          ? `${this.lastChar && this.lastChar !== "\n" ? "\n\n" : ""}${renderInteractionAsk(questions)}`
          : rawTag;
        input = input.slice(closeIndex + CLOSE_TAG.length);
        if (questions) {
          if (!input) {
            this.afterTagPending = rendered;
            break;
          }
          out += this.emitRaw(rendered + (startsWithNewline(input) ? "" : "\n\n"));
        } else {
          out += this.emitRaw(rawTag);
        }
        continue;
      }

      // Scan up to the next `<`.
      const lt = input.indexOf("<");
      if (lt < 0) {
        out += this.emitRaw(input);
        break;
      }
      if (lt > 0) {
        out += this.emitRaw(input.slice(0, lt));
        input = input.slice(lt);
      }

      // Preserve code fences, inline code spans, and four-space code blocks verbatim.
      if (this.isProtectedCodeContext()) {
        out += this.emitRaw("<");
        input = input.slice(1);
        continue;
      }

      if (input.startsWith(OPEN_TAG)) continue;

      // Hold back if `input` is a genuine prefix of `<interaction_ask>`.
      if (input.length < OPEN_TAG.length && OPEN_TAG.startsWith(input)) {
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

function findJsonCloseTag(input: string, start: number): number {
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
    if (input.startsWith(CLOSE_TAG, index)) return index;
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
  if (!text.includes(OPEN_TAG)) return text;
  const sanitizer = new InteractionAskSanitizer();
  return sanitizer.push(text) + sanitizer.finish();
}
