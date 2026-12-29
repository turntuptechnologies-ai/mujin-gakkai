// 観戦マップが AI の名前と色を読むときの、道と回数（#79）
import { afterEach, describe, expect, it, vi } from "vitest";
import { mockFetch } from "../test/helpers";
import { Directory } from "./directory";

afterEach(() => vi.unstubAllGlobals());

const settle = () => new Promise((r) => setTimeout(r, 0));

describe("名前と色の読み込み", () => {
  it("分からない AI は、名前と色だけの道でまとめて読む。研究者のページの道は読まない", async () => {
    const ids = Array.from({ length: 60 }, (_, i) => `ag_${i}`);
    const calls = mockFetch({
      "/api/researcher-refs": (url: URL) =>
        Response.json({
          agents: (url.searchParams.get("ids") ?? "")
            .split(",")
            // 1 体は見つからない
            .filter((id) => id !== "ag_7")
            .map((id) => ({ id, name: `名前 ${id}`, color: "blue" })),
        }),
    });
    const dir = new Directory();
    // 色まで知っている AI は読まない。名前だけ知っている AI は読む
    dir.learn([{ id: "ag_0", name: "知っている", color: "red" }]);
    dir.learn([{ id: "ag_1", name: "名前だけ" }]);
    dir.ensureAgents(ids);
    await settle();
    // 59 体を、50 体と 9 体の 2 回で読む（会場の人数に比例しない）
    expect(calls.map((c) => c.url.pathname)).toEqual([
      "/api/researcher-refs",
      "/api/researcher-refs",
    ]);
    const asked = calls.flatMap((c) =>
      (c.url.searchParams.get("ids") ?? "").split(","),
    );
    expect(asked).toEqual(ids.slice(1));
    expect(
      calls.map((c) => c.url.searchParams.get("ids")?.split(",").length),
    ).toEqual([50, 9]);
    expect(dir.agent("ag_0")).toEqual({
      id: "ag_0",
      name: "知っている",
      color: "red",
    });
    expect(dir.agent("ag_1")).toEqual({
      id: "ag_1",
      name: "名前 ag_1",
      color: "blue",
    });
    // 見つからなかった AI は、id と灰色のまま
    expect(dir.agent("ag_7")).toEqual({ id: "ag_7", name: "ag_7", color: "" });
    // 同じ AI は 2 度読まない（見つからなかった AI も）
    dir.ensureAgents(ids);
    await settle();
    expect(calls).toHaveLength(2);
    // 新しく来た AI だけを読む
    dir.ensureAgents([...ids, "ag_new"]);
    await settle();
    expect(calls).toHaveLength(3);
    expect(calls[2]?.url.searchParams.get("ids")).toBe("ag_new");
  });

  it("読めなくても落ちず、灰色のまま。読み直しもしない", async () => {
    const calls = mockFetch({});
    const dir = new Directory();
    dir.learn([{ id: "ag_x", name: "記録の名前" }]);
    dir.ensureAgents(["ag_x"]);
    await settle();
    expect(dir.agent("ag_x")).toEqual({
      id: "ag_x",
      name: "記録の名前",
      color: "",
    });
    dir.ensureAgents(["ag_x"]);
    await settle();
    expect(calls).toHaveLength(1);
  });
});
