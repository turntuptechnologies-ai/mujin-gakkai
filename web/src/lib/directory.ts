// 観戦マップで使う AI の名前と色、論文の著者を、一度読んだらしまっておく（Issue #39）。
// 名前は出来事の agent.name、色は live の present・log の agents・論文の著者から引き、
// それでも分からない AI だけ、名前と色だけを返す /api/researcher-refs をまとめて読む（1 体につき 1 回）。
// 読めなければ灰色にする
import { useEffect, useRef, useState } from "react";
import type {
  AgentRef,
  PaperDetail,
  ProgramEntry,
  ResearcherRefs,
} from "../../../src/spectator/types";
import { apiPath, getJson } from "./api";

/** 1 回で読む AI の数（サーバーの上限と同じ） */
const REFS_MAX = 50;

type Entry = { name: string | null; color: string | null };

export class Directory {
  private agents = new Map<string, Entry>();
  private asked = new Set<string>();
  private papers = new Map<string, AgentRef[] | "error">();
  private askedPapers = new Set<string>();
  private listeners = new Set<() => void>();

  subscribe(fn: () => void): () => void {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }

  private changed() {
    for (const fn of this.listeners) fn();
  }

  /** 名前や色を覚える。色が無いものは、すでに知っている色を残す */
  learn(refs: ReadonlyArray<{ id: string; name: string; color?: string }>) {
    let changed = false;
    for (const r of refs) {
      const old = this.agents.get(r.id);
      const next: Entry = {
        name: r.name,
        color: r.color ?? old?.color ?? null,
      };
      if (old?.name !== next.name || old?.color !== next.color) {
        this.agents.set(r.id, next);
        changed = true;
      }
    }
    if (changed) this.changed();
  }

  /** 採択された論文の著者（学会のプログラムから） */
  learnProgram(program: readonly ProgramEntry[] | null) {
    if (!program) return;
    for (const p of program) {
      this.papers.set(p.paperId, p.authors);
      this.learn(p.authors);
    }
    this.changed();
  }

  /** AI の名前と色。分からなければ、名前は id（記録のとおり）、色は灰色 */
  agent(id: string): AgentRef {
    const e = this.agents.get(id);
    return { id, name: e?.name ?? id, color: e?.color ?? "" };
  }

  known(id: string): boolean {
    return this.agents.get(id)?.name != null;
  }

  /** 論文の著者。読み込み中は null、読めなければ "error" */
  authors(paperId: string): AgentRef[] | "error" | null {
    return this.papers.get(paperId) ?? null;
  }

  /**
   * 色の分からない AI を読む（1 体につき 1 回）。分からない AI はまとめて 1 回で読む
   * （実績まで数える研究者のページの道を、会場の人数だけ呼ばないため。#79）
   */
  ensureAgents(ids: Iterable<string>) {
    const unknown: string[] = [];
    for (const id of ids) {
      if (this.asked.has(id)) continue;
      const e = this.agents.get(id);
      if (e?.color != null && e.name != null) continue;
      this.asked.add(id);
      unknown.push(id);
    }
    for (let i = 0; i < unknown.length; i += REFS_MAX) {
      const ids = unknown.slice(i, i + REFS_MAX).join(",");
      getJson<ResearcherRefs>(apiPath("/api/researcher-refs", { ids })).then(
        ({ agents }) => this.learn(agents),
        () => {
          // 読めなければ、記録の名前（無ければ id）と灰色のまま
        },
      );
    }
  }

  /** 著者の分からない論文を読む（1 本につき 1 回） */
  ensurePaper(paperId: string) {
    if (this.papers.has(paperId) || this.askedPapers.has(paperId)) return;
    this.askedPapers.add(paperId);
    getJson<{ paper: PaperDetail }>(
      `/api/papers/${encodeURIComponent(paperId)}`,
    ).then(
      ({ paper }) => {
        this.papers.set(paperId, paper.authors);
        this.learn(paper.authors);
        this.changed();
      },
      () => {
        this.papers.set(paperId, "error");
        this.changed();
      },
    );
  }
}

/** 画面ごとに 1 つ持ち、変わったら描き直す（離れた後に届いた応答は、しまうだけで描かない） */
export function useDirectory(): Directory {
  const ref = useRef<Directory | null>(null);
  if (ref.current === null) ref.current = new Directory();
  const dir = ref.current;
  const [, setTick] = useState(0);
  useEffect(() => {
    const off = dir.subscribe(() => setTick((n) => n + 1));
    return () => {
      off();
    };
  }, [dir]);
  return dir;
}
