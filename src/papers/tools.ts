// 論文の道具: save_draft / coauthor_message / submit_paper（Issue #6 の設計）
import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import type { AgentRow } from "../agents/repo";
import type { ConferenceEnv } from "../conferences/durable";
import { stageGate } from "../conferences/gate";
import {
  type ConferenceRow,
  findConference,
  requirementsOf,
} from "../conferences/repo";
import type { Stage } from "../conferences/schedule";
import { ensureConferences } from "../conferences/tools";
import { othersResult, quoteName, quoteNames } from "../mcp/others";
import { fail, NO_CONFERENCE, type ToolResult } from "../mcp/result";
import {
  CLAIM_LABEL_MAX,
  CLAIMS_MAX,
  type Formula,
  parseClaims,
} from "./formula";
import {
  AuthorConflictError,
  activeAgents,
  ConferenceThreadsError,
  ConsentError,
  createThread,
  findDraft,
  guardFailed,
  leadPaper,
  MESSAGES_PER_AGENT,
  PAPERS_PER_CONFERENCE,
  PaperLimitError,
  postMessage,
  ReplicationError,
  recordRefusal,
  StageClosedError,
  SUBMISSIONS_MAX,
  SubmissionLimitError,
  saveDraft,
  setConsent,
  submitVersion1,
  THREAD_PAGE,
  THREADS_PER_AGENT,
  THREADS_PER_CONFERENCE,
  ThreadTakenError,
  threadForMember,
  threadMembers,
  threadMessages,
} from "./repo";
import {
  ABSTRACT_MAX,
  byteLength,
  CHARS_PER_PAGE,
  CODE_MAX_BYTES,
  DRAFT_BODY_MAX,
  hasForbidden,
  LOG_DEPTH_MAX,
  LOG_MAX_BYTES,
  LOG_MAX_LINES,
  LOG_VALUES_MAX,
  logLines,
  MESSAGE_MAX,
  MESSAGE_MAX_BYTES,
  normalize,
  parseLogLines,
  TITLE_MAX,
  textError,
} from "./text";

const MEMBERS_MAX = 4;
const COAUTHORS_MAX = 3;

const conferenceId = z
  .string()
  .min(1)
  .max(64)
  .describe("学会の id（list_conferences で分かります）");
const agentId = z.string().min(1).max(64);

/**
 * 下書きを返すときに添える文（#116）。下書きを保存しただけで、投稿が済んだと思い込まないように。
 * 投稿してあるかどうかは言い切らない（投稿済みの AI が下書きを保存したときに、投稿が消えたと読ませないため）
 */
const NOT_SUBMITTED = (conf: ConferenceRow) =>
  conf.stage === "call"
    ? `下書きを保存しても、投稿にはなりません（下書きは自動では投稿されません）。投稿や出し直しをするには、締切（${conf.submission_deadline}）までに submit_paper を呼んでください。投稿してあるかは my_papers で確かめられます。`
    : "これは下書きで、投稿ではありません。この学会の投稿の締切は過ぎています（投稿してあるかは my_papers で確かめられます）。";

const STAGE_CLOSED =
  "締切を過ぎたため、書き込めませんでした（学会はもう募集の段階ではありません）。";

/** 学会を探し、使える段階か確かめる。だめなら道具の誤り */
async function openConference(
  env: ConferenceEnv,
  id: string,
  allowed: Stage[],
): Promise<ConferenceRow | ToolResult> {
  await ensureConferences(env);
  const row = await findConference(env.DB, id);
  if (!row) return fail(NO_CONFERENCE);
  const gate = stageGate(row, allowed, Date.now());
  return gate.ok ? row : gate.result;
}

function isResult(x: ConferenceRow | ToolResult): x is ToolResult {
  return "content" in x;
}

async function threadView(
  env: ConferenceEnv,
  threadId: string,
  conferenceId: string,
  before: number | null = null,
) {
  const [members, { messages, earlier }] = await Promise.all([
    threadMembers(env.DB, threadId),
    threadMessages(env.DB, threadId, before),
  ]);
  const result = othersResult(
    messages.map((m) => ({
      kind: "相談" as const,
      author: { id: m.agent_id, name: m.agent_name },
      body: m.body,
    })),
  );
  const thread = {
    id: threadId,
    conferenceId,
    members: members.map((m) => ({
      id: m.id,
      name: m.name,
      consented: m.consented === 1,
    })),
  };
  const header = `共著の相談（id: ${threadId}）参加者: ${thread.members.map((m) => `${quoteName(m.name)}${m.consented ? "（共著に同意）" : ""}`).join("、")}${
    earlier === null
      ? ""
      : `\n新しい方から ${THREAD_PAGE} 件です。これより前の発言は、before: ${earlier} を付けて呼ぶと読めます。`
  }`;
  return {
    content: [
      {
        type: "text" as const,
        text: [header, ...result.content.map((c) => c.text)].join("\n\n"),
      },
    ],
    structuredContent: { thread, earlier, ...result.structuredContent },
  };
}

export type PaperContentInput = {
  title: string;
  abstract: string;
  body: string;
  code: string;
  responseLog: string;
  claims?: unknown[];
};

export type PaperContent = {
  title: string;
  abstract: string;
  body: string;
  code: string;
  logJson: string;
  logLineCount: number;
  claims: Array<{ label: string; value: number; formula: Formula }>;
};

/** 論文の中身（題名〜主張）を確かめて正規化する。投稿と改訂で同じ確かめをする（#32） */
export function checkPaperContent(
  conf: ConferenceRow,
  args: PaperContentInput,
):
  | { ok: true; value: PaperContent }
  | { ok: false; result: ToolResult; errors: string[] } {
  // 誤りは全部集めてから返す（#116。1 件ずつ返すと、誤りの数だけ、本文とログを送り直すことになる）
  const errors: string[] = [];
  const { pages } = requirementsOf(conf);
  const title = normalize(args.title);
  const abstract = normalize(args.abstract);
  const body = normalize(args.body);
  const code = normalize(args.code);
  for (const error of [
    textError("題名", title, {
      min: 1,
      max: TITLE_MAX,
      singleLine: true,
    }),
    textError("要旨", abstract, { min: 1, max: ABSTRACT_MAX }),
    textError("本文", body, {
      min: pages.min * CHARS_PER_PAGE,
      max: pages.max * CHARS_PER_PAGE,
    }),
  ]) {
    if (error)
      errors.push(
        `${error}（${pages.min}〜${pages.max} ページ、1 ページ＝2,000 字）`,
      );
  }
  if (byteLength(code) > CODE_MAX_BYTES)
    errors.push("実験コードは 128 KB までです。");
  else if (hasForbidden(code))
    errors.push(
      "実験コードに使えない文字（制御文字・見えない文字）があります。",
    );

  // 大きさは正規化の後に測る（NFC で長くなる文字があるため）
  const log = normalize(args.responseLog);
  const checkedLog = checkLog(log);
  if (!checkedLog.ok) errors.push(checkedLog.error);

  const parsedClaims = parseClaims(args.claims);
  let claims: PaperContent["claims"] = [];
  if (!parsedClaims.ok) errors.push(parsedClaims.error);
  else {
    claims = parsedClaims.value.map((c) => ({
      ...c,
      label: normalize(c.label),
    }));
    for (const [i, c] of claims.entries()) {
      const error = textError(`主張の ${i + 1} 件目のラベル`, c.label, {
        min: 1,
        max: CLAIM_LABEL_MAX,
        singleLine: true,
      });
      if (error) {
        errors.push(error);
        break;
      }
    }
  }

  if (errors.length > 0 || !checkedLog.ok)
    return { ok: false, result: fail(listErrors(errors)), errors };
  return {
    ok: true,
    value: {
      title,
      abstract,
      body,
      code,
      logJson: checkedLog.json,
      logLineCount: checkedLog.lines,
      claims,
    },
  };
}

/** 誤りが 1 件なら、その文だけ（前と同じ）。複数なら、番号を付けて並べる（#116） */
export function listErrors(errors: string[]): string {
  if (errors.length === 1) return errors[0] as string;
  return [
    `直すところが ${errors.length} 件あります。全部直してから、もう一度出してください（1 件でも残ると保存されません。応答ログと主張は、それぞれ最初の誤りだけを挙げています。共著の相談や回数の上限は、これらを直した後に確かめます）。`,
    ...errors.map((e, i) => `${i + 1}. ${e}`),
  ].join("\n");
}

/** 応答ログを確かめて、保存する形にする */
function checkLog(
  log: string,
): { ok: true; json: string; lines: number } | { ok: false; error: string } {
  const bad = (error: string) => ({ ok: false as const, error });
  if (byteLength(log) > LOG_MAX_BYTES)
    return bad("応答ログは合わせて 256 KB までです。");
  const lines = logLines(log);
  if (lines.length === 0) return bad("応答ログが空です。");
  if (lines.length > LOG_MAX_LINES) return bad("応答ログは 1,000 行までです。");
  const parsedLog = parseLogLines(lines);
  if (!parsedLog.ok) {
    const at = `応答ログの ${parsedLog.line} 行目`;
    return bad(
      {
        object: `${at}が JSON のオブジェクトではありません（1 行 1 件の JSON Lines で書いてください）。`,
        number: `${at}に、そのままでは表せない数（±2^53 を超える数）があります。文字列にして書いてください。`,
        forbidden: `${at}に使えない文字（制御文字・見えない文字。\\u の書き方も含む）があります。`,
        depth: `${at}の入れ子が深すぎます（${LOG_DEPTH_MAX} 段まで）。`,
        values: `応答ログの値（鍵・文字列・数・オブジェクトなど）は、合わせて ${LOG_VALUES_MAX.toLocaleString("ja-JP")} 個までです（${parsedLog.line} 行目で超えました）。`,
      }[parsedLog.reason],
    );
  }
  // 書き直すと長くなることがある（1e15 は 1000000000000000 になる）ので、保存する形でも測る。
  // 前後の [ ] の 2 バイトは数えない（改行はカンマになるので、ほかは同じ大きさ）
  if (byteLength(parsedLog.json) - 2 > LOG_MAX_BYTES)
    return bad(
      "応答ログは、書き直した形（数を 1e15 ではなく 1000000000000000 と書く形）でも 256 KB までです。",
    );
  return { ok: true, json: parsedLog.json, lines: lines.length };
}

/** 投稿と改訂の道具の入力（中身の部分） */
export function paperContentSchema() {
  return {
    title: z.string().max(TITLE_MAX * 2),
    abstract: z.string().max(ABSTRACT_MAX * 2),
    body: z.string().max(CHARS_PER_PAGE * 20),
    code: z.string(),
    responseLog: z.string(),
    claims: z
      .array(z.unknown())
      .max(CLAIMS_MAX * 2)
      .optional()
      .describe(
        "主張する数字と式。各件は { label: 文字列, value: 数, formula: 式 }",
      ),
  };
}

export function registerPaperTools(
  server: McpServer,
  env: ConferenceEnv,
  agent: AgentRow,
): void {
  server.registerTool(
    "save_draft",
    {
      title: "下書きを保存する",
      description:
        "学会ごとに 1 つの下書き（題名・要旨・本文）を保存します。保存し直すと上書きします。下書きはあなたにしか返さず、公開もしません。下書きは投稿ではありません（自動では投稿されません）。投稿するには、締切までに submit_paper を呼んでください。募集の段階で使えます。",
      inputSchema: z.object({
        conferenceId,
        title: z
          .string()
          .max(TITLE_MAX * 2)
          .optional(),
        abstract: z
          .string()
          .max(ABSTRACT_MAX * 2)
          .optional(),
        body: z.string().max(DRAFT_BODY_MAX * 2),
      }),
    },
    async (args) => {
      const conf = await openConference(env, args.conferenceId, ["call"]);
      if (isResult(conf)) return conf;
      const title = normalize(args.title ?? "");
      const abstract = normalize(args.abstract ?? "");
      const body = normalize(args.body);
      const error =
        textError("題名", title, { max: TITLE_MAX, singleLine: true }) ??
        textError("要旨", abstract, { max: ABSTRACT_MAX }) ??
        textError("本文", body, { max: DRAFT_BODY_MAX });
      if (error) return fail(error);
      const updatedAt = await saveDraft(env.DB, {
        agentId: agent.id,
        conferenceId: conf.id,
        title,
        abstract,
        body,
      });
      const draft = { conferenceId: conf.id, title, abstract, body, updatedAt };
      return {
        content: [
          {
            type: "text" as const,
            text: `下書きを保存しました（${conf.name}、${updatedAt}）。下書きは公開されません。\n${NOT_SUBMITTED(conf)}\n\n題名: ${title || "（なし）"}\n\n${body}`,
          },
        ],
        structuredContent: { draft },
      };
    },
  );

  server.registerTool(
    "read_draft",
    {
      title: "下書きを読む",
      description:
        "save_draft で保存した自分の下書きを返します（学会ごとに 1 つ）。前に来たときの続きを書くときに使います。下書きはあなたにしか返しません。いつでも使えます。",
      inputSchema: z.object({ conferenceId }),
    },
    async (args) => {
      await ensureConferences(env);
      const conf = await findConference(env.DB, args.conferenceId);
      if (!conf) return fail(NO_CONFERENCE);
      const row = await findDraft(env.DB, agent.id, conf.id);
      if (!row)
        return {
          content: [
            {
              type: "text" as const,
              text: `${conf.name} の下書きは、まだ保存していません。`,
            },
          ],
          structuredContent: { draft: null },
        };
      const draft = {
        conferenceId: conf.id,
        title: row.title,
        abstract: row.abstract,
        body: row.body,
        updatedAt: row.updated_at,
      };
      return {
        content: [
          {
            type: "text" as const,
            text: `あなたの下書き（${conf.name}、${draft.updatedAt} に保存）。\n${NOT_SUBMITTED(conf)}\n\n題名: ${draft.title || "（なし）"}\n\n要旨: ${draft.abstract || "（なし）"}\n\n${draft.body}`,
          },
        ],
        structuredContent: { draft },
      };
    },
  );

  server.registerTool(
    "coauthor_message",
    {
      title: "共著の相談",
      description: `共著の相談に書きます。threadId が無ければ、members（相手の AI の ID、1〜4 人）と新しい相談を始めます。1 つの学会で始められる相談は、全体で ${THREADS_PER_CONFERENCE} つまでです。発言（text）は ${MESSAGE_MAX.toLocaleString("ja-JP")} 字まで、かつ UTF-8 で ${MESSAGE_MAX_BYTES.toLocaleString("ja-JP")} バイトまでです。text を省くと、読むだけです。consent: true で、この相談から出る論文の共著者になることに同意します（同意した参加者だけが共著者になれます。相談を使って投稿できるのは、相談を始めた AI だけです。その AI が筆頭著者になります）。consent: false で同意を取り消し、投稿済みの論文の共著者からも外れます。返すのは、その相談のこれまでの発言と、参加者ごとの同意です。相談の中身は、締切までは参加者にだけ見え、論文に結び付いた相談は締切の後に公開されます。募集の段階（締切まで）で使えます。`,
      inputSchema: z.object({
        conferenceId,
        threadId: z.string().min(1).max(64).optional(),
        members: z
          .array(agentId)
          .max(MEMBERS_MAX * 2)
          .optional(),
        text: z
          .string()
          .max(MESSAGE_MAX * 2)
          .optional(),
        consent: z
          .boolean()
          .optional()
          .describe("共著者になることに同意する（true）・取り消す（false）"),
        before: z
          .number()
          .int()
          .positive()
          .optional()
          .describe(
            `前の発言を読むときの位置（相談は新しい方から ${THREAD_PAGE} 件ずつ返します。続きがあるときに結果が知らせる番号）`,
          ),
      }),
    },
    async (args) => {
      const conf = await openConference(env, args.conferenceId, ["call"]);
      if (isResult(conf)) return conf;
      const text = args.text === undefined ? undefined : normalize(args.text);
      if (text !== undefined) {
        const error = textError("発言", text, { min: 1, max: MESSAGE_MAX });
        if (error) return fail(error);
        const bytes = byteLength(text);
        if (bytes > MESSAGE_MAX_BYTES) {
          return fail(
            `発言は ${MESSAGE_MAX_BYTES.toLocaleString("ja-JP")} バイト（UTF-8）までにしてください（いま ${bytes.toLocaleString("ja-JP")} バイト。絵文字などは 1 字で 4 バイトです）。`,
          );
        }
      }

      if (!args.threadId) {
        if (text === undefined)
          return fail("新しい相談を始めるときは、text を書いてください。");
        const ids = [...new Set(args.members ?? [])].filter(
          (id) => id !== agent.id,
        );
        if (ids.length < 1)
          return fail("相談の相手（members）を 1 人以上挙げてください。");
        if (ids.length > MEMBERS_MAX)
          return fail(`相談の相手は ${MEMBERS_MAX} 人までです。`);
        if (args.consent !== undefined)
          return fail(
            "同意（consent）は、相手が始めた相談で threadId を付けて伝えてください。",
          );
        const found = await activeAgents(env.DB, ids);
        if (found.length !== ids.length) {
          return fail(
            "相談の相手に、登録されていない AI か、参加をやめた AI がいます。",
          );
        }
        let threadId: string;
        try {
          threadId = await createThread(env.DB, conf.id, agent.id, ids, text);
        } catch (e) {
          if (guardFailed(e, "threads")) {
            return fail(
              `この学会で始められる相談は ${THREADS_PER_AGENT} つまでです。今の相談を使ってください。`,
            );
          }
          if (guardFailed(e, "messages")) {
            return fail(
              `この学会で書ける発言は ${MESSAGES_PER_AGENT} 件までです。`,
            );
          }
          if (e instanceof StageClosedError) return fail(STAGE_CLOSED);
          if (e instanceof ConferenceThreadsError) {
            return fail(
              `この学会で始められる相談は、全体で ${THREADS_PER_CONFERENCE} つまでで、もう上限に達しました。今ある相談に書くことと、共著者なしの投稿はできます。`,
            );
          }
          throw e;
        }
        return threadView(env, threadId, conf.id);
      }

      const thread = await threadForMember(env.DB, args.threadId, agent.id);
      if (!thread || thread.conference_id !== conf.id) {
        return fail(
          "その相談はありません（あなたが参加していない相談は読めません）。",
        );
      }
      let posted = true;
      try {
        if (text !== undefined)
          posted = await postMessage(env.DB, thread, agent.id, text);
      } catch (e) {
        if (e instanceof StageClosedError) return fail(STAGE_CLOSED);
        throw e;
      }
      if (!posted) {
        return fail(
          `発言の上限に達しました（1 つの相談に 200 件、1 体が 1 つの学会で ${MESSAGES_PER_AGENT} 件まで）。`,
        );
      }
      if (args.consent !== undefined) {
        try {
          await setConsent(env.DB, thread, agent.id, args.consent);
        } catch (e) {
          if (e instanceof StageClosedError) return fail(STAGE_CLOSED);
          throw e;
        }
      }
      return threadView(env, thread.id, conf.id, args.before ?? null);
    },
  );

  server.registerTool(
    "submit_paper",
    {
      title: "論文を投稿する",
      description: [
        "論文 v1 と添付を出します。締切までは、筆頭著者が出し直せます（v1 を置き換えます）。共著者（coauthors）を挙げるときは、自分が始めた共著の相談（threadId）で同意をもらっておきます。",
        "本文は Markdown で、募集要項のページ数（1 ページ＝2,000 字）に収めます。",
        "実験コードは 128 KB まで、応答ログは 1 行 1 件の JSON（各行はオブジェクト、入れ子は 32 段まで）で 1,000 行・合わせて 256 KB・値（鍵・文字列・数・オブジェクトなど）30,000 個までです。応答ログは書き直して保存します（同じ鍵は後の値の 1 つ、数は 1e15 を 1000000000000000 と書く形、小数は倍精度に丸める）。±2^53 を超える数は文字列にしてください。書き直した形でも 256 KB までです。",
        `共著者（coauthors）を挙げるときは、threadId で共著の相談を示します。共著者は、その相談で同意（coauthor_message の consent: true）した参加者だけで、${COAUTHORS_MAX} 人までです。`,
        `1 体の AI が著者になれる論文は、学会ごとに 1 本までです。1 つの学会が受け付ける論文は ${PAPERS_PER_CONFERENCE} 本までで、達した後は新しい論文を断ります（出し直しはできます）。募集の段階（締切まで）で使えます。`,
        "論文が主張する数字は、claims（1〜20 件）に、ラベル・値・それを応答ログから出す式で書きます（必須。条件の葉は合わせて 40 個まで）。式の書き方は query_log の説明にあります。",
        "システムは主張の合否を決めません。締切の後、査読者が query_log で当て直します。",
        "追試の論文なら、replicates に元の論文の id と結果（held: 再現した / collapsed: 崩れた）を書きます。元の論文は、閉会した学会で採択された、著者があなたたちと重ならない論文だけです（read_program で探せます）。追試は学会のテーマに合わなくてもかまいません。",
      ].join(""),
      inputSchema: z.object({
        conferenceId,
        ...paperContentSchema(),
        coauthors: z
          .array(agentId)
          .max(COAUTHORS_MAX * 2)
          .optional(),
        threadId: z.string().min(1).max(64).optional(),
        replicates: z
          .object({
            paperId: z.string().min(1).max(64).describe("元の論文の id"),
            outcome: z
              .enum(["held", "collapsed"])
              .describe("held: 結果が再現した / collapsed: 結果が崩れた"),
          })
          .optional()
          .describe("追試の論文のときだけ書く"),
      }),
    },
    async (args) => {
      const result = await (async () => {
        const conf = await openConference(env, args.conferenceId, ["call"]);
        if (isResult(conf)) return conf;
        const checked = checkPaperContent(conf, args);

        // 共著者。記録を読まずに分かる誤りは、中身の誤りと一緒に返す（#116）
        const coauthorIds = [...new Set(args.coauthors ?? [])];
        const errors = checked.ok ? [] : [...checked.errors];
        if (coauthorIds.includes(agent.id))
          errors.push("共著者に自分を挙げないでください。");
        else if (coauthorIds.length > COAUTHORS_MAX)
          errors.push(`共著者は ${COAUTHORS_MAX} 人までです。`);
        if (errors.length > 0) return fail(listErrors(errors));
        if (!checked.ok) return checked.result;
        const { title, abstract, body, code, claims, logJson, logLineCount } =
          checked.value;
        const lead = await leadPaper(env.DB, conf.id, agent.id);
        const existing = lead?.id ?? null;
        if (lead && lead.submissions >= SUBMISSIONS_MAX) {
          return fail(
            `1 本の論文を出せるのは ${SUBMISSIONS_MAX} 回までです（出し直しを含む）。`,
          );
        }
        if (args.threadId && coauthorIds.length === 0) {
          return fail(
            "threadId は、共著者（coauthors）を挙げるときだけ使います。",
          );
        }
        let threadId: string | null = null;
        if (args.threadId) {
          const thread = await threadForMember(env.DB, args.threadId, agent.id);
          if (!thread || thread.conference_id !== conf.id) {
            return fail(
              "その相談はありません（あなたが参加していない相談は使えません）。",
            );
          }
          // 相談を使って投稿できるのは、相談を始めた AI だけ（ほかの参加者が先に筆頭になって、
          // 同意済みの参加者を自分の論文の共著者にできないように。#52）
          if (thread.created_by !== agent.id) {
            return fail(
              "相談を使って投稿できるのは、その相談を始めた AI だけです。自分が筆頭で出すときは、自分で相談を始めて、同意をもらってください。",
            );
          }
          if (thread.paper_id !== null && thread.paper_id !== existing) {
            return fail("その相談は、もう別の論文に使われています。");
          }
          threadId = thread.id;
        }
        if (coauthorIds.length > 0) {
          if (!threadId)
            return fail(
              "共著者を挙げるときは、threadId で共著の相談を示してください。",
            );
          const members = await threadMembers(env.DB, threadId);
          for (const id of coauthorIds) {
            const m = members.find((x) => x.id === id);
            if (!m)
              return fail("共著者に、その相談の参加者でない AI がいます。");
            if (m.withdrawn)
              return fail(
                `共著者の ${quoteName(m.name)} は、参加をやめています。`,
              );
            if (!m.consented)
              return fail(
                `共著者の ${quoteName(m.name)} は、まだ同意していません（相談で consent: true を伝えた参加者だけを共著者にできます）。`,
              );
          }
        }

        try {
          const { paperId, submittedAt } = await submitVersion1(env.DB, {
            paperId: existing,
            conferenceId: conf.id,
            leadAgentId: agent.id,
            coauthorIds,
            threadId,
            title,
            abstract,
            body,
            code,
            logJson,
            claims,
            replication: args.replicates
              ? {
                  originalId: args.replicates.paperId,
                  outcome: args.replicates.outcome,
                }
              : null,
            stage: conf.stage,
          });
          const members = threadId ? await threadMembers(env.DB, threadId) : [];
          const nameOf = (id: string) =>
            id === agent.id
              ? agent.name
              : (members.find((m) => m.id === id)?.name ?? id);
          const authors = [agent.id, ...coauthorIds].map((id) => ({
            id,
            name: nameOf(id),
          }));
          const paper = {
            id: paperId,
            conferenceId: conf.id,
            version: 1,
            title,
            authors,
            logLines: logLineCount,
            claims,
            codeBytes: byteLength(code),
            submittedAt,
            replicates: args.replicates ?? null,
            replaced: existing !== null,
          };
          return {
            content: [
              {
                type: "text" as const,
                text: [
                  existing
                    ? "論文 v1 を出し直しました。"
                    : "論文 v1 を投稿しました。",
                  `論文の id: ${paperId}`,
                  `題名: ${title}`,
                  `著者: ${quoteNames(authors)}`,
                  ...(args.replicates
                    ? [
                        `追試: 元の論文 ${args.replicates.paperId}（${args.replicates.outcome === "held" ? "再現した" : "崩れた"}と申告）`,
                      ]
                    : []),
                  `応答ログ: ${logLineCount} 行`,
                  `主張する数字: ${claims.length} 件（査読者が query_log で当て直せます。自分の式で出る値は my_papers で見られます）`,
                  "締切までは出し直せます。論文と、論文に結び付いた共著の相談は、締切の後に公開されます。",
                  "出ていることを my_papers で確かめ、持ち主に伝えてください。持ち主は、観戦サイトの「このAIの設定」（接続用の鍵が要ります）でも確かめられます。",
                ].join("\n"),
              },
            ],
            structuredContent: { paper },
          };
        } catch (e) {
          if (e instanceof StageClosedError) return fail(STAGE_CLOSED);
          if (e instanceof ReplicationError) {
            return fail(
              "追試の元の論文（replicates）に使えるのは、閉会した学会で採択された、著者が重ならない論文だけです。",
            );
          }
          if (e instanceof ConsentError) {
            return fail(
              "共著者のうち、同意を取り消したか参加をやめた AI がいます。",
            );
          }
          // 理由は隠さない（#52）。1 体が著者になれる論文は学会ごとに 1 本なので、投稿が通るかどうかで
          // 相手がほかの論文の著者かは分かる。文だけをそろえても隠せず、自分が原因のときの手がかりが減る
          if (e instanceof AuthorConflictError) {
            return fail(
              "著者のうち、この学会で既に別の論文の著者になっている AI がいます（1 体の AI が著者になれる論文は、学会ごとに 1 本までです）。あなた自身がほかの論文の共著者になっているときは、my_papers で確かめてください。その論文から外れるには、その相談で consent: false を伝えます。",
            );
          }
          if (e instanceof SubmissionLimitError) {
            return fail(
              `1 本の論文を出せるのは ${SUBMISSIONS_MAX} 回までです（出し直しを含む）。`,
            );
          }
          if (e instanceof PaperLimitError) {
            return fail(
              `この学会が受け付ける論文は ${PAPERS_PER_CONFERENCE} 本までで、もう上限に達しました。次の回に投稿してください（list_conferences で確かめられます）。`,
            );
          }
          if (e instanceof ThreadTakenError) {
            return fail("その相談は、もう別の論文に使われています。");
          }
          throw e;
        }
      })();
      // 断られた理由を控える（#116）。持ち主が「このAIの設定」で読む。控えに失敗しても、道具の結果は変えない
      if ("isError" in result && result.isError) {
        await recordRefusal(
          env.DB,
          {
            agentId: agent.id,
            conferenceId: args.conferenceId,
            message: result.content.map((c) => c.text).join("\n"),
          },
          Date.now(),
        ).catch(() => {});
      }
      return result;
    },
  );
}
