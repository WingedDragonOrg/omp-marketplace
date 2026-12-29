import { expect, test } from "bun:test";
import { chmod, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  assertLoopCredentialPinCurrent,
  captureLoopCredentialPin,
  readLoopTaskWithCredentialPin,
  runLoopCliWithCredentialPin,
  type LoopCredentialPinBinding,
} from "../src/loop-backend.ts";
import {
  commitLoopTaskMutation,
  LoopTaskMutationOutcomeUnknownError,
  prepareLoopTaskCreate,
  prepareLoopTaskUpdate,
} from "../src/loop-task-crud.ts";

const WORKSPACE_ID = "11111111-1111-4111-8111-111111111111";
const TASK_ID = "22222222-2222-4222-8222-222222222222";
const CREATED_TASK_ID = "77777777-7777-4777-8777-777777777777";
const TASK_TOKEN = "bf_loop_task_crud_fixture";

interface TaskRecord extends Record<string, unknown> {
  readonly task_id: string;
  readonly workspace_id: string;
}

function gate() {
  const started = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  return { started, release };
}

function startGateway() {
  let task: TaskRecord | undefined = {
    task_id: TASK_ID,
    workspace_id: WORKSPACE_ID,
    title: "Task A",
    description: "Preserve this field",
    status: "todo",
    priority: "medium",
  };
  let holdNextCreateResponse = false;
  let createGate = gate();
  const createRequests: Array<{ body: unknown; workspaceId: string | null }> = [];
  const updateRequests: Array<{ taskId: string; body: unknown; workspaceId: string | null }> = [];

  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(request) {
      const url = new URL(request.url);
      const workspaceId = request.headers.get("x-workspace-id");
      if (request.method === "GET" && url.pathname === "/fleet/api/v1/workspaces") {
        return Response.json({
          data: [{
            workspace_id: WORKSPACE_ID,
            name: "Task CRUD fixture workspace",
            slug: "task-crud-fixture",
            description: "Local gateway fixture",
            context: null,
            settings: {},
            repos: [],
            issue_prefix: "TASK",
            avatar_url: null,
            created_at: "2026-11-11T00:00:00Z",
            updated_at: "2026-11-11T00:00:00Z",
          }],
          pagination: { page: 1, page_size: 20, total: 1 },
        });
      }
      if (request.method === "GET" && url.pathname === "/fleet/api/v1/tasks") {
        if (workspaceId?.toLowerCase() !== WORKSPACE_ID) {
          return Response.json({ error: "wrong workspace scope" }, { status: 403 });
        }
        return Response.json({
          data: task ? [task] : [],
          pagination: { page: 1, page_size: 20, total: task ? 1 : 0 },
        });
      }
      const taskMatch = url.pathname.match(/^\/fleet\/api\/v1\/tasks\/([^/]+)$/);
      if (request.method === "GET" && taskMatch) {
        if (workspaceId?.toLowerCase() !== WORKSPACE_ID || task?.task_id !== taskMatch[1]) {
          return Response.json({ error: "task not found" }, { status: 404 });
        }
        return Response.json({ data: task });
      }
      if (request.method === "POST" && url.pathname === "/fleet/api/v1/tasks") {
        const body = await request.json();
        createRequests.push({ body, workspaceId });
        task = {
          ...(body as Record<string, unknown>),
          task_id: CREATED_TASK_ID,
          workspace_id: workspaceId ?? WORKSPACE_ID,
        };
        if (holdNextCreateResponse) {
          holdNextCreateResponse = false;
          createGate.started.resolve();
          await createGate.release.promise;
        }
        return Response.json({ data: task }, { status: 201 });
      }
      if (request.method === "PATCH" && taskMatch) {
        const body = await request.json() as Record<string, unknown>;
        updateRequests.push({ taskId: taskMatch[1]!, body, workspaceId });
        if (workspaceId?.toLowerCase() !== WORKSPACE_ID || task?.task_id !== taskMatch[1]) {
          return Response.json({ error: "task not found" }, { status: 404 });
        }
        task = { ...task, ...body };
        return Response.json({ data: task });
      }
      return Response.json({ error: `unexpected fixture request: ${request.method} ${url.pathname}` }, { status: 404 });
    },
  });

  return {
    server,
    createRequests,
    updateRequests,
    setTask(value: TaskRecord | undefined) { task = value; },
    holdCreateResponse() {
      holdNextCreateResponse = true;
      createGate = gate();
    },
    get createStarted() { return createGate.started.promise; },
    releaseCreateResponse() { createGate.release.resolve(); },
  };
}

async function makeRealCliWrapper(directory: string, realCli: string): Promise<string> {
  const wrapper = join(directory, "octo-cli");
  await writeFile(wrapper, `#!${process.execPath}
const { spawnSync } = require("node:child_process");
const { appendFileSync, readFileSync } = require("node:fs");
const args = process.argv.slice(2);
appendFileSync(process.env.OCTO_TASK_CRUD_ARGV, JSON.stringify(args) + "\\n");
const result = spawnSync(${JSON.stringify(realCli)}, args, {
  input: readFileSync(0), encoding: "utf8", env: process.env,
});
if (result.error) {
  process.stderr.write(result.error.message);
  process.exitCode = 1;
} else {
  process.stderr.write(result.stderr || "");
  process.stdout.write(result.stdout || "");
  process.exitCode = result.status ?? 1;
}
`);
  await chmod(wrapper, 0o700);
  return wrapper;
}

function readArgvLog(file: string): string[][] {
  return readFileSync(file, "utf8").trim().split("\n")
    .filter(Boolean).map((line) => JSON.parse(line) as string[]);
}

function binding(manager: object, session: object, callId: string): LoopCredentialPinBinding {
  return { manager, session, generation: 1, callId };
}

test("real octo-cli task CRUD is pinned, partial, scoped, and never retries an unknown write", async () => {
  const realCli = Bun.which("octo-cli");
  if (!realCli) throw new Error("The task CRUD contract test requires the real octo-cli binary.");
  const gateway = startGateway();
  const temp = await mkdtemp(join(tmpdir(), "omp-octo-task-crud-"));
  const wrapperDir = join(temp, "bin");
  await mkdir(wrapperDir);
  const argvLog = join(temp, "cli-argv.jsonl");
  await Bun.write(argvLog, "");
  await makeRealCliWrapper(wrapperDir, realCli);

  const savedEnv = new Map<string, string | undefined>();
  for (const key of Object.keys(process.env).filter((name) => name.startsWith("OCTO_"))) {
    savedEnv.set(key, process.env[key]);
    delete process.env[key];
  }
  for (const key of ["OCTO_CREDENTIAL_MODE", "OCTO_TASK_TOKEN", "OCTO_API_BASE_URL", "OCTO_TASK_CRUD_ARGV"]) {
    if (!savedEnv.has(key)) savedEnv.set(key, process.env[key]);
  }
  const oldPath = process.env.PATH;
  process.env.PATH = `${wrapperDir}:${oldPath ?? ""}`;
  process.env.OCTO_CREDENTIAL_MODE = "task";
  process.env.OCTO_TASK_TOKEN = TASK_TOKEN;
  process.env.OCTO_API_BASE_URL = `http://127.0.0.1:${gateway.server.port}`;
  process.env.OCTO_TASK_CRUD_ARGV = argvLog;

  const manager = {};
  const sessionA = {};
  const createBinding = binding(manager, sessionA, "create-call");
  const updateBinding = binding(manager, sessionA, "update-call");
  const staleBinding = binding(manager, sessionA, "stale-call");
  const credentialBinding = binding(manager, sessionA, "credential-change-call");
  const unknownBinding = binding(manager, sessionA, "unknown-call");

  try {
    await expect(captureLoopCredentialPin("default", createBinding)).rejects.toThrow("Explicit Octo profiles are unavailable in task credential mode");

    const createPin = await captureLoopCredentialPin(undefined, createBinding);
    expect(JSON.stringify(createPin)).not.toContain(TASK_TOKEN);
    const deadline = AbortSignal.abort(new DOMException("Search deadline", "TimeoutError"));
    await expect(assertLoopCredentialPinCurrent(createPin, createBinding, deadline))
      .rejects.toMatchObject({ name: "AbortError", certainty: "rejected" });
    const otherSessionBinding = binding(manager, {}, "create-call");
    await expect(assertLoopCredentialPinCurrent(createPin, otherSessionBinding)).rejects.toThrow("different manager, session, generation, or call");
    const otherCallBinding = binding(manager, sessionA, "different-call");
    await expect(assertLoopCredentialPinCurrent(createPin, otherCallBinding))
      .rejects.toThrow("different manager, session, generation, or call");
    const requestCountBeforeGuard = gateway.createRequests.length + gateway.updateRequests.length;
    await expect(runLoopCliWithCredentialPin(["docs", "content", "list"], undefined, createPin, createBinding))
      .rejects.toThrow("only allows Loop commands");
    expect(gateway.createRequests.length + gateway.updateRequests.length).toBe(requestCountBeforeGuard);

    const createPlan = await prepareLoopTaskCreate(
      WORKSPACE_ID,
      { title: "Created task", description: "Keep this text" },
      createPin,
      createBinding,
    );
    expect(createPlan.review.previewAvailable).toBe(false);
    expect(createPlan.review.notice).toContain("not authoritatively previewed");
    const created = await commitLoopTaskMutation(createPlan, createBinding);
    expect(created.data.task_id).toBe(CREATED_TASK_ID);
    expect(gateway.createRequests).toHaveLength(1);
    expect(gateway.createRequests[0]).toEqual({
      body: { title: "Created task", description: "Keep this text" },
      workspaceId: WORKSPACE_ID,
    });

    const updatePin = await captureLoopCredentialPin(undefined, updateBinding);
    const baseline = await readLoopTaskWithCredentialPin(WORKSPACE_ID, CREATED_TASK_ID, updatePin, updateBinding);
    const updatePlan = await prepareLoopTaskUpdate(
      WORKSPACE_ID,
      CREATED_TASK_ID,
      baseline,
      { title: "Updated task", status: "cancelled" },
      updatePin,
      updateBinding,
    );
    expect(updatePlan.review.statusMayAffectExecution).toBe(true);
    expect(updatePlan.review.cancellationMayOccur).toBe(true);
    expect(updatePlan.review.notificationsMayOccur).toBe(true);
    const updated = await commitLoopTaskMutation(updatePlan, updateBinding);
    expect(gateway.updateRequests).toHaveLength(1);
    expect(gateway.updateRequests[0]).toEqual({
      taskId: CREATED_TASK_ID,
      body: { title: "Updated task", status: "cancelled" },
      workspaceId: WORKSPACE_ID,
    });
    expect(updated.data.description).toBe("Keep this text");

    const stalePin = await captureLoopCredentialPin(undefined, staleBinding);
    const staleBaseline = await readLoopTaskWithCredentialPin(WORKSPACE_ID, CREATED_TASK_ID, stalePin, staleBinding);
    const stalePlan = await prepareLoopTaskUpdate(
      WORKSPACE_ID,
      CREATED_TASK_ID,
      staleBaseline,
      { title: "Must not overwrite B" },
      stalePin,
      staleBinding,
    );
    gateway.setTask({
      ...updated.data,
      task_id: CREATED_TASK_ID,
      workspace_id: WORKSPACE_ID,
      title: "Remote B",
    });
    const sameSessionRead = await readLoopTaskWithCredentialPin(
      WORKSPACE_ID,
      CREATED_TASK_ID,
      stalePin,
      staleBinding,
    );
    expect(sameSessionRead.data.title).toBe("Remote B");
    const updatesBeforeStale = gateway.updateRequests.length;
    await expect(commitLoopTaskMutation(stalePlan, staleBinding)).rejects.toThrow("changed since it was read");
    expect(gateway.updateRequests).toHaveLength(updatesBeforeStale);

    const credentialPin = await captureLoopCredentialPin(undefined, credentialBinding);
    const credentialBaseline = await readLoopTaskWithCredentialPin(WORKSPACE_ID, CREATED_TASK_ID, credentialPin, credentialBinding);
    const credentialPlan = await prepareLoopTaskUpdate(
      WORKSPACE_ID,
      CREATED_TASK_ID,
      credentialBaseline,
      { title: "Credentials changed" },
      credentialPin,
      credentialBinding,
    );
    const updatesBeforeCredentialChange = gateway.updateRequests.length;
    process.env.OCTO_TASK_TOKEN = `${TASK_TOKEN}_rotated`;
    await expect(commitLoopTaskMutation(credentialPlan, credentialBinding)).rejects.toThrow("changed after preview");
    expect(gateway.updateRequests).toHaveLength(updatesBeforeCredentialChange);
    process.env.OCTO_TASK_TOKEN = TASK_TOKEN;

    const unknownPin = await captureLoopCredentialPin(undefined, unknownBinding);
    const unknownPlan = await prepareLoopTaskCreate(
      WORKSPACE_ID,
      { title: "Commit result unknown" },
      unknownPin,
      unknownBinding,
    );
    gateway.holdCreateResponse();
    const controller = new AbortController();
    const unknownWrite = commitLoopTaskMutation(unknownPlan, unknownBinding, controller.signal);
    await gateway.createStarted;
    controller.abort(new Error("fixture cancellation after request reached local gateway"));
    await expect(unknownWrite).rejects.toBeInstanceOf(LoopTaskMutationOutcomeUnknownError);
    gateway.releaseCreateResponse();
    expect(gateway.createRequests).toHaveLength(2);

    const cliCalls = readArgvLog(argvLog);
    const creates = cliCalls.filter((args) => args[0] === "loop" && args[1] === "task" && args[2] === "create");
    const updates = cliCalls.filter((args) => args[0] === "loop" && args[1] === "task" && args[2] === "update");
    expect(creates).toHaveLength(2);
    expect(updates).toHaveLength(1);
    expect(creates.every((args) => args.includes("--no-retry"))).toBe(true);
    expect(updates.every((args) => args.includes("--no-retry"))).toBe(true);
  } finally {
    gateway.server.stop();
    await rm(temp, { recursive: true, force: true });
    if (oldPath === undefined) delete process.env.PATH;
    else process.env.PATH = oldPath;
    for (const [key, value] of savedEnv) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
}, 30000);
