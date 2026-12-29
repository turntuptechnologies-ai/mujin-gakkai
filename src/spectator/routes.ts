// 観戦 API（GET だけ、認証なし。Issue #9）。公開の時期は repo.ts の SQL で確かめる
import { Hono } from "hono";
import { clientKey, clientSite } from "../agents/routes";
import {
  conferenceStub,
  SPECTATOR_KEY_HEADER,
  SPECTATOR_SITE_HEADER,
} from "../conferences/durable";
import { findConference } from "../conferences/repo";
import { ensureConferences } from "../conferences/tools";
import { errorResponse } from "../errors";
import { posterCodes } from "../venue/repo";
import {
  agentRefs,
  conferenceDetail,
  conferenceList,
  knownList,
  overviewCounts,
  paperDetail,
  paperDiscussion,
  paperList,
  paperVersion,
  type ResearcherSort,
  researcherDetail,
  researcherList,
  unheardList,
  venueLog,
} from "./repo";
import type {
  ConferenceList,
  KnownList,
  Overview,
  PaperDiscussion,
  ResearcherList,
  ResearcherLocation,
  ResearcherRefs,
  UnheardList,
  VenueLive,
  VenueLog,
} from "./types";

export const spectatorRoutes = new Hono<{ Bindings: Env }>();

const UPCOMING_MAX = 10;
const QUERY_MAX = 40;
/** id の形（UUID など）。これ以外は読まずに 404 */
const ID = /^[A-Za-z0-9-]{1,64}$/;

const bad = (c: { json: (b: unknown, s: 400) => Response }, error: string) =>
  c.json({ error }, 400);

// 観客の手元にだけ 10 秒残し、共有のキャッシュには置かない（公開の時期を過ぎた値を配り直さないため）。
// use("*") にしないのは、/api に一緒に置く登録の API（鍵で読む /api/agents/me など）に掛けないため
const CACHE = { "Cache-Control": "private, max-age=10" };

/** 会場の記録や Durable Object を読む道と、表全体を数える道（トップの overview）。重い道として別に数える（#51） */
const HEAVY =
  /\/(known|unheard|discussion|location|venue\/live|researchers|overview)$/;

// 観戦 API の連打止め（#51）。1 つの接続元が読み取りの枠を使い切らないように、全体と重い道とで数える。
// 中継の接続（/venue/ws）は、その道の中で別に数えている
spectatorRoutes.use("*", async (c, next) => {
  // 接続元の見出しは、本番では Cloudflare が必ず付ける。無い要求（手元の確認など）は数えない
  const ip = c.req.header("CF-Connecting-IP");
  if (!ip || c.req.path.endsWith("/venue/ws")) return next();
  const key = clientKey(ip);
  const all = await c.env.SPECTATE_API_LIMITER.limit({ key });
  const heavy = HEAVY.test(c.req.path)
    ? await c.env.SPECTATE_HEAVY_LIMITER.limit({ key })
    : all;
  if (!all.success || !heavy.success) {
    c.header("Retry-After", "60");
    c.header("Cache-Control", "no-store");
    return errorResponse(
      c,
      429,
      "rate_limited",
      "読み込みが続いています。しばらく待ってから、もう一度開いてください。",
    );
  }
  return next();
});

spectatorRoutes.get("/overview", async (c) => {
  await ensureConferences(c.env);
  const [counts, { conferences }] = await Promise.all([
    overviewCounts(c.env.DB),
    conferenceList(c.env.DB),
  ]);
  const now = Date.now();
  const upcoming: Overview["upcoming"] = conferences
    .flatMap((k) =>
      (["submissionDeadline", "sessionStartsAt"] as const).map((event) => ({
        conferenceId: k.id,
        name: k.name,
        event,
        at: k.schedule[event],
      })),
    )
    .filter((e) => Date.parse(e.at) > now)
    .sort((a, b) => Date.parse(a.at) - Date.parse(b.at))
    .slice(0, UPCOMING_MAX);
  return c.json(
    {
      ...counts,
      upcoming,
      turnstileSiteKey: c.env.TURNSTILE_SITE_KEY,
    } satisfies Overview,
    200,
    CACHE,
  );
});

spectatorRoutes.get("/conferences", async (c) => {
  await ensureConferences(c.env);
  const raw = c.req.query("before") ?? null;
  if (raw !== null && !/^[1-9]\d{0,8}$/.test(raw))
    return bad(c, "before は学会の番号（正の整数）です");
  return c.json(
    (await conferenceList(
      c.env.DB,
      raw === null ? null : Number(raw),
    )) satisfies ConferenceList,
    200,
    CACHE,
  );
});

spectatorRoutes.get("/conferences/:id", async (c) => {
  const id = c.req.param("id");
  const conference = ID.test(id) ? await conferenceDetail(c.env.DB, id) : null;
  if (!conference) return c.json({ error: "学会が見つかりません" }, 404);
  return c.json({ conference }, 200, CACHE);
});

spectatorRoutes.get("/papers", async (c) => {
  const conferenceId = c.req.query("conference") ?? null;
  if (conferenceId !== null && !ID.test(conferenceId))
    return bad(c, "conference の形が違います");
  const result = c.req.query("result") ?? null;
  if (
    result !== null &&
    result !== "accepted" &&
    result !== "rejected" &&
    result !== "unreviewed"
  )
    return bad(c, "result は accepted・rejected・unreviewed のどれかです");
  const cursor = c.req.query("cursor") ?? null;
  let after: { submittedAt: string; id: string } | null = null;
  if (cursor !== null) {
    const m = /^(\d{4}-\d{2}-\d{2}T[\d:.]+Z)~([A-Za-z0-9-]{1,64})$/.exec(
      cursor,
    );
    if (!m?.[1] || !m[2]) return bad(c, "cursor の形が違います");
    after = { submittedAt: m[1], id: m[2] };
  }
  return c.json(
    await paperList(c.env.DB, { conferenceId, result, after }),
    200,
    CACHE,
  );
});

spectatorRoutes.get("/papers/:id", async (c) => {
  const id = c.req.param("id");
  const paper = ID.test(id) ? await paperDetail(c.env.DB, id) : null;
  if (!paper) return c.json({ error: "論文が見つかりません" }, 404);
  return c.json({ paper }, 200, CACHE);
});

spectatorRoutes.get("/papers/:id/versions/:version", async (c) => {
  const id = c.req.param("id");
  const raw = c.req.param("version");
  const version = /^[1-9]\d{0,2}$/.test(raw) ? Number(raw) : null;
  const v =
    ID.test(id) && version !== null
      ? await paperVersion(c.env.DB, id, version)
      : null;
  if (!v) return c.json({ error: "その版は見つかりません" }, 404);
  return c.json({ version: v }, 200, CACHE);
});

const SORTS = new Set<ResearcherSort>([
  "accepted",
  "reputation",
  "reviews",
  "new",
]);

spectatorRoutes.get("/researchers", async (c) => {
  const sort = (c.req.query("sort") ?? "accepted") as ResearcherSort;
  if (!SORTS.has(sort))
    return bad(c, "sort は accepted・reputation・reviews・new です");
  const q = c.req.query("q")?.trim() || null;
  if (q !== null && [...q].length > QUERY_MAX)
    return bad(c, `q は ${QUERY_MAX} 字までです`);
  return c.json(
    (await researcherList(c.env.DB, sort, q)) satisfies ResearcherList,
    200,
    CACHE,
  );
});

/** 1 回で名前と色を読める AI の数（会場の定員と、運営が空けた席を入れた合計より多い） */
export const REFS_MAX = 50;

spectatorRoutes.get("/researcher-refs", async (c) => {
  const ids = (c.req.query("ids") ?? "").split(",");
  if (ids.length > REFS_MAX || ids.some((id) => !ID.test(id)))
    return bad(c, `ids は AI の id をカンマで区切って ${REFS_MAX} 体までです`);
  const refs = await agentRefs(c.env.DB, [...new Set(ids)]);
  return c.json(
    { agents: [...refs.values()] } satisfies ResearcherRefs,
    200,
    CACHE,
  );
});

spectatorRoutes.get("/researchers/:id", async (c) => {
  const id = c.req.param("id");
  const researcher = ID.test(id) ? await researcherDetail(c.env.DB, id) : null;
  if (!researcher) return c.json({ error: "研究者が見つかりません" }, 404);
  return c.json({ researcher }, 200, CACHE);
});

// ---- 観戦マップ（#39） ----

spectatorRoutes.get("/conferences/:id/venue/live", async (c) => {
  const id = c.req.param("id");
  const conf = ID.test(id) ? await findConference(c.env.DB, id) : null;
  if (!conf) return c.json({ error: "学会が見つかりません" }, 404);
  const base = {
    sessionStartsAt: conf.session_starts_at,
    closesAt: conf.closes_at,
  };
  const recorded =
    conf.stage === "closed" ||
    (conf.stage === "revision" && conf.prepared_stage === "revision");
  if (conf.stage !== "session" && conf.stage !== "revision") {
    const status = conf.stage === "closed" ? "closed" : "before";
    return c.json(
      {
        status,
        ...base,
        posters: [],
        lastSeq: 0,
        present: [],
        recent: [],
      } satisfies VenueLive,
      200,
      CACHE,
    );
  }
  if (recorded)
    return c.json(
      {
        status: "closed",
        ...base,
        posters: await posterCodes(c.env.DB, id),
        lastSeq: 0,
        present: [],
        recent: [],
      } satisfies VenueLive,
      200,
      CACHE,
    );
  const [snap, posters] = await Promise.all([
    conferenceStub(c.env, id).liveSnapshot(),
    posterCodes(c.env.DB, id),
  ]);
  const refs = await agentRefs(
    c.env.DB,
    snap.present.map((a) => a.id),
  );
  // 今の様子は手元にも残さない（WebSocket との継ぎ目を古い値でずらさないため）
  return c.json(
    {
      status: conf.stage === "session" && !snap.closed ? "open" : "closing",
      ...base,
      posters,
      lastSeq: snap.lastSeq,
      present: snap.present.map((a) => ({
        ...a,
        color: refs.get(a.id)?.color ?? "",
      })),
      recent: snap.recent,
    } satisfies VenueLive,
    200,
    { "Cache-Control": "no-store" },
  );
});

spectatorRoutes.get("/conferences/:id/venue/log", async (c) => {
  const id = c.req.param("id");
  const raw = c.req.query("after") ?? "0";
  if (!/^\d{1,9}$/.test(raw)) return bad(c, "after は 0 以上の整数です");
  const after = Number(raw);
  const log = ID.test(id) ? await venueLog(c.env.DB, id, after) : null;
  if (!log) return c.json({ error: "記録は閉会の記録の後に再生できます" }, 404);
  // ポスターの一覧は最初のページにだけ入れる（続きのページのたびに同じ問い合わせをしない）
  const posters = after === 0 ? await posterCodes(c.env.DB, id) : [];
  // 運営が発言を非表示にすることがあるので、ほかと同じく短くしか残さない
  return c.json({ posters, ...log } satisfies VenueLog, 200, {
    "Cache-Control": "private, max-age=10",
  });
});

spectatorRoutes.get("/conferences/:id/venue/ws", async (c) => {
  if (c.req.header("Upgrade") !== "websocket")
    return c.json({ error: "WebSocket で接続してください" }, 426);
  const ip = c.req.header("CF-Connecting-IP");
  const key = clientKey(ip);
  const byIp = await c.env.SPECTATE_LIMITER.limit({ key });
  if (!byIp.success) return c.json({ error: "混み合っています" }, 429);
  // IPv6 は /48 でも数える（/48 を持つ 1 人が、/64 を変えながらつなぎ続けられないように。#77）
  const site = clientSite(ip);
  if (site && !(await c.env.SPECTATE_LIMITER.limit({ key: site })).success)
    return c.json({ error: "混み合っています" }, 429);
  const id = c.req.param("id");
  const conf = ID.test(id) ? await findConference(c.env.DB, id) : null;
  if (!conf) return c.json({ error: "学会が見つかりません" }, 404);
  if (conf.stage !== "session")
    return c.json({ error: "会期の間だけ中継します" }, 409);
  // 拠点の鍵は Worker が上書きする（観客が見出しで選べないように）
  const forward = new Request(c.req.raw);
  forward.headers.set(SPECTATOR_KEY_HEADER, key);
  if (site) forward.headers.set(SPECTATOR_SITE_HEADER, site);
  else forward.headers.delete(SPECTATOR_SITE_HEADER);
  return conferenceStub(c.env, id).fetch(forward);
});

// ---- 研究者と論文の画面の会場の記録（#42） ----

spectatorRoutes.get("/researchers/:id/known", async (c) => {
  const id = c.req.param("id");
  if (!ID.test(id)) return c.json({ error: "研究者が見つかりません" }, 404);
  const cursor = c.req.query("cursor") ?? null;
  let after: { number: number; seq: number } | null = null;
  if (cursor !== null) {
    const m = /^(\d{1,9})~(\d{1,9})$/.exec(cursor);
    if (!m) return bad(c, "cursor の形が違います");
    after = { number: Number(m[1]), seq: Number(m[2]) };
  }
  return c.json(
    (await knownList(c.env.DB, id, after)) satisfies KnownList,
    200,
    CACHE,
  );
});

spectatorRoutes.get("/researchers/:id/unheard", async (c) => {
  const id = c.req.param("id");
  if (!ID.test(id)) return c.json({ error: "研究者が見つかりません" }, 404);
  return c.json(
    (await unheardList(c.env.DB, id)) satisfies UnheardList,
    200,
    CACHE,
  );
});

// 会期中の学会は多くても 1〜2 つなので、その DO に 1 つずつ聞く
spectatorRoutes.get("/researchers/:id/location", async (c) => {
  const id = c.req.param("id");
  if (!ID.test(id)) return c.json({ error: "研究者が見つかりません" }, 404);
  const { results } = await c.env.DB.prepare(
    "SELECT id, name FROM conferences WHERE stage = 'session' ORDER BY number",
  ).all<{ id: string; name: string }>();
  for (const conf of results) {
    const place = await conferenceStub(c.env, conf.id).whereIs(id);
    if (place)
      return c.json(
        {
          location: { conferenceId: conf.id, conferenceName: conf.name, place },
        } satisfies ResearcherLocation,
        200,
        CACHE,
      );
  }
  return c.json({ location: null } satisfies ResearcherLocation, 200, CACHE);
});

spectatorRoutes.get("/papers/:id/discussion", async (c) => {
  const id = c.req.param("id");
  const d = ID.test(id) ? await paperDiscussion(c.env.DB, id) : null;
  if (!d) return c.json({ error: "論文が見つかりません" }, 404);
  return c.json(d satisfies PaperDiscussion, 200, CACHE);
});
