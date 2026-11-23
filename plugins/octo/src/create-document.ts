import { mkdtempSync, rmSync, writeFileSync } from "node:fs";

import type { OctoCliEnvironment, OctoCliEnvelope } from "./backend.ts";
import { isRecord, resolveOctoCliGateway, runOctoCliEnvelope } from "./backend.ts";

const SAFE_IDENTITY_FIELDS = ["type", "profile", "robot_id", "bot_kind", "source"] as const;

export interface CreateDocumentIdentity {
  readonly type?: string;
  readonly profile?: string;
  readonly robot_id?: string;
  readonly bot_kind?: string;
  readonly source?: string;
}

interface CreationScope {
  readonly identity: CreateDocumentIdentity;
  readonly profile: string | null;
  readonly gateway: string | null;
}

interface CreateMountedDocumentFailure extends CreationScope {
  readonly ok: false;
  readonly error: string;
  readonly documentId?: string;
  readonly mountId?: string;
  readonly onlineUrl?: string;
  readonly webUrl?: string;
  readonly warning?: string;
}

interface CreateDriveFileFailure extends CreationScope {
  readonly ok: false;
  readonly error: string;
  readonly fileId?: string;
}

export interface CreateMountedDocumentSuccess extends CreationScope {
  readonly ok: true;
  readonly documentId: string;
  readonly mountId: string;
  /** Editable through the native docs route, with the selected profile preserved. */
  readonly onlineUrl: string;
  /** Browser URL, included only when the resolved gateway is known. */
  readonly webUrl?: string;
  readonly warning?: string;
}

export type CreateMountedDocumentResult = CreateMountedDocumentSuccess | CreateMountedDocumentFailure;

export interface CreateDriveFileSuccess extends CreationScope {
  readonly ok: true;
  readonly fileId: string;
}

export type CreateDriveFileResult = CreateDriveFileSuccess | CreateDriveFileFailure;
export type MountExistingDocumentResult = CreateMountedDocumentResult;

interface MutableCreationScope {
  identity: CreateDocumentIdentity;
  profile: string | null;
  gateway: string | null;
}

function cliEnvironment(profile: string | undefined): OctoCliEnvironment {
  return { values: {}, profile };
}

function nonSecretIdentity(value: unknown): CreateDocumentIdentity {
  if (!isRecord(value)) return {};
  const identity: Record<string, string> = {};
  for (const field of SAFE_IDENTITY_FIELDS) {
    const candidate = value[field];
    if (typeof candidate === "string") identity[field] = candidate;
  }
  return identity;
}

function captureIdentity(
  scope: MutableCreationScope,
  envelope: OctoCliEnvelope,
  requestedProfile: string | undefined,
): void {
  const identity = nonSecretIdentity(envelope.identity);
  if (Object.keys(identity).length === 0) throw new Error("octo-cli did not return a usable non-secret identity");
  scope.identity = identity;
  scope.profile = requestedProfile ?? identity.profile ?? scope.profile;
  if (requestedProfile !== undefined && identity.profile !== requestedProfile) {
    throw new Error(`octo-cli resolved profile ${identity.profile ?? "<none>"} instead of the requested profile`);
  }
}

function scopeFor(profile: string | undefined): MutableCreationScope {
  return { identity: {}, profile: profile ?? null, gateway: null };
}

function normalizedGateway(value: string | undefined): string | null {
  if (!value) return null;
  try {
    const url = new URL(value);
    if ((url.protocol !== "https:" && url.protocol !== "http:") || url.username || url.password) return null;
    return url.origin;
  } catch {
    return null;
  }
}

function requireRecord(value: unknown, description: string): Record<string, unknown> {
  if (!isRecord(value)) throw new Error(`octo-cli returned invalid ${description}`);
  return value;
}

function requireString(value: unknown, description: string): string {
  if (typeof value !== "string" || value.length === 0) {
    throw new Error(`octo-cli returned invalid ${description}`);
  }
  return value;
}
function temporaryDirectory(prefix: string): string {
  const runtime = globalThis as typeof globalThis & {
    process?: { env?: Record<string, string | undefined> };
  };
  const base = (runtime.process?.env?.TMPDIR || runtime.process?.env?.TEMP || "/tmp").replace(/\/+$/, "");
  return mkdtempSync(`${base}/${prefix}`);
}

function temporaryFilePath(directory: string, filename: string): string {
  return `${directory.replace(/\/+$/, "")}/${filename}`;
}

function filenameExtension(name: string): string {
  const lastSeparator = Math.max(name.lastIndexOf("/"), name.lastIndexOf("\\"));
  const dot = name.lastIndexOf(".");
  return dot > lastSeparator ? name.slice(dot) : "";
}

function nativeDocumentUrl(documentId: string, profile: string | null): string {
  const url = new URL(`octo://docs/${encodeURIComponent(documentId)}`);
  if (profile !== null) url.searchParams.set("profile", profile);
  return url.toString();
}

function browserDocumentUrl(gateway: string | null, documentId: string, documentSpaceId: string | undefined): string | undefined {
  if (!gateway || !documentSpaceId) return undefined;
  const url = new URL(`/d/${encodeURIComponent(documentId)}`, gateway);
  url.searchParams.set("sp", documentSpaceId);
  return url.toString();
}

function gatewayWarning(gateway: string | null, documentSpaceId?: string): string | undefined {
  if (!gateway) return "The resolved API gateway was unavailable; only the editable native URL is available.";
  if (!documentSpaceId) return "The document's actual Octo Space was unavailable; only the editable native URL is available.";
  return undefined;
}

function safeError(error: unknown): string {
  let message = error instanceof Error ? error.message : String(error);
  const runtime = globalThis as typeof globalThis & {
    process?: { env?: Record<string, string | undefined> };
  };
  for (const name of ["OCTO_TOKEN", "OCTO_BOT_TOKEN", "OCTO_TASK_TOKEN"] as const) {
    const secret = runtime.process?.env?.[name];
    if (secret) message = message.split(secret).join("[redacted]");
  }
  return message || "unknown error";
}

function documentFailure(
  scope: MutableCreationScope,
  stage: string,
  error: unknown,
  documentId?: string,
  mountId?: string,
  documentSpaceId?: string,
): CreateMountedDocumentResult {
  const onlineUrl = documentId ? nativeDocumentUrl(documentId, scope.profile) : undefined;
  const webUrl = documentId ? browserDocumentUrl(scope.gateway, documentId, documentSpaceId) : undefined;
  const warning = documentId ? gatewayWarning(scope.gateway, documentSpaceId) : undefined;
  return {
    ok: false,
    error: `${stage}: ${safeError(error)}`,
    identity: scope.identity,
    profile: scope.profile,
    gateway: scope.gateway,
    ...(documentId ? { documentId } : {}),
    ...(mountId ? { mountId } : {}),
    ...(onlineUrl ? { onlineUrl } : {}),
    ...(webUrl ? { webUrl } : {}),
    ...(warning ? { warning } : {}),
  };
}

async function resolveGateway(scope: MutableCreationScope, profile: string | undefined, signal: AbortSignal | undefined, environment: OctoCliEnvironment): Promise<void> {
  const gateway = await resolveOctoCliGateway(profile, signal, environment);
  scope.gateway = normalizedGateway(gateway);
}

function withTemporaryMarkdown<T>(markdown: string, action: (filePath: string) => Promise<T>): Promise<T> {
  const directory = temporaryDirectory("omp-octo-doc-");
  try {
    const filePath = temporaryFilePath(directory, "document.md");
    writeFileSync(filePath, markdown, { encoding: "utf8", flag: "wx" });
    return action(filePath).finally(() => rmSync(directory, { recursive: true, force: true }));
  } catch (error) {
    rmSync(directory, { recursive: true, force: true });
    throw error;
  }
}

/** Create an editable Docs document, import its Markdown body, then mount it in Drive. */
export async function createMountedDocument(
  spaceId: string,
  parentId: string,
  title: string,
  markdown: string,
  profile?: string,
  signal?: AbortSignal,
): Promise<CreateMountedDocumentResult> {
  const scope = scopeFor(profile);
  const environment = cliEnvironment(profile);
  try {
    await resolveGateway(scope, profile, signal, environment);
  } catch (error) {
    if (signal?.aborted) return documentFailure(scope, "Could not resolve the selected Octo identity", error);
    // Gateway discovery is informational; every mutating call still uses the same explicit profile.
  }

  let documentId: string | undefined;
  let documentSpaceId: string | undefined;
  try {
    const created = await runOctoCliEnvelope(
      ["docs", "create", "--title", title, "--docType", "doc", "--no-retry"],
      undefined,
      signal,
      environment,
    );
    const data = requireRecord(created.data, "document creation receipt");
    documentId = requireString(data.docId, "created document id");
    if (typeof data.spaceId === "string" && data.spaceId.length > 0) documentSpaceId = data.spaceId;
    captureIdentity(scope, created, profile);
    if (!documentSpaceId) throw new Error("octo-cli returned no document Space id");
  } catch (error) {
    return documentFailure(scope, "Document creation failed", error, documentId, undefined, documentSpaceId);
  }

  try {
    await withTemporaryMarkdown(markdown, async (filePath) => {
      // This imports Markdown into the Docs body; it does not create a Drive blob.
      const imported = await runOctoCliEnvelope(
        ["docs", "import", documentId!, "--file", filePath, "--no-retry"],
        undefined,
        signal,
        environment,
      );
      captureIdentity(scope, imported, profile);
    });
  } catch (error) {
    return documentFailure(scope, "Markdown body import failed for the created document", error, documentId, undefined, documentSpaceId);
  }

  let mountId: string | undefined;
  try {
    const mounted = await runOctoCliEnvelope(
      [
        "drive",
        "doc",
        "mount",
        "--space-id",
        spaceId,
        "--parent-id",
        parentId,
        "--doc-id",
        documentId,
        "--no-retry",
      ],
      undefined,
      signal,
      environment,
    );
    const data = requireRecord(mounted.data, "document mount receipt");
    mountId = requireString(data.id, "document mount id");
    captureIdentity(scope, mounted, profile);
  } catch (error) {
    return documentFailure(scope, "Drive mount failed for the created document", error, documentId, mountId, documentSpaceId);
  }

  const onlineUrl = nativeDocumentUrl(documentId, scope.profile);
  const webUrl = browserDocumentUrl(scope.gateway, documentId, documentSpaceId);
  const warning = gatewayWarning(scope.gateway, documentSpaceId);
  return {
    ok: true,
    documentId,
    mountId,
    onlineUrl,
    identity: scope.identity,
    profile: scope.profile,
    gateway: scope.gateway,
    ...(webUrl ? { webUrl } : {}),
    ...(warning ? { warning } : {}),
  };
}
/** Mount an existing online document into Drive without creating or importing it. */
export async function mountExistingDocument(
  spaceId: string,
  parentId: string,
  documentId: string,
  profile?: string,
  signal?: AbortSignal,
): Promise<MountExistingDocumentResult> {
  const scope = scopeFor(profile);
  const environment = cliEnvironment(profile);
  try {
    await resolveGateway(scope, profile, signal, environment);
  } catch (error) {
    if (signal?.aborted) {
      return documentFailure(scope, "Could not resolve the selected Octo identity", error, documentId);
    }
  }

  let mountId: string | undefined;
  let documentSpaceId: string | undefined;
  try {
    const mounted = await runOctoCliEnvelope(
      [
        "drive",
        "doc",
        "mount",
        "--space-id",
        spaceId,
        "--parent-id",
        parentId,
        "--doc-id",
        documentId,
        "--no-retry",
      ],
      undefined,
      signal,
      environment,
    );
    const data = requireRecord(mounted.data, "document mount receipt");
    mountId = requireString(data.id, "document mount id");
    if (typeof data.doc_id === "string" && data.doc_id !== documentId) {
      throw new Error(`octo-cli mounted document ${data.doc_id} instead of ${documentId}`);
    }
    if (typeof data.doc_space_id === "string" && data.doc_space_id.length > 0) {
      documentSpaceId = data.doc_space_id;
    }
    captureIdentity(scope, mounted, profile);
  } catch (error) {
    return documentFailure(scope, "Drive mount failed for the existing document", error, documentId, mountId, documentSpaceId);
  }

  const onlineUrl = nativeDocumentUrl(documentId, scope.profile);
  const webUrl = browserDocumentUrl(scope.gateway, documentId, documentSpaceId);
  const warning = gatewayWarning(scope.gateway, documentSpaceId);
  return {
    ok: true,
    documentId,
    mountId,
    onlineUrl,
    identity: scope.identity,
    profile: scope.profile,
    gateway: scope.gateway,
    ...(webUrl ? { webUrl } : {}),
    ...(warning ? { warning } : {}),
  };
}


/** Upload UTF-8 text as a Drive file through Octo's supported upload workflow. */
export async function createDriveFile(
  spaceId: string,
  parentId: string,
  name: string,
  content: string,
  profile?: string,
  signal?: AbortSignal,
): Promise<CreateDriveFileResult> {
  const scope = scopeFor(profile);
  const environment = cliEnvironment(profile);
  try {
    await resolveGateway(scope, profile, signal, environment);
  } catch (error) {
    if (signal?.aborted) {
      return { ok: false, error: `Could not resolve the selected Octo identity: ${safeError(error)}`, ...scope };
    }
  }

  let fileId: string | undefined;
  let temporaryDirectoryPath: string | undefined;
  let uploadError: unknown;
  let failed = false;
  try {
    temporaryDirectoryPath = temporaryDirectory("omp-octo-drive-");
    const extension = filenameExtension(name);
    const safeExtension = /^\.[A-Za-z0-9]{1,32}$/.test(extension) ? extension : ".txt";
    const filePath = temporaryFilePath(temporaryDirectoryPath, `content${safeExtension}`);
    writeFileSync(filePath, content, { encoding: "utf8", flag: "wx" });
    const uploaded = await runOctoCliEnvelope(
      [
        "drive",
        "upload",
        "file",
        filePath,
        "--space-id",
        spaceId,
        "--parent-id",
        parentId,
        "--name",
        name,
        "--no-retry",
      ],
      undefined,
      signal,
      environment,
    );
    const data = requireRecord(uploaded.data, "Drive file upload receipt");
    fileId = requireString(data.id, "uploaded Drive file id");
    captureIdentity(scope, uploaded, profile);
  } catch (error) {
    failed = true;
    uploadError = error;
  }

  if (temporaryDirectoryPath) {
    try {
      rmSync(temporaryDirectoryPath, { recursive: true, force: true });
    } catch (error) {
      uploadError = failed
        ? new Error(`${safeError(uploadError)}; temporary file cleanup failed: ${safeError(error)}`)
        : error;
      failed = true;
    }
  }

  if (failed) {
    return {
      ok: false,
      error: `Drive file upload failed: ${safeError(uploadError)}`,
      identity: scope.identity,
      profile: scope.profile,
      gateway: scope.gateway,
      ...(fileId ? { fileId } : {}),
    };
  }
  if (!fileId) {
    return {
      ok: false,
      error: "Drive file upload did not return a file id",
      identity: scope.identity,
      profile: scope.profile,
      gateway: scope.gateway,
    };
  }

  return {
    ok: true,
    fileId,
    identity: scope.identity,
    profile: scope.profile,
    gateway: scope.gateway,
  };
}
