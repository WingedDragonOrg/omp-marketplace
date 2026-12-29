import { expect, test } from "bun:test";
import { mkdtemp, mkdir, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { driveFolderWrite, matchDrive } from "../src/drive-resources.ts";
import type { ResourceContext } from "../src/resource.ts";
import { withDownloadFile, withUploadFile } from "../src/workspace-transfer.ts";

const id = "18446744073709551615";
const folder = ["drive", "spaces", "shared:fixture", "folders", id];
const bytes = new Uint8Array([0, 128, 255, 10]);

test("Drive writes require exact paths and reject numeric IDs, unknown fields and unsafe transfer paths before HTTP", async () => {
  const home = await mkdtemp(join(tmpdir(), "drive-safety-"));
  const cwd = join(home, "work");
  const ctx = { cwd } as ResourceContext;
  try {
    await mkdir(cwd);
    await writeFile(join(home, "secret"), "outside");
    await writeFile(join(cwd, "existing"), "inside");
    await symlink(home, join(cwd, "escape"));
    await symlink(join(home, "secret"), join(cwd, "link"));
    for (const invalid of ["0", "18446744073709551616", "--help", "1/2"]) {
      expect(matchDrive(["drive", "files", invalid, "shares"])).toBeUndefined();
    }
    expect(matchDrive(["drive", "files", id, "shares", "new"])).toBeUndefined();
    expect(driveFolderWrite({ type: "doc" }, folder)).toBeUndefined();
    expect(driveFolderWrite({ type: "upload" }, folder.slice(0, 3))).toBeUndefined();
    const write = (suffix: string) => matchDrive(["drive", "files", id, ...suffix.split("/")])!.write!;
    await expect(write("copies")(ctx, { parent_id: 10 })).rejects.toThrow(/parent_id/);
    await expect(write("shares")(ctx, { permission: "admin" })).rejects.toThrow(/permission/);
    await expect(write("shares")(ctx, { file_id: "2" })).rejects.toThrow(/file_id/);
    const save = write("_actions/save-as");
    await expect(save(ctx, { name: "copy.md", content: "body" })).rejects.toThrow(/read.*content/i);
    await expect(save(ctx, { name: "copy.md", content: 1 })).rejects.toThrow(/content.*string/i);
    await expect(save(ctx, { name: "copy.md", content: "body", parent_id: "0" })).rejects.toThrow(/parent_id/);
    const upload = driveFolderWrite({ type: "upload" }, folder)!.write!;
    for (const path of ["../secret", join(home, "secret"), "escape/secret", "link"]) {
      await expect(upload(ctx, { type: "upload", path })).rejects.toThrow(/workspace|symlink|regular file/i);
    }
    for (const path of ["../new", "escape/new", "existing", "link"]) {
      await expect(write("_actions/download")(ctx, { path })).rejects.toThrow(/workspace|exist|symlink/i);
    }
    expect(await readFile(join(cwd, "existing"), "utf8")).toBe("inside");
    expect(await readFile(join(home, "secret"), "utf8")).toBe("outside");
  } finally {
    await rm(home, { recursive: true, force: true });
  }
});

test("workspace transfers preserve upload names and refuse files or symlinks created during download", async () => {
  const cwd = await mkdtemp(join(tmpdir(), "transfer-safety-"));
  const ctx = { cwd } as ResourceContext;
  try {
    await writeFile(join(cwd, "source.bin"), bytes);
    await withUploadFile(ctx, "source.bin", async staged => {
      expect(basename(staged)).toBe("source.bin");
      await writeFile(join(cwd, "source.bin"), "changed");
      expect(new Uint8Array(await readFile(staged))).toEqual(bytes);
    });
    const target = join(cwd, "new.bin");
    await expect(withDownloadFile(ctx, "new.bin", async staged => {
      await writeFile(staged, bytes);
      await writeFile(target, "existing");
    })).rejects.toThrow(/exist/i);
    expect(await readFile(target, "utf8")).toBe("existing");
    await expect(withDownloadFile(ctx, "other.bin", async staged => {
      await symlink(target, staged);
    })).rejects.toThrow(/symlink|regular file/i);
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
});

test("real CLI scopes shares, follows mounted histories and transfers a pinned binary without forwarding credentials", async () => {
  const home = await mkdtemp(join(tmpdir(), "drive-resources-"));
  const token = "bf_drive_resources_fixture";
  const posts = new Map<string, string>();
  const seen: string[] = [];
  let uploaded: Uint8Array | undefined;
  const server = Bun.serve({
    hostname: "127.0.0.1", port: 0,
    async fetch(req) {
      const url = new URL(req.url);
      const path = url.pathname;
      seen.push(`${req.method} ${path}`);
      if (path === "/signed") {
        if (req.headers.has("authorization")) return new Response(null, { status: 403 });
        if (req.method === "PUT") uploaded = new Uint8Array(await req.arrayBuffer());
        return new Response(bytes);
      }
      if (req.headers.get("authorization") !== `Bearer ${token}`) return new Response(null, { status: 401 });
      if (req.method === "POST") posts.set(path, await req.text());
      const drive = "/v1/bot/drive";
      const node = { id, name: "sample.bin", type: "blob", parent_id: "0", space_id: folder[2] };
      if (path === `${drive}/shares`) {
        const share = { id: "current", drive_file_id: id, permission: "view" };
        return Response.json(req.method === "GET" ? { shares: [share, { id: "foreign", drive_file_id: "2" }] } : share);
      }
      if (path === `${drive}/files/${id}`) return Response.json(node);
      if (path === `${drive}/files/2` || path === `${drive}/files/3`) {
        const key = path.slice(-1);
        return Response.json({ ...node, id: key, type: "doc", ref_id: `ref-${key}` });
      }
      if (path === "/v1/bot/docs/ref-2") return Response.json({ docId: "ref-2", docType: "sheet" });
      if (path === "/v1/bot/docs/ref-3") return Response.json({ docId: "ref-3", docType: "html", octoDocSlug: "legacy" });
      if (path === "/v1/bot/docs/ref-2/versions" && url.searchParams.get("kind") === "all") {
        return Response.json(url.searchParams.get("cursor") === "9"
          ? { items: [{ docVersionSeq: 8 }], nextCursor: null } : { items: [{ docVersionSeq: 9 }], nextCursor: 9 });
      }
      if (path === "/docs-html/v1/docs/legacy/versions") return Response.json({ data: [{ n: 5 }] });
      if (path === `${drive}/files/${id}/copy` || path === `${drive}/folders`) return Response.json({ ...node, id: "10" });
      if (path === `${drive}/files/prepare-upload`) {
        await writeFile(join(home, "source.bin"), "replacement bytes");
        return Response.json({ file_id: id, upload_url: `${url.origin}/signed`, content_type: "application/octet-stream", max_file_size: bytes.length });
      }
      if (path === `${drive}/files/${id}/confirm-upload`) return Response.json({ ...node, status: "confirmed" });
      if (path === `${drive}/files/${id}/download`) return Response.json({ url: `${url.origin}/signed` });
      return new Response(null, { status: 404 });
    },
  });
  try {
    await writeFile(join(home, "source.bin"), bytes);
    const program = `
      import { captureLoopCredentialPin } from ${JSON.stringify(new URL("../src/loop-backend.ts", import.meta.url).href)};
      import { matchDrive, driveFolderWrite } from ${JSON.stringify(new URL("../src/drive-resources.ts", import.meta.url).href)};
      const binding = { manager: {}, session: {}, generation: 1, callId: "drive-test" };
      const ctx = { pin: await captureLoopCredentialPin(undefined, binding), binding, cwd: process.env.HOME };
      const route = (suffix, key = "${id}") => matchDrive(["drive", "files", key, ...suffix.split("/")]);
      const put = body => driveFolderWrite(body, ${JSON.stringify(folder)}).write(ctx, body);
      console.log(JSON.stringify({
        shares: await route("shares").read(ctx),
        link: await route("shares").write(ctx, { permission: "view", expires_in_seconds: 600 }),
        copy: await route("copies").write(ctx, { parent_id: "${id}", name: "--help" }),
        folder: await put({ type: "folder", name: "--dry-run" }),
        docs: await route("versions", "2").read(ctx),
        prefix: await route("versions", "2").read({ ...ctx, query: { limit: 1 } }),
        sorted: await route("versions", "2").read({ ...ctx, query: { sort: "docVersionSeq", limit: 1 } }),
        html: await route("versions", "3").read(ctx),
        blob: await route("versions").read(ctx).catch(e => e.message),
        upload: await put({ type: "upload", path: "source.bin", name: "--help" }),
        download: await route("_actions/download").write(ctx, { path: "received.bin" }),
      }));`;
    const child = Bun.spawn([process.execPath, "-e", program], {
      env: { PATH: process.env.PATH, HOME: home, OCTO_API_BASE_URL: `http://127.0.0.1:${server.port}`, OCTO_TOKEN: token, NO_PROXY: "127.0.0.1" },
      stdout: "pipe", stderr: "pipe",
    });
    const [stdout, stderr, status] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
    expect({ status, stderr, seen }).toMatchObject({ status: 0 });
    const result = JSON.parse(stdout);
    expect(result.shares).toEqual([expect.objectContaining({ drive_file_id: id })]);
    expect(result.link.share_url).toContain("/drive/s/current");
    expect(result.copy.id).toBe("10");
    expect(result.docs).toEqual([{ docVersionSeq: 9 }, { docVersionSeq: 8 }]);
    expect(result.prefix).toEqual([{ docVersionSeq: 9 }]);
    expect(result.sorted).toEqual(result.docs);
    expect(seen.filter(request => request === "GET /v1/bot/docs/ref-2/versions")).toHaveLength(5);
    expect(result.html).toEqual([{ n: 5 }]);
    expect(result.blob).toMatch(/blob.*version/i);
    expect(JSON.parse(posts.get("/v1/bot/drive/shares")!)).toMatchObject({ permission: "view", expires_in_seconds: 600 });
    for (const path of ["folders", `files/${id}/copy`, "files/prepare-upload"]) {
      expect(posts.get(`/v1/bot/drive/${path}`)).toContain(id);
    }
    expect(JSON.parse(posts.get("/v1/bot/drive/files/prepare-upload")!).name).toBe("--help");
    expect(uploaded).toEqual(bytes);
    expect(new Uint8Array(await readFile(join(home, "received.bin")))).toEqual(bytes);
  } finally {
    server.stop(true);
    await rm(home, { recursive: true, force: true });
  }
}, 30000);
