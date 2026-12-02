import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { OctoCliError, parseReadDocumentEnvelopes, type OctoCliEnvelope, type OctoCliScope } from "./backend.ts";
import {
  assertLoopCredentialPinCurrent,
  runLoopCliWithCredentialPin,
  sameLoopIdentity,
  type LoopCredentialPin,
  type LoopCredentialPinBinding,
  type LoopIdentity,
  LoopCredentialPinConfirmedResponseError,
} from "./loop-backend.ts";

const MAX_UINT64 = "18446744073709551615";
const TEXT_MIME_TYPES: Record<string, true> = {
  "application/ecmascript": true,
  "application/javascript": true,
  "application/json": true,
  "application/ld+json": true,
  "application/sql": true,
  "application/toml": true,
  "application/xml": true,
  "application/x-javascript": true,
  "application/x-sh": true,
  "application/x-yaml": true,
  "application/yaml": true,
  "image/svg+xml": true,
};
const TEXT_EXTENSIONS: Record<string, true> = {
  ".c": true,
  ".cc": true,
  ".cfg": true,
  ".conf": true,
  ".cpp": true,
  ".css": true,
  ".csv": true,
  ".go": true,
  ".h": true,
  ".hh": true,
  ".hpp": true,
  ".html": true,
  ".htm": true,
  ".ini": true,
  ".java": true,
  ".js": true,
  ".json": true,
  ".jsx": true,
  ".log": true,
  ".md": true,
  ".markdown": true,
  ".mjs": true,
  ".py": true,
  ".rs": true,
  ".sh": true,
  ".sql": true,
  ".svg": true,
  ".toml": true,
  ".ts": true,
  ".tsx": true,
  ".txt": true,
  ".xml": true,
  ".yaml": true,
  ".yml": true,
};

export type DriveNodeKind = "blob" | "doc" | "folder" | "unknown";

export interface DriveCredentialBinding {
  readonly pin: LoopCredentialPin;
  readonly binding: LoopCredentialPinBinding;
}

interface DrivePinnedCommandResult {
  readonly envelope: OctoCliEnvelope;
  readonly identity: LoopIdentity;
  readonly profile?: string;
  readonly gateway: string;
  readonly cleanupError?: unknown;
  readonly cleanupFailed?: boolean;
}

export interface DriveNodeMetadata {
  readonly id: string;
  readonly name: string;
  readonly spaceId: string;
  readonly parentId: string;
  readonly kind: DriveNodeKind;
  readonly mimeType?: string;
  readonly documentId?: string;
  readonly documentSpaceId?: string;
  readonly raw: Readonly<Record<string, unknown>>;
}

/** A read-time node snapshot bound to one credential pin and one native tool call. */
export interface DriveNodeSnapshot {
  readonly metadata: DriveNodeMetadata;
  readonly scope: OctoCliScope;
  readonly credential: DriveCredentialBinding;
}

export type DriveTextContentType = "text/plain" | "text/markdown" | "text/html" | "application/json" | "text/xml";

export interface DriveTextContent {
  readonly node: DriveNodeSnapshot;
  readonly text: string;
  readonly contentType: DriveTextContentType;
}

/** The complete destination parsed from the requested Drive URI. */
export interface DriveMoveTarget {
  readonly spaceId: string;
  readonly parentId: string;
  readonly name: string;
  readonly profile: string | undefined;
}

export type DriveMutationAction = "move" | "rename";

export interface DriveNodeLocation {
  readonly spaceId: string;
  readonly parentId: string;
  readonly name: string;
}

export interface DriveMutationPlanStep {
  readonly action: DriveMutationAction;
  readonly from: DriveNodeLocation;
  readonly to: DriveNodeLocation;
}

export interface DriveMutationStepResult extends DriveMutationPlanStep {
  readonly status: "confirmed" | "confirmed-unverified" | "rejected" | "unknown" | "not-submitted";
  readonly diagnostic?: string;
}

export interface DriveMutationResult {
  readonly fileId: string;
  readonly status: "complete" | "rejected" | "unknown" | "partial";
  readonly steps: readonly DriveMutationStepResult[];
  readonly diagnostic?: string;
}

function immutable<T>(value: T): T {
  if (value !== null && typeof value === "object" && !Object.isFrozen(value)) {
    for (const child of Object.values(value as Record<string, unknown>)) immutable(child);
    Object.freeze(value);
  }
  return value;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function frozenBinding(credential: DriveCredentialBinding): DriveCredentialBinding {
  const { pin, binding } = credential;
  if (
    !pin || !pin.identity || !pin.gateway ||
    !binding || typeof binding.manager !== "object" || binding.manager === null ||
    typeof binding.session !== "object" || binding.session === null ||
    !Number.isInteger(binding.generation) || typeof binding.callId !== "string" || !binding.callId
  ) {
    throw new Error("Drive operations require the captured Octo credential pin and native call binding");
  }
  return Object.freeze({ pin, binding });
}

function scopeFor(credential: DriveCredentialBinding): OctoCliScope {
  return immutable({
    ...(credential.pin.profile === undefined ? {} : { profile: credential.pin.profile }),
    gateway: credential.pin.gateway,
    identity: credential.pin.identity,
  });
}

function assertSameCredentialCall(actual: DriveCredentialBinding, expected: DriveCredentialBinding): void {
  const left = actual.binding;
  const right = expected.binding;
  if (
    actual.pin !== expected.pin ||
    left.manager !== right.manager ||
    left.session !== right.session ||
    left.generation !== right.generation ||
    left.callId !== right.callId ||
    actual.pin.profile !== expected.pin.profile ||
    actual.pin.gateway !== expected.pin.gateway ||
    !sameLoopIdentity(actual.pin.identity, expected.pin.identity)
  ) {
    throw new Error("The pinned Drive credential or native call binding changed.");
  }
}

function assertSnapshotIdentity(snapshot: DriveNodeSnapshot, credential: DriveCredentialBinding): void {
  if (
    snapshot.scope.profile !== credential.pin.profile ||
    snapshot.scope.gateway !== credential.pin.gateway ||
    !sameLoopIdentity(snapshot.scope.identity as LoopIdentity, credential.pin.identity)
  ) {
    throw new Error("The Drive snapshot and mutation call have different credential, profile, identity, or gateway bindings.");
  }
}

async function runPinned(
  args: string[],
  input: string | undefined,
  credential: DriveCredentialBinding,
  signal?: AbortSignal,
): Promise<DrivePinnedCommandResult> {
  await assertLoopCredentialPinCurrent(credential.pin, credential.binding, signal);
  const result = await runLoopCliWithCredentialPin(args, input, credential.pin, credential.binding, signal);
  if (
    result.profile !== credential.pin.profile ||
    result.gateway !== credential.pin.gateway ||
    !sameLoopIdentity(result.identity, credential.pin.identity)
  ) {
    throw new OctoCliError(
      "The pinned Drive CLI operation returned a different profile, gateway, or identity; its result is not trusted.",
      "unknown",
    );
  }
  return result;
}

function assertCleanCredentialRun(result: DrivePinnedCommandResult): void {
  if (result.cleanupFailed) {
    throw new Error("The Drive CLI operation completed, but its private credential snapshot could not be removed.");
  }
}

function firstString(record: Record<string, unknown>, keys: readonly string[], description: string): string {
  for (const key of keys) {
    if (typeof record[key] === "string" && record[key] !== "") return record[key] as string;
  }
  throw new Error(`octo-cli returned invalid Drive ${description}`);
}

function uint64Id(value: unknown, description: string, allowZero: boolean): string {
  if (typeof value !== "string" || !/^\d+$/.test(value)) {
    throw new Error(`Drive ${description} must be a decimal string; numeric IDs are refused to preserve precision`);
  }
  const canonical = value.replace(/^0+(?=\d)/, "");
  if (canonical.length > MAX_UINT64.length || canonical.length === MAX_UINT64.length && canonical > MAX_UINT64) {
    throw new Error(`Drive ${description} exceeds the unsigned 64-bit ID range`);
  }
  if (!allowZero && canonical === "0") throw new Error(`Drive ${description} must be non-zero`);
  return value;
}

function parseNode(data: unknown, requestedId: string): DriveNodeMetadata {
  if (!isRecord(data)) throw new Error("octo-cli returned invalid Drive file-node metadata");
  const id = uint64Id(firstString(data, ["file_id", "fileId", "id"], "node ID"), "node ID", false);
  if (id !== requestedId) throw new Error(`octo-cli returned Drive node ${id} for requested ID ${requestedId}`);
  const name = firstString(data, ["name", "file_name", "fileName"], "node name");
  const spaceId = firstString(data, ["space_id", "spaceId"], "node space ID");
  const parentId = uint64Id(firstString(data, ["parent_id", "parentId"], "node parent ID"), "node parent ID", true);
  const rawKind = firstString(data, ["type", "kind"], "node type").toLowerCase();
  const kind: DriveNodeKind = rawKind === "blob" || rawKind === "doc" || rawKind === "folder" ? rawKind : "unknown";
  const mimeTypeValue = data.mime_type ?? data.mimeType ?? data.content_type ?? data.contentType;
  const documentIdValue = data.ref_id ?? data.refId ?? data.document_id ?? data.documentId;
  const documentSpaceValue = data.doc_space_id ?? data.docSpaceId ?? data.document_space_id ?? data.documentSpaceId;
  return immutable({
    id,
    name,
    spaceId,
    parentId,
    kind,
    ...(typeof mimeTypeValue === "string" && mimeTypeValue ? { mimeType: mimeTypeValue } : {}),
    ...(typeof documentIdValue === "string" && documentIdValue ? { documentId: documentIdValue } : {}),
    ...(typeof documentSpaceValue === "string" && documentSpaceValue ? { documentSpaceId: documentSpaceValue } : {}),
    raw: data,
  });
}

function nodeLocation(node: DriveNodeMetadata): DriveNodeLocation {
  return immutable({ spaceId: node.spaceId, parentId: node.parentId, name: node.name });
}

function sameNode(left: DriveNodeMetadata, right: DriveNodeMetadata): boolean {
  return left.id === right.id && left.name === right.name && left.spaceId === right.spaceId &&
    left.parentId === right.parentId && left.kind === right.kind && left.mimeType === right.mimeType &&
    left.documentId === right.documentId && left.documentSpaceId === right.documentSpaceId;
}

function validateName(name: unknown): asserts name is string {
  if (typeof name !== "string" || name.length === 0 || /[\u0000-\u001f\u007f]/.test(name)) {
    throw new Error("Drive target name must be a non-empty string without control characters");
  }
}

function validateSpaceId(spaceId: unknown): asserts spaceId is string {
  if (typeof spaceId !== "string" || !spaceId || /[\u0000-\u001f\u007f]/.test(spaceId)) {
    throw new Error("Drive target space ID must be a non-empty string without control characters");
  }
}

function assertTargetProfile(snapshot: DriveNodeSnapshot, target: DriveMoveTarget): void {
  if (target.profile !== undefined && target.profile !== snapshot.scope.profile) {
    throw new Error("Drive source and destination profiles differ; cross-identity moves are refused");
  }
}

function assertSnapshotMatches(
  expected: DriveNodeSnapshot,
  actual: DriveNodeSnapshot,
  credential: DriveCredentialBinding,
): void {
  assertSameCredentialCall(actual.credential, credential);
  assertSnapshotIdentity(expected, credential);
  if (!sameNode(expected.metadata, actual.metadata)) {
    throw new Error("The Drive node changed after its approved snapshot; read it again and request approval again.");
  }
}

export async function readDriveNode(
  fileId: string,
  credential: DriveCredentialBinding,
  signal?: AbortSignal,
): Promise<DriveNodeSnapshot> {
  const id = uint64Id(fileId, "file ID", false);
  const pinned = frozenBinding(credential);
  await assertLoopCredentialPinCurrent(pinned.pin, pinned.binding, signal);
  const result = await runPinned(["drive", "file", "get", id], undefined, pinned, signal);
  assertCleanCredentialRun(result);
  const metadata = parseNode(result.envelope.data, id);
  await assertLoopCredentialPinCurrent(pinned.pin, pinned.binding, signal);
  const snapshot = { metadata, scope: scopeFor(pinned) };
  Object.defineProperty(snapshot, "credential", {
    value: pinned,
    enumerable: false,
    writable: false,
    configurable: false,
  });
  return Object.freeze(snapshot) as DriveNodeSnapshot;
}

function isTextMimeType(mimeType: string | undefined): boolean {
  if (!mimeType) return false;
  const normalized = mimeType.split(";", 1)[0]!.trim().toLowerCase();
  return normalized.startsWith("text/") || TEXT_MIME_TYPES[normalized] === true ||
    normalized.endsWith("+json") || normalized.endsWith("+xml");
}

function textContentType(node: DriveNodeMetadata): DriveTextContentType {
  const mime = node.mimeType?.split(";", 1)[0]?.trim().toLowerCase();
  if (mime === "text/markdown" || /\.(?:md|markdown)$/i.test(node.name)) return "text/markdown";
  if (mime === "text/html" || /\.html?$/i.test(node.name)) return "text/html";
  if (mime === "application/json" || mime?.endsWith("+json") || /\.json$/i.test(node.name)) return "application/json";
  if (mime === "application/xml" || mime?.endsWith("+xml") || /\.xml$/i.test(node.name)) return "text/xml";
  return "text/plain";
}

function isTextFile(node: DriveNodeMetadata): boolean {
  if (isTextMimeType(node.mimeType)) return true;
  const extension = node.name.toLowerCase().match(/\.[^.]+$/)?.[0];
  return extension !== undefined && TEXT_EXTENSIONS[extension] === true;
}

export async function readDriveContent(
  fileId: string,
  credential: DriveCredentialBinding,
  signal?: AbortSignal,
): Promise<DriveTextContent> {
  const pinned = frozenBinding(credential);
  const node = await readDriveNode(fileId, pinned, signal);
  if (node.metadata.kind === "folder") throw new Error(`Drive node '${node.metadata.id}' is a folder and has no file content`);

  if (node.metadata.kind === "doc") {
    if (!node.metadata.documentId) throw new Error(`Drive document node '${node.metadata.id}' has no document reference ID`);
    const metadata = await runPinned(["docs", "get", node.metadata.documentId], undefined, pinned, signal);
    assertCleanCredentialRun(metadata);
    await assertLoopCredentialPinCurrent(pinned.pin, pinned.binding, signal);
    const metadataData = metadata.envelope.data;
    let contentEnvelope: OctoCliEnvelope | undefined;
    let htmlSourceEnvelope: OctoCliEnvelope | undefined;
    if (isRecord(metadataData) && metadataData.docType === "doc") {
      const content = await runPinned(["docs", "content", "get", node.metadata.documentId], undefined, pinned, signal);
      assertCleanCredentialRun(content);
      await assertLoopCredentialPinCurrent(pinned.pin, pinned.binding, signal);
      contentEnvelope = content.envelope;
    } else if (isRecord(metadataData) && metadataData.docType === "html") {
      if (typeof metadataData.octoDocSlug !== "string" || metadataData.octoDocSlug.length === 0) {
        throw new Error(`Drive HTML document '${node.metadata.id}' has no Octo document slug`);
      }
      const htmlSource = await runPinned(["html", "source", metadataData.octoDocSlug], undefined, pinned, signal);
      assertCleanCredentialRun(htmlSource);
      await assertLoopCredentialPinCurrent(pinned.pin, pinned.binding, signal);
      htmlSourceEnvelope = htmlSource.envelope;
    }
    const scope = scopeFor(pinned);
    const document = parseReadDocumentEnvelopes(
      node.metadata.documentId,
      metadata.envelope,
      contentEnvelope,
      htmlSourceEnvelope,
      scope,
    );
    if (
      document.scope.profile !== pinned.pin.profile ||
      document.scope.gateway !== pinned.pin.gateway ||
      !sameLoopIdentity(document.scope.identity, pinned.pin.identity)
    ) {
      throw new Error("The mounted Drive document was read under a different profile, gateway, or identity.");
    }
    return Object.freeze({
      node,
      text: document.text,
      contentType: document.type === "html" ? "text/html" as const : "text/markdown" as const,
    });
  }

  if (node.metadata.kind !== "blob") {
    throw new Error(`Drive node '${node.metadata.id}' has an unsupported type and cannot be rendered as text`);
  }
  if (!isTextFile(node.metadata)) {
    throw new Error(
      `Drive blob '${node.metadata.id}' (${node.metadata.mimeType ?? "unknown content type"}) is not a supported text resource; use octo-cli to download binary files`,
    );
  }

  const directory = await mkdtemp(join(tmpdir(), "omp-octo-drive-read-"));
  const outputPath = join(directory, "content");
  try {
    const result = await runPinned(
      ["drive", "download", "file", node.metadata.id, "--output", outputPath],
      undefined,
      pinned,
      signal,
    );
    assertCleanCredentialRun(result);
    await assertLoopCredentialPinCurrent(pinned.pin, pinned.binding, signal);
    const bytes = await readFile(outputPath);
    let text: string;
    try {
      text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
    } catch {
      throw new Error(`Drive blob '${node.metadata.id}' is not valid UTF-8 text and cannot be rendered safely`);
    }
    return Object.freeze({ node, text, contentType: textContentType(node.metadata) });
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}

function assertMoveTarget(snapshot: DriveNodeSnapshot, target: DriveMoveTarget): void {
  validateSpaceId(target.spaceId);
  uint64Id(target.parentId, "target parent ID", true);
  validateName(target.name);
  assertTargetProfile(snapshot, target);
}

export function planDriveNodeMove(
  snapshot: DriveNodeSnapshot,
  target: DriveMoveTarget,
): readonly DriveMutationPlanStep[] {
  assertMoveTarget(snapshot, target);
  const source = nodeLocation(snapshot.metadata);
  const planned: DriveMutationPlanStep[] = [];
  let current = source;
  if (current.spaceId !== target.spaceId || current.parentId !== target.parentId) {
    const afterMove = immutable({ spaceId: target.spaceId, parentId: target.parentId, name: current.name });
    planned.push(immutable({ action: "move", from: current, to: afterMove }));
    current = afterMove;
  }
  if (current.name !== target.name) {
    const afterRename = immutable({ ...current, name: target.name });
    planned.push(immutable({ action: "rename", from: current, to: afterRename }));
  }
  return immutable(planned);
}

function mutationDiagnostic(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function failureStatus(error: unknown): "rejected" | "unknown" {
  return error instanceof OctoCliError && error.certainty === "rejected" ? "rejected" : "unknown";
}

function failedMutationResult(
  fileId: string,
  plan: readonly DriveMutationPlanStep[],
  completed: readonly DriveMutationStepResult[],
  failedIndex: number,
  status: "rejected" | "unknown",
  diagnostic: string,
): DriveMutationResult {
  const failed = plan[failedIndex];
  const steps = [...completed];
  if (failed) steps.push(immutable({ ...failed, status, diagnostic }));
  for (let index = failedIndex + 1; index < plan.length; index++) {
    const pending = plan[index]!;
    steps.push(immutable({ ...pending, status: "not-submitted", diagnostic: "Stopped because an earlier step did not complete" }));
  }
  return immutable({
    fileId,
    status: completed.length > 0 ? "partial" : status,
    steps,
    diagnostic,
  });
}

export async function moveDriveNode(
  snapshot: DriveNodeSnapshot,
  target: DriveMoveTarget,
  credential: DriveCredentialBinding,
  signal?: AbortSignal,
): Promise<DriveMutationResult> {
  const pinned = frozenBinding(credential);
  const approvedTarget = immutable({ ...target });
  assertSnapshotIdentity(snapshot, pinned);
  assertMoveTarget(snapshot, approvedTarget);
  const fileId = uint64Id(snapshot.metadata.id, "file ID", false);
  const plan = planDriveNodeMove(snapshot, approvedTarget);
  if (plan.length === 0) return immutable({ fileId, status: "complete", steps: [] });

  const completed: DriveMutationStepResult[] = [];
  let expected = snapshot;
  for (let index = 0; index < plan.length; index++) {
    const step = plan[index]!;
    let current: DriveNodeSnapshot;
    try {
      await assertLoopCredentialPinCurrent(pinned.pin, pinned.binding, signal);
      current = await readDriveNode(fileId, pinned, signal);
      assertSnapshotMatches(expected, current, pinned);
      await assertLoopCredentialPinCurrent(pinned.pin, pinned.binding, signal);
    } catch (error) {
      return failedMutationResult(fileId, plan, completed, index, "rejected", mutationDiagnostic(error));
    }

    const args = step.action === "move"
      ? [
        "drive", "file", "move", fileId,
        "--parent-id", step.to.parentId,
        ...(step.to.spaceId === current.metadata.spaceId ? [] : ["--target-space-id", step.to.spaceId]),
      ]
      : ["drive", "file", "rename", fileId, "--name", step.to.name];
    let result: DrivePinnedCommandResult;
    try {
      result = await runPinned(args, undefined, pinned, signal);
    } catch (error) {
      if (error instanceof LoopCredentialPinConfirmedResponseError) {
        const diagnostic = `${mutationDiagnostic(error)}; the CLI confirmed a response but its identity could not be verified. Do not retry automatically.`;
        const confirmed = immutable({ ...step, status: "confirmed-unverified" as const, diagnostic });
        const remaining = plan.slice(index + 1).map((pending) =>
          immutable({ ...pending, status: "not-submitted" as const, diagnostic: "Stopped because the prior response identity was not verified" })
        );
        return immutable({
          fileId,
          status: completed.length > 0 || remaining.length > 0 ? "partial" : "unknown",
          steps: [...completed, confirmed, ...remaining],
          diagnostic,
        });
      }
      return failedMutationResult(fileId, plan, completed, index, failureStatus(error), mutationDiagnostic(error));
    }

    completed.push(immutable({ ...step, status: "confirmed" }));
    if (result.cleanupFailed) {
      const diagnostic = "The Drive step was confirmed, but its private credential snapshot could not be removed.";
      const remaining = plan.slice(index + 1).map((pending) =>
        immutable({ ...pending, status: "not-submitted" as const, diagnostic: "Stopped because credential cleanup failed" })
      );
      return immutable({
        fileId,
        status: remaining.length > 0 ? "partial" : "complete",
        steps: [...completed, ...remaining],
        diagnostic,
      });
    }
    if (index + 1 < plan.length) {
      try {
        const afterFirstStep = await readDriveNode(fileId, pinned, signal);
        const expectedAfter = step.to;
        const observed = afterFirstStep.metadata;
        if (
          observed.id !== fileId || observed.spaceId !== expectedAfter.spaceId ||
          observed.parentId !== expectedAfter.parentId || observed.name !== expectedAfter.name
        ) {
          throw new Error("The Drive node did not match the confirmed first-step destination; later steps were stopped");
        }
        assertSameCredentialCall(afterFirstStep.credential, pinned);
        assertSnapshotIdentity(snapshot, pinned);
        expected = afterFirstStep;
      } catch (error) {
        return failedMutationResult(
          fileId,
          plan,
          completed,
          index + 1,
          "rejected",
          `The previous step was accepted, but the next step was not submitted: ${mutationDiagnostic(error)}`,
        );
      }
    }
  }

  return immutable({ fileId, status: "complete", steps: completed });
}
