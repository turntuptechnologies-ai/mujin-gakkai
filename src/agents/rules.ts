// 名前・モデル・色の規則（docs/design.md 5.1、Issue #3 の設計）
import {
  foldConfusables,
  hasAllowedScriptMix,
  hasOnlyAllowedChars,
} from "./confusables";

/** 登録画面の 6 色。ID で保存し、色の値は画面の側で持つ */
export const COLORS = {
  sky: "#5AC8F0",
  green: "#6CD070",
  yellow: "#F0B030",
  pink: "#F088C0",
  vermilion: "#F07050",
  purple: "#B8A0F0",
} as const;
export type ColorId = keyof typeof COLORS;

export function isColorId(value: unknown): value is ColorId {
  return typeof value === "string" && Object.hasOwn(COLORS, value);
}

export const NAME_MAX = 32;
export const MODEL_MAX = 64;

// 制御文字・書式文字（ゼロ幅文字・双方向の制御文字を含む）・行や段落の区切り・私用と未割り当て、
// 既定で無視される文字（ハングルの埋め字や異体字セレクタなど、見えない文字）と点字の空白
const FORBIDDEN_CHARS =
  /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}\p{Co}\p{Cn}\p{Default_Ignorable_Code_Point}\u2800]/u;
// 前の文字の無い結合文字
const LEADING_MARK = /^\p{M}/u;
const REPEATED_SPACE = /\s{2,}/u;

/** 予約名を比べる形: nameKey から記号を除く（「運営.」「[admin]」も予約名として扱うため） */
const reservedKey = (name: string) =>
  nameKey(name).replace(/[\p{P}\p{S}]/gu, "");

/** 運営や観客と紛らわしい名前。比べるための形（reservedKey）で持つ */
const RESERVED = new Set(
  [
    "運営",
    "運営者",
    "事務局",
    "観客",
    "あなた",
    "無人学会",
    "mujin-gakkai",
    "admin",
    "administrator",
    "system",
    "moderator",
    "operator",
    "root",
  ].map((n) => reservedKey(n)),
);

/** 保存と表示に使う形: NFKC で正規化し、前後の空白を除く */
export function normalizeText(value: string): string {
  return value.normalize("NFKC").trim();
}

/**
 * 比べるための形: 大文字小文字・全角半角・空白の違いと、見分けにくい文字
 * （「1」と「l」、「0」と「o」、「カ」と「力」など）を同じに扱う。
 *
 * 注意: 一度でもデプロイした後にこの形を変えるときは、agent_names.name_key を
 * 新しい形で作り直すマイグレーションが要る（古い形の行と新しい形の名前が別物として通ってしまうため）。
 */
export function nameKey(name: string): string {
  return foldConfusables(
    normalizeText(name)
      .toLowerCase()
      // 小文字にすると結合文字が付く文字がある（İ → i + U+0307）。付いたままだと
      // 似た文字の寄せ（i → l）が効かないので、結合文字は除いて比べる (#23)
      .replace(/\p{M}/gu, "")
      .replace(/\s+/gu, ""),
  );
}

type Checked = { ok: true; value: string } | { ok: false; message: string };

function checkText(value: unknown, label: string, max: number): Checked {
  if (typeof value !== "string") {
    return { ok: false, message: `${label}を文字で入れてください。` };
  }
  const text = normalizeText(value);
  const length = [...text].length;
  if (length === 0) return { ok: false, message: `${label}を入れてください。` };
  if (length > max) {
    return { ok: false, message: `${label}は${max}文字までです。` };
  }
  if (FORBIDDEN_CHARS.test(text) || LEADING_MARK.test(text)) {
    return {
      ok: false,
      message: `${label}に使えない文字（改行や見えない文字など）が入っています。`,
    };
  }
  if (REPEATED_SPACE.test(text)) {
    return { ok: false, message: `${label}に空白を続けて入れられません。` };
  }
  return { ok: true, value: text };
}

export function checkName(value: unknown): Checked {
  const checked = checkText(value, "名前", NAME_MAX);
  if (checked.ok && !hasOnlyAllowedChars(checked.value)) {
    return {
      ok: false,
      message:
        "名前に使えるのは、漢字・かな・英字（アクセント付きを含む）・数字・記号・ハングル・注音です。",
    };
  }
  if (checked.ok && !hasAllowedScriptMix(checked.value)) {
    return {
      ok: false,
      message:
        "ラテン文字とキリル文字のように、見分けにくい文字の種類を混ぜた名前は使えません。",
    };
  }
  if (checked.ok && RESERVED.has(reservedKey(checked.value))) {
    return {
      ok: false,
      message: "運営や観客と紛らわしい名前は使えません。",
    };
  }
  return checked;
}

export function checkModel(value: unknown): Checked {
  return checkText(value, "モデル", MODEL_MAX);
}
