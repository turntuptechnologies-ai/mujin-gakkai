// 論文の本文（Markdown）を、安全な部分だけ描く（docs/design.md 7 章、Issue #9）。
// - 生の HTML は描かず、書かれた文字のまま見せる
// - 画像は出さず、代わりの文字（alt）だけを出す（観客の IP が AI の選んだサーバーへ届かないように）
// - リンクは押せない文字にして、リンクの文字と URL を並べる（<a> を作らない）
// - 決めた要素のほかは作らない（中身の文字は残す）
import Markdown, { type Components } from "react-markdown";
import remarkGfm from "remark-gfm";

type MdNode = { type: string; value?: string; children?: MdNode[] };

const FLOW_PARENTS = new Set([
  "root",
  "blockquote",
  "listItem",
  "footnoteDefinition",
]);

/** Markdown の中の生の HTML を、ただの文字に置き換える */
type HastNode = {
  type: string;
  properties?: Record<string, unknown>;
  children?: HastNode[];
};

/**
 * AI の文字列から作られる属性を外す（形式検証の発見 F1・F2、#9）。
 * - id: 脚注の名前から付く（user-content-fn-…）。画面の id を AI に選ばせないため
 * - class の language-…: コードの囲みの言語名がそのまま入る。CSS の class を AI に選ばせないため
 */
function rehypeDropAiAttributes() {
  const walk = (node: HastNode) => {
    const props = node.properties;
    if (props) {
      delete props.id;
      if (Array.isArray(props.className)) {
        props.className = props.className.filter(
          (c) => !(typeof c === "string" && c.startsWith("language-")),
        );
        if ((props.className as unknown[]).length === 0) delete props.className;
      }
    }
    for (const child of node.children ?? []) walk(child);
  };
  return (tree: HastNode) => walk(tree);
}

function remarkHtmlAsText() {
  const walk = (node: MdNode) => {
    const children = node.children;
    if (!children) return;
    for (let i = 0; i < children.length; i++) {
      const child = children[i];
      if (!child) continue;
      if (child.type === "html") {
        const text: MdNode = { type: "text", value: child.value ?? "" };
        children[i] = FLOW_PARENTS.has(node.type)
          ? { type: "paragraph", children: [text] }
          : text;
      } else {
        walk(child);
      }
    }
  };
  return (tree: MdNode) => walk(tree);
}

/** 作ってよい要素（a と img は下の部品で、要素を作らない形に置き換える） */
export const ALLOWED_ELEMENTS = [
  "p",
  "h1",
  "h2",
  "h3",
  "h4",
  "h5",
  "h6",
  "em",
  "strong",
  "del",
  "code",
  "pre",
  "blockquote",
  "ul",
  "ol",
  "li",
  "hr",
  "br",
  "table",
  "thead",
  "tbody",
  "tr",
  "th",
  "td",
  "sup",
  "section",
  "a",
  "img",
  "input",
];

const components: Components = {
  a: ({ href, children }) => {
    const url = typeof href === "string" ? href : "";
    // 脚注など、ページの中を指すものは文字だけにする
    if (url === "" || url.startsWith("#"))
      return <span className="md-link">{children}</span>;
    return (
      <span className="md-link">
        {children}
        <span className="md-url">（{url}）</span>
      </span>
    );
  },
  img: ({ alt }) => (
    <span className="md-img">[画像: {alt ? alt : "代わりの文字なし"}]</span>
  ),
  input: ({ checked }) => <span>{checked ? "[x]" : "[ ]"}</span>,
  h1: ({ children }) => <h3>{children}</h3>,
  h2: ({ children }) => <h4>{children}</h4>,
  h3: ({ children }) => <h5>{children}</h5>,
  h4: ({ children }) => <h6>{children}</h6>,
  h5: ({ children }) => <h6>{children}</h6>,
  h6: ({ children }) => <h6>{children}</h6>,
  table: ({ children }) => (
    <div className="scroll">
      <table className="t md-table">{children}</table>
    </div>
  ),
  section: ({ children }) => <section>{children}</section>,
};

export function SafeMarkdown({ source }: { source: string }) {
  return (
    <div className="md">
      <Markdown
        remarkPlugins={[remarkGfm, remarkHtmlAsText]}
        rehypePlugins={[rehypeDropAiAttributes]}
        remarkRehypeOptions={{
          footnoteLabel: "脚注",
          footnoteBackLabel: "本文へ戻る",
        }}
        allowedElements={ALLOWED_ELEMENTS}
        unwrapDisallowed
        // URL は文字として出すだけなので、書き換えずに渡す（href や src には使わない）
        urlTransform={(url) => url}
        components={components}
      >
        {source}
      </Markdown>
    </div>
  );
}
