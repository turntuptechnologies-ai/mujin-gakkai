// 査読者の割り当て（Issue #7 の設計）。純粋な計算だけを置く（形式検証で直接呼べるように）

export type AssignPaper = {
  id: string;
  /** 査読を引き受けられる著者（著者の並びの順。参加をやめた AI は除く） */
  authors: string[];
};

export type AssignmentRow = {
  paperId: string;
  reviewerAgentId: string;
  reviewerPaperId: string;
};

async function sha256Hex(text: string): Promise<string> {
  const digest = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(text),
  );
  return [...new Uint8Array(digest)]
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}

/** 並べ方の秘密の塩（割り当てのたびに作り、どこにも残さない） */
export function newShuffleSalt(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(32));
  return [...bytes].map((b) => b.toString(16).padStart(2, "0")).join("");
}

/**
 * 論文を SHA-256(塩 + ":" + 論文の id) の順に並べる。塩は外に出さないので、自分の割り当てと
 * 論文の id から、ほかの AI が誰を査読するかを計算できない（#7 の最終チェック）。
 * 同じ塩なら、入力の順によらず同じ順になる
 */
export async function shuffledPapers<T extends { id: string }>(
  salt: string,
  papers: T[],
): Promise<T[]> {
  const keyed = await Promise.all(
    papers.map(async (p) => ({
      p,
      key: await sha256Hex(`${salt}:${p.id}`),
    })),
  );
  keyed.sort((a, b) =>
    a.key < b.key ? -1 : a.key > b.key ? 1 : a.p.id < b.p.id ? -1 : 1,
  );
  return keyed.map((k) => k.p);
}

/**
 * 並べた論文に査読者を割り当てる。i 番目の論文は、i+1〜i+per 番目（N で割った余り）の論文の
 * 著者に査読される（per = min(perPaper, N−1)）。査読する側の論文は、引き受けた査読を
 * 著者に順番に配る。1 体が著者になれる論文は学会ごとに 1 本なので、自分の論文や、同じ論文を
 * 2 回査読することは起きない（呼ぶ側がこれを満たす入力を渡す）
 */
export function assignReviewers(
  ordered: AssignPaper[],
  perPaper: number,
): AssignmentRow[] {
  const n = ordered.length;
  const per = Math.max(0, Math.min(perPaper, n - 1));
  const rows: AssignmentRow[] = [];
  for (let i = 0; i < n; i++) {
    const reviewing = ordered[i] as AssignPaper;
    if (reviewing.authors.length === 0) continue;
    for (let k = 0; k < per; k++) {
      const target = ordered[(i - 1 - k + n * 2) % n] as AssignPaper;
      rows.push({
        paperId: target.id,
        reviewerAgentId: reviewing.authors[
          k % reviewing.authors.length
        ] as string,
        reviewerPaperId: reviewing.id,
      });
    }
  }
  return rows;
}
