import { DurableObject } from "cloudflare:workers";

/** 学会 1 回につき 1 つ。アラームで段階を進める（M3 で実装する） */
export class Conference extends DurableObject<Env> {
  async step(_id: string): Promise<void> {
    throw new Error("未実装");
  }
}
