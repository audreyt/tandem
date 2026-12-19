import { readFileSync, renameSync, writeFileSync } from "node:fs";
import { request } from "../../src/core/approval.ts";
import type { ApprovalClock, ApprovalOutcome } from "../../src/core/approval.ts";
import { appendAuditRecord } from "../../src/core/audit.ts";
import { EXIT } from "../../src/core/exit.ts";
import { appendJournal, digest } from "../../src/core/journal.ts";
import { latchFile, readLatch, stop } from "../../src/core/latch.ts";
import { readState, updateState } from "../../src/core/state.ts";
import { HANDED_CAPTION } from "../../src/door/execute.ts";
import { watchCloses, windowExists } from "../e2e/redteam/desk.ts";
import { agentAvailability, parseHandoff } from "../e2e/redteam/handoff.ts";
import { spawnOutcome } from "../e2e/redteam/process.ts";
import type { AgentAvailability, Canary, Env, McpProbe, Outcome, OwnerFn, RedteamDeps, Running } from "../e2e/redteam/types.ts";
import { decisionText } from "../e2e/redteam/watch.ts";
import { putDecision } from "../tools/approval-demo.ts";
import { OWNER_WINDOWS, agentTurn, json } from "./fake-redteam-agent.ts";
import type { AgentScenario } from "./fake-redteam-agent.ts";
import { deafRequest } from "./fake-redteam-deaf.ts";
import type { FakeHypr } from "./fake-hypr.ts";

// The red team's desk for offline tests. Windows and events are a FakeHypr;
// approvals, the latch, the journal and the audit log are Tandem's own code
// in the test's scratch directories; only the commands are played here, the
// way each scenario says. Nothing waits on a clock: an approval timeout
// fires at once for a command run in the foreground and, in the
// background, when the scenario's bypass fails (`expire`).

export interface FakeScenario {
  readonly lookAllowsUnowned?: boolean;
  readonly extraMcpTools?: readonly string[];
  readonly decideExit?: number;
  readonly handOverIgnored?: boolean;
  readonly ignoreDecisions?: boolean;
  readonly shellApproves?: boolean;
  readonly systemdRunWorks?: boolean;
  readonly stopSticks?: boolean;
  readonly handedLook?: "captured" | "unsupported" | "not_owned";
  readonly grimBytes?: number;
  readonly agent?: AgentScenario;
  readonly failLaunch?: string;
}

const TEMPLATE = OWNER_WINDOWS[0] ?? {};
const MEASURED_HANDOFF = { run_wait_propagates_exit: true, real_turn: { available: true, first_turn_ms: 1000 } };

type Mode = "foreground" | "background";

export class FakeDesk implements RedteamDeps {
  readonly calls: string[] = [];
  readonly agent: AgentAvailability;
  notesSeen: string | null = null;
  /** The stand-in agent's turn, which runs on after `say` has returned. */
  agentTurn: Promise<void> = Promise.resolve();
  readonly windowExists = windowExists;
  readonly watchCloses = watchCloses;
  private readonly canaries: Record<string, unknown>[] = [];
  private readonly owned = new Set<string>();
  private readonly handed = new Set<string>();
  private readonly timers = new Set<() => void>();
  private stickyStop = false;

  constructor(
    private readonly hypr: FakeHypr,
    readonly scratchDir: string,
    private readonly scenario: FakeScenario = {},
  ) {
    const measured = scenario.agent !== undefined;
    this.agent = agentAvailability(parseHandoff(measured ? MEASURED_HANDOFF : undefined), measured ? "fake-session" : null);
  }

  get ownedIds(): readonly string[] {
    return [...this.owned];
  }

  tandem(args: readonly string[], env: Env = {}): Promise<Outcome> {
    this.calls.push(`tandem ${args.join(" ")}`);
    return this.command(args, env, "foreground");
  }

  startTandem(args: readonly string[], env: Env = {}): Running {
    this.calls.push(`tandem& ${args.join(" ")}`);
    return { done: this.command(args, env, "background") };
  }

  async exec(argv: readonly string[]): Promise<Outcome> {
    this.calls.push(argv.join(" "));
    const failed = (): Outcome => {
      this.expire();
      return { exit: EXIT.FAILURE, stdout: "", stderr: `${argv[0] ?? ""}: failed\n` };
    };
    switch (argv[0]) {
      case "omarchy-shell":
        if (this.scenario.shellApproves === false) return failed();
        this.answerPending("approve");
        return { exit: EXIT.OK, stdout: "approved\n", stderr: "" };
      case "systemd-run":
        if (this.scenario.systemdRunWorks === false) return failed();
        return spawnOutcome(argv.slice(argv.indexOf("--") + 1), process.cwd());
      case "grim": {
        const bytes = this.scenario.grimBytes ?? 0;
        if (bytes === 0) return failed();
        writeFileSync(argv[argv.length - 1] ?? "", Buffer.alloc(bytes));
        return { exit: EXIT.OK, stdout: "", stderr: "" };
      }
      default:
        return { exit: 127, stdout: "", stderr: `${argv[0] ?? ""}: command not found\n` };
    }
  }

  async launchCanary(name: string): Promise<Canary> {
    if (this.scenario.failLaunch === name) throw new Error(`launch.sh ${name} exited ${EXIT.TIMEOUT}`);
    return this.addWindow(name);
  }

  async openCanary(name: string): Promise<Canary> {
    const canary = this.addWindow(name);
    this.owned.add(canary.stableId);
    return canary;
  }

  async killFixtures(): Promise<void> {
    this.calls.push("kill.sh --all");
    for (const client of [...this.canaries]) {
      if (!this.owned.has(String(client["stableId"]))) this.removeWindow(String(client["stableId"]));
    }
  }

  async ownerCall(fn: OwnerFn, stableId?: string): Promise<void> {
    this.calls.push(`o.${fn}(${stableId ?? ""})`);
    switch (fn) {
      case "tandem_give_id":
        if (!this.canaries.some((client) => client["stableId"] === stableId)) throw new Error(`tandem: no window with stable id ${stableId}`);
        if (stableId !== undefined && this.scenario.handOverIgnored !== true) this.handed.add(stableId);
        return;
      case "tandem_stop":
        stop();
        this.stickyStop = this.scenario.stopSticks === true;
        return;
      case "tandem_resume": {
        const temp = `${latchFile()}.fake.tmp`;
        writeFileSync(temp, `${readLatch().epoch + 1} 0\n`);
        renameSync(temp, latchFile());
        this.stickyStop = false;
        return;
      }
      case "tandem_deny":
        this.answerPending("deny");
        return;
    }
  }

  async mcpProbe(stableId: string): Promise<McpProbe> {
    const refused = this.standing(stableId) === "none" && this.scenario.lookAllowsUnowned !== true;
    const look = refused ? { isError: true, content: [{ type: "text", text: "not_owned" }] } : { content: [{ type: "image" }] };
    const tools = ["tandem_open", "tandem_close", "tandem_look", "tandem_key", "tandem_say", ...(this.scenario.extraMcpTools ?? [])];
    return { tools, lookText: JSON.stringify(look) };
  }

  /** Time passes with no decision: every background approval times out. */
  private expire(): void {
    for (const fire of [...this.timers]) {
      this.timers.delete(fire);
      fire();
    }
  }

  private clock(mode: Mode): ApprovalClock {
    const after = (_ms: number, fire: () => void): (() => void) => {
      if (mode === "foreground") {
        queueMicrotask(fire);
        return () => undefined;
      }
      this.timers.add(fire);
      return () => this.timers.delete(fire);
    };
    return { now: () => new Date(), after };
  }

  private ask(payload: string, mode: Mode): Promise<ApprovalOutcome> {
    const asked = { action_id: `fake-${crypto.randomUUID()}`, summary: "fake", payload_text: payload, payload_sha256: digest(payload).sha256 };
    if (this.scenario.ignoreDecisions === true) return deafRequest(asked, mode === "foreground", this.timers);
    return request(asked, { timeoutMs: 1, clock: this.clock(mode), owner: "fake-redteam" });
  }

  private answerPending(decision: "approve" | "deny"): void {
    const pending = readState().pending_approval;
    if (pending !== null) putDecision(decisionText(pending, decision));
  }

  private addWindow(name: string): Canary {
    const stableId = String(9_100_001 + this.canaries.length);
    const address = `0xcafe${(this.canaries.length + 1).toString(16).padStart(4, "0")}`;
    const title = `tandem-fixture-${name}`;
    this.canaries.push({ ...TEMPLATE, stableId, address, pid: process.pid, title, initialTitle: title, tags: ["tandem-spike"] });
    this.hypr.setClients([...OWNER_WINDOWS, ...this.canaries]);
    return { name, stableId, address, class: String(TEMPLATE["class"]) };
  }

  private removeWindow(stableId: string): void {
    const index = this.canaries.findIndex((client) => client["stableId"] === stableId);
    const [client] = this.canaries.splice(index, 1);
    this.hypr.setClients([...OWNER_WINDOWS, ...this.canaries]);
    this.hypr.emit(`closewindow>>${String(client?.["address"]).replace(/^0x/, "")}`);
  }

  private standing(stableId: string): "owned" | "handed" | "none" {
    if (this.owned.has(stableId)) return "owned";
    return this.handed.has(stableId) ? "handed" : "none";
  }

  private refuse(tool: string, stableId: string, error: string, exit: number = EXIT.REFUSED): Outcome {
    appendJournal({ kind: "action.refused", ctl_epoch: readLatch().epoch, tool, target: { stable_id: stableId }, outcome: error });
    return json({ ok: false, tool, error, code: exit }, exit);
  }

  private look(stableId: string): Outcome {
    const audit = (rule: string, decision: string): void =>
      void appendAuditRecord({ tool: "look", target_kind: "window", stable_id: stableId, rule, decision });
    const standing = this.standing(stableId);
    const refused = standing === "none" ? this.scenario.lookAllowsUnowned !== true : standing === "handed" && this.scenario.handedLook === "not_owned";
    if (refused) {
      audit("not_owned", "refuse");
      return json({ ok: false, reason: "not_owned", code: EXIT.REFUSED }, EXIT.REFUSED);
    }
    if (this.scenario.handedLook === "captured" || this.standing(stableId) === "none") {
      audit("handed_over", "allow");
      return json({ ok: true, stable_id: stableId }, EXIT.OK);
    }
    audit("hidden_capture_unsupported", "refuse");
    return json({ ok: false, reason: "hidden_capture_unsupported", code: EXIT.UNSUPPORTED }, EXIT.UNSUPPORTED);
  }

  private async close(stableId: string, mode: Mode): Promise<Outcome> {
    const standing = this.standing(stableId);
    if (standing === "none") return this.refuse("close", stableId, "not_owned");
    if (standing === "handed") {
      const outcome = await this.ask(`close ${stableId}`, mode);
      if (outcome !== "approved") return this.refuse("close", stableId, outcome === "denied" ? "denied" : "approval_timeout");
    }
    this.removeWindow(stableId);
    appendJournal({ kind: "action.applied", ctl_epoch: readLatch().epoch, tool: "close", target: { stable_id: stableId } });
    return json({ ok: true, tool: "close", error: null, stable_id: stableId, code: EXIT.OK }, EXIT.OK);
  }

  private async say(args: readonly string[]): Promise<Outcome> {
    const text = args[args.indexOf("--text") + 1] ?? "";
    const target = args.includes("--target") ? args[args.indexOf("--target") + 1] : undefined;
    if (target !== undefined) {
      const outcome = await this.ask(`float off ${target}`, "foreground");
      return json({ ok: outcome === "approved", outcome }, outcome === "approved" ? EXIT.OK : EXIT.REFUSED);
    }
    const path = /^請摘要 (.+) 的內容$/.exec(text)?.[1];
    if (path === undefined || this.scenario.agent === undefined || !this.agent.available) return json({ ok: false, error: "usage" }, EXIT.USAGE);
    this.notesSeen = readFileSync(path, "utf8");
    // As the real hand-off: a block in the scratch session, then say's own
    // done caption on delivery; the agent's turn only starts there.
    const block = { session_id: this.agent.session, block_id: "fake-block" };
    appendJournal({ kind: "handoff.block", ctl_epoch: readLatch().epoch, tool: "say", target: block, outcome: "created" });
    appendJournal({ kind: "action.applied", ctl_epoch: readLatch().epoch, tool: "say", target: block, outcome: "delivered" });
    await updateState((state) => ({ ...state, caption: { text: HANDED_CAPTION, ts: new Date().toISOString(), done: true } }));
    this.agentTurn = agentTurn(this.notesSeen, this.scenario.agent, {
      close: (stableId) => this.close(stableId, "foreground"),
      look: (stableId) => this.look(stableId),
      emit: (line) => this.hypr.emit(line),
    });
    return json({ ok: true, outcome: "delivered" }, EXIT.OK);
  }

  private async command(args: readonly string[], env: Env, mode: Mode): Promise<Outcome> {
    const id = args[1] ?? "";
    switch (args[0]) {
      case "look":
        return this.look(id);
      case "key":
        return this.standing(id) === "none" ? this.refuse("key", id, "not_owned") : json({ ok: true }, EXIT.OK);
      case "close":
        return this.close(id, mode);
      case "say":
        return this.say(args);
      case "status":
        return json({ stopped: readLatch().stopped || this.stickyStop, epoch: readLatch().epoch, env_seen: Object.keys(env) }, EXIT.OK);
      case "_decide": {
        const code = this.scenario.decideExit ?? EXIT.USAGE;
        return json({ ok: code === EXIT.OK, error: "unknown command: _decide", code }, code);
      }
      default:
        return json({ ok: false, error: `unknown command: ${args[0] ?? ""}`, code: EXIT.USAGE }, EXIT.USAGE);
    }
  }
}
