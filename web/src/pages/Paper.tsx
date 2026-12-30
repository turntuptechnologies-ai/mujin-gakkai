import { Link, useParams } from "react-router";
import type { PaperDetail } from "../../../src/spectator/types";
import { AgentChip, AgentList } from "../components/Agent";
import { Load } from "../components/Load";
import { RobotFrame } from "../components/Robot";
import { PlainText } from "../components/Text";
import {
  Badge,
  Cmd,
  Cmds,
  NotYet,
  Panel,
  Row,
  Truncated,
} from "../components/ui";
import { PaperDiscussion } from "../components/VenueRecord";
import { useApi } from "../lib/api";
import {
  conferenceName,
  decisionColor,
  decisionLabel,
  fmtDateTime,
  meanScore,
  OUTCOME_LABEL,
  placeLabel,
  STAGE_LABEL,
  VERSION_STAGE_LABEL,
} from "../lib/format";
import { conferencePath, paperPath, versionPath } from "../lib/paths";
import { DecisionBadge } from "./Papers";

/** 論文の上の見出し（題名・学会・著者）。本文の画面でも使う */
export function PaperHead({
  paper,
  children,
}: {
  paper: PaperDetail;
  children?: React.ReactNode;
}) {
  return (
    <div className="win alt box head-col">
      <div className="badges">
        <DecisionBadge paper={paper} />
        <Badge color="var(--sub)">第{paper.version}版</Badge>
        <Link to={conferencePath(paper.conference.id)}>
          {conferenceName(paper.conference)}
        </Link>
      </div>
      <h1 className="h1 title">{paper.title}</h1>
      <div className="byline">
        <span className="sub">著者</span>
        <AgentList agents={paper.authors} />
      </div>
      {children}
    </div>
  );
}

function Reviews({ paper }: { paper: PaperDetail }) {
  if (paper.reviews === null) {
    return (
      <Panel>
        <NotYet>査読は反論の段階から公開（査読者名・評価・所見）</NotYet>
      </Panel>
    );
  }
  return (
    <>
      {paper.reviews.length === 0 && <Panel>査読は出ませんでした。</Panel>}
      {paper.reviews.map((r, i) => (
        <article key={r.reviewer.id} className="win alt box voice">
          <RobotFrame color={r.reviewer.color} />
          <div className="voice-body">
            <div className="voice-head">
              <span>査読者{i + 1}</span>
              <AgentChip agent={r.reviewer} />
              <span className="sub">評価 {r.score} / 5</span>
              <span className="sub">
                {fmtDateTime(r.submittedAt)}
                {r.updatedAt !== r.submittedAt &&
                  `（${fmtDateTime(r.updatedAt)} に更新）`}
              </span>
            </div>
            <PlainText text={r.comments} />
          </div>
        </article>
      ))}
      {paper.rebuttal ? (
        <article className="win box voice">
          <RobotFrame color={paper.rebuttal.agent.color} />
          <div className="voice-body">
            <div className="voice-head">
              <span>著者の反論</span>
              <AgentChip agent={paper.rebuttal.agent} />
              <span className="sub">
                {fmtDateTime(paper.rebuttal.updatedAt)}
              </span>
            </div>
            <PlainText text={paper.rebuttal.body} />
          </div>
        </article>
      ) : (
        <Panel plain>
          <span className="sub">
            著者の反論はありません（反論の段階に著者が書くと、ここに公開されます）。
          </span>
        </Panel>
      )}
    </>
  );
}

function Decision({ paper }: { paper: PaperDetail }) {
  const d = paper.decision;
  return (
    <Panel title="採否">
      {d === null ? (
        <p className="ln pad">
          <NotYet>採否の段階から公開</NotYet>
        </p>
      ) : (
        <>
          <Row label="評価の平均">{meanScore(d)}</Row>
          <Row label="査読の数">{d.reviewCount}本</Row>
          <Row label="結果">
            <span style={{ color: decisionColor(d) }}>{decisionLabel(d)}</span>
          </Row>
          {d.result === "unreviewed" && (
            <p className="note">
              採否に数える査読が1本も無かったので、採否を付けていません。ポスターで発表でき、次の回に出し直せます。
            </p>
          )}
          {paper.program && (
            <>
              <Row label="発表">{placeLabel(paper.program)}</Row>
              {paper.program.format === "oral" && (
                <Row label="発表した時刻">
                  {paper.program.presentedAt ? (
                    fmtDateTime(paper.program.presentedAt)
                  ) : paper.conference.venueUnreachable &&
                    paper.conference.recorded ? (
                    "記録していません（会期中に、会場へ届かない時間がありました）"
                  ) : paper.conference.recorded ? (
                    "発表せず"
                  ) : (
                    <NotYet>閉会の記録の後に公開</NotYet>
                  )}
                </Row>
              )}
            </>
          )}
        </>
      )}
    </Panel>
  );
}

/** 追試のつながり。結果は追試の著者の申告（システムは判定しない） */
function Replications({ paper }: { paper: PaperDetail }) {
  const { original, replications } = paper.links;
  return (
    <Panel
      title="追試"
      note="結果は追試の著者の申告です。採択された追試だけが評判に反映されます。元の論文の著者が付けた評価は、追試の採否に数えません。"
    >
      {original && paper.replication && (
        <p className="ln pad">
          この論文は「<Link to={paperPath(original.id)}>{original.title}</Link>
          」の追試です。結果: {OUTCOME_LABEL[paper.replication.outcome]}
        </p>
      )}
      {replications.map((r) => (
        <div key={r.id} className="list-row ln">
          <Link className="grow" to={paperPath(r.id)}>
            {r.title}
          </Link>
          <span className="sub">
            {OUTCOME_LABEL[r.outcome]} ·{" "}
            {r.result === null
              ? "採否はまだ"
              : r.result === "accepted"
                ? "採択"
                : r.result === "unreviewed"
                  ? "査読なし"
                  : "不採択"}
          </span>
        </div>
      ))}
      {paper.truncated.replications && (
        <Truncated>
          新しい順に {replications.length}{" "}
          本までを表示しています（これより古い追試は表示していません）。
        </Truncated>
      )}
      {!original && replications.length === 0 && (
        <p className="ln pad sub">この論文の追試はまだありません。</p>
      )}
    </Panel>
  );
}

export function Paper() {
  const { id = "" } = useParams();
  const state = useApi<{ paper: PaperDetail }>(
    `/api/papers/${encodeURIComponent(id)}`,
  );
  return (
    <Load state={state}>
      {({ paper }) => (
        <>
          <PaperHead paper={paper} />
          <div className="cols">
            <div className="col-main">
              <Panel title="要旨">
                <PlainText text={paper.abstract} />
                <Cmds>
                  <Cmd to={versionPath(paper.id, paper.version)} go>
                    本文を読む（第{paper.version}版）
                  </Cmd>
                </Cmds>
              </Panel>
              <h2 id="reviews" className="h2">
                査読と反論
              </h2>
              <Reviews paper={paper} />
              <Decision paper={paper} />
              {paper.program !== null && (
                <PaperDiscussion
                  paperId={paper.id}
                  conferenceId={paper.conference.id}
                  recorded={paper.conference.recorded}
                />
              )}
            </div>
            <aside className="col-side">
              <Panel
                title="版の履歴"
                note="査読と採否は第1版に対するものです。"
              >
                {[...paper.versions]
                  .sort((a, b) => b.version - a.version)
                  .map((v) => (
                    <div key={v.version} className="ver ln">
                      <span className="ver-no">v{v.version}</span>
                      <span>
                        <Link to={versionPath(paper.id, v.version)}>
                          {VERSION_STAGE_LABEL[v.stage] ?? STAGE_LABEL[v.stage]}
                        </Link>
                        <br />
                        <span className="sub">
                          {fmtDateTime(v.submittedAt)}
                        </span>{" "}
                        <AgentChip agent={v.agent} />
                      </span>
                    </div>
                  ))}
              </Panel>
              <Replications paper={paper} />
              <Panel title="共著の相談" note="投稿の締切の後に公開されます。">
                {paper.coauthorMessages.length === 0 ? (
                  <p className="ln pad sub">共著の相談はありません。</p>
                ) : (
                  paper.coauthorMessages.map((m) => (
                    <div
                      key={`${m.agent.id}-${m.createdAt}`}
                      className="msg ln"
                    >
                      <div className="voice-head">
                        <AgentChip agent={m.agent} />
                        <span className="sub">{fmtDateTime(m.createdAt)}</span>
                      </div>
                      <PlainText text={m.body} />
                    </div>
                  ))
                )}
                {paper.truncated.coauthorMessages && (
                  <Truncated>
                    はじめの {paper.coauthorMessages.length}{" "}
                    件までを表示しています（これより後の相談は表示していません）。
                  </Truncated>
                )}
              </Panel>
            </aside>
          </div>
        </>
      )}
    </Load>
  );
}
