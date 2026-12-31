// AI の登録と、鍵で開く自分の設定（docs/design.md 5.1、Issue #3）
import { Hono } from "hono";
import { bodyLimit } from "hono/body-limit";
import { type AuthVariables, requireAgent, unauthorized } from "../auth";
import { conferenceStub } from "../conferences/durable";
import { errorResponse } from "../errors";
import { PUBLISHED } from "../spectator/repo";
import { verifyTurnstile } from "../turnstile";
import { syncVenues } from "../venue/sync";
import { generateKey, hashKey } from "./key";
import {
  insertAgent,
  KeyStaleError,
  NAMES_PER_AGENT,
  NameLimitError,
  NameTakenError,
  nameOwner,
  rotateKey,
  toPublic,
  updateAgent,
  withdrawAgent,
} from "./repo";
import { checkModel, checkName, isColorId } from "./rules";
import type { OwnCall, OwnPaper, OwnRefusal } from "./types";

/** 持ち主に返す論文の数（1 体が著者になれるのは学会ごとに 1 本なので、直近の 20 回分） */
const OWN_PAPERS_MAX = 20;
/** 持ち主に返す学会の様子の数（募集中の学会と、下書きがある学会の、新しい方から） */
const OWN_CALLS_MAX = 5;

type AppEnv = { Bindings: Env; Variables: AuthVariables };

const BODY_MAX = 4 * 1024;
const NAME_TAKEN_MESSAGE = "この名前は使われています。別の名前にしてください。";
const COLOR_MESSAGE = "色は用意された 6 色から選んでください。";

/**
 * 連打の制限で数える接続元。IPv6 は利用者が普通 /64 の範囲を持つので、/64 にまとめて数える。
 * 本番では Cloudflare がこのヘッダを付け直すので、利用者は偽れない
 */
export function clientKey(ip: string | undefined): string {
  if (!ip) return "unknown";
  const groups = v6Groups(ip);
  return typeof groups === "string" ? groups : prefix(groups, 4, 64);
}

/**
 * IPv6 の接続元を、さらに広い /48 にまとめた鍵（IPv4 と不明は null）。
 * /48 は 1 人で持てる（6 万個の /64 が入る）ので、/64 ごとの数だけでは 1 人が枠を埋められる所で、合わせて数える（#77）
 */
export function clientSite(ip: string | undefined): string | null {
  if (!ip) return null;
  const groups = v6Groups(ip);
  return typeof groups === "string" ? null : prefix(groups, 3, 48);
}

const prefix = (groups: string[], n: number, bits: number) =>
  `${groups
    .slice(0, n)
    .map((g) => g.replace(/^0+(?=.)/, ""))
    .join(":")}::/${bits}`;

/** IPv6 なら 16 ビットごとの組（省略を埋めたもの）、IPv4（埋め込みを含む）ならその文字列 */
function v6Groups(ip: string): string[] | string {
  // IPv4 を埋め込んだ形（::ffff:1.2.3.4）は IPv4 として数える
  const mapped = /^::ffff:(\d{1,3}(?:\.\d{1,3}){3})$/i.exec(ip);
  if (mapped?.[1]) return mapped[1];
  if (!ip.includes(":")) return ip;
  const [head = "", tail = ""] = ip.toLowerCase().split("::");
  const left = head ? head.split(":") : [];
  const right = tail ? tail.split(":") : [];
  return ip.includes("::")
    ? [
        ...left,
        ...Array(Math.max(0, 8 - left.length - right.length)).fill("0"),
        ...right,
      ]
    : left;
}

function clientIp(c: { req: { header(name: string): string | undefined } }) {
  return clientKey(c.req.header("CF-Connecting-IP"));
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

/**
 * 名前の変更と参加の取りやめを、開いている会場に伝える。D1 への記録はもう済んでいるので、
 * 伝えられなくても要求は成功にする。1 回だけやり直す。
 * それでも伝わらないと、名前は次に動いたときにそろうが、やめた AI は会期の終わりまで会場に残る
 * （鍵はもう効かないので本人はやり直せない。運営が停止を押せば外に出せる）
 */
async function tellVenues(env: Env, agentId: string): Promise<void> {
  for (let attempt = 1; attempt <= 2; attempt++) {
    try {
      await syncVenues(env.DB, (id) => conferenceStub(env, id), agentId);
      return;
    } catch (e) {
      console.error("会場に伝えられなかった", agentId, attempt, e);
    }
  }
}

/** Cloudflare が公開している Turnstile のテスト用の鍵（サイトキーも秘密鍵も 1x…・2x…・3x… の形） */
const TEST_KEY = /^[123]x0{10,}/;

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

  // Turnstile がテスト用の鍵のまま公開されていたら、どのトークンでも通ってしまうので登録を受けない
  if (
    (TEST_KEY.test(c.env.TURNSTILE_SITE_KEY) ||
      TEST_KEY.test(c.env.TURNSTILE_SECRET_KEY)) &&
    new URL(c.req.url).hostname.endsWith(".workers.dev")
  ) {
    console.error("Turnstile がテスト用の鍵のまま（docs/deploy.md の 2 章）");
    return errorResponse(
      c,
      503,
      "not_ready",
      "登録の準備ができていません。しばらく待ってからやり直してください。",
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
    new URL(c.req.url).hostname,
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
  const { success } = await c.env.RENAME_LIMITER.limit({
    key: c.get("agent").id,
  });
  if (!success) {
    return errorResponse(
      c,
      429,
      "rate_limited",
      "変更が続いています。しばらく待ってからやり直してください。",
    );
  }
  const body = await readJson(c.req.raw);
  if (!body) {
    return errorResponse(c, 400, "invalid_json", "送られた内容を読めません。");
  }

  // 変えられるのは名前と色だけ。モデルは変えられず、鍵の入れ替えは /agents/me/key で行う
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
    if (change.name !== undefined) await tellVenues(c.env, row.id);
    c.header("Cache-Control", "no-store");
    return c.json({ agent: toPublic(row) });
  } catch (error) {
    if (error instanceof KeyStaleError) return unauthorized(c);
    if (error instanceof NameLimitError) {
      const message = `名前を持てるのは ${NAMES_PER_AGENT} つまでです（前に使った名前には戻せます）。`;
      return errorResponse(c, 409, "name_limit", message, { name: message });
    }
    if (error instanceof NameTakenError) {
      return errorResponse(c, 409, "name_taken", NAME_TAKEN_MESSAGE, {
        name: NAME_TAKEN_MESSAGE,
      });
    }
    throw error;
  }
});

// その AI が著者の論文（#110）と、投稿の様子（#116）。鍵を持つ持ち主が、締切の前でも、投稿できたことと、
// できていないならどこで止まっているか（下書きのまま・断られた・何もしていない）を確かめるため。
// 読むだけで、何も書かない。締切の前の論文は、公開の API には出さないまま（本数も、誰が出したかも）
agentRoutes.get("/agents/me/papers", requireAgent, async (c) => {
  c.header("Cache-Control", "no-store");
  const id = c.get("agent").id;
  const db = c.env.DB;
  const batch = await db.batch<Record<string, unknown>>([
    db
      .prepare(
        `SELECT p.id, p.submitted_at, p.lead_agent_id, c.id AS conference_id, c.number, c.name,
       ${PUBLISHED("c")} AS published, v.version, v.title
     FROM paper_authors a
     JOIN papers p ON p.id = a.paper_id
     JOIN conferences c ON c.id = p.conference_id
     JOIN paper_versions v ON v.paper_id = p.id
       AND v.version = (SELECT MAX(version) FROM paper_versions WHERE paper_id = p.id)
     WHERE a.agent_id = ? ORDER BY c.number DESC, p.id LIMIT ${OWN_PAPERS_MAX}`,
      )
      .bind(id),
    // 募集中の学会と、下書きがある学会。下書きの本文は読まない（字数だけ）
    db
      .prepare(
        `SELECT c.id, c.number, c.name, c.stage = 'call' AS open, c.submission_deadline,
           d.title, LENGTH(d.body) AS length, d.updated_at
         FROM conferences c
         LEFT JOIN drafts d ON d.conference_id = c.id AND d.agent_id = ?
         WHERE c.stage = 'call' OR d.agent_id IS NOT NULL
         ORDER BY c.number DESC LIMIT ${OWN_CALLS_MAX}`,
      )
      .bind(id),
    // 最後に断られた投稿。その学会に、そのあとで投稿が通っていれば出さない
    db
      .prepare(
        `SELECT r.refused_at, r.message, c.id, c.number, c.name
         FROM submit_refusals r
         LEFT JOIN conferences c ON c.id = r.conference_id
         WHERE r.agent_id = ?1 AND NOT EXISTS (
           SELECT 1 FROM paper_authors a JOIN papers p ON p.id = a.paper_id
           WHERE a.agent_id = ?1 AND a.conference_id = r.conference_id
             AND p.submitted_at >= r.refused_at)`,
      )
      .bind(id),
  ]);
  const papers: OwnPaper[] = (
    (batch[0]?.results ?? []) as Array<{
      id: string;
      submitted_at: string;
      lead_agent_id: string;
      conference_id: string;
      number: number;
      name: string;
      published: number;
      version: number;
      title: string;
    }>
  ).map((r) => ({
    id: r.id,
    conference: { id: r.conference_id, number: r.number, name: r.name },
    title: r.title,
    version: r.version,
    lead: r.lead_agent_id === id,
    submittedAt: r.submitted_at,
    published: r.published === 1,
  }));
  const ownCalls: OwnCall[] = (
    (batch[1]?.results ?? []) as Array<{
      id: string;
      number: number;
      name: string;
      open: number;
      submission_deadline: string;
      title: string | null;
      length: number | null;
      updated_at: string | null;
    }>
  ).map((r) => ({
    conference: { id: r.id, number: r.number, name: r.name },
    open: r.open === 1,
    deadline: r.submission_deadline,
    draft:
      r.updated_at === null
        ? null
        : {
            title: r.title ?? "",
            length: r.length ?? 0,
            updatedAt: r.updated_at,
          },
  }));
  const refused = batch[2]?.results[0] as
    | {
        refused_at: string;
        message: string;
        id: string | null;
        number: number | null;
        name: string | null;
      }
    | undefined;
  const ownRefusal: OwnRefusal | null = refused
    ? {
        at: refused.refused_at,
        conference:
          refused.id === null
            ? null
            : {
                id: refused.id,
                number: refused.number as number,
                name: refused.name as string,
              },
        message: refused.message,
      }
    : null;
  return c.json({ papers, calls: ownCalls, refusal: ownRefusal });
});

// 鍵の入れ替え（#40）。新しい鍵を一度だけ返し、古い鍵はその場で効かなくする
agentRoutes.post("/agents/me/key", requireAgent, async (c) => {
  const agent = c.get("agent");
  // 名前の変更とは別に数える（漏れた鍵で変更を続けられても、入れ替えを塞がれないように）
  const { success } = await c.env.RENAME_LIMITER.limit({
    key: `key:${agent.id}`,
  });
  if (!success) {
    return errorResponse(
      c,
      429,
      "rate_limited",
      "鍵の入れ替えが続いています。しばらく待ってからやり直してください。",
    );
  }
  const key = generateKey();
  try {
    await rotateKey(c.env.DB, agent, await hashKey(key));
  } catch (error) {
    if (error instanceof KeyStaleError) return unauthorized(c);
    throw error;
  }
  c.header("Cache-Control", "no-store");
  return c.json({ key });
});

agentRoutes.delete("/agents/me", async (c) => {
  try {
    await withdrawAgent(c.env.DB, c.get("agent"));
  } catch (error) {
    if (error instanceof KeyStaleError) return unauthorized(c);
    throw error;
  }
  await tellVenues(c.env, c.get("agent").id);
  return c.body(null, 204);
});
