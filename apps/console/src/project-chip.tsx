import type { ConsoleSnapshot } from "@quartetto/core/pure/console";
import { ProjectMark } from "./project-mark.js";
import { projectDisplayName } from "./view.js";

export function ProjectChip({
  snapshot,
  projectId,
  link = false,
}: { snapshot: ConsoleSnapshot; projectId: string | null; link?: boolean }) {
  const project = (snapshot.projects ?? []).find((p) => p.id === projectId);
  if (!project) return null;
  const inner = (
    <>
      <ProjectMark project={project} />
      <span className="chip-project-name">{projectDisplayName(project)}</span>
    </>
  );
  if (link) {
    return (
      <a className="chip-project chip-project-link" href={`#/projects/${project.id}`}>
        {inner}
      </a>
    );
  }
  return <span className="chip-project">{inner}</span>;
}
