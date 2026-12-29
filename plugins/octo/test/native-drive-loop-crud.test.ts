import { expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const tokenA = "bf_drive_loop_fixture_a";
const tokenB = "bf_drive_loop_fixture_b";
const botId = "ob_drive_loop_fixture";
const profile = "drive-loop-crud-integration";
const workspaceId = "11111111-1111-4111-8111-111111111111";
const taskId = "22222222-2222-4222-8222-222222222222";
const createdTaskId = "77777777-7777-4777-8777-777777777777";
const secondTaskId = "77777777-7777-4777-8777-777777777778";
const driveFileId = "18446744073709551615";
const targetParentId = "18446744073709551614";

type GatewayCall = {
  method: string;
  path: string;
  authorization: string | null;
  workspaceId: string | null;
  body?: Record<string, unknown>;
};

test("real OMP routes Drive MV and Loop task CRUD without approval while preserving concurrency guards", async () => {
  const calls: GatewayCall[] = [];
  let gatewayUrl = "";
  let sourceText = "Drive blob body remains read-only\nsecond line\n";
  const uploads = new Map<string, { name: string; text?: string; confirmed?: boolean }>();
  const oldShare = { id: "original-share", drive_file_id: driveFileId, permission: "view" };
  let driveNode: Record<string, unknown> = {
    file_id: driveFileId,
    name: "source.md",
    space_id: "drive-space-a",
    parent_id: "17",
    type: "blob",
    mime_type: "text/markdown",
  };
  const tasks = new Map<string, Record<string, unknown>>([
    [taskId, {
      task_id: taskId,
      workspace_id: workspaceId,
      title: "Task A",
      description: "Preserve this description",
      status: "todo",
      priority: "medium",
    }],
  ]);
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(request) {
      const url = new URL(request.url);
      if (url.pathname === "/__stats" && request.method === "GET") {
        return Response.json({
          driveMutations: calls.filter((call) => call.method === "POST" && (call.path.endsWith("/move") || call.path.endsWith("/rename"))).length,
          taskCreates: calls.filter((call) => call.method === "POST" && call.path === "/fleet/api/v1/tasks").length,
          taskUpdates: calls.filter((call) => call.method === "PATCH" && /^\/fleet\/api\/v1\/tasks\//.test(call.path)).length,
        });
      }
      if (url.pathname === "/__set-drive-text" && request.method === "POST") {
        sourceText = (await request.json() as { text: string }).text;
        return Response.json({ ok: true });
      }
      if (url.pathname === "/__set-drive-node" && request.method === "POST") {
        const update = await request.json() as Record<string, unknown>;
        driveNode = { ...driveNode, ...update };
        return Response.json({ ok: true });
      }
      if (url.pathname === "/__set-task" && request.method === "POST") {
        const update = await request.json() as Record<string, unknown>;
        const id = String(update.task_id ?? taskId);
        const current = tasks.get(id);
        if (!current) return Response.json({ error: "task not found" }, { status: 404 });
        const changed = { ...current, ...update };
        tasks.set(id, changed);
        return Response.json({ data: changed });
      }
      if (url.pathname === "/__state" && request.method === "GET") {
        return Response.json({ driveNode, tasks: Object.fromEntries(tasks) });
      }

      const authorization = request.headers.get("authorization");
      if (url.pathname === "/signed-content" && request.method === "GET") {
        calls.push({ method: request.method, path: url.pathname, authorization, workspaceId: request.headers.get("x-workspace-id") });
        return new Response(sourceText, { headers: { "content-type": "text/markdown; charset=utf-8" } });
      }
      const signed = url.pathname.match(/^\/signed-copy\/(\d+)$/);
      if (signed) {
        const copy = uploads.get(signed[1]!);
        if (!copy || authorization) return new Response(null, { status: 403 });
        if (request.method === "PUT") copy.text = await request.text();
        return new Response(request.method === "GET" ? copy.text : null);
      }
      if (authorization !== `Bearer ${tokenA}` && authorization !== `Bearer ${tokenB}`) {
        return Response.json({ error: { code: "unauthorized", message: "fixture rejected credentials" } }, { status: 401 });
      }

      let body: Record<string, unknown> | undefined;
      let rawBody = "";
      if (request.method === "POST" || request.method === "PATCH") {
        rawBody = await request.text();
        const value: unknown = rawBody ? JSON.parse(rawBody) : {};
        if (value === null || typeof value !== "object" || Array.isArray(value)) {
          return Response.json({ error: { code: "invalid_body", message: "expected an object" } }, { status: 400 });
        }
        body = value as Record<string, unknown>;
      }
      const workspaceHeader = request.headers.get("x-workspace-id");
      calls.push({ method: request.method, path: url.pathname, authorization, workspaceId: workspaceHeader, ...(body ? { body } : {}) });

      const drivePath = `/v1/bot/drive/files/${driveFileId}`;
      if (request.method === "GET" && url.pathname === "/v1/bot/drive/shares") {
        return Response.json({ shares: [oldShare] });
      }
      if (request.method === "POST" && url.pathname === "/v1/bot/drive/files/prepare-upload") {
        const id = String(901 + uploads.size);
        uploads.set(id, { name: String(body?.name) });
        return Response.json({ file_id: id, upload_mode: "single", upload_url: `${gatewayUrl}/signed-copy/${id}`, content_type: "text/markdown" });
      }
      const copyPath = url.pathname.match(/^\/v1\/bot\/drive\/files\/(\d+)(?:\/(confirm-upload|download))?$/);
      const id = copyPath?.[1];
      const copy = id && uploads.get(id);
      if (copy) {
        if (request.method === "POST" && copyPath?.[2] === "confirm-upload") {
          copy.confirmed = true;
          if (copy.name === "lost.md") return Response.json({ error: "lost receipt" }, { status: 503 });
        }
        if (!copy.confirmed) return new Response(null, { status: 404 });
        if (copyPath?.[2] === "download") return Response.json({ url: `${gatewayUrl}/signed-copy/${id}` });
        return Response.json({ id, name: copy.name, space_id: "drive-space-a", parent_id: "17", type: "blob", mime_type: "text/markdown" });
      }
      if (request.method === "GET" && url.pathname === drivePath) return Response.json(driveNode);
      if (request.method === "GET" && url.pathname === `${drivePath}/download`) {
        return Response.json({ url: `${gatewayUrl}/signed-content` });
      }
      if (request.method === "POST" && url.pathname === `${drivePath}/move`) {
        const parent = rawBody.match(/"parent_id"\s*:\s*"?(\d+)"?/)?.[1];
        const space = body?.target_space_id;
        driveNode = {
          ...driveNode,
          ...(parent !== undefined ? { parent_id: String(parent) } : {}),
          ...(space !== undefined ? { space_id: String(space) } : {}),
        };
        return Response.json(driveNode);
      }
      if (request.method === "POST" && url.pathname === `${drivePath}/rename`) {
        if (typeof body?.name === "string") driveNode = { ...driveNode, name: body.name };
        return Response.json(driveNode);
      }

      if (request.method === "GET" && url.pathname === "/fleet/api/v1/workspaces") {
        return Response.json({
          data: [{
            workspace_id: workspaceId,
            name: "Native CRUD fixture workspace",
            slug: "native-crud-fixture",
            description: "Loopback gateway fixture",
            context: null,
            settings: {},
            repos: [],
            issue_prefix: "NATIVE",
            avatar_url: null,
            created_at: "2026-11-11T00:00:00Z",
            updated_at: "2026-11-11T00:00:00Z",
          }],
          pagination: { page: 1, page_size: 20, total: 1 },
        });
      }
      if (request.method === "GET" && url.pathname === "/fleet/api/v1/tasks") {
        if (workspaceHeader?.toLowerCase() !== workspaceId) return Response.json({ error: "wrong workspace scope" }, { status: 403 });
        const data = [...tasks.values()].filter((task) => task.workspace_id === workspaceId);
        return Response.json({ data, pagination: { page: 1, page_size: 20, total: data.length } });
      }
      const taskRoute = url.pathname.match(/^\/fleet\/api\/v1\/tasks\/([^/]+)$/);
      if (request.method === "GET" && taskRoute) {
        const task = tasks.get(taskRoute[1]!);
        if (workspaceHeader?.toLowerCase() !== workspaceId || !task) return Response.json({ error: "task not found" }, { status: 404 });
        return Response.json({ data: task });
      }
      if (request.method === "POST" && url.pathname === "/fleet/api/v1/tasks") {
        if (workspaceHeader?.toLowerCase() !== workspaceId) return Response.json({ error: "wrong workspace scope" }, { status: 403 });
        const id = tasks.has(createdTaskId) ? secondTaskId : createdTaskId;
        const created = { ...body, task_id: id, workspace_id: workspaceId };
        tasks.set(id, created);
        return Response.json({ data: created }, { status: 201 });
      }
      if (request.method === "PATCH" && taskRoute) {
        const current = tasks.get(taskRoute[1]!);
        if (workspaceHeader?.toLowerCase() !== workspaceId || !current) return Response.json({ error: "task not found" }, { status: 404 });
        const updated = { ...current, ...body };
        tasks.set(taskRoute[1]!, updated);
        return Response.json({ data: updated });
      }
      return Response.json({ error: { code: "not_found", message: `unexpected ${request.method} ${url.pathname}` } }, { status: 404 });
    },
  });
  gatewayUrl = `http://127.0.0.1:${server.port}`;

  const cwd = await mkdtemp(join(tmpdir(), "omp-octo-drive-loop-host-"));
  const home = await mkdtemp(join(tmpdir(), "omp-octo-drive-loop-profile-"));
  const env: Record<string, string | undefined> = {
    ...process.env,
    HOME: home,
    XDG_CONFIG_HOME: join(home, "config"),
    XDG_DATA_HOME: join(home, "data"),
    OCTO_API_BASE_URL: gatewayUrl,
    CRUD_CWD: cwd,
    CRUD_GATEWAY: gatewayUrl,
    CRUD_PLUGIN: resolve(import.meta.dir, "../src/index.ts"),
    CRUD_SDK: resolve(import.meta.dir, "../node_modules/@oh-my-pi/pi-coding-agent/src/index.ts"),
    CRUD_RUNTIME: resolve(import.meta.dir, "../node_modules/@oh-my-pi/pi-coding-agent/src/modes/runtime-init.ts"),
  };
  for (const key of ["OCTO_CONFIG_DIR", "OCTO_TOKEN", "OCTO_BOT_TOKEN", "OCTO_BOT_ID", "OCTO_TASK_TOKEN", "OCTO_CREDENTIAL_MODE"]) delete env[key];

  try {
    const login = Bun.spawn(
      ["octo-cli", "auth", "login", "--profile", profile, "--bot-id", botId, "--api-base-url", gatewayUrl, "--with-token"],
      { env, stdin: "pipe", stdout: "pipe", stderr: "pipe" },
    );
    login.stdin.write(`${tokenA}\n`);
    login.stdin.end();
    const [loginStdout, loginStderr, loginExitCode] = await Promise.all([
      new Response(login.stdout).text(),
      new Response(login.stderr).text(),
      login.exited,
    ]);
    expect({ loginExitCode, loginStdout, loginStderr }).toMatchObject({ loginExitCode: 0 });

    const hostProgram = `
import * as sdk from ${JSON.stringify(env.CRUD_SDK)};
import * as runtime from ${JSON.stringify(env.CRUD_RUNTIME)};
const { AgentRegistry, Settings, SessionManager, createAgentSession } = sdk;
// Load the plugin before Settings.isolated validates its plugin-specific setting.
import ${JSON.stringify(env.CRUD_PLUGIN)};
const gateway = process.env.CRUD_GATEWAY;
const realFetch = globalThis.fetch;
globalThis.fetch = (input, init) => {
  const address = typeof input === "string" || input instanceof URL ? input : input.url;
  const url = new URL(address);
  if (!new Set(["127.0.0.1", "::1", "localhost"]).has(url.hostname)) throw new Error("Drive/Loop integration blocked non-loopback request to " + url.origin);
  return realFetch(input, init);
};
const sessions = [];
const prompts = [];
const pendingGates = new Map();
globalThis.__octoDriveLoopGates = pendingGates;
await Bun.write(process.env.CRUD_CWD + "/gate.ts", 'export default function(pi) { pi.on("tool_call", async event => { const gate = globalThis.__octoDriveLoopGates.get(event.toolCallId); if (gate) { gate.started.resolve(); await gate.release.promise; } }); }');
function gate(callId) {
  const pending = { started: Promise.withResolvers(), release: Promise.withResolvers() };
  pendingGates.set(callId, pending);
  return pending;
}
async function waitForGate(pending, operation, label) {
  const outcome = await Promise.race([
    pending.started.promise.then(() => ({ kind: "gate" })),
    operation.then(result => ({ kind: "completed", result })),
  ]);
  if (outcome.kind !== "gate") throw new Error(label + " completed before the tool-call gate: " + JSON.stringify(outcome.result));
}
async function openSession(name) {
  const settings = Settings.isolated({
    "edit.enforceSeenLines": false,
    "tools.approvalMode": "always-ask",
    "tools.approval": {},
    "tools.xdev": true,
    "edit.mode": "hashline",
    "plan.enabled": true,
    "octo.profile": ${JSON.stringify(profile)},
  });
  const created = await createAgentSession({
    cwd: process.env.CRUD_CWD,
    agentDir: process.env.CRUD_CWD + "/.agent-" + name,
    sessionManager: SessionManager.inMemory(process.env.CRUD_CWD),
    settings,
    additionalExtensionPaths: [process.env.CRUD_PLUGIN, process.env.CRUD_CWD + "/gate.ts"],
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
    toolNames: ["read", "write", "edit"],
    agentRegistry: new AgentRegistry(),
  });
  const session = created.session;
  sessions.push(session);
  await runtime.initializeExtensions(session, {
    mode: "rpc",
    uiContext: {
      select: async () => undefined,
      setWidget: () => {},
      approve: async prompt => {
        prompts.push({ session: name, full: prompt.full });
        return "once";
      },
    },
    reportSendError: (_action, error) => console.error(error.message),
    reportRuntimeError: error => console.error(error.error),
  });
  await session.runToolRegistryMutation(async () => {});
  return { session };
}
function flatten(result) {
  if (!result) return { isError: true, text: "tool result missing" };
  return { isError: result.isError === true, text: (result.content || []).filter(block => typeof block.text === "string").map(block => block.text).join("\\n") };
}
async function invoke(target, name, args, callId) {
  const tool = target.session.getToolByName(name);
  if (!tool || typeof tool.execute !== "function") return { isError: true, text: name + " is not registered" };
  try { return flatten(await tool.execute(callId, args, undefined, undefined)); }
  catch (error) { return { isError: true, text: error instanceof Error ? error.message : String(error) }; }
}
async function control(path, body) {
  const response = await fetch(gateway + path, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
  if (!response.ok) throw new Error("Fixture control failed: " + path + " " + response.status);
  return response.json();
}
async function stats() { return (await (await fetch(gateway + "/__stats")).json()); }
async function relogin(token) {
  const child = Bun.spawn(["octo-cli", "auth", "login", "--profile", ${JSON.stringify(profile)}, "--bot-id", ${JSON.stringify(botId)}, "--api-base-url", gateway, "--with-token"], { env: process.env, stdin: "pipe", stdout: "pipe", stderr: "pipe" });
  child.stdin.write(token + "\\n"); child.stdin.end();
  const [stdout, stderr, exitCode] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
  if (exitCode !== 0) throw new Error("Temporary profile update failed: " + stdout + stderr);
}
function movePatch(source, target) { return ["*** Begin Patch", "*** Update File: " + source, "*** Move to: " + target, "*** End Patch"].join("\\n"); }
function deletePatch(source) { return ["*** Begin Patch", "*** Delete File: " + source, "*** End Patch"].join("\\n"); }
try {
  const primary = await openSession("primary");
  const secondary = await openSession("secondary");
  const source = "octo://drive/files/${driveFileId}";
  const target = "octo://drive/spaces/drive-space-b/folders/${targetParentId}/files/renamed%20name.md";
  const driveRead = await invoke(primary, "read", { path: source }, "drive-read-primary");
  if (driveRead.isError) throw new Error("Drive read failed: " + driveRead.text);
  if (prompts.length) throw new Error("Unexpected approval for Drive metadata read");
  const suffix = "?profile=${profile}";
  const save = (name, callId) => invoke(primary, "write", { path: source + "/_actions/save-as" + suffix, content: JSON.stringify({ name, content: "另存为\\nnew body" }) }, callId);
  const noContent = await save("missing.md", "missing-save");
  const partial = await invoke(primary, "read", { path: source + "/content:1" + suffix }, "partial-content");
  const afterPartial = await save("partial.md", "partial-save");
  const driveContent = await invoke(primary, "read", { path: source + "/content" + suffix }, "drive-content-primary");
  const shares = source + "/shares" + suffix;
  const oldShares = await invoke(primary, "read", { path: shares }, "original-shares");
  const savePromptsBefore = prompts.length;
  const saved = await save("copy.md", "drive-save-as");
  if (saved.isError) throw new Error("Drive save-as failed: " + saved.text);
  const saveApprovals = prompts.length - savePromptsBefore;
  const { verify: uri, original: originalUri } = JSON.parse(saved.text).links;
  const newRead = await invoke(primary, "read", { path: uri }, "new-content");
  const originalRead = await invoke(primary, "read", { path: originalUri }, "original-content");
  const sharesAfter = await invoke(primary, "read", { path: shares }, "shares-after");
  const lost = await save("lost.md", "drive-lost-save");
  await invoke(primary, "read", { path: originalUri }, "baseline-before-race");
  const saveGate = gate("drive-save-race");
  const pendingSave = save("stale.md", "drive-save-race");
  await waitForGate(saveGate, pendingSave, "Drive save-as");
  await control("/__set-drive-text", { text: "concurrent edit" });
  const concurrentRead = await invoke(primary, "read", { path: originalUri }, "concurrent-read");
  saveGate.release.resolve();
  const staleSave = await pendingSave;
  await control("/__set-drive-node", { parent_id: "21" });
  const movedSave = await save("moved.md", "drive-save-moved");
  await control("/__set-drive-node", { parent_id: "17" });
  prompts.length = 0;
  const crossSessionMove = await invoke(secondary, "edit", { input: movePatch(source, target) }, "drive-cross-session-move");
  const beforeIdentity = await stats();
  const driveGate = gate("drive-identity-race");
  const pendingDriveMove = invoke(primary, "edit", { input: movePatch(source, target) }, "drive-identity-race");
  await waitForGate(driveGate, pendingDriveMove, "Drive MV");
  await relogin(${JSON.stringify(tokenB)});
  driveGate.release.resolve();
  const identityRejectedMove = await pendingDriveMove;
  const afterIdentity = await stats();
  const driveReadAfterIdentity = await invoke(primary, "read", { path: source }, "drive-read-after-identity");
  const successfulMove = await invoke(primary, "edit", { input: movePatch(source, target) }, "drive-successful-move");
  const driveVerified = await invoke(primary, "read", { path: source }, "drive-verify-move");
  const nodeAfterMove = await (await fetch(gateway + "/__state")).json();
  const blobWrite = await invoke(primary, "write", { path: source + "/content", content: "not allowed" }, "drive-blob-write");
  const blobEdit = await invoke(primary, "edit", { input: ["*** Begin Patch", "*** Update File: " + source + "/content", "*** End Patch"].join("\\n") }, "drive-blob-edit");
  const deletion = await invoke(primary, "edit", { input: deletePatch(source) }, "drive-delete");

  const taskPath = "octo://loop/workspaces/${workspaceId}/tasks/${taskId}";
  const taskReadA = await invoke(primary, "read", { path: taskPath }, "task-read-a");
  const taskList = "octo://loop/workspaces/${workspaceId}/tasks";
  const promptsBeforeCreate = prompts.length;
  const taskCreate = await invoke(primary, "write", { path: taskList, content: JSON.stringify({ title: "Created task", description: "Must survive partial update" }) }, "task-create");
  const taskCreateSlash = await invoke(primary, "write", { path: taskList + "/", content: '{"title":"Second task"}' }, "task-create-slash");
  const createPrompts = prompts.length - promptsBeforeCreate;
  const createdTaskPath = "octo://loop/workspaces/${workspaceId}/tasks/${createdTaskId}";
  const createdTaskRead = await invoke(primary, "read", { path: createdTaskPath }, "created-task-read");
  const taskUpdate = await invoke(primary, "write", { path: createdTaskPath, content: JSON.stringify({ title: "Updated task" }) }, "task-partial-update");
  const updatedTaskRead = await invoke(primary, "read", { path: createdTaskPath }, "updated-task-read");

  const staleGate = gate("task-stale-update");
  const pendingStaleUpdate = invoke(primary, "write", { path: taskPath, content: JSON.stringify({ title: "Must not overwrite B" }) }, "task-stale-update");
  await waitForGate(staleGate, pendingStaleUpdate, "Loop task update");
  await control("/__set-task", { task_id: ${JSON.stringify(taskId)}, title: "Remote B" });
  const sameSessionReadB = await invoke(primary, "read", { path: taskPath }, "task-read-b-during-pending-update");
  staleGate.release.resolve();
  const staleTaskUpdate = await pendingStaleUpdate;
  const finalTaskState = await (await fetch(gateway + "/__state")).json();
  const finalStats = await stats();
  console.log(JSON.stringify({
    noContent, partial, afterPartial, saveApprovals, uri, originalUri, newRead, originalRead, oldShares, sharesAfter, lost, concurrentRead, staleSave, movedSave,
    driveRead, driveContent, crossSessionMove, beforeIdentity, identityRejectedMove, afterIdentity,
    driveReadAfterIdentity, successfulMove, driveVerified, nodeAfterMove, blobWrite, blobEdit, deletion,
    taskReadA, taskCreate, taskCreateSlash, createPrompts, createdTaskRead, taskUpdate, updatedTaskRead, sameSessionReadB,
    staleTaskUpdate, finalTaskState, finalStats, prompts,
  }));
} finally {
  for (const session of sessions.reverse()) await session.dispose();
}
`;

    const child = Bun.spawn([process.execPath, "-e", hostProgram], { env, stdout: "pipe", stderr: "pipe" });
    const [stdout, stderr, exitCode] = await Promise.all([
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
      child.exited,
    ]);
    expect({ exitCode, stderr }).toMatchObject({ exitCode: 0, stderr: "" });
    const result: unknown = JSON.parse(stdout.trim());
    expect(result).toMatchObject({
      noContent: { isError: true },
      partial: { isError: false, text: expect.stringContaining("Drive blob body remains read-only") },
      afterPartial: { isError: true },
      saveApprovals: 1,
      uri: `octo://drive/files/901/content?profile=${profile}`,
      originalUri: `octo://drive/files/${driveFileId}/content?profile=${profile}`,
      oldShares: { isError: false, text: expect.stringContaining(oldShare.id) },
      sharesAfter: { isError: false, text: expect.stringContaining(oldShare.id) },
      newRead: { isError: false, text: expect.stringContaining("new body") },
      originalRead: { isError: false, text: expect.stringContaining("Drive blob body remains read-only") },
      lost: { isError: true, text: expect.stringMatching(/unknown.*do not retry/is) },
      concurrentRead: { isError: false, text: expect.stringContaining("concurrent edit") },
      staleSave: { isError: true, text: expect.stringMatching(/changed|stale/i) },
      movedSave: { isError: true, text: expect.stringMatching(/changed|stale/i) },
      driveRead: { isError: false },
      driveContent: { isError: false, text: expect.stringContaining("Drive blob body remains read-only") },
      crossSessionMove: { isError: true },
      beforeIdentity: { driveMutations: 0 },
      identityRejectedMove: { isError: true },
      afterIdentity: { driveMutations: 0 },
      driveReadAfterIdentity: { isError: false },
      successfulMove: { isError: false },
      driveVerified: { isError: false },
      blobWrite: { isError: true },
      blobEdit: { isError: true },
      deletion: { isError: true },
      taskReadA: { isError: false },
      createPrompts: 0,
      taskCreate: { isError: false },
      taskCreateSlash: { isError: false },
      createdTaskRead: { isError: false },
      taskUpdate: { isError: false },
      updatedTaskRead: { isError: false },
      sameSessionReadB: { isError: false },
      staleTaskUpdate: { isError: true },
      finalStats: { driveMutations: 2, taskCreates: 2, taskUpdates: 1 },
    });
    const record = result as {
      successfulMove: { text: string };
      updatedTaskRead: { text: string };
      sameSessionReadB: { text: string };
      finalTaskState: { driveNode: Record<string, unknown>; tasks: Record<string, Record<string, unknown>> };
      prompts: Array<{ session: string; full: string }>;
    };
    expect(record.successfulMove.text).toContain(driveFileId);
    expect(record.updatedTaskRead.text).toContain("Must survive partial update");
    expect(record.sameSessionReadB.text).toContain("Remote B");
    expect(record.finalTaskState.driveNode).toMatchObject({
      file_id: driveFileId,
      name: "renamed name.md",
      space_id: "drive-space-b",
      parent_id: targetParentId,
    });
    expect(record.finalTaskState.tasks[createdTaskId]).toMatchObject({
      title: "Updated task",
      description: "Must survive partial update",
    });
    expect(record.finalTaskState.tasks[secondTaskId]).toMatchObject({ title: "Second task" });
    expect(record.finalTaskState.tasks[taskId]).toMatchObject({ title: "Remote B" });
    expect(record.prompts).toEqual([]);
    expect([...uploads.values()]).toEqual([
      { name: "copy.md", text: "另存为\nnew body", confirmed: true },
      { name: "lost.md", text: "另存为\nnew body", confirmed: true },
    ]);
    const preparations = calls.filter(call => call.path.endsWith("/prepare-upload"));
    expect(preparations.map(call => [call.authorization, call.body?.space_id, String(call.body?.parent_id)])).toEqual([
      [`Bearer ${tokenA}`, "drive-space-a", "17"], [`Bearer ${tokenA}`, "drive-space-a", "17"],
    ]);
    expect(calls.filter(call => call.path.endsWith("/confirm-upload"))).toHaveLength(2);
    expect(calls.some(call => call.path.includes("/shares") && call.method !== "GET")).toBe(false);

    const moveCalls = calls.filter((call) => call.method === "POST" && (call.path.endsWith("/move") || call.path.endsWith("/rename")));
    expect(moveCalls.map((call) => call.path.endsWith("/move") ? "move" : "rename")).toEqual(["move", "rename"]);
    expect(moveCalls.every((call) => call.authorization === `Bearer ${tokenB}`)).toBe(true);
    const taskCreates = calls.filter((call) => call.method === "POST" && call.path === "/fleet/api/v1/tasks");
    expect(taskCreates.map(call => call.body)).toEqual([
      { title: "Created task", description: "Must survive partial update" },
      { title: "Second task" },
    ]);
    const taskUpdateCalls = calls.filter((call) => call.method === "PATCH" && call.path.startsWith("/fleet/api/v1/tasks/"));
    expect(taskUpdateCalls).toHaveLength(1);
    expect(taskUpdateCalls[0]?.body).toEqual({ title: "Updated task" });
    expect(calls.some((call) => call.method === "DELETE")).toBe(false);
    expect(calls.some((call) => call.path.endsWith("/content") && call.method !== "GET")).toBe(false);
    expect(calls.filter((call) => call.path !== "/signed-content").every((call) => call.authorization === `Bearer ${tokenA}` || call.authorization === `Bearer ${tokenB}`)).toBe(true);
  } finally {
    server.stop(true);
    await Promise.all([rm(cwd, { recursive: true, force: true }), rm(home, { recursive: true, force: true })]);
  }
}, 120_000);
