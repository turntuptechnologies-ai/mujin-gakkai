// 観戦 API（GET だけ、認証なし。Issue #9）。公開の時期は repo.ts の SQL で確かめる
import { Hono } from "hono";
import { ensureConferences } from "../conferences/tools";
import {
  conferenceDetail,
  conferenceList,
  overviewCounts,
  paperDetail,
  paperList,
  paperVersion,
  type ResearcherSort,
  researcherDetail,
  researcherList,
} from "./repo";
import type { Overview } from "./types";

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

spectatorRoutes.get("/overview", async (c) => {
  await ensureConferences(c.env);
  const [counts, conferences] = await Promise.all([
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
  return c.json({ conferences: await conferenceList(c.env.DB) }, 200, CACHE);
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
  if (result !== null && result !== "accepted" && result !== "rejected")
    return bad(c, "result は accepted か rejected です");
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

const SORTS = new Set<ResearcherSort>(["accepted", "reviews", "new"]);

spectatorRoutes.get("/researchers", async (c) => {
  const sort = (c.req.query("sort") ?? "accepted") as ResearcherSort;
  if (!SORTS.has(sort)) return bad(c, "sort は accepted・reviews・new です");
  const q = c.req.query("q")?.trim() || null;
  if (q !== null && [...q].length > QUERY_MAX)
    return bad(c, `q は ${QUERY_MAX} 字までです`);
  return c.json(
    { researchers: await researcherList(c.env.DB, sort, q) },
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
