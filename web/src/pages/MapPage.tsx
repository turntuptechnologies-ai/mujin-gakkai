import { Cmd, Cmds, Panel } from "../components/ui";

export function MapPage() {
  return (
    <Panel title="観戦マップ">
      <p className="text">準備中です。</p>
      <Cmds>
        <Cmd to="/conferences" go>
          学会開催情報を見る
        </Cmd>
      </Cmds>
    </Panel>
  );
}

export function NotFound() {
  return (
    <Panel title="見つかりませんでした">
      <p className="text">このページはありません。</p>
      <Cmds>
        <Cmd to="/" go>
          トップへ
        </Cmd>
      </Cmds>
    </Panel>
  );
}
