import { expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { matchDocs } from "../src/docs-resources.ts";
import type { ResourceContext } from "../src/resource.ts";

function route(suffix: string) {
  return matchDocs(["docs", "d_sample", ...suffix.split("/")])!;
}

test("Docs resource paths cannot select a CLI flag, lose integer precision or claim body and sheet routes", () => {
  for (const path of ["docs/d_sample", "docs/d_sample/sheet", "docs/--profile/metadata", "docs/../versions",
    "docs/d_sample/versions/0", "docs/d_sample/versions/--help", "docs/d_sample/comments/9007199254740993/replies",
    "docs/d_sample/comments/1/replies/delete", "docs/d_sample/members/add", "drive/d_sample/comments"]) {
    expect(matchDocs(path.split("/"))).toBeUndefined();
  }
});

test("rejects unanchored comments, conflicting anchors, retargeted replies and non-title metadata writes before dispatch", async () => {
  const ctx = {} as ResourceContext;
  for (const body of [{ body: "x" }, { body: "x", anchorText: "a", occurrence: 0 },
    { body: "x", anchorText: "a", blockPath: "2,-1" }, { body: "x", anchorStart: "YQ==" },
    { body: "x", anchorText: "a", parentId: 3 }, { body: "x", anchor: { kind: "document" }, anchorText: "a" }]) {
    await expect(route("comments").write!(ctx, body)).rejects.toThrow(/anchor|occurrence|blockPath|parentId/i);
  }
  await expect(route("comments/7/replies").write!(ctx, { body: "x", parentId: 8 })).rejects.toThrow(/parentId/);
  await expect(route("metadata").write!(ctx, { title: "x", role: "admin" })).rejects.toThrow(/role/);
  await expect(route("metadata").write!(ctx, { title: " " })).rejects.toThrow(/title/);
});

test("real CLI reads paginated Docs resources, enumerates only live body references and posts path-bound comments", async () => {
  const home = await mkdtemp(join(tmpdir(), "octo-docs-resources-"));
  const writes: unknown[] = [];
  const commentCursors: (string | null)[] = [];
  const server = Bun.serve({
    hostname: "127.0.0.1", port: 0,
    async fetch(req) {
      const url = new URL(req.url);
      const path = url.pathname.replace(/^\/v1\/bot\/docs\/d_sample/, "");
      if (req.headers.get("authorization") !== "Bearer bf_docs_fixture") return new Response(null, { status: 403 });
      if (req.method !== "GET") {
        writes.push([req.method, path, await req.json(), req.headers.get("idempotency-key")]);
        return Response.json(path ? { id: 100 + writes.length } : { docId: "d_sample" });
      }
      switch (path) {
        case "": return Response.json({ docId: "d_sample", title: "Before", docType: "doc" });
        case "/comments":
          if (url.searchParams.get("includeResolved") !== "1") break;
          commentCursors.push(url.searchParams.get("cursor") === "0" ? null : url.searchParams.get("cursor"));
          switch (url.searchParams.get("cursor")) {
            case "7": return Response.json({ items: [{ id: 5 }], nextCursor: 5 });
            case "5": return Response.json({ items: [{ id: 2 }], nextCursor: null });
            default: return Response.json({ items: [{ id: 7 }], nextCursor: 7 });
          }
        case "/comments/7/replies": return Response.json({ items: [{ id: 8, parentId: 7 }], nextCursor: null });
        case "/comments/9/replies": return Response.json({ items: [], nextCursor: 12 });
        case "/comments/10/replies": return Response.json({ items: [{ id: 12 }], nextCursor: 12 });
        case "/members": return Response.json({ items: [{ uid: "a", principalSpaceId: "s" }] });
        case "/versions":
          if (url.searchParams.get("kind") !== "all") break;
          return Response.json({ items: [{ docVersionSeq: 4 }], nextCursor: null });
        case "/versions/4/state": return Response.json({ kind: "document", docVersionSeq: 4 });
        case "/content": return Response.json({ doc: { type: "doc", content: [
          { type: "paragraph", content: [{ type: "image", attrs: { attachId: "att_a", src: "https://private.invalid" } }] },
          { type: "image", attrs: { attachId: "att_a" } }, { type: "image", attrs: { src: "https://external.invalid" } },
          { type: "text", text: "octo-attachment:att_not_a_node" },
        ] } });
      }
      return new Response(null, { status: 404 });
    },
  });
  try {
    const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith("OCTO_")));
    const child = Bun.spawn([process.execPath, "-e", `
      import { matchDocs } from ${JSON.stringify(new URL("../src/docs-resources.ts", import.meta.url).href)};
      import { captureLoopCredentialPin } from ${JSON.stringify(new URL("../src/loop-backend.ts", import.meta.url).href)};
      const binding = { manager: {}, session: {}, generation: 1, callId: "docs-test" };
      const ctx = { binding, pin: await captureLoopCredentialPin(undefined, binding) };
      const route = s => matchDocs(["docs", "d_sample", ...s.split("/")]);
      const result = {};
      for (const s of ["metadata", "comments", "comments/7/replies", "versions", "versions/4", "members", "attachments"]) {
        result[s] = await route(s).read(ctx);
      }
      result.prefix = await route("comments").read({ ...ctx, query: { offset: 1, limit: 1 } });
      result.sorted = await route("comments").read({ ...ctx, query: { sort: "id", limit: 1 } });
      try { await route("comments/9/replies").read(ctx); } catch (err) { result.pagination = err.message; }
      try { await route("comments/10/replies").read({ ...ctx, query: { limit: 2 } }); } catch (err) { result.boundary = err.message; }
      await route("metadata").write(ctx, { title: "--profile" }, result.metadata);
      result.root = await route("comments").write(ctx, { body: "Why?", anchorText: "quote", occurrence: 2, blockPath: "0,2" });
      result.reply = await route("comments/7/replies").write(ctx, { body: "Yes", idempotencyKey: "key-7" });
      console.log(JSON.stringify(result));
    `], { env: { ...env, HOME: home, OCTO_TOKEN: "bf_docs_fixture", OCTO_API_BASE_URL: `http://127.0.0.1:${server.port}` }, stdout: "pipe", stderr: "pipe" });
    const [stdout, stderr, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
    expect({ code, stderr }).toMatchObject({ code: 0 });
    expect(commentCursors).toEqual([null, "7", "5", null, "7", null, "7", "5"]);
    expect(JSON.parse(stdout)).toMatchObject({
      metadata: { title: "Before" }, comments: [{ id: 7 }, { id: 5 }, { id: 2 }], "comments/7/replies": [{ id: 8, parentId: 7 }],
      prefix: [{ id: 7 }, { id: 5 }], sorted: [{ id: 7 }, { id: 5 }, { id: 2 }],
      versions: [{ docVersionSeq: 4 }], "versions/4": { kind: "document", docVersionSeq: 4 },
      members: [{ uid: "a", principalSpaceId: "s" }], pagination: expect.stringMatching(/cursor/i),
      boundary: expect.stringMatching(/cursor/i),
      attachments: { coverage: expect.stringMatching(/live/i), items: [{ attachId: "att_a", references: 2 }] },
      root: { id: 102 }, reply: { id: 103 },
    });
    expect(stdout).not.toContain("private.invalid");
    expect(writes).toEqual([
      ["PATCH", "", { title: "--profile" }, null],
      ["POST", "/comments", { body: "Why?", anchorText: "quote", occurrence: 2, blockPath: "0,2" }, null],
      ["POST", "/comments", { body: "Yes", parentId: 7 }, "key-7"],
    ]);
  } finally {
    server.stop(true);
    await rm(home, { recursive: true, force: true });
  }
}, 30000);
