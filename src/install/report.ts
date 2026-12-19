// What install and uninstall tell the caller: one line per step on stdout,
// or with --json one object at the end (convention C4). Output of the
// programs they run goes to stderr as diagnostics.

export type StepStatus = "ok" | "skipped" | "warning" | "failed";

export interface StepRecord {
  readonly step: string;
  readonly status: StepStatus;
  readonly detail: string;
}

export class Report {
  readonly steps: StepRecord[] = [];
  private current = "";

  constructor(private readonly json: boolean) {}

  /** Names the step that a later failure belongs to. */
  begin(step: string): void {
    this.current = step;
  }

  done(status: StepStatus, detail: string): void {
    this.steps.push({ step: this.current, status, detail });
    if (!this.json) console.log(`${this.current}: ${status}${detail === "" ? "" : ` - ${detail}`}`);
  }

  fail(detail: string): void {
    this.done("failed", detail);
  }

  say(text: string): void {
    if (!this.json) console.log(text);
  }

  diagnostic(text: string): void {
    if (text.trim() !== "") console.error(text.trimEnd());
  }

  finish(code: number, fields: Readonly<Record<string, unknown>> = {}): number {
    if (this.json) console.log(JSON.stringify({ ok: code === 0, code, steps: this.steps, ...fields }));
    return code;
  }
}
