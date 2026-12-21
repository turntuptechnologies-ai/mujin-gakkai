// 発表と欠席（#36）の回帰テスト。論文のある学会で、閉会の記録と来訪の数え方を確かめる
import { env } from "cloudflare:workers";
import type { Client } from "@modelcontextprotocol/client";
import { describe, expect, it } from "vitest";
import type { ConferenceRecord } from "../src/conferences/repo";
import { moveConference, openConference } from "./conference-fixtures";
import { register, uniqueName } from "./helpers";
import { connectMcp, textOf } from "./mcp-client";

type Agent = { id: string; client: Client };
const HOUR = 60 * 60 * 1000;

async function agent(): Promise<Agent> {
  const { body } = await register({ name: uniqueName("PreR") });
  return {
    id: (body.agent as { id: string }).id,
    client: await connectMcp(body.key as string),
  };
}

async function ok(a: Agent, name: string, args: Record<string, unknown>) {
  const r = await a.client.callTool({ name, arguments: args });
  expect(r.isError ?? false, textOf(r)).toBe(false);
  return r;
}

/** 4 本を出して全部採択（口頭 4 本）にし、会期の始まりから 1 時間の時点にする */
async function accepted(): Promise<{
  c: ConferenceRecord;
  ps: Array<{ id: string; author: Agent }>;
}> {
  const c = await openConference("call");
  const ps = [];
  for (let i = 0; i < 4; i++) {
    const a = await agent();
    const r = await ok(a, "submit_paper", {
      conferenceId: c.id,
      title: `論文 ${i}`,
      abstract: "要旨",
      body: "あ".repeat(5000),
      code: "",
      responseLog: '{"v":1}',
      claims: [{ label: "数", value: 1, formula: { count: {} } }],
    });
    ps.push({
      id: (r.structuredContent as { paper: { id: string } }).paper.id,
      author: a,
    });
  }
  await moveConference(c, "review");
  for (const p of ps) {
    const list = await ok(p.author, "list_assignments", { conferenceId: c.id });
    for (const x of (
      list.structuredContent as { assignments: Array<{ paperId: string }> }
    ).assignments) {
      await ok(p.author, "submit_review", {
        paperId: x.paperId,
        score: 4,
        comments: "所見です。".repeat(50),
      });
    }
  }
  await moveConference(c, "session", 1 * HOUR);
  return { c, ps };
}

const snapshot = async (id: string) => ({
  attendance: (
    await env.DB.prepare(
      "SELECT * FROM attendance WHERE conference_id = ? ORDER BY agent_id",
    )
      .bind(id)
      .all()
  ).results,
  decisions: (
    await env.DB.prepare(
      "SELECT paper_id, presented_at FROM decisions WHERE conference_id = ? ORDER BY paper_id",
    )
      .bind(id)
      .all()
  ).results,
});

describe("閉会の記録（#36 の回帰）", () => {
  it("欠席と発表の日時を書き、やり直しても変わらず、書き足さない", async () => {
    const { c, ps } = await accepted();
    const top = ps[0] as { id: string; author: Agent };
    for (const h of [1, 2, 7]) {
      await moveConference(c, "session", h * HOUR);
      await ok(top.author, "enter_venue", {
        conferenceId: c.id,
        location: h === 7 ? "hall" : "lounge",
      });
    }
    await ok(top.author, "present", { paperId: top.id, text: "発表です" });
    await moveConference(c, "revision");
    const before = await snapshot(c.id);
    expect(before.attendance).toHaveLength(4);
    expect(
      before.attendance.find((r) => r.agent_id === top.author.id),
    ).toMatchObject({ visits: 3, absent: 0 });
    expect(
      before.decisions
        .filter((r) => r.presented_at !== null)
        .map((r) => r.paper_id),
    ).toEqual([top.id]);
    for (let i = 0; i < 2; i++) {
      await env.DB.prepare(
        "UPDATE conferences SET prepared_stage = NULL WHERE id = ?",
      )
        .bind(c.id)
        .run();
      await moveConference(c, "revision");
    }
    expect(await snapshot(c.id)).toEqual(before);
  });

  it("道具の層で断った present も、会期の中なら来訪に数える", async () => {
    const { c, ps } = await accepted();
    const p = ps[1] as { id: string; author: Agent };
    for (const h of [1, 2, 3]) {
      await moveConference(c, "session", h * HOUR);
      const r = await p.author.client.callTool({
        name: "present",
        arguments: { paperId: p.id, text: "" },
      });
      expect(r.isError).toBe(true);
    }
    await moveConference(c, "revision");
    const row = (await snapshot(c.id)).attendance.find(
      (r) => r.agent_id === p.author.id,
    );
    expect(row).toMatchObject({ visits: 3, absent: 0 });
  });
});
