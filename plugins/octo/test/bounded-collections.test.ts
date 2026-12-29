import { expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const workspace = "11111111-1111-4111-8111-111111111111";
const numbers = [1859, 1885, 1890, 1877, 1888];
const taskId = (n: number) => `22222222-2222-4222-8222-${String(n).padStart(12, "0")}`;

test("native collection reads fetch the requested window; Loop grep searches complete identifiers", async () => {
  const cwd = await mkdtemp(join(tmpdir(), "octo-windows-"));
  const calls: { resource: string; start: number; size: number }[] = [];
  const searches: string[] = [];
  const reads: string[] = [];
  let active = 0;
  let peak = 0;
  const releases = new Map<string, () => void>();
  const commentPages: number[] = [];
  const server = Bun.serve({
    hostname: "127.0.0.1", port: 0,
    async fetch(req) {
      const url = new URL(req.url);
      if (url.pathname.startsWith("/fleet/") && req.headers.get("authorization") !== "Bearer bf_windows_profile") {
        return new Response("wrong Loop identity", { status: 403 });
      }
      const params = url.searchParams;
      const page = Number(params.get("page") ?? 1);
      const size = Number(params.get("page_size") ?? params.get("pageSize"));
      const start = (page - 1) * size;
      const rows = (total: number) => Array.from({ length: Math.min(size, total - start) }, (_, i) => start + i);
      if (url.pathname === "/fleet/api/v1/tasks/_search") {
        const q = params.get("q")!;
        searches.push(q);
        active++;
        peak = Math.max(peak, active);
        if (searches.length <= 4) {
          const gate = Promise.withResolvers<void>();
          releases.set(q, gate.resolve);
          if (releases.size === 4) {
            for (const n of numbers.slice(0, 4).reverse()) releases.get(`OCTO-${n}`)!();
          }
          await gate.promise;
        }
        active--;
        const found = numbers.filter(n => q === `OCTO-${n}`);
        return Response.json({ data: found.map(n => ({ task_id: taskId(n), workspace_id: workspace })),
          pagination: { page, page_size: size, total: found.length } });
      }
      if (url.pathname === `/fleet/api/v1/tasks/${taskId(1)}/comments`) {
        commentPages.push(page);
        const entry = (id: number, parent: number | null, content: string) => ({
          task_id: taskId(1), comment_id: taskId(id), parent_id: parent && taskId(parent), content, attachments: [],
        });
        const comments = [
          entry(3, 2, "needle direct"), entry(4, 3, "needle nested"),
          entry(5, 6, "needle unrelated"), entry(6, null, "needle other"),
          entry(7, 2, "no match"), entry(2, null, "needle parent"),
        ];
        return Response.json({ data: comments.slice((page - 1) * 2, page * 2),
          pagination: { page, page_size: 2, total: comments.length } });
      }
      if (url.pathname.startsWith("/fleet/api/v1/tasks/")) {
        const id = url.pathname.split("/").at(-1)!;
        reads.push(id);
        return Response.json({ data: { task_id: id, workspace_id: workspace, identifier: `OCTO-${Number(id.slice(-4))}` } });
      }
      if (url.pathname === "/fleet/api/v1/tasks") {
        calls.push({ resource: params.get("status")!, start, size });
        const total = 64;
        return Response.json({ data: rows(total).map(n => ({ task_id: taskId(n), title: `task-${n}`, position: n })),
          pagination: { page, page_size: size, total } });
      }
      if (url.pathname === "/v1/bot/docs") {
        calls.push({ resource: "docs", start, size });
        const total = 210;
        return Response.json({ total, items: rows(total).map(n => ({ docId: `d_${n}`, docType: n === 0 ? "sheet" : "doc" })) });
      }
      if (url.pathname === "/docs-html/v1/docs") {
        if (size > 2) {
          return Response.json({ data: [{ slug: "standalone" }, { slug: "other", title: "needle" }],
            pagination: { page, page_size: size, total: 2 } });
        }
        calls.push({ resource: "html", start, size });
        const total = 105;
        return Response.json({ data: rows(total).map(n => ({ slug: `html-${n}` })), pagination: { page, page_size: size, total } });
      }
      const html = /^\/docs-html\/v1\/docs\/(standalone|other)\/source$/.exec(url.pathname);
      if (html) return Response.json({ data: { slug: html[1], version: 1,
        html: html[1] === "standalone" ? "<article>needle</article>" : "<article>other</article>" } });
      return new Response(`unexpected ${url.pathname}`, { status: 404 });
    },
  });
  try {
    const sdk = resolve(import.meta.dir, "../node_modules/@oh-my-pi/pi-coding-agent/src");
    const plugin = resolve(import.meta.dir, "../src/index.ts");
    const program = `
import { AgentRegistry, Settings, SessionManager, createAgentSession } from ${JSON.stringify(join(sdk, "index.ts"))};
import { initializeExtensions } from ${JSON.stringify(join(sdk, "modes/runtime-init.ts"))};
import ${JSON.stringify(plugin)};
const cwd = process.env.HOME;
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
  async function run(name, path, args = {}) {
    const r = await session.getToolByName(name).execute("window-" + ++seq, {path, ...args});
    const text = r.content.map(c => c.text).join("\\n");
    if (r.isError) throw Error(text);
    return name === "read" ? JSON.parse(r.details.displayContent.text) : r.details;
  }
  const root = "octo://loop/workspaces/${workspace}";
  const output = {
    first: await run("read", root + "/tasks?status=todo&limit=3&fields=title&profile=work"),
    middle: await run("read", root + "/tasks?status=done&offset=39&limit=3&fields=title&profile=work"),
    sorted: await run("read", root + "/tasks?status=blocked&sort=position&order=desc&offset=1&limit=1&fields=title&profile=work"),
    docs: await run("read", "octo://docs/?limit=2&offset=101&fields=docId"),
    glob: await run("glob", "octo://docs/*", { limit: 1 }),
    html: await run("read", "octo://html/?limit=2&fields=slug"),
    grep: await run("grep", root + "/?profile=work", { pattern: "OCTO-(${numbers.join("|")})" }),
    replies: await run("grep", root + "/tasks/${taskId(1)}/comments/${taskId(2)}/replies?profile=work", { pattern: "needle" }),
    htmlGrep: await run("grep", "octo://html/?profile=work", { pattern: "needle" }),
  };
  console.log("WINDOWS " + JSON.stringify(output));
} finally { await session.dispose(); }
`;
    const env = { PATH: process.env.PATH, HOME: cwd, OCTO_CONFIG_DIR: join(cwd, ".octo-cli"), OCTO_API_BASE_URL: server.url.origin };
    const login = Bun.spawn(["octo-cli", "auth", "login", "--profile", "work", "--bot-id", "ob_windows", "--with-token"], {
      env, stdin: new Blob(["bf_windows_profile\n"]), stdout: "ignore", stderr: "pipe",
    });
    expect(await login.exited, await new Response(login.stderr).text()).toBe(0);
    const child = Bun.spawn([process.execPath, "-e", program], {
      env: { ...env, OCTO_TOKEN: "bf_windows_fixture" }, stdout: "pipe", stderr: "pipe",
    });
    const [stdout, stderr, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
    expect(code, stderr).toBe(0);
    const result = JSON.parse(stdout.split("WINDOWS ")[1]!);
    expect(result.first).toEqual([0, 1, 2].map(n => ({ title: `task-${n}` })));
    expect(result.middle).toEqual([39, 40, 41].map(n => ({ title: `task-${n}` })));
    expect(result.sorted).toEqual([{ title: "task-62" }]);
    expect(result.docs).toEqual({ total: 210, items: [{ docId: "d_101" }, { docId: "d_102" }] });
    expect(result.glob).toMatchObject({ files: ["octo://docs/d_1"], truncated: true });
    expect(result.html).toEqual([{ slug: "html-0" }, { slug: "html-1" }]);
    const forResource = (resource: string) => calls.filter(r => r.resource === resource);
    expect(forResource("todo")).toEqual([{ resource: "todo", start: 0, size: 3 }]);
    expect(forResource("done")).toEqual([{ resource: "done", start: 39, size: 3 }]);
    expect(forResource("html")).toEqual([{ resource: "html", start: 0, size: 2 }]);
    expect(forResource("docs").filter(r => r.start >= 200)).toEqual([]);
    expect(forResource("docs").filter(r => r.start === 0)).toHaveLength(1);
    expect(peak).toBe(4);
    expect(searches.toSorted()).toEqual(numbers.map(n => `OCTO-${n}`).toSorted());
    expect(reads.filter(id => id !== taskId(1)).toSorted()).toEqual(numbers.map(taskId).toSorted());
    expect(commentPages).toEqual([1, 2, 3]);
    expect(result.replies.files).toEqual([`octo://loop/workspaces/${workspace}/tasks/${taskId(1)}/comments/${taskId(3)}?profile=work`]);
    expect(result.htmlGrep.files).toEqual(["octo://html/standalone?profile=work"]);
    expect(result.grep.files).toEqual(numbers.map(n => `octo://loop/workspaces/${workspace}/tasks/${taskId(n)}?profile=work`));
  } finally {
    server.stop(true);
    await rm(cwd, { recursive: true, force: true });
  }
}, 30_000);
