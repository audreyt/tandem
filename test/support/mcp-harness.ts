import { afterEach, beforeEach } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { releaseRetainedLocks } from "../../src/core/lock.ts";
import type { CommandInvoker } from "../../src/mcp/invoke.ts";
import { createServer } from "../../src/mcp/server.ts";

// Shared by the MCP tests: a scratch state, runtime and config directory per
// test (speech off, so caption never calls omarchy-voice), MCP clients that
// are closed after each test, and the locks this process retained released.

export const REPO = join(import.meta.dir, "..", "..");
export const BIN_TANDEM = join(REPO, "bin", "tandem");
export const STUB_SERVER = ["bun", "run", join(REPO, "test", "support", "mcp-stub-server.ts")];

const SCOPED_ENV = ["TANDEM_RUNTIME_DIR", "TANDEM_STATE_DIR", "TANDEM_CONFIG", "TANDEM_CLIENT", "TANDEM_STUB_HIDDEN"];

export interface Sandbox {
  readonly base: string;
  readonly runtime: string;
  readonly state: string;
}

let sandbox: Sandbox = { base: "", runtime: "", state: "" };
const saved = new Map<string, string | undefined>();
const clients: Client[] = [];

export function useMcpSandbox(): () => Sandbox {
  beforeEach(() => {
    for (const key of SCOPED_ENV) saved.set(key, process.env[key]);
    const base = mkdtempSync(join(tmpdir(), "tandem-mcp-"));
    sandbox = { base, runtime: join(base, "runtime"), state: join(base, "state") };
    writeFileSync(join(base, "config.toml"), "[replies]\nspeak = false\n");
    process.env["TANDEM_RUNTIME_DIR"] = sandbox.runtime;
    process.env["TANDEM_STATE_DIR"] = sandbox.state;
    process.env["TANDEM_CONFIG"] = join(base, "config.toml");
    delete process.env["TANDEM_CLIENT"];
    delete process.env["TANDEM_STUB_HIDDEN"];
  });
  afterEach(async () => {
    for (const client of clients.splice(0)) await client.close();
    releaseRetainedLocks();
    for (const [key, value] of saved) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    rmSync(sandbox.base, { recursive: true, force: true });
  });
  return () => sandbox;
}

export async function inProcessClient(invoke: CommandInvoker, name = "mcp-test"): Promise<Client> {
  const server = await createServer({ invoke });
  const [serverSide, clientSide] = InMemoryTransport.createLinkedPair();
  await server.connect(serverSide);
  const client = new Client({ name, version: "1.0.0" });
  await client.connect(clientSide);
  clients.push(client);
  return client;
}

export function currentEnv(extra: Record<string, string> = {}): Record<string, string> {
  const env = Object.entries(process.env).filter((entry): entry is [string, string] => entry[1] !== undefined);
  return { ...Object.fromEntries(env), ...extra };
}

/** A client over real stdio to a child process; `close()` ends its stdin and
 * resolves once the child has exited. */
export async function processClient(argv: readonly string[], name = "mcp-process-test"): Promise<Client> {
  const [command = "", ...args] = argv;
  const client = new Client({ name, version: "1.0.0" });
  await client.connect(new StdioClientTransport({ command, args, env: currentEnv(), stderr: "inherit" }));
  clients.push(client);
  return client;
}

export interface Reply {
  readonly isError: boolean;
  readonly body: Record<string, unknown>;
  readonly content: readonly { readonly type: string; readonly text?: string; readonly data?: string; readonly mimeType?: string }[];
}

export async function call(client: Client, name: string, args: Record<string, unknown> = {}): Promise<Reply> {
  const result = await client.callTool({ name, arguments: args });
  return {
    isError: result.isError === true,
    body: (result.structuredContent ?? {}) as Record<string, unknown>,
    content: result.content as Reply["content"],
  };
}

export function scripted(exit: number, body: unknown, calls: string[][] = []): CommandInvoker {
  return (command, argv) => {
    calls.push([command, ...argv]);
    console.log(JSON.stringify(body));
    return Promise.resolve(exit);
  };
}
