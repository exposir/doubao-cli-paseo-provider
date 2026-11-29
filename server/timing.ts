const SLOW_REQUEST_MS = 30_000;
const SLOW_FIRST_TEXT_MS = 15_000;

type Phase = "admission" | "disk" | "runtime" | "session/new" | "session/load" | "configure"
  | "prepare_prompt" | "send_prompt" | "spawn_send" | "wait_session" | "wait_text" | "stream";
type Outcome = "completed" | "failed" | "canceled";

export class RequestTiming {
  private readonly phases: { name: Phase; at: number }[] = [];

  constructor(
    private readonly transport: "acp" | "stream-json",
    private readonly request: "open" | "prompt",
    private readonly now = () => performance.now(),
  ) {
    this.phase("admission");
  }

  phase(name: Phase): void {
    this.phases.push({ name, at: this.now() });
  }

  sessionBound(): void {
    if (this.phases.at(-1)?.name === "wait_session") this.phase("wait_text");
  }

  firstText(): void {
    const active = this.phases.at(-1)?.name;
    if (active === "wait_session" || active === "wait_text") this.phase("stream");
  }

  finish(outcome: Outcome, turnId?: string, logId?: string | null): void {
    const end = this.now();
    const total = end - this.phases[0].at;
    const waiting = this.phases.find(({ name }) => name === "wait_session" || name === "wait_text");
    const first = this.phases.find(({ name }) => name === "stream");
    const wait = waiting ? (first?.at ?? end) - waiting.at : 0;
    if (outcome !== "failed" && total < SLOW_REQUEST_MS && wait < SLOW_FIRST_TEXT_MS) return;

    const phases = this.phases.map(({ name, at }, index) =>
      `${name}=${Math.round((this.phases[index + 1]?.at ?? end) - at)}ms`);
    const turn = turnId ? ` turn=${turnId}` : "";
    const trace = logId && /^[a-zA-Z0-9_-]{1,128}$/.test(logId) ? ` (log_id: ${logId})` : "";
    const ttft = first ? `${Math.round(wait)}ms` : "none";
    console.warn(
      `[doubao-provider] ${this.transport} ${this.request} ${outcome}${turn} `
      + `total=${Math.round(total)}ms first_text=${ttft} ${phases.join(" ")}${trace}`,
    );
  }
}
