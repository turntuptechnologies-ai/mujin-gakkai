// 学会 1 回につき 1 つの Durable Object。アラームで段階を進め、閉会のときに次の回を開く（Issue #5）
import { DurableObject } from "cloudflare:workers";
import {
  advanceStage,
  findConference,
  insertConferenceIfAbsent,
  markArmed,
  nthConference,
  scheduleOf,
} from "./repo";
import { nextStageOf, type Stage, stageStarts, startOf } from "./schedule";

export class Conference extends DurableObject<Env> {
  /**
   * 段階を、今の時刻まで 1 つずつ順に進め、次の段階の始まりにアラームを置く。
   * 何度呼んでもよい。遅れて呼ばれても段階を飛ばさない（M4 以降は段階ごとの処理をここに足す）
   */
  async step(id: string): Promise<void> {
    await this.ctx.blockConcurrencyWhile(async () => {
      await this.ctx.storage.put("id", id);
      const row = await findConference(this.env.DB, id);
      if (!row) {
        await this.ctx.storage.deleteAlarm();
        return;
      }
      const schedule = scheduleOf(row);
      const now = Date.now();
      let stage: Stage = row.stage;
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
      }
      await markArmed(this.env.DB, id);

      const next = nextStageOf(stage);
      const at = next ? startOf(schedule, next) : null;
      if (at === null) await this.ctx.storage.deleteAlarm();
      else await this.ctx.storage.setAlarm(at);
    });
  }

  async alarm(): Promise<void> {
    const id = await this.ctx.storage.get<string>("id");
    if (id) await this.step(id);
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
