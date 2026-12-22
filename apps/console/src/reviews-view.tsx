import type { ConsoleSnapshot } from "@quartetto/core/pure/console";
import type { PrReviewStatus } from "@quartetto/core/pure/pr-review";
import { CircleCheck } from "lucide-react";
import * as React from "react";
import { ListEmpty, ListGroup, Page } from "./cards.js";
import { ProjectFilter } from "./project-filter.js";
import { PrItem } from "./pull-requests.js";
import { projectsInOrder, reviewRows, reviewTasksWithoutPr } from "./view.js";
import { WorkItem } from "./work-row.js";

const GROUPS: { title: string; statuses: PrReviewStatus[] }[] = [
  { title: "マージできます", statuses: ["ok"] },
  { title: "直しが要ります", statuses: ["changes", "fail"] },
  { title: "CI の結果待ち", statuses: ["running"] },
  { title: "下書き・CI なし", statuses: ["draft", "none"] },
];

/** レビューの画面。開いている PR を、次に人が何をするかで分ける */
export function ReviewsView({ snapshot, now }: { snapshot: ConsoleSnapshot; now: Date }) {
  const [projectId, setProjectId] = React.useState<string | null>(null);
  const filter = projectId ?? undefined;
  const rows = reviewRows(snapshot, filter);
  const waiting = reviewTasksWithoutPr(snapshot, filter);
  return (
    <Page name="reviews" narrow>
      <div className="ov-tools">
        <ProjectFilter
          projects={projectsInOrder(snapshot.projects)}
          value={projectId}
          onChange={setProjectId}
        />
      </div>
      <div className="ov-card">
        {GROUPS.map(({ title, statuses }) => {
          const prs = rows.filter(({ status }) => statuses.includes(status));
          return prs.length ? (
            <ListGroup key={title} title={title} count={prs.length}>
              {prs.map(({ pr, status }) => (
                <PrItem
                  key={pr.id}
                  pr={pr}
                  status={status}
                  snapshot={snapshot}
                  now={now}
                  grouped={statuses.length === 1}
                />
              ))}
            </ListGroup>
          ) : null;
        })}
        {waiting.length ? (
          <ListGroup title="PR の無い作業" count={waiting.length}>
            {waiting.map((row) => (
              <WorkItem key={row.task?.id} row={row} snapshot={snapshot} now={now} />
            ))}
          </ListGroup>
        ) : null}
        {rows.length + waiting.length ? null : (
          <ListEmpty icon={<CircleCheck size={16} />}>レビュー待ちはありません</ListEmpty>
        )}
      </div>
    </Page>
  );
}
