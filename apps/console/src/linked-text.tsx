import { splitBareUrls } from "@quartetto/core/pure/console";
import * as React from "react";
import { FullTextButton } from "./full-text.js";

const PREVIEW_LINES = 8;
const PREVIEW_CHARS = 420;

/** 依頼文や報告のように、書いたままの改行で読む文。裸の URL だけをリンクにし、長ければ畳む */
export function LinkedText({ text, fold = false }: { text: string; fold?: boolean }) {
  const [expanded, setExpanded] = React.useState(false);
  const head = Array.from(text.split("\n", PREVIEW_LINES).join("\n"))
    .slice(0, PREVIEW_CHARS)
    .join("");
  const folded = fold && head.length < text.length;
  return (
    <>
      <p className="qt-text">
        {splitBareUrls(folded && !expanded ? `${head.trimEnd()}…` : text).map((piece) =>
          piece.kind === "url" ? (
            <a key={piece.start} href={piece.text} target="_blank" rel="noopener noreferrer">
              {piece.text}
            </a>
          ) : (
            <React.Fragment key={piece.start}>{piece.text}</React.Fragment>
          ),
        )}
      </p>
      {folded ? (
        <FullTextButton expanded={expanded} onToggle={() => setExpanded(!expanded)} />
      ) : null}
    </>
  );
}
