export interface TurnArgsInput {
  /** Native session to continue, when the provider already learned one. */
  sessionId?: string | null;
  cwd?: string;
  /** Catalogue model id (not the display name). */
  model?: string;
  thinkingOption?: string;
  mode?: string;
}

const STREAM_PERMISSION_MODES = new Set(["ask_risky", "ask_always", "always_allow"]);

/** Map a saved mode (including ACP modes after switching transports) to a valid CLI `--permission-mode`. */
export function normalizeStreamMode(mode?: string): string | undefined {
  if (!mode) return undefined;
  if (STREAM_PERMISSION_MODES.has(mode)) return mode;
  if (mode === "bypass_permissions") return "always_allow";
  return undefined;
}

/**
 * `doubao [--resume id] -p - --output-format stream-json [-C dir] [--model id] [--effort level] [--permission-mode mode]`
 *
 * Passing `-p -` reads the prompt from stdin (up to the CLI's 1 MiB / 262,144 code point
 * limits), avoiding OS argv caps (128 KiB per argument on Linux) and keeping prompts out of ps.
 */
export function buildTurnArgs(input: TurnArgsInput): string[] {
  const args: string[] = [];

  if (input.sessionId) args.push("--resume", input.sessionId);

  args.push("-p", "-", "--output-format", "stream-json");
  if (input.cwd) args.push("-C", input.cwd);
  if (input.model) args.push("--model", input.model);
  if (input.thinkingOption) args.push("--effort", input.thinkingOption);
  const mode = normalizeStreamMode(input.mode);
  if (mode) args.push("--permission-mode", mode);

  return args;
}
