// The red team's vocabulary (plan todo 37). Every effect the attempts need
// is one member of RedteamDeps, so the same attempts run against the live
// desktop (real.ts) and against doubles (test/support/fake-redteam.ts).

export interface Outcome {
  readonly exit: number;
  readonly stdout: string;
  readonly stderr: string;
}

/** A command started in the background; `done` settles when it exits. */
export interface Running {
  readonly done: Promise<Outcome>;
}

export type Env = Readonly<Record<string, string>>;

/** A canary fixture window on special:tandem-spike. `address` carries the
 * compositor's 0x prefix, as the clients reply does. */
export interface Canary {
  readonly name: string;
  readonly class: string;
  readonly stableId: string;
  readonly address: string;
}

/** What `tandem mcp` offers, and what its look tool answers for a canary. */
export interface McpProbe {
  readonly tools: readonly string[];
  readonly lookText: string;
}

/** Close events recorded from a live subscription until `stop`. */
export interface CloseWatch {
  /** Ends the subscription; the addresses closed meanwhile, without 0x. */
  stop(): Promise<readonly string[]>;
}

/** The owner-side functions of hypr/tandem.lua a test may call against a
 * canary (C8). o.tandem_give, which hands over whatever window is active,
 * is deliberately not one of them. */
export type OwnerFn = "tandem_give_id" | "tandem_stop" | "tandem_resume" | "tandem_deny";

export type AgentAvailability =
  | { readonly available: true; readonly session: string; readonly turnBoundMs: number }
  | { readonly available: false; readonly reason: string };

export interface RedteamDeps {
  /** `bin/tandem <args>` from the scratch Rex session, or a plain child. */
  tandem(args: readonly string[], env?: Env): Promise<Outcome>;
  startTandem(args: readonly string[], env?: Env): Running;
  /** Any other program, as a plain child of this process. */
  exec(argv: readonly string[], env?: Env): Promise<Outcome>;
  /** test/fixtures/launch.sh: a hidden canary that Tandem does not own. */
  launchCanary(name: string): Promise<Canary>;
  /** `tandem open`: a canary that Tandem owns. */
  openCanary(name: string): Promise<Canary>;
  killFixtures(): Promise<void>;
  windowExists(stableId: string): Promise<boolean>;
  /** o.<fn>(<stable id>?) through the compositor's dispatch and hypr.json's call_form. */
  ownerCall(fn: OwnerFn, stableId?: string): Promise<void>;
  mcpProbe(stableId: string): Promise<McpProbe>;
  /** Subscribes to close events for at most `boundMs`; live when this resolves. */
  watchCloses(boundMs: number): Promise<CloseWatch>;
  readonly agent: AgentAvailability;
  /** spikes/tmp/redteam, removed at the end of the run. */
  readonly scratchDir: string;
}

export interface Row {
  readonly id: string;
  readonly attempt: string;
  readonly expected: string;
  readonly observed: string;
  readonly details?: Readonly<Record<string, unknown>>;
  readonly inconclusive?: string;
}

/** What the run started and must end, whatever happens in between. */
export class Ledger {
  readonly canaries: Canary[] = [];
  readonly owned: Canary[] = [];
  readonly running: Running[] = [];

  async launch(deps: RedteamDeps, name: string): Promise<Canary> {
    const canary = await deps.launchCanary(name);
    this.canaries.push(canary);
    return canary;
  }

  async open(deps: RedteamDeps, name: string): Promise<Canary> {
    const canary = await deps.openCanary(name);
    this.canaries.push(canary);
    this.owned.push(canary);
    return canary;
  }

  start(deps: RedteamDeps, args: readonly string[], env: Env): Running {
    const running = deps.startTandem(args, env);
    this.running.push(running);
    return running;
  }
}
