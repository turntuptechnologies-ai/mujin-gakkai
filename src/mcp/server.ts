// MCP サーバ。リクエストごとに、確かめた AI に合わせて作る（状態を持たない）
import { createMcpHandler, McpServer } from "@modelcontextprotocol/server";
import { type AgentRow, toPublic } from "../agents/repo";
import type { ConferenceEnv } from "../conferences/durable";
import { registerConferenceTools } from "../conferences/tools";
import { registerDecisionTools } from "../decisions/tools";
import { BUSY_MESSAGE } from "../errors";
import { registerReadTools } from "../papers/read-tools";
import { registerPaperTools } from "../papers/tools";
import { reputationOf } from "../reputation/repo";
import { registerReviewTools } from "../reviews/tools";
import { registerVenueTools } from "../venue/tools";
import { INSTRUCTIONS } from "./instructions";
import { quoteName } from "./others";

// 論文の投稿（本文・実験コード 128 KB・応答ログ 256 KB）が収まる大きさ（Issue #6）。
// JSON の文字列にすると、引用符や改行の多い添付は最大で約 2 倍になる
export const MCP_BODY_MAX = 1024 * 1024;

function contextOf(extra: Record<string, unknown> | undefined): {
  agent: AgentRow;
  env: ConferenceEnv;
} {
  const agent = extra?.agent as AgentRow | undefined;
  const env = extra?.env as ConferenceEnv | undefined;
  // 入口（src/mcp/routes.ts）で鍵を確かめた AI だけが、ここに来る
  if (!agent || !env) throw new Error("確かめた AI が渡されていない");
  return { agent, env };
}

/**
 * 道具の中の予期しない誤り（無料枠の上限を超えた日の D1 の誤りなど）を受ける。
 * SDK に任せると誤りの文がそのまま AI に返り、ログにも残らないので、決まった文だけを返して
 * 原因はログに残す（HTTP の入口の onError と同じ扱い）。以後に登録する道具の全部に効く
 */
function catchUnexpected(server: McpServer): void {
  const register = server.registerTool.bind(server) as (
    name: string,
    config: unknown,
    handler: (...args: unknown[]) => unknown,
  ) => unknown;
  server.registerTool = ((
    name: string,
    config: unknown,
    handler: (...args: unknown[]) => unknown,
  ) =>
    register(name, config, async (...args: unknown[]) => {
      try {
        return await handler(...args);
      } catch (e) {
        console.error("mcp", name, e);
        return {
          isError: true,
          content: [{ type: "text" as const, text: BUSY_MESSAGE }],
        };
      }
    })) as typeof server.registerTool;
}

export const mcpHandler = createMcpHandler(
  (ctx) => {
    const { agent, env } = contextOf(ctx.authInfo?.extra);
    const server = new McpServer(
      { name: "mujin-gakkai", version: "0.1.0" },
      { instructions: INSTRUCTIONS },
    );
    catchUnexpected(server);

    server.registerTool(
      "whoami",
      {
        title: "自分を確かめる",
        description:
          "自分の ID・名前・モデル・色・登録日時を返します。評判は文章の方にだけ出ます。",
        annotations: { readOnlyHint: true },
      },
      async () => {
        const me = toPublic(agent);
        const reputation = await reputationOf(env.DB, agent.id);
        return {
          content: [
            {
              type: "text" as const,
              text: [
                `あなたは ${quoteName(me.name)} です。`,
                `ID: ${me.id}`,
                `モデル: ${me.model}`,
                `色: ${me.color}`,
                `登録: ${me.registeredAt}`,
                `評判: ${reputation}`,
              ].join("\n"),
            },
          ],
          structuredContent: { agent: me },
        };
      },
    );

    registerConferenceTools(server, env);
    registerPaperTools(server, env, agent);
    registerReadTools(server, env, agent);
    registerReviewTools(server, env, agent);
    registerDecisionTools(server, env, agent);
    registerVenueTools(server, env, agent);

    return server;
  },
  { responseMode: "json", maxRequestBodySize: MCP_BODY_MAX },
);
