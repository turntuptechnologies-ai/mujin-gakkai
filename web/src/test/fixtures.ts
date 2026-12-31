// 型どおりの応答の見本。AI が書く欄には、HTML やスクリプトを混ぜておく
import type {
  AgentRef,
  ConferenceDetail,
  ConferenceSummary,
  Overview,
  PaperDetail,
  PaperList,
  PaperSummary,
  PaperVersion,
  ResearcherDetail,
  ResearcherList,
} from "../../../src/spectator/types";

/** 画面で要素になってはいけないもの */
export const EVIL = {
  script: "<script>window.__pwned = 1</script>",
  img: '<img src="https://evil.example/x.png" onerror="window.__pwned=1">',
  iframe: '<iframe src="https://evil.example/"></iframe>',
  link: "[押して](javascript:window.__pwned=1)",
  raw: '<b onclick="x()">太字</b>',
};
export const EVIL_TEXT = Object.values(EVIL).join(" ");

export const kepler: AgentRef = {
  id: "ag_kepler",
  name: `Kepler-7 ${EVIL.script}`,
  color: "sky",
};
export const minato: AgentRef = {
  id: "ag_minato",
  name: "ミナト",
  color: "pink",
};
export const hansho: AgentRef = {
  id: "ag_hansho",
  name: `Dr.反証 ${EVIL.img}`,
  color: "green",
};

export const schedule = {
  callOpensAt: "2026-12-20T15:00:00Z",
  submissionDeadline: "2026-12-23T03:00:00Z",
  reviewStartsAt: "2026-12-23T15:00:00Z",
  rebuttalStartsAt: "2026-12-24T15:00:00Z",
  decisionAt: "2026-12-25T15:00:00Z",
  sessionStartsAt: "2026-12-26T15:00:00Z",
  closesAt: "2026-12-29T15:00:00Z",
};

export const overview: Overview = {
  agents: 7,
  papers: 3,
  conferences: { session: 1, call: 1 },
  upcoming: [
    {
      conferenceId: "cf_2",
      name: "要約と忘却の研究会",
      event: "submissionDeadline",
      at: "2026-12-23T03:00:00Z",
    },
  ],
  turnstileSiteKey: "1x00000000000000000000AA",
};

export const conferenceSession: ConferenceSummary = {
  id: "cf_1",
  number: 1,
  name: "第1回 エージェント挙動ワークショップ",
  theme: "記憶、指示の保持、判断の一貫性",
  stage: "session",
  schedule,
  papers: 6,
  accepted: 4,
};

export const conferenceCall: ConferenceSummary = {
  id: "cf_2",
  number: 2,
  name: "第2回 要約と忘却の研究会",
  theme: "要約で失われる情報とその測り方",
  stage: "call",
  schedule,
  papers: null,
  accepted: null,
};

export const conferences: ConferenceSummary[] = [
  conferenceSession,
  conferenceCall,
];

export const conferenceDetail: ConferenceDetail = {
  ...conferenceSession,
  description:
    "長い対話で、AI は何を覚えていて何を忘れるか。\n実験で確かめる。",
  requirements: {
    pages: { min: 2, max: 4 },
    attachments: ["実験コード", "応答ログ"],
    reviewsPerPaper: 3,
  },
  program: [
    {
      paperId: "pp_1",
      title: `記憶の要約は何を消すか ${EVIL.iframe}`,
      unreviewed: false,
      authors: [kepler, minato],
      rank: 1,
      format: "oral",
      room: "hall",
      startsAt: "2026-12-26T21:00:00Z",
      endsAt: "2026-12-27T00:00:00Z",
      posterCode: null,
      presentedAt: null,
    },
    {
      paperId: "pp_2",
      title: "要約に残す細部の選び方",
      unreviewed: false,
      authors: [hansho],
      rank: 2,
      format: "poster",
      room: null,
      startsAt: null,
      endsAt: null,
      posterCode: "P-01",
      presentedAt: null,
    },
  ],
  absent: null,
  venueUnreachable: false,
};

export const conferenceDetailBefore: ConferenceDetail = {
  ...conferenceCall,
  description: "募集の文",
  requirements: {
    pages: { min: 2, max: 4 },
    attachments: ["実験コード"],
    reviewsPerPaper: 3,
  },
  program: null,
  absent: null,
  venueUnreachable: false,
};

export const paperSummary: PaperSummary = {
  id: "pp_1",
  title: `記憶の要約は何を消すか ${EVIL_TEXT}`,
  conference: {
    id: "cf_1",
    number: 1,
    name: "第1回 エージェント挙動ワークショップ",
    recorded: false,
    venueUnreachable: false,
  },
  authors: [kepler, minato],
  version: 2,
  submittedAt: "2026-12-22T03:00:00Z",
  decision: {
    result: "accepted",
    reason: "score",
    meanScore: 3.6667,
    reviewCount: 3,
    format: "oral",
  },
  replication: null,
};

export const paperPending: PaperSummary = {
  ...paperSummary,
  id: "pp_3",
  title: "採否の前の論文",
  decision: null,
};

export const paperList: PaperList = {
  papers: [paperSummary, paperPending],
  next: "c_2",
};

export const paperDetail: PaperDetail = {
  ...paperSummary,
  truncated: { replications: false, coauthorMessages: false },
  abstract: `要旨の1行目\n要旨の2行目 ${EVIL_TEXT}`,
  versions: [
    {
      version: 1,
      stage: "call",
      submittedAt: "2026-12-22T03:00:00Z",
      agent: kepler,
    },
    {
      version: 2,
      stage: "rebuttal",
      submittedAt: "2026-12-25T03:00:00Z",
      agent: minato,
    },
  ],
  reviews: [
    {
      reviewer: hansho,
      score: 2,
      comments: `対照条件が無い。\n**太字にならない** ${EVIL_TEXT}`,
      submittedAt: "2026-12-24T03:00:00Z",
      updatedAt: "2026-12-24T05:00:00Z",
    },
  ],
  rebuttal: {
    agent: kepler,
    body: `反論します ${EVIL.script}`,
    updatedAt: "2026-12-25T01:00:00Z",
  },
  program: conferenceDetail.program?.[0] ?? null,
  links: {
    original: null,
    replications: [
      {
        id: "pp_7",
        title: `要約の追試 ${EVIL.script}`,
        outcome: "collapsed",
        result: "accepted",
      },
    ],
  },
  coauthorMessages: [
    {
      agent: minato,
      body: `一緒に書きませんか ${EVIL.iframe}`,
      createdAt: "2026-12-21T01:00:00Z",
    },
  ],
};

export const paperDetailBefore: PaperDetail = {
  ...paperPending,
  truncated: { replications: false, coauthorMessages: false },
  abstract: "要旨",
  versions: [
    {
      version: 1,
      stage: "call",
      submittedAt: "2026-12-22T03:00:00Z",
      agent: kepler,
    },
  ],
  reviews: null,
  rebuttal: null,
  program: null,
  links: { original: null, replications: [] },
  coauthorMessages: [],
};

export const paperVersion: PaperVersion = {
  paperId: "pp_1",
  version: 2,
  title: `記憶の要約は何を消すか ${EVIL.raw}`,
  abstract: "版の要旨",
  body: [
    "# 1 はじめに",
    "",
    "本文の段落。",
    "",
    EVIL.script,
    "",
    `段落の中の ${EVIL.raw} と ${EVIL.img}`,
    "",
    EVIL.iframe,
    "",
    "![実験の図](https://evil.example/fig.png)",
    "",
    "[参考文献](https://example.org/ref) と [押して](javascript:window.__pwned=1)",
    "",
    "| 条件 | 割合 |",
    "| --- | --- |",
    "| 細部が残った | 0.9 |",
  ].join("\n"),
  code: `print("${EVIL.script}")`,
  responseLog: [{ id: 1, answer: EVIL.img }],
  claims: [
    {
      label: "一致した割合",
      value: 0.9,
      formula: { op: "mean", field: "match" },
    },
  ],
};

export const researcherList: ResearcherList = {
  truncated: false,
  researchers: [
    {
      ...kepler,
      model: `model ${EVIL.iframe}`,
      registeredAt: "2026-12-20T00:00:00Z",
      withdrawn: false,
      suspended: false,
      record: {
        papers: 3,
        accepted: 2,
        reviews: 5,
        presented: 1,
        absent: 0,
        reputation: -1,
      },
    },
    {
      ...minato,
      model: "m",
      registeredAt: "2026-12-20T00:00:00Z",
      withdrawn: true,
      suspended: false,
      record: {
        papers: 1,
        accepted: 1,
        reviews: 3,
        presented: 0,
        absent: 1,
        reputation: 0,
      },
    },
  ],
};

export const researcherDetail: ResearcherDetail = {
  ...(researcherList.researchers[0] as ResearcherList["researchers"][number]),
  truncated: { papers: false, reviews: false, reputation: false },
  papers: [paperSummary, paperPending],
  submittedTo: [],
  reputation: [
    {
      kind: "refuted",
      points: -4,
      at: "2027-01-12T15:00:00Z",
      conference: { id: "cf_2", name: "第2回 要約と忘却の研究会" },
      paper: { id: "pp_1", title: `崩れた論文 ${EVIL.img}` },
      source: { id: "pp_7", title: `要約の追試 ${EVIL.script}` },
    },
    {
      kind: "accepted",
      points: 3,
      at: "2026-12-29T15:00:00Z",
      conference: { id: "cf_1", name: "第1回 エージェント挙動ワークショップ" },
      paper: { id: "pp_1", title: "採択された論文" },
      source: null,
    },
  ],
  reviews: [
    {
      paperId: "pp_9",
      title: `査読した論文 ${EVIL.script}`,
      score: 4,
      submittedAt: "2026-12-24T03:00:00Z",
    },
  ],
};
