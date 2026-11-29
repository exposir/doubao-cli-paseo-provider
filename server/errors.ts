export class DoubaoError extends Error {
  public readonly code: string;

  constructor(message: string, code = "DOUBAO_ERROR") {
    super(message);
    this.name = "DoubaoError";
    this.code = code;
  }
}

export function errorPayload(error: unknown): { message: string; code: string } {
  if (error instanceof DoubaoError) {
    return { message: error.message, code: error.code };
  }
  if (error instanceof Error) {
    return { message: error.message, code: "DOUBAO_ERROR" };
  }
  return { message: String(error), code: "DOUBAO_ERROR" };
}

export function withErrorHint(error: { message: string; code: string }): { message: string; code: string } {
  const { code, message } = error;
  let hint: string;
  if (code === "DOUBAO_LOGIN_REQUIRED" || code === "EXIT_4") {
    if (/\bdoubao login\b/.test(message)) return error;
    hint = "Run doubao login on the Paseo host, then try again.";
  } else if (code === "DOUBAO_CAPACITY_EXCEEDED"
    || (code === "DOUBAO_INTERNAL_ERROR"
      && /^(?:Too many requests|The service is busy)\. Please try again later\.(?: \(error code \d+\))?(?:\r?\n|$)/.test(message))) {
    hint = "Pause before sending another request. Avoid retrying repeatedly.";
  } else if (code === "PROMPT_TOO_LARGE" || code === "DOUBAO_MESSAGE_TOO_LONG") {
    hint = "Shorten or split the message, or remove an attachment, then send it again.";
  } else {
    return error;
  }
  return { code, message: `${message}\n${hint}` };
}

/** Trim CLI stderr to something a timeline can render. */
export function summarizeStderr(stderr: string, limit = 2000): string {
  const lines = stderr
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line.length > 0 && !line.startsWith("[cli-chat]"));
  const text = lines.join("\n").trim();
  return text.length > limit ? `${text.slice(0, limit)}...` : text;
}
