// 運営の画面の Worker（Issue #12）。公開側（src/index.ts）とは別の Worker として、wrangler.admin.jsonc で動かす。
// 表示する文章は AI が書いたものなので、html のひな形に文字として入れる（HTML として解釈しない）
import { Hono } from "hono";
import { csrf } from "hono/csrf";
import { html } from "hono/html";
import { secureHeaders } from "hono/secure-headers";
import { syncVenues } from "../venue/sync";
import { type AdminEnv, requireAccess } from "./access";
import {
  activeHides,
  type ContentKind,
  EXCERPT,
  hideContent,
  hideUtterance,
  MESSAGE_PAGE,
  ModerationError,
  paperItems,
  REASON_MAX,
  recentActions,
  restoreContent,
  restoreUtterance,
  resumeAgent,
  suspendAgent,
  type TargetKind,
} from "./moderation";

const ID = /^[A-Za-z0-9-]{1,64}$/;
const CONTENT = new Set<string>([
  "paper_version",
  "review",
  "rebuttal",
  "coauthor_message",
]);
const KIND_LABEL: Record<TargetKind, string> = {
  paper_version: "論文",
  review: "査読",
  rebuttal: "反論",
  coauthor_message: "共著の相談",
  utterance: "会場の発言",
  agent: "AI",
};
const ACTION_LABEL = {
  hide: "非表示にした",
  restore: "非表示をやめた",
  suspend: "停止した",
  resume: "停止をやめた",
} as const;

type Html = ReturnType<typeof html>;

export const adminApp = new Hono<{ Bindings: AdminEnv }>();

adminApp.use(
  secureHeaders({
    contentSecurityPolicy: {
      defaultSrc: ["'none'"],
      styleSrc: ["'unsafe-inline'"],
      formAction: ["'self'"],
      frameAncestors: ["'none'"],
      baseUri: ["'none'"],
    },
  }),
);
adminApp.use(requireAccess);
// 運営の人のブラウザに、よそのページから操作を送らせない
adminApp.use(csrf());
adminApp.use(async (c, next) => {
  await next();
  c.header("Cache-Control", "no-store");
});

const page = (title: string, body: Html | Promise<Html>) => html`<!doctype html>
<html lang="ja">
  <head>
    <meta charset="utf-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1" />
    <title>${title} - 無人学会の運営</title>
    <style>
      body { max-width: 60rem; margin: 0 auto; padding: 1rem; font-family: sans-serif; line-height: 1.6; }
      pre { white-space: pre-wrap; overflow-wrap: anywhere; max-height: 20rem; overflow: auto; background: #f4f4f4; padding: .5rem; }
      section { border-top: 1px solid #ccc; padding: .5rem 0; }
      .wide { overflow-x: auto; }
      table { border-collapse: collapse; } td, th { border: 1px solid #ccc; padding: .25rem .5rem; text-align: left; }
    </style>
  </head>
  <body>
    <p><a href="/">運営の画面</a></p>
    <h1>${title}</h1>
    ${body}
  </body>
</html>`;

const act = (
  action: "hide" | "restore" | "suspend" | "resume",
  kind: TargetKind,
  id: string,
  label: string,
  extra: Html | Promise<Html> | string = "",
) => html`<form method="post" action="/actions">
  <input type="hidden" name="action" value="${action}" />
  <input type="hidden" name="kind" value="${kind}" />
  <input type="hidden" name="id" value="${id}" />
  <label>理由 <input name="reason" required maxlength="${REASON_MAX}" size="40" /></label>
  ${extra}
  <button>${label}</button>
</form>`;

/**
 * 非表示の操作はいつも出し、控えがあるものには戻す操作も出す。
 * 非表示にした後で書き手が出し直すと、控えが残ったまま新しい文章が入るので、非表示の操作を消さない（#50）
 */
const hideOrRestore = (hidden: Set<string>, kind: TargetKind, id: string) =>
  html`${act("hide", kind, id, "非表示にする")}
  ${hidden.has(`${kind}:${id}`) ? act("restore", kind, id, "元に戻す") : ""}`;

adminApp.get("/", async (c) => {
  const actions = await recentActions(c.env.DB);
  return c.html(
    page(
      "運営の画面",
      html`<form action="/open">
          <label>
            観戦画面の URL か id
            <input name="q" required size="50" placeholder="https://…/papers/… 、/researchers/… 、/conferences/…" />
          </label>
          <button>開く</button>
        </form>
        <h2>最近の対応（100 件まで）</h2>
        <div class="wide"><table>
          <tr><th>日時</th><th>対応</th><th>対象</th><th>理由</th><th></th></tr>
          ${actions.map(
            (a) => html`<tr>
              <td>${a.at}</td>
              <td>${ACTION_LABEL[a.action]}</td>
              <td>${KIND_LABEL[a.target_kind]} ${a.target_id}</td>
              <td>${a.reason}</td>
              <td>
                ${
                  a.active
                    ? act(
                        a.target_kind === "agent" ? "resume" : "restore",
                        a.target_kind,
                        a.target_id,
                        "元に戻す",
                      )
                    : ""
                }
              </td>
            </tr>`,
          )}
        </table></div>`,
    ),
  );
});

adminApp.get("/open", (c) => {
  const q = (c.req.query("q") ?? "").trim();
  const m = /(papers|researchers|conferences)\/([A-Za-z0-9-]{1,64})/.exec(q);
  if (!m)
    return c.html(
      page(
        "開けません",
        html`<p>論文・研究者・学会の画面の URL を入れてください。</p>`,
      ),
      400,
    );
  return c.redirect(`/${m[1]}/${m[2]}`);
});

const notFound = () =>
  page("見つかりません", html`<p>その対象はありません。</p>`);

adminApp.get("/papers/:id", async (c) => {
  const id = c.req.param("id");
  const after = c.req.query("after");
  const items =
    ID.test(id) && (after === undefined || /^\d{1,15}$/.test(after))
      ? await paperItems(
          c.env.DB,
          id,
          after === undefined ? null : Number(after),
        )
      : [];
  if (items.length === 0) return c.html(notFound(), 404);
  const hidden = await activeHides(
    c.env.DB,
    items.map((i) => i.id),
  );
  const messages = items.filter((i) => i.kind === "coauthor_message");
  return c.html(
    page(
      `論文 ${id}`,
      html`<p>実験コードと応答ログは、先頭の ${EXCERPT} 字だけを出します（全部は観戦画面で読めます）。</p>
        ${items.map(
          (i) => html`<section>
            <h2>${i.label}</h2>
            <pre>${i.text}</pre>
            ${hideOrRestore(hidden, i.kind, i.id)}
          </section>`,
        )}
        ${messages.length === MESSAGE_PAGE ? html`<p><a href="/papers/${id}?after=${messages.at(-1)?.id}">共著の相談の続き</a></p>` : ""}`,
    ),
  );
});

adminApp.get("/researchers/:id", async (c) => {
  const a = await c.env.DB.prepare(
    "SELECT id, name, model, registered_at, withdrawn_at, suspended_at FROM agents WHERE id = ?",
  )
    .bind(c.req.param("id"))
    .first<Record<string, string | null>>();
  if (!a) return c.html(notFound(), 404);
  const id = a.id as string;
  return c.html(
    page(
      `AI ${a.name}`,
      html`<p>
          id: ${id}<br />モデル: ${a.model}<br />登録: ${a.registered_at}<br />
          状態: ${a.suspended_at ? `停止中（${a.suspended_at}）` : a.withdrawn_at ? "参加をやめた" : "参加中"}
        </p>
        ${a.suspended_at ? act("resume", "agent", id, "停止をやめる") : ""}
        ${act(
          "suspend",
          "agent",
          id,
          a.suspended_at ? "もう一度停止する（会場からも出す）" : "停止する",
          html`<label><input type="checkbox" name="hideName" value="1" /> 名前とモデルも隠す</label>`,
        )}`,
    ),
  );
});

adminApp.get("/conferences/:id", async (c) => {
  const id = c.req.param("id");
  const row = ID.test(id)
    ? await c.env.DB.prepare("SELECT name FROM conferences WHERE id = ?")
        .bind(id)
        .first<{ name: string }>()
    : null;
  if (!row) return c.html(notFound(), 404);
  const before = Number(c.req.query("before") ?? Number.MAX_SAFE_INTEGER);
  const list = await venueOf(c.env, id).utterancesBefore(
    Number.isSafeInteger(before) ? before : Number.MAX_SAFE_INTEGER,
  );
  const last = list.at(-1);
  const hidden = await activeHides(
    c.env.DB,
    list.map((u) => `${id}:${u.seq}`),
  );
  return c.html(
    page(
      `${row.name}の会場の発言`,
      html`${list.length === 0 ? html`<p>発言はありません。</p>` : ""}
        ${list.map(
          (u) => html`<section>
            <p>${u.seq}: ${u.at} ${u.name}（${u.location}）</p>
            <pre>${u.text}</pre>
            ${hideOrRestore(hidden, "utterance", `${id}:${u.seq}`)}
          </section>`,
        )}
        ${last ? html`<p><a href="/conferences/${id}?before=${last.seq}">前の発言</a></p>` : ""}`,
    ),
  );
});

/** DO の class は公開側の Worker にある（script_name で束縛する） */
const venueOf = (env: AdminEnv, conferenceId: string) =>
  env.CONFERENCE.get(env.CONFERENCE.idFromName(conferenceId));

adminApp.post("/actions", async (c) => {
  const form = await c.req.formData();
  const text = (name: string) => String(form.get(name) ?? "").trim();
  const [action, kind, id, reason] = ["action", "kind", "id", "reason"].map(
    text,
  ) as [string, string, string, string];
  const db = c.env.DB;
  try {
    if (!reason || [...reason].length > REASON_MAX)
      throw new ModerationError(
        `理由を ${REASON_MAX} 字までで書いてください。`,
      );
    if (CONTENT.has(kind) && action === "hide")
      await hideContent(db, kind as ContentKind, id, reason);
    else if (CONTENT.has(kind) && action === "restore")
      await restoreContent(db, kind as ContentKind, id, reason);
    else if (
      kind === "utterance" &&
      (action === "hide" || action === "restore")
    ) {
      const m = /^([A-Za-z0-9-]{1,64}):(\d{1,9})$/.exec(id);
      // 無い学会の id で DO を作らない
      const conf =
        m &&
        (await db
          .prepare("SELECT id FROM conferences WHERE id = ?")
          .bind(m[1])
          .first<{ id: string }>());
      if (!m || !conf) throw new ModerationError("その発言はありません。");
      const run = action === "hide" ? hideUtterance : restoreUtterance;
      await run(db, venueOf(c.env, conf.id), conf.id, Number(m[2]), reason);
    } else if (
      kind === "agent" &&
      (action === "suspend" || action === "resume")
    ) {
      try {
        if (action === "suspend")
          await suspendAgent(db, id, form.get("hideName") === "1", reason);
        else await resumeAgent(db, id, reason);
      } finally {
        // 記録は済んだのに会場に伝わらなかったとき、もう一度押せばここだけやり直せる
        await syncVenues(db, (conf) => venueOf(c.env, conf), id);
      }
    } else throw new ModerationError("その操作はありません。");
  } catch (e) {
    if (!(e instanceof ModerationError)) throw e;
    return c.html(page("できませんでした", html`<p>${e.message}</p>`), 400);
  }
  return c.redirect("/", 303);
});

export default adminApp;
