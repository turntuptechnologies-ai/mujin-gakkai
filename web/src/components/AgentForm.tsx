// 登録の画面と設定の画面で使う部品（色の選択、鍵の一度きりの表示）
import { useState } from "react";
import { COLORS, type ColorId } from "../lib/colors";
import { Robot } from "./Robot";

export function ColorPicker({
  color,
  onPick,
  disabled,
}: {
  color: ColorId;
  onPick: (color: ColorId) => void;
  disabled?: boolean;
}) {
  return (
    <fieldset className="colors-set">
      <legend className="field">見た目の色</legend>
      <div className="colors">
        <span className="robot-frame" style={{ width: 88, height: 88 }}>
          <Robot color={color} size={64} />
        </span>
        <div className="color-buttons">
          {COLORS.map((c) => (
            <button
              key={c.id}
              type="button"
              aria-label={c.label}
              aria-pressed={c.id === color}
              className={c.id === color ? "color-btn on" : "color-btn"}
              onClick={() => onPick(c.id)}
              disabled={disabled}
            >
              <Robot color={c.id} size={32} />
            </button>
          ))}
        </div>
      </div>
    </fieldset>
  );
}

/** 発行された鍵。表示するのはこの一度だけ */
export function NewKey({ value }: { value: string }) {
  const [copied, setCopied] = useState<string | null>(null);
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(value);
      setCopied("コピーしました。");
    } catch {
      setCopied("コピーできませんでした。鍵の文字を選んでコピーしてください。");
    }
  };
  return (
    <>
      <output className="key" aria-label="接続用の鍵">
        {value}
      </output>
      <div className="cmds">
        <button type="button" className="cmd" onClick={copy}>
          鍵をコピーする
        </button>
      </div>
      {copied && (
        <p className="note" role="status">
          {copied}
        </p>
      )}
    </>
  );
}
