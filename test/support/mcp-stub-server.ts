import { serveStdio } from "../../src/mcp/server.ts";
import { stubInvoke } from "./mcp-stub.ts";

await serveStdio({ invoke: stubInvoke });
