import { expect, test } from "bun:test";
import { loopBrowserTarget } from "../src/loop-browser-links.ts";
import { parseListQuery } from "../src/resource-query.ts";

const workspaceId = "aaaaaaaa-1111-4111-8111-111111111111";
const taskId = "bbbbbbbb-2222-4222-8222-222222222222";
const id = "cccccccc-3333-4333-8333-333333333333";
const workspace = `loop/workspaces/${workspaceId}`;
const task = `${workspace}/tasks/${taskId}`;
const page = parseListQuery(new URLSearchParams("limit=5&offset=1&sort=id&order=desc&fields=id"), false);

test("Loop collections and experts without Web deep links open Loop, not invented workspace or filter URLs", () => {
  const home = { kind: "loop" } as const;
  for (const path of ["loop", "loop/workspaces", ...["tasks", "members", "labels", "projects", "experts", "expert-teams",
    `expert-teams/${id}/members`].map(group => `${workspace}/${group}`)]) {
    expect(loopBrowserTarget(path.split("/"), page)).toEqual(home);
  }
  expect(loopBrowserTarget(workspace.split("/"))).toEqual(home);
  expect(loopBrowserTarget(`${workspace}/experts/${id}`.split("/"))).toEqual(home);
  const filters = parseListQuery(new URLSearchParams({
    status: "todo,in_progress", priority: "urgent,high", assignee_id: id, label_ids: `${taskId},${id}`,
  }), true);
  expect(loopBrowserTarget(`${workspace}/tasks`.split("/"), filters)).toEqual(home);
});

test("Loop projects use their own deep link; comments, replies and task resources open their owning issue", () => {
  expect(loopBrowserTarget(`${workspace}/projects/${id}`.split("/"))).toEqual({ kind: "loopProject", workspaceId, projectId: id });
  const issue = { kind: "task", workspaceId, taskId } as const;
  for (const suffix of ["", "/usage", `/comments/${id}`, `/comments/${id}:1-4`]) {
    expect(loopBrowserTarget((task + suffix).split("/"))).toEqual(issue);
  }
  for (const name of ["comments", `comments/${id}/replies`, "children", "labels", "timeline", "executions", "attachments", "subscribers"]) {
    expect(loopBrowserTarget(`${task}/${name}`.split("/"), page)).toEqual(issue);
  }
});

test("Loop links reject non-collection queries, unknown paths, malformed IDs and action directories", () => {
  for (const path of [workspace, `${workspace}/projects/${id}`, `${workspace}/experts/${id}`, task, `${task}/usage`, `${task}/comments/${id}`]) {
    expect(loopBrowserTarget(path.split("/"), page)).toBeUndefined();
  }
  for (const path of ["docs", "loop/projects", "loop/workspaces/unknown", `${workspace}/projects/bad`, `${workspace}/tasks/bad`,
    `${workspace}/expert-teams/${id}`, `${task}/comments/bad`, `${task}/comments/${id}:raw`, `${task}/comments/${id}:1/replies`,
    `${task}/comments/${id}/replies/${id}`, `${task}/_schema`, `${task}/_actions`, `${task}/_actions/subscribe`,
    `${task}/executions/${id}/_actions`, `${task}/executions/${id}/_actions/cancel`, `${task}/labels/${id}`]) {
    expect(loopBrowserTarget(path.split("/"))).toBeUndefined();
  }
});
