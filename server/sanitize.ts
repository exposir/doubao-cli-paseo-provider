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
  private lineBuffer = "";
  private fence: { char: "`" | "~"; length: number } | null = null;
  private lastChar = "";

  push(chunk: string): string {
    if (!chunk) return "";
    let input = this.pending + chunk;
    this.pending = "";
    let out = "";

    while (input.length > 0) {
      // Currently buffering inside an opened <interaction_ask> tag.
      if (input.startsWith(OPEN_TAG) && !this.fence && this.lastChar !== "`") {
        const closeIndex = input.indexOf(CLOSE_TAG, OPEN_TAG.length);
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
        if (questions) {
          const lead = this.lastChar && this.lastChar !== "\n" ? "\n\n" : "";
          out += this.emitRaw(lead + renderInteractionAsk(questions));
        } else {
          out += this.emitRaw(rawTag);
        }
        input = input.slice(closeIndex + CLOSE_TAG.length);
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

      // Inside a code fence or immediately after inline backtick, treat `<` literally.
      if (this.fence || this.lastChar === "`") {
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
    if (!this.pending) return "";
    const rest = this.pending;
    this.pending = "";
    return this.emitRaw(rest);
  }

  reset(): void {
    this.pending = "";
    this.lineBuffer = "";
    this.fence = null;
    this.lastChar = "";
  }

  private emitRaw(text: string): string {
    if (!text) return "";
    for (let i = 0; i < text.length; i += 1) {
      const ch = text[i];
      this.lastChar = ch;
      if (ch === "\n") {
        this.updateFence(this.lineBuffer);
        this.lineBuffer = "";
      } else {
        this.lineBuffer += ch;
      }
    }
    return text;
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

/** One-shot helper for complete assistant snapshots (e.g. stream-json assistant/result). */
export function sanitizeAssistantText(text: string): string {
  if (!text.includes(OPEN_TAG)) return text;
  const sanitizer = new InteractionAskSanitizer();
  return sanitizer.push(text) + sanitizer.finish();
}
