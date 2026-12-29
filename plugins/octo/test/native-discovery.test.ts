import { expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { discoveryGlob, readAlias } from "../src/native-discovery.ts";

const web = "https://im.deepminer.com.cn";
const ws = "11111111-1111-4111-8111-111111111111";
const id = "22222222-2222-4222-8222-222222222222";
const folder = "18446744073709551614";
const blob = "18446744073709551615";
const tasks = `octo://loop/workspaces/${ws}/tasks`;
const space = "octo://drive/spaces/shared%3Afixture";

test("discovery leaves existing paths alone and rejects ambiguous selectors before resolving", () => {
  for (const path of ["local.md", `${web}/d/d_example`, "https://example.org/drive/f/123", `${tasks}/${id}`, `${tasks}/${id}/comments`]) {
    expect(readAlias(path)).toBeUndefined();
  }
  for (const path of [
    "http://im.deepminer.com.cn/drive/f/1", `${web}:8443/drive/f/1`, `${web}@example.org/drive/f/1`,
    "https://foo@im.deepminer.com.cn/fleet/team/issues/OCTO-1",
    `${web}/d/d_mounted?sp=alpha&sp=beta`, `${web}/d/d_mounted?sp=x&extra=y`,
    `${web}/drive?file=1`, `${web}/drive?space=x&space=y&file=1`, `${web}/drive/f/1?spaceId=x&space=y`,
    `${web}/drive/f/1?profile=a&%70rofile=b`, `${web}/drive/f/1?profile=%ZZ`, `${web}/drive/f/1#x`,
    `${web}/fleet/%2e%2e/issues/OCTO-1`, `${web}/fleet/a%2Fb/issues/OCTO-1`, `${web}/fleet/team/projects/not-a-uuid`,
    `${web}/fleet/team/issues/OCTO-1?foo=1`, `${tasks}/OCTO-1?profile=`, `${tasks}/OCTO-1?limit=1`,
  ]) expect(() => readAlias(path), path).toThrow();
  expect(readAlias(`${tasks}/OCTO-1`, "default")?.profile).toBe("default");
  expect(discoveryGlob("octo://im/groups/*")).toBeUndefined();
  expect(discoveryGlob("octo://drive/spaces/a%2Fb/*", "work")?.path).toBe("octo://drive/spaces/a%2Fb?profile=work");
  expect(() => discoveryGlob("octo://html/*?profile=a&profile=b")).toThrow();
});

test("real OMP and CLI follow scoped links, update the resolved task, and read glob hits without recursive discovery", async () => {
  const cwd = await mkdtemp(join(tmpdir(), "octo-discovery-"));
  const task = { task_id: id, workspace_id: ws, title: "Discovery task", description: "Retained field", identifier: "OCTO-1859" };
  const spaces = [{ id: "shared:fixture", name: "Shared" }];
  const directory = { id: folder, name: "Library", type: "folder", space_id: spaces[0]!.id, parent_id: "0" };
  const file = { ...directory, id: blob, type: "blob", name: "Report.txt" };
  const pages: number[] = [];
  const sources: string[] = [];
  const searches: string[] = [];
  let patches = 0;
  let detailReads = 0;
  const readsAtSearch: number[] = [];
  const server = Bun.serve({ hostname: "127.0.0.1", port: 0, async fetch(req) {
    const { pathname, searchParams } = new URL(req.url);
    const auth = req.headers.get("authorization");
    if (auth !== "Bearer bf_discovery_work" && auth !== "Bearer bf_discovery_other") return new Response(null, { status: 403 });
    if (pathname === "/fleet/api/v1/workspaces") {
      const page = Number(searchParams.get("page"));
      const data = [{ workspace_id: page === 1 ? ws : id, slug: auth.endsWith("other") ? "same" : page === 1 ? "team" : "second" }];
      return Response.json({ data, pagination: { page, page_size: 1, total: 2 } });
    }
    if (!auth.endsWith("work")) return new Response(null, { status: 403 });
    if (pathname.startsWith("/fleet/") && req.headers.get("x-workspace-id") !== ws) return new Response(null, { status: 403 });
    switch (pathname) {
      case "/fleet/api/v1/tasks/_search":
        readsAtSearch.push(detailReads);
        searches.push(searchParams.get("q")!);
        return Response.json({ data: [{ ...task, identifier: searchParams.get("q") }], pagination: { page: 1, page_size: Number(searchParams.get("page_size") || 20), total: 1 } });
      case `/fleet/api/v1/tasks/${id}`:
        if (req.method === "GET") detailReads++;
        if (req.method === "PATCH") {
          patches++;
          Object.assign(task, await req.json());
        }
        return Response.json({ data: task });
      case `/fleet/api/v1/projects/${id}`: return Response.json({ data: { project_id: id, workspace_id: ws, name: "Discovery project" } });
      case "/v1/bot/docs/d_mounted": return Response.json({ docId: "d_mounted", docType: "doc", title: "Mounted", role: "reader" });
      case "/v1/bot/docs/d_mounted/content": return Response.json({
        docId: "d_mounted", schemaVersion: 1, baseVersion: "v1",
        doc: { type: "doc", content: [{ type: "paragraph", content: [{ type: "text", text: "Mounted text" }] }] },
      });
      case "/v1/bot/drive/spaces": return Response.json({ spaces });
      case "/v1/bot/drive/browse": {
        if (searchParams.get("space_id") !== spaces[0]!.id) break;
        const parent = searchParams.get("parent_id");
        if (parent === "0") return Response.json({ entries: [directory, directory, file, { ...file, id: "42", type: "doc" }] });
        if (parent === folder) return Response.json({ entries: [] });
        break;
      }
      case `/v1/bot/drive/files/${folder}`: return Response.json(directory);
      case `/v1/bot/drive/files/${blob}`: return Response.json(file);
      case "/docs-html/v1/docs": {
        const page = Number(searchParams.get("page"));
        pages.push(page);
        const all = ["first", "first", "second", "overflow", "unneeded"];
        return Response.json({ data: [{ slug: all[page - 1] }], pagination: { page, page_size: 1, total: all.length } });
      }
      case "/docs-html/v1/docs/second/source":
        sources.push(pathname);
        return Response.json({ data: { slug: "second", version: 1, html: "<p>Second HTML</p>" } });
    }
    return new Response(pathname, { status: 404 });
  } });
  try {
    const gateway = `http://127.0.0.1:${server.port}`;
    const env = {
      ...Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith("OCTO_"))),
      HOME: cwd, XDG_CONFIG_HOME: join(cwd, "config"), XDG_DATA_HOME: join(cwd, "data"),
      OCTO_CONFIG_DIR: join(cwd, ".octo-cli"), OCTO_API_BASE_URL: gateway,
    };
    for (const profile of ["work", "other"]) {
      const login = Bun.spawn(["octo-cli", "auth", "login", "--profile", profile, "--bot-id", "ob_" + profile, "--with-token"], {
        env, stdin: new Blob([`bf_discovery_${profile}\n`]), stdout: "ignore", stderr: "pipe",
      });
      expect(await login.exited, await new Response(login.stderr).text()).toBe(0);
    }
    const sdk = resolve(import.meta.dir, "../node_modules/@oh-my-pi/pi-coding-agent/src");
    const plugin = resolve(import.meta.dir, "../src/index.ts");
    const program = `
import { AgentRegistry, Settings, SessionManager, createAgentSession } from ${JSON.stringify(join(sdk, "index.ts"))};
import { initializeExtensions } from ${JSON.stringify(join(sdk, "modes/runtime-init.ts"))};
import ${JSON.stringify(plugin)};
const cwd = process.env.HOME;
globalThis.fetch = async () => { throw new Error("Discovery must only use octo-cli"); };
const { session } = await createAgentSession({
  cwd, agentDir: cwd + "/.agent", sessionManager: SessionManager.inMemory(cwd), agentRegistry: new AgentRegistry(),
  settings: Settings.isolated({ "tools.approvalMode": "write", "tools.xdev": true, "edit.mode": "hashline" }),
  additionalExtensionPaths: [${JSON.stringify(plugin)}], disableExtensionDiscovery: true, enableMCP: false,
  enableLsp: false, enableIrc: false, skipPythonPreflight: true, cacheWarming: false, deferSkillDescriptionCompression: true,
  bindProcessState: false, hasUI: false, contextFiles: [], skills: [], rules: [],
});
try {
  await initializeExtensions(session, { mode: "rpc", reportSendError: (_, e) => console.error(e), reportRuntimeError: e => console.error(e.error) });
  await session.runToolRegistryMutation(async () => {});
  let seq = 0;
  async function run(name, args, reject = false) {
    const r = await session.getToolByName(name).execute("discovery-" + ++seq, args).catch(e => ({ isError: true, content: [{ text: e.message }] }));
    const text = r.content.map(b => b.text).join("\\n");
    if (!!r.isError !== reject) throw new Error(JSON.stringify({ args, text }));
    return name === "glob" ? { files: r.details.files, truncated: r.details.truncated } : text;
  }
  const read = path => run("read", { path });
  const glob = (path, limit = 10) => run("glob", { path: path.split("?")[0] + "/*?profile=work", limit });
  const out = {};
  out.direct = await read("${tasks}/OCTO-1859?profile=work");
  out.web = await read("${web}/fleet/team/issues/OCTO-1859?profile=work");
  out.stale = await run("read", { path: "${tasks}/OCTO-9999?profile=work" }, true);
  const path = out.web.match(/octo:\\/\\/loop\\/workspaces\\/[a-f0-9-]+\\/tasks\\/[a-f0-9-]+\\?profile=work/i)?.[0];
  if (!path) throw new Error(out.web);
  const update = await run("write", { path, content: JSON.stringify({ title: "Updated task" }) });
  const verify = update.match(/"verify"\\s*:\\s*"([^"]+)"/)?.[1];
  if (!verify) throw new Error(update);
  out.verify = await read(verify);
  out.project = await read("${web}/fleet/team/projects/${id}?profile=work");
  out.mounted = await read("${web}/d/d_mounted?sp=alpha&profile=work");
  out.ambiguous = await run("read", { path: "${web}/fleet/same/issues/OCTO-1859?profile=other" }, true);
  out.mismatch = await run("read", { path: "${web}/drive/f/${blob}?spaceId=wrong&profile=work" }, true);
  out.duplicate = await run("read", { path: "${web}/drive?space=x&file=1&file=2&profile=work" }, true);
  out.folder = await read("${web}/drive?space=shared%3Afixture&file=${folder}&profile=work");
  out.file = await read("${web}/drive/f/${blob}?spaceId=shared%3Afixture&name=Report.txt&profile=work");
  out.spaces = await glob("octo://drive/spaces");
  out.root = await glob(out.spaces.files[0]);
  out.empty = await glob(out.root.files[0]);
  out.node = await read(out.root.files[1]);
  out.html = await glob("octo://html", 2);
  out.source = await read(out.html.files[1]);
  console.log("DISCOVERY " + JSON.stringify(out));
} finally { await session.dispose(); }`;
    const child = Bun.spawn([process.execPath, "-e", program], { env, stdout: "pipe", stderr: "pipe" });
    const [stdout, stderr, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
    expect(code, stderr).toBe(0);
    const out = JSON.parse(stdout.split("DISCOVERY ")[1]!);
    expect(out.stale).toMatch(/identifier/);
    expect(out.stale).not.toContain("Retained field");
    for (const text of [out.direct, out.web]) {
      expect(text).toContain(`${tasks}/${id}?profile=work`);
      expect(text).toContain("Discovery task");
    }
    expect(out.verify).toContain("Updated task");
    expect(out.verify).toContain("Retained field");
    expect(patches).toBe(1);
    expect(searches).toEqual(["OCTO-1859", "OCTO-1859", "OCTO-9999"]);
    expect(readsAtSearch).toEqual([0, 1, 2]);
    expect(out.project).toContain("Discovery project");
    expect(out.mounted).toContain("Mounted text");
    expect(out.ambiguous).toMatch(/ambiguous|unique/i);
    expect(out.mismatch).toMatch(/space/i);
    expect(out.folder).toContain("entries");
    expect(out.file).toContain("Report.txt");
    expect(out.spaces.files).toEqual([`${space}?profile=work`]);
    expect(out.root).toEqual({ files: [`${space}/folders/${folder}?profile=work`, `octo://drive/files/${blob}?profile=work`, "octo://drive/files/42?profile=work"], truncated: false });
    expect(out.empty).toEqual({ files: [], truncated: false });
    expect(out.node).toContain("Report.txt");
    expect(out.html).toEqual({ files: ["octo://html/first?profile=work", "octo://html/second?profile=work"], truncated: true });
    expect(out.source).toContain("Second HTML");
    expect(pages).toEqual([1, 2, 3, 4]);
    expect(sources).toEqual(["/docs-html/v1/docs/second/source"]);
  } finally {
    server.stop(true);
    await rm(cwd, { recursive: true, force: true });
  }
}, 60_000);
