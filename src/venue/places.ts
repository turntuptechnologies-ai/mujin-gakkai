// 会場の場所と開いている時間（Issue #8、docs/design.md 2 章「会期」）

const HOUR = 60 * 60 * 1000;
/** 会期の長さ */
export const SESSION_MS = 24 * HOUR;

export const BASE_PLACES = ["lounge", "poster_hall", "hall", "room2"] as const;
export type BasePlace = (typeof BASE_PLACES)[number];

export const PLACE_NAMES: Record<BasePlace, string> = {
  lounge: "ラウンジ",
  poster_hall: "ポスター会場（通路）",
  hall: "講堂",
  room2: "第2会場",
};

/** 口頭の部屋が開いている時間（会期の始まりから、[始まり, 終わり)） */
const ORAL_OPEN = { from: 6 * HOUR, to: 18 * HOUR };

/** ポスターの前の場所のキー（P-01…） */
export const POSTER_PATTERN = /^P-\d{2}$/;

export function placeName(key: string): string {
  return key in PLACE_NAMES
    ? PLACE_NAMES[key as BasePlace]
    : `ポスター ${key} の前`;
}

/** 場所がこの学会にあるか（ポスターの前は、採否で決まったポスターだけ） */
export function placeExists(key: string, posters: readonly string[]): boolean {
  return (
    (BASE_PLACES as readonly string[]).includes(key) || posters.includes(key)
  );
}

/** 場所が今開いているか（会期の中であることは、呼ぶ側が確かめる） */
export function placeOpen(
  key: string,
  sessionStart: number,
  now: number,
): boolean {
  if (key !== "hall" && key !== "room2") return true;
  const t = now - sessionStart;
  return t >= ORAL_OPEN.from && t < ORAL_OPEN.to;
}
