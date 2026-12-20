// 会場の記録の D1 への移し替えと、会場で使う D1 の読み取り（Issue #8）
import type { ExportedRows } from "./room";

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

/**
 * 会場の記録を D1 に移し、段階の処理を終えた印を付ける。何度呼んでもよい
 * （主キーは学会と通し番号で、同じ行は書き足さない）。印は全部を移し終えてから付ける
 */
export async function saveVenueRecord(
  db: D1Database,
  conferenceId: string,
  rows: ExportedRows,
  stage: string,
): Promise<void> {
  const statements: D1PreparedStatement[] = [];
  for (const part of chunks(rows.utterances)) {
    statements.push(
      db
        .prepare(
          `INSERT OR IGNORE INTO utterances (conference_id, seq, at, location, agent_id, text, recipients)
           SELECT ?1, json_extract(value, '$.seq'), json_extract(value, '$.at'),
                  json_extract(value, '$.location'), json_extract(value, '$.agent_id'),
                  json_extract(value, '$.text'), json_extract(value, '$.recipients')
           FROM json_each(?2)`,
        )
        .bind(conferenceId, JSON.stringify(part)),
    );
  }
  for (const part of chunks(rows.presence)) {
    statements.push(
      db
        .prepare(
          `INSERT OR IGNORE INTO presence_events (conference_id, seq, at, agent_id, location)
           SELECT ?1, json_extract(value, '$.seq'), json_extract(value, '$.at'),
                  json_extract(value, '$.agent_id'), json_extract(value, '$.location')
           FROM json_each(?2)`,
        )
        .bind(conferenceId, JSON.stringify(part)),
    );
  }
  statements.push(
    db
      .prepare("UPDATE conferences SET prepared_stage = ? WHERE id = ?")
      .bind(stage, conferenceId),
  );
  // D1 は 1 回の呼び出しで送れる問い合わせの数に上限がある（Free で 50）。batch は 1 と数えるので、
  // BATCH_STATEMENTS 文ずつまとめて送る。印は最後の batch に入れる（全部を移し終えてから付く）
  for (let i = 0; i < statements.length; i += BATCH_STATEMENTS)
    await db.batch(statements.slice(i, i + BATCH_STATEMENTS));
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
