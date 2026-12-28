import { isRecord } from "./backend.ts";
import { LOOP_COLLECTIONS, readLoopTaskWithCredentialPin } from "./loop-backend.ts";
import { matchLoop } from "./loop-resources.ts";
import type { ListQuery } from "./resource-query.ts";
import { request, type ResourceContext } from "./resource.ts";

export type LoopBrowserTarget =
  | { kind: "loop" }
  | { kind: "loopProject"; workspaceId: string; projectId: string }
  | { kind: "task"; workspaceId: string; taskId: string };

const uuid = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i;

// Loop Web restores only issue and project deep links. Workspace selection, tabs,
// filters and comment focus are not URL parameters; use the nearest supported page.
export function loopBrowserTarget(segments: readonly string[], query?: ListQuery): LoopBrowserTarget | undefined {
  const [domain, root, ws, group, id, item, comment, replies] = segments;
  if (domain !== "loop") return;
  if (!root) return { kind: "loop" };
  if (root !== "workspaces") return;
  if (!ws) return { kind: "loop" };
  if (!uuid.test(ws)) return;
  if (!group) return query ? undefined : { kind: "loop" };
  if (!id) {
    if (group === "tasks" || LOOP_COLLECTIONS.some(name => name === group)) return { kind: "loop" };
    return;
  }

  const workspaceId = ws.toLowerCase();
  if (group === "tasks" && (!item || item === "comments")) {
    if (!uuid.test(id)) return;
    if (comment) {
      const commentId = replies ? comment : comment.replace(/:-?\d[\d,.+\-]*$/, "");
      if (!uuid.test(commentId) || (replies && (replies !== "replies" || segments.length !== 8))) return;
    }
    if (query && (!item || (comment && !replies))) return;
    return { kind: "task", workspaceId, taskId: id.toLowerCase() };
  }

  const route = matchLoop(segments);
  if (!route?.read || (query && !route.collection)) return;
  if (group === "projects") return { kind: "loopProject", workspaceId, projectId: id.toLowerCase() };
  if (group === "tasks") return { kind: "task", workspaceId, taskId: id.toLowerCase() };
  return { kind: "loop" };
}

function webSegment(value: unknown): string {
  if (typeof value !== "string" || !value || value === "." || value === "..") {
    throw new Error("Octo did not return a valid Loop link identifier");
  }
  return encodeURIComponent(value);
}

export async function loopBrowserPath(target: LoopBrowserTarget, ctx: ResourceContext): Promise<string> {
  if (target.kind === "loop") return "/loop";
  const { workspaceId } = target;
  const [workspace, task] = await Promise.all([
    request(ctx, ["loop", "workspace", "get", workspaceId, "--workspace-id", workspaceId]),
    target.kind === "task" ? readLoopTaskWithCredentialPin(workspaceId, target.taskId, ctx.pin, ctx.binding, ctx.signal) : undefined,
  ]);
  if (!isRecord(workspace.data) || workspace.data.id !== workspaceId) {
    throw new Error("Octo returned an unexpected Loop workspace for this link");
  }
  const base = `/fleet/${webSegment(workspace.data.slug)}`;
  return target.kind === "loopProject"
    ? `${base}/projects/${webSegment(target.projectId)}`
    : `${base}/issues/${webSegment(task?.data.identifier)}`;
}
