import { expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

interface GatewayCall {
  readonly method: string;
  readonly path: string;
  readonly body?: Record<string, unknown>;
}

async function runWithRealCli(program: string, port: number): Promise<unknown> {
  const configDir = mkdtempSync(join(tmpdir(), "omp-octo-html-test-"));
  try {
    const htmlCrud = resolve(import.meta.dir, "../src/html-crud.ts");
    const loopBackend = resolve(import.meta.dir, "../src/loop-backend.ts");
    const source = `import { createHtmlDocument, readHtmlDocument, updateHtmlDocument } from ${JSON.stringify(htmlCrud)};\nimport { captureLoopCredentialPin } from ${JSON.stringify(loopBackend)};\n${program}`;
    const child = Bun.spawn([process.execPath, "-e", source], {
      env: {
        ...process.env,
        OCTO_API_BASE_URL: `http://127.0.0.1:${port}`,
        OCTO_CONFIG_DIR: configDir,
        OCTO_CREDENTIAL_MODE: "",
        OCTO_TOKEN: "bf_html_fixture_token",
        OCTO_BOT_ID: "",
        OCTO_BOT_TOKEN: "",
        OCTO_TASK_TOKEN: "",
      },
      stdout: "pipe",
      stderr: "pipe",
    });
    const [stdout, stderr, exitCode] = await Promise.all([
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
      child.exited,
    ]);
    expect({ exitCode, stderr }).toEqual({ exitCode: 0, stderr: "" });
    return JSON.parse(stdout) as unknown;
  } finally {
    rmSync(configDir, { recursive: true, force: true });
  }
}

function parseRequestBody(value: string): Record<string, unknown> {
  const parsed: unknown = JSON.parse(value);
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error("Expected an object request body");
  }
  return parsed as Record<string, unknown>;
}

test("real octo-cli creates, reads unmounted HTML source, and publishes the next guarded version", async () => {
  const calls: GatewayCall[] = [];
  let html = "<h1>Before</h1>";
  let version = 4;
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(request) {
      const url = new URL(request.url);
      const body = request.method === "POST" ? await request.text() : undefined;
      calls.push({ method: request.method, path: url.pathname, ...(body ? { body: parseRequestBody(body) } : {}) });

      if (request.method === "POST" && url.pathname === "/docs-html/v1/docs") {
        const payload = calls.at(-1)!.body!;
        if (typeof payload.slug === "string") {
          const nextVersion = payload.version;
          if (payload.slug !== "html-canonical" || nextVersion !== version + 1) {
            return Response.json({ error: { code: "version_conflict", message: "stale version" } }, { status: 409 });
          }
          html = String(payload.html);
          version = nextVersion as number;
          return Response.json({ data: { doc_id: "html-canonical", slug: "html-canonical", version } });
        }
        expect(payload.idempotency_key).toBe("html-create-0001");
        expect(payload.meta).toEqual({ title: "Fixture page" });
        html = String(payload.html);
        version = 1;
        return Response.json({ data: { doc_id: "html-canonical", slug: "html-canonical", version } });
      }
      if (request.method === "GET" && url.pathname === "/docs-html/v1/docs/html-canonical/source") {
        return Response.json({ data: { slug: "html-canonical", version, html } });
      }
      return new Response("unexpected request", { status: 404 });
    },
  });

  try {
    const result = await runWithRealCli(`
const binding = { manager: {}, session: {}, generation: 1, callId: "html-create-test" };
const credentialPin = await captureLoopCredentialPin(undefined, binding);
const created = await createHtmlDocument("Fixture page", "<h1>Before</h1>", {
  credentialPin,
  binding,
  idempotencyKey: "html-create-0001",
});
const source = await readHtmlDocument(created.docRef, { credentialPin, binding });
const updated = await updateHtmlDocument(source, "<h1>After</h1>", { credentialPin, binding });
const verified = await readHtmlDocument(created.docRef, { credentialPin, binding });
const otherGenerationBinding = { ...binding, generation: 2, callId: "html-other-generation" };
const otherGenerationPin = await captureLoopCredentialPin(undefined, otherGenerationBinding);
let crossGenerationRejected = false;
try {
  await updateHtmlDocument(source, "<h1>Wrong generation</h1>", {
    credentialPin: otherGenerationPin,
    binding: otherGenerationBinding,
  });
} catch {
  crossGenerationRejected = true;
}
console.log(JSON.stringify({
  creation: created.creation,
  creationScope: created.creationScope,
  mount: created.mount,
  idempotencyRecovery: created.idempotencyRecovery,
  docId: created.docId,
  docRef: created.docRef,
  uri: created.uri,
  before: source.text,
  updateVersion: updated.version,
  after: verified.text,
  afterVersion: verified.version,
  crossGenerationRejected,
}));`, server.port!);
    expect(result).toEqual({
      creation: "succeeded",
      creationScope: "matched",
      mount: "not-requested",
      idempotencyRecovery: "unsupported",
      docId: "html-canonical",
      docRef: "html-canonical",
      uri: "octo://html/html-canonical",
      before: "<h1>Before</h1>",
      updateVersion: 2,
      after: "<h1>After</h1>",
      afterVersion: 2,
      crossGenerationRejected: true,
    });
    const creates = calls.filter((call) => call.method === "POST" && call.path === "/docs-html/v1/docs");
    expect(creates).toHaveLength(2);
    expect(creates[0]?.body).toMatchObject({ html: "<h1>Before</h1>", idempotency_key: "html-create-0001", meta: { title: "Fixture page" } });
    expect(creates[1]?.body).toEqual({ html: "<h1>After</h1>", slug: "html-canonical", version: 2 });
    expect(calls.some((call) => call.method === "GET" && call.path === "/v1/bot/docs/html-canonical")).toBe(false);
  } finally {
    server.stop();
  }
}, 30000);

test("unknown create response preserves the explicit key and never repeats creation", async () => {
  let createCount = 0;
  let createIdempotencyKey: unknown;
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(request) {
      const url = new URL(request.url);
      if (request.method === "POST" && url.pathname === "/docs-html/v1/docs") {
        createCount++;
        createIdempotencyKey = parseRequestBody(await request.text()).idempotency_key;
        return Response.json(
          { error: { type: "network", code: "RESULT_UNKNOWN", message: "fixture lost the create response" } },
          { status: 503 },
        );
      }
      return new Response("unexpected request", { status: 404 });
    },
  });

  try {
    const result = await runWithRealCli(`
const binding = { manager: {}, session: {}, generation: 1, callId: "html-unknown-create-test" };
const credentialPin = await captureLoopCredentialPin(undefined, binding);
const created = await createHtmlDocument("Unknown result", "<p>Body</p>", {
  credentialPin,
  binding,
  idempotencyKey: "html-create-unknown-0001",
});
console.log(JSON.stringify(created));`, server.port!);
    expect(result).toMatchObject({
      creation: "unknown",
      creationScope: "not-verified",
      mount: "not-requested",
      idempotencyKey: "html-create-unknown-0001",
      idempotencyRecovery: "unsupported",
    });
    expect(createCount).toBe(1);
    expect(createIdempotencyKey).toBe("html-create-unknown-0001");
  } finally {
    server.stop();
  }
}, 30000);

test("unknown Drive mount preserves the created reference and target without retrying", async () => {
  let mountCount = 0;
  let storedMount = false;
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(request) {
      const url = new URL(request.url);
      if (request.method === "POST" && url.pathname === "/docs-html/v1/docs") {
        await request.text();
        return Response.json({ data: { doc_id: "html-for-drive", slug: "html-for-drive", version: 1 } });
      }
      if (request.method === "POST" && url.pathname === "/v1/bot/drive/docs") {
        mountCount++;
        const payload = parseRequestBody(await request.text());
        expect(payload.doc_id).toBe("html-for-drive");
        expect(String(payload.space_id)).toBe("shared-fixture-space");
        expect(String(payload.parent_id)).toBe("73");
        storedMount = true;
        return Response.json(
          { error: { type: "network", code: "RESULT_UNKNOWN", message: "fixture lost the mount response" } },
          { status: 503 },
        );
      }
      return new Response("unexpected request", { status: 404 });
    },
  });

  try {
    const result = await runWithRealCli(`
const binding = { manager: {}, session: {}, generation: 1, callId: "html-unknown-mount-test" };
const credentialPin = await captureLoopCredentialPin(undefined, binding);
const created = await createHtmlDocument("Drive page", "<h1>Drive</h1>", {
  credentialPin,
  binding,
  idempotencyKey: "html-drive-create-0001",
  driveTarget: { spaceId: "shared-fixture-space", parentId: "73" },
});
console.log(JSON.stringify(created));`, server.port!);
    expect(result).toMatchObject({
      creation: "succeeded",
      creationScope: "matched",
      mount: "unknown",
      mountScope: "not-verified",
      idempotencyKey: "html-drive-create-0001",
      idempotencyRecovery: "unsupported",
      mountOperationId: "html-unknown-mount-test",
      docId: "html-for-drive",
      docRef: "html-for-drive",
      uri: "octo://html/html-for-drive",
      driveTarget: { spaceId: "shared-fixture-space", parentId: "73" },
    });
    expect(mountCount).toBe(1);
    expect(storedMount).toBe(true);
  } finally {
    server.stop();
  }
}, 30000);
test("a same-name profile credential replacement is rejected before HTML creation", async () => {
  let gatewayRequests = 0;
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch() {
      gatewayRequests++;
      return new Response("unexpected request", { status: 404 });
    },
  });

  try {
    const result = await runWithRealCli(`
async function runCli(args, input = "") {
  const child = Bun.spawn(["octo-cli", ...args], { stdin: "pipe", stdout: "pipe", stderr: "pipe" });
  child.stdin.write(input);
  child.stdin.end();
  const [stdout, stderr, exitCode] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ]);
  if (exitCode !== 0) throw new Error(stderr || stdout);
}
const binding = { manager: {}, session: {}, generation: 1, callId: "html-profile-replacement-test" };
const profile = "html-profile-replacement";
const loginArgs = ["auth", "login", "--profile", profile, "--with-token", "--api-base-url", process.env.OCTO_API_BASE_URL];
await runCli(loginArgs, "bf_profile_token_before\\n");
const credentialPin = await captureLoopCredentialPin(profile, binding);
await runCli(["auth", "logout", "--profile", profile]);
await runCli(loginArgs, "bf_profile_token_after\\n");
const created = await createHtmlDocument("Must not publish", "<p>Body</p>", {
  profile,
  credentialPin,
  binding,
  idempotencyKey: "html-profile-replacement-key",
});
console.log(JSON.stringify(created));`, server.port!);

    expect(result).toMatchObject({
      creation: "rejected",
      creationScope: "not-verified",
      mount: "not-requested",
      idempotencyKey: "html-profile-replacement-key",
      error: expect.stringContaining("request was not started"),
    });
    expect(gatewayRequests).toBe(0);
  } finally {
    server.stop();
  }
}, 30000);
test("real octo-cli confirms HTML creation and a Drive folder mount", async () => {
  const calls: GatewayCall[] = [];
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(request) {
      const url = new URL(request.url);
      const body = request.method === "POST" ? await request.text() : undefined;
      calls.push({ method: request.method, path: url.pathname, ...(body ? { body: parseRequestBody(body) } : {}) });
      if (request.method === "POST" && url.pathname === "/docs-html/v1/docs") {
        return Response.json({ data: { doc_id: "html-mounted", slug: "html-mounted", version: 1 } });
      }
      if (request.method === "POST" && url.pathname === "/v1/bot/drive/docs") {
        const payload = calls.at(-1)!.body!;
        expect(payload.doc_id).toBe("html-mounted");
        expect(String(payload.space_id)).toBe("shared-fixture-space");
        expect(String(payload.parent_id)).toBe("9");
        return Response.json({
          id: "9007",
          doc_id: "html-mounted",
          doc_space_id: "octo-doc-space",
          parent_id: "9",
          space_id: "shared-fixture-space",
        });
      }
      return new Response("unexpected request", { status: 404 });
    },
  });

  try {
    const result = await runWithRealCli(`
const binding = { manager: {}, session: {}, generation: 1, callId: "html-mounted-call" };
const credentialPin = await captureLoopCredentialPin(undefined, binding);
const created = await createHtmlDocument("Mounted page", "<h1>Mounted</h1>", {
  credentialPin,
  binding,
  idempotencyKey: "html-mounted-create-key",
  driveTarget: { spaceId: "shared-fixture-space", parentId: "9" },
});
console.log(JSON.stringify(created));`, server.port!);
    expect(result).toMatchObject({
      creation: "succeeded",
      creationScope: "matched",
      mount: "succeeded",
      mountScope: "matched",
      idempotencyKey: "html-mounted-create-key",
      mountOperationId: "html-mounted-call",
      docId: "html-mounted",
      docRef: "html-mounted",
      uri: "octo://html/html-mounted",
      mountId: "9007",
      driveTarget: { spaceId: "shared-fixture-space", parentId: "9" },
    });
    expect(calls.filter((call) => call.method === "POST" && call.path === "/v1/bot/drive/docs")).toHaveLength(1);
  } finally {
    server.stop();
  }
}, 30000);
