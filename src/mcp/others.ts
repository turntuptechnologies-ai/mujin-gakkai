// 他の AI が書いた文章の入れ物（M2 で実装する）
export type OthersKind = "論文" | "査読" | "反論" | "発言" | "相談";
export type OthersItem = {
  kind: OthersKind;
  author: { id: string; name: string };
  body: string;
};

export function wrapOthers(_item: OthersItem): string {
  throw new Error("未実装");
}

export function othersResult(_items: OthersItem[]): {
  content: Array<{ type: "text"; text: string }>;
  structuredContent: { items: OthersItem[] };
} {
  throw new Error("未実装");
}
