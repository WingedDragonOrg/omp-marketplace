import { expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { isRecord } from "../src/backend.ts";

interface DocumentFixture {
  version: string;
  blocks: string[];
}

function paragraph(text: string) {
  return { type: "paragraph", content: [{ type: "text", text }] };
}
function stringField(record: Record<string, unknown>, key: string): string {
  const value = record[key];
  if (typeof value !== "string") throw new Error(`fixture request field ${key} must be a string`);
  return value;
}

function numberArray(value: unknown): value is number[] {
  return Array.isArray(value) && value.every(item => typeof item === "number");
}

function operationBlockText(value: unknown): string | undefined {
  if (!isRecord(value) || !Array.isArray(value.content)) return undefined;
  const parts: string[] = [];
  for (const item of value.content) {
    if (!isRecord(item) || typeof item.text !== "string") return undefined;
    parts.push(item.text);
  }
  return parts.join("");
}

test("real OMP creates standalone Docs, mounted Docs and Drive files through localhost, then reads and edits the returned document", async () => {
  const documents = new Map<string, DocumentFixture>();
  const mountedDocs: Array<Record<string, unknown>> = [];
  const requests: Array<{ method: string; path: string; query?: string; body?: unknown; authorization?: string | null }> = [];
  let uploadedBytes = "";
  const imports = new Map<string, string>();
  const standaloneId = "d_native_standalone";
  const standaloneTitle = "Standalone / weekly report";
  const documentId = "d_native_created";
  const documentTitle = "Native created document";
  const directId = "d_native_direct";
  const directTitle = "Directly mounted document";
  const profile = "mount-fixture";
  const profileToken = "bf_native_mount_local_fixture";
  const fileId = "91002";
  let mountAttempt = 0;
  let gatewayPort = 0;
  const gateway = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(request: Request) {
      const url = new URL(request.url);
      if (url.pathname === "/__stats") return Response.json({ requests: requests.length });
      const authorization = request.headers.get("authorization");
      let body: unknown;
      if (request.method !== "GET" && request.method !== "PUT") {
        try {
          body = await request.clone().json();
        } catch {
          body = undefined;
        }
      }
      requests.push({ method: request.method, path: url.pathname, query: url.search, body, authorization });

      if (request.method === "POST" && url.pathname === "/v1/bot/docs") {
        if (!isRecord(body)) return Response.json({ error: "missing document create body" }, { status: 400 });
        const title = stringField(body, "title");
        const docId = title === standaloneTitle ? standaloneId : title === directTitle ? directId : documentId;
        documents.set(docId, { version: "v1", blocks: [] });
        return Response.json({ docId, docType: "doc", documentName: title, folderId: "default-folder", ownerId: "ob_native_creation", role: "admin", spaceId: "docs-space-native", title, createdAt: "2026-11-23T00:00:00Z" });
      }
      const markdownImport = url.pathname.match(/^\/v1\/bot\/docs\/(d_[a-z_]+)\/import\/markdown$/);
      if (request.method === "POST" && markdownImport) {
        const docId = markdownImport[1]!;
        const markdown = await request.text();
        imports.set(docId, markdown);
        const document = documents.get(docId);
        if (!document) return Response.json({ error: "document not found" }, { status: 404 });
        document.blocks = markdown.split(/\n\n/).map(block => block.replace(/\n/g, " "));
        return Response.json({ docId, imported: true });
      }
      if (request.method === "POST" && url.pathname === "/docs-html/v1/docs") {
        return Response.json({ data: { doc_id: "html-mounted", slug: "html-mounted", version: 1 } });
      }
      if (request.method === "GET" && url.pathname === "/v1/bot/drive/browse") {
        const entries = mountedDocs.filter(mount => mount.space_id === url.searchParams.get("space_id") &&
          mount.parent_id === url.searchParams.get("parent_id")).map(mount => ({
          id: mount.id, type: "doc", name: mount.title, ref_id: mount.doc_id, space_id: mount.space_id, parent_id: mount.parent_id,
        }));
        return Response.json({ entries });
      }
      if (request.method === "GET" && url.pathname === "/v1/bot/drive/docs") {
        const spaceId = url.searchParams.get("space_id");
        const parentId = url.searchParams.get("parent_id") ?? "0";
        return Response.json({
          docs: mountedDocs.filter(entry =>
            entry.space_id === spaceId && String(entry.parent_id) === parentId
          ),
        });
      }
      if (request.method === "POST" && url.pathname === "/v1/bot/drive/docs") {
        if (!isRecord(body)) return Response.json({ error: "missing mount body" }, { status: 400 });
        const docId = stringField(body, "doc_id");
        const spaceId = stringField(body, "space_id");
        const parentId = body.parent_id;
        if (typeof parentId !== "number" && typeof parentId !== "string") return Response.json({ error: "invalid mount parent" }, { status: 400 });
        mountAttempt += 1;
        const mount = {
          created_at: "2026-11-23T00:00:00Z",
          doc_id: docId,
          doc_space_id: "docs-space-native",
          id: docId === "html-mounted" ? "81004" : docId === directId ? "81005" : "81003",
          owner_uid: "ob_native_creation",
          parent_id: String(parentId),
          source: "user-mount",
          space_id: spaceId,
          title: docId === "html-mounted" ? "Mounted page" : docId === directId ? directTitle : documentTitle,
          updated_at: "2026-11-23T00:00:00Z",
        };
        mountedDocs.push(mount);
        if (mountAttempt === 1) {
          return Response.json({ error: "fixture mount committed but response was unavailable" }, { status: 503 });
        }
        return Response.json(mount);
      }
      const mount = mountedDocs.find(entry => url.pathname === `/v1/bot/drive/files/${entry.id}`);
      if (request.method === "GET" && mount) {
        return Response.json({ ...mount, name: mount.title, type: "doc", ref_id: mount.doc_id });
      }
      const metadata = url.pathname.match(/^\/v1\/bot\/docs\/(d_[a-z_]+)$/);
      if (request.method === "GET" && metadata && documents.has(metadata[1]!)) {
        return Response.json({ docId: metadata[1], docType: "doc", title: metadata[1] === standaloneId ? standaloneTitle : metadata[1] === directId ? directTitle : documentTitle, role: "writer" });
      }
      const content = url.pathname.match(/^\/v1\/bot\/docs\/(d_[a-z_]+)\/content$/);
      if (content && request.method === "GET") {
        const document = documents.get(content[1]!);
        if (!document) return Response.json({ error: "document not found" }, { status: 404 });
        return Response.json({ docId: content[1], doc: { type: "doc", content: document.blocks.map(paragraph) }, schemaVersion: 1, baseVersion: document.version });
      }
      if (content && request.method === "PATCH") {
        const document = documents.get(content[1]!);
        if (!document) return Response.json({ error: "document not found" }, { status: 404 });
        const ifMatch = request.headers.get("if-match");
        if (ifMatch !== document.version) return Response.json({ error: { code: "base_version_stale", message: "stale fixture version" } }, { status: 412 });
        if (!isRecord(body) || !Array.isArray(body.ops)) return Response.json({ error: "invalid edit body" }, { status: 400 });
        const operations: unknown[] = body.ops;
        for (const operation of operations) {
          if (!isRecord(operation) || operation.type !== "replace" || !isRecord(operation.range)) {
            return Response.json({ error: "unexpected fixture operation" }, { status: 400 });
          }
          const range = operation.range;
          if (!isRecord(range.from) || !isRecord(range.to) ||
              !numberArray(range.from.path) || !numberArray(range.to.path) ||
              range.from.path.length !== 1 || range.to.path.length !== 1 ||
              !Array.isArray(operation.content)) {
            return Response.json({ error: "unexpected fixture operation" }, { status: 400 });
          }
          const fromPath = range.from.path;
          const toPath = range.to.path;
          const texts: string[] = [];
          for (const block of operation.content) {
            const text = operationBlockText(block);
            if (text === undefined) return Response.json({ error: "invalid edit paragraph" }, { status: 400 });
            texts.push(text);
          }
          document.blocks.splice(fromPath[0]!, toPath[0]! - fromPath[0]! + 1, ...texts);
        }
        document.version = `v${Number(document.version.slice(1)) + 1}`;
        return Response.json({ docId: content[1], baseVersion: document.version });
      }
      if (request.method === "POST" && url.pathname === "/v1/bot/drive/files/prepare-upload") {
        return Response.json({ file_id: Number(fileId), upload_mode: "single", upload_url: `http://127.0.0.1:${gatewayPort}/fixture-upload/${fileId}`, object_path: `fixture/${fileId}`, content_type: "text/plain", content_disposition: "attachment; filename=notes.txt" });
      }
      if (request.method === "PUT" && url.pathname === `/fixture-upload/${fileId}`) {
        if (authorization) return new Response("Octo credentials must not reach presigned storage", { status: 400 });
        uploadedBytes = await request.text();
        return new Response(null, { status: 200 });
      }
      if (request.method === "POST" && url.pathname === `/v1/bot/drive/files/${fileId}/confirm-upload`) {
        return Response.json({ id: fileId, name: "notes.txt", parent_id: 17, space_id: "drive-space-native" });
      }
      return Response.json({ error: `unexpected ${request.method} ${url.pathname}` }, { status: 404 });
    },
  });
  gatewayPort = gateway.port!;

  const cwd = await mkdtemp(join(tmpdir(), "omp-octo-native-creation-"));
  const pluginPath = resolve(import.meta.dir, "../src/index.ts");
  const sdkPath = resolve(import.meta.dir, "../node_modules/@oh-my-pi/pi-coding-agent/src/index.ts");
  const runtimeInitPath = resolve(import.meta.dir, "../node_modules/@oh-my-pi/pi-coding-agent/src/modes/runtime-init.ts");
  const hostProgram = `
import * as sdk from ${JSON.stringify(sdkPath)};
import * as runtime from ${JSON.stringify(runtimeInitPath)};
const { Settings, createAgentSession, SessionManager, AgentRegistry } = sdk;
const cwd = process.env.OCTO_NATIVE_CREATE_CWD;
const allowedHosts = new Set(["127.0.0.1", "::1", "localhost"]);
const realFetch = globalThis.fetch;
globalThis.fetch = (input, init) => {
  const address = typeof input === "string" || input instanceof URL ? input : input.url;
  const url = new URL(address);
  if (!allowedHosts.has(url.hostname)) throw new Error("native creation test blocked non-loopback request to " + url.origin);
  return realFetch(input, init);
};
const settings = Settings.isolated({ "tools.approvalMode": "always-ask", "tools.xdev": true, "edit.mode": "hashline", "plan.enabled": true });
const created = await createAgentSession({
  cwd,
  agentDir: cwd + "/.agent-native-create-test",
  sessionManager: SessionManager.inMemory(cwd),
  settings,
  additionalExtensionPaths: [process.env.OCTO_NATIVE_CREATE_PLUGIN],
  disableExtensionDiscovery: true,
  enableMCP: false,
  enableLsp: false,
  enableIrc: false,
  skipPythonPreflight: true,
  cacheWarming: false,
  deferSkillDescriptionCompression: true,
  bindProcessState: false,
  hasUI: false,
  contextFiles: [],
  skills: [],
  rules: [],
  agentRegistry: new AgentRegistry(),
});
const session = created.session;
const approvalPrompts = [];
function flatten(result) {
  return { isError: result?.isError === true, text: (result?.content || []).filter(block => typeof block.text === "string").map(block => block.text).join("\\n") };
}
async function invoke(name, args, id) {
  const tool = session.getToolByName(name);
  if (!tool) return { isError: true, text: name + " tool missing" };
  try { return flatten(await tool.execute(id, args)); }
  catch (error) { return { isError: true, text: error instanceof Error ? error.message : String(error) }; }
}
function header(text) { return text.split(/\\r?\\n/).find(line => /^\\[[^\\]\\r\\n]+#[0-9a-f]{4}\\]$/i.test(line)) || ""; }
try {
  await runtime.initializeExtensions(session, {
    mode: "rpc",
    uiContext: {
      select: async () => undefined,
      approve: async prompt => {
        approvalPrompts.push(prompt.full);
        return "once";
      },
    },
    reportSendError: (_action, error) => console.error(error.message),
    reportRuntimeError: error => console.error(error.error),
  });
  await session.runToolRegistryMutation(async () => {});
  const folder = "octo://drive/spaces/drive-space-native/folders/17";
  const rejected = [];
  for (const [path, content] of [
    ["octo://docs/", "{"],
    ["octo://docs/", JSON.stringify({ title: "Missing content" })],
    [folder, "not JSON"],
    [folder, JSON.stringify({ type: "file", title: "Missing name", content: "body" })],
    [folder + "/documents/Legacy", "old document"],
    [folder + "/html/Legacy", "<p>old html</p>"],
    [folder + "/files/legacy.txt", "old file"],
    ["octo://drive/spaces/drive-space-native/", JSON.stringify({ type: "file", name: "root.txt", content: "body" })],
  ]) {
    rejected.push(await invoke("write", { path, content }, "reject-create-" + rejected.length));
  }
  const beforeCreation = await (await fetch(process.env.OCTO_API_BASE_URL + "/__stats")).json();
  const standalone = await invoke("write", {
    path: "octo://docs/",
    content: JSON.stringify({ title: ${JSON.stringify(standaloneTitle)}, content: "Standalone first\\n\\nStandalone second" }),
  }, "create-standalone-doc");
  const suffix = "?profile=${profile}";
  const documentCreate = await invoke("write", {
    path: folder + "/" + suffix,
    content: JSON.stringify({ type: "document", title: ${JSON.stringify(documentTitle)}, content: "Created original" }),
  }, "create-mounted-doc");
  const recoveredDocumentId = documentCreate.text.match(/Created document ID: ([^\\s.]+)/)?.[1] || "";
  const partial = JSON.parse(documentCreate.text.split("\\n").at(-1));
  if (partial.outcome !== "partial" || partial.links.verify !== folder + suffix) throw new Error(documentCreate.text);
  const lookup = await invoke("read", { path: partial.links.verify }, "verify-lost-mount");
  if (lookup.isError || !lookup.text.includes(recoveredDocumentId)) throw new Error(lookup.text);
  const existingMount = recoveredDocumentId
    ? await invoke("write", {
      path: folder + "/mounts/" + encodeURIComponent(recoveredDocumentId) + suffix,
      content: "",
    }, "mount-existing-doc")
    : { isError: true, text: "creation did not return a recoverable document ID" };
  const direct = await invoke("write", {
    path: folder + suffix,
    content: JSON.stringify({ type: "document", title: ${JSON.stringify(directTitle)}, content: "Direct body" }),
  }, "direct-mounted-doc");
  const links = [];
  for (const result of [existingMount, direct]) {
    if (result.isError) throw new Error("Missing mount receipt: " + result.text);
    const { mount: path, shares } = JSON.parse(result.text.split("\\n").at(-1)).links;
    const file = path.split("?")[0];
    const mountId = file.split("/").at(-1);
    if (path !== file + suffix || shares !== file + "/shares" + suffix) throw new Error(result.text);
    const link = await invoke("write", { path: shares, content: "{}" }, "share-mount-" + mountId);
    if (link.isError) throw new Error("Sharing mount failed: " + link.text);
    const { verify } = JSON.parse(link.text).links;
    if (verify !== file + suffix) throw new Error("Wrong mounted share verification target: " + link.text);
    const node = await invoke("read", { path: verify }, "mount-node-" + mountId);
    links.push({ node, link });
  }
  const uri = documentCreate.text.match(/Editable document: (octo:\\/\\/docs\\/[^\\s.]+)\\./)?.[1] || "";
  const documentRead = uri ? await invoke("read", { path: uri }, "read-created-doc") : { isError: true, text: "creation did not return an editable URI" };
  const patchHeader = header(documentRead.text);
  const editInput = "*** Begin Patch\\n" + patchHeader + "\\nPUT 1.=1:\\n+Created after edit\\n*** End Patch";
  const documentEdit = patchHeader ? await invoke("edit", { input: editInput }, "edit-created-doc") : { isError: true, text: "created document was not readable as a hashline snapshot: " + documentRead.text };
  const htmlCreate = await invoke("write", {
    path: folder,
    content: JSON.stringify({ type: "html", title: "Mounted page", content: "<h1>Mounted</h1>" }),
  }, "create-mounted-html");
  const fileArgs = { path: folder, content: JSON.stringify({ type: "file", name: "notes.txt", content: "Drive file body" }) };
  // Keep os.tmpdir() usable for credential pinning while the Drive staging root is missing.
  const missingStage = cwd + "/missing-drive-staging";
  process.env.TMP = cwd;
  process.env.TEMP = process.platform === "win32" ? cwd : missingStage;
  if (process.platform === "win32") process.env.TMPDIR = missingStage;
  else delete process.env.TMPDIR;
  const fileCreateNotSubmitted = await invoke("write", fileArgs, "create-drive-file-not-submitted");
  process.env.TMPDIR = process.env.TEMP = cwd;
  const fileCreate = await invoke("write", fileArgs, "create-drive-file");
  console.log("OCTO_NATIVE_CREATE_HOST_RESULT " + JSON.stringify({ rejected, beforeCreation, standalone, documentCreate, recoveredDocumentId, existingMount, direct, links, uri, documentRead, documentEdit, htmlCreate, fileCreateNotSubmitted, fileCreate, approvalPrompts }));
} finally {
  await session.dispose();
}
`;

  try {
    const isolated = {
      HOME: cwd, XDG_CONFIG_HOME: join(cwd, ".config"), XDG_DATA_HOME: join(cwd, ".local"),
      OCTO_CONFIG_DIR: join(cwd, ".octo-config"), OCTO_API_BASE_URL: `http://127.0.0.1:${gateway.port}`,
    };
    const login = Bun.spawn(["octo-cli", "auth", "login", "--profile", profile, "--bot-id", "ob_native_creation",
      "--api-base-url", isolated.OCTO_API_BASE_URL, "--with-token"], {
      env: { PATH: process.env.PATH, ...isolated }, stdin: "pipe", stdout: "pipe", stderr: "pipe",
    });
    login.stdin.write(`${profileToken}\n`);
    login.stdin.end();
    expect(await login.exited).toBe(0);
    const child = Bun.spawn([process.execPath, "-e", hostProgram], {
      cwd,
      env: {
        ...process.env,
        OCTO_NATIVE_CREATE_CWD: cwd,
        OCTO_NATIVE_CREATE_PLUGIN: pluginPath,
        PI_EDIT_VARIANT: "hashline",
        PI_STRICT_EDIT_MODE: "1",
        ...isolated,
        OCTO_TOKEN: "bf_native_create_local_fixture",
        OCTO_BOT_ID: "",
        OCTO_BOT_TOKEN: "",
        OCTO_CREDENTIAL_MODE: "",
        NO_PROXY: "127.0.0.1,localhost,::1",
        no_proxy: "127.0.0.1,localhost,::1",
        HTTP_PROXY: "",
        HTTPS_PROXY: "",
        ALL_PROXY: "",
      },
      stdout: "pipe",
      stderr: "pipe",
    });
    const [stdout, stderr, exitCode] = await Promise.all([
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
      child.exited,
    ]);
    expect({ exitCode, stderr }).toMatchObject({ exitCode: 0 });
    const resultLine = stdout.split(/\r?\n/).find(line => line.startsWith("OCTO_NATIVE_CREATE_HOST_RESULT "));
    expect(resultLine, stdout).toBeDefined();
    const result = JSON.parse(resultLine!.slice("OCTO_NATIVE_CREATE_HOST_RESULT ".length));
    expect(result.approvalPrompts).toHaveLength(2);
    for (const rejection of result.rejected) expect(rejection).toMatchObject({ isError: true });
    expect(result.beforeCreation.requests).toBe(0);
    expect(result.standalone).toMatchObject({ isError: false, text: expect.stringContaining(`octo://docs/${standaloneId}`) });
    expect(documents.get(standaloneId)?.blocks).toEqual(["Standalone first", "Standalone second"]);
    expect(result.documentCreate.isError).toBe(true);
    expect(result.documentCreate.text).toContain(`Created document ID: ${documentId}`);
    expect(result.documentCreate.text).toContain(`Editable document: octo://docs/${documentId}`);
    expect(result.recoveredDocumentId).toBe(documentId);
    expect(result.existingMount.isError).toBe(false);
    expect(result.existingMount.text).toContain(documentId);
    expect(result.existingMount.text).toContain("81003");
    expect(result.uri).toBe(`octo://docs/${documentId}?profile=${profile}`);
    expect(result.direct.isError).toBe(false);
    expect(imports.get(directId)).toBe("Direct body");
    expect(result.links).toEqual([documentId, directId].map(id => ({
      node: { isError: false, text: expect.stringContaining(id) },
      link: { isError: false, text: expect.stringContaining(`/d/${id}?sp=docs-space-native`) },
    })));
    expect(result.documentRead.isError).toBe(false);
    expect(result.documentRead.text).toContain("Created original");
    if (result.documentEdit.isError) throw new Error(`Editing newly created document failed: ${result.documentEdit.text}`);
    expect(result.documentEdit.isError).toBe(false);
    expect(result.documentEdit.text).toContain(result.uri);
    expect(result.fileCreateNotSubmitted.isError).toBe(true);
    expect(result.fileCreateNotSubmitted.text).toContain('"outcome":"not-submitted"');
    expect(result.fileCreateNotSubmitted.text).toContain('"status":"not-submitted"');
    expect(result.fileCreateNotSubmitted.text).toContain("missing-drive-staging");
    expect(result.fileCreateNotSubmitted.text).toContain("without checking the Drive target");
    expect(result.fileCreate.isError).toBe(false);
    expect(result.fileCreate.text).toContain("confirmed complete");
    expect(result.fileCreate.text).toContain(fileId);
    expect(result.fileCreate.text).toContain("Do not retry this confirmed mutation.");
    expect(uploadedBytes).toBe("Drive file body");
    expect(documents.get(documentId)?.blocks).toEqual(["Created after edit"]);
    expect(imports.get(documentId)).toBe("Created original");
    expect(result.htmlCreate).toMatchObject({ isError: false, text: expect.stringContaining("octo://html/html-mounted") });
    expect(requests.filter(entry => entry.method === "POST" && entry.path === "/docs-html/v1/docs").map(entry => entry.body))
      .toMatchObject([{ meta: { title: "Mounted page" }, html: "<h1>Mounted</h1>" }]);
    const createRequests = requests.filter(entry => entry.method === "POST" && entry.path === "/v1/bot/docs");
    expect(createRequests.map(entry => entry.body)).toMatchObject([{ title: standaloneTitle }, { title: documentTitle }, { title: directTitle }]);
    const mountRequests = requests.filter(entry => entry.method === "POST" && entry.path === "/v1/bot/drive/docs");
    expect(mountRequests.map(entry => isRecord(entry.body) && entry.body.doc_id)).toEqual([documentId, directId, "html-mounted"]);
    expect(mountRequests.every(entry =>
      isRecord(entry.body) &&
      entry.body.space_id === "drive-space-native" &&
      String(entry.body.parent_id) === "17"
    )).toBe(true);
    const mountLookup = requests.find(entry => entry.method === "GET" && entry.path === "/v1/bot/drive/docs");
    expect(mountLookup?.query).toContain("space_id=drive-space-native");
    expect(mountLookup?.query).toContain("parent_id=17");
    expect(mountedDocs).toHaveLength(3);
    expect(requests.some(entry => entry.path === "/v1/bot/drive/shares" && entry.method === "POST")).toBe(false);
    expect(requests.some(entry => entry.method === "PATCH" && entry.path === `/v1/bot/docs/${documentId}/content`)).toBe(true);
    const prepareRequests = requests.filter(entry => entry.method === "POST" && entry.path === "/v1/bot/drive/files/prepare-upload");
    const prepareRequest = prepareRequests[0];
    expect(prepareRequests).toHaveLength(1);
    expect(isRecord(prepareRequest?.body) && prepareRequest.body.name === "notes.txt" && prepareRequest.body.space_id === "drive-space-native" && String(prepareRequest.body.parent_id) === "17").toBe(true);
    const confirmRequests = requests.filter(entry => entry.method === "POST" && entry.path === `/v1/bot/drive/files/${fileId}/confirm-upload`);
    expect(confirmRequests).toHaveLength(1);
    for (const entry of requests.filter(entry => entry.path.startsWith("/v1/"))) {
      const mounted = entry.path.startsWith("/v1/bot/drive/docs") || entry.path === "/v1/bot/drive/browse"
        ? entry.method === "GET" || (isRecord(entry.body) && entry.body.doc_id !== "html-mounted")
        : entry.path === "/v1/bot/docs"
          ? isRecord(entry.body) && entry.body.title !== standaloneTitle
          : entry.path.includes(documentId) || entry.path.includes(directId) || /\/files\/8100[35]$/.test(entry.path);
      expect({ path: entry.path, authorization: entry.authorization }).toEqual({
        path: entry.path, authorization: `Bearer ${mounted ? profileToken : "bf_native_create_local_fixture"}`,
      });
    }
    expect(requests.find(entry => entry.method === "PUT")?.authorization).toBeNull();
  } finally {
    gateway.stop();
    await rm(cwd, { recursive: true, force: true });
  }
}, 60_000);
