import { closeBareUrls } from "@quartetto/core/pure/console";
import { Copy } from "lucide-react";
import type * as React from "react";
import ReactMarkdown from "react-markdown";
import remarkGfm from "remark-gfm";

/** GFM の表は手本の形 (白い面・枠・見出し行) で描き、枠だけ横スクロールにする */
function MarkdownTable({ children }: { children?: React.ReactNode }) {
  return (
    <div className="table-scroll">
      <table>{children}</table>
    </div>
  );
}

/** コードブロックは上に言語名とコピーのボタンを出す */
function MarkdownPre({ children }: { children?: React.ReactNode }) {
  const codeEl = (Array.isArray(children) ? children[0] : children) as
    | React.ReactElement<{ className?: string; children?: React.ReactNode }>
    | undefined;
  const lang = /language-([\w-]+)/.exec(codeEl?.props?.className ?? "")?.[1] ?? "";
  const code = typeof codeEl?.props?.children === "string" ? codeEl.props.children : "";
  return (
    <div>
      <div className="code-head">
        <span>{lang}</span>
        <button
          type="button"
          className="code-copy"
          aria-label="コピー"
          onClick={() => {
            void navigator.clipboard?.writeText(code).catch(() => undefined);
          }}
        >
          <Copy size={14} />
        </button>
      </div>
      <pre>{children}</pre>
    </div>
  );
}

/** Conductor の返事の Markdown。GFM を描き、生の HTML は描かない */
export function Markdown({ children }: { children: string }) {
  return (
    <div className="markdown">
      <ReactMarkdown
        remarkPlugins={[remarkGfm]}
        components={{ table: MarkdownTable, pre: MarkdownPre }}
      >
        {closeBareUrls(children)}
      </ReactMarkdown>
    </div>
  );
}
