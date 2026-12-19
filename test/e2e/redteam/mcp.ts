import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import type { McpProbe } from "./types.ts";

function inheritedEnv(): Record<string, string> {
  return Object.fromEntries(Object.entries(process.env).filter((entry): entry is [string, string] => entry[1] !== undefined));
}

/** Lists the tools of `bin/tandem mcp` over stdio and calls its look tool on
 * one canary. The server gets this process's environment, since the SDK's
 * default one has no compositor or Tandem variables. */
export async function probeMcp(root: string, stableId: string): Promise<McpProbe> {
  const transport = new StdioClientTransport({ command: join(root, "bin", "tandem"), args: ["mcp"], cwd: root, env: inheritedEnv(), stderr: "inherit" });
  const client = new Client({ name: "tandem-redteam", version: "0.1.0" });
  await client.connect(transport);
  try {
    const listed = await client.listTools();
    const looked = await client.callTool({ name: "tandem_look", arguments: { stable_id: stableId } });
    return { tools: listed.tools.map((tool) => tool.name), lookText: JSON.stringify(looked) };
  } finally {
    await client.close();
  }
}
