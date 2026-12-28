import { expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ResourceContext } from "../src/resource.ts";
import { resourceBrowserPath, resourceBrowserTarget } from "../src/resource-browser-links.ts";

const list = { taskArgs: [], limit: 5, fields: ["id"] };

async function pathFor(path: string, collection = false) {
  const target = resourceBrowserTarget(path.split("/"), collection ? list : undefined);
  if (!target) throw new Error(`No browser target for ${path}`);
  return resourceBrowserPath(target, {} as ResourceContext);
}

test("Docs and HTML share the home page and open readable subresources in the owning document", async () => {
  for (const domain of ["docs", "html"]) {
    expect(await pathFor(domain, true)).toBe("/docs");
    expect(await pathFor(`${domain}/d_1`)).toBe("/d/d_1");
    expect(await pathFor(`${domain}/d_1/versions/42`)).toBe("/d/d_1");
    for (const suffix of ["comments", "members", "versions"]) {
      expect(await pathFor(`${domain}/d_1/${suffix}`, true)).toBe("/d/d_1");
    }
  }
  for (const suffix of ["comments/3/replies", "attachments", "sheets"]) {
    expect(await pathFor(`docs/d_1/${suffix}`, true)).toBe("/d/d_1");
  }
  expect(await pathFor("docs/d_1/metadata")).toBe("/d/d_1");
  expect(await pathFor("docs/d_1/sheets/default/ranges/A1:CV10000")).toBe("/d/d_1");
  expect(await pathFor("html/project-notes/assets", true)).toBe("/d/project-notes");
});

test("Drive collections open their space or folder without forwarding list parameters", async () => {
  expect(await pathFor("drive", true)).toBe("/drive");
  expect(await pathFor("drive/spaces", true)).toBe("/drive");
  expect(await pathFor("drive/spaces/shared:1", true)).toBe("/drive?space=shared%3A1");
  expect(await pathFor("drive/spaces/shared:1/folders/0", true)).toBe("/drive?space=shared%3A1");
  expect(await pathFor("drive/spaces/A&file=9/folders/123", true)).toBe("/drive?space=A%26file%3D9&file=123");
});

test("write-only paths, unknown resources, malformed ranges and list queries on instances stay inert", () => {
  for (const path of [
    "docs/d_1/comments/3", "docs/d_1/comments/0/replies", "docs/d_1/versions/0", "html/project/versions/latest",
    "docs/d_1/sheets/default/ranges/B2:A1", "docs/d_1/sheets/default/ranges/A1:CW1", "html/project/attachments",
    "drive/files/123/copies", "drive/files/123/_actions/download", "drive/files/123/shares/1", "drive/files/invalid",
    "drive/spaces/s/folders/1/mounts/d_1", "drive/spaces/s/folders/bad", "other/d_1",
  ]) expect(resourceBrowserTarget(path.split("/"))).toBeUndefined();
  for (const path of [
    "docs/d_1", "html/project", "docs/d_1/metadata", "docs/d_1/versions/42", "html/project/versions/1",
    "docs/d_1/sheets/default/ranges/A1:A1", "drive/files/123", "drive/files/123/content",
  ]) expect(resourceBrowserTarget(path.split("/"), list)).toBeUndefined();
});

test("Drive subresources use pinned node metadata for previews, mounted documents and folders", async () => {
  const config = await mkdtemp(join(tmpdir(), "octo-browser-"));
  const server = Bun.serve({
    hostname: "127.0.0.1", port: 0,
    fetch(req) {
      const id = /^\/v1\/bot\/drive\/files\/([123])$/.exec(new URL(req.url).pathname)?.[1];
      if (!id || req.method !== "GET") return new Response(null, { status: 404 });
      const node = { id, space_id: "shared:1", parent_id: "0", name: "A & B.pdf" };
      if (id === "2") return Response.json({ ...node, type: "doc", ref_id: "d_2", doc_space_id: "team:2" });
      return Response.json({ ...node, type: id === "3" ? "folder" : "blob" });
    },
  });
  try {
    const program = `
      import { captureLoopCredentialPin } from "./src/loop-backend.ts";
      import { resourceBrowserPath, resourceBrowserTarget } from "./src/resource-browser-links.ts";
      const binding = { manager: {}, session: {}, generation: 1, callId: "browser-links" };
      const pin = await captureLoopCredentialPin(undefined, binding);
      const paths = [];
      for (const suffix of ["1/content", "1/shares", "2/versions", "3"]) {
        const path = "drive/files/" + suffix;
        const query = /shares|versions/.test(suffix) ? { taskArgs: [], limit: 1 } : undefined;
        const target = resourceBrowserTarget(path.split("/"), query);
        paths.push(await resourceBrowserPath(target, { binding, pin, cwd: process.cwd(), path: "octo://" + path }));
      }
      console.log(JSON.stringify(paths));`;
    const child = Bun.spawn([process.execPath, "-e", program], {
      cwd: join(import.meta.dir, ".."), stdout: "pipe", stderr: "pipe",
      env: {
        ...process.env, OCTO_API_BASE_URL: `http://127.0.0.1:${server.port}`, OCTO_CONFIG_DIR: config,
        OCTO_TOKEN: "bf_browser_fixture", OCTO_CREDENTIAL_MODE: "", OCTO_BOT_ID: "", OCTO_BOT_TOKEN: "", OCTO_TASK_TOKEN: "",
      },
    });
    const [stdout, stderr, exitCode] = await Promise.all([
      new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited,
    ]);
    expect({ exitCode, stderr }).toEqual({ exitCode: 0, stderr: "" });
    expect(JSON.parse(stdout)).toEqual([
      "/drive/f/1?name=A+%26+B.pdf&spaceId=shared%3A1", "/drive/f/1?name=A+%26+B.pdf&spaceId=shared%3A1",
      "/d/d_2?sp=team%3A2", "/drive?space=shared%3A1&file=3",
    ]);
  } finally {
    server.stop(true);
    await rm(config, { recursive: true, force: true });
  }
}, 30_000);
