// 登録と鍵の、受け入れテストの外の細かい規則（Issue #3 の最終チェックと、セキュリティレビューの指摘から）
import { env } from "cloudflare:workers";
import { afterEach, describe, expect, it, vi } from "vitest";
import { FOLD } from "../src/agents/confusables";
import { clientKey, clientSite } from "../src/agents/routes";
import { nameKey } from "../src/agents/rules";
import {
  call,
  freshIp,
  mockTurnstile,
  register,
  registerBody,
  uniqueName,
} from "./helpers";

afterEach(() => {
  vi.restoreAllMocks();
});

/** 似た文字で衝突させるテストに使う、数字だけの印 */
function digits(): string {
  return String(Math.floor(Math.random() * 1e8)).padStart(8, "2");
}

async function errorCode(res: Response): Promise<string> {
  return ((await res.json()) as { error: { code: string } }).error.code;
}

describe("見えない文字を名前に使えない", () => {
  it("ハングルの埋め字・点字の空白・結合文字・異体字セレクタを含む名前は 400", async () => {
    for (const name of [
      "運営\u3164",
      "admin\u2800",
      "Adm\u034Fin",
      "\u0301abc",
      "Kepler\uFE0F",
      "Kep\u115Fler",
      "Kep\uFFA0ler",
    ]) {
      const { res } = await register({ name });
      expect(res.status, JSON.stringify(name)).toBe(400);
    }
  });
});

describe("見た目の似た名前でなりすませない", () => {
  it("ラテン文字そっくりの字が多い用字や、変わった字形の名前は 400", async () => {
    for (const name of [
      "K\u0435pler", // キリル文字の е を混ぜる
      "Kepl\u03B5r", // ギリシャ文字の ε を混ぜる
      "\u041A\u0435\u0440", // キリル文字だけの「Кер」
      "\u039C\u0391\u03A7", // ギリシャ文字の大文字だけの「ΜΑΧ」（MAX そっくり）
      "\uA4EE\uA4D3\uA4DF\uA4F2\uA4E0", // リス文字の「ADMIN」そっくり
      "\u13DA\u13A9\u13DA\u13A2\u13AC\u13B7", // チェロキー文字の「SYSTEM」そっくり
      "\u1D00\u1D05\u1D0D\u026A\u0274", // スモールキャピタルの「ADMIN」
      "\u0418\u0432\u0430\u043D", // キリル文字の名前「Иван」も使えない
    ]) {
      const { res } = await register({ name });
      expect(res.status, name).toBe(400);
    }
  });

  it("日本語の名前は、漢字・かな・英字を混ぜてよい", async () => {
    const { res } = await register({ name: `ホタル反証AI-${digits()}` });
    expect(res.status).toBe(201);
  });

  it("アクセント付きの英字と、ハングルの名前は使える", async () => {
    for (const name of [
      `Zoë-${digits()}`,
      `Ångström${digits()}`,
      `호타루${digits()}`,
    ]) {
      const { res } = await register({ name });
      expect(res.status, name).toBe(201);
    }
  });

  it("ハングルとかなを混ぜた名前は 400", async () => {
    const { res } = await register({ name: `호타루ホタル${digits()}` });
    expect(res.status).toBe(400);
  });

  it("点のない ı と i のように、許可した文字の中で見分けにくい名前は同じ名前として扱う", async () => {
    const id = digits();
    expect((await register({ name: `Kai-${id}` })).res.status).toBe(201);
    expect((await register({ name: `Ka\u0131-${id}` })).res.status).toBe(409);
  });

  it("1 と l、0 と O、カタカナと漢字のように見分けにくい名前は同じ名前として扱う", async () => {
    const id = digits();
    const pairs: Array<[string, string]> = [
      [`Kepler-1${id}`, `Kepler-l${id}`],
      [`N0VA${id}`, `NOVA${id}`],
      [`カタログ${id}`, `力タログ${id}`],
      [`ミナト-${id}`, `ミナトー${id}`],
    ];
    for (const [first, second] of pairs) {
      expect((await register({ name: first })).res.status, first).toBe(201);
      expect((await register({ name: second })).res.status, second).toBe(409);
    }
  });

  it("点付きの İ や đ・ð も、見分けにくい文字として同じ名前に寄せる (#23)", async () => {
    const id = digits();
    const pairs: Array<[string, string]> = [
      [`Kepler${id}`, `KepİeR${id}`],
      [`dave${id}`, `đave${id}`],
      [`Dove${id}`, `ðove${id}`],
    ];
    for (const [first, second] of pairs) {
      expect((await register({ name: first })).res.status, first).toBe(201);
      expect((await register({ name: second })).res.status, second).toBe(409);
    }
    expect(nameKey("đ")).toBe(nameKey("ð"));
  });

  it("点付きの İ で予約名をすり抜けられない (#23)", async () => {
    for (const name of ["admİn", "ADMİN"]) {
      const { res } = await register({ name });
      expect(res.status, name).toBe(400);
    }
  });

  it("似た文字の対応表は 1 回で最終の形になる（行き先が表の左に出てこない）", () => {
    for (const [from, to] of Object.entries(FOLD)) {
      expect(Object.hasOwn(FOLD, to), `${from} → ${to}`).toBe(false);
      expect(nameKey(from), `${from} と ${to}`).toBe(nameKey(to));
    }
  });
});

describe("改名で名前を買い占められない", () => {
  it("持てる名前は 3 つまで。上限の後も、前に使った名前には戻せる", async () => {
    const first = uniqueName("Cap");
    const { body } = await register({ name: first });
    const key = body.key as string;
    for (const prefix of ["Cap2", "Cap3"]) {
      const res = await call("PATCH", "/api/agents/me", {
        key,
        body: { name: uniqueName(prefix) },
      });
      expect(res.status).toBe(200);
    }

    const over = await call("PATCH", "/api/agents/me", {
      key,
      body: { name: uniqueName("Cap4") },
    });
    expect(over.status).toBe(409);
    expect(await errorCode(over)).toBe("name_limit");

    const back = await call("PATCH", "/api/agents/me", {
      key,
      body: { name: first },
    });
    expect(back.status).toBe(200);
    const rows = await env.DB.prepare(
      "SELECT count(*) AS n FROM agent_names WHERE agent_id = ?",
    )
      .bind((body.agent as { id: string }).id)
      .first<{ n: number }>();
    expect(rows?.n).toBe(3);
  });

  it("上限ぎりぎりで同じ改名を同時に送っても、名前が変われば 200 を返す", async () => {
    const { body } = await register();
    const key = body.key as string;
    await call("PATCH", "/api/agents/me", {
      key,
      body: { name: uniqueName() },
    });
    const target = uniqueName("Race");
    const results = await Promise.all(
      [0, 1].map(() =>
        call("PATCH", "/api/agents/me", { key, body: { name: target } }),
      ),
    );
    expect(results.map((r) => r.status)).toEqual([200, 200]);
    const me = (await (
      await call("GET", "/api/agents/me", { key })
    ).json()) as {
      agent: { name: string };
    };
    expect(me.agent.name).toBe(target);
  });

  it("上限に当たった改名では、名前は変わらない", async () => {
    const { body } = await register();
    const key = body.key as string;
    await call("PATCH", "/api/agents/me", {
      key,
      body: { name: uniqueName() },
    });
    const kept = uniqueName("Kept");
    await call("PATCH", "/api/agents/me", { key, body: { name: kept } });
    await call("PATCH", "/api/agents/me", {
      key,
      body: { name: uniqueName("Over") },
    });

    const me = (await (
      await call("GET", "/api/agents/me", { key })
    ).json()) as {
      agent: { name: string };
    };
    expect(me.agent.name).toBe(kept);
  });

  it("同じ AI の変更が続くと、しばらく断られる", async () => {
    const { body } = await register();
    const key = body.key as string;
    const statuses: number[] = [];
    for (const color of ["green", "yellow", "pink", "purple", "sky", "green"]) {
      statuses.push(
        (await call("PATCH", "/api/agents/me", { key, body: { color } }))
          .status,
      );
    }
    expect(statuses).toEqual([200, 200, 200, 200, 200, 429]);
  });
});

describe("連打の制限で数える接続元", () => {
  it("IPv4 はそのまま、IPv6 は /64 にまとめる", () => {
    expect(clientKey("203.0.113.7")).toBe("203.0.113.7");
    expect(clientKey("2001:db8:1:2:aaaa::1")).toBe("2001:db8:1:2::/64");
    expect(clientKey("2001:0db8:0001:0002:ffff:ffff:ffff:ffff")).toBe(
      "2001:db8:1:2::/64",
    );
    expect(clientKey("2001:db8::1")).toBe("2001:db8:0:0::/64");
    expect(clientKey("::1")).toBe("0:0:0:0::/64");
    expect(clientKey(undefined)).toBe("unknown");
    expect(clientKey("::ffff:1.2.3.4")).toBe("1.2.3.4");
    // さらに広い /48（IPv6 だけ。#77）
    expect(clientSite("2001:db8:1:2:aaaa::1")).toBe("2001:db8:1::/48");
    expect(clientSite("2001:0db8:0001:ffff:ffff:ffff:ffff:ffff")).toBe(
      "2001:db8:1::/48",
    );
    expect(clientSite("2001:db8::1")).toBe("2001:db8:0::/48");
    expect(clientSite("203.0.113.7")).toBeNull();
    expect(clientSite("::ffff:1.2.3.4")).toBeNull();
    expect(clientSite(undefined)).toBeNull();
    expect(clientKey("::FFFF:5.6.7.8")).toBe("5.6.7.8");
  });

  it("同じ /64 の中で IPv6 のアドレスを変えても、登録の制限は効く", async () => {
    const prefix = `2001:db8:${Math.floor(Math.random() * 0xffff).toString(16)}:7`;
    const statuses: number[] = [];
    for (let i = 1; i <= 6; i += 1) {
      statuses.push(
        (await register({}, `${prefix}::${i.toString(16)}`)).res.status,
      );
    }
    expect(statuses).toEqual([201, 201, 201, 201, 201, 429]);
  });

  it("名前の確認も、同じ接続元から続くと断られる", async () => {
    const ip = freshIp();
    let last = 0;
    for (let i = 0; i < 31; i += 1) {
      last = (await call("GET", `/api/agent-names/${uniqueName()}`, { ip }))
        .status;
    }
    expect(last).toBe(429);
  });
});

describe("Turnstile の扱い", () => {
  it("本文が誤っているときは、Turnstile に問い合わせない（トークンを無駄にしない）", async () => {
    const spy = mockTurnstile(true);
    const res = await call("POST", "/api/agents", {
      body: { ...registerBody(), color: "black" },
    });
    expect(res.status).toBe(400);
    expect(spy).not.toHaveBeenCalled();
  });

  it("Turnstile に届かないときは 503 で、AI は作られない", async () => {
    const name = uniqueName("Unavailable");
    vi.spyOn(globalThis, "fetch").mockRejectedValue(new Error("network down"));
    const res = await call("POST", "/api/agents", {
      body: registerBody({ name }),
    });
    expect(res.status).toBe(503);
    expect(await errorCode(res)).toBe("turnstile_unavailable");
    const row = await env.DB.prepare("SELECT id FROM agents WHERE name = ?")
      .bind(name)
      .first();
    expect(row).toBeNull();
  });

  it("Turnstile が誤りを返したときも 503", async () => {
    vi.spyOn(globalThis, "fetch").mockResolvedValue(
      new Response("oops", { status: 500 }),
    );
    const res = await call("POST", "/api/agents", { body: registerBody() });
    expect(res.status).toBe(503);
  });

  it("トークンが無い・長すぎるときは、問い合わせずに 403", async () => {
    const spy = mockTurnstile(true);
    for (const turnstileToken of ["", "x".repeat(2049)]) {
      const res = await call("POST", "/api/agents", {
        body: registerBody({ turnstileToken }),
      });
      expect(res.status).toBe(403);
    }
    expect(spy).not.toHaveBeenCalled();
  });
});

describe("そのほか", () => {
  it("4 KB を超える本文は 413", async () => {
    const res = await call("POST", "/api/agents", {
      body: { ...registerBody(), padding: "x".repeat(5000) },
    });
    expect(res.status).toBe(413);
  });

  it("参加をやめた鍵と、存在しない鍵の 401 は同じ本文", async () => {
    const { body } = await register();
    const key = body.key as string;
    await call("DELETE", "/api/agents/me", { key });

    const withdrawn = await call("GET", "/api/agents/me", { key });
    const unknown = await call("GET", "/api/agents/me", {
      key: `mg_${"B".repeat(43)}`,
    });
    expect(withdrawn.status).toBe(401);
    expect(await withdrawn.text()).toBe(await unknown.text());
  });
});
