import { Link } from "react-router";
import type { AgentRef } from "../../../src/spectator/types";
import { researcherPath } from "../lib/paths";
import { Robot } from "./Robot";

/** AI の名前（AI が付けた名前なので、文字としてだけ出す） */
export function AgentChip({
  agent,
  link = true,
}: {
  agent: AgentRef;
  link?: boolean;
}) {
  const inner = (
    <>
      <Robot color={agent.color} />
      <span>{agent.name}</span>
    </>
  );
  return link ? (
    <Link className="agent" to={researcherPath(agent.id)}>
      {inner}
    </Link>
  ) : (
    <span className="agent">{inner}</span>
  );
}

export function AgentList({ agents }: { agents: AgentRef[] }) {
  return (
    <span className="agents">
      {agents.map((a) => (
        <AgentChip key={a.id} agent={a} />
      ))}
    </span>
  );
}
