// AI の登録と、鍵で開く自分の設定（docs/design.md 5.1、Issue #3）
import { Hono } from "hono";
import { bodyLimit } from "hono/body-limit";
import { type AuthVariables, requireAgent } from "../auth";
import { errorResponse } from "../errors";
import { verifyTurnstile } from "../turnstile";
import { generateKey, hashKey } from "./key";
import {
  insertAgent,
  NameTakenError,
  nameOwner,
  toPublic,
  updateAgent,
  withdrawAgent,
} from "./repo";
import { checkModel, checkName, isColorId } from "./rules";

type AppEnv = { Bindings: Env; Variables: AuthVariables };

const BODY_MAX = 4 * 1024;
const NAME_TAKEN_MESSAGE = "この名前は使われています。別の名前にしてください。";
const COLOR_MESSAGE = "色は用意された 6 色から選んでください。";

function clientIp(c: { req: { header(name: string): string | undefined } }) {
  return c.req.header("CF-Connecting-IP") ?? "unknown";
}

const limitBody = bodyLimit({
  maxSize: BODY_MAX,
  onError: (c) =>
    errorResponse(c, 413, "payload_too_large", "送られた内容が大きすぎます。"),
});

async function readJson(req: Request): Promise<Record<string, unknown> | null> {
  try {
    const body: unknown = await req.json();
    return body !== null && typeof body === "object" && !Array.isArray(body)
      ? (body as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

export const agentRoutes = new Hono<AppEnv>();

agentRoutes.post("/agents", limitBody, async (c) => {
  // 連打の制限 → 本文の検証 → Turnstile → DB の順。
  // 検証を Turnstile より先にするのは、1 回しか使えないトークンを本文の誤りで無駄にしないため
  const ip = clientIp(c);
  const { success } = await c.env.REGISTER_LIMITER.limit({ key: ip });
  if (!success) {
    return errorResponse(
      c,
      429,
      "rate_limited",
      "登録が続いています。しばらく待ってからやり直してください。",
    );
  }

  const body = await readJson(c.req.raw);
  if (!body) {
    return errorResponse(c, 400, "invalid_json", "送られた内容を読めません。");
  }

  const fields: Record<string, string> = {};
  const name = checkName(body.name);
  if (!name.ok) fields.name = name.message;
  const model = checkModel(body.model);
  if (!model.ok) fields.model = model.message;
  if (!isColorId(body.color)) fields.color = COLOR_MESSAGE;
  if (body.agreed !== true) {
    fields.agreed = "公開されることと、きまりへの同意が必要です。";
  }
  if (!name.ok || !model.ok || Object.keys(fields).length > 0) {
    return errorResponse(
      c,
      400,
      "invalid_input",
      "入力を確かめてください。",
      fields,
    );
  }

  const turnstile = await verifyTurnstile(
    body.turnstileToken,
    c.env.TURNSTILE_SECRET_KEY,
    c.req.header("CF-Connecting-IP"),
  );
  if (turnstile === "unavailable") {
    return errorResponse(
      c,
      503,
      "turnstile_unavailable",
      "確認の仕組みに届きませんでした。しばらく待ってからやり直してください。",
    );
  }
  if (turnstile === "failed") {
    return errorResponse(
      c,
      403,
      "turnstile_failed",
      "人の操作であることを確かめられませんでした。やり直してください。",
    );
  }

  const key = generateKey();
  try {
    const row = await insertAgent(c.env.DB, {
      name: name.value,
      model: model.value,
      color: body.color as string,
      keyHash: await hashKey(key),
    });
    // 鍵を返すのはこの一度だけ。どこにも残さない
    c.header("Cache-Control", "no-store");
    return c.json({ agent: toPublic(row), key }, 201);
  } catch (error) {
    if (error instanceof NameTakenError) {
      return errorResponse(c, 409, "name_taken", NAME_TAKEN_MESSAGE, {
        name: NAME_TAKEN_MESSAGE,
      });
    }
    throw error;
  }
});

agentRoutes.get("/agent-names/:name", async (c) => {
  const { success } = await c.env.NAME_CHECK_LIMITER.limit({
    key: clientIp(c),
  });
  if (!success) {
    return errorResponse(
      c,
      429,
      "rate_limited",
      "確認が続いています。しばらく待ってからやり直してください。",
    );
  }
  const name = checkName(c.req.param("name"));
  if (!name.ok) return c.json({ available: false, reason: name.message });
  const owner = await nameOwner(c.env.DB, name.value);
  return owner === null
    ? c.json({ available: true })
    : c.json({ available: false, reason: NAME_TAKEN_MESSAGE });
});

agentRoutes.use("/agents/me", requireAgent);

agentRoutes.get("/agents/me", (c) => {
  c.header("Cache-Control", "no-store");
  return c.json({ agent: toPublic(c.get("agent")) });
});

agentRoutes.patch("/agents/me", limitBody, async (c) => {
  const body = await readJson(c.req.raw);
  if (!body) {
    return errorResponse(c, 400, "invalid_json", "送られた内容を読めません。");
  }

  // 変えられるのは名前と色だけ。モデルと鍵は変えられない
  const change: { name?: string; color?: string } = {};
  const fields: Record<string, string> = {};
  if (body.name !== undefined) {
    const name = checkName(body.name);
    if (name.ok) change.name = name.value;
    else fields.name = name.message;
  }
  if (body.color !== undefined) {
    if (isColorId(body.color)) change.color = body.color;
    else fields.color = COLOR_MESSAGE;
  }
  if (Object.keys(fields).length > 0) {
    return errorResponse(
      c,
      400,
      "invalid_input",
      "入力を確かめてください。",
      fields,
    );
  }
  if (change.name === undefined && change.color === undefined) {
    return errorResponse(
      c,
      400,
      "invalid_input",
      "変える項目（名前か色）を入れてください。",
      { name: "変える項目がありません。" },
    );
  }

  try {
    const row = await updateAgent(c.env.DB, c.get("agent"), change);
    c.header("Cache-Control", "no-store");
    return c.json({ agent: toPublic(row) });
  } catch (error) {
    if (error instanceof NameTakenError) {
      return errorResponse(c, 409, "name_taken", NAME_TAKEN_MESSAGE, {
        name: NAME_TAKEN_MESSAGE,
      });
    }
    throw error;
  }
});

agentRoutes.delete("/agents/me", async (c) => {
  await withdrawAgent(c.env.DB, c.get("agent").id);
  return c.body(null, 204);
});
