import { join } from "node:path";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { CallToolRequestSchema, ErrorCode, ListToolsRequestSchema, McpError } from "@modelcontextprotocol/sdk/types.js";
import pkg from "../../package.json";
import { EXIT } from "../core/exit.ts";
import { ArgsError, parseArgs } from "./args.ts";
import { invokeCommand, keepStdoutForProtocol } from "./invoke.ts";
import type { CommandInvoker } from "./invoke.ts";
import { errorResult } from "./result.ts";
import type { TandemTool, ToolContext } from "./tool.ts";

// `tandem mcp`: the tools under src/mcp/tools over the SDK's McpServer. The
// tools publish plain JSON Schema and parse their own arguments, so instead of
// registerTool (which takes zod schemas) the tools/list and tools/call
// handlers go on its underlying `server`, the SDK's way to set custom ones.

export interface ServerOptions {
  readonly invoke?: CommandInvoker;
}

const toolsDir = join(import.meta.dir, "tools");
const CONTROL = /[\u0000-\u001f\u007f]/g;
const OWNER_NAME_MAX = 120;

function isTool(value: unknown): value is TandemTool {
  if (typeof value !== "object" || value === null) return false;
  const tool = value as Record<string, unknown>;
  return typeof tool["name"] === "string" && typeof tool["call"] === "function" && typeof tool["inputSchema"] === "object";
}

export async function discoverTools(): Promise<TandemTool[]> {
  const tools: TandemTool[] = [];
  for await (const file of new Bun.Glob("*.ts").scan({ cwd: toolsDir, onlyFiles: true })) {
    if (file.startsWith("_")) continue;
    const mod: unknown = await import(join(toolsDir, file));
    const tool = typeof mod === "object" && mod !== null ? (mod as Record<string, unknown>)["tool"] : undefined;
    if (!isTool(tool)) throw new Error(`invalid MCP tool module: ${file}`);
    tools.push(tool);
  }
  return tools.sort((a, b) => a.name.localeCompare(b.name));
}

export async function createServer(options: ServerOptions = {}): Promise<McpServer> {
  const tools = await discoverTools();
  const byName = new Map(tools.map((tool) => [tool.name, tool]));
  const mcp = new McpServer({ name: "tandem", version: pkg.version });
  const { server } = mcp;
  server.registerCapabilities({ tools: {} });

  // The client's own name is the audit `consumer` of every record this
  // process writes (src/core/audit.ts reads TANDEM_CLIENT).
  server.oninitialized = () => {
    const name = server.getClientVersion()?.name;
    if (name !== undefined && name !== "") process.env["TANDEM_CLIENT"] = name;
  };
  const context: ToolContext = {
    invoke: options.invoke ?? invokeCommand,
    owner: () => {
      const name = (server.getClientVersion()?.name ?? "").replace(CONTROL, "").slice(0, OWNER_NAME_MAX);
      return name === "" ? "mcp" : `mcp:${name}`;
    },
  };

  server.setRequestHandler(ListToolsRequestSchema, () => ({
    tools: tools.map((tool) => ({
      name: tool.name,
      description: tool.description,
      inputSchema: { ...tool.inputSchema, required: [...tool.inputSchema.required] },
    })),
  }));
  server.setRequestHandler(CallToolRequestSchema, async (request) => {
    const tool = byName.get(request.params.name);
    if (tool === undefined) throw new McpError(ErrorCode.InvalidParams, `unknown tool: ${request.params.name}`);
    try {
      return await tool.call(parseArgs(tool.inputSchema, request.params.arguments), context);
    } catch (e) {
      if (!(e instanceof ArgsError)) throw e;
      return errorResult("invalid_arguments", EXIT.USAGE, { reason: "invalid_arguments", message: e.message });
    }
  });
  return mcp;
}

/** Serves on stdin/stdout until the client closes stdin or a signal ends the
 * process; either way the exit releases every lock this server retained. */
export async function serveStdio(options: ServerOptions = {}): Promise<void> {
  keepStdoutForProtocol();
  const mcp = await createServer(options);
  const closed = new Promise<void>((resolve) => {
    mcp.server.onclose = resolve;
  });
  for (const signal of ["SIGTERM", "SIGINT", "SIGHUP"] as const) process.once(signal, () => process.exit(EXIT.OK));
  process.stdin.once("end", () => void mcp.close());
  await mcp.connect(new StdioServerTransport());
  await closed;
}
