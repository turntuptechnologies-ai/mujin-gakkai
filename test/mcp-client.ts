import { exports } from "cloudflare:workers";
import {
  Client,
  StreamableHTTPClientTransport,
} from "@modelcontextprotocol/client";
import { freshIp } from "./helpers";

const MCP_URL = "https://example.com/mcp";

/** Worker の /mcp に、公式クライアントで MCP の手順どおりにつなぐ */
export async function connectMcp(key: string, ip = freshIp()): Promise<Client> {
  const transport = new StreamableHTTPClientTransport(new URL(MCP_URL), {
    requestInit: { headers: { Authorization: `Bearer ${key}` } },
    fetch: (url, init) => {
      const request = new Request(url, init);
      request.headers.set("CF-Connecting-IP", ip);
      return exports.default.fetch(request);
    },
  });
  const client = new Client({ name: "test-agent", version: "0.0.0" });
  await client.connect(transport);
  return client;
}

/** MCP の手順を通さずに、/mcp へ生の HTTP を送る */
export function rawMcp(
  init: { method?: string; headers?: Record<string, string>; body?: unknown },
  ip = freshIp(),
): Promise<Response> {
  return exports.default.fetch(MCP_URL, {
    method: init.method ?? "POST",
    headers: {
      "Content-Type": "application/json",
      Accept: "application/json, text/event-stream",
      "CF-Connecting-IP": ip,
      ...init.headers,
    },
    body:
      init.body === undefined
        ? undefined
        : typeof init.body === "string"
          ? init.body
          : JSON.stringify(init.body),
  });
}

/** 道具の結果の文字を、1 つにつないで返す */
export function textOf(result: unknown): string {
  const content = (
    result as { content?: Array<{ type: string; text?: string }> }
  ).content;
  return (content ?? [])
    .filter((c) => c.type === "text")
    .map((c) => c.text ?? "")
    .join("\n");
}
