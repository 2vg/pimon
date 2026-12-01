// A stdio MCP server for test/e2e/mcp-servers.test.ts: `ping` answers `pong <pid> <DEMO_ENV>`.
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";

const server = new McpServer({ name: "demo-stdio", version: "1.0.0" });
server.registerTool("ping", { description: "Answers pong" }, async () => ({
  content: [{ type: "text", text: `pong ${process.pid} ${process.env.DEMO_ENV ?? ""}` }],
}));
await server.connect(new StdioServerTransport());
