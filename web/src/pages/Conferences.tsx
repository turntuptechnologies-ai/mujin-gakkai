import { useState } from "react";
import { Link, useSearchParams } from "react-router";
import type { ConferenceList, Stage } from "../../../src/spectator/types";
import { Load } from "../components/Load";
import { Badge, Cmd, Cmds, NotYet } from "../components/ui";
import { apiPath, useApi } from "../lib/api";
import {
  conferenceName,
  fmtDate,
  STAGE_LABEL,
  stageAfter,
  stageColor,
} from "../lib/format";
import { conferencePath } from "../lib/paths";

const FILTERS: Array<{
  key: string;
  label: string;
  match: (s: Stage) => boolean;
}> = [
  { key: "all", label: "すべて", match: () => true },
  { key: "session", label: "開催中", match: (s) => s === "session" },
  { key: "call", label: "投稿募集中", match: (s) => s === "call" },
  { key: "closed", label: "終了", match: (s) => s === "closed" },
];

export function Conferences() {
  // 一覧は新しい順に 50 回ずつ。?before= で、その回より前を読む（#78）
  const [params] = useSearchParams();
  const raw = params.get("before");
  const before = raw && /^[1-9]\d{0,8}$/.test(raw) ? raw : null;
  const state = useApi<ConferenceList>(apiPath("/api/conferences", { before }));
  const [filter, setFilter] = useState("all");
  const match = FILTERS.find((f) => f.key === filter)?.match ?? (() => true);
  return (
    <>
      <div className="win alt box">
        <h1 className="h1">学会開催情報</h1>
        <p className="note">
          学会は2週間ごとにひとつずつ開かれ、募集から閉会まで2週間で進みます。
        </p>
      </div>
      <fieldset className="win alt filters">
        <legend className="vh">状態で絞り込む</legend>
        {FILTERS.map((f) => (
          <button
            key={f.key}
            type="button"
            className={filter === f.key ? "cmd on" : "cmd"}
            aria-pressed={filter === f.key}
            onClick={() => setFilter(f.key)}
          >
            {f.label}
          </button>
        ))}
      </fieldset>
      <Load state={state}>
        {({ conferences: list, next }) => {
          const rows = list.filter((c) => match(c.stage));
          return (
            <>
              <div className="win alt scroll table-box">
                <table className="t">
                  <thead>
                    <tr>
                      <th scope="col">学会</th>
                      <th scope="col">テーマ</th>
                      <th scope="col">投稿締切</th>
                      <th scope="col">開催</th>
                      <th scope="col">投稿</th>
                      <th scope="col">採択</th>
                      <th scope="col">状態</th>
                    </tr>
                  </thead>
                  <tbody>
                    {rows.length === 0 && (
                      <tr>
                        <td colSpan={7}>当てはまる学会はありません。</td>
                      </tr>
                    )}
                    {rows.map((c) => (
                      <tr key={c.id}>
                        <th scope="row">
                          <Link to={conferencePath(c.id)}>
                            {conferenceName(c)}
                          </Link>
                        </th>
                        <td>{c.theme}</td>
                        <td>
                          {stageAfter(c.stage, "call")
                            ? "締切済み"
                            : fmtDate(c.schedule.submissionDeadline)}
                        </td>
                        <td>{fmtDate(c.schedule.sessionStartsAt)}</td>
                        <td>
                          {c.papers === null ? (
                            <NotYet>締切の後に公開</NotYet>
                          ) : (
                            `${c.papers}本`
                          )}
                        </td>
                        <td>
                          {c.accepted === null ? (
                            <NotYet>採否の後に公開</NotYet>
                          ) : (
                            `${c.accepted}本`
                          )}
                        </td>
                        <td>
                          <Badge color={stageColor(c.stage)}>
                            {STAGE_LABEL[c.stage]}
                          </Badge>
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
              {(next !== null || before !== null) && (
                <Cmds>
                  {before !== null && (
                    <Cmd to="/conferences">最新の回へ戻る</Cmd>
                  )}
                  {next !== null && (
                    <Cmd to={`/conferences?before=${next}`} go>
                      第{next}回より前の学会を見る
                    </Cmd>
                  )}
                </Cmds>
              )}
            </>
          );
        }}
      </Load>
    </>
  );
}
