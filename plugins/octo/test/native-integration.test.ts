import { expect, test } from "bun:test";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

type FixtureDocument = { version: string; blocks: string[] };
type PatchRequest = { id: string; ifMatch: string | null; profile?: string };

function paragraph(text: string) {
  return { type: "paragraph", content: [{ type: "text", text }] };
}

function textOfBlock(value: { type?: string; content?: Array<{ text?: string }> }): string {
  if (value.type !== "paragraph") throw new Error(`Unexpected fixture node: ${String(value.type)}`);
  return (value.content ?? []).map(child => child.text ?? "").join("");
}

function startGateway() {
  const documents = new Map<string, FixtureDocument>([
    ["d_octouri", { version: "v1", blocks: ["A one", "A two", "A three"] }],
    ["d_legacy", { version: "v1", blocks: ["Legacy path must stay closed"] }],
    ["d_https", { version: "v1", blocks: ["H one", "H two", "H three"] }],
    ["d_write", { version: "v1", blocks: ["W original", "Keep me"] }],
    ["d_https_write", { version: "v1", blocks: ["Original HTTPS"] }],
    ["d_move", { version: "v1", blocks: ["Remote original"] }],
    ["d_reverse", { version: "v1", blocks: ["Remote moved", "Remote remains"] }],
    ["d_conflict", { version: "v1", blocks: ["C original", "Untouched"] }],
    ["d_cross", { version: "v1", blocks: ["Cross visible", "Cross hidden"] }],
    ["d_unseen", { version: "v1", blocks: ["One", "Two", "Three", "Four", "Five", "Six", "Seven", "Eight"] }],
    ["d_cancel", { version: "v1", blocks: ["Cancel original"] }],
    ["d_reset", { version: "v1", blocks: ["Reset original"] }],
    ["d_toggle", { version: "v1", blocks: ["Toggle original"] }],
    ["d_device", { version: "v1", blocks: ["Device original"] }],
    ["d_denied", { version: "v1", blocks: ["Denied"] }],
    ["d_plan_write", { version: "v1", blocks: ["Plan write original"] }],
    ["d_plan_edit", { version: "v1", blocks: ["Plan edit original"] }],
  ]);
  const profileDocuments = new Map<string, Map<string, FixtureDocument>>([
    ["profile-a", new Map([["d_profile_native", { version: "v1", blocks: ["Profile original"] }]])],
    ["profile-b", new Map([["d_profile_native", { version: "v1", blocks: ["Profile original"] }]])],
  ]);
  let conflictAdvanced = false;
  const cancellationStarted = Promise.withResolvers<void>();
  const cancellationGate = Promise.withResolvers<void>();
  const resetStarted = Promise.withResolvers<void>();
  const resetGate = Promise.withResolvers<void>();
  const patches: PatchRequest[] = [];
  const unexpected: string[] = [];
  const docsRequests: string[] = [];
  const profileRequests: string[] = [];
  const profileListRequests: string[] = [];
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(request) {
      const url = new URL(request.url);
      const authorization = request.headers.get("authorization") ?? "";
      const profile = authorization === "Bearer bf_native_profile_a_fixture"
        ? "profile-a"
        : authorization === "Bearer bf_native_profile_b_fixture"
          ? "profile-b"
          : "environment";
      if (url.pathname === "/v1/bot/docs") {
        profileListRequests.push(`${profile} ${request.method} ${url.pathname}`);
      }
      if (url.pathname.startsWith("/v1/bot/docs/d_profile_native")) {
        profileRequests.push(`${profile} ${request.method} ${url.pathname}`);
      }
      if (request.method === "GET" && url.pathname === "/v1/bot/drive/spaces") {
        return Response.json({ spaces: [{ id: "shared:fixture", name: "Fixture space" }], page: { total: 1 } });
      }
      if (request.method === "GET" && url.pathname === "/v1/bot/drive/browse") {
        const parent = url.searchParams.get("parent_id");
        if (url.searchParams.get("space_id") === "space/with?#" && parent === "0") return Response.json({ entries: [{ id: "3", name: "Encoded space item", type: "doc" }] });
        if (url.searchParams.get("space_id") !== "shared:fixture") return new Response("wrong space", { status: 404 });
        if (parent === "0") return Response.json({ entries: [{ id: "9007199254740993", name: "Fixture folder", type: "folder" }] });
        if (parent === "9007199254740993") return Response.json({ entries: [{ id: "2", name: "Nested document", type: "doc" }] });
        return new Response("wrong folder", { status: 404 });
      }
      if (request.method === "GET" && url.pathname === "/v1/bot/docs") {
        const page = Number(url.searchParams.get("page") ?? 1);
        const pageSize = Number(url.searchParams.get("pageSize") ?? 20);
        const items = Array.from({ length: 101 }, (_, index) => ({
          docId: `d_list_${index + 1}`,
          title: `Document ${index + 1}`,
          docType: "doc",
          role: "reader",
        }));
        return Response.json({ total: items.length, items: items.slice((page - 1) * pageSize, page * pageSize) });
      }
      if (url.pathname.startsWith("/v1/bot/docs/")) docsRequests.push(`${request.method} ${url.pathname}`);
      if (url.pathname === "/__cancel_started") {
        await cancellationStarted.promise;
        return new Response(null, { status: 204 });
      }
      if (url.pathname === "/__cancel_release" && request.method === "POST") {
        cancellationGate.resolve();
        return new Response(null, { status: 204 });
      }
      if (url.pathname === "/__reset_started") {
        await resetStarted.promise;
        return new Response(null, { status: 204 });
      }
      if (url.pathname === "/__reset_release" && request.method === "POST") {
        resetGate.resolve();
        return new Response(null, { status: 204 });
      }
      const metadata = url.pathname.match(/^\/v1\/bot\/docs\/(d_[a-z_]+)$/);
      if (request.method === "GET" && metadata) {
        if (metadata[1] === "d_forbidden") {
          return Response.json({ error: { code: "permission_denied", message: "fixture denied" } }, { status: 403 });
        }
        if (metadata[1] === "d_cancel") {
          cancellationStarted.resolve();
          await cancellationGate.promise;
        }
        if (metadata[1] === "d_reset") {
          resetStarted.resolve();
          await resetGate.promise;
        }
        if (!documents.has(metadata[1]) && !profileDocuments.get(profile)?.has(metadata[1])) {
          return Response.json({ error: "unknown fixture document" }, { status: 404 });
        }
        return Response.json({ docId: metadata[1], docType: "doc", title: "Local fixture", role: "writer" });
      }

      const content = url.pathname.match(/^\/v1\/bot\/docs\/(d_[a-z_]+)\/content$/);
      if (content && request.method === "GET") {
        const document = profileDocuments.get(profile)?.get(content[1]) ?? documents.get(content[1]);
        if (!document) return Response.json({ error: "unknown fixture document" }, { status: 404 });
        const response = Response.json({
          docId: content[1],
          doc: { type: "doc", content: document.blocks.map(paragraph) },
          schemaVersion: 1,
          baseVersion: document.version,
        });
        if (content[1] === "d_conflict" && !conflictAdvanced) {
          conflictAdvanced = true;
          document.version = "v2";
          document.blocks = ["Remote changed", "Untouched"];
        }
        return response;
      }
      if (content && request.method === "PATCH") {
        const document = profileDocuments.get(profile)?.get(content[1]) ?? documents.get(content[1]);
        if (!document) return Response.json({ error: "unknown fixture document" }, { status: 404 });
        const ifMatch = request.headers.get("if-match");
        patches.push({ id: content[1], ifMatch, ...(content[1] === "d_profile_native" ? { profile } : {}) });
        if (ifMatch !== document.version) {
          return Response.json({ error: { code: "base_version_stale", message: "stale fixture version" } }, { status: 412 });
        }
        const body = await request.json() as {
          ops?: Array<{
            type: string;
            range?: { from: { path: number[] }; to: { path: number[] } };
            content?: Array<{ type?: string; content?: Array<{ text?: string }> }>;
          }>;
        };
        for (const operation of body.ops ?? []) {
          const from = operation.range?.from.path;
          const to = operation.range?.to.path;
          if ((operation.type !== "replace" && operation.type !== "delete") || !from || !to || from.length !== 1 || to.length !== 1) {
            return Response.json({ error: "unexpected fixture operation" }, { status: 400 });
          }
          document.blocks.splice(from[0], to[0] - from[0] + 1, ...(operation.content ?? []).map(textOfBlock));
        }
        document.version = `v${Number(document.version.slice(1)) + 1}`;
        return Response.json({ docId: content[1], baseVersion: document.version });
      }

      unexpected.push(`${request.method} ${url.pathname}`);
      return new Response("unexpected local gateway request", { status: 404 });
    },
  });
  return { server, documents, patches, unexpected, docsRequests, profileDocuments, profileRequests, profileListRequests };
}

test("real OMP host keeps native provenance and profile-scoped Octo read-write-edit behavior", async () => {
  const gateway = startGateway();
  const cwd = await mkdtemp(join(tmpdir(), "omp-octo-native-"));
  const home = await mkdtemp(join(tmpdir(), "omp-octo-native-home-"));
  const localFile = join(cwd, "ordinary.md");
  const pluginPath = resolve(import.meta.dir, "../src/index.ts");
  const sdkPath = resolve(import.meta.dir, "../node_modules/@oh-my-pi/pi-coding-agent/src/index.ts");
  const runtimeInitPath = resolve(import.meta.dir, "../node_modules/@oh-my-pi/pi-coding-agent/src/modes/runtime-init.ts");

  const hostProgram = `
// The host must load before its source submodules install compatibility hooks.
const sdk = await import(${JSON.stringify(sdkPath)});
const settingRegistry = await import(${JSON.stringify(resolve(import.meta.dir, "../node_modules/@oh-my-pi/pi-coding-agent/src/config/registry.ts"))});
const settingsUi = await import(${JSON.stringify(resolve(import.meta.dir, "../node_modules/@oh-my-pi/pi-coding-agent/src/config/settings-ui.ts"))});
const runtime = await import(${JSON.stringify(runtimeInitPath)});
// Load the source SDK graph before the host's legacy extension resolver.
await import(process.env.OCTO_NATIVE_PLUGIN);
const { AgentRegistry, Settings, SessionManager, createAgentSession } = sdk;
const cwd = process.env.OCTO_NATIVE_CWD;
const gateway = process.env.OCTO_NATIVE_GATEWAY;
const loopbackHosts = new Set(["127.0.0.1", "::1", "localhost"]);
const realFetch = globalThis.fetch;
globalThis.fetch = (input, init) => {
  const address = typeof input === "string" || input instanceof URL ? input : input.url;
  const url = new URL(address);
  if (!loopbackHosts.has(url.hostname)) throw new Error("native integration test blocked non-loopback request to " + url.origin);
  return realFetch(input, init);
};
const settings = Settings.isolated({
  "edit.enforceSeenLines": false,
  "tools.approvalMode": "write",
  "tools.xdev": true,
  "edit.mode": "hashline",
  "find.enabled": "on",
  "plan.enabled": true,
});
const created = await createAgentSession({
  cwd,
  agentDir: cwd + "/.agent-native-test",
  sessionManager: SessionManager.inMemory(cwd),
  settings,
  additionalExtensionPaths: [process.env.OCTO_NATIVE_PLUGIN],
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
const sessions = [session];
function useLazyToolDescriptions(target) {
  const infos = target.getAllToolInfos();
  target.getAllToolInfos = () => infos.map(info => ({
    ...info,
    get description() { return target.getToolByName(info.name).description; },
  }));
}
useLazyToolDescriptions(session);
async function openAdditionalSession(name, options = {}) {
  const additionalSettings = Settings.isolated({
    "tools.approvalMode": options.approvalMode || "write",
    "tools.approval": options.approval || {},
    "tools.xdev": options.xdev !== false,
    "edit.mode": "hashline",
    "plan.enabled": true,
  });
  const additional = await createAgentSession({
    cwd,
    agentDir: cwd + "/.agent-" + name,
    sessionManager: SessionManager.inMemory(cwd),
    settings: additionalSettings,
    additionalExtensionPaths: [process.env.OCTO_NATIVE_PLUGIN],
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
    toolNames: options.toolNames,
    agentRegistry: new AgentRegistry(),
  }).then(value => value.session);
  useLazyToolDescriptions(additional);
  sessions.push(additional);
  await runtime.initializeExtensions(additional, {
    mode: "rpc",
    reportSendError: (_action, error) => console.error(error.message),
    reportRuntimeError: error => console.error(error.error),
  });
  await additional.runToolRegistryMutation(async () => {});
  return additional;
}
try {
  await runtime.initializeExtensions(session, {
    mode: "rpc",
    reportSendError: (_action, error) => console.error(error.message),
    reportRuntimeError: error => console.error(error.error),
  });
  await session.runToolRegistryMutation(async () => {});

  function flatten(result) {
    if (!result) return { missing: true, isError: true, text: "tool result missing" };
    return {
      isError: result.isError === true,
      text: (result.content || []).filter(block => typeof block.text === "string").map(block => block.text).join("\\n"),
    };
  }
  async function invoke(name, args, callId, target = session, signal) {
    const tool = target.getToolByName(name);
    if (!tool || typeof tool.execute !== "function") return { missing: true, isError: true, text: name + " is not registered" };
    try {
      return flatten(await tool.execute(callId, args, signal));
    } catch (error) {
      return { isError: true, thrown: true, text: error instanceof Error ? error.message : String(error) };
    }
  }
  function header(text) {
    return text.split(/\\r?\\n/).find(line => /^\\[[^\\]\\r\\n]+#[0-9a-f]{4}\\]$/i.test(line)) || "";
  }
  function patch(headerLine, line, replacement) {
    return "*** Begin Patch\\n" + headerLine + "\\nPUT " + line + ".=" + line + ":\\n+" + replacement + "\\n*** End Patch";
  }
  function tier(name, args, target = session) {
    const tool = target.getToolByName(name);
    if (!tool) return null;
    const decision = typeof tool.approval === "function" ? tool.approval(args) : tool.approval;
    return typeof decision === "string" ? decision : decision && typeof decision.tier === "string" ? decision.tier : null;
  }
  const provenance = {};
  for (const name of ["read", "write", "edit"]) {
    const info = session.getAllToolInfos().find(candidate => candidate.name === name);
    provenance[name] = {
      source: info && info.sourceInfo ? info.sourceInfo.source : null,
      builtIn: session.hasBuiltInTool(name),
    };
  }
  const editTool = session.agent.state.tools.find(candidate => candidate.name === "edit") || session.getToolByName("edit");
  const customFormat = editTool && editTool.customFormat;
  const editFormat = {
    mode: editTool && editTool.mode || null,
    syntax: customFormat && customFormat.syntax || null,
    hasPutGrammar: !!(customFormat && typeof customFormat.definition === "string" && customFormat.definition.includes("PUT")),
  };

  const result = { provenance, editFormat, local: {}, octo: {}, drive: {}, https: {}, legacy: {}, loop: {}, xd: {} };
  result.xd.mounted = session.getMountedXdevToolNames();
  result.xd.listing = await invoke("read", { path: "xd://" }, "xd-list");
  result.xd.device = result.xd.mounted[0] || null;
  result.xd.deviceDocs = result.xd.device
    ? await invoke("read", { path: "xd://" + result.xd.device }, "xd-docs")
    : null;

  result.local.write = await invoke("write", { path: cwd + "/ordinary.md", content: "local first\\nlocal second\\nlocal third\\n" }, "local-write");
  result.local.read = await invoke("read", { path: cwd + "/ordinary.md" }, "local-read");
  result.local.edit = await invoke("edit", { input: patch(header(result.local.read.text), 2, "local changed") }, "local-edit");

  result.octo.list = await invoke("read", { path: "octo://docs/" }, "docs-list");
  result.octo.listWithoutSlash = await invoke("read", { path: "octo://docs" }, "docs-list-no-slash");
  result.octo.schemas = [];
  for (const collection of ["octo://docs", "octo://html", "octo://drive/spaces/shared%3Afixture/folders/9007199254740993"]) {
    const path = collection + "/_schema?profile=offline-schema";
    result.octo.schemas.push(await invoke("read", { path }, "schema-" + result.octo.schemas.length));
  }
  result.octo.schemaWrite = await invoke("write", { path: "octo://docs/_schema", content: JSON.stringify({ title: "Denied", content: "body" }) }, "schema-write");
  result.drive.spaces = await invoke("read", { path: "octo://drive/" }, "drive-spaces");
  result.drive.spaceList = await invoke("read", { path: "octo://drive/spaces" }, "drive-spaces-collection");
  result.drive.spaceListSlash = await invoke("read", { path: "octo://drive/spaces/" }, "drive-spaces-collection-slash");
  result.drive.root = await invoke("read", { path: "octo://drive/spaces/shared%3Afixture" }, "drive-root");
  result.drive.folder = await invoke("read", { path: "octo://drive/spaces/shared%3Afixture/folders/9007199254740993/" }, "drive-folder");
  result.drive.encodedSpace = await invoke("read", { path: "octo://drive/spaces/space%2Fwith%3F%23" }, "drive-encoded-space");
  result.drive.write = await invoke("write", { path: "octo://drive/", content: "not writable" }, "drive-list-write");
  result.drive.direct = await invoke("glob", { path: "octo://drive/spaces/shared%3Afixture/*" }, "drive-root-glob");
  result.drive.nested = await invoke("glob", { path: "octo://drive/spaces/shared%3Afixture/folders/9007199254740993/*" }, "drive-folder-glob");
  result.drive.unseen = await invoke("write", {
    path: "octo://drive/files/2/_actions/save-as", content: JSON.stringify({ name: "copy.txt", content: "replacement" }),
  }, "drive-unseen-save-as");
  result.octo.path = "octo://docs/d_octouri";
  result.octo.read = await invoke("read", { path: result.octo.path }, "octo-read");
  if (result.octo.read.isError) throw new Error("Docs URI read failed (" + result.octo.path + "): " + result.octo.read.text);
  result.octo.readApproval = tier("read", { path: result.octo.path });
  result.octo.httpsRead = await invoke("read", { path: "https://im.deepminer.com.cn/d/d_octouri" }, "octo-https-read");
  result.octo.mountedRead = await invoke("read", { path: "https://im.deepminer.com.cn/d/d_octouri?sp=shared%3Afixture" }, "octo-mounted-read");
  result.octo.duplicateSpace = await invoke("read", { path: "https://im.deepminer.com.cn/d/d_octouri?sp=a&sp=b" }, "octo-duplicate-space");
  const octoEditInput = patch(header(result.octo.read.text), 3, "A changed");
  result.octo.editApproval = tier("edit", { input: octoEditInput });
  result.octo.edit = await invoke("edit", { input: octoEditInput }, "octo-edit");
  result.octo.httpsAfterEdit = await invoke("read", { path: "https://im.deepminer.com.cn/d/d_octouri" }, "octo-https-after-edit");
  result.octo.writeApproval = tier("write", { path: "octo://docs/d_write", content: "Whole replacement\\n\\nKeep me" });
  result.octo.write = await invoke("write", { path: "octo://docs/d_write", content: "Whole replacement\\n\\nKeep me" }, "octo-write");
  result.help = { guides: {}, deprecated: {} };
  result.help.index = await invoke("read", { path: "octo://_help" }, "help-index");
  for (const domain of ["docs", "html", "drive", "loop", "im"]) {
    result.help.guides[domain] = await invoke("read", { path: "octo://" + domain + "/_help" }, "help-" + domain);
    result.help.deprecated[domain] = await invoke("read", { path: "octo://_help/" + domain }, "old-help-" + domain);
  }
  result.help.nested = await invoke("read", { path: "octo://docs/_help/loop" }, "help-nested");
  result.help.profile = await invoke("read", { path: "octo://im/_help?profile=work" }, "help-profile");
  result.help.write = await invoke("write", { path: "octo://html/_help", content: "must be denied" }, "help-write");
  result.profile = {};
  result.profile.path = "octo://docs/d_profile_native?profile=profile-a";
  result.profile.read = await invoke("read", { path: result.profile.path }, "profile-read-a");
  result.profile.readHeader = header(result.profile.read.text);
  result.profile.crossEdit = await invoke(
    "edit",
    { input: patch(result.profile.readHeader.replace("?profile=profile-a", "?profile=profile-b"), 1, "Cross-profile write") },
    "profile-cross-edit",
  );
  result.profile.edit = await invoke(
    "edit",
    { input: patch(result.profile.readHeader, 1, "Profile A edited") },
    "profile-edit-a",
  );
  result.profile.write = await invoke(
    "write",
    { path: result.profile.path, content: "Profile A direct write" },
    "profile-write-a",
  );
  const profileSetting = settingRegistry.lookup("octo.profile");
  result.configuredProfile = { entry: settingsUi.createSettingsHost().entries.find(entry => entry.path === "octo.profile") || null };
  if (profileSetting) {
    profileSetting.set(settings, "profile-b");
    result.configuredProfile.read = await invoke("read", { path: "octo://docs/d_profile_native" }, "configured-profile-read");
    result.configuredProfile.header = header(result.configuredProfile.read.text);
    result.configuredProfile.edit = await invoke("edit", { input: patch(result.configuredProfile.header, 1, "Profile B edited") }, "configured-profile-edit");
    result.configuredProfile.grep = await invoke(
      "grep",
      { pattern: "Profile B edited", path: "octo://docs/d_profile_native" },
      "configured-profile-grep",
    );
    result.configuredProfile.explicitGrep = await invoke(
      "grep",
      { pattern: "Profile A direct write", path: "octo://docs/d_profile_native?profile=profile-a" },
      "configured-profile-explicit-grep",
    );
    result.configuredProfile.glob = await invoke("glob", { path: "octo://docs/*" }, "configured-profile-glob");
    result.configuredProfile.explicitGlob = await invoke(
      "glob",
      { path: "octo://docs/*?profile=profile-a" },
      "configured-profile-explicit-glob",
    );
    result.configuredProfile.forbidden = await invoke("read", { path: "octo://docs/d_forbidden" }, "configured-profile-forbidden");
    result.configuredProfile.explicit = await invoke("read", { path: "octo://docs/d_profile_native?profile=profile-a" }, "configured-profile-explicit");
    profileSetting.set(settings, "missing-profile");
    result.configuredProfile.missing = await invoke("read", { path: "octo://docs/" }, "configured-profile-missing");
    profileSetting.set(settings, "default");
  }
  result.legacy = { path: "octo://d_legacy" };
  result.legacy.read = await invoke("read", { path: result.legacy.path }, "legacy-read");
  result.legacy.write = await invoke("write", { path: result.legacy.path, content: "Legacy write must stay closed" }, "legacy-write");
  result.legacy.edit = await invoke("edit", { input: patch("[octo://d_legacy#0000]", 1, "Legacy edit must stay closed") }, "legacy-edit");
  result.loop = await invoke("read", { path: "octo://loop/d_loop" }, "loop-not-doc");

  result.https.path = "https://im.deepminer.com.cn/d/d_https";
  result.https.read = await invoke("read", { path: result.https.path }, "https-read");
  const httpsEditInput = patch(header(result.https.read.text), 3, "H changed");
  result.https.readApproval = tier("read", { path: result.https.path });
  result.https.editApproval = tier("edit", { input: httpsEditInput });
  result.https.edit = await invoke("edit", { input: httpsEditInput }, "https-edit");
  result.https.write = await invoke("write", { path: "https://im.deepminer.com.cn/d/d_https_write", content: "Updated HTTPS" }, "https-write");
  result.move = {};
  result.move.path = cwd + "/move.md";
  result.move.write = await invoke("write", { path: result.move.path, content: "Moved line\\nLocal remains\\n" }, "move-write");
  result.move.local = await invoke("read", { path: result.move.path }, "move-read-local");
  result.move.remote = await invoke("read", { path: "octo://docs/d_move" }, "move-read-remote");
  const moveInput = "*** Begin Patch\\n" + header(result.move.local.text) + "\\nCUT 1.=1 @moving\\n" +
    header(result.move.remote.text) + "\\nPUT 1.=1 @moving\\n*** End Patch";
  result.move.edit = await invoke("edit", { input: moveInput }, "move-edit");
  result.reverse = {};
  result.reverse.path = cwd + "/reverse.md";
  result.reverse.write = await invoke("write", { path: result.reverse.path, content: "Local original\\n" }, "reverse-write");
  result.reverse.remote = await invoke("read", { path: "octo://docs/d_reverse" }, "reverse-read-remote");
  result.reverse.local = await invoke("read", { path: result.reverse.path }, "reverse-read-local");
  const reverseInput = "*** Begin Patch\\n" + header(result.reverse.remote.text) + "\\nCUT 1.=1 @reverse\\n" +
    header(result.reverse.local.text) + "\\nPUT 1.=1 @reverse\\n*** End Patch";
  result.reverse.edit = await invoke("edit", { input: reverseInput }, "reverse-edit");
  session.setPlanModeState({ enabled: true, planFilePath: cwd + "/PLAN.md" });
  result.plan = {};
  result.plan.write = await invoke("write", { path: "octo://docs/d_plan_write", content: "Plan write bypass" }, "plan-write");
  result.plan.read = await invoke("read", { path: "octo://docs/d_plan_edit" }, "plan-edit-read");
  result.plan.edit = await invoke("edit", { input: patch(header(result.plan.read.text), 1, "Plan edit bypass") }, "plan-edit");
  session.setPlanModeState(undefined);
  result.conflict = {};
  result.conflict.read = await invoke("read", { path: "octo://docs/d_conflict" }, "conflict-read");
  result.conflict.edit = await invoke("edit", { input: patch(header(result.conflict.read.text), 1, "Client stale") }, "conflict-edit");
  result.unseen = {};
  result.unseen.read = await invoke("read", { path: "octo://docs/d_unseen:1-1" }, "unseen-read");
  result.unseen.edit = await invoke("edit", { input: patch(header(result.unseen.read.text), 13, "Unseen bypass") }, "unseen-edit");
  const cancelController = new AbortController();
  const cancelWrite = invoke("write", { path: "octo://docs/d_cancel", content: "Cancel bypass" }, "cancel-write", session, cancelController.signal);
  await fetch(gateway + "/__cancel_started");
  cancelController.abort();
  await fetch(gateway + "/__cancel_release", { method: "POST" });
  result.cancel = await cancelWrite;

  const second = await openAdditionalSession("second");
  const resetWrite = invoke("write", { path: "octo://docs/d_reset", content: "Reset bypass" }, "reset-write", second);
  await fetch(gateway + "/__reset_started");
  await second.extensionRunner.emit({ type: "session_switch", reason: "new" });
  await fetch(gateway + "/__reset_release", { method: "POST" });
  result.reset = await resetWrite;
  result.crossSession = {};
  result.crossSession.read = await invoke("read", { path: "octo://docs/d_cross:1" }, "cross-session-read");
  result.crossSession.edit = await invoke(
    "edit",
    { input: patch(header(result.crossSession.read.text), 1, "Cross-session write") },
    "cross-session-edit",
    second,
  );

  const denied = await openAdditionalSession("denied", {
    approvalMode: "yolo",
    approval: { write: "deny" },
    xdev: false,
    toolNames: ["read", "write", "edit"],
  });
  result.denied = await invoke("write", { path: "octo://docs/d_denied", content: "Permission bypass" }, "denied-write", denied);

  const deviceOnly = await openAdditionalSession("device-only", { toolNames: ["read"], xdev: true });
  result.deviceOnly = {
    write: await invoke("write", { path: "octo://docs/d_device", content: "Device-only bypass" }, "device-only-write", deviceOnly),
    writeBuiltin: deviceOnly.hasBuiltInTool("write"),
  };
  const octoSetting = settingRegistry.lookup("octo.enabled");
  const descriptions = () => Object.fromEntries(["read", "write", "edit", "glob", "grep", "find"].map(name =>
    [name, session.getToolByName(name).description]));
  const enabled = descriptions();
  result.toggle = { entry: settingsUi.createSettingsHost().entries.find(entry => entry.path === "octo.enabled") || null };
  if (octoSetting) {
    result.toggle.before = await invoke("read", { path: "octo://docs/d_toggle" }, "toggle-before");
    octoSetting.set(settings, false);
    const disabled = descriptions();
    result.toggle.readOff = await invoke("read", { path: "octo://docs/d_toggle" }, "toggle-read-off");
    result.toggle.writeOff = await invoke("write", { path: "octo://docs/d_toggle", content: "Disabled bypass" }, "toggle-write-off");
    result.toggle.editOff = await invoke("edit", { input: patch(header(result.toggle.before.text), 1, "Disabled edit bypass") }, "toggle-edit-off");
    result.toggle.localOff = await invoke("read", { path: cwd + "/ordinary.md" }, "toggle-local-off");
    octoSetting.set(settings, true);
    result.toggle.readOn = await invoke("read", { path: "octo://docs/d_toggle" }, "toggle-read-on");
    const restored = descriptions();
    result.guidance = Object.fromEntries(Object.entries(enabled).map(([name, text]) => [name, {
      nativePreserved: text.startsWith(disabled[name]) && !disabled[name].includes("octo://"),
      hint: text.slice(disabled[name].length),
      restored: restored[name] === text,
    }]));
  }



  console.log("OCTO_NATIVE_HOST_RESULT " + JSON.stringify(result));
} finally {
  for (const current of sessions.reverse()) await current.dispose();
}
`;

  try {
    const loginEnv: Record<string, string | undefined> = {
      ...process.env,
      HOME: home,
      OCTO_CONFIG_DIR: join(home, ".octo-cli"),
      OCTO_API_BASE_URL: `http://127.0.0.1:${gateway.server.port}`,
      OCTO_CREDENTIAL_MODE: "",
    };
    delete loginEnv.OCTO_TOKEN;
    delete loginEnv.OCTO_BOT_TOKEN;
    delete loginEnv.OCTO_BOT_ID;
    delete loginEnv.OCTO_TASK_TOKEN;
    for (const [profile, bot, token] of [
      ["profile-a", "ob_profile_a", "bf_native_profile_a_fixture"],
      ["profile-b", "ob_profile_b", "bf_native_profile_b_fixture"],
    ]) {
      const login = Bun.spawn(
        ["octo-cli", "auth", "login", "--profile", profile, "--bot-id", bot, "--with-token"],
        { env: loginEnv, stdin: "pipe", stdout: "ignore", stderr: "ignore" },
      );
      login.stdin.write(`${token}\n`);
      login.stdin.end();
      expect(await login.exited).toBe(0);
    }
    const child = Bun.spawn([process.execPath, "-e", hostProgram], {
      cwd,
      env: {
        ...process.env,
        HOME: home,
        OCTO_CONFIG_DIR: join(home, ".octo-cli"),
        PI_EDIT_VARIANT: "hashline",
        PI_STRICT_EDIT_MODE: "1",
        OCTO_NATIVE_CWD: cwd,
        OCTO_NATIVE_GATEWAY: `http://127.0.0.1:${gateway.server.port}`,
        OCTO_NATIVE_PLUGIN: pluginPath,
        OCTO_TOKEN: "bf_native_test_fixture",
        OCTO_CREDENTIAL_MODE: "",
        OCTO_API_BASE_URL: `http://127.0.0.1:${gateway.server.port}`,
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
    const resultLine = stdout.split(/\r?\n/).find(line => line.startsWith("OCTO_NATIVE_HOST_RESULT "));
    expect(resultLine, stdout).toBeDefined();
    const result = JSON.parse(resultLine!.slice("OCTO_NATIVE_HOST_RESULT ".length));
    expect(result.octo.list.isError).toBe(false);
    expect(result.octo.list.text).toContain("Document 1");
    expect(result.octo.list.text).toContain("Document 101");
    expect(result.octo.listWithoutSlash.isError).toBe(false);
    expect(result.octo.listWithoutSlash.text).toContain("Document 101");
    for (const schema of result.octo.schemas) {
      expect(schema.isError).toBe(false);
      const parsed = JSON.parse(schema.text);
      expect(parsed.operations).toEqual(expect.arrayContaining([expect.objectContaining({
        fields: expect.anything(), example: expect.anything(), effects: expect.anything(),
      })]));
      expect(schema.text).toContain("?profile=offline-schema");
    }
    expect(result.octo.schemaWrite.isError).toBe(true);
    expect(result.drive.spaces.isError).toBe(false);
    expect(result.drive.spaces.text).toContain("Fixture space");
    expect(result.drive.spaceList.isError).toBe(false);
    expect(result.drive.spaceList.text).toContain("Fixture space");
    expect(result.drive.spaceListSlash.isError).toBe(false);
    expect(result.drive.spaceListSlash.text).toContain("Fixture space");
    expect(result.drive.root.isError).toBe(false);
    expect(result.drive.root.text).toContain("Fixture folder");
    expect(result.drive.folder.isError).toBe(false);
    expect(result.drive.folder.text).toContain("Nested document");
    expect(result.drive.encodedSpace.isError).toBe(false);
    expect(result.drive.encodedSpace.text).toContain("Encoded space item");
    expect(result.drive.write.isError).toBe(true);
    expect(result.drive.direct.isError).toBe(false);
    expect(result.drive.direct.text).toContain("octo://drive/spaces/shared%3Afixture/folders/9007199254740993");
    expect(result.drive.direct.text).not.toContain("octo://drive/files/2");
    expect(result.drive.nested.isError).toBe(false);
    expect(result.drive.nested.text).toContain("octo://drive/files/2");
    expect(result.drive.unseen.isError).toBe(true);
    expect(result.drive.unseen.text).toContain("octo://drive/files/2/content");

    expect(result.provenance).toEqual({
      read: { source: "builtin", builtIn: true },
      write: { source: "builtin", builtIn: true },
      edit: { source: "builtin", builtIn: true },
    });
    expect(result.editFormat).toEqual({ mode: "hashline", syntax: "lark", hasPutGrammar: true });
    expect(result.xd.listing.isError).toBe(false);
    expect(result.xd.listing.text).toContain("xd://" + result.xd.mounted[0]);
    expect(result.xd.deviceDocs.isError).toBe(false);

    expect(result.local.write.isError).toBe(false);
    expect(result.local.read.isError).toBe(false);
    expect(result.local.edit.isError).toBe(false);
    expect(await readFile(localFile, "utf8")).toBe("local first\nlocal changed\nlocal third\n");

    expect(result.octo.read.isError).toBe(false);
    expect(result.octo.readApproval).toBe("read");
    expect(result.octo.read.text).toContain("A one");
    expect(result.octo.httpsRead.isError).toBe(false);
    expect(result.octo.httpsRead.text).toContain("A one");
    expect(result.octo.mountedRead.isError).toBe(false);
    expect(result.octo.mountedRead.text).toContain(result.octo.path);
    expect(result.octo.mountedRead.text).toContain("A one");
    expect(result.octo.duplicateSpace.isError).toBe(true);
    expect(result.octo.httpsAfterEdit.isError).toBe(false);
    expect(result.octo.httpsAfterEdit.text).toContain("A changed");
    expect(result.octo.read.text).toContain(result.octo.path);
    expect(result.octo.editApproval).toBe("write");
    expect(result.octo.edit.isError).toBe(false);
    expect(result.octo.edit.text).toContain(result.octo.path);
    expect(result.octo.edit.text).toContain('"verify":"' + result.octo.path + '"');
    expect(result.octo.writeApproval).toBe("write");
    expect(result.octo.write.isError).toBe(false);
    expect(result.octo.write.text).toContain("octo://docs/d_write");
    expect(result.octo.write.text).toContain('"verify":"octo://docs/d_write"');
    expect(result.help.index.isError).toBe(false);
    for (const [name, topic] of Object.entries({
      read: "octo://_help", write: "/messages", edit: "hashline", glob: "octo://im/groups/*",
      grep: "regex", find: "grep_keywords",
    })) {
      const guide = result.guidance[name];
      expect(guide.nativePreserved, name).toBe(true);
      expect(guide.hint, name).toContain(topic);
      expect(guide.hint.match(/Octo:/g), name).toHaveLength(1);
      expect(guide.restored, name).toBe(true);
    }
    for (const [name, topic] of Object.entries({
      docs: "sheets", html: "parent_id", drive: "_actions/download", loop: "assignee_octo_uid", im: "messages",
    })) {
      const uri = `octo://${name}/_help`;
      expect(result.help.index.text).toContain(uri);
      expect(result.help.guides[name].isError).toBe(false);
      expect(result.help.guides[name].text).toContain(uri);
      expect(result.help.guides[name].text).toContain(topic);
      expect(result.help.deprecated[name].isError).toBe(true);
    }
    expect(result.help.nested.isError).toBe(true);
    expect(result.help.profile.isError).toBe(true);
    expect(result.help.write.isError).toBe(true);
    expect(result.profile.read.isError).toBe(false);
    expect(result.profile.read.text).toContain(result.profile.path);
    expect(result.profile.readHeader).toContain("?profile=profile-a");
    expect(result.profile.crossEdit.isError).toBe(true);
    expect(result.profile.edit.isError).toBe(false);
    expect(result.profile.edit.text).toContain("?profile=profile-a");
    expect(result.profile.write.isError).toBe(false);
    expect(result.profile.write.text).toContain(result.profile.path);
    expect(result.configuredProfile.entry).not.toBeNull();
    expect(result.configuredProfile.read.isError).toBe(false);
    expect(result.configuredProfile.edit.isError).toBe(false);
    expect(result.configuredProfile.grep.isError).toBe(false);
    expect(result.configuredProfile.grep.text).toContain("Profile B edited");
    expect(result.configuredProfile.explicitGrep.isError).toBe(false);
    expect(result.configuredProfile.explicitGrep.text).toContain("Profile A direct write");
    for (const glob of [result.configuredProfile.glob, result.configuredProfile.explicitGlob]) {
      expect(glob.isError).toBe(false);
      expect(glob.text).toContain("d_list_1");
      expect(glob.text).toContain("d_list_101");
    }
    expect(gateway.profileListRequests).toContain("profile-b GET /v1/bot/docs");
    expect(gateway.profileListRequests).toContain("profile-a GET /v1/bot/docs");
    expect(result.configuredProfile.explicit.text).toContain("Profile A direct write");
    expect(result.configuredProfile.missing.isError).toBe(true);
    expect(result.configuredProfile.missing.text).toContain("?profile=");
    expect(result.configuredProfile.missing.text).toContain("octo.profile");
    expect(result.configuredProfile.forbidden.isError).toBe(true);
    expect(result.configuredProfile.forbidden.text).toContain("?profile=");
    expect(result.configuredProfile.forbidden.text).toContain("octo.profile");
    expect(result.legacy.read.isError).toBe(true);
    expect(result.legacy.read.text).toMatch(/octo:\/\/d_legacy|unsupported|not supported|invalid/i);
    expect(result.legacy.write.isError).toBe(true);
    expect(result.legacy.write.text).toMatch(/octo:\/\/d_legacy|octo:\/\/docs|unsupported|invalid/i);
    expect(result.legacy.edit.isError).toBe(true);
    expect(result.legacy.edit.text).toMatch(/octo:\/\/d_legacy|octo:\/\/docs|unsupported|invalid/i);
    expect(result.loop.isError).toBe(true);
    expect(gateway.docsRequests.some(request => /d_legacy|d_loop|\/docs\/loop|not-a-doc/.test(request))).toBe(false);
    expect(gateway.docsRequests.some(request => request.includes("d_octouri"))).toBe(true);
    expect(gateway.docsRequests.some(request => /\/docs\/_help|\/docs\/_help\//.test(request))).toBe(false);

    expect(result.https.read.isError).toBe(false);
    expect(result.https.read.text).toContain(result.https.path);
    expect(result.https.readApproval).toBe("read");
    expect(result.https.editApproval).toBe("write");
    expect(result.https.edit.isError).toBe(false);
    expect(result.https.edit.text).toContain(result.https.path);
    expect(result.https.write.isError).toBe(false);
    expect(result.https.write.text).toContain("https://im.deepminer.com.cn/d/d_https_write");
    expect(result.move.edit.isError).toBe(false);
    expect(await readFile(join(cwd, "move.md"), "utf8")).toBe("Local remains\n");
    expect(result.reverse.edit.isError).toBe(false);
    expect(await readFile(join(cwd, "reverse.md"), "utf8")).toBe("Remote moved\n");
    expect(result.plan.write.isError).toBe(true);
    expect(result.plan.write.text).toMatch(/plan mode/i);
    expect(result.plan.edit.isError).toBe(true);
    expect(result.plan.edit.text).toMatch(/plan mode/i);
    expect(result.conflict.edit.isError).toBe(true);
    expect(result.conflict.edit.text).toMatch(/stale|version|base_version/i);
    expect(result.crossSession.edit.isError).toBe(true);
    expect(result.crossSession.edit.text).toMatch(/snapshot|read/i);
    expect(result.cancel.isError).toBe(true);
    expect(gateway.documents.get("d_cancel")?.blocks).toEqual(["Cancel original"]);
    expect(gateway.patches.some(patch => patch.id === "d_cancel")).toBe(false);
    expect(result.reset.isError).toBe(true);
    expect(gateway.documents.get("d_reset")?.blocks).toEqual(["Reset original"]);
    expect(gateway.patches.some(patch => patch.id === "d_reset")).toBe(false);
    expect(result.unseen.read.text).not.toContain("Seven");
    expect(result.unseen.edit.isError).toBe(true);
    expect(result.unseen.edit.text).toMatch(/seen|read/i);
    expect(result.denied.isError).toBe(true);
    expect(result.denied.text).toMatch(/denied|deny|approval/i);
    expect(result.deviceOnly.write.isError).toBe(true);
    expect(result.deviceOnly.writeBuiltin).toBe(true);
    expect(result.toggle.entry).toMatchObject({ type: "boolean", ui: { tab: "tools", group: "Available Tools", label: "Octo" } });
    expect(result.toggle.readOff.isError).toBe(true);
    expect(result.toggle.writeOff.isError).toBe(true);
    expect(result.toggle.editOff.isError).toBe(true);
    expect(result.toggle.localOff.isError).toBe(false);
    expect(result.toggle.readOn.isError).toBe(false);
    expect(gateway.documents.get("d_toggle")?.blocks).toEqual(["Toggle original"]);



    expect(gateway.documents.get("d_octouri")?.blocks).toEqual(["A one", "A changed", "A three"]);
    expect(gateway.documents.get("d_https")?.blocks).toEqual(["H one", "H changed", "H three"]);
    expect(gateway.documents.get("d_write")?.blocks).toEqual(["Whole replacement", "Keep me"]);
    expect(gateway.documents.get("d_https_write")?.blocks).toEqual(["Updated HTTPS"]);
    expect(gateway.documents.get("d_move")?.blocks).toEqual(["Moved line"]);
    expect(gateway.documents.get("d_reverse")?.blocks).toEqual(["Remote remains"]);
    expect(gateway.documents.get("d_plan_write")?.blocks).toEqual(["Plan write original"]);
    expect(gateway.documents.get("d_plan_edit")?.blocks).toEqual(["Plan edit original"]);
    expect(gateway.documents.get("d_conflict")?.blocks).toEqual(["Remote changed", "Untouched"]);
    expect(gateway.documents.get("d_cross")?.blocks).toEqual(["Cross visible", "Cross hidden"]);
    expect(gateway.documents.get("d_unseen")?.blocks).toEqual(["One", "Two", "Three", "Four", "Five", "Six", "Seven", "Eight"]);
    expect(gateway.documents.get("d_device")?.blocks).toEqual(["Device original"]);
    expect(gateway.documents.get("d_denied")?.blocks).toEqual(["Denied"]);
    expect(gateway.patches.some(patch => patch.id === "d_plan_write" || patch.id === "d_plan_edit")).toBe(false);
    expect(gateway.patches.some(patch => patch.id === "d_conflict" && patch.ifMatch === "v1")).toBe(true);
    expect(gateway.patches.some(patch => patch.id === "d_cross")).toBe(false);
    expect(gateway.patches.some(patch => patch.id === "d_device")).toBe(false);
    expect(gateway.patches.some(patch => patch.id === "d_denied")).toBe(false);
    expect(gateway.profileDocuments.get("profile-a")?.get("d_profile_native")?.blocks).toEqual(["Profile A direct write"]);
    expect(gateway.profileDocuments.get("profile-b")?.get("d_profile_native")?.blocks).toEqual(["Profile B edited"]);
    expect(gateway.profileRequests.some(request => request === "profile-a GET /v1/bot/docs/d_profile_native")).toBe(true);
    expect(gateway.profileRequests.some(request => request === "profile-a PATCH /v1/bot/docs/d_profile_native/content")).toBe(true);
    expect(gateway.profileRequests.filter(request => request === "profile-b PATCH /v1/bot/docs/d_profile_native/content")).toHaveLength(1);

    expect(gateway.unexpected).toEqual([]);
  } finally {
    gateway.server.stop();
    await Promise.all([
      rm(cwd, { recursive: true, force: true }),
      rm(home, { recursive: true, force: true }),
    ]);
  }
}, 60_000);
