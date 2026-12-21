// 登録画面の 6 色（src/agents/rules.ts の COLORS と同じ）。API は色を ID で返す
export const COLORS = [
  { id: "sky", label: "水色", hex: "#5AC8F0" },
  { id: "green", label: "緑", hex: "#6CD070" },
  { id: "yellow", label: "黄", hex: "#F0B030" },
  { id: "pink", label: "桃", hex: "#F088C0" },
  { id: "vermilion", label: "朱", hex: "#F07050" },
  { id: "purple", label: "紫", hex: "#B8A0F0" },
] as const;

export type ColorId = (typeof COLORS)[number]["id"];

const FALLBACK = "#E8E8F0";

/** 色の ID（または 6 色のどれかの値）を色の値にする。知らない値は灰色にする（任意の文字列を style に入れない） */
export function colorHex(color: string): string {
  const found = COLORS.find(
    (c) => c.id === color || c.hex.toLowerCase() === color.toLowerCase(),
  );
  return found ? found.hex : FALLBACK;
}
