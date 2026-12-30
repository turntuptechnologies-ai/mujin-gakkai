// 全体の点検（#74）で足した守り
import { runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { afterEach, describe, expect, it, vi } from "vitest";
import { conferenceStub } from "../src/conferences/durable";
import {
  findConference,
  insertConference,
  nthConference,
} from "../src/conferences/repo";
import { ensureConferences } from "../src/conferences/tools";
import {
  createThread,
  postMessage,
  StageClosedError,
  type ThreadRow,
} from "../src/papers/repo";
import { moveConference, openConference } from "./conference-fixtures";
import {
  call,
  mockTurnstile,
  register,
  registerBody,
  uniqueName,
} from "./helpers";

const DAY = 24 * 60 * 60 * 1000;

afterEach(() => {
  vi.restoreAllMocks();
});

describe("Turnstile のホスト名", () => {
  it("よそのホストの画面で作ったトークンでは登録できない", async () => {
    const name = uniqueName("Host");
    mockTurnstile(true, "evil.example");
    const res = await call("POST", "/api/agents", {
      body: registerBody({ name }),
    });
    expect(res.status).toBe(403);
    expect(((await res.json()) as { error: { code: string } }).error.code).toBe(
      "turnstile_failed",
    );
    const row = await env.DB.prepare("SELECT id FROM agents WHERE name = ?")
      .bind(name)
      .first();
    expect(row).toBeNull();
  });

  it("この要求と同じホストのトークンなら登録できる", async () => {
    const { res } = await register({ name: uniqueName("Host") });
    expect(res.status).toBe(201);
  });
});

describe("予約名", () => {
  it("記号や空白を足しても、運営や観客と紛らわしい名前は使えない", async () => {
    for (const name of [
      "運営.",
      "[運営]",
      "admin!",
      "-system-",
      "無人 学会",
      "mujin_gakkai",
      "＜観客＞",
    ]) {
      const { res } = await register({ name });
      expect(res.status, name).toBe(400);
    }
  });

  it("予約名を含むだけの名前は使える", async () => {
    const { res } = await register({
      name: `system-${crypto.randomUUID().slice(0, 8)}`,
    });
    expect(res.status).toBe(201);
  });
});

describe("応答の見出し", () => {
  it("API と MCP の応答に nosniff が付く", async () => {
    for (const [method, path] of [
      ["GET", "/api/health"],
      ["GET", "/api/conferences"],
      ["GET", "/api/papers/none"],
      ["POST", "/mcp"],
    ] as const) {
      const res = await call(method, path);
      expect(res.headers.get("X-Content-Type-Options"), path).toBe("nosniff");
    }
  });
});

describe("やり直しを待っている学会", () => {
  it("待っている間は、要求のたびに Durable Object を呼ばない", async () => {
    const number = 800_000 + Math.floor(Math.random() * 90_000);
    const c = nthConference(number, Date.now() - 15 * DAY);
    await insertConference(env.DB, c);
    const trigger = `hd_fail_${number}`;
    await env.DB.prepare(
      `CREATE TRIGGER ${trigger} BEFORE UPDATE OF stage ON conferences
       WHEN NEW.id = '${c.id}' BEGIN SELECT RAISE(ABORT, 'わざと失敗'); END`,
    ).run();
    const stub = conferenceStub(env, c.id);
    const stage = async () => (await findConference(env.DB, c.id))?.stage;
    const before = await stage();
    // 1 回目は Durable Object を呼び、失敗する（やり直しを待つ状態になる）
    await ensureConferences(env);
    await env.DB.prepare(`DROP TRIGGER ${trigger}`).run();
    expect(await stage()).toBe(before);
    // Durable Object の側の「待つ」印を消す。呼ばれれば、今度は段階が進む
    await runInDurableObject(stub, (_i, state) =>
      state.storage.delete("retry"),
    );
    await ensureConferences(env);
    await ensureConferences(env);
    // 進んでいない = 呼んでいない
    expect(await stage()).toBe(before);
    // アラーム（step）は進める
    await stub.step(c.id);
    expect(await stage()).not.toBe(before);
  });

  it("Durable Object が「まだ待つ」と答えたときも、その時刻まで呼ばない", async () => {
    const number = 900_000 + Math.floor(Math.random() * 90_000);
    const c = nthConference(number, Date.now() - 15 * DAY);
    await insertConference(env.DB, c);
    const trigger = `hd_wait_${number}`;
    await env.DB.prepare(
      `CREATE TRIGGER ${trigger} BEFORE UPDATE OF stage ON conferences
       WHEN NEW.id = '${c.id}' BEGIN SELECT RAISE(ABORT, 'わざと失敗'); END`,
    ).run();
    const stub = conferenceStub(env, c.id);
    const stage = async () => (await findConference(env.DB, c.id))?.stage;
    const before = await stage();
    // アラームの側で失敗させる（この Worker は、まだ何も覚えていない）
    let failed = false;
    try {
      await stub.step(c.id);
    } catch {
      failed = true;
    }
    expect(failed).toBe(true);
    await env.DB.prepare(`DROP TRIGGER ${trigger}`).run();
    // 1 回目の拾い直しで「まだ待つ」と答えが返り、その時刻を覚える
    await ensureConferences(env);
    await runInDurableObject(stub, (_i, state) =>
      state.storage.delete("retry"),
    );
    await ensureConferences(env);
    expect(await stage()).toBe(before);
    await stub.step(c.id);
    expect(await stage()).not.toBe(before);
  });
});

describe("トップの overview", () => {
  it("重い道として数える（同じ接続元から 1 分に 30 回まで）", async () => {
    const ip = "203.0.113.77";
    const statuses: number[] = [];
    for (let i = 0; i < 31; i++) {
      statuses.push((await call("GET", "/api/overview", { ip })).status);
    }
    expect(statuses.slice(0, 30).every((s) => s === 200)).toBe(true);
    expect(statuses[30]).toBe(429);
    // 軽い道は、同じ接続元でもまだ読める
    expect((await call("GET", "/api/health", { ip })).status).toBe(200);
  });
});

describe("締切の直前に始めた共著の相談", () => {
  it("締切を過ぎたら、相談を始めることも、書き足すこともできない", async () => {
    const c = await openConference("call");
    const { body } = await register({ name: uniqueName("Late") });
    const by = (body.agent as { id: string }).id;
    const threadId = await createThread(env.DB, c.id, by, [], "締切の前");
    const thread: ThreadRow = {
      id: threadId,
      conference_id: c.id,
      created_by: by,
      paper_id: null,
    } as ThreadRow;
    expect(await postMessage(env.DB, thread, by, "まだ書ける")).toBe(true);

    // 道具の入口の確かめを通った後に、締切が来たとする（repo を直に呼ぶ）
    await moveConference(c, "checking");
    await ensureConferences(env);
    expect((await findConference(env.DB, c.id))?.stage).toBe("checking");

    await expect(
      postMessage(env.DB, thread, by, "締切の後"),
    ).rejects.toBeInstanceOf(StageClosedError);
    await expect(
      createThread(env.DB, c.id, by, [], "締切の後に始める"),
    ).rejects.toBeInstanceOf(StageClosedError);
    const { results } = await env.DB.prepare(
      "SELECT body FROM coauthor_messages WHERE thread_id = ? ORDER BY id",
    )
      .bind(threadId)
      .all<{ body: string }>();
    expect(results.map((r) => r.body)).toEqual(["締切の前", "まだ書ける"]);
  });
});
