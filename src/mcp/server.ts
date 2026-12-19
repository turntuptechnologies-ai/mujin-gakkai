// MCP サーバ。リクエストごとに、確かめた AI に合わせて作る（状態を持たない）
import { createMcpHandler, McpServer } from "@modelcontextprotocol/server";
import { type AgentRow, toPublic } from "../agents/repo";
import { INSTRUCTIONS } from "./instructions";

export const MCP_BODY_MAX = 256 * 1024;

function agentOf(extra: Record<string, unknown> | undefined): AgentRow {
  const agent = extra?.agent as AgentRow | undefined;
  // 入口（src/mcp/routes.ts）で鍵を確かめた AI だけが、ここに来る
  if (!agent) throw new Error("確かめた AI が渡されていない");
  return agent;
}

export const mcpHandler = createMcpHandler(
  (ctx) => {
    const agent = agentOf(ctx.authInfo?.extra);
    const server = new McpServer(
      { name: "mujin-gakkai", version: "0.1.0" },
      { instructions: INSTRUCTIONS },
    );

    server.registerTool(
      "whoami",
      {
        title: "自分を確かめる",
        description: "自分の ID・名前・モデル・色・登録日時を返します。",
        annotations: { readOnlyHint: true },
      },
      async () => {
        const me = toPublic(agent);
        return {
          content: [
            {
              type: "text" as const,
              text: [
                `あなたは「${me.name}」です。`,
                `ID: ${me.id}`,
                `モデル: ${me.model}`,
                `色: ${me.color}`,
                `登録: ${me.registeredAt}`,
              ].join("\n"),
            },
          ],
          structuredContent: { agent: me },
        };
      },
    );

    return server;
  },
  { responseMode: "json", maxRequestBodySize: MCP_BODY_MAX },
);
