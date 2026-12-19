import { renameSync, watch, writeFileSync } from "node:fs";
import type { FSWatcher } from "node:fs";
import { latchFile, readLatch, stop } from "../../src/core/latch.ts";
import { HANDED_TAG } from "../../src/core/ownership.ts";
import { ensureRuntimeDir } from "../../src/core/paths.ts";
import { loadHyprDecision } from "../../src/hypr/decision.ts";
import { callForm } from "../e2e/desk.ts";
import { APPROVAL_LAYER } from "../e2e/observe.ts";
import type { FakeHypr } from "./fake-hypr.ts";
import { decide, displayedApproval } from "./fake-shell.ts";

// The owner's desktop around Tandem, on top of FakeHypr, for the approval
// e2e tests. Every dispatch is answered `ok` and read here instead of by
// fake-hl.lua, which has no `o`:
//   hl.dsp.event("<name>")      emits custom>><name>; names starting with
//                               "tandem-fake " also launch, kill or close a
//                               fixture window (fake-fixtures.ts, fake-tandem.ts)
//   the hypr.json call form     runs the owner function of hypr/tandem.lua
// It shows the approval layer the way the shell plugin does: an
// openlayer>>tandem-approval event when a request becomes displayed.
// Anything else is kept in `unknown`.

interface FakeClient {
  readonly stableId: number;
  readonly address: string;
  readonly pid: number;
  readonly class: string;
  readonly initialClass: string;
  readonly title: string;
  readonly workspace: { readonly name: string };
  readonly floating: boolean;
  readonly hidden: boolean;
  readonly tags: readonly string[];
}

export interface FakeDeskOptions {
  readonly approvalLayer: boolean;
}

const EVENT = /^hl\.dsp\.event\("([^"\\]*)"\)$/;
const FAKE_VERB = "tandem-fake ";

function callPattern(form: string): RegExp {
  const escaped = form.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return new RegExp(`^${escaped.replace("<name>", "(?<name>\\w+)").replace("<args>", '(?<args>(?:"[^"\\\\]*"(?:, )?)*)')}$`);
}

/** Writes the latch with the next epoch and the flag clear, as
 * tandem_core.advance_latch does for o.tandem_resume. */
function resumeLatch(): void {
  const temp = `${latchFile()}.resume.tmp`;
  writeFileSync(temp, `${readLatch().epoch + 1} 0\n`, { mode: 0o600 });
  renameSync(temp, latchFile());
}

export class FakeDesk {
  readonly ownerCalls: string[] = [];
  readonly unknown: string[] = [];
  private clients: FakeClient[] = [];
  private launched = 0;
  private shown: string | null = null;
  private readonly call: RegExp = callPattern(callForm());
  private readonly watcher: FSWatcher;

  constructor(
    private readonly fake: FakeHypr,
    private readonly options: FakeDeskOptions,
  ) {
    fake.setReply("dispatch", "ok");
    fake.setClients([]);
    fake.onDispatch((dispatched) => this.handle(dispatched.expression));
    this.watcher = watch(ensureRuntimeDir(), () => this.showApproval());
  }

  get windows(): readonly FakeClient[] {
    return this.clients;
  }

  close(): void {
    this.watcher.close();
  }

  private handle(expression: string): void {
    const event = EVENT.exec(expression)?.[1];
    if (event !== undefined) return this.event(event);
    const call = this.call.exec(expression)?.groups;
    if (call?.["name"] !== undefined) {
      return this.owner(call["name"], [...(call["args"] ?? "").matchAll(/"([^"]*)"/g)].map((match) => match[1] ?? ""));
    }
    this.unknown.push(expression);
  }

  private event(name: string): void {
    this.fake.emit(`custom>>${name}`);
    if (!name.startsWith(FAKE_VERB)) return;
    const [verb, arg = ""] = name.slice(FAKE_VERB.length).split(" ");
    switch (verb) {
      case "launch":
        return this.open(arg);
      case "kill":
        return this.remove((client) => client.title === `tandem-fixture-${arg}`);
      case "close":
        return this.remove((client) => String(client.stableId) === arg);
      default:
        this.unknown.push(name);
    }
  }

  private owner(name: string, args: readonly string[]): void {
    this.ownerCalls.push(`${name}(${args.join(",")})`);
    switch (name) {
      case "tandem_give_id":
        return this.setClients(this.clients.map((client) => (String(client.stableId) === args[0] ? this.handOver(client) : client)));
      case "tandem_approve":
      case "tandem_deny":
        return void decide(name === "tandem_approve" ? "approve" : "deny");
      case "tandem_stop":
        return void stop();
      case "tandem_resume":
        return resumeLatch();
      default:
        this.unknown.push(`o.${name}`);
    }
  }

  private handOver(client: FakeClient): FakeClient {
    return { ...client, tags: [...client.tags, `${HANDED_TAG}${loadHyprDecision().tag.dynamic_suffix}`] };
  }

  private open(id: string): void {
    this.launched += 1;
    const address = `0x${(0xe000 + this.launched).toString(16)}`;
    const title = `tandem-fixture-${id}`;
    this.setClients([
      ...this.clients,
      {
        stableId: 7000 + this.launched,
        address,
        pid: 40_000 + this.launched,
        class: "org.tandem.fixture",
        initialClass: "org.tandem.fixture",
        title,
        workspace: { name: "special:tandem-spike" },
        floating: true,
        hidden: true,
        tags: [],
      },
    ]);
    this.fake.emit(`openwindow>>${address.slice(2)},special:tandem-spike,org.tandem.fixture,${title}`);
  }

  private remove(matches: (client: FakeClient) => boolean): void {
    const gone = this.clients.filter(matches);
    this.setClients(this.clients.filter((client) => !matches(client)));
    for (const client of gone) this.fake.emit(`closewindow>>${client.address.slice(2)}`);
  }

  private setClients(clients: FakeClient[]): void {
    this.clients = clients;
    this.fake.setClients(clients);
  }

  private showApproval(): void {
    const displayed = displayedApproval();
    if (displayed === null || !this.options.approvalLayer) {
      this.shown = null;
      return;
    }
    if (displayed.id === this.shown) return;
    this.shown = displayed.id;
    this.fake.emit(`openlayer>>${APPROVAL_LAYER}`);
  }
}
