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
): Promise<BackendOutput> {
  const backendPath = resolve(import.meta.dir, "../src/octo-search-backend.ts");
  const source = `
import { searchOctoCandidates } from ${JSON.stringify(backendPath)};
const options = ${JSON.stringify(options)};
const binding = { manager: {}, session: {}, generation: 1, callId: "search-test-call" };
try {
  const result = await searchOctoCandidates({ ...options, binding });
  let postSearchAssertionError;
  if (${JSON.stringify(changeTokenAfterSearch)}) {
    process.env.OCTO_TOKEN = "bf_replaced_fixture";
    try { await result.assertCurrent(new AbortController().signal); }
    catch (error) { postSearchAssertionError = error instanceof Error ? error.message : String(error); }
  }
  console.log("OCTO_SEARCH_RESULT " + JSON.stringify({ candidates: result.candidates, warnings: result.warnings, postSearchAssertionError }));
} catch (error) {
  const detail = error instanceof Error ? error as Error & { errorType?: string; certainty?: string; diagnostics?: string } : undefined;
  console.log("OCTO_SEARCH_RESULT " + JSON.stringify({ candidates: [], warnings: [], error: detail ? { name: detail.name, message: detail.message, errorType: detail.errorType, certainty: detail.certainty, diagnostics: detail.diagnostics } : { name: "Error", message: String(error) } }));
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
        if (query === "drive-folder") {
          const hit = (file_id: string, type = "blob") => ({ file_id, type, space_id: "space-a", path: ["duplicate name"], parent_id: "7" });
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
    expect(docs.candidates[0]).toMatchObject({ type: "doc", excerpt: "indexed excerpt one", excerptSource: "index", contentAvailability: "not-fetched" });
    expect(docs.postSearchAssertionError).toMatch(/changed|different|CredentialSnapshot/i);
    const docsRequests = requests.filter((entry) =>
      entry.path === "/v1/bot/docs/search" &&
      ["docs", "duplicate"].includes(String(value(entry.body, "keyword", "q") ?? entry.query.get("keyword"))),
    );
    expect(docsRequests).toHaveLength(4);
    expect(docsRequests.filter((entry) => (value(entry.body, "cursor") ?? entry.query.get("cursor")) === "page-two")).toHaveLength(2);
    expect(docsRequests.every((entry) => entry.authorization === "Bearer bf_other_fixture")).toBe(true);

    const workspaceId = "00000000-0000-4000-8000-000000000001";
    const loop = await searchInChild(env, { kind: "loop", terms: ["loop"], workspaceId, profile: "other" });
    expect(loop.error).toBeUndefined();
    expect(loop.candidates.map((candidate) => candidate.uri)).toEqual([
      `octo://loop/workspaces/${workspaceId}/tasks/aaaaaaaa-aaaa-4aaa-8aaa-000000000001?profile=other`,
      `octo://loop/workspaces/${workspaceId}/tasks/aaaaaaaa-aaaa-4aaa-8aaa-000000000002?profile=other`,
    ]);
    expect(requests.filter((entry) => entry.path === "/fleet/api/v1/tasks/_search").map((entry) => entry.query.get("page"))).toEqual(["1", "2"]);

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
    const denied = await searchInChild(env, { ...folderOptions, folderId: "403" });
    expect(denied.error?.errorType).toBe("permission");
    expect(denied.candidates).toEqual([]);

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
    expect(unstableLoop.warnings.some((warning) => /changed pagination metadata/i.test(warning))).toBe(true);

    const changedDuringSearch = await searchInChild(env, { kind: "docs", terms: ["rotate"], profile: "other" });
    expect(changedDuringSearch.error?.message).toMatch(/identity|credential|gateway|changed/i);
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
    expect(requests[1]?.cursor).toBe("second");
    const channel = { channel_id: hit.channel_id, channel_type: hit.channel_type };
    const scoped = await searchInChild({ ...env, OCTO_TOKEN: "bf_search_fixture" }, { ...options, channel });
    expect(scoped.candidates.map(row => row.uri)).toEqual([`octo://im/threads/g____t/messages/${hit.message_id}`]);
    expect(requests[2]).toMatchObject(channel);
    const blocked = await searchInChild({ ...env, OCTO_TOKEN: "app_search_fixture" }, options);
    expect(blocked.error?.message).toMatch(/app_bot|app bot/i);
    expect(requests).toHaveLength(3);
  } finally {
    server.stop(true);
    await rm(home, { recursive: true, force: true });
  }
}, 30_000);
