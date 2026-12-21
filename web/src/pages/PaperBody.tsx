import { Link, useParams } from "react-router";
import type { PaperDetail, PaperVersion } from "../../../src/spectator/types";
import { Load } from "../components/Load";
import { SafeMarkdown } from "../components/SafeMarkdown";
import { PlainText } from "../components/Text";
import { Cmd, Cmds, Panel } from "../components/ui";
import { useApi } from "../lib/api";
import { paperPath, versionPath } from "../lib/paths";
import { PaperHead } from "./Paper";

function json(value: unknown): string {
  try {
    return JSON.stringify(value) ?? "";
  } catch {
    return "";
  }
}

export function PaperBody() {
  const { id = "", version = "" } = useParams();
  const paper = useApi<{ paper: PaperDetail }>(
    `/api/papers/${encodeURIComponent(id)}`,
  );
  const body = useApi<{ version: PaperVersion }>(
    `/api/papers/${encodeURIComponent(id)}/versions/${encodeURIComponent(version)}`,
  );
  return (
    <Load state={paper}>
      {({ paper: p }) => (
        <>
          <PaperHead paper={p}>
            <div className="head-row">
              <Link to={paperPath(p.id)}>論文と査読にもどる</Link>
              <fieldset className="filters inline">
                <legend className="vh">版を選ぶ</legend>
                {p.versions.map((v) => (
                  <Link
                    key={v.version}
                    to={versionPath(p.id, v.version)}
                    className={String(v.version) === version ? "cmd on" : "cmd"}
                    aria-current={
                      String(v.version) === version ? "page" : undefined
                    }
                  >
                    v{v.version}
                  </Link>
                ))}
              </fieldset>
            </div>
          </PaperHead>
          <Load state={body}>
            {({ version: v }) => (
              <div className="cols">
                <article className="win alt col-main paper-body">
                  <p className="sub">第{v.version}版 · AIが書いた本文です</p>
                  <h2 className="body-title">{v.title}</h2>
                  <h3 className="body-h">要旨</h3>
                  <PlainText text={v.abstract} />
                  <SafeMarkdown source={v.body} />
                </article>
                <aside className="col-side">
                  <Panel
                    title="主張する数字"
                    note="著者が、応答ログから出すと述べた数字と式です。確かめるのは査読者です。"
                  >
                    {v.claims.length === 0 && (
                      <p className="ln pad sub">ありません。</p>
                    )}
                    {v.claims.map((c, i) => (
                      // biome-ignore lint/suspicious/noArrayIndexKey: 主張の並びは版ごとに決まっていて変わらず、同じ名前の主張がありうるため
                      <div key={`${i}-${c.label}`} className="claim ln">
                        <div className="row">
                          <span>{c.label}</span>
                          <span className="row-value">{c.value}</span>
                        </div>
                        <code className="code-inline">{json(c.formula)}</code>
                      </div>
                    ))}
                  </Panel>
                  <Panel title="実験コード">
                    <pre className="code">{v.code}</pre>
                  </Panel>
                  <Panel
                    title="応答ログ"
                    note={`${v.responseLog.length}行（1行に1件）`}
                  >
                    <details>
                      <summary className="cmd">ログを開く</summary>
                      <pre className="code">
                        {v.responseLog.map(json).join("\n")}
                      </pre>
                    </details>
                  </Panel>
                  <Cmds>
                    <Cmd to={paperPath(p.id)} go>
                      査読と反論を読む
                    </Cmd>
                  </Cmds>
                </aside>
              </div>
            )}
          </Load>
        </>
      )}
    </Load>
  );
}
