import { expect, test } from "bun:test";
import { captureLoopCredentialPin, readLoopCollection, readLoopComment, readLoopComments } from "../src/loop-backend.ts";
import { resolveTaskIdentifier } from "../src/loop-identifier.ts";
import { matchLoop } from "../src/loop-resources.ts";

const workspace = "11111111-1111-4111-8111-111111111111";
const task = "22222222-2222-4222-8222-222222222222";
const id = "33333333-3333-4333-8333-333333333333";
const base = `loop/workspaces/${workspace}`;
const tasks = `tasks/${task}`;
const route = (suffix: string) => matchLoop(`${base}/${suffix}`.split("/"));

test("Loop actions are discoverable locally, scoped, and never match unsafe or unrelated paths", () => {
  for (const suffix of ["tasks", tasks, `${tasks}/comments`, `${tasks}/labels/remove`, `${tasks}/_actions/delete`,
    `${tasks}/executions/--help/_actions/cancel`, `projects/${id}/delete`, "experts/--profile", `${tasks}/usage/more`]) {
    expect(route(suffix)).toBeUndefined();
  }
  expect(matchLoop(["loop", "workspaces", "--help", "labels"])).toBeUndefined();
  for (const [directory, names] of [
    [`${tasks}/_actions`, ["rerun", "subscribe"]],
    [`${tasks}/executions/${id}/_actions`, ["cancel"]],
    [`${tasks}/attachments/${id}/_actions`, ["download"]],
  ] as const) {
    const path = `octo://${base}/${directory}`;
    const actions = route(directory)!.localRead!(`${path}?profile=work`);
    expect(actions).toEqual(names.map(name => expect.objectContaining({
      path: `${path}/${name}?profile=work`, effects: expect.stringMatching(/\S/),
    })));
  }
});

test("real octo-cli keeps Loop resource lists complete and all mutations scoped to the path", async () => {
  const writes: unknown[] = [];
  const pages: number[] = [];
  const parent = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
  let child: unknown;
  let broken: "total" | "duplicate" | undefined;
  let capped = false;
  let invalidComment: "duplicate" | "workspace" | "task" | undefined;
  const gateway = Bun.serve({
    hostname: "127.0.0.1", port: 0,
    async fetch(req) {
      const url = new URL(req.url);
      const path = url.pathname.replace(/^\/fleet\/api\/v1\//, "");
      if (path === "workspaces") {
        return Response.json({ data: [{ workspace_id: workspace }], pagination: {
          page: 1, page_size: Number(url.searchParams.get("page_size")), total: 1,
        } });
      }
      if (req.headers.get("x-workspace-id") !== workspace) return new Response(null, { status: 403 });
      if (req.method !== "GET") {
        const text = await req.text();
        const body = text ? JSON.parse(text) : undefined;
        writes.push([req.method, path, body]);
        if (path === "tasks") {
          child = { ...body, task_id: id, workspace_id: workspace };
          return Response.json({ data: child }, { status: 201 });
        }
        return Response.json({ data: { id } });
      }
      if (path === `tasks/${id}`) return Response.json({ data: child });
      if (path === tasks) return Response.json({ data: { workspace_id: workspace, task_id: task, identifier: "TEST-1" } });
      const page = Number(url.searchParams.get("page"));
      if (!page) return Response.json({ data: { path, id } });
      pages.push(page);
      const size = Number(url.searchParams.get("page_size"));
      if (path === "tasks/_search") {
        const identifier = url.searchParams.get("q");
        if (identifier === "TEST-4") return Response.json({ error: "denied" }, { status: 403 });
        const row = page === 1 ? { task_id: task, identifier, workspace_id: identifier === "TEST-3" ? id : workspace }
          : { task_id: id, identifier: identifier === "TEST-2" ? identifier : "TEST-10", workspace_id: workspace };
        return Response.json({ data: [row], pagination: { page, page_size: 1, total: 2 } });
      }
      if (path === `workspaces/${workspace}/members`) {
        return Response.json(Array.from({ length: page < 3 ? size : 1 }, (_, i) => ({ uid: `Member-${page}-${i}` })));
      }
      if (path === `${tasks}/comments`) {
        const data = [
          { comment_id: id, parent_id: parent.toUpperCase() },
          { comment_id: task, parent_id: id },
          { comment_id: parent, parent_id: null },
          { comment_id: workspace, parent_id: parent },
          { comment_id: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb", parent_id: null },
        ].slice(page - 1, page).map(row => ({ ...row, task_id: task, content: "comment", attachments: [] }));
        if (invalidComment) {
          const first = data[0]!;
          const extra = invalidComment === "duplicate" ? first : {
            ...first, comment_id: parent, task_id: invalidComment === "task" ? id : task,
            workspace_id: invalidComment === "workspace" ? id : workspace,
          };
          return Response.json({ data: [first, extra], pagination: { page, page_size: 2, total: 2000 } });
        }
        return Response.json({ data, pagination: { page, page_size: 1, total: capped ? 2000 : 5 } });
      }
      return Response.json({ data: [{ path, id: page === 1 || broken === "duplicate" ? task : id }],
        pagination: { page, page_size: 1, total: page === 2 && broken === "total" ? 3 : 2 } });
    },
  });
  const saved = Object.entries(process.env).filter(([key]) => key.startsWith("OCTO_"));
  for (const [key] of saved) delete process.env[key];
  process.env.OCTO_CREDENTIAL_MODE = "task";
  process.env.OCTO_TASK_TOKEN = "bf_loop_resources_fixture";
  process.env.OCTO_API_BASE_URL = `http://127.0.0.1:${gateway.port}`;
  try {
    const binding = { manager: {}, session: {}, generation: 1, callId: "loop-resource" };
    const pin = await captureLoopCredentialPin(undefined, binding);
    const ctx = (suffix: string) => ({ binding, pin, cwd: process.cwd(), path: `octo://${base}/${suffix}` });
    const read = (suffix: string) => route(suffix)!.read!(ctx(suffix));
    const write = (suffix: string, body: Record<string, unknown>) => route(suffix)!.write!(ctx(suffix), body);
    for (const suffix of ["children", "labels", "timeline", "attachments", "subscribers", "executions"]) {
      const path = `${tasks}/${suffix}`;
      const rows = [{ path, id: task }, { path, id }];
      expect(await read(path)).toEqual(["attachments", "executions"].includes(suffix)
        ? rows.map(row => ({ ...row, uri: `${ctx(path).path}/${row.id}` })) : rows);
    }
    const team = `expert_teams/${id}/members`;
    expect(await read(`expert-teams/${id}/members`)).toEqual([{ path: team, id: task }, { path: team, id }]);
    for (const path of [`projects/${id}`, `experts/${id}`, `${tasks}/usage`]) {
      expect(await read(path)).toEqual({ path, id });
    }
    pages.length = 0;
    const children = `${tasks}/children`;
    const window = { firstPage: 1, pageSize: 100, end: 1 };
    expect(await route(children)!.read!({ ...ctx(children), pages: window })).toEqual([{ path: children, id: task }]);
    expect(pages.splice(0)).toEqual([1]);
    await expect(route(children)!.read!({ ...ctx(children), pages: { ...window, firstPage: 2, end: 101 } }))
      .rejects.toThrow(/pagination/);
    expect(pages.splice(0)).toEqual([2]);
    const members = await readLoopCollection(workspace, "members", undefined, undefined, { firstPage: 2, pageSize: 20, end: 21 });
    expect(members.data[0]).toMatchObject({ uid: "Member-2-0" });
    expect(pages.splice(0)).toEqual([2]);
    const tail = await readLoopCollection(workspace, "members", undefined, undefined, { firstPage: 2, pageSize: 20, end: Infinity });
    expect(tail.data.at(-1)).toMatchObject({ uid: "Member-3-0" });
    expect(pages.splice(0)).toEqual([2, 3]);
    const replies = (end: number) => readLoopComments(workspace, task, undefined, undefined, undefined, { parentId: parent, end });
    expect((await replies(1)).data.map(row => row.comment_id)).toEqual([id, task, parent]);
    expect(pages.splice(0)).toEqual([1, 2, 3]);
    expect((await replies(2)).data.map(row => row.comment_id)).toEqual([id, task, parent, workspace]);
    expect(pages.splice(0)).toEqual([1, 2, 3, 4]);
    await expect(readLoopComments(workspace, task, undefined, undefined, { firstPage: 2, pageSize: 20, end: 21 }))
      .rejects.toThrow(/pagination/);
    expect(pages.splice(0)).toEqual([2]);
    capped = true;
    expect((await readLoopComment(workspace, task, id)).comment.comment_id).toBe(id);
    expect(pages.splice(0)).toEqual([1]);
    expect((await readLoopComments(workspace, task, undefined, undefined, { firstPage: 2, pageSize: 1, end: 2 }))
      .data[0]?.comment_id).toBe(task);
    expect(pages.splice(0)).toEqual([2]);
    expect((await replies(1)).data.map(row => row.comment_id)).toEqual([id, task, parent]);
    expect(pages.splice(0)).toEqual([1, 2, 3]);
    await expect(readLoopComments(workspace, task)).rejects.toThrow(/2000/);
    expect(pages.splice(0)).toEqual([1]);
    for (invalidComment of ["duplicate", "workspace", "task"] as const) {
      await expect(readLoopComment(workspace, task, id)).rejects.toThrow(new RegExp(invalidComment, "i"));
      expect(pages.splice(0)).toEqual([1]);
    }
    const resolve = (identifier: string) => resolveTaskIdentifier(ctx(`tasks/${identifier}`), workspace, identifier);
    expect((await resolve("TEST-1")).taskId).toBe(task);
    expect(pages.splice(0)).toEqual([1, 2]);
    await expect(resolve("TEST-2")).rejects.toThrow(/ambiguous/i);
    await expect(resolve("TEST-3")).rejects.toThrow(/workspace/i);
    await expect(resolve("TEST-4")).rejects.toThrow(/denied|403|forbidden/i);
    broken = "total";
    await expect(read(`${tasks}/children`)).rejects.toThrow(/pagination/);
    broken = "duplicate";
    await expect(read(`${tasks}/labels`)).rejects.toThrow(/duplicate/);
    const cancel = `${tasks}/executions/${id}/_actions/cancel`;
    const actions = `${tasks}/_actions`;
    await expect(write(`${tasks}/children`, { title: "bad", parent_task_id: id })).rejects.toThrow(/parent_task_id/);
    await expect(write(`${tasks}/labels`, { label_id: "--profile" })).rejects.toThrow(/label_id/);
    await expect(write("labels", { name: "bug", workspace_id: id })).rejects.toThrow(/workspace_id/);
    await expect(write(`projects/${id}`, { lead_type: "expert", lead_octo_uid: "uid" })).rejects.toThrow(/lead/);
    await expect(write(`${actions}/rerun`, {})).rejects.toThrow(/execution_id/);
    await expect(write(`${actions}/subscribe`, { user_type: "member" })).rejects.toThrow(/user_id/);
    await expect(write(cancel, { execution_id: task })).rejects.toThrow(/execution_id/);
    expect(writes).toEqual([]);
    expect(await write(`${tasks}/children`, { title: "child" })).toMatchObject({ parent_task_id: task, task_id: id });
    expect(await write("labels", { name: "bug", color: "#abcdef" })).toEqual({ id });
    await write(`${tasks}/labels`, { label_id: id });
    await write(`projects/${id}`, { description: null, status: "paused" });
    await write(`${actions}/rerun`, { execution_id: id });
    await write(`${actions}/subscribe`, { user_type: "expert", user_id: id });
    await write(cancel, {});
    expect(writes).toEqual([
      ["POST", "tasks", { title: "child", parent_task_id: task }],
      ["POST", "labels", { name: "bug", color: "#abcdef" }],
      ["POST", `${tasks}/labels`, { label_id: id }],
      ["PATCH", `projects/${id}`, { description: null, status: "paused" }],
      ["POST", `${tasks}/rerun`, { execution_id: id }],
      ["POST", `${tasks}/subscribe`, { user_type: "expert", user_id: id }],
      ["POST", `${tasks}/executions/${id}/cancel`, undefined],
    ]);
  } finally {
    gateway.stop(true);
    delete process.env.OCTO_CREDENTIAL_MODE;
    delete process.env.OCTO_TASK_TOKEN;
    delete process.env.OCTO_API_BASE_URL;
    for (const [key, value] of saved) process.env[key] = value;
  }
}, 30000);
