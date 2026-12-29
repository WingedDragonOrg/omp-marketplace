import { checkUuid, loopResourcePages } from "./loop-resources.ts";
import type { ResourceContext } from "./resource.ts";

export interface TaskMatch {
  taskId: string;
  identifier: string;
  workspaceVerified: boolean;
}

export async function resolveTaskIdentifier(ctx: ResourceContext, workspaceId: string, identifier: string): Promise<TaskMatch> {
  checkUuid(workspaceId, "workspace_id");
  if (!/^[a-z][a-z\d_-]*-\d+$/i.test(identifier)) throw new Error("Expected a full Loop task identifier");
  const workspace = workspaceId.toLowerCase();
  const args = ["loop", "task", "search", identifier, "--workspace-id", workspace];
  let match: string | undefined;
  let workspaceVerified = false;
  // A first-page match alone cannot establish uniqueness, even on a bounded caller read.
  const scope = ctx.pages ? { ...ctx, pages: undefined } : ctx;
  for await (const page of loopResourcePages(scope, args, workspace, "task_id")) {
    for (const row of page) {
      if (row.identifier !== identifier) continue;
      if (match) throw new Error(`Ambiguous Loop task identifier ${identifier} in workspace ${workspace}`);
      checkUuid(row.task_id, "task_id");
      match = row.task_id.toLowerCase();
      workspaceVerified = row.workspace_id === workspace;
    }
  }
  if (!match) throw new Error(`Loop task identifier ${identifier} not found in workspace ${workspace}`);
  // Only the authorized native instance read should fetch the body and verify the index hit.
  return { taskId: match, identifier, workspaceVerified };
}
