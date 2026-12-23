import { expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { matchSheets } from "../src/sheet-resources.ts";

const prefix = ["docs", "d_123", "sheets"];

test("sheet resources only match exact, ordered rectangles within A1:CV10000", () => {
  expect(matchSheets(prefix)?.write).toBeUndefined();
  expect(matchSheets([...prefix, "default", "ranges", "CV10000:CV10000"])?.operation).toBe("update");
  for (const range of ["A0:B2", "A1:CW1", "A1:A10001", "F1:A20", "A2:F1", "A1:F20:2", "A1", "A1:Z"]) {
    expect(matchSheets([...prefix, "default", "ranges", range])).toBeUndefined();
  }
  expect(matchSheets(["docs", "--help", "sheets"])).toBeUndefined();
  expect(matchSheets([...prefix, "other!tab", "ranges", "A1:B2"])).toBeUndefined();
  expect(matchSheets([...prefix, "default", "ranges", "A1:B2", "extra"])).toBeUndefined();
});

test("real CLI scopes every page, guards the edit with If-Match and rejects escapes before PATCH", async () => {
  const home = await mkdtemp(join(tmpdir(), "octo-sheet-"));
  const tab = { sheetId: "default", name: "Sheet1", order: 0, rowCount: 200, columnCount: 20 };
  const reads: (string | null)[] = [];
  const patches: unknown[] = [];
  const server = Bun.serve({
    hostname: "127.0.0.1", port: 0,
    async fetch(req) {
      const { pathname, searchParams } = new URL(req.url);
      if (req.headers.get("authorization") !== "Bearer bf_sheet_fixture") return new Response(null, { status: 401 });
      const docId = "d_123";
      if (pathname === `/v1/bot/docs/${docId}/sheets`) return Response.json({ docId, items: [tab] });
      if (pathname !== `/v1/bot/docs/${docId}/sheet`) return new Response(null, { status: 404 });
      if (req.method === "PATCH") {
        patches.push({ version: req.headers.get("if-match"), body: await req.json() });
        return Response.json({ docId, baseVersion: "djI=", bytes: 220, newDocVersionSeq: 2 });
      }
      const sheetId = searchParams.get("sheetId");
      if (sheetId !== tab.sheetId || !searchParams.has("limit")) return new Response(null, { status: 400 });
      const cursor = searchParams.get("cursor");
      reads.push(cursor);
      return Response.json({
        docId, sheetId, baseVersion: "djE=", hasMore: !cursor, nextCursor: cursor ? null : "--opaque+cursor",
        sheetCells: cursor ? { "default!19:5": { f: "=2+3" }, "default!20:5": { v: 4 } }
          : { "default!1:1": { v: false }, "default!0:1": { v: 3 }, "default!2:6": { v: 10 } },
      });
    },
  });
  try {
    const program = `
      import assert from 'node:assert/strict';
      import { captureLoopCredentialPin } from '${new URL("../src/loop-backend.ts", import.meta.url).href}';
      import { matchSheets } from '${new URL("../src/sheet-resources.ts", import.meta.url).href}';
      const binding = { manager: {}, session: {}, generation: 1, callId: 'sheet' };
      const pin = await captureLoopCredentialPin(undefined, binding);
      const path = 'octo://docs/d_123/sheets';
      const ctx = { pin, binding, cwd: process.cwd(), path };
      const tabs = await matchSheets(['docs','d_123','sheets']).read(ctx);
      const route = matchSheets(['docs','d_123','sheets',tabs[0].sheetId,'ranges','B2:F20']);
      ctx.path += '/default/ranges/B2:F20';
      const snapshot = await route.read(ctx);
      const body = { cells: { 'default!1:1': { v: 0, s: { bl: 1 } }, 'default!19:5': null } };
      for (const key of ['default!1:0','default!0:1','default!20:5','default!19:6','other!1:1','default!01:1']) {
        await assert.rejects(route.write(ctx, { cells: { ...body.cells, [key]: null } }, snapshot), /range/);
      }
      for (const bad of [{...body, sheets:{}}, {...body, baseVersion:'x'}, {cells:{}}, {cells:{'default!1:1':{v:[]}}}]) {
        await assert.rejects(route.write(ctx, bad, snapshot), /cells/);
      }
      await assert.rejects(route.write(ctx, body), /snapshot/);
      const result = await route.write(ctx, body, snapshot);
      console.log(JSON.stringify({ tabs, snapshot, result }));
    `;
    const child = Bun.spawn([process.execPath, "-e", program], {
      env: { PATH: process.env.PATH, HOME: home, OCTO_TOKEN: "bf_sheet_fixture", OCTO_API_BASE_URL: `http://127.0.0.1:${server.port}` },
      stdout: "pipe", stderr: "pipe",
    });
    const [exit, stdout, stderr] = await Promise.all([child.exited, new Response(child.stdout).text(), new Response(child.stderr).text()]);
    expect({ exit, stderr }).toEqual({ exit: 0, stderr: "" });
    const { tabs, snapshot, result } = JSON.parse(stdout);
    expect(tabs).toEqual([tab]);
    expect(reads).toEqual([null, "--opaque+cursor"]);
    expect(snapshot.cells).toEqual({ "default!1:1": { v: false }, "default!19:5": { f: "=2+3" } });
    expect(patches).toEqual([{ version: "djE=", body: { cells: { "default!1:1": { v: 0, s: { bl: 1 } }, "default!19:5": null } } }]);
    expect(result).toMatchObject({ docId: "d_123", baseVersion: "djI=" });
  } finally {
    server.stop(true);
    await rm(home, { recursive: true, force: true });
  }
}, 30000);
