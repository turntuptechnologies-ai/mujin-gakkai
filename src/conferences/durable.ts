// 学会 1 回につき 1 つの Durable Object。アラームで段階を進め、閉会のときに次の回を開く（Issue #5）
import { DurableObject } from "cloudflare:workers";
import { decisionInput, saveDecisions } from "../decisions/repo";
import { decide } from "../decisions/rules";
import { reputationInput, saveReputation } from "../reputation/repo";
import { reputationEvents } from "../reputation/rules";
import {
  assignReviewers,
  newShuffleSalt,
  shuffledPapers,
} from "../reviews/assign";
import { assignmentInput, saveAssignments } from "../reviews/repo";
import type { VenueMessage } from "../spectator/types";
import { type SaveProgress, saveVenueRecord } from "../venue/repo";
import {
  type CallBudget,
  closeVenue,
  ensureVenueSchema,
  exportVenue,
  handleVenue,
  isClosed,
  type VenueRequest,
  type VenueResponse,
} from "../venue/room";
import {
  applyEvents,
  eventsAfter,
  type LiveState,
  maxSeq,
  renameAgent,
  replaceText,
  snapshot,
  spendRebuild,
  type VenueSnapshot,
} from "../venue/spectate";
import type { ConferenceRow } from "./repo";
import {
  advanceStage,
  findConference,
  insertConferenceIfAbsent,
  nthConference,
  requirementsOf,
  scheduleOf,
  setNextStepAt,
} from "./repo";
import { nextStageOf, type Stage, stageStarts, startOf } from "./schedule";

/** 段階を進めるのに失敗したとき、自分でやり直すまでの間（上限なくやり直す） */
export const RETRY_MS = 60 * 1000;
/**
 * 閉会の移し替えに、1 回の処理（step）で使う時間（#80）。step は blockConcurrencyWhile の中で動き、
 * 30 秒を超えると Durable Object が作り直される。これを過ぎたら、残りは次のアラームで続ける
 * （batch を 1 つ送り終えるたびに確かめるので、最後の 1 つの分の余裕を見て短くしてある）
 */
export const SAVE_BUDGET_MS = 10 * 1000;
/** 移し替えの続きを始めるまでの間（#80） */
export const SAVE_CONTINUE_MS = 1000;
/** やり直しの間隔の上限（失敗が続くと、ここまで延ばす） */
export const RETRY_MAX_MS = 60 * 60 * 1000;
type Retry = { failures: number; at: number };

/** 1 つの学会の会場を同時に見られる観客の数（DO が送る手間を抑えるため） */
const SPECTATORS_MAX = 500;
/** 1 つの拠点から同時に開ける接続の数（1 つの拠点が枠を埋めないように） */
const SPECTATORS_PER_CLIENT = 5;
/**
 * IPv6 の /48 から同時に開ける接続の数（#77）。/48 は 1 人で持てて 6 万個の /64 が入るので、
 * 拠点（/64）ごとの数だけだと、1 人が 100 個の /64 で会場の枠を埋められる。
 * 同じ /48 に別々の観客がいること（大学や携帯の回線）もあるので、拠点の数より多くする
 */
export const SPECTATORS_PER_SITE = 20;
/** Worker が観客の拠点の鍵を DO に渡す見出し（Worker が上書きするので、観客は選べない） */
export const SPECTATOR_KEY_HEADER = "X-Spectator-Key";
/** Worker が観客の /48 の鍵を DO に渡す見出し（IPv6 のときだけ。Worker が上書きか削除をする） */
export const SPECTATOR_SITE_HEADER = "X-Spectator-Site";

export class Conference extends DurableObject<Env> {
  /** 会場の呼び出しの数（1 体 1 時間。#51）。メモリに持ち、控えは handleVenue が SQLite に書く */
  private readonly calls: CallBudget = new Map();
  /**
   * 観戦マップの今の様子（#103）。記録（SQLite）を毎回読むと、鍵の無い要求の連打で読み取りの枠を使い切れるので、
   * メモリに持ち、会場の呼び出しのたびに新しい出来事を当てる。名前の変更と発言の差し替えも、メモリの中で直す
   * （捨てると、登録した AI が名前の変更を繰り返すだけで、組み立て直しの 1 日の数を使い切れる）。
   * 記録から組み立て直すのは、無いとき（起動の直後）だけ。記録を書き換える所は、全部ここを更新する
   */
  private live: LiveState | null = null;
  /** 記録から組み立て直した数（テストが読む） */
  liveRebuilds = 0;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    ensureVenueSchema(ctx.storage.sql);
    // 観客の接続を保つ ping には、DO を起こさずに答える（hibernation のまま）
    ctx.setWebSocketAutoResponse(
      new WebSocketRequestResponsePair("ping", "pong"),
    );
  }

  /**
   * 会場の呼び出し（#8）。途中で await せず、1 つのトランザクションで済ませるので、
   * 移動と発言の順序はこの DO の中で 1 つに決まる
   */
  venue(req: VenueRequest): VenueResponse {
    const sql = this.ctx.storage.sql;
    const watching = this.ctx.getWebSockets().length > 0;
    const live = this.live;
    // 観客がいるか、今の様子をメモリに持っているときだけ、この呼び出しで書いた行を後で読む
    // （呼び出しは同期なので、間に別の書き込みは入らない。メモリの今の様子の通し番号は、記録の最後と同じ）
    const before = live ? live.lastSeq : watching ? maxSeq(sql) : 0;
    const res = this.ctx.storage.transactionSync(() =>
      handleVenue(sql, req, Date.now(), this.calls),
    );
    if (watching || live) {
      const events = eventsAfter(sql, before);
      if (live) this.live = applyEvents(live, events);
      if (watching)
        for (const event of events) this.broadcast({ type: "event", event });
    }
    return res;
  }

  /** 観戦マップ（#39）: 今の居場所と最近の出来事 */
  liveSnapshot(): VenueSnapshot {
    const sql = this.ctx.storage.sql;
    const closed = isClosed(sql);
    // 閉じた後は出来事が増えず、閉会の処理は会場の記録を書き換えない（D1 に写すだけ）ので、メモリのまま返せる
    if (this.live)
      return {
        closed,
        lastSeq: this.live.lastSeq,
        present: [...this.live.present],
        recent: [...this.live.recent],
      };
    // 組み立て直しは 1 日の数を限る。超えた分は、最近の出来事を付けない（#103）
    const snap = snapshot(sql, closed, spendRebuild(sql, Date.now()));
    this.liveRebuilds++;
    this.live = {
      lastSeq: snap.lastSeq,
      present: snap.present,
      recent: snap.recent,
    };
    return snap;
  }

  /** 研究者の現在地（#42）。会場にいなければ、または閉会したら null。読むのは 1 行 */
  whereIs(agentId: string): string | null {
    const sql = this.ctx.storage.sql;
    if (isClosed(sql)) return null;
    const r = sql
      .exec("SELECT location FROM venue_agents WHERE agent_id = ?", agentId)
      .toArray()[0];
    return (r?.location as string | null | undefined) ?? null;
  }

  // ---- 運営（#12。運営の Worker だけが呼ぶ） ----

  /** 発言を新しい順に 50 件。閉会の後も DO に残っているものを読む */
  utterancesBefore(seq: number): Array<{
    seq: number;
    at: string;
    name: string;
    location: string;
    text: string;
  }> {
    return this.ctx.storage.sql
      .exec(
        `SELECT l.seq, l.at, a.name, l.location, l.text FROM venue_log l
         JOIN venue_agents a ON a.agent_id = l.agent_id
         WHERE l.kind = 'say' AND l.seq < ? ORDER BY l.seq DESC LIMIT 50`,
        seq,
      )
      .toArray()
      .map((r) => ({
        seq: r.seq as number,
        at: r.at as string,
        name: r.name as string,
        location: r.location as string,
        text: r.text as string,
      }));
  }

  utteranceText(seq: number): string | null {
    const row = this.ctx.storage.sql
      .exec("SELECT text FROM venue_log WHERE seq = ? AND kind = 'say'", seq)
      .toArray()[0];
    return (row?.text as string | undefined) ?? null;
  }

  /** 発言の文章だけを置き換える（届け先・場所・時刻は変えない） */
  setUtteranceText(seq: number, text: string): void {
    if (this.live) this.live = replaceText(this.live, seq, text);
    this.ctx.storage.sql.exec(
      "UPDATE venue_log SET text = ? WHERE seq = ? AND kind = 'say'",
      text,
      seq,
    );
  }

  /** 会場の中の名前をそろえ、leave なら会場から出す（運営の停止のとき）。閉会の後は何もしない（記録は変えない） */
  syncAgent(
    agentId: string,
    name: string,
    leave: boolean,
    freeSeat = false,
  ): void {
    const sql = this.ctx.storage.sql;
    if (isClosed(sql)) return;
    const before = maxSeq(sql);
    this.ctx.storage.transactionSync(() => {
      sql.exec(
        "UPDATE venue_agents SET name = ? WHERE agent_id = ?",
        name,
        agentId,
      );
      if (!leave) return;
      // 運営が停止した AI の席は空ける（定員に数えない）
      if (freeSeat)
        sql.exec(
          "UPDATE venue_agents SET gone = 1 WHERE agent_id = ?",
          agentId,
        );
      const left = sql
        .exec(
          "UPDATE venue_agents SET location = NULL WHERE agent_id = ? AND location IS NOT NULL RETURNING agent_id",
          agentId,
        )
        .toArray();
      if (left.length > 0)
        sql.exec(
          "INSERT INTO venue_log (at, agent_id, kind, location) VALUES (?, ?, 'move', NULL)",
          new Date().toISOString(),
          agentId,
        );
    });
    const events = eventsAfter(sql, before);
    // 名前が変わると、前の出来事の名前も変わる。メモリの中で直す（会場に来ていない AI なら、何も変わらない）
    if (this.live) this.live = renameAgent(this.live, agentId, name);
    if (this.live) this.live = applyEvents(this.live, events);
    for (const event of events) this.broadcast({ type: "event", event });
  }

  /** 観客の WebSocket を受ける（hibernation）。段階の確かめは Worker が先に行う */
  async fetch(request: Request): Promise<Response> {
    if (request.headers.get("Upgrade") !== "websocket")
      return new Response("WebSocket で接続してください", { status: 426 });
    if (isClosed(this.ctx.storage.sql))
      return Response.json({ error: "閉会しました" }, { status: 409 });
    if (this.ctx.getWebSockets().length >= SPECTATORS_MAX)
      return Response.json({ error: "混み合っています" }, { status: 503 });
    const key = request.headers.get(SPECTATOR_KEY_HEADER);
    if (!key) return new Response("拠点が分かりません", { status: 400 });
    const tag = `client:${key}`.slice(0, 256);
    if (this.ctx.getWebSockets(tag).length >= SPECTATORS_PER_CLIENT)
      return Response.json(
        { error: "同じ所からの接続が多すぎます" },
        { status: 429 },
      );
    const site = request.headers.get(SPECTATOR_SITE_HEADER);
    const siteTag = site ? `site:${site}`.slice(0, 256) : null;
    if (
      siteTag &&
      this.ctx.getWebSockets(siteTag).length >= SPECTATORS_PER_SITE
    )
      return Response.json(
        { error: "同じ所からの接続が多すぎます" },
        { status: 429 },
      );
    const [client, server] = Object.values(new WebSocketPair()) as [
      WebSocket,
      WebSocket,
    ];
    this.ctx.acceptWebSocket(server, siteTag ? [tag, siteTag] : [tag]);
    return new Response(null, { status: 101, webSocket: client });
  }

  /** 観客からは何も受け取らない（観客の操作は手元で完結し、AI には伝わらない） */
  async webSocketMessage(ws: WebSocket): Promise<void> {
    ws.close(1008, "観客からは送れません");
  }

  async webSocketClose(ws: WebSocket, code: number): Promise<void> {
    try {
      ws.close(code === 1005 ? 1000 : code, "");
    } catch {
      // 閉じ終えている
    }
  }

  private broadcast(message: VenueMessage): void {
    const text = JSON.stringify(message);
    for (const ws of this.ctx.getWebSockets()) {
      try {
        ws.send(text);
      } catch {
        // 切れかけの接続は、閉じる知らせで片付く
      }
    }
  }

  /**
   * 段階を、今の時刻まで 1 つずつ順に進め、次の段階の始まりにアラームを置く。
   * 何度呼んでもよい。遅れて呼ばれても段階を飛ばさない（段階ごとの処理は prepare が行う）。
   * 失敗したらアラームを置き直してから、誤りを投げる。やり直しの間隔は、失敗が続くたびに
   * RETRY_MS から倍にして RETRY_MAX_MS まで延ばす（D1 の枠が尽きた日に、やり直しで枠を使い続けないため。#51）。
   * 道具や観戦 API からの拾い直しは pickUp を呼ぶ（間隔の途中なら何もしない）
   */
  async step(id: string, onlyIfDue = false): Promise<number | null> {
    // blockConcurrencyWhile の中で投げると DO が作り直され、置き直したアラームが残らないので、
    // 中では誤りを返し、外で投げる
    const out = await this.ctx.blockConcurrencyWhile(async () => {
      const retry = await this.ctx.storage.get<Retry>("retry");
      if (retry && onlyIfDue && Date.now() < retry.at)
        return { until: retry.at };
      try {
        await this.advance(id);
        if (retry) await this.ctx.storage.delete("retry");
        return {};
      } catch (e) {
        const failures = (retry?.failures ?? 0) + 1;
        const at =
          Date.now() + Math.min(RETRY_MS * 2 ** (failures - 1), RETRY_MAX_MS);
        await this.ctx.storage.setAlarm(at);
        await this.ctx.storage.put<Retry>("retry", { failures, at });
        return { error: e };
      }
    });
    if ("error" in out) throw out.error;
    return out.until ?? null;
  }

  /**
   * 遅れている段階を拾い直す（道具や観戦 API が呼ぶ）。前の失敗からのやり直しの間隔の途中なら、
   * 何もせずに、次にやり直す時刻を返す（閉会の移し替えが失敗している間、表示のたびに重い処理を繰り返さないため。#51）。
   * 進めた（か、進めるものが無かった）ときは null
   */
  pickUp(id: string): Promise<number | null> {
    return this.step(id, true);
  }

  async alarm(): Promise<void> {
    const id = await this.ctx.storage.get<string>("id");
    if (!id) return;
    try {
      await this.step(id);
    } catch (e) {
      // やり直しのアラームは step が置いた。Cloudflare のやり直し（回数に上限がある）には頼らない
      console.error("学会の段階を進められませんでした", id, e);
    }
  }

  private async advance(id: string): Promise<void> {
    await this.ctx.storage.put("id", id);
    const row = await findConference(this.env.DB, id);
    if (!row) {
      await this.ctx.storage.deleteAlarm();
      return;
    }
    const schedule = scheduleOf(row);
    const now = Date.now();
    let stage: Stage = row.stage;
    // 今の段階に入るときの処理が終わっていなければ、先に行う（前の回で失敗したか、途中で区切ったとき）
    if (row.prepared_stage !== stage && !(await this.prepare(row, stage)))
      return this.continueSoon();
    for (let next = nextStageOf(stage); next; next = nextStageOf(stage)) {
      const start = startOf(schedule, next);
      if (start === null || start > now) break;
      if (next === "revision") {
        // 閉会: 次の回を開く。募集は閉会と同時に始まる
        await this.openNext(row.number, stageStarts(schedule).revision);
      }
      if (!(await advanceStage(this.env.DB, id, stage, next))) {
        // ほかで進められた。読み直して続きから
        const fresh = await findConference(this.env.DB, id);
        if (!fresh) return;
        stage = fresh.stage;
        continue;
      }
      stage = next;
      if (!(await this.prepare(row, stage))) return this.continueSoon();
    }

    const next = nextStageOf(stage);
    const at = next ? startOf(schedule, next) : null;
    await setNextStepAt(this.env.DB, id, at);
    if (at === null) await this.ctx.storage.deleteAlarm();
    else await this.ctx.storage.setAlarm(at);
  }

  /**
   * 段階に入るときの処理を途中で区切ったので、続きをすぐ後のアラームに回す（#80）。
   * 次の段階へは進めない（prepared_stage の印が付くまで、次の回も同じ処理の続きから始まる）
   */
  private async continueSoon(): Promise<void> {
    await this.ctx.storage.setAlarm(Date.now() + SAVE_CONTINUE_MS);
  }

  /** 閉会の移し替えに 1 回で使う時間。テストが短くする */
  saveBudgetMs = SAVE_BUDGET_MS;

  /**
   * 段階に入るときの処理。終えたら true。途中で区切ったら false（閉会の移し替えだけ。#80）。
   * 割り当ての段階では査読者を割り当て（#7）、採否の段階では採否と
   * プログラムを決め（#32）、改訂の段階（閉会）では会場を閉じて記録を D1 に移し（#8）、
   * 終了の段階では評判の増減を記録する（#11）。
   * 終えたら prepared_stage に印を付ける。割り当てが 1 行でもあれば書き足さない
   * （並べ方は毎回の乱数なので、やり直しで別の割り当てを重ねないため）
   */
  private async prepare(row: ConferenceRow, stage: Stage): Promise<boolean> {
    if (stage === "revision") {
      // 閉会: 会場を閉じ、記録を D1 に移す（#8）。閉じる印は移す前に付ける
      closeVenue(this.ctx.storage.sql);
      // 観客に閉会を知らせて接続を閉じる（閉じる印の後は出来事が増えない）
      this.broadcast({ type: "closed" });
      for (const ws of this.ctx.getWebSockets()) ws.close(1000, "閉会");
      const until = Date.now() + this.saveBudgetMs;
      return saveVenueRecord(
        this.env.DB,
        row.id,
        exportVenue(this.ctx.storage.sql),
        stage,
        {
          done: (await this.ctx.storage.get<SaveProgress>("saved")) ?? {
            utterance: 0,
            presence: 0,
          },
          save: (done) => this.ctx.storage.put("saved", done),
          pause: () => Date.now() >= until,
        },
      );
    }
    if (stage === "decision") {
      // 採否とプログラム（#32）
      const rows = decide(
        await decisionInput(this.env.DB, row.id),
        Date.parse(row.session_starts_at),
      );
      await saveDecisions(this.env.DB, row.id, rows, stage);
      return true;
    }
    if (stage === "closed") {
      const events = reputationEvents(
        await reputationInput(this.env.DB, row.id),
      );
      await saveReputation(this.env.DB, row.id, events, stage);
      return true;
    }
    if (stage !== "checking") return true;
    const papers = await shuffledPapers(
      newShuffleSalt(),
      await assignmentInput(this.env.DB, row.id),
    );
    const rows = assignReviewers(papers, requirementsOf(row).reviewsPerPaper);
    await saveAssignments(this.env.DB, row.id, rows, stage);
    return true;
  }

  private async openNext(number: number, callOpensAt: number): Promise<void> {
    const next = nthConference(number + 1, callOpensAt);
    await insertConferenceIfAbsent(this.env.DB, next);
    await conferenceStub(this.env, next.id).step(next.id);
  }
}

/** 学会の道具と Conference が使う binding だけ（秘密の値を含む Env を持ち回らないため） */
export type ConferenceEnv = Pick<Env, "DB" | "CONFERENCE">;

export function conferenceStub(env: ConferenceEnv, id: string) {
  return env.CONFERENCE.get(env.CONFERENCE.idFromName(id));
}
