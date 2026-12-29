import { expect, test } from "bun:test";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

interface CapturedRequest {
  readonly method: string;
  readonly path: string;
  readonly query: URLSearchParams;
  readonly authorization: string;
  readonly body?: Record<string, unknown>;
}

interface BackendOutput {
  readonly candidates: Array<{
    uri: string;
    contentUri?: string;
    title?: string;
    excerpt?: string;
    excerptSource?: string;
    type: string;
    contentAvailability: string;
  }>;
  readonly warnings: string[];
  readonly pages: string[][];
  readonly postSearchAssertionError?: string;
  readonly error?: { name: string; message: string; errorType?: string; certainty?: string; diagnostics?: string };
}

function isObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function value(record: Record<string, unknown> | undefined, ...keys: string[]): unknown {
  if (!record) return undefined;
  for (const key of keys) if (record[key] !== undefined) return record[key];
  return undefined;
}

function clearedEnvironment(): Record<string, string | undefined> {
  const env: Record<string, string | undefined> = { ...process.env };
  for (const key of Object.keys(env)) if (key.startsWith("OCTO_")) delete env[key];
  return env;
}

async function loginProfile(env: Record<string, string | undefined>, gateway: string): Promise<void> {
  const login = Bun.spawn([
    "octo-cli", "auth", "login", "--profile", "other", "--bot-id", "ob_other_fixture",
    "--api-base-url", gateway, "--with-token",
  ], { env, stdin: "pipe", stdout: "pipe", stderr: "pipe" });
  login.stdin.write("bf_other_fixture\n");
  login.stdin.end();
  const [stdout, stderr, exitCode] = await Promise.all([
    new Response(login.stdout).text(),
    new Response(login.stderr).text(),
    login.exited,
  ]);
  if (exitCode !== 0) throw new Error(`Temporary controlled-gateway profile login failed: ${stdout}${stderr}`);
}

async function searchInChild(
  env: Record<string, string | undefined>,
  options: Record<string, unknown>,
  changeTokenAfterSearch = false,
  pageAction?: "reject" | "abort",
): Promise<BackendOutput> {
  const backendPath = resolve(import.meta.dir, "../src/octo-search-backend.ts");
  const source = `
import { searchOctoCandidates } from ${JSON.stringify(backendPath)};
const options = ${JSON.stringify(options)};
const binding = { manager: {}, session: {}, generation: 1, callId: "search-test-call" };
const pages = [];
const controller = new AbortController();
const action = ${JSON.stringify(pageAction)};
const stop = new Error("controlled page stop");
let firstPage;
try {
  const result = await searchOctoCandidates({
    ...options, binding, signal: controller.signal,
    async onPage(page) {
      await Promise.resolve();
      firstPage ??= page;
      pages.push(page.candidates.map(candidate => candidate.uri));
      if (action === "reject") throw stop;
      if (action === "abort") controller.abort(stop);
    },
  });
  if (firstPage && (firstPage.assertCurrent !== result.assertCurrent || firstPage.around !== result.around)) {
    throw new Error("search context changed across pages");
  }
  let postSearchAssertionError;
  if (${JSON.stringify(changeTokenAfterSearch)}) {
    process.env.OCTO_TOKEN = "bf_replaced_fixture";
    try { await result.assertCurrent(new AbortController().signal); }
    catch (error) { postSearchAssertionError = error instanceof Error ? error.message : String(error); }
  }
  console.log("OCTO_SEARCH_RESULT " + JSON.stringify({ pages, candidates: result.candidates, warnings: result.warnings, postSearchAssertionError }));
} catch (error) {
  const detail = error instanceof Error ? error as Error & { errorType?: string; certainty?: string; diagnostics?: string } : undefined;
  if (action && error !== stop) throw error;
  console.log("OCTO_SEARCH_RESULT " + JSON.stringify({ pages, candidates: [], warnings: [], error: detail ? { name: detail.name, message: detail.message, errorType: detail.errorType, certainty: detail.certainty, diagnostics: detail.diagnostics } : { name: "Error", message: String(error) } }));
}
`;
  const child = Bun.spawn([process.execPath, "-e", source], { env, stdout: "pipe", stderr: "pipe" });
  const [stdout, stderr, exitCode] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ]);
  const line = stdout.split(/\r?\n/).find((entry) => entry.startsWith("OCTO_SEARCH_RESULT "));
  if (exitCode !== 0 || !line) throw new Error(`Octo search child failed (${exitCode}): ${stdout}${stderr}`);
  return JSON.parse(line.slice("OCTO_SEARCH_RESULT ".length)) as BackendOutput;
}

test("searches Docs, Loop, and Drive via controlled octo-cli pages with pinned identities", async () => {
  const home = await mkdtemp(join(tmpdir(), "omp-octo-search-backend-"));
  const configDir = join(home, ".octo-cli");
  const configFile = join(configDir, "config.json");
  const requests: CapturedRequest[] = [];
  let profileConfigChanged = false;
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(request) {
      const url = new URL(request.url);
      let body: Record<string, unknown> | undefined;
      if (request.method !== "GET" && request.method !== "HEAD") {
        try {
          const candidate = await request.clone().json();
          if (isObject(candidate)) body = candidate;
        } catch {}
      }
      requests.push({
        method: request.method,
        path: url.pathname,
        query: url.searchParams,
        authorization: request.headers.get("authorization") ?? "",
        ...(body ? { body } : {}),
      });

      if (request.method === "GET" && url.pathname === "/fleet/api/v1/workspaces") {
        const page = Number(url.searchParams.get("page") ?? 1);
        return Response.json({ data: [], pagination: { page, page_size: 20, total: 0 } });
      }
      if (request.method === "POST" && url.pathname === "/v1/bot/docs/search") {
        const term = String(value(body, "keyword", "q") ?? url.searchParams.get("keyword") ?? "");
        const cursor = String(value(body, "cursor") ?? url.searchParams.get("cursor") ?? "");
        if (term === "failure" && cursor) return Response.json({ error: { type: "unavailable" } }, { status: 503 });
        if (term === "unauthorized") return Response.json({ error: { type: "auth_error", message: "controlled 401" } }, { status: 401 });
        if (term === "forbidden") return Response.json({ error: { type: "permission", message: "controlled 403" } }, { status: 403 });
        if (term === "permission-late" && cursor) {
          return Response.json({ error: { type: "permission", message: "controlled page permission change" } }, { status: 403 });
        }
        if (term === "rotate" && !profileConfigChanged) {
          const oldConfig = await readFile(configFile, "utf8");
          await writeFile(configFile, `${oldConfig} `);
          profileConfigChanged = true;
          return Response.json({
            total: 2,
            items: [{ docId: "d_rotate", docType: "doc", title: "Rotating credential" }],
            nextCursor: "page-two",
          });
        }
        if (cursor) {
          const docId = term === "duplicate" ? "d_docs_1" : "d_docs_2";
          return Response.json({ total: 2, items: [{ docId, docType: "sheet", title: "Docs page two", snippet: "indexed excerpt two" }], nextCursor: null });
        }
        const firstId = term === "failure" ? "d_failure" : "d_docs_1";
        return Response.json({
          total: 2,
          items: [{ docId: firstId, docType: "doc", title: "Docs page one", snippet: "indexed excerpt one" }],
          nextCursor: "page-two",
        });
      }
      if (request.method === "GET" && url.pathname === "/fleet/api/v1/tasks/_search") {
        const term = url.searchParams.get("q") ?? "";
        const page = Number(url.searchParams.get("page") ?? 1);
        const workspaceId = url.searchParams.get("workspace_id") ?? request.headers.get("x-workspace-id");
        if (!workspaceId) return Response.json({ error: "missing workspace" }, { status: 400 });
        if (term === "loop-unauthorized") return Response.json({ error: { type: "auth_error", message: "controlled Loop 401" } }, { status: 401 });
        if (term === "loop-forbidden") return Response.json({ error: { type: "permission", message: "controlled Loop 403" } }, { status: 403 });
        if (term === "bounded") {
          const task = (n: number) => ({ task_id: `aaaaaaaa-aaaa-4aaa-8aaa-00000000000${n}`, workspace_id: workspaceId });
          return Response.json({
            data: page === 1 ? [task(1), { ...task(2), workspace_id: "other" }] : [task(1), task(page)],
            pagination: { page, page_size: 2, total: 6 },
          });
        }
        if (term === "unstable") {
          return Response.json({
            data: [{ task_id: page === 1 ? "bbbbbbbb-bbbb-4bbb-8bbb-000000000001" : "bbbbbbbb-bbbb-4bbb-8bbb-000000000002", workspace_id: workspaceId, title: `Unstable page ${page}` }],
            pagination: { page, page_size: 1, total: page === 1 ? 2 : 3 },
          });
        }
        return Response.json({
          data: [{ task_id: page === 1 ? "aaaaaaaa-aaaa-4aaa-8aaa-000000000001" : "aaaaaaaa-aaaa-4aaa-8aaa-000000000002", workspace_id: workspaceId, title: `Loop page ${page}`, description: "task body" }],
          pagination: { page, page_size: 1, total: 2 },
        });
      }
      if (request.method === "GET" && url.pathname === "/v1/bot/drive/browse") {
        const parent = url.searchParams.get("parent_id");
        if (parent === "403") return Response.json({ error: "denied" }, { status: 403 });
        const node = (id: string, type: string) => ({ id, parent_id: parent, type, space_id: "space-a" });
        if (parent === "7") return Response.json({
          entries: [
            node("8", "folder"),
            node("12", "doc"),
            { ...node("10", "blob"), parent_id: "77" },
            { ...node("11", "blob"), space_id: "space-b" },
          ],
        });
        if (parent === "8") return Response.json({
          entries: [node("9007199254740993123", "blob"), node("7", "folder")],
          page: { total: 3, page_index: 1 },
        });
        return Response.json({ error: "unexpected traversal" }, { status: 400 });
      }
      if (request.method === "POST" && url.pathname === "/v1/bot/drive/search") {
        const query = String(value(body, "q") ?? "");
        const page = Number(value(body, "page_index", "pageIndex") ?? 0);
        const scope = String(value(body, "scope") ?? "all");
        if (query === "drive-folder" || query === "drive-bounded") {
          const hit = (file_id: string, type = "blob") => ({ file_id, type, space_id: "space-a", path: ["duplicate name"], parent_id: "7" });
          if (query === "drive-bounded") {
            const items = page === 0 ? [hit("10"), hit("12")] : [hit("12"), hit("9007199254740993123"), hit("8", "folder")];
            return Response.json({ items, page_index: page, has_more: page < 2 });
          }
          const items = page === 0
            ? [hit("9"), hit("10"), hit("11"), hit("7", "folder")]
            : [hit("9007199254740993123"), hit("12", "doc"), hit("8", "folder")];
          return Response.json({ items, page_index: page, has_more: page === 0, truncated: page === 1 });
        }
        if (query === "drive-unauthorized") return Response.json({ error: { type: "auth_error", message: "controlled Drive 401" } }, { status: 401 });
        if (query === "drive-forbidden") return Response.json({ error: { type: "permission", message: "controlled Drive 403" } }, { status: 403 });
        if (query === "drive-failure") return Response.json({ error: { type: "unavailable" } }, { status: 503 });
        if (query === "drive-space") {
          return Response.json({
            total: 1,
            page_index: 0,
            page_size: 50,
            has_more: false,
            truncated: false,
            items: [{ file_id: "9", name: "Mounted document", type: "doc", space_id: "space-a", ref_id: "d_mounted", snippet: "mounted index text" }],
          });
        }
        if (scope !== "all" && scope !== "space") return Response.json({ error: "invalid scope" }, { status: 400 });
        return page === 0
          ? Response.json({
            total: 2,
            page_index: 0,
            page_size: 1,
            has_more: true,
            truncated: false,
            items: [{ file_id: "9007199254740993123", name: "Large ID text.txt", type: "blob", space_id: "space-a", mime_type: "text/plain", snippet: "drive index excerpt" }],
          })
          : Response.json({
            total: 2,
            page_index: 1,
            page_size: 1,
            has_more: false,
            truncated: true,
            items: [{ file_id: "7", name: "Folder result", type: "folder", space_id: "space-b", snippet: "folder index excerpt" }],
          });
      }
      return Response.json({ error: { type: "not_found", path: url.pathname } }, { status: 404 });
    },
  });
  const gateway = `http://127.0.0.1:${server.port}`;
  const env = clearedEnvironment();
  Object.assign(env, {
    HOME: home,
    OCTO_CONFIG_DIR: configDir,
    OCTO_API_BASE_URL: gateway,
    NO_PROXY: "127.0.0.1,localhost,::1",
    no_proxy: "127.0.0.1,localhost,::1",
    HTTP_PROXY: "",
    HTTPS_PROXY: "",
    ALL_PROXY: "",
  });

  try {
    await loginProfile(env, gateway);
    const docs = await searchInChild(env, { kind: "docs", terms: ["docs", "duplicate"], profile: "other" }, true);
    expect(docs.error).toBeUndefined();
    expect(docs.candidates.map((candidate) => candidate.uri)).toEqual([
      "octo://docs/d_docs_1?profile=other",
      "octo://docs/d_docs_2?profile=other",
    ]);
    expect(docs.pages).toEqual(docs.candidates.map(row => [row.uri]));
    expect(docs.candidates[0]).toMatchObject({ type: "doc", excerpt: "indexed excerpt one", excerptSource: "index", contentAvailability: "not-fetched" });
    expect(docs.postSearchAssertionError).toMatch(/changed|different|CredentialSnapshot/i);
    const docsRequests = requests.filter((entry) =>
      entry.path === "/v1/bot/docs/search" &&
      ["docs", "duplicate"].includes(String(value(entry.body, "keyword", "q") ?? entry.query.get("keyword"))),
    );
    expect(docsRequests).toHaveLength(4);
    expect(docsRequests.filter((entry) => (value(entry.body, "cursor") ?? entry.query.get("cursor")) === "page-two")).toHaveLength(2);
    expect(docsRequests.every((entry) => entry.authorization === "Bearer bf_other_fixture")).toBe(true);
    for (const action of [undefined, "reject", "abort"] as const) {
      const before = requests.length;
      const bounded = await searchInChild(env, {
        kind: "docs", terms: ["bounded", "unauthorized"], profile: "other", maxCandidates: action ? 2 : 1,
      }, false, action);
      expect(bounded.pages).toEqual([[docs.candidates[0]!.uri]]);
      expect(requests.slice(before).filter(entry => entry.path === "/v1/bot/docs/search")).toHaveLength(1);
      if (action) expect(bounded.error?.message).toBe("controlled page stop");
      else expect(bounded.warnings.join(" ")).toMatch(/limit.*incomplete/i);
    }

    const workspaceId = "00000000-0000-4000-8000-000000000001";
    const loop = await searchInChild(env, { kind: "loop", terms: ["loop"], workspaceId, profile: "other" });
    expect(loop.error).toBeUndefined();
    expect(loop.candidates.map((candidate) => candidate.uri)).toEqual([
      `octo://loop/workspaces/${workspaceId}/tasks/aaaaaaaa-aaaa-4aaa-8aaa-000000000001?profile=other`,
      `octo://loop/workspaces/${workspaceId}/tasks/aaaaaaaa-aaaa-4aaa-8aaa-000000000002?profile=other`,
    ]);
    expect(requests.filter((entry) => entry.path === "/fleet/api/v1/tasks/_search").map((entry) => entry.query.get("page"))).toEqual(["1", "2"]);
    const boundedLoop = await searchInChild(env, { kind: "loop", terms: ["bounded"], workspaceId, profile: "other", maxCandidates: 2 });
    expect(boundedLoop.pages).toEqual(loop.candidates.map(row => [row.uri]));
    expect(boundedLoop.candidates.map(row => row.uri)).toEqual(loop.candidates.map(row => row.uri));
    expect(requests.filter(entry => entry.query.get("q") === "bounded").map(entry => entry.query.get("page"))).toEqual(["1", "2"]);
    expect(boundedLoop.warnings.join(" ")).toMatch(/limit.*incomplete/i);

    const driveAll = await searchInChild(env, { kind: "drive", terms: ["drive-all"], profile: "other" });
    expect(driveAll.error).toBeUndefined();
    expect(driveAll.candidates.map((candidate) => candidate.uri)).toEqual([
      "octo://drive/files/9007199254740993123?profile=other",
      "octo://drive/files/7?profile=other",
    ]);
    expect(driveAll.candidates[0]).toMatchObject({
      contentUri: "octo://drive/files/9007199254740993123/content?profile=other",
      type: "blob",
      contentAvailability: "content-addressable",
      excerptSource: "index",
    });
    expect(driveAll.candidates[1]).toMatchObject({ type: "folder", contentAvailability: "metadata-only" });
    expect(driveAll.candidates[1]?.contentUri).toBeUndefined();
    expect(driveAll.warnings.some((warning) => /truncated/i.test(warning))).toBe(true);
    const driveAllRequests = requests.filter((entry) =>
      entry.path === "/v1/bot/drive/search" && value(entry.body, "q") === "drive-all",
    );
    expect(driveAllRequests.map((entry) => value(entry.body, "page_index", "pageIndex"))).toEqual([0, 1]);
    expect(driveAllRequests[0]?.body?.scope).toBe("all");

    const driveSpace = await searchInChild(env, { kind: "drive", terms: ["drive-space"], spaceId: "space-a", profile: "other" });
    expect(driveSpace.error).toBeUndefined();
    expect(driveSpace.candidates[0]).toMatchObject({
      uri: "octo://drive/files/9?profile=other",
      contentUri: "octo://drive/files/9/content?profile=other",
      type: "doc",
    });
    const spaceRequest = requests.find((entry) => entry.path === "/v1/bot/drive/search" && value(entry.body, "q") === "drive-space");
    expect(value(spaceRequest?.body, "scope")).toBe("space");
    expect(value(spaceRequest?.body, "space_id", "spaceId")).toBe("space-a");

    const folderOptions = { kind: "drive", terms: ["drive-folder"], spaceId: "space-a", profile: "other" };
    const folder = await searchInChild(env, { ...folderOptions, folderId: "7" });
    expect(folder.error).toBeUndefined();
    expect(folder.candidates.map(candidate => candidate.uri)).toEqual([
      "octo://drive/files/9007199254740993123?profile=other",
      "octo://drive/files/12?profile=other",
      "octo://drive/files/8?profile=other",
    ]);
    expect(folder.warnings.join("\n")).toMatch(/truncated index/i);
    expect(folder.warnings.join("\n")).toMatch(/browse.*incomplete/i);
    const browses = requests.filter(entry => entry.path === "/v1/bot/drive/browse");
    expect(browses.map(entry => entry.query.get("parent_id"))).toEqual(["7", "8"]);
    expect(browses.every(entry => entry.query.get("space_id") === "space-a" && entry.authorization === "Bearer bf_other_fixture")).toBe(true);
    const folderRequests = requests.filter(entry => entry.body?.q === "drive-folder");
    expect(folderRequests.map(entry => entry.body?.scope)).toEqual(["space", "space"]);
    expect(folderRequests.every(entry => entry.body?.space_id === "space-a")).toBe(true);
    const beforeFolder = requests.length;
    const boundedFolder = await searchInChild(env, { ...folderOptions, terms: ["drive-bounded"], folderId: "7", maxCandidates: 2 });
    expect(boundedFolder.pages).toEqual([[folder.candidates[1]!.uri], [folder.candidates[0]!.uri]]);
    expect(boundedFolder.candidates.map(row => row.uri)).toEqual(boundedFolder.pages.flat());
    expect(boundedFolder.warnings.join(" ")).toMatch(/limit.*incomplete/i);
    const folderCalls = requests.slice(beforeFolder);
    expect(folderCalls.filter(entry => entry.body?.q === "drive-bounded").map(entry => entry.body?.page_index)).toEqual([0, 1]);
    expect(folderCalls.filter(entry => entry.path.endsWith("/browse")).map(entry => entry.query.get("parent_id"))).toEqual(["7", "8"]);
    const denied = await searchInChild(env, { ...folderOptions, folderId: "403" });
    expect(denied.error?.errorType).toBe("permission");
    expect(denied.candidates).toEqual([]);
    expect(denied.pages).toEqual([]);

    const driveFailure = await searchInChild(env, { kind: "drive", terms: ["drive-failure"], profile: "other" });
    expect(driveFailure.error).toBeUndefined();
    expect(driveFailure.candidates).toHaveLength(0);
    expect(driveFailure.warnings.some((warning) => /failed at page 0/i.test(warning))).toBe(true);

    const docsFailure = await searchInChild(env, { kind: "docs", terms: ["failure"], profile: "other" });
    expect(docsFailure.error).toBeUndefined();
    expect(docsFailure.candidates.map((candidate) => candidate.uri)).toContain("octo://docs/d_failure?profile=other");
    expect(docsFailure.warnings.some((warning) => /failed at page 2|coverage is incomplete/i.test(warning))).toBe(true);

    const unauthorized = await searchInChild(env, { kind: "docs", terms: ["unauthorized"], profile: "other" });
    expect(unauthorized.error).toMatchObject({ name: "OctoCliError", errorType: "auth_error", certainty: "rejected" });
    expect(unauthorized.candidates).toHaveLength(0);
    const forbidden = await searchInChild(env, { kind: "docs", terms: ["forbidden"], profile: "other" });
    expect(forbidden.error).toMatchObject({ name: "OctoCliError", errorType: "permission", certainty: "rejected" });
    expect(forbidden.candidates).toHaveLength(0);
    const lateForbidden = await searchInChild(env, { kind: "docs", terms: ["permission-late"], profile: "other" });
    expect(lateForbidden.error).toMatchObject({ name: "OctoCliError", errorType: "permission", certainty: "rejected" });
    expect(lateForbidden.candidates).toHaveLength(0);

    const loopUnauthorized = await searchInChild(env, { kind: "loop", terms: ["loop-unauthorized"], workspaceId, profile: "other" });
    expect(loopUnauthorized.error).toMatchObject({ name: "OctoCliError", errorType: "auth_error", certainty: "rejected" });
    expect(loopUnauthorized.candidates).toHaveLength(0);
    const loopForbidden = await searchInChild(env, { kind: "loop", terms: ["loop-forbidden"], workspaceId, profile: "other" });
    expect(loopForbidden.error).toMatchObject({ name: "OctoCliError", errorType: "permission", certainty: "rejected" });
    expect(loopForbidden.candidates).toHaveLength(0);

    const driveUnauthorized = await searchInChild(env, { kind: "drive", terms: ["drive-unauthorized"], profile: "other" });
    expect(driveUnauthorized.error).toMatchObject({ name: "OctoCliError", errorType: "auth_error", certainty: "rejected" });
    expect(driveUnauthorized.candidates).toHaveLength(0);
    const driveForbidden = await searchInChild(env, { kind: "drive", terms: ["drive-forbidden"], profile: "other" });
    expect(driveForbidden.error).toMatchObject({ name: "OctoCliError", errorType: "permission", certainty: "rejected" });
    expect(driveForbidden.candidates).toHaveLength(0);

    const unstableLoop = await searchInChild(env, { kind: "loop", terms: ["unstable"], workspaceId, profile: "other" });
    expect(unstableLoop.error).toBeUndefined();
    expect(unstableLoop.candidates).toHaveLength(1);
    expect(unstableLoop.pages).toEqual([[unstableLoop.candidates[0]!.uri]]);
    expect(unstableLoop.warnings.some((warning) => /changed pagination metadata/i.test(warning))).toBe(true);

    const changedDuringSearch = await searchInChild(env, { kind: "docs", terms: ["rotate"], profile: "other" });
    expect(changedDuringSearch.error?.message).toMatch(/identity|credential|gateway|changed/i);
    expect(changedDuringSearch.pages).toEqual([]);
    expect(requests.filter((entry) => entry.path === "/v1/bot/docs/search" && value(entry.body, "keyword", "q") === "rotate")).toHaveLength(1);

    const taskEnv: Record<string, string | undefined> = { ...env, OCTO_CREDENTIAL_MODE: "task", OCTO_TASK_TOKEN: "bf_task_fixture" };
    delete taskEnv.OCTO_TOKEN;
    const taskModeLoop = await searchInChild(taskEnv, { kind: "loop", terms: ["loop"], workspaceId });
    expect(taskModeLoop.error).toBeUndefined();
    expect(taskModeLoop.candidates).toHaveLength(2);
    const taskModeLoopRequests = requests.filter((entry) =>
      entry.path === "/fleet/api/v1/tasks/_search" && entry.authorization === "Bearer bf_task_fixture",
    );
    expect(taskModeLoopRequests).toHaveLength(2);
    const docsBeforeTaskMode = requests.filter((entry) => entry.path === "/v1/bot/docs/search").length;
    const taskModeDocs = await searchInChild(taskEnv, { kind: "docs", terms: ["docs"] });
    expect(taskModeDocs.error).toMatchObject({ name: "OctoCliError", errorType: "credential_mode_restricted", certainty: "rejected" });
    expect(taskModeDocs.error?.message).toMatch(/task only allows Loop commands/i);
    expect(taskModeDocs.candidates).toHaveLength(0);
    expect(requests.filter((entry) => entry.path === "/v1/bot/docs/search")).toHaveLength(docsBeforeTaskMode);
    const driveBeforeTaskMode = requests.filter((entry) => entry.path === "/v1/bot/drive/search").length;
    const taskModeDrive = await searchInChild(taskEnv, { kind: "drive", terms: ["drive-all"] });
    expect(taskModeDrive.error).toMatchObject({ name: "OctoCliError", errorType: "credential_mode_restricted", certainty: "rejected" });
    expect(taskModeDrive.error?.message).toMatch(/task only allows Loop commands/i);
    expect(taskModeDrive.candidates).toHaveLength(0);
    expect(requests.filter((entry) => entry.path === "/v1/bot/drive/search")).toHaveLength(driveBeforeTaskMode);
  } finally {
    server.stop();
    await rm(home, { recursive: true, force: true });
  }
}, 120_000);

test("IM search follows mixed cursors, enforces channel identity and rejects app bots before HTTP", async () => {
  const home = await mkdtemp(join(tmpdir(), "omp-octo-im-search-"));
  const requests: Record<string, unknown>[] = [];
  const hit = { channel_id: "g____t", channel_type: 5, message_id: "918273645012345678" };
  const server = Bun.serve({
    hostname: "127.0.0.1", port: 0,
    async fetch(request) {
      const body = await request.json() as Record<string, unknown>;
      requests.push(body);
      if (new URL(request.url).pathname.endsWith("/_search_global_messages")) {
        return Response.json(body.cursor ? {
          data: [hit, hit, { ...hit, channel_type: 1 }].map(message => ({ result_type: "message", message })),
          pagination: { has_more: false },
        } : {
          data: [{ result_type: "file", file: { ...hit, message_id: "123" } }],
          pagination: { has_more: true, next_cursor: "second" },
        });
      }
      return Response.json({
        data: [{ ...hit, channel_type: undefined }, { ...hit, channel_type: 2, message_id: "17" }, { ...hit, channel_id: "g____other" }],
        pagination: { has_more: false },
      });
    },
  });
  try {
    const env = {
      ...clearedEnvironment(), HOME: home, OCTO_CONFIG_DIR: join(home, ".octo-cli"),
      OCTO_API_BASE_URL: `http://127.0.0.1:${server.port}`, NO_PROXY: "127.0.0.1", no_proxy: "127.0.0.1",
      OCTO_TOKEN: "uk_search_fixture",
    };
    const options = { kind: "im", terms: ["release"] };
    const global = await searchInChild(env, options);
    expect(global.error).toBeUndefined();
    expect(global.candidates.map(row => row.uri)).toEqual([
      `octo://im/threads/g____t/messages/${hit.message_id}`, `octo://im/users/g____t/messages/${hit.message_id}`,
    ]);
    expect(global.warnings.join(" ")).toContain("user_key");
    expect(global.pages).toEqual([global.candidates.map(row => row.uri)]);
    expect(requests[1]?.cursor).toBe("second");
    const channel = { channel_id: hit.channel_id, channel_type: hit.channel_type };
    const scoped = await searchInChild({ ...env, OCTO_TOKEN: "bf_search_fixture" }, { ...options, channel });
    expect(scoped.candidates.map(row => row.uri)).toEqual([`octo://im/threads/g____t/messages/${hit.message_id}`]);
    expect(requests[2]).toMatchObject(channel);
    expect(scoped.pages).toEqual([[scoped.candidates[0]!.uri]]);
    const blocked = await searchInChild({ ...env, OCTO_TOKEN: "app_search_fixture" }, options);
    expect(blocked.error?.message).toMatch(/app_bot|app bot/i);
    expect(requests).toHaveLength(3);
    const bounded = await searchInChild(env, { ...options, terms: ["release", "unused"], maxCandidates: 1 });
    expect(bounded.pages).toEqual([[global.candidates[0]!.uri]]);
    expect(bounded.candidates.map(row => row.uri)).toEqual(bounded.pages.flat());
    expect(bounded.warnings.join(" ")).toMatch(/limit.*incomplete/i);
    expect(requests).toHaveLength(5);
  } finally {
    server.stop(true);
    await rm(home, { recursive: true, force: true });
  }
}, 30_000);

test("checkpoint transfers a rejected batch once and preserves cursor tails across new calls", async () => {
  const home = await mkdtemp(join(tmpdir(), "omp-octo-search-pages-"));
  const cursors: string[] = [];
  const server = Bun.serve({
    hostname: "127.0.0.1", port: 0,
    async fetch(request) {
      const { cursor } = await request.json() as { cursor?: string };
      cursors.push(cursor ?? "");
      const start = Number(cursor ?? 0);
      const items = Array.from({ length: Math.min(50, 104 - start) }, (_, i) => ({ docId: `d_${start + i}` }));
      if (start === 50) items[0] = { docId: "d_0" };
      return Response.json({ items, total: 104, nextCursor: start < 100 ? String(start + 50) : null });
    },
  });
  try {
    const child = Bun.spawn([process.execPath, "-e", `
      import { createSearchCheckpoint, searchOctoCandidates } from ${JSON.stringify(resolve(import.meta.dir, "../src/octo-search-backend.ts"))};
      const checkpoint = createSearchCheckpoint();
      const owner = { manager: {}, session: {}, generation: 3 };
      const delivered = [], more = [];
      let call = 0;
      async function run(maxCandidates) {
        const controller = new AbortController();
        const stop = Error("cut page");
        try {
          await searchOctoCandidates({
            kind: "docs", terms: ["a"], checkpoint, maxCandidates, signal: controller.signal,
            binding: { ...owner, callId: String(++call) },
            async onPage(page) {
              delivered.push(...page.candidates.map(row => row.uri));
              if (call === 1) { controller.abort(stop); throw stop; }
            },
          });
        } catch (error) { if (error !== stop) throw error; }
        await checkpoint.assertCurrent();
        more.push(checkpoint.more);
      }
      await run(100);
      await run(51);
      const token = process.env.OCTO_TOKEN;
      process.env.OCTO_TOKEN = "bf_replaced";
      let rejected = false;
      try { await run(2); } catch { rejected = true; }
      process.env.OCTO_TOKEN = token;
      await run(2);
      console.log(JSON.stringify({ delivered, more, rejected }));
    `], {
      env: { PATH: process.env.PATH, HOME: home, OCTO_CONFIG_DIR: join(home, ".octo-cli"),
        OCTO_API_BASE_URL: server.url.origin, OCTO_TOKEN: "bf_checkpoint" },
      stdout: "pipe", stderr: "pipe",
    });
    const [out, err, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
    expect(code, err).toBe(0);
    expect(JSON.parse(out)).toEqual({
      delivered: Array.from({ length: 104 }, (_, i) => `octo://docs/d_${i}`).filter(uri => !uri.endsWith("_50")),
      more: [true, true, false], rejected: true,
    });
    expect(cursors).toEqual(["", "50", "100"]);
  } finally {
    server.stop(true);
    await rm(home, { recursive: true, force: true });
  }
}, 30_000);

test("comment pages provide only task-owned text and never release replies without their parent", async () => {
  const home = await mkdtemp(join(tmpdir(), "omp-octo-comment-search-"));
  const id = (n: number) => `aaaaaaaa-aaaa-4aaa-8aaa-${String(n).padStart(12, "0")}`;
  const workspaceId = id(1);
  const taskId = id(2);
  const requests: string[] = [];
  const server = Bun.serve({
    hostname: "127.0.0.1", port: 0,
    fetch(req) {
      const url = new URL(req.url);
      requests.push(url.pathname);
      if (url.pathname !== `/fleet/api/v1/tasks/${taskId}/comments`) return new Response(null, { status: 404 });
      const comment = { task_id: taskId, comment_id: id(3), parent_id: id(4), content: "verified reply", attachments: [] };
      const data = [comment, { ...comment, comment_id: id(4), task_id: id(9) },
        { ...comment, comment_id: id(5), workspace_id: id(8) },
        { ...comment, comment_id: id(6), content: undefined, title: "not a body" }];
      return Response.json({ data, pagination: { page: 1, page_size: 50, total: data.length } });
    },
  });
  try {
    const env = { PATH: process.env.PATH, HOME: home, OCTO_CONFIG_DIR: join(home, ".octo-cli"),
      OCTO_API_BASE_URL: server.url.origin, OCTO_TOKEN: "bf_comments" };
    const options = { terms: ["one", "two"], workspaceId, taskId };
    const comments = await searchInChild(env, { ...options, kind: "comments" });
    expect(comments.candidates).toEqual([expect.objectContaining({
      uri: `octo://loop/workspaces/${workspaceId}/tasks/${taskId}/comments/${id(3)}`, commentText: "verified reply",
    })]);
    expect(comments.warnings.join(" ")).toMatch(/invalid/);
    const replies = await searchInChild(env, { ...options, kind: "replies", commentId: id(4) });
    expect(replies.pages).toEqual([]);
    expect(replies.error?.message).toMatch(/parent/);
    expect(requests).toHaveLength(2);
  } finally {
    server.stop(true);
    await rm(home, { recursive: true, force: true });
  }
}, 30_000);

test("Drive checkpoint hands off verified rows before descending and keeps its browse frontier", async () => {
  const home = await mkdtemp(join(tmpdir(), "omp-octo-browse-"));
  const calls: string[] = [];
  const server = Bun.serve({
    hostname: "127.0.0.1", port: 0,
    fetch(req) {
      const url = new URL(req.url);
      const node = (id: string, type = "blob") => ({ id, type, space_id: "a", parent_id: url.searchParams.get("parent_id") });
      if (url.pathname.endsWith("/search")) {
        calls.push("search");
        return Response.json({ page_index: 0, has_more: false, items: [node("2"), node("4"), node("5")] });
      }
      if (url.pathname === "/handoff") {
        calls.push("handoff");
        return new Response(null);
      }
      const parent = url.searchParams.get("parent_id")!;
      calls.push(parent);
      return Response.json({ entries: parent === "1" ? [node("2"), node("3", "folder"), node("5")] : [node("4")] });
    },
  });
  try {
    const child = Bun.spawn([process.execPath, "-e", `
      import { createSearchCheckpoint, searchOctoCandidates } from ${JSON.stringify(resolve(import.meta.dir, "../src/octo-search-backend.ts"))};
      const checkpoint = createSearchCheckpoint();
      const owner = { manager: {}, session: {}, generation: 3 };
      const delivered = [];
      for (const callId of ["first", "second"]) {
        const controller = new AbortController();
        const stop = Error("cut before subtree");
        try {
          await searchOctoCandidates({
            kind: "drive", terms: ["a"], folderId: "1", spaceId: "a", checkpoint,
            signal: controller.signal, binding: { ...owner, callId },
            async onPage(page) {
              delivered.push(page.candidates.map(row => row.uri));
              await fetch(process.env.OCTO_API_BASE_URL + "/handoff");
              if (callId === "first") controller.abort(stop);
            },
          });
        } catch (error) { if (error !== stop) throw error; }
      }
      console.log(JSON.stringify({ delivered, more: checkpoint.more }));
    `], {
      env: { PATH: process.env.PATH, HOME: home, OCTO_CONFIG_DIR: join(home, ".octo-cli"),
        OCTO_API_BASE_URL: server.url.origin, OCTO_TOKEN: "bf_browse" },
      stdout: "pipe", stderr: "pipe",
    });
    const [out, err, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
    expect(code, err).toBe(0);
    expect(JSON.parse(out)).toEqual({
      delivered: [["octo://drive/files/2"], ["octo://drive/files/4", "octo://drive/files/5"]], more: false,
    });
    expect(calls).toEqual(["search", "1", "handoff", "3", "handoff"]);
  } finally {
    server.stop(true);
    await rm(home, { recursive: true, force: true });
  }
}, 30_000);

test("search skips reserved HTML references and does not infer absence from capped comment pages", async () => {
  const home = await mkdtemp(join(tmpdir(), "omp-octo-list-scope-"));
  const id = (n: number) => `aaaaaaaa-aaaa-4aaa-8aaa-${String(n).padStart(12, "0")}`;
  const server = Bun.serve({
    hostname: "127.0.0.1", port: 0,
    fetch(req) {
      const url = new URL(req.url);
      if (url.pathname === "/docs-html/v1/docs") {
        return Response.json({ data: ["_help", "_schema", "actual"].map(slug => ({ slug })),
          pagination: { page: 1, page_size: 50, total: 3 } });
      }
      const page = Number(url.searchParams.get("page"));
      return Response.json({ data: page === 1 ? [{
        task_id: id(2), comment_id: id(3), parent_id: id(4), content: "visible", attachments: [],
      }] : [], pagination: { page, page_size: 1, total: 2000 } });
    },
  });
  try {
    const env = { PATH: process.env.PATH, HOME: home, OCTO_CONFIG_DIR: join(home, ".octo-cli"),
      OCTO_API_BASE_URL: server.url.origin, OCTO_TOKEN: "bf_capped" };
    const html = await searchInChild(env, { kind: "html", terms: ["doc"] });
    expect(html.pages).toEqual([["octo://html/actual"]]);
    const options = { terms: ["doc"], workspaceId: id(1), taskId: id(2) };
    const comments = await searchInChild(env, { ...options, kind: "comments" });
    expect(comments.pages).toEqual([[`octo://loop/workspaces/${id(1)}/tasks/${id(2)}/comments/${id(3)}`]]);
    expect(comments.warnings.join(" ")).toMatch(/2000.*truncat/i);
    const replies = await searchInChild(env, { ...options, kind: "replies", commentId: id(4) });
    expect(replies.pages).toEqual([]);
    expect(replies.error?.message).toMatch(/parent.*verif.*incomplete/i);
    expect(replies.error?.message).not.toMatch(/not found/i);
  } finally {
    server.stop(true);
    await rm(home, { recursive: true, force: true });
  }
}, 30_000);
