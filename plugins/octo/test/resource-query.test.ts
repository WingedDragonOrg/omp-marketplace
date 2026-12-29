import { expect, test } from "bun:test";
import { applyListQuery, parseListQuery, planPages } from "../src/resource-query.ts";

function query(search: string, tasks = false) {
  return parseListQuery(new URLSearchParams(search), tasks);
}

test("sorts before paging and projecting; preserves Docs totals and the original list", () => {
  const items = [
    { id: "a", updated_at: "2026-01-01", title: "First" },
    { id: "b", updated_at: "2026-02-01", title: "Second" },
    { id: "c", updated_at: "2026-03-01", title: "Third" },
  ];
  const docs = { items, total: 45 };
  expect(applyListQuery(docs, query(""))).toBe(docs);
  expect(applyListQuery(docs, query("sort=updated_at&order=desc&offset=1&limit=1&fields=id,title")))
    .toEqual({ items: [{ id: "b", title: "Second" }], total: 45 });
  expect(items.map(item => item.id)).toEqual(["a", "b", "c"]);
  expect(applyListQuery(items, query("offset=3"))).toEqual([]);
});

test("skipping remote pages and slicing locally gives the same records as slicing the full list", () => {
  const items = Array.from({ length: 74 }, (_, n) => ({ id: String(n), rank: n % 7 }));
  for (const search of [
    "offset=21", "offset=39&limit=3", "offset=37&limit=19", "offset=40&limit=30&fields=id",
    "offset=72&limit=30", "offset=200&limit=3", "sort=rank&order=desc&limit=2&offset=21",
  ]) {
    const original = query(search);
    const { pages, query: local } = planPages(original, 20);
    const fetched = pages ? items.slice((pages.firstPage - 1) * pages.pageSize,
      Math.ceil(pages.end / pages.pageSize) * pages.pageSize) : items;
    expect(applyListQuery(fetched, local!), search).toEqual(applyListQuery(items, original));
  }
});

test("Drive pages sort mixed entries together, keep nulls last and retain lossless IDs", () => {
  const page = { total: 4 };
  const entries = [
    { id: "9007199254740993", type: "folder", name: "Folder" },
    { id: "2", type: "blob", size: 2 },
    { id: "3", type: "doc", size: null },
    { id: "4", type: "blob", size: 10 },
  ];
  expect(applyListQuery({ entries, page }, query("sort=size&order=desc&fields=id,size&limit=3")))
    .toEqual({ entries: [{ id: "4", size: 10 }, { id: "2", size: 2 }, { id: "9007199254740993" }], page });
  expect(applyListQuery({ spaces: [{ id: "shared:fixture", name: "Fixture" }], page }, query("fields=id")))
    .toEqual({ spaces: [{ id: "shared:fixture" }], page });
});

test("rejects malformed parameters and non-task filters rather than silently widening results", () => {
  for (const search of ["status=done", "priority=high", "assignee_id=x", "label_ids=x", "profile=a", "x=1",
    "limit=1&%6cimit=2", "limit=0", "offset=-1", "offset=1e3", "limit=9007199254740992", "sort=a.b",
    "order=desc", "sort=id&order=up", "fields=title,,id", "fields=__proto__", "fields=id,id"]) {
    expect(() => query(search)).toThrow();
  }
  for (const search of ["status=done&status=todo", "status=done,", "priority=--help", "assignee_id=123",
    "label_ids=00000000-0000-4000-8000-000000000001,bad", "assignee_id=--profile"]) {
    expect(() => query(search, true)).toThrow();
  }
});

test("real task list CLI sends validated unions and IDs to Loop, not local sort or projection", async () => {
  const workspace = "00000000-0000-4000-8000-000000000001";
  const assignee = "00000000-0000-4000-8000-000000000002";
  const labels = "00000000-0000-4000-8000-000000000003,00000000-0000-4000-8000-000000000004";
  const filters = { status: "todo,in_progress", priority: "urgent,high", assignee_id: assignee, label_ids: labels };
  const parsed = parseListQuery(new URLSearchParams({ ...filters, sort: "updated_at", fields: "task_id", limit: "1" }), true);
  const requests: URL[] = [];
  const server = Bun.serve({
    hostname: "127.0.0.1", port: 0,
    fetch(req) {
      requests.push(new URL(req.url));
      return Response.json({ data: [], pagination: { page: 1, page_size: 20, total: 0 } });
    },
  });
  try {
    const child = Bun.spawn(["octo-cli", "loop", "task", "list", "--workspace-id", workspace, ...parsed.taskArgs], {
      env: { PATH: process.env.PATH, OCTO_TOKEN: "bf_list_query_fixture", OCTO_API_BASE_URL: server.url.origin },
      stdout: "ignore", stderr: "pipe",
    });
    const error = await new Response(child.stderr).text();
    expect(await child.exited, error).toBe(0);
    expect(requests.map(url => url.pathname)).toEqual(["/fleet/api/v1/tasks"]);
    const sent = Object.fromEntries(requests[0]!.searchParams);
    expect(sent).toMatchObject(filters);
    for (const local of ["sort", "fields", "limit"]) expect(sent).not.toHaveProperty(local);
  } finally {
    server.stop(true);
  }
});
