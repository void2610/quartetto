import type { ConsoleAgentDetail } from "@quartetto/core/pure/console";
import { GUARD_HISTORY_LIMIT, GUARD_ORDER, GUARD_RULES } from "@quartetto/core/pure/guard-rules";

const date = new Intl.DateTimeFormat("ja-JP", {
  month: "numeric",
  day: "numeric",
  hour: "2-digit",
  minute: "2-digit",
  second: "2-digit",
});
const actions = { deny: "拒否", confirm: "確認", warn: "警告" };

export function GuardRules({ history }: { history: ConsoleAgentDetail["guard_history"] }) {
  return (
    <div className="guard-rules">
      <p>上から順に判定し、最初に該当した理由を返します。各行で条件と対処を確認できます。</p>
      <p className="guard-caption">
        拒否履歴（直近 {GUARD_HISTORY_LIMIT} 件まで） ·{" "}
        {history ? `${history.length} 件` : "未取得"}
      </p>
      {GUARD_ORDER.map((id) => {
        const rule = GUARD_RULES[id];
        const hits = history?.filter((h) => h.rule === id);
        return (
          <details key={id}>
            <summary>
              <span>{id}</span> {rule.title}
              {hits?.length ? <strong>{hits.length} 件</strong> : null}
            </summary>
            <dl>
              <dt>対象</dt>
              <dd>{rule.scope}</dd>
              <dt>{actions[rule.action]}条件</dt>
              <dd>{rule.condition}</dd>
              <dt>理由</dt>
              <dd>{rule.reason}</dd>
              {rule.exception && (
                <>
                  <dt>例外</dt>
                  <dd>{rule.exception}</dd>
                </>
              )}
              <dt>対処</dt>
              <dd>{rule.alternative}</dd>
              {hits?.length ? (
                <>
                  <dt>拒否日時</dt>
                  <dd>{hits.map((h) => date.format(new Date(h.created_at))).join("、")}</dd>
                </>
              ) : null}
            </dl>
          </details>
        );
      })}
    </div>
  );
}
