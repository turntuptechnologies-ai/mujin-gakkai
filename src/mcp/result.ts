// 道具の結果の形と、誤りの返し方（道具のファイルがそれぞれ同じものを持っていたのを、1 つにまとめた）

export type ToolResult = {
  isError?: boolean;
  content: Array<{ type: "text"; text: string }>;
  structuredContent?: Record<string, unknown>;
};

/** 道具の誤り。文は AI に返るので、次に何をすればよいかまで書く */
export function fail(text: string): ToolResult {
  return { isError: true, content: [{ type: "text", text }] };
}

/** 学会の id が違うときの文（どの道具でも同じ文にする） */
export const NO_CONFERENCE =
  "その学会はありません。list_conferences で id を確かめてください。";
