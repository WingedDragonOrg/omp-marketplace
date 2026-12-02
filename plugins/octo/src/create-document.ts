import { mkdtempSync, rmSync, writeFileSync } from "node:fs";

import { isRecord, OctoCliError } from "./backend.ts";
import type { DriveCredentialBinding } from "./drive-crud.ts";
import {
  LoopCredentialPinConfirmedResponseError,
  runLoopCliWithCredentialPin,
  sameLoopIdentity,
  type LoopCredentialPinRunResult,
} from "./loop-backend.ts";

const SAFE_IDENTITY_FIELDS = ["type", "profile", "robot_id", "robot_id_claimed", "bot_kind", "source"] as const;
const DOCUMENT_OPERATIONS = ["create", "import", "mount"] as const;

export interface CreateDocumentIdentity {
  readonly type?: string;
  readonly profile?: string;
  readonly robot_id?: string;
  readonly robot_id_claimed?: string;
  readonly bot_kind?: string;
  readonly source?: string;
}

export type CreateOperation = "create" | "import" | "mount" | "upload";
export type CreateStepStatus = "confirmed" | "confirmed-unverified" | "rejected" | "unknown" | "not-submitted";
export type CreateOutcome = "complete" | "rejected" | "unknown" | "partial";

export interface CreateOperationStep {
  readonly operation: CreateOperation;
  readonly status: CreateStepStatus;
  readonly diagnostic?: string;
}

interface CreationScope {
  readonly identity: CreateDocumentIdentity;
  readonly profile: string | null;
  readonly gateway: string | null;
}

interface CreateMountedDocumentFailure extends CreationScope {
  readonly ok: false;
  readonly outcome: Exclude<CreateOutcome, "complete">;
  readonly error: string;
  readonly steps: readonly CreateOperationStep[];
  readonly documentId?: string;
  readonly mountId?: string;
  readonly onlineUrl?: string;
  readonly webUrl?: string;
  readonly warning?: string;
}

interface CreateDriveFileFailure extends CreationScope {
  readonly ok: false;
  readonly outcome: Exclude<CreateOutcome, "complete">;
  readonly error: string;
  readonly steps: readonly CreateOperationStep[];
  readonly fileId?: string;
}

export interface CreateMountedDocumentSuccess extends CreationScope {
  readonly ok: true;
  readonly outcome: "complete";
  readonly steps: readonly CreateOperationStep[];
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
  readonly outcome: "complete";
  readonly steps: readonly CreateOperationStep[];
  readonly fileId: string;
  readonly warning?: string;
}

export type CreateDriveFileResult = CreateDriveFileSuccess | CreateDriveFileFailure;
export type MountExistingDocumentResult = CreateMountedDocumentResult;

interface MutableCreationScope {
  identity: CreateDocumentIdentity;
  profile: string | null;
  gateway: string | null;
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

function creationScope(credential: DriveCredentialBinding): MutableCreationScope {
  const { pin, binding } = credential;
  if (
    !pin?.identity || !pin.gateway ||
    !binding || typeof binding.manager !== "object" || binding.manager === null ||
    typeof binding.session !== "object" || binding.session === null ||
    !Number.isInteger(binding.generation) || typeof binding.callId !== "string" || !binding.callId
  ) {
    throw new Error("Document and Drive creation require a captured Octo credential pin and native call binding");
  }
  const gateway = normalizedGateway(pin.gateway);
  if (!gateway) throw new Error("The pinned Octo gateway is invalid; creation was not submitted");
  const identity = nonSecretIdentity(pin.identity);
  if (Object.keys(identity).length === 0) throw new Error("The pinned Octo identity is unavailable; creation was not submitted");
  return { identity, profile: pin.profile ?? null, gateway };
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

function creationStatus(error: unknown): CreateStepStatus {
  if (error instanceof LoopCredentialPinConfirmedResponseError) return "confirmed-unverified";
  if (error instanceof OctoCliError && error.certainty === "rejected") return "rejected";
  return "unknown";
}

function notSubmittedSteps(operations: readonly CreateOperation[], diagnostic: string): CreateOperationStep[] {
  return operations.map((operation) => ({ operation, status: "not-submitted", diagnostic }));
}

function confirmedData(error: unknown): unknown {
  if (!(error instanceof LoopCredentialPinConfirmedResponseError) || !isRecord(error.result)) return undefined;
  return error.result.data;
}

function dataString(value: unknown, field: string): string | undefined {
  if (!isRecord(value) || typeof value[field] !== "string" || value[field] === "") return undefined;
  return value[field] as string;
}

async function runBoundMutation(
  args: string[],
  credential: DriveCredentialBinding,
  signal?: AbortSignal,
): Promise<LoopCredentialPinRunResult> {
  const result = await runLoopCliWithCredentialPin(args, undefined, credential.pin, credential.binding, signal);
  if (
    result.profile !== credential.pin.profile ||
    result.gateway !== credential.pin.gateway ||
    !sameLoopIdentity(result.identity, credential.pin.identity)
  ) {
    throw new LoopCredentialPinConfirmedResponseError(
      "The creation response did not match the pinned profile, gateway, and identity.",
      { data: result.envelope.data },
    );
  }
  return result;
}

function documentFailure(
  scope: MutableCreationScope,
  stage: string,
  error: unknown,
  operation: CreateOperation,
  preceding: readonly CreateOperationStep[],
  remaining: readonly CreateOperation[],
  documentId?: string,
  mountId?: string,
  documentSpaceId?: string,
  forcedStatus?: CreateStepStatus,
): CreateMountedDocumentResult {
  const status = forcedStatus ?? creationStatus(error);
  const diagnostic = `${stage}: ${safeError(error)}`;
  const steps = [
    ...preceding,
    { operation, status, diagnostic },
    ...notSubmittedSteps(remaining, `Stopped because ${operation} did not complete`),
  ];
  const precedingConfirmed = preceding.some((step) => step.status === "confirmed" || step.status === "confirmed-unverified");
  const outcome: Exclude<CreateOutcome, "complete"> = precedingConfirmed
    ? "partial"
    : status === "rejected"
    ? "rejected"
    : "unknown";
  const onlineUrl = documentId ? nativeDocumentUrl(documentId, scope.profile) : undefined;
  const webUrl = documentId ? browserDocumentUrl(scope.gateway, documentId, documentSpaceId) : undefined;
  const warning = documentId ? gatewayWarning(scope.gateway, documentSpaceId) : undefined;
  return {
    ok: false,
    outcome,
    error: diagnostic,
    steps,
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

function partialDocumentResult(
  scope: MutableCreationScope,
  message: string,
  preceding: readonly CreateOperationStep[],
  remaining: readonly CreateOperation[],
  documentId: string,
  documentSpaceId?: string,
  mountId?: string,
): CreateMountedDocumentFailure {
  const steps = [...preceding, ...notSubmittedSteps(remaining, message)];
  const onlineUrl = nativeDocumentUrl(documentId, scope.profile);
  const webUrl = browserDocumentUrl(scope.gateway, documentId, documentSpaceId);
  const warning = gatewayWarning(scope.gateway, documentSpaceId);
  return {
    ok: false,
    outcome: "partial",
    error: message,
    steps,
    identity: scope.identity,
    profile: scope.profile,
    gateway: scope.gateway,
    documentId,
    ...(mountId ? { mountId } : {}),
    onlineUrl,
    ...(webUrl ? { webUrl } : {}),
    ...(warning ? { warning } : {}),
  };
}

function uploadedFileFailure(
  scope: MutableCreationScope,
  error: unknown,
  status: CreateStepStatus,
  fileId?: string,
): CreateDriveFileFailure {
  return {
    ok: false,
    outcome: status === "rejected" ? "rejected" : "unknown",
    error: `Drive file upload failed: ${safeError(error)}`,
    steps: [{ operation: "upload", status, diagnostic: safeError(error) }],
    identity: scope.identity,
    profile: scope.profile,
    gateway: scope.gateway,
    ...(fileId ? { fileId } : {}),
  };
}

/** Create an editable Docs document, import its Markdown body, then mount it in Drive. */
export async function createMountedDocument(
  spaceId: string,
  parentId: string,
  title: string,
  markdown: string,
  credential: DriveCredentialBinding,
  signal?: AbortSignal,
): Promise<CreateMountedDocumentResult> {
  const scope = creationScope(credential);
  let documentId: string | undefined;
  let documentSpaceId: string | undefined;
  let created: LoopCredentialPinRunResult;
  try {
    created = await runBoundMutation(
      ["docs", "create", "--title", title, "--docType", "doc"],
      credential,
      signal,
    );
  } catch (error) {
    const receipt = confirmedData(error);
    documentId = dataString(receipt, "docId");
    documentSpaceId = dataString(receipt, "spaceId");
    return documentFailure(scope, "Document creation failed", error, "create", [], DOCUMENT_OPERATIONS.slice(1), documentId, undefined, documentSpaceId);
  }

  try {
    const data = requireRecord(created.envelope.data, "document creation receipt");
    documentId = requireString(data.docId, "created document id");
    if (typeof data.spaceId === "string" && data.spaceId.length > 0) documentSpaceId = data.spaceId;
  } catch (error) {
    return documentFailure(
      scope,
      "Document creation was accepted but its receipt could not be verified",
      error,
      "create",
      [],
      DOCUMENT_OPERATIONS.slice(1),
      documentId,
      undefined,
      documentSpaceId,
      "confirmed-unverified",
    );
  }
  const createdStep: CreateOperationStep = { operation: "create", status: "confirmed" };
  if (!documentSpaceId) {
    return partialDocumentResult(
      scope,
      "The document was created, but octo-cli returned no document Space id; later steps were not submitted.",
      [createdStep],
      DOCUMENT_OPERATIONS.slice(1),
      documentId,
    );
  }
  if (created.cleanupFailed) {
    return partialDocumentResult(
      scope,
      "The document was created, but its private credential snapshot could not be removed; later steps were not submitted.",
      [createdStep],
      DOCUMENT_OPERATIONS.slice(1),
      documentId,
      documentSpaceId,
    );
  }

  let importResult: LoopCredentialPinRunResult;
  let markdownFileCleanupError: unknown;
  try {
    const directory = temporaryDirectory("omp-octo-doc-");
    const filePath = temporaryFilePath(directory, "document.md");
    try {
      writeFileSync(filePath, markdown, { encoding: "utf8", flag: "wx" });
      importResult = await runBoundMutation(["docs", "import", documentId, "--file", filePath], credential, signal);
    } finally {
      try {
        rmSync(directory, { recursive: true, force: true });
      } catch (error) {
        markdownFileCleanupError = error;
      }
    }
  } catch (error) {
    const diagnostic = markdownFileCleanupError
      ? new Error(`${safeError(error)}; temporary Markdown cleanup failed: ${safeError(markdownFileCleanupError)}`, { cause: error })
      : error;
    return documentFailure(
      scope,
      "Markdown body import failed for the created document",
      diagnostic,
      "import",
      [createdStep],
      DOCUMENT_OPERATIONS.slice(2),
      documentId,
      undefined,
      documentSpaceId,
    );
  }

  const importedStep: CreateOperationStep = { operation: "import", status: "confirmed" };
  if (importResult.cleanupFailed || markdownFileCleanupError) {
    const cleanupDetail = importResult.cleanupFailed
      ? "the private credential snapshot could not be removed"
      : `the temporary Markdown file could not be removed: ${safeError(markdownFileCleanupError)}`;
    return partialDocumentResult(
      scope,
      `The document and Markdown import were confirmed, but ${cleanupDetail}; Drive mounting was not submitted.`,
      [createdStep, importedStep],
      DOCUMENT_OPERATIONS.slice(2),
      documentId,
      documentSpaceId,
    );
  }

  let mounted: LoopCredentialPinRunResult;
  let mountId: string | undefined;
  try {
    mounted = await runBoundMutation(
      ["drive", "doc", "mount", "--space-id", spaceId, "--parent-id", parentId, "--doc-id", documentId],
      credential,
      signal,
    );
  } catch (error) {
    mountId = dataString(confirmedData(error), "id");
    return documentFailure(
      scope,
      "Drive mount failed for the created document",
      error,
      "mount",
      [createdStep, importedStep],
      [],
      documentId,
      mountId,
      documentSpaceId,
    );
  }

  try {
    mountId = requireString(requireRecord(mounted.envelope.data, "document mount receipt").id, "document mount id");
  } catch (error) {
    return documentFailure(
      scope,
      "Drive mounting was accepted but its receipt could not be verified",
      error,
      "mount",
      [createdStep, importedStep],
      [],
      documentId,
      undefined,
      documentSpaceId,
      "confirmed-unverified",
    );
  }

  const onlineUrl = nativeDocumentUrl(documentId, scope.profile);
  const webUrl = browserDocumentUrl(scope.gateway, documentId, documentSpaceId);
  const warning = mounted.cleanupFailed
    ? "The document was mounted, but its private credential snapshot could not be removed."
    : gatewayWarning(scope.gateway, documentSpaceId);
  return {
    ok: true,
    outcome: "complete",
    steps: [createdStep, importedStep, { operation: "mount", status: "confirmed" }],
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
  credential: DriveCredentialBinding,
  signal?: AbortSignal,
): Promise<MountExistingDocumentResult> {
  const scope = creationScope(credential);
  let mounted: LoopCredentialPinRunResult;
  let mountId: string | undefined;
  let documentSpaceId: string | undefined;
  try {
    mounted = await runBoundMutation(
      ["drive", "doc", "mount", "--space-id", spaceId, "--parent-id", parentId, "--doc-id", documentId],
      credential,
      signal,
    );
  } catch (error) {
    const receipt = confirmedData(error);
    mountId = dataString(receipt, "id");
    documentSpaceId = dataString(receipt, "doc_space_id");
    return documentFailure(scope, "Drive mount failed for the existing document", error, "mount", [], [], documentId, mountId, documentSpaceId);
  }

  let data: Record<string, unknown>;
  try {
    data = requireRecord(mounted.envelope.data, "document mount receipt");
    mountId = requireString(data.id, "document mount id");
    if (typeof data.doc_id === "string" && data.doc_id !== documentId) {
      throw new Error(`octo-cli mounted document ${data.doc_id} instead of ${documentId}`);
    }
    if (typeof data.doc_space_id === "string" && data.doc_space_id.length > 0) {
      documentSpaceId = data.doc_space_id;
    }
  } catch (error) {
    return documentFailure(
      scope,
      "Drive mounting was accepted but its receipt could not be verified",
      error,
      "mount",
      [],
      [],
      documentId,
      mountId,
      documentSpaceId,
      "confirmed-unverified",
    );
  }

  const onlineUrl = nativeDocumentUrl(documentId, scope.profile);
  const webUrl = browserDocumentUrl(scope.gateway, documentId, documentSpaceId);
  const warning = mounted.cleanupFailed
    ? "The document was mounted, but its private credential snapshot could not be removed."
    : gatewayWarning(scope.gateway, documentSpaceId);
  return {
    ok: true,
    outcome: "complete",
    steps: [{ operation: "mount", status: "confirmed" }],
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
  credential: DriveCredentialBinding,
  signal?: AbortSignal,
): Promise<CreateDriveFileResult> {
  const scope = creationScope(credential);
  let temporaryDirectoryPath: string | undefined;
  let uploaded: LoopCredentialPinRunResult;
  try {
    temporaryDirectoryPath = temporaryDirectory("omp-octo-drive-");
    const extension = filenameExtension(name);
    const safeExtension = /^\.[A-Za-z0-9]{1,32}$/.test(extension) ? extension : ".txt";
    const filePath = temporaryFilePath(temporaryDirectoryPath, `content${safeExtension}`);
    writeFileSync(filePath, content, { encoding: "utf8", flag: "wx" });
    uploaded = await runBoundMutation(
      ["drive", "upload", "file", filePath, "--space-id", spaceId, "--parent-id", parentId, "--name", name],
      credential,
      signal,
    );
  } catch (error) {
    if (temporaryDirectoryPath) {
      try {
        rmSync(temporaryDirectoryPath, { recursive: true, force: true });
      } catch (cleanupError) {
        error = new Error(`${safeError(error)}; temporary upload source cleanup failed: ${safeError(cleanupError)}`, { cause: error });
      }
    }
    const fileId = dataString(confirmedData(error), "id");
    return uploadedFileFailure(scope, error, creationStatus(error), fileId);
  }

  let fileId: string | undefined;
  try {
    fileId = requireString(requireRecord(uploaded.envelope.data, "Drive file upload receipt").id, "uploaded Drive file id");
  } catch (error) {
    if (temporaryDirectoryPath) {
      try {
        rmSync(temporaryDirectoryPath, { recursive: true, force: true });
      } catch (cleanupError) {
        error = new Error(`${safeError(error)}; temporary upload source cleanup failed: ${safeError(cleanupError)}`, { cause: error });
      }
    }
    return uploadedFileFailure(scope, error, "confirmed-unverified");
  }

  let sourceCleanupError: unknown;
  if (temporaryDirectoryPath) {
    try {
      rmSync(temporaryDirectoryPath, { recursive: true, force: true });
    } catch (error) {
      sourceCleanupError = error;
    }
  }
  const warnings = [
    uploaded.cleanupFailed ? "the private credential snapshot could not be removed" : undefined,
    sourceCleanupError ? `the temporary upload source could not be removed: ${safeError(sourceCleanupError)}` : undefined,
  ].filter((part): part is string => part !== undefined);
  return {
    ok: true,
    outcome: "complete",
    steps: [{ operation: "upload", status: "confirmed" }],
    fileId,
    identity: scope.identity,
    profile: scope.profile,
    gateway: scope.gateway,
    ...(warnings.length ? { warning: `The file was uploaded, but ${warnings.join("; ")}.` } : {}),
  };
}
