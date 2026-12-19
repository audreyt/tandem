import { readLatch } from "../../src/core/latch.ts";
import { readState } from "../../src/core/state.ts";
import { EventStream } from "../../src/hypr/events.ts";
import { HyprError } from "../../src/hypr/ipc.ts";
import { callOwner, jsonOf, killFixtures, launchFixture, run, start } from "./desk.ts";
import type { Fixture, Ran, Running, Tools } from "./desk.ts";
import { isApprovalLayer, expectPendingNone, watchPending } from "./observe.ts";
import type { Pending } from "./observe.ts";
import { E2eError, describe, within } from "./outcome.ts";

// One scenario's resources: the fixtures it launched, the `tandem close` runs
// it started and its event stream. cleanup() runs whatever the scenario did:
// it lifts a stop, answers an approval still waiting, kills the fixtures.

export interface CloseResult {
  readonly exit: number;
  readonly error: string | null;
}

export interface CloseRequest {
  readonly pending: Pending;
  readonly running: Running;
}

export function closeResult(ran: Ran): CloseResult {
  const json = jsonOf(ran, "bad_output");
  const code = Array.isArray(json) ? undefined : json["code"];
  const error = Array.isArray(json) ? undefined : json["error"];
  if (code !== ran.exit || (typeof error !== "string" && error !== null)) {
    throw new E2eError("bad_output", `tandem close printed ${ran.stdout.trim()} and exited ${ran.exit}`);
  }
  return { exit: ran.exit, error };
}

export function expectClose(result: CloseResult, exit: number, error: string | null): void {
  if (result.exit !== exit || result.error !== error) {
    throw new E2eError("close_exit", `tandem close ended ${result.exit} ${result.error}; expected ${exit} ${error}`);
  }
}

export class Stage {
  private readonly launched: string[] = [];
  private readonly running: Running[] = [];
  private stream: EventStream | null = null;

  constructor(
    readonly tools: Tools,
    readonly carry: string,
  ) {}

  /** A gtk4 fixture on special:tandem-spike, handed over through
   * o.tandem_give_id when `handed`, and then listed as handed by Tandem. */
  async fixture(name: string, handed: boolean): Promise<Fixture> {
    const id = `approval-${name}-${process.pid}`;
    this.launched.push(id);
    const fixture = await launchFixture(this.tools, id);
    if (!handed) return fixture;
    await callOwner("tandem_give_id", fixture.stableId);
    const listed = jsonOf(await run(["tandem", "windows", "--handed", "--json"], this.tools.boundMs), "not_handed");
    const ids = Array.isArray(listed) ? listed.map((row) => (typeof row === "object" && row !== null && "stable_id" in row ? row.stable_id : null)) : [];
    if (!ids.includes(fixture.stableId)) throw new E2eError("not_handed", `tandem windows --handed does not list ${fixture.stableId}`);
    return fixture;
  }

  async events(): Promise<EventStream> {
    this.stream ??= await EventStream.connect();
    return this.stream;
  }

  close(fixture: Fixture, env: Readonly<Record<string, string>> = {}): Running {
    expectPendingNone();
    const running = start(["tandem", "close", fixture.stableId, "--json"], env);
    this.running.push(running);
    return running;
  }

  async finish(running: Running): Promise<CloseResult> {
    return closeResult(await within(running.exited, this.tools.boundMs, "close_hung", "tandem close exiting"));
  }

  /** Starts `tandem close` with state.json, and the approval layer when
   * `layer`, watched first; returns once the request is pending and shown. */
  async requestClose(fixture: Fixture, layer: boolean, env: Readonly<Record<string, string>> = {}): Promise<CloseRequest> {
    const stream = layer ? await this.events() : null;
    const shown = stream === null ? null : this.layerShown(stream);
    const pending = watchPending();
    try {
      const running = this.close(fixture, env);
      const first = await within(
        Promise.race([pending.seen.then((seen) => ({ seen })), running.exited.then((ran) => ({ ran }))]),
        this.tools.boundMs,
        "no_pending",
        "pending_approval in state.json",
      );
      if ("ran" in first) throw new E2eError("no_pending", `tandem close exited ${first.ran.exit} without asking`);
      if (shown !== null && !(await shown)) throw new E2eError("no_approval_layer", "the tandem-approval layer did not open");
      return { pending: first.seen, running };
    } finally {
      pending.close();
    }
  }

  private layerShown(stream: EventStream): Promise<boolean> {
    return stream.waitFor(isApprovalLayer, this.tools.boundMs).then(
      () => true,
      (e: unknown) => {
        if (e instanceof HyprError) return false;
        throw e;
      },
    );
  }

  async cleanup(): Promise<void> {
    const problems: string[] = [];
    const step = async (what: string, work: () => Promise<void>): Promise<void> => {
      try {
        await work();
      } catch (e) {
        problems.push(`${what}: ${describe(e)}`);
      }
    };
    if (readLatch().stopped) await step("resume", () => callOwner("tandem_resume"));
    const waiting = this.running.filter((running) => !running.done());
    if (waiting.length > 0) await step("answer", () => this.endWaiting(waiting));
    this.stream?.close();
    for (const id of this.launched) await step(`kill ${id}`, () => killFixtures(this.tools, { id }));
    if (problems.length > 0) throw new E2eError("cleanup", problems.join("; "));
  }

  // A request still waiting is denied, so it clears its own pending approval;
  // only one that still does not end is killed.
  private async endWaiting(waiting: readonly Running[]): Promise<void> {
    if (readState().pending_approval !== null) await callOwner("tandem_deny");
    try {
      await within(Promise.all(waiting.map((running) => running.exited)), this.tools.boundMs, "cleanup", "tandem close ending");
    } finally {
      for (const running of waiting) running.kill();
    }
  }
}
