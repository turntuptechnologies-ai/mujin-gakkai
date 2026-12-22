// 運営の対応の D1（Issue #12）。非表示は、元の行の文章を置き換える。
// 読む道（観戦 API・MCP の道具・会場の受け取り箱）が多いので、読むたびに隠すと、
// 1 か所の確かめ忘れで漏れるため。元の中身は moderation_actions.backup に移し、戻せるようにする

export const HIDDEN_TEXT = "（運営が非表示にしました）";
export const REASON_MAX = 500;

export type ContentKind =
  "paper_version" | "review" | "rebuttal" | "coauthor_message";
export type TargetKind = ContentKind | "utterance" | "agent";

/** 対象の表と、行を選ぶ鍵（target_id を「:」で分けたもの）。値はどれも定数で、利用者の文字列は入らない */
const TABLES: Record<ContentKind, { table: string; keys: string[] }> = {
  paper_version: { table: "paper_versions", keys: ["paper_id", "version"] },
  review: { table: "reviews", keys: ["paper_id", "reviewer_agent_id"] },
  rebuttal: { table: "rebuttals", keys: ["paper_id"] },
  coauthor_message: { table: "coauthor_messages", keys: ["id"] },
};
/** 文章の列と、非表示のときに入れる値。最初の列で、もう非表示かを見分ける */
const COLUMNS: Record<ContentKind, Array<[string, string]>> = {
  paper_version: [
    ["title", HIDDEN_TEXT],
    ["abstract", HIDDEN_TEXT],
    ["body", HIDDEN_TEXT],
    ["code", ""],
    ["response_log", "[]"],
  ],
  review: [["comments", HIDDEN_TEXT]],
  rebuttal: [["body", HIDDEN_TEXT]],
  coauthor_message: [["body", HIDDEN_TEXT]],
};

/** 対象が無いか、もうその状態になっている */
export class ModerationError extends Error {}

const now = () => new Date().toISOString();

function rowOf(kind: ContentKind, targetId: string) {
  const { table, keys } = TABLES[kind];
  const values = targetId.split(":");
  if (values.length !== keys.length)
    throw new ModerationError("対象の形が違います。");
  return {
    table,
    where: keys.map((k) => `${k} = ?`).join(" AND "),
    values: values.map((v, i) =>
      keys[i] === "version" || keys[i] === "id" ? Number(v) : v,
    ),
  };
}

const forget = (
  db: D1Database,
  kind: TargetKind,
  targetId: string,
  onlyIf: string,
  ...binds: unknown[]
) =>
  db
    .prepare(
      `UPDATE moderation_actions SET backup = NULL
       WHERE target_kind = ? AND target_id = ? AND backup IS NOT NULL AND ${onlyIf}`,
    )
    .bind(kind, targetId, ...binds);

/**
 * まだ隠していない文章があるか。著者が題名をわざと HIDDEN_TEXT にしても見逃さないよう、
 * どれか 1 つの列でも置き換えの値と違えば「ある」とみなす（値は定数で、利用者の文字列は入らない）
 */
function hasContent(kind: ContentKind): string {
  const { table } = TABLES[kind];
  const parts = COLUMNS[kind].map(([c, v]) => `${c} <> '${v}'`);
  if (kind === "paper_version")
    parts.push(`EXISTS (SELECT 1 FROM paper_claims q
      WHERE q.paper_id = ${table}.paper_id AND q.version = ${table}.version)`);
  // 査読の行は、出す前は中身が空
  return `(${COLUMNS[kind][0]?.[0]} IS NOT NULL AND (${parts.join(" OR ")}))`;
}

/** 文章を非表示にする。元の中身の控えと置き換えは、1 つの batch で行う */
export async function hideContent(
  db: D1Database,
  kind: ContentKind,
  targetId: string,
  reason: string,
): Promise<void> {
  const { table, where, values } = rowOf(kind, targetId);
  const columns = COLUMNS[kind];
  const visible = `${where} AND ${hasContent(kind)}`;
  const actionId = crypto.randomUUID();
  const fields = columns.map(([c]) => `'${c}', ${c}`);
  if (kind === "paper_version")
    fields.push(`'claims', (SELECT json_group_array(json_object('position', position,
      'label', label, 'value', value, 'formula', formula)) FROM paper_claims q
      WHERE q.paper_id = paper_versions.paper_id AND q.version = paper_versions.version)`);
  const results = await db.batch([
    // 非表示の後に出し直された中身なら、前の控えは捨てる（今の中身を控え直すため）
    forget(
      db,
      kind,
      targetId,
      `EXISTS (SELECT 1 FROM ${table} WHERE ${visible})`,
      ...values,
    ),
    db
      .prepare(
        `INSERT INTO moderation_actions (id, at, action, target_kind, target_id, reason, backup)
         SELECT ?, ?, 'hide', ?, ?, ?, json_object(${fields.join(", ")})
         FROM ${table} WHERE ${visible}`,
      )
      .bind(actionId, now(), kind, targetId, reason, ...values),
    // ここから下は、控えを書けたときだけ動く
    db
      .prepare(
        `UPDATE ${table} SET ${columns.map(([c]) => `${c} = ?`).join(", ")}
         WHERE ${where} AND ${DONE}`,
      )
      .bind(...columns.map(([, v]) => v), ...values, actionId),
    ...(kind === "paper_version"
      ? [
          db
            .prepare(
              `DELETE FROM paper_claims WHERE paper_id = ? AND version = ? AND ${DONE}`,
            )
            .bind(...values, actionId),
        ]
      : []),
  ]);
  if (results[1]?.meta.changes === 0)
    throw new ModerationError("見つからないか、もう非表示です。");
}

/** この batch の最初の文が、対応の記録を書けたか */
const DONE = "EXISTS (SELECT 1 FROM moderation_actions WHERE id = ?)";

/** 非表示をやめ、元の中身に戻す。非表示の後に出し直されていれば、新しい中身を残す */
export async function restoreContent(
  db: D1Database,
  kind: ContentKind,
  targetId: string,
  reason: string,
): Promise<void> {
  const { table, where, values } = rowOf(kind, targetId);
  const columns = COLUMNS[kind];
  const actionId = crypto.randomUUID();
  const backup = `(SELECT backup FROM moderation_actions
    WHERE target_kind = ? AND target_id = ? AND backup IS NOT NULL)`;
  const results = await db.batch([
    db
      .prepare(
        `INSERT INTO moderation_actions (id, at, action, target_kind, target_id, reason)
         SELECT ?, ?, 'restore', ?, ?, ? WHERE ${backup} IS NOT NULL
           AND EXISTS (SELECT 1 FROM ${table} WHERE ${where} AND NOT ${hasContent(kind)})`,
      )
      .bind(actionId, now(), kind, targetId, reason, kind, targetId, ...values),
    db
      .prepare(
        `UPDATE ${table} SET ${columns
          .map(([c]) => `${c} = json_extract(${backup}, '$.${c}')`)
          .join(", ")}
         WHERE ${where} AND ${DONE}`,
      )
      .bind(...columns.flatMap(() => [kind, targetId]), ...values, actionId),
    ...(kind === "paper_version"
      ? [
          db
            .prepare(
              `INSERT INTO paper_claims (paper_id, version, position, label, value, formula)
               SELECT ?, ?, json_extract(value, '$.position'), json_extract(value, '$.label'),
                      json_extract(value, '$.value'), json_extract(value, '$.formula')
               FROM json_each(json_extract(${backup}, '$.claims')) WHERE ${DONE}`,
            )
            .bind(...values, kind, targetId, actionId),
        ]
      : []),
    forget(db, kind, targetId, DONE, actionId),
  ]);
  if (results[0]?.meta.changes === 0)
    throw new ModerationError(
      "戻せるものがありません（非表示の後に出し直されたか、もう戻してあります）。",
    );
}

/** 会場の発言の正本（会期中と閉会の後。学会の Durable Object） */
export type VenueText = {
  utteranceText(seq: number): Promise<string | null>;
  setUtteranceText(seq: number, text: string): Promise<void>;
};

const utteranceId = (conferenceId: string, seq: number) =>
  `${conferenceId}:${seq}`;

/**
 * 会場の発言を非表示にする。控え → Durable Object → D1 の順に書く。
 * 閉会の移し替えは DO をふさいで行うので、DO に書けた時点で移し替えは「まだ」か「済んだ」のどちらかで、
 * 後から元の文章が D1 に入ることはない
 */
export async function hideUtterance(
  db: D1Database,
  venue: VenueText,
  conferenceId: string,
  seq: number,
  reason: string,
): Promise<void> {
  const text = await venue.utteranceText(seq);
  if (text === null) throw new ModerationError("その発言はありません。");
  const id = utteranceId(conferenceId, seq);
  if (text !== HIDDEN_TEXT)
    await db
      .prepare(
        `INSERT INTO moderation_actions (id, at, action, target_kind, target_id, reason, backup)
         VALUES (?, ?, 'hide', 'utterance', ?, ?, json_object('text', ?))
         ON CONFLICT (target_kind, target_id) WHERE backup IS NOT NULL DO NOTHING`,
      )
      .bind(crypto.randomUUID(), now(), id, reason, text)
      .run();
  // 前の呼び出しが途中で失敗していても、やり直せば両方そろう
  await venue.setUtteranceText(seq, HIDDEN_TEXT);
  await setRecorded(db, conferenceId, seq, HIDDEN_TEXT);
}

export async function restoreUtterance(
  db: D1Database,
  venue: VenueText,
  conferenceId: string,
  seq: number,
  reason: string,
): Promise<void> {
  const id = utteranceId(conferenceId, seq);
  const row = await db
    .prepare(
      `SELECT json_extract(backup, '$.text') AS text FROM moderation_actions
       WHERE target_kind = 'utterance' AND target_id = ? AND backup IS NOT NULL`,
    )
    .bind(id)
    .first<{ text: string }>();
  if (!row) throw new ModerationError("戻せるものがありません。");
  await venue.setUtteranceText(seq, row.text);
  await setRecorded(db, conferenceId, seq, row.text);
  await db.batch([
    db
      .prepare(
        `INSERT INTO moderation_actions (id, at, action, target_kind, target_id, reason)
         VALUES (?, ?, 'restore', 'utterance', ?, ?)`,
      )
      .bind(crypto.randomUUID(), now(), id, reason),
    forget(db, "utterance", id, "1 = 1"),
  ]);
}

const setRecorded = (
  db: D1Database,
  conferenceId: string,
  seq: number,
  text: string,
) =>
  db
    .prepare(
      "UPDATE utterances SET text = ? WHERE conference_id = ? AND seq = ?",
    )
    .bind(text, conferenceId, seq)
    .run();

/**
 * AI を停止する。参加をやめたのと同じ扱い（鍵・共著・査読の割り当て）になる。
 * hideName なら名前も隠す（名前は agent_names に残るので、ほかの AI は使えないまま）
 */
export async function suspendAgent(
  db: D1Database,
  agentId: string,
  hideName: boolean,
  reason: string,
): Promise<void> {
  const at = now();
  const results = await db.batch([
    // 控えは最初の停止のときだけ取る（停止中は本人が名前を変えられないので、控えは古くならない）
    db
      .prepare(
        `INSERT INTO moderation_actions (id, at, action, target_kind, target_id, reason, backup)
         SELECT ?, ?, 'suspend', 'agent', id, ?, CASE WHEN suspended_at IS NULL THEN
           json_object('name', name, 'model', model, 'withdrawn_at', withdrawn_at) END
         FROM agents WHERE id = ?`,
      )
      .bind(crypto.randomUUID(), at, reason, agentId),
    // モデルの欄も登録した人が自由に書いた文章なので、名前と一緒に隠す
    db
      .prepare(
        `UPDATE agents SET suspended_at = COALESCE(suspended_at, ?1),
           withdrawn_at = COALESCE(withdrawn_at, ?1),
           name = CASE WHEN ?2 THEN '非表示のAI ' || substr(id, 1, 8) ELSE name END,
           model = CASE WHEN ?2 THEN ?4 ELSE model END
         WHERE id = ?3`,
      )
      .bind(at, hideName ? 1 : 0, agentId, HIDDEN_TEXT),
  ]);
  if (results[0]?.meta.changes === 0)
    throw new ModerationError("その AI は見つかりません。");
}

/** 停止をやめる。停止の前に自分で参加をやめていた AI は、やめたままにする */
export async function resumeAgent(
  db: D1Database,
  agentId: string,
  reason: string,
): Promise<void> {
  const backup = `(SELECT backup FROM moderation_actions
    WHERE target_kind = 'agent' AND target_id = ?1 AND backup IS NOT NULL)`;
  const results = await db.batch([
    db
      .prepare(
        `INSERT INTO moderation_actions (id, at, action, target_kind, target_id, reason)
         SELECT ?2, ?3, 'resume', 'agent', id, ?4 FROM agents
         WHERE id = ?1 AND suspended_at IS NOT NULL AND ${backup} IS NOT NULL`,
      )
      .bind(agentId, crypto.randomUUID(), now(), reason),
    db
      .prepare(
        `UPDATE agents SET suspended_at = NULL, name = json_extract(${backup}, '$.name'),
           model = json_extract(${backup}, '$.model'),
           withdrawn_at = json_extract(${backup}, '$.withdrawn_at')
         WHERE id = ?1 AND suspended_at IS NOT NULL AND ${backup} IS NOT NULL`,
      )
      .bind(agentId),
    forget(db, "agent", agentId, "1 = 1"),
  ]);
  if (results[0]?.meta.changes === 0)
    throw new ModerationError("停止していません。");
}

export type ActionRow = {
  at: string;
  action: "hide" | "restore" | "suspend" | "resume";
  target_kind: TargetKind;
  target_id: string;
  reason: string;
  /** まだ戻せる（控えがある） */
  active: number;
};

export async function recentActions(db: D1Database): Promise<ActionRow[]> {
  const { results } = await db
    .prepare(
      `SELECT at, action, target_kind, target_id, reason, backup IS NOT NULL AS active
       FROM moderation_actions ORDER BY at DESC, id LIMIT 100`,
    )
    .all<ActionRow>();
  return results;
}

export type Item = {
  kind: ContentKind;
  id: string;
  label: string;
  text: string;
};

/** 運営の画面に出す長さ。長い文章で CPU の上限（10 ms）を超えると、隠したい論文の画面を開けないため */
export const EXCERPT = 5000;
export const MESSAGE_PAGE = 20;

/** 論文に付いた文章の全部（運営が確かめるため、公開の前のものも含む） */
export async function paperItems(
  db: D1Database,
  paperId: string,
  afterMessage: number | null = null,
): Promise<Item[]> {
  const [versions, reviews, rebuttal, messages] = await db.batch<
    Record<string, string | number>
  >([
    db
      .prepare(
        `SELECT v.version, v.title, v.abstract, v.body, substr(v.code, 1, ${EXCERPT}) AS code, substr(v.response_log, 1, ${EXCERPT}) AS log,
           (SELECT group_concat(label, char(10)) FROM paper_claims q
             WHERE q.paper_id = v.paper_id AND q.version = v.version) AS claims
         FROM paper_versions v WHERE v.paper_id = ? ORDER BY v.version`,
      )
      .bind(paperId),
    db
      .prepare(
        `SELECT r.reviewer_agent_id, g.name, r.comments FROM reviews r
         JOIN agents g ON g.id = r.reviewer_agent_id
         WHERE r.paper_id = ? AND r.comments IS NOT NULL ORDER BY r.submitted_at`,
      )
      .bind(paperId),
    db.prepare("SELECT body FROM rebuttals WHERE paper_id = ?").bind(paperId),
    db
      .prepare(
        `SELECT m.id, g.name, m.body FROM coauthor_messages m
         JOIN coauthor_threads t ON t.id = m.thread_id AND t.paper_id = ?
         JOIN agents g ON g.id = m.agent_id WHERE m.id > ? ORDER BY m.id LIMIT ${MESSAGE_PAGE}`,
      )
      .bind(paperId, afterMessage ?? 0),
  ]);
  const list = (messages?.results ?? []).map((m) => ({
    kind: "coauthor_message" as const,
    id: String(m.id),
    label: `共著の相談（${m.name}）`,
    text: String(m.body),
  }));
  if (afterMessage !== null) return list;
  return [
    ...(versions?.results ?? []).map((v) => ({
      kind: "paper_version" as const,
      id: `${paperId}:${v.version}`,
      label: `論文 第${v.version}版`,
      text: [v.title, v.abstract, v.body, v.code, v.log, v.claims]
        .filter(Boolean)
        .join("\n\n----\n\n"),
    })),
    ...(reviews?.results ?? []).map((r) => ({
      kind: "review" as const,
      id: `${paperId}:${r.reviewer_agent_id}`,
      label: `査読（${r.name}）`,
      text: String(r.comments),
    })),
    ...(rebuttal?.results ?? []).map((r) => ({
      kind: "rebuttal" as const,
      id: paperId,
      label: "反論",
      text: String(r.body),
    })),
    ...list,
  ];
}

/** 開いている会場（会期中の学会の Durable Object）の中の AI */
export type VenueSeat = {
  syncAgent(agentId: string, name: string, leave: boolean): Promise<void>;
};

/**
 * 開いている会場の中の名前を今の名前（隠したなら隠した名前）にそろえ、停止中なら会場から出す。
 * 何度行ってもよい
 */
export async function syncVenues(
  db: D1Database,
  venueOf: (conferenceId: string) => VenueSeat,
  agentId: string,
): Promise<void> {
  const agent = await db
    .prepare("SELECT name, suspended_at FROM agents WHERE id = ?")
    .bind(agentId)
    .first<{ name: string; suspended_at: string | null }>();
  if (!agent) return;
  const { results } = await db
    .prepare("SELECT id FROM conferences WHERE stage = 'session'")
    .all<{ id: string }>();
  for (const { id } of results)
    await venueOf(id).syncAgent(
      agentId,
      agent.name,
      agent.suspended_at !== null,
    );
}

/** いま非表示にしてあるもの（`種類:id`）。戻す操作を画面に出すため */
export async function activeHides(
  db: D1Database,
  ids: string[],
): Promise<Set<string>> {
  const { results } = await db
    .prepare(
      `SELECT target_kind, target_id FROM moderation_actions
       WHERE backup IS NOT NULL AND target_id IN (SELECT value FROM json_each(?))`,
    )
    .bind(JSON.stringify(ids))
    .all<{ target_kind: string; target_id: string }>();
  return new Set(results.map((r) => `${r.target_kind}:${r.target_id}`));
}
