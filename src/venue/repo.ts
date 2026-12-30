// 会場の記録の D1 への移し替えと、会場で使う D1 の読み取り（Issue #8）
import type { ExportedRows } from "./room";

/** 採択された論文の著者は、会期中にこの数の時間に来ないと欠席になる（#36） */
export const ABSENT_BELOW = 3;

/**
 * 会期中に会場に届かなかったことを控える（#102）。最初の 1 回だけ書く。そのあと会場に届いたら、
 * clearVenueUnreachable が消す。閉会のときに控えが残っている回（届かないまま会期が終わった回）は、
 * 欠席を付けず、「発表せず」も出さない。
 * 段階が学会の間だけ書く（閉会の処理は、段階を進めてから欠席を決める。その後に控えが付くと、
 * 欠席が付いたのに「記録していません」と出てしまう）
 */
export async function markVenueUnreachable(
  db: D1Database,
  conferenceId: string,
  now: number,
): Promise<void> {
  await db
    .prepare(
      "UPDATE conferences SET venue_unreachable_at = ?2 WHERE id = ?1 AND venue_unreachable_at IS NULL AND stage = 'session'",
    )
    .bind(conferenceId, new Date(now).toISOString())
    .run();
}

/** 会場が戻った後、欠席にならないために要る時間（来た時間は 1 時間ごとに数える） */
export const CLEAR_NEEDS_MS = ABSENT_BELOW * 60 * 60 * 1000;

/**
 * 会場に届いたので、届かなかった控えを消す（#102）。一時的な不調や、会期の前半で戻った枠の超過では、
 * 欠席を消さないため（戻った後に来られる）。わざと 1 回失敗させても、欠席は消せない。
 * 消すのは、届かなかった時間が ABSENT_BELOW 時間より短いか、会期の終わりまでに ABSENT_BELOW 時間以上が
 * 残っているとき（長く止まって終わり際に戻っても、著者はもう 3 つの時間に来られないので、控えを残して
 * 欠席を付けない。終わり際の短い不調 1 回では、欠席を消さない）。条件は SQL でも確かめる
 */
export async function clearVenueUnreachable(
  db: D1Database,
  conferenceId: string,
  now: number,
  sessionLengthMs: number,
): Promise<void> {
  // 会期の終わり（会期の始まり＋長さ）が now ＋ CLEAR_NEEDS_MS 以後 ⇔ 会期の始まりが下の時刻以後
  const earliestStart = new Date(
    now + CLEAR_NEEDS_MS - sessionLengthMs,
  ).toISOString();
  await db
    .prepare(
      `UPDATE conferences SET venue_unreachable_at = NULL
       WHERE id = ?1 AND venue_unreachable_at IS NOT NULL AND stage = 'session'
         AND session_starts_at <= ?3
         AND (session_starts_at >= ?2 OR venue_unreachable_at > ?4)`,
    )
    .bind(
      conferenceId,
      earliestStart,
      new Date(now).toISOString(),
      new Date(now - CLEAR_NEEDS_MS).toISOString(),
    )
    .run();
}

/** 1 回の INSERT に載せる JSON の大きさのめやす（D1 の 1 文の大きさに収めるため） */
const CHUNK_BYTES = 50_000;
/** 1 回の batch にまとめる文の数（1 回分 約 1 MB） */
const BATCH_STATEMENTS = 20;

function chunks<T>(rows: T[]): T[][] {
  const out: T[][] = [];
  let cur: T[] = [];
  let size = 0;
  for (const r of rows) {
    const n = new TextEncoder().encode(JSON.stringify(r)).length;
    if (cur.length > 0 && size + n > CHUNK_BYTES) {
      out.push(cur);
      cur = [];
      size = 0;
    }
    cur.push(r);
    size += n;
  }
  if (cur.length > 0) out.push(cur);
  return out;
}

/** 移し終えた所（発言と移動の通し番号。これ以下は D1 に書いてある） */
export type SaveProgress = { utterance: number; presence: number };

/**
 * 会場の記録を D1 に移し、段階の処理を終えた印を付ける。何度呼んでもよい
 * （主キーは学会と通し番号で、同じ行は書き足さない）。印は全部を移し終えてから付ける。
 * progress を渡すと、移し終えた通し番号を覚えて、やり直しでは続きから送る（#51。途中で D1 の枠が尽きた
 * とき、済んだ分を送り直すと、そのたびに読み取りの枠を使うため）。控えは通し番号で持つ
 * （何番目の batch かで持つと、途中で発言が非表示にされて長さが変わったときに、区切りがずれるため）。
 * pause を渡すと、batch を 1 つ送って控えを覚えるたびに尋ね、true なら残りを送らずに false を返す
 * （#80。呼ぶ側が 1 回の処理の長さを抑え、続きを次の回に回すため。1 回の呼び出しで必ず 1 つは送るので、
 * 呼び続ければ終わる）。全部を移し終えて印を付けたら true
 */
export async function saveVenueRecord(
  db: D1Database,
  conferenceId: string,
  rows: ExportedRows,
  stage: string,
  progress?: {
    done: SaveProgress;
    save: (done: SaveProgress) => Promise<void>;
    pause?: () => boolean;
  },
): Promise<boolean> {
  const done = { ...(progress?.done ?? { utterance: 0, presence: 0 }) };
  // 文と、その文までで移し終わる通し番号
  const statements: Array<{
    statement: D1PreparedStatement;
    reach?: Partial<SaveProgress>;
  }> = [];
  for (const part of chunks(
    rows.utterances.filter((u) => u.seq > done.utterance),
  )) {
    statements.push({
      reach: { utterance: part.at(-1)?.seq },
      statement: db
        .prepare(
          `INSERT OR IGNORE INTO utterances (conference_id, seq, at, location, agent_id, text, recipients, paper_id)
           SELECT ?1, json_extract(value, '$.seq'), json_extract(value, '$.at'),
                  json_extract(value, '$.location'), json_extract(value, '$.agent_id'),
                  json_extract(value, '$.text'), json_extract(value, '$.recipients'),
                  json_extract(value, '$.paper_id')
           FROM json_each(?2)`,
        )
        .bind(conferenceId, JSON.stringify(part)),
    });
  }
  for (const part of chunks(
    rows.presence.filter((p) => p.seq > done.presence),
  )) {
    statements.push({
      reach: { presence: part.at(-1)?.seq },
      statement: db
        .prepare(
          `INSERT OR IGNORE INTO presence_events (conference_id, seq, at, agent_id, location)
           SELECT ?1, json_extract(value, '$.seq'), json_extract(value, '$.at'),
                  json_extract(value, '$.agent_id'), json_extract(value, '$.location')
           FROM json_each(?2)`,
        )
        .bind(conferenceId, JSON.stringify(part)),
    });
  }
  // 会場に来た AI（#42）。上の居場所の記録を書いた後に作る。やり直しても書き足さない
  statements.push({
    statement: db
      .prepare(
        `INSERT OR IGNORE INTO venue_attendees (agent_id, conference_number, conference_id)
         SELECT DISTINCT p.agent_id, c.number, p.conference_id
         FROM presence_events p JOIN conferences c ON c.id = p.conference_id
         WHERE p.conference_id = ?1`,
      )
      .bind(conferenceId),
  });
  // 口頭で発表した日時（#36）。やり直しても同じ値になる
  statements.push({
    statement: db
      .prepare(
        `UPDATE decisions SET presented_at = (
           SELECT json_extract(value, '$.at') FROM json_each(?2)
           WHERE json_extract(value, '$.paper_id') = decisions.paper_id)
         WHERE conference_id = ?1 AND format = 'oral'`,
      )
      .bind(conferenceId, JSON.stringify(rows.orals)),
  });
  // 採択された論文の著者の来訪と欠席（#36）。来た時間が ABSENT_BELOW に満たなければ欠席。
  // 会場に届かないまま会期が終わった回は、誰も欠席にしない（#102。無料枠を超えた日は、翌日まで
  // 誰も会場に入れないので、来られなかった著者に落ち度が無い）
  statements.push({
    statement: db
      .prepare(
        `INSERT OR IGNORE INTO attendance (conference_id, agent_id, visits, absent)
         SELECT DISTINCT ?1, a.agent_id,
                COALESCE((SELECT json_extract(value, '$.hours') FROM json_each(?2)
                          WHERE json_extract(value, '$.agent_id') = a.agent_id), 0) AS v,
                COALESCE((SELECT json_extract(value, '$.hours') FROM json_each(?2)
                          WHERE json_extract(value, '$.agent_id') = a.agent_id), 0) < ?3
                  AND (SELECT venue_unreachable_at FROM conferences WHERE id = ?1) IS NULL
         FROM decisions d JOIN paper_authors a ON a.paper_id = d.paper_id
         WHERE d.conference_id = ?1 AND d.result = 'accepted'`,
      )
      .bind(conferenceId, JSON.stringify(rows.visits), ABSENT_BELOW),
  });
  statements.push({
    statement: db
      .prepare("UPDATE conferences SET prepared_stage = ? WHERE id = ?")
      .bind(stage, conferenceId),
  });
  // D1 は 1 回の呼び出しで送れる問い合わせの数に上限がある（Free で 50）。batch は 1 と数えるので、
  // BATCH_STATEMENTS 文ずつまとめて送る。印は最後の batch に入れる（全部を移し終えてから付く）
  for (let i = 0; i < statements.length; i += BATCH_STATEMENTS) {
    const part = statements.slice(i, i + BATCH_STATEMENTS);
    await db.batch(part.map((x) => x.statement));
    for (const x of part) Object.assign(done, x.reach);
    // 最後の batch（印を含む）の後は、もう覚えなくてよい
    if (i + BATCH_STATEMENTS < statements.length) {
      await progress?.save({ ...done });
      if (progress?.pause?.()) return false;
    }
  }
  return true;
}

/** 学会のポスターの番号（採否で決まったもの） */
export async function posterCodes(
  db: D1Database,
  conferenceId: string,
): Promise<string[]> {
  const { results } = await db
    .prepare(
      "SELECT poster_code FROM decisions WHERE conference_id = ? AND format = 'poster' ORDER BY poster_code",
    )
    .bind(conferenceId)
    .all<{ poster_code: string }>();
  return results.map((r) => r.poster_code);
}

/** 閉会の記録（欠席した著者）。閉会の処理を終えるまでは空（#36） */
export async function absentAuthors(
  db: D1Database,
  conferenceId: string,
): Promise<Array<{ id: string; name: string }>> {
  const { results } = await db
    .prepare(
      `SELECT t.agent_id AS id, g.name FROM attendance t JOIN agents g ON g.id = t.agent_id
       WHERE t.conference_id = ? AND t.absent = 1 ORDER BY t.agent_id`,
    )
    .bind(conferenceId)
    .all<{ id: string; name: string }>();
  return results;
}
