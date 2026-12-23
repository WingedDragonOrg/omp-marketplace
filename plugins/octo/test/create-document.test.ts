import { afterEach, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import * as path from "node:path";

import { createDriveFile, createMountedDocument, createStandaloneDocument, mountExistingDocument } from "../src/create-document.ts";
import type { DriveCredentialBinding } from "../src/drive-crud.ts";
import { captureLoopCredentialPin, type LoopCredentialPinBinding } from "../src/loop-backend.ts";

const fixtureEnvironment = [
  "HOME",
  "PATH",
  "TMPDIR",
  "OCTO_CONFIG_DIR",
  "OMP_OCTO_CREATION_FIXTURE_STATE",
  "OMP_OCTO_CREATION_FIXTURE_CALLS",
  "OMP_OCTO_CREATION_FIXTURE_GATEWAY",
  "OCTO_TOKEN",
  "OCTO_BOT_TOKEN",
  "OCTO_BOT_ID",
  "OCTO_CREDENTIAL_MODE",
  "OCTO_TASK_TOKEN",
  "OCTO_API_BASE_URL",
] as const;
const savedEnvironment = new Map(fixtureEnvironment.map((name) => [name, process.env[name]] as const));
const temporaryRoots: string[] = [];
let callSequence = 0;

const fakeCli = `
import { appendFileSync, readFileSync, writeFileSync } from "node:fs";

const args = process.argv.slice(2);
const statePath = process.env.OMP_OCTO_CREATION_FIXTURE_STATE;
const state = JSON.parse(readFileSync(statePath, "utf8"));
const profileIndex = args.indexOf("--profile");
const profile = profileIndex >= 0 ? args[profileIndex + 1] : undefined;
const identity = {
  type: "bot",
  profile,
  robot_id: "ob_creation_fixture",
  robot_id_claimed: "ob_creation_fixture",
  bot_kind: "user_bot",
  source: profile ? "profile:" + profile : "env:OCTO_TOKEN",
};

function hasSequence(...parts) {
  return args.some((arg, index) => parts.every((part, offset) => args[index + offset] === part));
}
function flagValue(flag) {
  const index = args.indexOf(flag);
  return index < 0 ? undefined : args[index + 1];
}
function record(extra = {}) {
  appendFileSync(process.env.OMP_OCTO_CREATION_FIXTURE_CALLS, JSON.stringify({ args, ...extra }) + "\\n");
}
function respond(data, responseIdentity = identity, extra = {}) {
  process.stdout.write(JSON.stringify({ ok: true, identity: responseIdentity, data, ...extra }) + "\\n");
}
function fail(message, type = "api_error") {
  process.stderr.write(JSON.stringify({ ok: false, error: { type, code: "FIXTURE_FAILURE", message } }) + "\\n");
  process.exitCode = 1;
}
function saveState() {
  writeFileSync(statePath, JSON.stringify(state));
}
function mountReceipt(docId, spaceId, parentId, id = "42") {
  return { id, doc_id: docId, doc_space_id: "docs-space", parent_id: String(parentId), space_id: spaceId };
}

if (hasSequence("auth", "status")) {
  record();
  respond({
    active: {
      api_base_url: process.env.OMP_OCTO_CREATION_FIXTURE_GATEWAY,
      api_base_url_source: "profile",
      bot_kind: "user_bot",
      robot_id_claimed: "ob_creation_fixture",
      source: profile ? "profile:" + profile : "env:OCTO_TOKEN",
    },
  });
} else if (hasSequence("config", "show")) {
  record();
  respond({ api_base_url: process.env.OMP_OCTO_CREATION_FIXTURE_GATEWAY });
} else if (hasSequence("docs", "create")) {
  record();
  respond({ docId: "doc-created", spaceId: state.noDocumentSpace ? undefined : "docs-space" });
} else if (hasSequence("docs", "import")) {
  const filePath = flagValue("--file");
  record({ filePath, body: readFileSync(filePath, "utf8") });
  if (state.fail === "import") fail("fixture import failure");
  else respond({ imported: true });
} else if (hasSequence("drive", "doc", "list")) {
  record({ spaceId: flagValue("--space-id"), parentId: flagValue("--parent-id") });
  if (state.fail === "list") fail("fixture list failure", "network");
  else respond(
    { docs: Array.isArray(state.mounts) ? state.mounts : [] },
    state.listIdentityMismatch ? { ...identity, robot_id: "ob_wrong_identity" } : identity,
    state.listHasMore ? { _pagination: { has_more: true } } : {},
  );
} else if (hasSequence("drive", "doc", "mount")) {
  const docId = flagValue("--doc-id");
  const spaceId = flagValue("--space-id");
  const parentId = flagValue("--parent-id");
  record({ spaceId, parentId, docId });
  if ((state.rejectMountCount ?? 0) > 0) {
    state.rejectMountCount -= 1;
    saveState();
    fail("fixture mount was explicitly rejected", "permission");
  } else if (state.fail === "mount-after-write") {
    state.mounts = [...(Array.isArray(state.mounts) ? state.mounts : []), mountReceipt(docId, spaceId, parentId, "43")];
    saveState();
    fail("fixture committed the mount before returning 503", "network");
  } else if (state.fail === "mount") {
    fail("fixture mount failure", "network");
  } else {
    const receipt = mountReceipt(docId, spaceId, parentId);
    state.mounts = [...(Array.isArray(state.mounts) ? state.mounts : []), receipt];
    saveState();
    respond(receipt);
  }
} else if (hasSequence("drive", "upload", "file")) {
  const commandIndex = args.findIndex((arg, index) => args[index] === "drive" && args[index + 1] === "upload" && args[index + 2] === "file");
  const filePath = args[commandIndex + 3];
  record({ filePath, body: readFileSync(filePath, "utf8"), spaceId: flagValue("--space-id"), parentId: flagValue("--parent-id"), name: flagValue("--name") });
  if (state.fail === "upload") fail("fixture upload failure");
  else respond({ id: "file-84", name: flagValue("--name") });
} else {
  record();
  fail("unexpected octo-cli invocation: " + JSON.stringify(args));
}
`;

interface CliCall {
  readonly args: string[];
  readonly filePath?: string;
  readonly body?: string;
  readonly spaceId?: string;
  readonly parentId?: string;
  readonly docId?: string;
  readonly name?: string;
}

function installFixture(state: Record<string, unknown> = {}) {
  const root = mkdtempSync(path.join(tmpdir(), "omp-octo-creation-test-"));
  temporaryRoots.push(root);
  const bin = path.join(root, "bin");
  const home = path.join(root, "home");
  const cliPath = path.join(bin, "octo-cli");
  const statePath = path.join(root, "state.json");
  const callsPath = path.join(root, "calls.jsonl");
  mkdirSync(bin);
  mkdirSync(home);
  writeFileSync(cliPath, `#!/usr/bin/env bun\n${fakeCli}`);
  chmodSync(cliPath, 0o755);
  writeFileSync(statePath, JSON.stringify(state));
  writeFileSync(callsPath, "");
  process.env.PATH = [bin, savedEnvironment.get("PATH")].filter(Boolean).join(path.delimiter);
  process.env.HOME = home;
  delete process.env.OCTO_CONFIG_DIR;
  process.env.OMP_OCTO_CREATION_FIXTURE_STATE = statePath;
  process.env.OMP_OCTO_CREATION_FIXTURE_CALLS = callsPath;
  process.env.OMP_OCTO_CREATION_FIXTURE_GATEWAY = "https://octo-fixture.example/api";
  if (state.noGateway === true) delete process.env.OMP_OCTO_CREATION_FIXTURE_GATEWAY;
  for (const name of ["OCTO_TOKEN", "OCTO_BOT_TOKEN", "OCTO_BOT_ID", "OCTO_CREDENTIAL_MODE", "OCTO_TASK_TOKEN", "OCTO_API_BASE_URL"]) {
    delete process.env[name];
  }

  return {
    root,
    calls(): CliCall[] {
      const content = readFileSync(callsPath, "utf8").trim();
      return content ? content.split("\n").map((line): CliCall => JSON.parse(line) as CliCall) : [];
    },
    setState(nextState: Record<string, unknown>): void {
      writeFileSync(statePath, JSON.stringify(nextState));
    },
  };
}

interface CredentialSession {
  readonly manager: object;
  readonly session: object;
}

async function credential(profile = "alice", session?: CredentialSession): Promise<DriveCredentialBinding> {
  const binding: LoopCredentialPinBinding = {
    manager: session?.manager ?? {},
    session: session?.session ?? {},
    generation: 1,
    callId: `creation-test-${++callSequence}`,
  };
  const pin = await captureLoopCredentialPin(profile, binding);
  return { pin, binding };
}

function hasSequence(args: string[], ...parts: string[]): boolean {
  return args.some((_, index) => parts.every((part, offset) => args[index + offset] === part));
}

afterEach(() => {
  for (const [name, value] of savedEnvironment) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
  for (const root of temporaryRoots.splice(0)) rmSync(root, { recursive: true, force: true });
});

test("creates standalone Docs with profile-scoped links and no Drive calls", async () => {
  const fixture = installFixture();
  const result = await createStandaloneDocument("Guide", "# Heading\n\nBody", await credential("alice"));
  expect(result).toMatchObject({
    ok: true,
    outcome: "complete",
    documentId: "doc-created",
    onlineUrl: "octo://docs/doc-created?profile=alice",
    webUrl: "https://octo-fixture.example/d/doc-created?sp=docs-space",
  });
  expect(result.steps).toEqual([
    { operation: "create", status: "confirmed" },
    { operation: "import", status: "confirmed" },
  ]);
  expect(result).not.toHaveProperty("mountId");
  const calls = fixture.calls();
  expect(calls.some(({ args }) => args.includes("drive"))).toBe(false);
  const docs = calls.filter(({ args }) => args.includes("docs"));
  expect(docs).toHaveLength(2);
  expect(docs.every(({ args }) => hasSequence(args, "--profile", "alice") && args.includes("--no-retry"))).toBe(true);
  expect(docs.find(({ args }) => hasSequence(args, "docs", "import", "doc-created"))?.body).toBe("# Heading\n\nBody");
});

test("standalone import failure retains the editable link without authorizing Drive recovery", async () => {
  const fixture = installFixture({ fail: "import" });
  const session = { manager: {}, session: {} };
  const result = await createStandaloneDocument("Guide", "Body", await credential("alice", session));
  expect(result).toMatchObject({
    ok: false,
    outcome: "partial",
    documentId: "doc-created",
    onlineUrl: "octo://docs/doc-created?profile=alice",
  });
  expect(result.steps.map(({ operation, status }) => [operation, status])).toEqual([
    ["create", "confirmed"],
    ["import", "unknown"],
  ]);
  const recovery = await mountExistingDocument("drive-space", "0", "doc-created", await credential("alice", session));
  expect(recovery.ok).toBe(false);
  expect(fixture.calls().some(({ args }) => hasSequence(args, "drive", "doc", "mount"))).toBe(false);
});

test("standalone creation stops before import when the document Space is missing", async () => {
  const fixture = installFixture({ noDocumentSpace: true });
  const result = await createStandaloneDocument("Guide", "Body", await credential("alice"));
  expect(result).toMatchObject({ ok: false, outcome: "partial", onlineUrl: "octo://docs/doc-created?profile=alice" });
  expect(result).not.toHaveProperty("webUrl");
  expect(result.steps.map(({ operation, status }) => [operation, status])).toEqual([
    ["create", "confirmed"],
    ["import", "not-submitted"],
  ]);
  expect(fixture.calls().some(({ args }) => hasSequence(args, "docs", "import") || args.includes("drive"))).toBe(false);
});

test("creates, imports Markdown, and mounts a profile-scoped editable document through one pinned call", async () => {
  const fixture = installFixture();
  const selected = await credential("alice");
  const result = await createMountedDocument("drive-space", "17", "Guide", "# Heading\n\nBody", selected);

  expect(result).toMatchObject({
    ok: true,
    outcome: "complete",
    steps: [
      { operation: "create", status: "confirmed" },
      { operation: "import", status: "confirmed" },
      { operation: "mount", status: "confirmed" },
    ],
    documentId: "doc-created",
    mountId: "42",
    onlineUrl: "octo://docs/doc-created?profile=alice",
    webUrl: "https://octo-fixture.example/d/doc-created?sp=docs-space",
    profile: "alice",
    gateway: "https://octo-fixture.example",
    identity: { type: "bot", profile: "alice", robot_id: "ob_creation_fixture", bot_kind: "user_bot" },
  });

  const calls = fixture.calls();
  expect(calls.every((call) => hasSequence(call.args, "--profile", "alice"))).toBe(true);
  const mutationCalls = calls.filter((call) =>
    hasSequence(call.args, "docs", "create") ||
    hasSequence(call.args, "docs", "import") ||
    hasSequence(call.args, "drive", "doc", "mount"));
  expect(mutationCalls).toHaveLength(3);
  expect(mutationCalls.every((call) => hasSequence(call.args, "--no-retry"))).toBe(true);
  const importCall = calls.find((call) => hasSequence(call.args, "docs", "import"));
  expect(importCall?.body).toBe("# Heading\n\nBody");
  if (!importCall?.filePath) throw new Error("the fixture did not capture the Markdown temp path");
  expect(existsSync(importCall.filePath)).toBe(false);
  const mountCall = calls.find((call) => hasSequence(call.args, "drive", "doc", "mount"));
  expect(mountCall).toMatchObject({ spaceId: "drive-space", parentId: "17", docId: "doc-created" });
  expect(calls.some((call) => hasSequence(call.args, "drive", "upload", "file"))).toBe(false);
});

test("refuses creation when the selected gateway cannot be bound", async () => {
  const fixture = installFixture({ noGateway: true });
  const binding: LoopCredentialPinBinding = { manager: {}, session: {}, generation: 1, callId: `no-gateway-${++callSequence}` };

  let pinRejected = false;
  try {
    await captureLoopCredentialPin("alice", binding);
  } catch {
    pinRejected = true;
  }
  expect(pinRejected).toBe(true);
  expect(fixture.calls().some((call) =>
    hasSequence(call.args, "docs", "create") ||
    hasSequence(call.args, "docs", "import") ||
    hasSequence(call.args, "drive", "doc", "mount")
  )).toBe(false);
});

test("preserves an unknown mount when lookup cannot prove it exists or is absent", async () => {
  const fixture = installFixture({ fail: "mount" });
  const selected = await credential("alice");
  const result = await createMountedDocument("drive-space-unknown", "0", "Guide", "Body", selected);

  expect(result).toMatchObject({
    ok: false,
    outcome: "partial",
    documentId: "doc-created",
    onlineUrl: "octo://docs/doc-created?profile=alice",
    webUrl: "https://octo-fixture.example/d/doc-created?sp=docs-space",
    profile: "alice",
    gateway: "https://octo-fixture.example",
    identity: { profile: "alice", robot_id: "ob_creation_fixture" },
    steps: [
      { operation: "create", status: "confirmed" },
      { operation: "import", status: "confirmed" },
      { operation: "mount", status: "unknown" },
    ],
  });
  const recovered = await mountExistingDocument("drive-space-unknown", "0", "doc-created", await credential("alice", selected.binding));
  expect(recovered).toMatchObject({
    ok: false,
    outcome: "unknown",
    documentId: "doc-created",
    steps: [{ operation: "mount", status: "unknown" }],
  });
  if (recovered.ok) throw new Error("an unknown mount without a matching row must not be retried");
  expect(recovered.mountId).toBeUndefined();
  const calls = fixture.calls();
  expect(calls.filter((call) => hasSequence(call.args, "drive", "doc", "mount"))).toHaveLength(1);
  expect(calls.filter((call) => hasSequence(call.args, "drive", "doc", "list"))).toHaveLength(1);
});

test("recovers the original mount ID after a committed mount returns 503", async () => {
  const fixture = installFixture({ fail: "mount-after-write" });
  const session = { manager: {}, session: {} };
  const created = await createMountedDocument("drive-space-recovered", "44", "Guide", "Body", await credential("alice", session));
  expect(created).toMatchObject({ ok: false, outcome: "partial", documentId: "doc-created" });

  const recovered = await mountExistingDocument("drive-space-recovered", "44", "doc-created", await credential("alice", session));
  expect(recovered).toMatchObject({
    ok: true,
    outcome: "complete",
    documentId: "doc-created",
    mountId: "43",
    steps: [{ operation: "mount", status: "confirmed" }],
    profile: "alice",
  });
  const calls = fixture.calls();
  expect(calls.filter((call) => hasSequence(call.args, "drive", "doc", "mount"))).toHaveLength(1);
  expect(calls.filter((call) => hasSequence(call.args, "drive", "doc", "list"))).toHaveLength(1);
  expect(calls.find((call) => hasSequence(call.args, "drive", "doc", "list"))).toMatchObject({
    spaceId: "drive-space-recovered",
    parentId: "44",
  });
});
test("keeps recovery read-only after context loss until the original in-flight mount appears", async () => {
  const fixture = installFixture({ fail: "mount" });
  const originalSession = { manager: {}, session: {} };
  const created = await createMountedDocument(
    "drive-space-lost-context",
    "44",
    "Guide",
    "Body",
    await credential("alice", originalSession),
  );
  expect(created).toMatchObject({ ok: false, outcome: "partial", documentId: "doc-created" });

  const recovery = await mountExistingDocument(
    "drive-space-lost-context",
    "44",
    "doc-created",
    await credential("alice"),
  );
  expect(recovery).toMatchObject({ ok: false, outcome: "unknown", steps: [{ operation: "mount", status: "unknown" }] });
  expect(fixture.calls().filter((call) => hasSequence(call.args, "drive", "doc", "mount"))).toHaveLength(1);

  fixture.setState({
    mounts: [{
      id: "87",
      doc_id: "doc-created",
      doc_space_id: "docs-space",
      parent_id: "44",
      space_id: "drive-space-lost-context",
    }],
  });
  const recovered = await mountExistingDocument(
    "drive-space-lost-context",
    "44",
    "doc-created",
    await credential("alice"),
  );
  expect(recovered).toMatchObject({ ok: true, outcome: "complete", mountId: "87" });
  const calls = fixture.calls();
  expect(calls.filter((call) => hasSequence(call.args, "drive", "doc", "mount"))).toHaveLength(1);
  expect(calls.filter((call) => hasSequence(call.args, "drive", "doc", "list"))).toHaveLength(2);
});

const uncertainLookups = [
    { spaceId: "drive-space-incomplete", state: { fail: "mount", mounts: [{ id: "42", doc_id: "doc-created" }] } },
    { spaceId: "drive-space-mismatch", state: { fail: "mount", mounts: [{ id: "42", doc_id: "doc-created", space_id: "other-space", parent_id: "44" }] } },
    {
      spaceId: "drive-space-conflict",
      state: {
        fail: "mount",
        mounts: [
          { id: "42", doc_id: "doc-created", space_id: "drive-space-conflict", parent_id: "44" },
          { id: "43", doc_id: "doc-created", space_id: "drive-space-conflict", parent_id: "44" },
        ],
      },
    },
    { spaceId: "drive-space-wrong-identity", state: { fail: "mount", listIdentityMismatch: true } },
    { spaceId: "drive-space-paginated", state: { fail: "mount", listHasMore: true } },
] satisfies Array<{ spaceId: string; state: Record<string, unknown> }>;

for (const { spaceId, state } of uncertainLookups) {
  test(`does not replay an unknown mount on lookup: ${spaceId}`, async () => {
    const fixture = installFixture(state);
    const session = { manager: {}, session: {} };
    await createMountedDocument(spaceId, "44", "Guide", "Body", await credential("alice", session));
    const recovered = await mountExistingDocument(spaceId, "44", "doc-created", await credential("alice", session));
    expect(recovered).toMatchObject({ ok: false, outcome: "unknown", steps: [{ operation: "mount", status: "unknown" }] });
    expect(fixture.calls().filter((call) => hasSequence(call.args, "drive", "doc", "mount"))).toHaveLength(1);
  });
}

test("does not recover an unresolved mount under a different pinned identity", async () => {
  const fixture = installFixture({ fail: "mount" });
  const session = { manager: {}, session: {} };
  await createMountedDocument("drive-space-wrong-pin", "44", "Guide", "Body", await credential("alice", session));

  const recovered = await mountExistingDocument("drive-space-wrong-pin", "44", "doc-created", await credential("bob", session));
  expect(recovered).toMatchObject({ ok: false, outcome: "unknown", steps: [{ operation: "mount", status: "unknown" }] });
  const calls = fixture.calls();
  expect(calls.filter((call) => hasSequence(call.args, "drive", "doc", "mount"))).toHaveLength(1);
  expect(calls.filter((call) => hasSequence(call.args, "drive", "doc", "list"))).toHaveLength(0);
});

test("allows recovery when creation confirms the mount request was never submitted", async () => {
  const fixture = installFixture({ fail: "import" });
  const session = { manager: {}, session: {} };
  const created = await createMountedDocument("drive-space-not-submitted", "44", "Guide", "Body", await credential("alice", session));
  expect(created).toMatchObject({
    ok: false,
    documentId: "doc-created",
    steps: [
      { operation: "create", status: "confirmed" },
      { operation: "import", status: "unknown" },
      { operation: "mount", status: "not-submitted" },
    ],
  });

  const recovered = await mountExistingDocument("drive-space-not-submitted", "44", "doc-created", await credential("alice", session));
  expect(recovered).toMatchObject({ ok: true, outcome: "complete", mountId: "42" });
  const calls = fixture.calls();
  expect(calls.filter((call) => hasSequence(call.args, "drive", "doc", "list"))).toHaveLength(1);
  expect(calls.filter((call) => hasSequence(call.args, "drive", "doc", "mount"))).toHaveLength(1);
});

test("allows recovery after an explicit create-flow rejection and an authoritative empty listing", async () => {
  const fixture = installFixture({ rejectMountCount: 1 });
  const session = { manager: {}, session: {} };
  const first = await createMountedDocument(
    "drive-space-rejected",
    "44",
    "Guide",
    "Body",
    await credential("alice", session),
  );
  expect(first).toMatchObject({ ok: false, outcome: "partial", steps: [{ operation: "create", status: "confirmed" }, { operation: "import", status: "confirmed" }, { operation: "mount", status: "rejected" }] });

  const retried = await mountExistingDocument("drive-space-rejected", "44", "doc-created", await credential("alice", session));
  expect(retried).toMatchObject({ ok: true, outcome: "complete", mountId: "42" });
  const calls = fixture.calls();
  expect(calls.filter((call) => hasSequence(call.args, "drive", "doc", "list"))).toHaveLength(1);
  expect(calls.filter((call) => hasSequence(call.args, "drive", "doc", "mount"))).toHaveLength(2);
});

test("does not submit later steps after Markdown import has an unknown result", async () => {
  const fixture = installFixture({ fail: "import" });
  const result = await createMountedDocument("drive-space", "0", "Guide", "Body", await credential("alice"));

  expect(result).toMatchObject({
    ok: false,
    outcome: "partial",
    documentId: "doc-created",
    onlineUrl: "octo://docs/doc-created?profile=alice",
    steps: [
      { operation: "create", status: "confirmed" },
      { operation: "import", status: "unknown" },
      { operation: "mount", status: "not-submitted" },
    ],
  });
  expect(fixture.calls().some((call) => hasSequence(call.args, "drive", "doc", "mount"))).toBe(false);
});

test("uploads text as a Drive file and removes the temporary source", async () => {
  const fixture = installFixture();
  const result = await createDriveFile("drive-space", "29", "notes.md", "File body", await credential("alice"));

  expect(result).toMatchObject({
    ok: true,
    outcome: "complete",
    steps: [{ operation: "upload", status: "confirmed" }],
    fileId: "file-84",
    profile: "alice",
  });
  const uploadCall = fixture.calls().find((call) => hasSequence(call.args, "drive", "upload", "file"));
  if (!uploadCall?.filePath) throw new Error("the fixture did not capture the upload temp path");
  expect(uploadCall.body).toBe("File body");
  expect(existsSync(uploadCall.filePath)).toBe(false);
});

test("reports a not-submitted receipt when creating the temporary upload directory fails", async () => {
  const fixture = installFixture();
  const binding = await credential("alice");
  process.env.TMPDIR = path.join(fixture.root, "missing-temp-parent");

  const result = await createDriveFile("drive-space", "0", "notes.txt", "File body", binding);

  expect(result).toMatchObject({
    ok: false,
    outcome: "not-submitted",
    profile: "alice",
    steps: [{ operation: "upload", status: "not-submitted" }],
  });
  expect(fixture.calls().some((call) => hasSequence(call.args, "drive", "upload", "file"))).toBe(false);
});

test("reports a not-submitted receipt when writing the temporary upload source fails", async () => {
  const fixture = installFixture();
  const binding = await credential("alice");

  const result = await createDriveFile(
    "drive-space",
    "0",
    "notes.txt",
    { invalid: true } as unknown as string,
    binding,
  );

  expect(result).toMatchObject({
    ok: false,
    outcome: "not-submitted",
    profile: "alice",
    steps: [{ operation: "upload", status: "not-submitted" }],
  });
  expect(fixture.calls().some((call) => hasSequence(call.args, "drive", "upload", "file"))).toBe(false);
});

test("reports an unknown file upload outcome without retrying", async () => {
  const fixture = installFixture({ fail: "upload" });
  const result = await createDriveFile("drive-space", "0", "notes.txt", "File body", await credential("alice"));

  expect(result).toMatchObject({
    ok: false,
    outcome: "unknown",
    profile: "alice",
    gateway: "https://octo-fixture.example",
    steps: [{ operation: "upload", status: "unknown" }],
  });
  expect(result).not.toHaveProperty("fileId");
  const uploadCalls = fixture.calls().filter((call) => hasSequence(call.args, "drive", "upload", "file"));
  expect(uploadCalls).toHaveLength(1);
  expect(uploadCalls[0]?.args.includes("--no-retry")).toBe(true);
  if (!uploadCalls[0]?.filePath) throw new Error("the fixture did not capture the upload temp path");
  expect(existsSync(uploadCalls[0].filePath)).toBe(false);
});


test("keeps an existing-document recovery URI read-only without evidence that a mount is safe to submit", async () => {
  const fixture = installFixture();
  const result = await mountExistingDocument("drive-space", "44", "doc-existing", await credential("alice"));

  expect(result).toMatchObject({
    ok: false,
    outcome: "unknown",
    documentId: "doc-existing",
    steps: [{ operation: "mount", status: "unknown" }],
  });
  const calls = fixture.calls();
  expect(calls.filter((call) => hasSequence(call.args, "drive", "doc", "mount"))).toHaveLength(0);
  expect(calls.filter((call) => hasSequence(call.args, "drive", "doc", "list"))).toHaveLength(1);
});
test("serializes concurrent safe mount recoveries for the same session and target", async () => {
  const fixture = installFixture({ rejectMountCount: 1 });
  const session = { manager: {}, session: {} };
  await createMountedDocument("drive-space-concurrent", "44", "Guide", "Body", await credential("alice", session));
  const firstCredential = await credential("alice", session);
  const secondCredential = await credential("alice", session);
  const [first, second] = await Promise.all([
    mountExistingDocument("drive-space-concurrent", "44", "doc-created", firstCredential),
    mountExistingDocument("drive-space-concurrent", "44", "doc-created", secondCredential),
  ]);

  expect(first).toMatchObject({ ok: true, mountId: "42" });
  expect(second).toMatchObject({ ok: true, mountId: "42" });
  const calls = fixture.calls();
  expect(calls.filter((call) => hasSequence(call.args, "drive", "doc", "mount"))).toHaveLength(2);
  expect(calls.filter((call) => hasSequence(call.args, "drive", "doc", "list"))).toHaveLength(2);
});


