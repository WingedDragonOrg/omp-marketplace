import { expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { matchHtml } from "../src/html-resources.ts";
import type { ResourceContext } from "../src/resource.ts";

test("HTML resource paths do not capture document edits, flags or ambiguous versions", () => {
  for (const path of [
    "html", "html/legacy", "docs/legacy/comments", "html/--help/assets", "html/../members",
    "html/legacy/grants", "html/legacy/comments/1", "html/legacy/versions/1/extra",
    ...["0", "01", "latest", "v2", "-2", "1e2", "9007199254740992"].map(n => `html/legacy/versions/${n}`),
  ]) expect(matchHtml(path.split("/"))).toBeUndefined();
  for (const suffix of ["versions", "versions/3", "assets", "members"]) {
    const route = matchHtml(["html", "legacy", ...suffix.split("/")]);
    expect(route?.schema.operations).toEqual([{ tool: "read", action: suffix.includes("/") ? "get" : "list" }]);
    expect(route?.write).toBeUndefined();
  }
});

test("HTML comments reject target overrides, blank text, invalid selectors and ambiguous replies before invoking the CLI", async () => {
  const route = matchHtml(["html", "legacy", "comments"])!;
  const ctx = {} as ResourceContext;
  for (const fields of [
    { slug: "another" }, { text: " " }, { version: "all" }, { version: -1 }, { version: 2.5 },
    { parent_id: "" }, { anchor: [] }, { anchor: { kind: "element", aid: "a" }, parent_id: "root" },
  ]) await expect(route.write!(ctx, { text: "Hello", ...fields })).rejects.toThrow(/HTML comment/);
});

test("real octo-cli reads immutable HTML versions, grants, media and all comments and posts anchored comments and replies", async () => {
  const slug = "legacy-page";
  const versions = [{ n: 2, created: "2026-01-01", author: "alice" }];
  const source = { slug, version: 2, html: "<h1>History</h1>" };
  const assets = [{ name: "logo.png", mime: "image/png", size: 12, sha256: "abc" }];
  const grants = [{ uid: "alice", role: "reader" }];
  const root = { text: "--help", version: "v2", anchor: { kind: "element", aid: "heading" } };
  const reply = { text: "Reply", version: 2, parent_id: "root" };
  const comments = [{ id: "root", ...root, replies: [{ id: "reply", ...reply }] }];
  const posted: unknown[] = [];
  const configDir = mkdtempSync(join(tmpdir(), "omp-html-resources-"));
  const server = Bun.serve({
    hostname: "127.0.0.1", port: 0,
    async fetch(request) {
      const { pathname, searchParams } = new URL(request.url);
      if (pathname === "/docs-html/v1/comments") {
        if (request.method === "POST") {
          posted.push(await request.json());
          return Response.json({ data: { id: posted.length === 1 ? "root" : "reply", slug } });
        }
        if (searchParams.get("slug") === slug && searchParams.get("version") === "all") {
          return Response.json({ items: comments, total: 1, page: 1, page_size: 1 });
        }
      }
      if (request.method === "GET" && pathname.startsWith(`/docs-html/v1/docs/${slug}/`)) {
        switch (pathname.split("/").at(-1)) {
          case "versions": return Response.json({ data: versions });
          case "assets": return Response.json({ data: assets });
          case "grants": return Response.json({ data: grants });
          case "source": if (searchParams.has("version")) return Response.json({ data: source });
        }
      }
      return new Response("unexpected request", { status: 404 });
    },
  });
  try {
    const program = `
      import { matchHtml } from "./src/html-resources.ts";
      import { captureLoopCredentialPin } from "./src/loop-backend.ts";
      const binding = { manager: {}, session: {}, generation: 1, callId: "html-resources" };
      const pin = await captureLoopCredentialPin(undefined, binding);
      const ctx = { pin, binding, cwd: process.cwd(), path: "octo://html/legacy-page/comments" };
      const route = suffix => matchHtml(["html", "legacy-page", ...suffix.split("/")]);
      const result = [];
      for (const suffix of ["versions", "versions/2", "assets", "members", "comments"]) result.push(await route(suffix).read(ctx));
      for (const body of ${JSON.stringify([root, reply])}) result.push(await route("comments").write(ctx, body));
      await route("versions/3").read(ctx).then(() => { throw new Error("accepted wrong version"); }, error => {
        if (!/version mismatch/.test(error.message)) throw error;
      });
      console.log(JSON.stringify(result));`;
    const child = Bun.spawn([process.execPath, "-e", program], {
      cwd: join(import.meta.dir, ".."), stdout: "pipe", stderr: "pipe",
      env: {
        ...process.env, OCTO_API_BASE_URL: `http://127.0.0.1:${server.port}`, OCTO_CONFIG_DIR: configDir,
        OCTO_TOKEN: "bf_html_fixture_token", OCTO_CREDENTIAL_MODE: "", OCTO_BOT_ID: "", OCTO_BOT_TOKEN: "", OCTO_TASK_TOKEN: "",
      },
    });
    const [stdout, stderr, exitCode] = await Promise.all([
      new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited,
    ]);
    expect({ exitCode, stderr }).toEqual({ exitCode: 0, stderr: "" });
    expect(JSON.parse(stdout)).toEqual([versions, source, assets, grants, comments, { id: "root", slug }, { id: "reply", slug }]);
    expect(posted).toEqual([{ slug, ...root }, { slug, ...reply }]);
  } finally {
    server.stop(true);
    rmSync(configDir, { recursive: true, force: true });
  }
}, 30_000);
