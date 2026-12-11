import { splitBareUrls } from "@quartetto/core/pure/console";
import * as React from "react";

/** Markdown で描かない文の中の URL を、押すと新しいタブで開くリンクにする */
export function LinkedText({ text }: { text: string }) {
  return (
    <>
      {splitBareUrls(text).map((p) =>
        p.kind === "url" ? (
          <a
            key={p.start}
            href={p.text}
            target="_blank"
            rel="noopener noreferrer"
            // 控えの行は押すと開閉するので、リンクの押しを行へ伝えない
            onClick={(e) => e.stopPropagation()}
          >
            {p.text}
          </a>
        ) : (
          <React.Fragment key={p.start}>{p.text}</React.Fragment>
        ),
      )}
    </>
  );
}
