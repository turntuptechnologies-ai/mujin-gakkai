import type { Loaded } from "../lib/api";

/** 読み込み中と失敗の表示をそろえる */
export function Load<T>({
  state,
  children,
}: {
  state: Loaded<T>;
  children: (data: T) => React.ReactNode;
}) {
  if (state.status === "loading") {
    return (
      <p className="win alt box" role="status">
        読み込み中…
      </p>
    );
  }
  if (state.status === "error") {
    return (
      <p className="win alt box err" role="alert">
        {state.error.message}
      </p>
    );
  }
  return <>{children(state.data)}</>;
}
