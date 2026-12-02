import { expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

interface GatewayRequest {
  readonly method: string;
  readonly path: string;
  readonly contentType?: string;
  readonly authorized: boolean;
  readonly body: unknown;
}

const token = "bf_create_document_local_fixture";
const robotId = "ob_create_document_fixture";
const profile = "creation-integration";
const documentId = "d_created_integration";
const documentSpaceId = "docs-space-integration";
const mountId = "81001";
const title = "Local CLI integration";
const markdown = "# Local integration\n\nImported through the real CLI.";

test("creates, imports, and mounts through the real Octo CLI against a localhost gateway", async () => {
  const requests: GatewayRequest[] = [];
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(request: Request) {
      const url = new URL(request.url);
      const authorized = request.headers.get("authorization") === `Bearer ${token}`;
      const contentType = request.headers.get("content-type") ?? undefined;
      if (!authorized) return Response.json({ error: { code: "unauthorized", message: "fixture auth failed" } }, { status: 401 });

      if (request.method === "POST" && url.pathname === "/v1/bot/docs") {
        const body: unknown = await request.json();
        requests.push({ method: request.method, path: url.pathname, contentType, authorized, body });
        // docs.create's flat response receipt from the installed CLI schema.
        return Response.json({
          docId: documentId,
          docType: "doc",
          documentName: title,
          folderId: "default-folder",
          ownerId: robotId,
          role: "admin",
          spaceId: documentSpaceId,
          title,
          createdAt: "2026-11-23T00:00:00Z",
        });
      }

      if (request.method === "POST" && url.pathname === `/v1/bot/docs/${documentId}/import/markdown`) {
        const body = await request.text();
        requests.push({ method: request.method, path: url.pathname, contentType, authorized, body });
        return Response.json({ docId: documentId, imported: true });
      }

      if (request.method === "POST" && url.pathname === "/v1/bot/drive/docs") {
        const body: unknown = await request.json();
        requests.push({ method: request.method, path: url.pathname, contentType, authorized, body });
        // drive.doc.mount response schema; ids remain strings in the receipt.
        return Response.json({
          created_at: "2026-11-23T00:00:00Z",
          doc_id: documentId,
          doc_space_id: documentSpaceId,
          id: mountId,
          owner_uid: robotId,
          parent_id: "17",
          source: "user-mount",
          space_id: "drive-space-integration",
          title,
          updated_at: "2026-11-23T00:00:00Z",
        });
      }

      return Response.json({ error: { code: "not_found", message: `unexpected ${request.method} ${url.pathname}` } }, { status: 404 });
    },
  });

  const home = await mkdtemp(join(tmpdir(), "omp-octo-create-cli-"));
  const baseUrl = `http://127.0.0.1:${server.port}`;
  const env: Record<string, string | undefined> = {
    ...process.env,
    HOME: home,
    OCTO_API_BASE_URL: baseUrl,
  };
  for (const name of ["OCTO_CONFIG_DIR", "OCTO_TOKEN", "OCTO_BOT_TOKEN", "OCTO_BOT_ID", "OCTO_TASK_TOKEN", "OCTO_CREDENTIAL_MODE"]) {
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

    const moduleUrl = new URL("../src/create-document.ts", import.meta.url).href;
    const loopBackendUrl = new URL("../src/loop-backend.ts", import.meta.url).href;
    const program = `import { createMountedDocument } from ${JSON.stringify(moduleUrl)}; import { captureLoopCredentialPin } from ${JSON.stringify(loopBackendUrl)}; const binding = { manager: {}, session: {}, generation: 1, callId: "create-document-cli-integration" }; const pin = await captureLoopCredentialPin(${JSON.stringify(profile)}, binding); const result = await createMountedDocument("drive-space-integration", "17", ${JSON.stringify(title)}, ${JSON.stringify(markdown)}, { pin, binding }); console.log(JSON.stringify(result));`;
    const child = Bun.spawn([process.execPath, "-e", program], { env, stdout: "pipe", stderr: "pipe" });
    const [stdout, stderr, exitCode] = await Promise.all([
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
      child.exited,
    ]);
    expect({ exitCode, stderr }).toMatchObject({ exitCode: 0, stderr: "" });
    const result: unknown = JSON.parse(stdout.trim());
    expect(result).toMatchObject({
      ok: true,
      outcome: "complete",
      steps: [
        { operation: "create", status: "confirmed" },
        { operation: "import", status: "confirmed" },
        { operation: "mount", status: "confirmed" },
      ],
      documentId,
      mountId,
      onlineUrl: `octo://docs/${documentId}?profile=${profile}`,
      webUrl: `${baseUrl}/d/${documentId}?sp=${documentSpaceId}`,
      profile,
      gateway: baseUrl,
      identity: { type: "bot" },
    });

    expect(requests).toHaveLength(3);
    expect(requests.every((entry) => entry.authorized)).toBe(true);
    expect(requests.map(({ method, path }) => `${method} ${path}`)).toEqual([
      "POST /v1/bot/docs",
      `POST /v1/bot/docs/${documentId}/import/markdown`,
      "POST /v1/bot/drive/docs",
    ]);
    expect(requests[0].body).toEqual({ docType: "doc", title });
    expect(requests[1]).toMatchObject({ contentType: "text/markdown", body: markdown });
    expect(requests[2].body).toEqual({ doc_id: documentId, parent_id: 17, space_id: "drive-space-integration" });
  } finally {
    server.stop();
    await rm(home, { recursive: true, force: true });
  }
}, 30000);
