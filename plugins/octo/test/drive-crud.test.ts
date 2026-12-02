import { expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

interface GatewayRequest {
  readonly method: string;
  readonly path: string;
  readonly authorized: boolean;
  readonly body: string;
}

interface DriveGatewayFixture {
  readonly baseUrl: string;
  readonly env: Record<string, string | undefined>;
  readonly requests: GatewayRequest[];
}

interface DriveGatewayOptions {
  readonly failMove?: boolean;
  readonly failRename?: boolean;
  readonly mutateNodeOnMetadataRead?: number;
  readonly nodeOverrides?: Record<string, unknown>;
  readonly documentId?: string;
  readonly documentType?: "doc" | "html";
}

const token = "bf_drive_crud_local_fixture";
const robotId = "ob_drive_crud_fixture";
const profile = "drive-crud-integration";
const fileId = "18446744073709551615";
const targetParentId = "18446744073709551614";
const textBody = "# Large IDs\n\nDrive text body.\n";

async function withDriveGateway(
  options: DriveGatewayOptions,
  run: (fixture: DriveGatewayFixture) => Promise<void>,
): Promise<void> {
  const requests: GatewayRequest[] = [];
  let baseUrl = "";
  let metadataReads = 0;
  let node: Record<string, unknown> = {
    file_id: fileId,
    name: "source.md",
    space_id: "drive-space-a",
    parent_id: "0",
    type: "blob",
    mime_type: "text/markdown",
    ...options.nodeOverrides,
  };
  const documentId = options.documentId ?? "drive-doc-fixture";
  const documentSlug = "drive-html-fixture";

  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(request: Request) {
      const url = new URL(request.url);
      const authorized = request.headers.get("authorization") === `Bearer ${token}`;
      const path = url.pathname;

      if (path === "/signed-content") {
        requests.push({ method: request.method, path, authorized, body: "" });
        return new Response(textBody, { headers: { "content-type": "text/markdown; charset=utf-8" } });
      }
      if (!authorized) {
        return Response.json({ error: { code: "unauthorized", message: "fixture auth failed" } }, { status: 401 });
      }

      const nodePath = `/v1/bot/drive/files/${fileId}`;
      if (request.method === "GET" && path === nodePath) {
        metadataReads++;
        if (options.mutateNodeOnMetadataRead === metadataReads) {
          node = { ...node, name: "changed-elsewhere.md" };
        }
        requests.push({ method: request.method, path, authorized, body: "" });
        return Response.json(node);
      }
      if (request.method === "GET" && path === `${nodePath}/download`) {
        requests.push({ method: request.method, path, authorized, body: "" });
        return Response.json({ url: `${baseUrl}/signed-content` });
      }
      if (request.method === "GET" && path === `/v1/bot/docs/${documentId}`) {
        requests.push({ method: request.method, path, authorized, body: "" });
        return Response.json({
          docId: documentId,
          docType: options.documentType ?? "doc",
          octoDocSlug: documentSlug,
          spaceId: "docs-space-fixture",
        });
      }
      if (request.method === "GET" && path === `/v1/bot/docs/${documentId}/content`) {
        requests.push({ method: request.method, path, authorized, body: "" });
        return Response.json({
          baseVersion: "docs-base-version-1",
          doc: {
            type: "doc",
            content: [
              { type: "heading", attrs: { level: 1 }, content: [{ type: "text", text: "Pinned Docs source" }] },
              { type: "paragraph", content: [{ type: "text", text: "Body text" }] },
            ],
          },
        });
      }
      if (request.method === "GET" && path === `/docs-html/v1/docs/${documentSlug}/source`) {
        requests.push({ method: request.method, path, authorized, body: "" });
        return Response.json({ data: { slug: documentSlug, version: 3, html: "<h1>Pinned HTML source</h1>" } });
      }
      if (request.method === "POST" && path === `${nodePath}/move`) {
        const body = await request.text();
        requests.push({ method: request.method, path, authorized, body });
        if (options.failMove) {
          return Response.json(
            { error: { type: "api_error", code: "FIXTURE_MOVE_UNKNOWN", message: "fixture move response unavailable" } },
            { status: 503 },
          );
        }
        const parentId = body.match(/"parent_id"\s*:\s*"?(\d+)"?/)?.[1];
        const spaceId = body.match(/"target_space_id"\s*:\s*"([^"]+)"/)?.[1];
        node = {
          ...node,
          ...(parentId ? { parent_id: parentId } : {}),
          ...(spaceId ? { space_id: spaceId } : {}),
        };
        return Response.json(node);
      }
      if (request.method === "POST" && path === `${nodePath}/rename`) {
        const body = await request.text();
        requests.push({ method: request.method, path, authorized, body });
        if (options.failRename) {
          return Response.json(
            { error: { type: "api_error", code: "FIXTURE_RENAME_UNKNOWN", message: "fixture rename response unavailable" } },
            { status: 503 },
          );
        }
        const name = body.match(/"name"\s*:\s*"([^"]+)"/)?.[1];
        if (name) node = { ...node, name };
        return Response.json(node);
      }
      requests.push({ method: request.method, path, authorized, body: "" });
      return Response.json({ error: { code: "not_found", message: `unexpected ${request.method} ${path}` } }, { status: 404 });
    },
  });
  baseUrl = `http://127.0.0.1:${server.port}`;
  const home = await mkdtemp(join(tmpdir(), "omp-octo-drive-crud-"));
  const env: Record<string, string | undefined> = {
    ...process.env,
    HOME: home,
    OCTO_API_BASE_URL: baseUrl,
  };
  for (const name of [
    "OCTO_CONFIG_DIR",
    "OCTO_TOKEN",
    "OCTO_BOT_TOKEN",
    "OCTO_BOT_ID",
    "OCTO_TASK_TOKEN",
    "OCTO_CREDENTIAL_MODE",
  ]) {
    delete env[name];
  }

  try {
    const login = Bun.spawn(
      ["octo-cli", "auth", "login", "--profile", profile, "--bot-id", robotId, "--api-base-url", baseUrl, "--with-token"],
      { env, stdin: "pipe", stdout: "pipe", stderr: "pipe" },
    );
    login.stdin.write(`${token}\n`);
    login.stdin.end();
    const [loginStdout, loginStderr, loginExitCode] = await Promise.all([
      new Response(login.stdout).text(),
      new Response(login.stderr).text(),
      login.exited,
    ]);
    expect({ loginExitCode, loginStdout, loginStderr }).toMatchObject({ loginExitCode: 0 });
    await run({ baseUrl, env, requests });
  } finally {
    server.stop();
    await rm(home, { recursive: true, force: true });
  }
}

async function runCliProgram(env: Record<string, string | undefined>, program: string): Promise<unknown> {
  const child = Bun.spawn([process.execPath, "-e", program], { env, stdout: "pipe", stderr: "pipe" });
  const [stdout, stderr, exitCode] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ]);
  expect({ exitCode, stderr }).toMatchObject({ exitCode: 0, stderr: "" });
  return JSON.parse(stdout.trim()) as unknown;
}

function moduleUrl(relativePath: string): string {
  return new URL(relativePath, import.meta.url).href;
}

test("reads Drive metadata and displayable text, then moves and renames uint64 IDs through the real CLI", async () => {
  await withDriveGateway({}, async ({ baseUrl, env, requests }) => {
    const loopBackendUrl = moduleUrl("../src/loop-backend.ts");
    const driveCrudUrl = moduleUrl("../src/drive-crud.ts");
    const program = `
      import { captureLoopCredentialPin } from ${JSON.stringify(loopBackendUrl)};
      import { moveDriveNode, readDriveContent, readDriveNode } from ${JSON.stringify(driveCrudUrl)};
      const manager = {};
      const session = {};
      async function credential(callId) {
        const binding = { manager, session, generation: 1, callId };
        const pin = await captureLoopCredentialPin(${JSON.stringify(profile)}, binding);
        return { pin, binding };
      }
      const snapshot = await readDriveNode(${JSON.stringify(fileId)}, await credential("drive-node-read"));
      const content = await readDriveContent(${JSON.stringify(fileId)}, await credential("drive-content-read"));
      const mutation = await moveDriveNode(snapshot, {
        spaceId: "drive-space-b",
        parentId: ${JSON.stringify(targetParentId)},
        name: "renamed.md",
        profile: undefined,
      }, await credential("drive-move-rename"));
      console.log(JSON.stringify({ snapshot, content, mutation }));
    `;
    const result = await runCliProgram(env, program);

    expect(result).toMatchObject({
      snapshot: {
        metadata: {
          id: fileId,
          name: "source.md",
          spaceId: "drive-space-a",
          parentId: "0",
          kind: "blob",
          mimeType: "text/markdown",
        },
        scope: { profile, gateway: baseUrl, identity: { type: "bot" } },
      },
      content: { text: textBody, contentType: "text/markdown" },
      mutation: {
        fileId,
        status: "complete",
        steps: [
          { action: "move", status: "confirmed" },
          { action: "rename", status: "confirmed" },
        ],
      },
    });

    const moveRequest = requests.find((request) => request.path.endsWith("/move"));
    const renameRequest = requests.find((request) => request.path.endsWith("/rename"));
    expect(moveRequest).toBeDefined();
    expect(renameRequest).toBeDefined();
    expect(moveRequest?.body).toContain(targetParentId);
    expect(moveRequest?.body).toContain("drive-space-b");
    expect(renameRequest?.body).toContain("renamed.md");
    expect(requests.filter((request) => request.path === `/v1/bot/drive/files/${fileId}`)).toHaveLength(5);
    expect(requests.filter((request) => request.path !== "/signed-content").every((request) => request.authorized)).toBe(true);
    expect(requests.find((request) => request.path === "/signed-content")?.authorized).toBe(false);
  });
}, 30000);

test("reports an unknown move once and stops before rename rather than retrying", async () => {
  await withDriveGateway({ failMove: true }, async ({ env, requests }) => {
    const loopBackendUrl = moduleUrl("../src/loop-backend.ts");
    const driveCrudUrl = moduleUrl("../src/drive-crud.ts");
    const program = `
      import { captureLoopCredentialPin } from ${JSON.stringify(loopBackendUrl)};
      import { moveDriveNode, readDriveNode } from ${JSON.stringify(driveCrudUrl)};
      const manager = {};
      const session = {};
      async function credential(callId) {
        const binding = { manager, session, generation: 2, callId };
        const pin = await captureLoopCredentialPin(${JSON.stringify(profile)}, binding);
        return { pin, binding };
      }
      const snapshot = await readDriveNode(${JSON.stringify(fileId)}, await credential("drive-node-read"));
      const result = await moveDriveNode(snapshot, {
        spaceId: "drive-space-b",
        parentId: ${JSON.stringify(targetParentId)},
        name: "renamed.md",
        profile: ${JSON.stringify(profile)},
      }, await credential("drive-move-rename"));
      console.log(JSON.stringify(result));
    `;
    const result = await runCliProgram(env, program);

    expect(result).toMatchObject({
      fileId,
      status: "unknown",
      steps: [
        { action: "move", status: "unknown" },
        { action: "rename", status: "not-submitted" },
      ],
    });
    expect(requests.filter((request) => request.path.endsWith("/move"))).toHaveLength(1);
    expect(requests.some((request) => request.path.endsWith("/rename"))).toBe(false);
  });
}, 30000);

test("detects a Drive node change after the read snapshot and rejects mutation before submission", async () => {
  await withDriveGateway({ mutateNodeOnMetadataRead: 2 }, async ({ env, requests }) => {
    const loopBackendUrl = moduleUrl("../src/loop-backend.ts");
    const driveCrudUrl = moduleUrl("../src/drive-crud.ts");
    const program = `
      import { captureLoopCredentialPin } from ${JSON.stringify(loopBackendUrl)};
      import { moveDriveNode, readDriveNode } from ${JSON.stringify(driveCrudUrl)};
      const manager = {};
      const session = {};
      async function credential(callId) {
        const binding = { manager, session, generation: 3, callId };
        const pin = await captureLoopCredentialPin(${JSON.stringify(profile)}, binding);
        return { pin, binding };
      }
      const snapshot = await readDriveNode(${JSON.stringify(fileId)}, await credential("drive-node-read"));
      const result = await moveDriveNode(snapshot, {
        spaceId: "drive-space-b",
        parentId: ${JSON.stringify(targetParentId)},
        name: "renamed.md",
        profile: ${JSON.stringify(profile)},
      }, await credential("drive-move-rename"));
      console.log(JSON.stringify(result));
    `;
    const result = await runCliProgram(env, program);

    expect(result).toMatchObject({
      fileId,
      status: "rejected",
      steps: [
        { action: "move", status: "rejected" },
        { action: "rename", status: "not-submitted" },
      ],
    });
    expect(requests.filter((request) => request.path.endsWith("/move") || request.path.endsWith("/rename"))).toHaveLength(0);
    expect(requests.filter((request) => request.path === `/v1/bot/drive/files/${fileId}`)).toHaveLength(2);
  });
}, 30000);

test("reads a mounted Docs node using same-pin Docs metadata and content CLI responses", async () => {
  const documentId = "doc-content-fixture";
  await withDriveGateway({
    documentId,
    documentType: "doc",
    nodeOverrides: {
      type: "doc",
      mime_type: "application/vnd.octo.docs",
      ref_id: documentId,
      doc_space_id: "docs-space-fixture",
    },
  }, async ({ baseUrl, env, requests }) => {
    const loopBackendUrl = moduleUrl("../src/loop-backend.ts");
    const driveCrudUrl = moduleUrl("../src/drive-crud.ts");
    const program = `
      import { captureLoopCredentialPin } from ${JSON.stringify(loopBackendUrl)};
      import { readDriveContent } from ${JSON.stringify(driveCrudUrl)};
      const manager = {};
      const session = {};
      const binding = { manager, session, generation: 4, callId: "drive-doc-content-read" };
      const pin = await captureLoopCredentialPin(${JSON.stringify(profile)}, binding);
      const content = await readDriveContent(${JSON.stringify(fileId)}, { pin, binding });
      console.log(JSON.stringify(content));
    `;
    const result = await runCliProgram(env, program);

    expect(result).toMatchObject({
      text: "# Pinned Docs source\n\nBody text",
      contentType: "text/markdown",
      node: {
        metadata: {
          id: fileId,
          kind: "doc",
          documentId,
          documentSpaceId: "docs-space-fixture",
        },
        scope: { profile, gateway: baseUrl, identity: { type: "bot" } },
      },
    });
    expect(requests.some((request) => request.path === `/v1/bot/docs/${documentId}`)).toBe(true);
    expect(requests.some((request) => request.path === `/v1/bot/docs/${documentId}/content`)).toBe(true);
    expect(requests.filter((request) => request.path.includes("/v1/bot/docs/")).every((request) => request.authorized)).toBe(true);
  });
}, 30000);

test("reads mounted HTML through the metadata-provided slug using the real CLI source route", async () => {
  const documentId = "html-content-fixture";
  await withDriveGateway({
    documentId,
    documentType: "html",
    nodeOverrides: {
      type: "doc",
      mime_type: "application/vnd.octo.html",
      ref_id: documentId,
      doc_space_id: "docs-space-fixture",
    },
  }, async ({ baseUrl, env, requests }) => {
    const loopBackendUrl = moduleUrl("../src/loop-backend.ts");
    const driveCrudUrl = moduleUrl("../src/drive-crud.ts");
    const program = `
      import { captureLoopCredentialPin } from ${JSON.stringify(loopBackendUrl)};
      import { readDriveContent } from ${JSON.stringify(driveCrudUrl)};
      const manager = {};
      const session = {};
      const binding = { manager, session, generation: 5, callId: "drive-html-content-read" };
      const pin = await captureLoopCredentialPin(${JSON.stringify(profile)}, binding);
      const content = await readDriveContent(${JSON.stringify(fileId)}, { pin, binding });
      console.log(JSON.stringify(content));
    `;
    const result = await runCliProgram(env, program);

    expect(result).toMatchObject({
      text: "<h1>Pinned HTML source</h1>",
      contentType: "text/html",
      node: {
        metadata: { id: fileId, kind: "doc", documentId },
        scope: { profile, gateway: baseUrl, identity: { type: "bot" } },
      },
    });
    expect(requests.some((request) => request.path === `/v1/bot/docs/${documentId}`)).toBe(true);
    expect(requests.some((request) => request.path === "/docs-html/v1/docs/drive-html-fixture/source")).toBe(true);
    expect(requests.some((request) => request.path === `/v1/bot/docs/${documentId}/content`)).toBe(false);
    expect(requests.filter((request) => request.path.includes("source")).every((request) => request.authorized)).toBe(true);
  });
}, 30000);

test("rejects an explicitly different destination profile before any Drive write", async () => {
  await withDriveGateway({}, async ({ env, requests }) => {
    const loopBackendUrl = moduleUrl("../src/loop-backend.ts");
    const driveCrudUrl = moduleUrl("../src/drive-crud.ts");
    const program = `
      import { captureLoopCredentialPin } from ${JSON.stringify(loopBackendUrl)};
      import { moveDriveNode, readDriveNode } from ${JSON.stringify(driveCrudUrl)};
      const manager = {};
      const session = {};
      async function credential(callId) {
        const binding = { manager, session, generation: 6, callId };
        const pin = await captureLoopCredentialPin(${JSON.stringify(profile)}, binding);
        return { pin, binding };
      }
      const snapshot = await readDriveNode(${JSON.stringify(fileId)}, await credential("drive-node-read"));
      let message = "";
      try {
        await moveDriveNode(snapshot, {
          spaceId: "drive-space-b",
          parentId: ${JSON.stringify(targetParentId)},
          name: "renamed.md",
          profile: "different-profile",
        }, await credential("drive-move-rename"));
      } catch (error) {
        message = error instanceof Error ? error.message : String(error);
      }
      console.log(JSON.stringify({ message }));
    `;
    const result = await runCliProgram(env, program);

    expect(result).toMatchObject({ message: "Drive source and destination profiles differ; cross-identity moves are refused" });
    expect(requests.filter((request) => request.path.endsWith("/move") || request.path.endsWith("/rename"))).toHaveLength(0);
  });
}, 30000);

test("preserves a confirmed move as partial when the subsequent rename is unknown", async () => {
  await withDriveGateway({ failRename: true }, async ({ env, requests }) => {
    const loopBackendUrl = moduleUrl("../src/loop-backend.ts");
    const driveCrudUrl = moduleUrl("../src/drive-crud.ts");
    const program = `
      import { captureLoopCredentialPin } from ${JSON.stringify(loopBackendUrl)};
      import { moveDriveNode, readDriveNode } from ${JSON.stringify(driveCrudUrl)};
      const manager = {};
      const session = {};
      async function credential(callId) {
        const binding = { manager, session, generation: 7, callId };
        const pin = await captureLoopCredentialPin(${JSON.stringify(profile)}, binding);
        return { pin, binding };
      }
      const snapshot = await readDriveNode(${JSON.stringify(fileId)}, await credential("drive-node-read"));
      const result = await moveDriveNode(snapshot, {
        spaceId: "drive-space-b",
        parentId: ${JSON.stringify(targetParentId)},
        name: "renamed.md",
        profile: ${JSON.stringify(profile)},
      }, await credential("drive-move-rename"));
      console.log(JSON.stringify(result));
    `;
    const result = await runCliProgram(env, program);

    expect(result).toMatchObject({
      fileId,
      status: "partial",
      steps: [
        { action: "move", status: "confirmed" },
        { action: "rename", status: "unknown" },
      ],
    });
    expect(requests.filter((request) => request.path.endsWith("/move"))).toHaveLength(1);
    expect(requests.filter((request) => request.path.endsWith("/rename"))).toHaveLength(1);
  });
}, 30000);

test("leaves binary downloads to the CLI instead of attempting to render bytes as text", async () => {
  await withDriveGateway({
    nodeOverrides: { name: "archive.bin", mime_type: "application/octet-stream" },
  }, async ({ env, requests }) => {
    const loopBackendUrl = moduleUrl("../src/loop-backend.ts");
    const driveCrudUrl = moduleUrl("../src/drive-crud.ts");
    const program = `
      import { captureLoopCredentialPin } from ${JSON.stringify(loopBackendUrl)};
      import { readDriveContent } from ${JSON.stringify(driveCrudUrl)};
      const binding = { manager: {}, session: {}, generation: 8, callId: "drive-binary-read" };
      const pin = await captureLoopCredentialPin(${JSON.stringify(profile)}, binding);
      let message = "";
      try {
        await readDriveContent(${JSON.stringify(fileId)}, { pin, binding });
      } catch (error) {
        message = error instanceof Error ? error.message : String(error);
      }
      console.log(JSON.stringify({ message }));
    `;
    const result = await runCliProgram(env, program);

    expect(result).toMatchObject({
      message: expect.stringContaining("use octo-cli to download binary files"),
    });
    expect(requests.filter((request) => request.path.endsWith("/download"))).toHaveLength(0);
  });
}, 30000);
