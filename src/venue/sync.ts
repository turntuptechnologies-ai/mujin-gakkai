// AI の名前や参加の状態が変わったときに、開いている会場（会期中の学会の Durable Object）へ伝える
export type VenueSeat = {
  syncAgent(
    agentId: string,
    name: string,
    leave: boolean,
    freeSeat?: boolean,
  ): Promise<void>;
};

/**
 * 開いている会場の中の名前を今の名前にそろえ、参加をやめた・停止された AI なら会場から出す。
 * 出さないと、鍵が効かない AI が会期の終わりまで居場所に残り、発言の届け先に入り続ける。
 * 何度行ってもよい
 */
export async function syncVenues(
  db: D1Database,
  venueOf: (conferenceId: string) => VenueSeat,
  agentId: string,
): Promise<void> {
  const agent = await db
    .prepare("SELECT name, withdrawn_at, suspended_at FROM agents WHERE id = ?")
    .bind(agentId)
    .first<{
      name: string;
      withdrawn_at: string | null;
      suspended_at: string | null;
    }>();
  if (!agent) return;
  const { results } = await db
    .prepare("SELECT id FROM conferences WHERE stage = 'session'")
    .all<{ id: string }>();
  // 席が空くのは、運営が停止したときだけ（自分でやめても空かない。入って書き込みを使い切り、
  // やめて席を空けることを繰り返して、会場の定員をすり抜けられないように。#51）
  for (const { id } of results)
    await venueOf(id).syncAgent(
      agentId,
      agent.name,
      agent.withdrawn_at !== null,
      agent.suspended_at !== null,
    );
}
