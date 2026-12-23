import { mkdtempSync, rmSync, writeFileSync } from "node:fs";

import { isRecord, OctoCliError } from "./backend.ts";
import type { DriveCredentialBinding } from "./drive-crud.ts";
import {
  LoopCredentialPinConfirmedResponseError,
  runLoopCliWithCredentialPin,
  sameLoopIdentity,
  type LoopCredentialPinRunResult,
  type LoopIdentity,
} from "./loop-backend.ts";

const SAFE_IDENTITY_FIELDS = ["type", "profile", "robot_id", "robot_id_claimed", "bot_kind", "source"] as const;
const DOCUMENT_OPERATIONS = ["create", "import"] as const;
const MOUNTED_DOCUMENT_OPERATIONS = [...DOCUMENT_OPERATIONS, "mount"] as const;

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
export type CreateOutcome = "complete" | "rejected" | "unknown" | "partial" | "not-submitted";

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

interface PendingDriveMount {
  readonly status: "unknown" | "retryable";
  readonly identity: LoopIdentity;
  readonly profile: string | null;
  readonly gateway: string;
}

type DriveMountLookup =
  | { readonly status: "found"; readonly mountId: string; readonly documentSpaceId?: string }
  | { readonly status: "absent" }
  | { readonly status: "conflict"; readonly diagnostic: string };

// Keep ambiguous mount POST outcomes across later writes in the same native session.
// An empty listing cannot prove that an unknown request is no longer in flight.
const pendingDriveMounts = new WeakMap<object, Map<string, PendingDriveMount>>();
// Serialize preflight and POST so concurrent calls cannot both mount after empty reads.
const driveMountLocks = new WeakMap<object, Map<string, Promise<void>>>();

async function withDriveMountLock<T>(
  session: object,
  key: string,
  operation: () => Promise<T>,
): Promise<T> {
  let locks = driveMountLocks.get(session);
  if (!locks) {
    locks = new Map();
    driveMountLocks.set(session, locks);
  }
  const previous = locks.get(key);
  const { promise: lock, resolve: release } = Promise.withResolvers<void>();
  locks.set(key, lock);
  if (previous) await previous;
  try {
    return await operation();
  } finally {
    release();
    if (locks.get(key) === lock) locks.delete(key);
  }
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
export type CreateStandaloneDocumentResult =
  | Omit<CreateMountedDocumentSuccess, "mountId">
  | Omit<CreateMountedDocumentFailure, "mountId">;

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

function canonicalDriveParentId(value: string): string {
  if (!/^\d+$/.test(value)) throw new Error("Drive parent ID must be a decimal integer");
  return BigInt(value).toString();
}

function driveMountTargetKey(spaceId: string, parentId: string, documentId: string): string {
  return JSON.stringify([spaceId, /^\d+$/.test(parentId) ? BigInt(parentId).toString() : parentId, documentId]);
}


function pendingMountsFor(credential: DriveCredentialBinding): Map<string, PendingDriveMount> {
  let pending = pendingDriveMounts.get(credential.binding.session);
  if (!pending) {
    pending = new Map();
    pendingDriveMounts.set(credential.binding.session, pending);
  }
  return pending;
}

function rememberPendingMount(
  credential: DriveCredentialBinding,
  scope: MutableCreationScope,
  spaceId: string,
  parentId: string,
  documentId: string,
  status: PendingDriveMount["status"] = "unknown",
): void {
  pendingMountsFor(credential).set(driveMountTargetKey(spaceId, parentId, documentId), {
    status,
    identity: credential.pin.identity,
    profile: scope.profile,
    gateway: scope.gateway ?? "",
  });
}

function clearPendingMount(
  credential: DriveCredentialBinding,
  spaceId: string,
  parentId: string,
  documentId: string,
): void {
  pendingDriveMounts.get(credential.binding.session)?.delete(driveMountTargetKey(spaceId, parentId, documentId));
}

function pendingMountMatches(
  pending: PendingDriveMount,
  credential: DriveCredentialBinding,
  scope: MutableCreationScope,
): boolean {
  return pending.profile === scope.profile &&
    pending.gateway === scope.gateway &&
    sameLoopIdentity(pending.identity, credential.pin.identity);
}

function lookupDriveMount(
  value: unknown,
  spaceId: string,
  parentId: string,
  documentId: string,
): DriveMountLookup {
  const data = requireRecord(value, "Drive document listing");
  if (!Array.isArray(data.docs)) throw new Error("octo-cli returned an incomplete Drive document listing");
  const expectedParentId = canonicalDriveParentId(parentId);
  const matches: Array<{ mountId: string; documentSpaceId?: string }> = [];
  for (const item of data.docs) {
    const row = requireRecord(item, "Drive document listing entry");
    const rowDocumentId = requireString(row.doc_id, "document ID in Drive listing");
    if (rowDocumentId !== documentId) continue;
    const rowSpaceId = requireString(row.space_id, "Drive space ID in Drive listing");
    const rowParentId = requireString(row.parent_id, "Drive parent ID in Drive listing");
    const mountId = requireString(row.id, "Drive mount ID in listing");
    const normalizedRowParentId = canonicalDriveParentId(rowParentId);
    if (rowSpaceId !== spaceId || normalizedRowParentId !== expectedParentId) {
      return { status: "conflict", diagnostic: "Drive listing returned the document under a different space or folder." };
    }
    if (!/^\d+$/.test(mountId)) throw new Error("octo-cli returned an invalid Drive mount ID in the listing");
    const documentSpaceId = typeof row.doc_space_id === "string" && row.doc_space_id.length > 0
      ? row.doc_space_id
      : undefined;
    matches.push({ mountId, ...(documentSpaceId ? { documentSpaceId } : {}) });
  }
  if (matches.length > 1) {
    return { status: "conflict", diagnostic: "Drive listing returned multiple mounts for the same document and target." };
  }
  return matches[0] ? { status: "found", ...matches[0] } : { status: "absent" };
}

function verifiedMountReceipt(
  value: unknown,
  spaceId: string,
  parentId: string,
  documentId: string,
): { mountId: string; documentSpaceId?: string } {
  const data = requireRecord(value, "document mount receipt");
  const mountId = requireString(data.id, "document mount id");
  const rowDocumentId = requireString(data.doc_id, "document ID in mount receipt");
  const rowSpaceId = requireString(data.space_id, "Drive space ID in mount receipt");
  const rowParentId = requireString(data.parent_id, "Drive parent ID in mount receipt");
  if (!/^\d+$/.test(mountId)) throw new Error("octo-cli returned an invalid Drive mount ID");
  if (rowDocumentId !== documentId) throw new Error(`octo-cli mounted document ${rowDocumentId} instead of ${documentId}`);
  if (rowSpaceId !== spaceId || canonicalDriveParentId(rowParentId) !== canonicalDriveParentId(parentId)) {
    throw new Error("octo-cli mounted the document into a different Drive space or folder");
  }
  const documentSpaceId = typeof data.doc_space_id === "string" && data.doc_space_id.length > 0
    ? data.doc_space_id
    : undefined;
  return { mountId, ...(documentSpaceId ? { documentSpaceId } : {}) };
}

function mountSuccess(
  scope: MutableCreationScope,
  documentId: string,
  mountId: string,
  documentSpaceId?: string,
  warning?: string,
): MountExistingDocumentResult {
  const resolvedWarning = warning ?? gatewayWarning(scope.gateway, documentSpaceId);
  const onlineUrl = nativeDocumentUrl(documentId, scope.profile);
  const webUrl = browserDocumentUrl(scope.gateway, documentId, documentSpaceId);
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
    ...(resolvedWarning ? { warning: resolvedWarning } : {}),
  };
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
      "The Octo CLI response did not match the pinned profile, gateway, and identity.",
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
): CreateMountedDocumentFailure {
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
    outcome: status === "not-submitted" ? "not-submitted" : status === "rejected" ? "rejected" : "unknown",
    error: `Drive file upload failed: ${safeError(error)}`,
    steps: [{ operation: "upload", status, diagnostic: safeError(error) }],
    identity: scope.identity,
    profile: scope.profile,
    gateway: scope.gateway,
    ...(fileId ? { fileId } : {}),
  };
}

interface ImportedDocument {
  readonly ok: true;
  readonly documentId: string;
  readonly documentSpaceId: string;
  readonly steps: readonly CreateOperationStep[];
}

async function createAndImportDocument(
  scope: MutableCreationScope,
  operations: readonly CreateOperation[],
  title: string,
  markdown: string,
  credential: DriveCredentialBinding,
  signal?: AbortSignal,
): Promise<ImportedDocument | CreateMountedDocumentFailure> {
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
    return documentFailure(scope, "Document creation failed", error, "create", [], operations.slice(1), documentId, undefined, documentSpaceId);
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
      operations.slice(1),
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
      operations.slice(1),
      documentId,
    );
  }
  if (created.cleanupFailed) {
    return partialDocumentResult(
      scope,
      "The document was created, but its private credential snapshot could not be removed; later steps were not submitted.",
      [createdStep],
      operations.slice(1),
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
      operations.slice(2),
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
    const suffix = operations.includes("mount") ? "; Drive mounting was not submitted." : ".";
    return partialDocumentResult(
      scope,
      `The document and Markdown import were confirmed, but ${cleanupDetail}${suffix}`,
      [createdStep, importedStep],
      operations.slice(2),
      documentId,
      documentSpaceId,
    );
  }
  return { ok: true, documentId, documentSpaceId, steps: [createdStep, importedStep] };
}

export async function createStandaloneDocument(
  title: string,
  markdown: string,
  credential: DriveCredentialBinding,
  signal?: AbortSignal,
): Promise<CreateStandaloneDocumentResult> {
  const scope = creationScope(credential);
  const imported = await createAndImportDocument(scope, DOCUMENT_OPERATIONS, title, markdown, credential, signal);
  if (!imported.ok) return imported;
  const { documentId, documentSpaceId, steps } = imported;
  const webUrl = browserDocumentUrl(scope.gateway, documentId, documentSpaceId);
  return {
    ...scope,
    ok: true,
    outcome: "complete",
    steps,
    documentId,
    onlineUrl: nativeDocumentUrl(documentId, scope.profile),
    ...(webUrl ? { webUrl } : {}),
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
  const imported = await createAndImportDocument(scope, MOUNTED_DOCUMENT_OPERATIONS, title, markdown, credential, signal);
  if (!imported.ok) {
    if (imported.documentId) rememberPendingMount(credential, scope, spaceId, parentId, imported.documentId, "retryable");
    return imported;
  }
  const { documentId, documentSpaceId, steps } = imported;

  let mounted: LoopCredentialPinRunResult;
  let mountId: string | undefined;
  rememberPendingMount(credential, scope, spaceId, parentId, documentId);
  try {
    mounted = await runBoundMutation(
      ["drive", "doc", "mount", "--space-id", spaceId, "--parent-id", parentId, "--doc-id", documentId],
      credential,
      signal,
    );
  } catch (error) {
    if (creationStatus(error) === "rejected") {
      rememberPendingMount(credential, scope, spaceId, parentId, documentId, "retryable");
    }
    mountId = dataString(confirmedData(error), "id");
    return documentFailure(
      scope,
      "Drive mount failed for the created document",
      error,
      "mount",
      steps,
      [],
      documentId,
      mountId,
      documentSpaceId,
    );
  }

  try {
    const receipt = verifiedMountReceipt(mounted.envelope.data, spaceId, parentId, documentId);
    mountId = receipt.mountId;
    if (receipt.documentSpaceId && receipt.documentSpaceId !== documentSpaceId) {
      throw new Error("octo-cli returned a mount for a different Octo document Space");
    }
  } catch (error) {
    return documentFailure(
      scope,
      "Drive mounting was accepted but its receipt could not be verified",
      error,
      "mount",
      steps,
      [],
      documentId,
      undefined,
      documentSpaceId,
      "confirmed-unverified",
    );
  }
  clearPendingMount(credential, spaceId, parentId, documentId);

  const onlineUrl = nativeDocumentUrl(documentId, scope.profile);
  const webUrl = browserDocumentUrl(scope.gateway, documentId, documentSpaceId);
  const warning = mounted.cleanupFailed
    ? "The document was mounted, but its private credential snapshot could not be removed."
    : gatewayWarning(scope.gateway, documentSpaceId);
  return {
    ok: true,
    outcome: "complete",
    steps: [...steps, { operation: "mount", status: "confirmed" }],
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

/** Recover a Drive mount for an existing online document without recreating it. */

export async function mountExistingDocument(
  spaceId: string,
  parentId: string,
  documentId: string,
  credential: DriveCredentialBinding,
  signal?: AbortSignal,
): Promise<MountExistingDocumentResult> {
  const targetKey = driveMountTargetKey(spaceId, parentId, documentId);
  return withDriveMountLock(credential.binding.session, targetKey, () =>
    mountExistingDocumentUnlocked(spaceId, parentId, documentId, credential, signal)
  );
}
async function mountExistingDocumentUnlocked(
  spaceId: string,
  parentId: string,
  documentId: string,
  credential: DriveCredentialBinding,
  signal?: AbortSignal,
): Promise<MountExistingDocumentResult> {
  const scope = creationScope(credential);
  const targetKey = driveMountTargetKey(spaceId, parentId, documentId);
  const pending = pendingDriveMounts.get(credential.binding.session)?.get(targetKey);
  if (pending && !pendingMountMatches(pending, credential, scope)) {
    return documentFailure(
      scope,
      "Drive mount recovery refused a different pinned scope",
      new Error("The unresolved mount belongs to another identity, profile, or gateway."),
      "mount",
      [],
      [],
      documentId,
      undefined,
      undefined,
      "unknown",
    );
  }

  let listing: LoopCredentialPinRunResult;
  try {
    listing = await runBoundMutation(
      ["drive", "doc", "list", "--space-id", spaceId, "--parent-id", parentId],
      credential,
      signal,
    );
  } catch (error) {
    return documentFailure(
      scope,
      "Drive mount recovery lookup failed",
      error,
      "mount",
      [],
      [],
      documentId,
      undefined,
      undefined,
      "unknown",
    );
  }
  const pagination = listing.envelope._pagination;
  if (pagination !== undefined && (!isRecord(pagination) || pagination.has_more !== false)) {
    return documentFailure(
      scope,
      "Drive mount recovery lookup was incomplete",
      new Error("The Drive document listing did not confirm that all pages were read."),
      "mount",
      [],
      [],
      documentId,
      undefined,
      undefined,
      "unknown",
    );
  }


  let lookup: DriveMountLookup;
  try {
    lookup = lookupDriveMount(listing.envelope.data, spaceId, parentId, documentId);
  } catch (error) {
    return documentFailure(
      scope,
      "Drive mount recovery lookup was incomplete",
      error,
      "mount",
      [],
      [],
      documentId,
      undefined,
      undefined,
      "unknown",
    );
  }
  if (lookup.status === "found") {
    clearPendingMount(credential, spaceId, parentId, documentId);
    return mountSuccess(
      scope,
      documentId,
      lookup.mountId,
      lookup.documentSpaceId,
      listing.cleanupFailed
        ? "The document is mounted, but its private credential snapshot could not be removed."
        : undefined,
    );
  }
  if (lookup.status === "conflict") {
    return documentFailure(
      scope,
      "Drive mount recovery lookup conflicted",
      new Error(lookup.diagnostic),
      "mount",
      [],
      [],
      documentId,
      undefined,
      undefined,
      "unknown",
    );
  }
  if (pending?.status !== "retryable") {
    return documentFailure(
      scope,
      "Drive mount recovery remains unresolved",
      new Error(
        pending
          ? "The earlier request may still be in flight."
          : "No prior evidence confirms that this recovery is safe to submit.",
      ),
      "mount",
      [],
      [],
      documentId,
      undefined,
      undefined,
      "unknown",
    );
  }
  if (listing.cleanupFailed) {
    return documentFailure(
      scope,
      "Drive mount recovery could not safely continue",
      new Error("The private credential snapshot for the lookup could not be removed; no mount was submitted."),
      "mount",
      [],
      [],
      documentId,
      undefined,
      undefined,
      "unknown",
    );
  }
  return submitDocumentMount(spaceId, parentId, documentId, credential, signal);
}

/** Only for a newly created document or a recovery cleared by the lookup above. */
export async function submitDocumentMount(
  spaceId: string,
  parentId: string,
  documentId: string,
  credential: DriveCredentialBinding,
  signal?: AbortSignal,
): Promise<MountExistingDocumentResult> {
  const scope = creationScope(credential);
  let mounted: LoopCredentialPinRunResult;
  rememberPendingMount(credential, scope, spaceId, parentId, documentId);
  try {
    mounted = await runBoundMutation(
      ["drive", "doc", "mount", "--space-id", spaceId, "--parent-id", parentId, "--doc-id", documentId],
      credential,
      signal,
    );
  } catch (error) {
    if (creationStatus(error) === "rejected") {
      rememberPendingMount(credential, scope, spaceId, parentId, documentId, "retryable");
    }
    const receipt = confirmedData(error);
    return documentFailure(
      scope,
      "Drive mount failed for the existing document",
      error,
      "mount",
      [],
      [],
      documentId,
      dataString(receipt, "id"),
      dataString(receipt, "doc_space_id"),
    );
  }

  let receipt: { mountId: string; documentSpaceId?: string };
  try {
    receipt = verifiedMountReceipt(mounted.envelope.data, spaceId, parentId, documentId);
  } catch (error) {
    return documentFailure(
      scope,
      "Drive mounting was accepted but its receipt could not be verified",
      error,
      "mount",
      [],
      [],
      documentId,
      undefined,
      undefined,
      "confirmed-unverified",
    );
  }
  clearPendingMount(credential, spaceId, parentId, documentId);
  return mountSuccess(
    scope,
    documentId,
    receipt.mountId,
    receipt.documentSpaceId,
    mounted.cleanupFailed
      ? "The document was mounted, but its private credential snapshot could not be removed."
      : undefined,
  );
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
  let uploadStarted = false;
  let uploaded: LoopCredentialPinRunResult;
  try {
    temporaryDirectoryPath = temporaryDirectory("omp-octo-drive-");
    const extension = filenameExtension(name);
    const safeExtension = /^\.[A-Za-z0-9]{1,32}$/.test(extension) ? extension : ".txt";
    const filePath = temporaryFilePath(temporaryDirectoryPath, `content${safeExtension}`);
    writeFileSync(filePath, content, { encoding: "utf8", flag: "wx" });
    uploadStarted = true;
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
    return uploadedFileFailure(scope, error, uploadStarted ? creationStatus(error) : "not-submitted", fileId);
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
