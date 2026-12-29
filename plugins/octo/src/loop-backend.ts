import type { Buffer } from "node:buffer";
import { createHmac, randomBytes } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { chmod, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { join, resolve } from "node:path";

import {
  isRecord,
  OctoCliError,
  resolveOctoCliGateway,
  runOctoCliEnvelope,
  type OctoCliEnvelope,
  type OctoCliEnvironment,
} from "./backend.ts";
import type { PageWindow } from "./resource-query.ts";

type JsonRecord = Record<string, unknown>;

export type LoopIdentity = Readonly<JsonRecord>;

export interface LoopPagination {
  readonly page: number;
  readonly page_size: number;
  readonly total: number;
}

export interface LoopRead<T> {
  readonly data: T;
  readonly identity: LoopIdentity;
  readonly profile?: string;
  readonly gateway: string;
  readonly _pagination?: LoopPagination;
}
export interface LoopCredentialPin {
  readonly identity: LoopIdentity;
  readonly profile?: string;
  readonly gateway: string;
}

export interface LoopCredentialPinBinding {
  readonly manager: object;
  readonly session: object;
  readonly generation: number;
  readonly callId: string;
}

export interface LoopCredentialPinRunResult {
  readonly envelope: OctoCliEnvelope;
  readonly identity: LoopIdentity;
  readonly profile?: string;
  readonly gateway: string;
  readonly cleanupError?: unknown;
  readonly cleanupFailed?: boolean;
}


export interface LoopAttachment extends JsonRecord {
  readonly id: string;
}

export interface LoopComment extends JsonRecord {
  readonly comment_id: string;
  readonly task_id: string;
  readonly parent_id: string | null;
  readonly content: string;
  readonly attachments: readonly LoopAttachment[];
}

export interface LoopCommentSnapshot {
  readonly workspaceId: string;
  readonly taskId: string;
  readonly commentId: string;
  readonly identity: LoopIdentity;
  readonly profile?: string;
  readonly gateway: string;
  readonly comment: LoopComment;
}

export interface LoopCommentInput {
  readonly workspaceId: string;
  readonly taskId: string;
  readonly parentCommentId?: string;
  readonly editingCommentId?: string;
  readonly content: string;
  readonly attachmentIds?: readonly string[];
  readonly suppressExpertIds?: readonly string[];
}

interface NormalizedLoopCommentInput extends LoopCommentInput {
  readonly attachmentIds: readonly string[];
  readonly suppressExpertIds: readonly string[];
}

export type LoopCommentPreviewInput = LoopCommentInput;

export interface LoopPreviewExpert extends JsonRecord {
  readonly expert_id: string;
  readonly name: string;
  readonly source: string;
  readonly reason: string;
}


export interface LoopCommentPreview {
  readonly input: LoopCommentPreviewInput;
  readonly identity: LoopIdentity;
  readonly profile?: string;
  readonly gateway: string;
  readonly experts: readonly LoopPreviewExpert[];
}

export class LoopMutationOutcomeUnknownError extends Error {
  readonly outcome = "unknown";
  readonly operation: "create" | "update";
  readonly diagnostics: string;
  readonly errorType?: string;

  constructor(operation: "create" | "update", diagnostics: string, cause?: unknown) {
    super(diagnostics, { cause });
    this.name = "LoopMutationOutcomeUnknownError";
    this.operation = operation;
    this.diagnostics = diagnostics;
    this.errorType = cause instanceof OctoCliError ? cause.errorType : undefined;
  }
}

export class LoopMutationConfirmedResponseError extends Error {
  readonly outcome = "confirmed";
  readonly operation: "create" | "update";
  readonly diagnostics: string;
  readonly result: unknown;

  constructor(operation: "create" | "update", diagnostics: string, result: unknown, cause?: unknown) {
    super(diagnostics, { cause });
    this.name = "LoopMutationConfirmedResponseError";
    this.operation = operation;
    this.diagnostics = diagnostics;
    this.result = result;
  }
}

export class LoopMutationConfirmedCleanupError extends LoopMutationConfirmedResponseError {
  readonly cleanupDiagnostics: string;

  constructor(
    operation: "create" | "update",
    cleanupError: unknown,
    result: unknown,
    responseDiagnostics?: string,
  ) {
    const cleanupDiagnostics = errorText(cleanupError);
    const diagnostics = [
      `Loop comment ${operation} was confirmed by octo-cli`,
      responseDiagnostics ? `response identity was invalid: ${responseDiagnostics}` : undefined,
      `private credential snapshot cleanup failed: ${cleanupDiagnostics}`,
    ].filter((part): part is string => part !== undefined).join("; ");
    super(operation, diagnostics, result, cleanupError);
    this.name = "LoopMutationConfirmedCleanupError";
    this.cleanupDiagnostics = cleanupDiagnostics;
  }
}
export class LoopCredentialPinConfirmedResponseError extends Error {
  readonly outcome = "confirmed";
  readonly diagnostics: string;
  readonly result: unknown;

  constructor(diagnostics: string, result: unknown, cause?: unknown) {
    super(diagnostics, { cause });
    this.name = "LoopCredentialPinConfirmedResponseError";
    this.diagnostics = diagnostics;
    this.result = result;
  }
}

export class LoopTaskMutationOutcomeUnknownError extends Error {
  readonly outcome = "unknown";
  readonly operation: "create" | "update";
  readonly diagnostics: string;
  readonly errorType?: string;

  constructor(operation: "create" | "update", diagnostics: string, cause?: unknown) {
    super(diagnostics, { cause });
    this.name = "LoopTaskMutationOutcomeUnknownError";
    this.operation = operation;
    this.diagnostics = diagnostics;
    this.errorType = cause instanceof OctoCliError ? cause.errorType : undefined;
  }
}

export class LoopTaskMutationConfirmedResponseError extends Error {
  readonly outcome = "confirmed";
  readonly operation: "create" | "update";
  readonly diagnostics: string;
  readonly result: unknown;

  constructor(operation: "create" | "update", diagnostics: string, result: unknown, cause?: unknown) {
    super(diagnostics, { cause });
    this.name = "LoopTaskMutationConfirmedResponseError";
    this.operation = operation;
    this.diagnostics = diagnostics;
    this.result = result;
  }
}

export class LoopTaskMutationConfirmedCleanupError extends LoopTaskMutationConfirmedResponseError {
  readonly cleanupDiagnostics: string;

  constructor(operation: "create" | "update", cleanupError: unknown, result: unknown) {
    const cleanupDiagnostics = errorText(cleanupError);
    super(
      operation,
      `Loop task ${operation} was confirmed by octo-cli, but private credential snapshot cleanup failed: ${cleanupDiagnostics}`,
      result,
      cleanupError,
    );
    this.name = "LoopTaskMutationConfirmedCleanupError";
    this.cleanupDiagnostics = cleanupDiagnostics;
  }
}



const PAGE_SIZE = 20;
const MAX_COMMENT_RECORDS = 2_000;
const credentialHmacKeySymbol = Symbol.for("oh-my-pi.octo.loop.credential-hmac-key.v1");
const credentialProofsSymbol = Symbol.for("oh-my-pi.octo.loop.credential-proofs.v1");
const verifiedPreviewsSymbol = Symbol.for("oh-my-pi.octo.loop.verified-previews.v1");
const credentialSnapshotsSymbol = Symbol.for("oh-my-pi.octo.loop.credential-snapshots.v1");
const globalCredentialState = globalThis as unknown as Record<PropertyKey, unknown>;
const existingCredentialHmacKey = globalCredentialState[credentialHmacKeySymbol];
const credentialHmacKey = (() => {
  if (existingCredentialHmacKey instanceof Uint8Array && existingCredentialHmacKey.byteLength === 32) {
    return existingCredentialHmacKey;
  }
  if (existingCredentialHmacKey !== undefined) {
    throw new Error("Invalid process-wide Octo Loop credential proof key");
  }
  const generated = randomBytes(32);
  Object.defineProperty(globalThis, credentialHmacKeySymbol, {
    value: generated,
    enumerable: false,
    writable: false,
    configurable: false,
  });
  return generated;
})();
const existingCredentialProofs = globalCredentialState[credentialProofsSymbol];
const credentialProofs = (() => {
  if (existingCredentialProofs instanceof WeakMap) {
    return existingCredentialProofs as WeakMap<object, string>;
  }
  if (existingCredentialProofs !== undefined) {
    throw new Error("Invalid process-wide Octo Loop credential proof registry");
  }
  const generated = new WeakMap<object, string>();
  Object.defineProperty(globalThis, credentialProofsSymbol, {
    value: generated,
    enumerable: false,
    writable: false,
    configurable: false,
  });
  return generated;
})();
const existingVerifiedPreviews = globalCredentialState[verifiedPreviewsSymbol];
const verifiedPreviews = (() => {
  if (existingVerifiedPreviews instanceof WeakSet) {
    return existingVerifiedPreviews as WeakSet<object>;
  }
  if (existingVerifiedPreviews !== undefined) {
    throw new Error("Invalid process-wide Octo Loop preview registry");
  }
  const generated = new WeakSet<object>();
  Object.defineProperty(globalThis, verifiedPreviewsSymbol, {
    value: generated,
    enumerable: false,
    writable: false,
    configurable: false,
  });
  return generated;
})();
const existingCredentialSnapshots = globalCredentialState[credentialSnapshotsSymbol];
const credentialSnapshots = (() => {
  if (existingCredentialSnapshots instanceof WeakMap) {
    return existingCredentialSnapshots as WeakMap<object, LoopCredentialSnapshot>;
  }
  if (existingCredentialSnapshots !== undefined) {
    throw new Error("Invalid process-wide Octo Loop credential snapshot registry");
  }
  const generated = new WeakMap<object, LoopCredentialSnapshot>();
  Object.defineProperty(globalThis, credentialSnapshotsSymbol, {
    value: generated,
    enumerable: false,
    writable: false,
    configurable: false,
  });
  return generated;
})();
const PROFILE_FILES = ["config.json", "credentials.enc", "cred.salt"] as const;

interface LoopCredentialSnapshot {
  readonly octoEnv: Readonly<Record<string, string>>;
  readonly profileDir?: string;
  readonly files: ReadonlyMap<string, Buffer>;
  readonly profile?: string;
  readonly gateway: string;
  readonly proof: string;
}

interface LoopCredentialPinState {
  readonly credentials: LoopCredentialSnapshot;
  readonly identity: LoopIdentity;
  readonly binding: LoopCredentialPinBinding;
}

const credentialPinsSymbol = Symbol.for("oh-my-pi.octo.loop.credential-pins.v1");
const existingCredentialPins = globalCredentialState[credentialPinsSymbol];
const credentialPins = (() => {
  if (existingCredentialPins instanceof WeakMap) {
    return existingCredentialPins as WeakMap<object, LoopCredentialPinState>;
  }
  if (existingCredentialPins !== undefined) {
    throw new Error("Invalid process-wide Octo Loop credential pin registry");
  }
  const generated = new WeakMap<object, LoopCredentialPinState>();
  Object.defineProperty(globalThis, credentialPinsSymbol, {
    value: generated,
    enumerable: false,
    writable: false,
    configurable: false,
  });
  return generated;
})();

interface LoopCliRunOptions {
  readonly preserveCleanupFailure?: boolean;
  readonly confirmResponseOnIdentityFailure?: boolean;
}

const UUID_PATTERN = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i;


function requireRecord(value: unknown, description: string): JsonRecord {
  if (!isRecord(value)) throw new Error(`octo-cli returned invalid ${description}`);
  return value;
}

function requireUuid(value: unknown, description: string): string {
  if (typeof value !== "string" || !UUID_PATTERN.test(value)) {
    throw new Error(`Invalid ${description}; expected a UUID`);
  }
  return value.toLowerCase();
}

function requireString(value: unknown, description: string): string {
  if (typeof value !== "string") throw new Error(`octo-cli returned invalid ${description}`);
  return value;
}

function requireIdentifier(value: unknown, description: string): string {
  if (typeof value !== "string" || value.length === 0) {
    throw new Error(`octo-cli returned invalid ${description}`);
  }
  return value;
}

function deepFreeze<T>(value: T): T {
  if (value !== null && typeof value === "object" && !Object.isFrozen(value)) {
    for (const child of Object.values(value as JsonRecord)) deepFreeze(child);
    Object.freeze(value);
  }
  return value;
}

function credentialProof(
  octoEnv: Readonly<Record<string, string>>,
  profileDir: string | undefined,
  files: ReadonlyMap<string, Buffer>,
  profile: string | undefined,
  gateway: string,
): string {
  const hmac = createHmac("sha256", credentialHmacKey);
  hmac.update("profile-dir\u0000").update(profileDir ?? "<task-mode>").update("\u0000");
  hmac.update("profile\u0000").update(profile ?? "<implicit>").update("\u0000");
  hmac.update("gateway\u0000").update(gateway).update("\u0000");
  for (const [key, value] of Object.entries(octoEnv).sort(([left], [right]) => left.localeCompare(right))) {
    hmac.update(key).update("\u0000").update(value).update("\u0000");
  }
  for (const [name, contents] of [...files].sort(([left], [right]) => left.localeCompare(right))) {
    hmac.update(name).update("\u0000").update(contents).update("\u0000");
  }
  return hmac.digest("hex");
}

function sameProfileFiles(left: ReadonlyMap<string, Buffer>, right: ReadonlyMap<string, Buffer>): boolean {
  if (left.size !== right.size) return false;
  for (const [name, contents] of left) {
    if (!right.get(name)?.equals(contents)) return false;
  }
  return true;
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function throwIfLoopAborted(signal?: AbortSignal): void {
  if (signal?.aborted) throw signal.reason instanceof Error ? signal.reason : new Error("The operation was aborted.");
}

async function readProfileFiles(
  profileDir: string,
  signal?: AbortSignal,
): Promise<ReadonlyMap<string, Buffer>> {
  const files = new Map<string, Buffer>();
  for (const name of PROFILE_FILES) {
    throwIfLoopAborted(signal);
    try {
      files.set(name, await readFile(join(profileDir, name), { signal }));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") continue;
      if (signal?.aborted) throwIfLoopAborted(signal);
      throw new Error("Could not safely capture the active Octo CLI profile.", { cause: error });
    }
  }
  return files;
}

async function captureCredentialSnapshot(
  profile?: string,
  signal?: AbortSignal,
): Promise<LoopCredentialSnapshot> {
  throwIfLoopAborted(signal);
  const octoEnv = Object.fromEntries(
    Object.entries(process.env).filter(
      (entry): entry is [string, string] => entry[0].startsWith("OCTO_") && typeof entry[1] === "string",
    ),
  );
  const home = process.env.HOME || homedir();
  const taskMode = octoEnv.OCTO_CREDENTIAL_MODE === "task";
  if (profile !== undefined && taskMode) {
    throw new Error("Explicit Octo profiles are unavailable in task credential mode.");
  }
  const profileDir = taskMode
    ? undefined
    : resolve(octoEnv.OCTO_CONFIG_DIR || join(home, ".octo-cli"));
  let files: ReadonlyMap<string, Buffer> = new Map();
  if (profileDir) {
    const first = await readProfileFiles(profileDir, signal);
    files = await readProfileFiles(profileDir, signal);
    if (!sameProfileFiles(first, files)) {
      throw new Error("The selected Octo CLI profile changed while being captured; retry the read or preview.");
    }
  }
  const gateway = taskMode
    ? taskGateway(octoEnv.OCTO_API_BASE_URL)
    : await resolveOctoCliGateway(profile, signal, {
      values: octoEnv,
      ...(profile !== undefined ? { profile } : {}),
    });
  if (!gateway) throw new Error("octo-cli did not resolve an API gateway for the selected identity.");
  if (profileDir) {
    const currentFiles = await readProfileFiles(profileDir, signal);
    if (!sameProfileFiles(files, currentFiles)) {
      throw new Error("The selected Octo CLI profile changed while its gateway was being captured.");
    }
  }
  const currentOctoEnv = Object.fromEntries(
    Object.entries(process.env).filter(
      (entry): entry is [string, string] => entry[0].startsWith("OCTO_") && typeof entry[1] === "string",
    ),
  );
  const currentHome = process.env.HOME || homedir();
  const currentProfileDir = taskMode
    ? undefined
    : resolve(currentOctoEnv.OCTO_CONFIG_DIR || join(currentHome, ".octo-cli"));
  if (!isDeepStrictEqual(octoEnv, currentOctoEnv) || profileDir !== currentProfileDir) {
    throw new Error("The active Octo CLI environment or profile path changed while being captured.");
  }
  const frozenEnv = Object.freeze(octoEnv);
  return Object.freeze({
    octoEnv: frozenEnv,
    profileDir,
    files,
    ...(profile !== undefined ? { profile } : {}),
    gateway,
    proof: credentialProof(frozenEnv, profileDir, files, profile, gateway),
  });
}

function taskGateway(configuredGateway: string | undefined): string {
  const gateway = new URL(configuredGateway || "https://im.deepminer.com.cn");
  if ((gateway.protocol !== "http:" && gateway.protocol !== "https:") || gateway.origin === "null") {
    throw new Error("The task credential environment has an invalid Octo API gateway.");
  }
  return gateway.origin;
}

async function assertCurrentCredentialSnapshot(
  expected: LoopCredentialSnapshot,
  signal?: AbortSignal,
): Promise<void> {
  const current = await captureCredentialSnapshot(expected.profile, signal);
  if (current.proof !== expected.proof) {
    throw new Error(
      "The active Octo CLI profile, gateway, or identity changed after preview; re-read and preview again before submitting.",
    );
  }
}

interface CredentialSnapshotRun<T> {
  readonly value: T;
  readonly cleanupError?: unknown;
  readonly cleanupFailed?: boolean;
}

async function withCredentialSnapshot<T>(
  snapshot: LoopCredentialSnapshot,
  run: (environment: OctoCliEnvironment) => Promise<T>,
  signal?: AbortSignal,
): Promise<CredentialSnapshotRun<T>> {
  throwIfLoopAborted(signal);
  const directory = await mkdtemp(join(tmpdir(), "omp-octo-loop-"));
  let value: T | undefined;
  let runError: unknown;
  let runFailed = false;
  try {
    throwIfLoopAborted(signal);
    await chmod(directory, 0o700);
    for (const [name, contents] of snapshot.files) {
      throwIfLoopAborted(signal);
      await writeFile(join(directory, name), contents, { flag: "wx", mode: 0o600 });
    }
    await assertCurrentCredentialSnapshot(snapshot, signal);
    throwIfLoopAborted(signal);
    // Task credentials are supplied by the task environment, not the host's saved profile.
    const values = { ...snapshot.octoEnv, OCTO_CONFIG_DIR: directory };
    value = await run({
      values,
      replaceOcto: true,
      ...(snapshot.profile !== undefined ? { profile: snapshot.profile } : {}),
    });
  } catch (error) {
    runFailed = true;
    runError = error;
  }

  let cleanupError: unknown;
  let cleanupFailed = false;
  try {
    await rm(directory, { recursive: true, force: true });
  } catch (error) {
    cleanupFailed = true;
    cleanupError = error;
  }
  if (runFailed) {
    if (cleanupFailed) {
      const cleanupDiagnostic = `Temporary credential snapshot cleanup also failed: ${errorText(cleanupError)}`;
      if (runError instanceof OctoCliError) {
        throw new OctoCliError(
          `${runError.message}; ${cleanupDiagnostic}`,
          runError.certainty,
          runError.errorType,
          runError.name,
        );
      }
      throw new Error(`${errorText(runError)}; ${cleanupDiagnostic}`, { cause: runError });
    }
    throw runError;
  }
  return cleanupFailed
    ? { value: value as T, cleanupError, cleanupFailed: true }
    : { value: value as T };
}

function identityFromEnvelope(envelope: OctoCliEnvelope, proof: string): LoopIdentity {
  const identity = requireRecord(envelope.identity, "identity");
  if (Object.keys(identity).length === 0) throw new Error("octo-cli returned an empty identity");
  const frozen = deepFreeze(identity);
  credentialProofs.set(frozen, proof);
  return frozen;
}

function credentialProofFor(identity: LoopIdentity): string | undefined {
  return credentialProofs.get(identity);
}

export function sameLoopIdentity(left: LoopIdentity, right: LoopIdentity): boolean {
  const leftProof = credentialProofFor(left);
  return leftProof !== undefined && leftProof === credentialProofFor(right) && isDeepStrictEqual(left, right);
}

function assertExpectedIdentity(actual: LoopIdentity, expected: LoopIdentity | undefined): void {
  if (expected && !sameLoopIdentity(actual, expected)) {
    throw new Error("The active Octo Loop identity changed; re-read the resource before continuing.");
  }
}

function isLoopCommentMutation(args: readonly string[]): boolean {
  return (
    args[0] === "loop" && args[1] === "task" && args[2] === "comment" && args[3] === "create"
  ) || (
    args[0] === "loop" && args[1] === "comment" && args[2] === "update"
  );
}

function isLoopTaskMutation(args: readonly string[]): boolean {
  return args[0] === "loop" && args[1] === "task" &&
    (args[2] === "create" || args[2] === "update");
}

function loopTaskMutationOperation(args: readonly string[]): "create" | "update" | undefined {
  return isLoopTaskMutation(args) ? args[2] as "create" | "update" : undefined;
}

function validateCredentialPinBinding(binding: LoopCredentialPinBinding): LoopCredentialPinBinding {
  if (
    !binding ||
    typeof binding !== "object" ||
    !binding.manager ||
    typeof binding.manager !== "object" ||
    !binding.session ||
    typeof binding.session !== "object" ||
    !Number.isSafeInteger(binding.generation) ||
    binding.generation < 0 ||
    typeof binding.callId !== "string" ||
    binding.callId.length === 0
  ) {
    throw new Error("A Loop credential pin requires manager, session, generation, and callId binding.");
  }
  return Object.freeze({
    manager: binding.manager,
    session: binding.session,
    generation: binding.generation,
    callId: binding.callId,
  });
}

function requireCredentialPinState(
  pin: LoopCredentialPin,
  binding: LoopCredentialPinBinding,
): LoopCredentialPinState {
  if (!pin || typeof pin !== "object") throw new Error("Invalid Loop credential pin.");
  const state = credentialPins.get(pin);
  if (!state) throw new Error("Loop credential pin is not registered in this process.");
  const expectedBinding = validateCredentialPinBinding(binding);
  if (
    expectedBinding.manager !== state.binding.manager ||
    expectedBinding.session !== state.binding.session ||
    expectedBinding.generation !== state.binding.generation ||
    expectedBinding.callId !== state.binding.callId
  ) {
    throw new Error("Loop credential pin belongs to a different manager, session, generation, or call.");
  }
  if (
    pin.identity !== state.identity ||
    pin.profile !== state.credentials.profile ||
    pin.gateway !== state.credentials.gateway ||
    !sameLoopIdentity(pin.identity, state.identity)
  ) {
    throw new Error("Loop credential pin identity or scope was altered.");
  }
  return state;
}


async function runLoopCli(
  args: string[],
  input?: string,
  signal?: AbortSignal,
  snapshot?: LoopCredentialSnapshot,
  profile?: string,
  options: LoopCliRunOptions = {},
): Promise<{
  envelope: OctoCliEnvelope;
  identity: LoopIdentity;
  profile?: string;
  gateway: string;
  cleanupError?: unknown;
  cleanupFailed?: boolean;
}> {
  if (signal?.aborted && (
    isLoopCommentMutation(args) ||
    isLoopTaskMutation(args)
  )) {
    const reason = signal.reason instanceof Error ? signal.reason : new Error("The operation was aborted.");
    const operation = loopTaskMutationOperation(args);
    throw new OctoCliError(
      `${reason.message}; the ${operation ? `Loop task ${operation}` : "Loop comment"} write was not started.`,
      "rejected",
      undefined,
      "AbortError",
    );
  }
  if (snapshot && profile !== undefined && snapshot.profile !== profile) {
    throw new Error("The requested Loop profile does not match the pinned credential snapshot.");
  }
  const credentials = snapshot ?? await captureCredentialSnapshot(profile, signal);
  let runStarted = false;
  let runResult: CredentialSnapshotRun<OctoCliEnvelope>;
  try {
    runResult = await withCredentialSnapshot(credentials, (environment) => {
      runStarted = true;
      return runOctoCliEnvelope(args, input, signal, environment);
    }, signal);
  } catch (error) {
    const taskOperation = loopTaskMutationOperation(args);
    if (isLoopCommentMutation(args) && !runStarted) {
      const diagnostics = errorText(error);
      throw new OctoCliError(
        `${diagnostics}; the comment write was not started.`,
        "rejected",
      );
    }
    if (taskOperation && !runStarted) {
      const diagnostics = errorText(error);
      throw new OctoCliError(
        `${diagnostics}; the task ${taskOperation} was not started.`,
        "rejected",
      );
    }
    throw error;
  }
  const envelope = runResult.value;
  let identity: LoopIdentity;
  try {
    identity = identityFromEnvelope(envelope, credentials.proof);
  } catch (error) {
    if (isLoopCommentMutation(args)) {
      const operation = args[3] === "create" ? "create" : "update";
      const result = { data: envelope.data };
      if (runResult.cleanupFailed) {
        throw new LoopMutationConfirmedCleanupError(
          operation,
          runResult.cleanupError,
          result,
          errorText(error),
        );
      }
      throw new LoopMutationConfirmedResponseError(
        operation,
        `Loop comment ${operation} was confirmed by octo-cli, but its response identity could not be validated: ${errorText(error)}`,
        result,
        error,
      );
    }
    const taskOperation = loopTaskMutationOperation(args);
    if (taskOperation) {
      const result = { data: envelope.data };
      if (runResult.cleanupFailed) {
        throw new LoopTaskMutationConfirmedCleanupError(taskOperation, runResult.cleanupError, result);
      }
      throw new LoopTaskMutationConfirmedResponseError(
        taskOperation,
        `Loop task ${taskOperation} was confirmed by octo-cli, but its response identity could not be validated: ${errorText(error)}`,
        result,
        error,
      );
    }
    if (options.confirmResponseOnIdentityFailure) {
      throw new LoopCredentialPinConfirmedResponseError(
        `octo-cli returned a successful response, but its identity could not be validated: ${errorText(error)}`,
        { data: envelope.data },
        error,
      );
    }
    throw error;
  }
  if (
    runResult.cleanupFailed &&
    !isLoopCommentMutation(args) &&
    !isLoopTaskMutation(args) &&
    !options.preserveCleanupFailure
  ) {
    throw new Error(
      `The Octo Loop operation completed, but its private credential snapshot could not be removed: ${errorText(runResult.cleanupError)}`,
      { cause: runResult.cleanupError },
    );
  }
  return {
    envelope,
    identity,
    ...(credentials.profile !== undefined ? { profile: credentials.profile } : {}),
    gateway: credentials.gateway,
    ...(runResult.cleanupFailed
      ? { cleanupError: runResult.cleanupError, cleanupFailed: true }
      : {}),
  };
}

export async function captureLoopCredentialPin(
  profile: string | undefined,
  binding: LoopCredentialPinBinding,
  signal?: AbortSignal,
): Promise<LoopCredentialPin> {
  const selectedBinding = validateCredentialPinBinding(binding);
  const credentials = await captureCredentialSnapshot(profile, signal);
  const identityCommand = credentials.octoEnv.OCTO_CREDENTIAL_MODE === "task"
    ? ["loop", "workspace", "list", "--page", "1", "--page-size", "1"]
    : ["auth", "status"];
  const result = await runLoopCli(identityCommand, undefined, signal, credentials);
  const pin = deepFreeze({
    identity: result.identity,
    ...(result.profile !== undefined ? { profile: result.profile } : {}),
    gateway: result.gateway,
  });
  credentialPins.set(pin, {
    credentials,
    identity: result.identity,
    binding: selectedBinding,
  });
  return pin;
}

export async function assertLoopCredentialPinCurrent(
  pin: LoopCredentialPin,
  binding: LoopCredentialPinBinding,
  signal?: AbortSignal,
): Promise<void> {
  const state = requireCredentialPinState(pin, binding);
  try {
    await assertCurrentCredentialSnapshot(state.credentials, signal);
  } catch (error) {
    throw new OctoCliError(
      `${errorText(error)}; the pinned request was not started.`,
      "rejected",
      undefined,
      signal?.aborted && error === signal.reason ? "AbortError" : "CredentialSnapshotError",
    );
  }
}

export async function runLoopCliWithCredentialPin(
  args: string[],
  input: string | undefined,
  pin: LoopCredentialPin,
  binding: LoopCredentialPinBinding,
  signal?: AbortSignal,
): Promise<LoopCredentialPinRunResult> {
  const state = requireCredentialPinState(pin, binding);
  const { credentials } = state;
  const selectedArgs = [...args];
  if (selectedArgs.some((arg) =>
    arg === "--profile" || arg.startsWith("--profile=") ||
    arg === "--bot-id" || arg.startsWith("--bot-id=")
  )) {
    throw new OctoCliError(
      "A pinned Octo call cannot override its selected identity; the request was not started.",
      "rejected",
    );
  }
  if (
    credentials.octoEnv.OCTO_CREDENTIAL_MODE === "task" &&
    selectedArgs[0] !== "loop"
  ) {
    throw new OctoCliError(
      "OCTO_CREDENTIAL_MODE=task only allows Loop commands; the pinned request was not started.",
      "rejected",
    );
  }
  await assertLoopCredentialPinCurrent(pin, binding, signal);
  const result = await runLoopCli(
    selectedArgs,
    input,
    signal,
    credentials,
    undefined,
    { preserveCleanupFailure: true, confirmResponseOnIdentityFailure: true },
  );
  if (
    !sameLoopIdentity(result.identity, pin.identity) ||
    result.profile !== pin.profile ||
    result.gateway !== pin.gateway
  ) {
    throw new LoopCredentialPinConfirmedResponseError(
      "octo-cli returned a successful response, but the actual identity or gateway did not match the pinned scope.",
      { data: result.envelope.data },
    );
  }
  return result;
}

export async function readLoopWorkspacesWithCredentialPin(
  pin: LoopCredentialPin,
  binding: LoopCredentialPinBinding,
  signal?: AbortSignal,
): Promise<LoopRead<readonly Readonly<JsonRecord>[]>> {
  const state = requireCredentialPinState(pin, binding);
  await assertCurrentCredentialSnapshot(state.credentials, signal);
  return readAllPages(
    (page) => ["loop", "workspace", "list", "--page", String(page), "--page-size", String(PAGE_SIZE)],
    parseWorkspace,
    (workspace) => requireUuid(workspace.workspace_id, "workspace_id"),
    signal,
    { snapshot: state.credentials },
  );
}

export async function readLoopTaskWithCredentialPin(
  workspaceId: string,
  taskId: string,
  pin: LoopCredentialPin,
  binding: LoopCredentialPinBinding,
  signal?: AbortSignal,
): Promise<LoopRead<Readonly<JsonRecord>>> {
  const workspace = requireUuid(workspaceId, "workspace_id");
  const task = requireUuid(taskId, "task_id");
  const result = await runLoopCliWithCredentialPin(
    ["loop", "task", "get", task, "--workspace-id", workspace],
    undefined,
    pin,
    binding,
    signal,
  );
  if (result.cleanupFailed) {
    throw new Error(
      `The Loop task read completed, but its private credential snapshot could not be removed: ${errorText(result.cleanupError)}`,
      { cause: result.cleanupError },
    );
  }
  const data = parseTask(result.envelope.data, workspace);
  if (requireUuid(data.task_id, "task_id") !== task) {
    throw new Error("octo-cli returned a different Loop task than requested");
  }
  return {
    data,
    identity: result.identity,
    ...(result.profile !== undefined ? { profile: result.profile } : {}),
    gateway: result.gateway,
  };
}

function requirePagination(value: unknown, requestedPage: number): LoopPagination {
  const pagination = requireRecord(value, "Loop pagination");
  const page = pagination.page;
  const pageSize = pagination.page_size;
  const total = pagination.total;
  if (typeof page !== "number" || !Number.isInteger(page) || page !== requestedPage || page < 1) {
    throw new Error("octo-cli returned invalid Loop pagination page");
  }
  if (typeof pageSize !== "number" || !Number.isInteger(pageSize) || pageSize < 1) {
    throw new Error("octo-cli returned invalid Loop pagination page_size");
  }
  if (typeof total !== "number" || !Number.isInteger(total) || total < 0) {
    throw new Error("octo-cli returned invalid Loop pagination total");
  }
  return Object.freeze({ page, page_size: pageSize, total });
}

interface LoopPageOptions {
  readonly snapshot?: LoopCredentialSnapshot;
  readonly profile?: string;
  readonly totalCap?: number;
  readonly untilShortPage?: boolean;
  readonly pages?: PageWindow;
  readonly pageSize?: number;
  readonly done?: (seen: ReadonlySet<string>) => boolean;
}

async function readAllPages<T>(
  command: (page: number, size: number) => string[],
  parse: (value: unknown) => T,
  keyOf: (value: T) => string,
  signal?: AbortSignal,
  { snapshot, profile, totalCap, untilShortPage, pages, pageSize = PAGE_SIZE, done }: LoopPageOptions = {},
): Promise<LoopRead<readonly T[]>> {
  const credentials = snapshot ?? await captureCredentialSnapshot(profile, signal);
  const values: T[] = [];
  const seen = new Set<string>();
  let identity: LoopIdentity | undefined;
  let finalPagination: LoopPagination | undefined;
  const { firstPage = 1, pageSize: requestedSize = pageSize, end = Infinity } = pages ?? {};
  const skipped = (firstPage - 1) * requestedSize;
  for (let page = firstPage; ; page += 1) {
    const size = finalPagination?.page_size ?? requestedSize;
    const { envelope, identity: pageIdentity } = await runLoopCli(command(page, requestedSize), undefined, signal, credentials);
    if (!Array.isArray(envelope.data)) throw new Error("octo-cli returned invalid Loop page data");
    if (untilShortPage) {
      if (envelope.data.length > size) throw new Error("octo-cli returned an oversized Loop page");
    } else {
      const pagination = requirePagination(envelope._pagination, page);
      if (
        (page > 1 && pagination.page_size !== size) ||
        (finalPagination && pagination.total !== finalPagination.total)
      ) {
        throw new Error("Octo Loop pagination changed while reading; no complete list can be confirmed.");
      }
      const expectedPageLength = Math.min(pagination.page_size, Math.max(0, pagination.total - skipped - values.length));
      if (envelope.data.length !== expectedPageLength) {
        throw new Error(
          `octo-cli returned ${envelope.data.length} records for Loop page ${page}; expected ${expectedPageLength}, so a complete list cannot be confirmed.`,
        );
      }
      if (totalCap !== undefined && pagination.total >= totalCap &&
        (skipped >= totalCap || (!done && end > totalCap))) {
        throw new Error(
          `Octo Loop comment pagination reached the CLI's ${totalCap}-record limit; truncation is possible and a complete list cannot be confirmed.`,
        );
      }
      finalPagination = pagination;
    }
    if (identity && !sameLoopIdentity(identity, pageIdentity)) {
      throw new Error("The Octo Loop identity changed during pagination; no partial list was returned.");
    }
    identity ??= pageIdentity;
    for (const item of envelope.data) {
      const value = parse(item);
      const key = keyOf(value);
      if (seen.has(key)) throw new Error(`octo-cli returned duplicate Loop record ${key}`);
      seen.add(key);
      values.push(value);
    }
    const position = skipped + values.length;
    // A checked page can establish a match or a bounded window even when total is truncated.
    if (position >= end || done?.(seen)) break;
    if (totalCap !== undefined && position >= totalCap) {
      throw new Error(`Octo Loop comment pagination reached the CLI's ${totalCap}-record limit; cannot confirm the requested result.`);
    }
    if (finalPagination ? position >= finalPagination.total : envelope.data.length < size) break;
  }
  return {
    data: deepFreeze(values),
    identity,
    ...(credentials.profile !== undefined ? { profile: credentials.profile } : {}),
    gateway: credentials.gateway,
    ...(finalPagination ? { _pagination: finalPagination } : {}),
  };
}

function parseTask(value: unknown, expectedWorkspaceId?: string): Readonly<JsonRecord> {
  const task = requireRecord(value, "Loop task");
  const taskId = requireUuid(task.task_id, "Loop task_id");
  if (expectedWorkspaceId && task.workspace_id !== undefined) {
    const workspaceId = requireUuid(task.workspace_id, "Loop task workspace_id");
    if (workspaceId !== expectedWorkspaceId) {
      throw new Error(`octo-cli returned Loop task ${taskId} from a different workspace`);
    }
  }
  return deepFreeze(task);
}

function parseWorkspace(value: unknown): Readonly<JsonRecord> {
  const workspace = requireRecord(value, "Loop workspace");
  requireUuid(workspace.workspace_id, "Loop workspace_id");
  return deepFreeze(workspace);
}

function parseComment(value: unknown, taskId: string): LoopComment {
  const comment = requireRecord(value, "Loop comment");
  requireUuid(comment.comment_id, "Loop comment_id");
  const responseTaskId = requireUuid(comment.task_id, "Loop comment task_id");
  if (responseTaskId !== taskId) throw new Error("octo-cli returned a comment belonging to a different task");
  if (comment.parent_id !== null) requireUuid(comment.parent_id, "Loop comment parent_id");
  requireString(comment.content, "Loop comment content");
  if (!Array.isArray(comment.attachments)) throw new Error("octo-cli returned invalid Loop comment attachments");
  for (const attachmentValue of comment.attachments) {
    const attachment = requireRecord(attachmentValue, "Loop comment attachment");
    requireUuid(attachment.id, "Loop comment attachment id");
  }
  return deepFreeze(comment) as LoopComment;
}

export async function listHtmlDocuments(signal?: AbortSignal, profile?: string, pages?: PageWindow) {
  const result = await readAllPages(
    (page, size) => ["html", "list", "--page", String(page), "--page-size", String(size)],
    item => requireRecord(item, "HTML document"),
    item => requireIdentifier(item.slug, "HTML document reference"),
    signal,
    { profile, pages, pageSize: 100 },
  );
  return result.data;
}

export async function readLoopWorkspaces(
  signal?: AbortSignal,
  profile?: string,
  pages?: PageWindow,
): Promise<LoopRead<readonly Readonly<JsonRecord>[]>> {
  return readAllPages(
    (page, size) => ["loop", "workspace", "list", "--page", String(page), "--page-size", String(size)],
    parseWorkspace,
    (workspace) => requireUuid(workspace.workspace_id, "workspace_id"),
    signal,
    { profile, pages },
  );
}

export const LOOP_COLLECTIONS = ["members", "labels", "projects", "experts", "expert-teams"] as const;

const collectionCommands = {
  members: ["workspace", "member"],
  labels: ["label"],
  projects: ["project"],
  experts: ["expert"],
  "expert-teams": ["expert-team"],
} as const;

export async function readLoopCollection(
  workspaceId: string,
  collection: typeof LOOP_COLLECTIONS[number],
  signal?: AbortSignal,
  profile?: string,
  pages?: PageWindow,
): Promise<LoopRead<readonly Readonly<JsonRecord>[]>> {
  const workspace = requireUuid(workspaceId, "workspace_id");
  const command = collectionCommands[collection];
  const idField = `${command[0].replace("-", "_")}_id`;
  return readAllPages(
    (page, size) => [
      "loop", ...command, "list", "--workspace-id", workspace,
      "--page", String(page), "--page-size", String(size),
    ],
    (value) => {
      const record = requireRecord(value, `Loop ${collection} record`);
      if (record.workspace_id !== undefined && requireUuid(record.workspace_id, "workspace_id") !== workspace) {
        throw new Error(`octo-cli returned Loop ${collection} from a different workspace`);
      }
      return record;
    },
    (record) => collection === "members"
      ? requireIdentifier(record.uid ?? record.user_id ?? record.id, "Loop member identifier")
      : requireUuid(record[idField] ?? record.id, idField),
    signal,
    // Fleet forwards Project members as a bare array without X-Total-Count.
    { profile, pages, untilShortPage: collection === "members" },
  );
}

export async function readLoopTasks(
  workspaceId: string,
  signal?: AbortSignal,
  profile?: string,
  filters: readonly string[] = [],
  pages?: PageWindow,
): Promise<LoopRead<readonly Readonly<JsonRecord>[]>> {
  const selectedWorkspaceId = requireUuid(workspaceId, "workspace_id");
  return readAllPages(
    (page, size) => [
      "loop", "task", "list", "--workspace-id", selectedWorkspaceId,
      ...filters,
      "--page", String(page), "--page-size", String(size),
    ],
    (value) => parseTask(value, selectedWorkspaceId),
    (task) => requireUuid(task.task_id, "task_id"),
    signal,
    { profile, pages },
  );
}

export async function readLoopTask(
  workspaceId: string,
  taskId: string,
  signal?: AbortSignal,
  profile?: string,
): Promise<LoopRead<Readonly<JsonRecord>>> {
  const selectedWorkspaceId = requireUuid(workspaceId, "workspace_id");
  const selectedTaskId = requireUuid(taskId, "task_id");
  const result = await runLoopCli([
    "loop", "task", "get", selectedTaskId, "--workspace-id", selectedWorkspaceId,
  ], undefined, signal, undefined, profile);
  const task = parseTask(result.envelope.data, selectedWorkspaceId);
  if (requireUuid(task.task_id, "task_id") !== selectedTaskId) {
    throw new Error("octo-cli returned a different Loop task than requested");
  }
  return {
    data: task,
    identity: result.identity,
    ...(result.profile !== undefined ? { profile: result.profile } : {}),
    gateway: result.gateway,
  };
}

interface ReplyWindow {
  readonly parentId: string;
  readonly end: number;
}

async function readLoopCommentsWithSnapshot(
  workspaceId: string,
  taskId: string,
  signal?: AbortSignal,
  snapshot?: LoopCredentialSnapshot,
  profile?: string,
  pages?: PageWindow,
  replies?: ReplyWindow,
  commentId?: string,
): Promise<LoopRead<readonly LoopComment[]>> {
  const selectedWorkspaceId = requireUuid(workspaceId, "workspace_id");
  const selectedTaskId = requireUuid(taskId, "task_id");
  const parent = replies?.parentId.toLowerCase();
  let replyCount = 0;
  return readAllPages(
    (page, size) => [
      "loop", "task", "comment", "list", selectedTaskId, "--workspace-id", selectedWorkspaceId,
      "--page", String(page), "--page-size", String(size),
    ],
    (value) => {
      const comment = parseComment(value, selectedTaskId);
      if (comment.workspace_id !== undefined && requireUuid(comment.workspace_id, "comment workspace_id") !== selectedWorkspaceId) {
        throw new Error("octo-cli returned a comment belonging to a different workspace");
      }
      if (parent && comment.parent_id?.toLowerCase() === parent) replyCount++;
      return comment;
    },
    (comment) => requireUuid(comment.comment_id, "comment_id"),
    signal,
    {
      totalCap: MAX_COMMENT_RECORDS, snapshot, profile,
      // Replies can precede the parent, and raw comment offsets do not count direct replies.
      pages: replies ? undefined : pages,
      done: commentId ? seen => seen.has(commentId)
        : replies && parent && Number.isFinite(replies.end) ? seen => replyCount >= replies.end && seen.has(parent) : undefined,
    },
  );
}

export function readLoopComments(
  workspaceId: string,
  taskId: string,
  signal?: AbortSignal,
  profile?: string,
  pages?: PageWindow,
  replies?: ReplyWindow,
): Promise<LoopRead<readonly LoopComment[]>> {
  return readLoopCommentsWithSnapshot(workspaceId, taskId, signal, undefined, profile, pages, replies);
}

async function readLoopCommentWithSnapshot(
  workspaceId: string,
  taskId: string,
  commentId: string,
  signal?: AbortSignal,
  snapshot?: LoopCredentialSnapshot,
  profile?: string,
): Promise<LoopCommentSnapshot> {
  const selectedWorkspaceId = requireUuid(workspaceId, "workspace_id");
  const selectedTaskId = requireUuid(taskId, "task_id");
  const selectedCommentId = requireUuid(commentId, "comment_id");
  const comments = await readLoopCommentsWithSnapshot(
    selectedWorkspaceId,
    selectedTaskId,
    signal,
    snapshot,
    profile,
    undefined,
    undefined,
    selectedCommentId,
  );
  const match = comments.data.find(comment => comment.comment_id.toLowerCase() === selectedCommentId);
  if (!match) throw new Error(`Loop comment ${selectedCommentId} was not found in task ${selectedTaskId}`);
  return deepFreeze({
    workspaceId: selectedWorkspaceId,
    taskId: selectedTaskId,
    commentId: selectedCommentId,
    identity: comments.identity,
    ...(comments.profile !== undefined ? { profile: comments.profile } : {}),
    gateway: comments.gateway,
    comment: match,
  }) as LoopCommentSnapshot;
}

export function readLoopComment(
  workspaceId: string,
  taskId: string,
  commentId: string,
  signal?: AbortSignal,
  profile?: string,
): Promise<LoopCommentSnapshot> {
  return readLoopCommentWithSnapshot(workspaceId, taskId, commentId, signal, undefined, profile);
}

export async function currentLoopIdentity(signal?: AbortSignal, profile?: string): Promise<LoopIdentity> {
  const { identity } = await runLoopCli([
    "loop", "workspace", "list", "--page", "1", "--page-size", "1",
  ], undefined, signal, undefined, profile);
  return identity;
}

function normalizeCreateInput(input: LoopCommentInput): NormalizedLoopCommentInput {
  const workspaceId = requireUuid(input.workspaceId, "workspace id");
  const taskId = requireUuid(input.taskId, "task id");
  if (typeof input.content !== "string" || input.content.trim().length === 0) {
    throw new Error("Loop comment content must be a non-empty string");
  }
  const parentCommentId = input.parentCommentId === undefined
    ? undefined
    : requireUuid(input.parentCommentId, "parent comment id");
  if (input.attachmentIds !== undefined && !Array.isArray(input.attachmentIds)) {
    throw new Error("Loop comment attachment_ids must be an array");
  }
  if (input.suppressExpertIds !== undefined && !Array.isArray(input.suppressExpertIds)) {
    throw new Error("Loop comment suppress_expert_ids must be an array");
  }
  const attachmentIds = (input.attachmentIds ?? []).map((id) => requireUuid(id, "attachment id"));
  const suppressExpertIds = (input.suppressExpertIds ?? []).map((id) =>
    requireUuid(id, "suppressed expert id")
  );
  return deepFreeze({
    workspaceId,
    taskId,
    ...(parentCommentId ? { parentCommentId } : {}),
    content: input.content,
    attachmentIds,
    suppressExpertIds,
  });
}

function normalizePreviewInput(input: LoopCommentPreviewInput): LoopCommentPreviewInput {
  const workspaceId = requireUuid(input.workspaceId, "workspace id");
  const taskId = requireUuid(input.taskId, "task id");
  if (typeof input.content !== "string") throw new Error("Loop comment content must be a string");
  const parentCommentId = input.parentCommentId === undefined
    ? undefined
    : requireUuid(input.parentCommentId, "parent comment id");
  const editingCommentId = input.editingCommentId === undefined
    ? undefined
    : requireUuid(input.editingCommentId, "editing comment id");
  if (parentCommentId && editingCommentId) {
    throw new Error("A Loop comment preview cannot be both a reply and an update");
  }
  if (editingCommentId && (input.attachmentIds !== undefined || input.suppressExpertIds !== undefined)) {
    throw new Error("Loop comment update previews cannot change attachments or expert suppressions");
  }
  if (!editingCommentId && input.content.trim().length === 0) {
    throw new Error("Loop comment content must be a non-empty string");
  }
  if (input.attachmentIds !== undefined && !Array.isArray(input.attachmentIds)) {
    throw new Error("Loop comment preview attachment_ids must be an array");
  }
  if (input.suppressExpertIds !== undefined && !Array.isArray(input.suppressExpertIds)) {
    throw new Error("Loop comment preview suppress_expert_ids must be an array");
  }
  const attachmentIds = input.attachmentIds === undefined
    ? editingCommentId ? undefined : []
    : input.attachmentIds.map((id) => requireUuid(id, "attachment id"));
  const suppressExpertIds = input.suppressExpertIds === undefined
    ? editingCommentId ? undefined : []
    : input.suppressExpertIds.map((id) => requireUuid(id, "suppressed expert id"));
  return deepFreeze({
    workspaceId,
    taskId,
    content: input.content,
    ...(parentCommentId ? { parentCommentId } : {}),
    ...(editingCommentId ? { editingCommentId } : {}),
    ...(attachmentIds !== undefined ? { attachmentIds } : {}),
    ...(suppressExpertIds !== undefined ? { suppressExpertIds } : {}),
  });
}


function previewBody(input: LoopCommentPreviewInput): JsonRecord {
  return {
    content: input.content,
    ...(input.parentCommentId ? { parent_comment_id: input.parentCommentId } : {}),
    ...(input.editingCommentId ? { editing_comment_id: input.editingCommentId } : {}),
    ...(input.attachmentIds ? { attachment_ids: input.attachmentIds } : {}),
    ...(input.suppressExpertIds ? { suppress_expert_ids: input.suppressExpertIds } : {}),
  };
}

function parsePreviewExperts(value: unknown): readonly LoopPreviewExpert[] {
  const data = requireRecord(value, "Loop comment preview data");
  if (!Array.isArray(data.experts)) throw new Error("octo-cli returned Loop comment preview without an experts array");
  const experts = data.experts.map((expertValue) => {
    const expert = requireRecord(expertValue, "Loop comment preview expert");
    return deepFreeze({
      ...expert,
      expert_id: requireIdentifier(expert.expert_id, "preview expert_id"),
      name: requireString(expert.name, "preview expert name"),
      source: requireString(expert.source, "preview expert source"),
      reason: requireString(expert.reason, "preview expert reason"),
    }) as LoopPreviewExpert;
  });
  return deepFreeze(experts);
}

function mutationUnknown(
  operation: "create" | "update",
  error: unknown,
  message: string,
): Error {
  if (
    error instanceof LoopMutationOutcomeUnknownError ||
    error instanceof LoopMutationConfirmedResponseError
  ) {
    return error;
  }
  if (error instanceof OctoCliError && error.certainty === "rejected") return error;
  const diagnostics = error instanceof Error ? error.message : String(error);
  return new LoopMutationOutcomeUnknownError(
    operation,
    `${message}: ${diagnostics}; re-read the Loop resource to verify its current state. Do not retry automatically.`,
    error,
  );
}


export async function createLoopComment(
  preview: LoopCommentPreview,
  signal?: AbortSignal,
): Promise<LoopRead<unknown>> {
  if (!verifiedPreviews.delete(preview)) throw new Error("The Loop comment preview is not a verified preview result");
  if (preview.input.editingCommentId) throw new Error("An update preview cannot be used to create a comment");
  const credentialSnapshot = credentialSnapshots.get(preview);
  credentialSnapshots.delete(preview);
  if (!credentialSnapshot) throw new Error("The Loop comment preview has no pinned CLI credentials");
  if (
    preview.profile !== credentialSnapshot.profile ||
    preview.gateway !== credentialSnapshot.gateway
  ) {
    throw new Error("The Loop comment preview identity scope changed before creation");
  }
  const input = normalizeCreateInput(preview.input);
  if (preview.input.workspaceId !== input.workspaceId || preview.input.taskId !== input.taskId) {
    throw new Error("The Loop comment preview scope changed before creation");
  }
  await assertCurrentCredentialSnapshot(credentialSnapshot, signal);
  try {
    const { envelope, identity, profile, gateway, cleanupError, cleanupFailed } = await runLoopCli([
      "loop", "task", "comment", "create", input.taskId,
      "--workspace-id", input.workspaceId,
      "--data", "@-",
    ], JSON.stringify({
      content: input.content,
      ...(input.parentCommentId ? { parent_comment_id: input.parentCommentId } : {}),
      attachment_ids: input.attachmentIds,
      suppress_expert_ids: input.suppressExpertIds,
    }), signal, credentialSnapshot);
    if (!sameLoopIdentity(identity, preview.identity)) {
      const cleanupDiagnostics = cleanupFailed
        ? ` Temporary credential snapshot cleanup also failed: ${errorText(cleanupError)}`
        : "";
      throw new LoopMutationOutcomeUnknownError(
        "create",
        `Loop comment creation outcome is unknown because the pinned CLI identity changed after preview; re-read the task before retrying.${cleanupDiagnostics}`,
      );
    }
    const result = {
      data: envelope.data,
      identity,
      ...(profile !== undefined ? { profile } : {}),
      gateway,
    };
    if (cleanupFailed) throw new LoopMutationConfirmedCleanupError("create", cleanupError, result);
    return result;
  } catch (error) {
    throw mutationUnknown("create", error, "Loop comment creation outcome is unknown");
  }
}

export async function updateLoopComment(
  snapshot: LoopCommentSnapshot,
  content: string,
  preview: LoopCommentPreview,
  signal?: AbortSignal,
): Promise<LoopCommentSnapshot> {
  if (!verifiedPreviews.delete(preview)) throw new Error("The Loop comment preview is not a verified preview result");
  const credentialSnapshot = credentialSnapshots.get(preview);
  credentialSnapshots.delete(preview);
  if (!credentialSnapshot) throw new Error("The Loop comment preview has no pinned CLI credentials");
  if (
    snapshot.profile !== preview.profile ||
    snapshot.gateway !== preview.gateway ||
    credentialSnapshot.profile !== preview.profile ||
    credentialSnapshot.gateway !== preview.gateway
  ) {
    throw new Error("The Loop comment preview was created under a different profile or gateway than its read snapshot");
  }
  const workspaceId = requireUuid(snapshot.workspaceId, "workspace id");
  const taskId = requireUuid(snapshot.taskId, "task id");
  const commentId = requireUuid(snapshot.commentId, "comment id");
  if (
    requireUuid(snapshot.comment.comment_id, "Loop comment_id") !== commentId ||
    requireUuid(snapshot.comment.task_id, "Loop comment task_id") !== taskId
  ) {
    throw new Error("The Loop comment snapshot does not match its comment and task identifiers");
  }
  if (typeof content !== "string") throw new Error("Loop comment content must be a string");
  if (
    preview.input.workspaceId !== workspaceId ||
    preview.input.taskId !== taskId ||
    preview.input.editingCommentId !== commentId ||
    preview.input.content !== content ||
    preview.input.attachmentIds !== undefined ||
    preview.input.suppressExpertIds !== undefined ||
    !sameLoopIdentity(preview.identity, snapshot.identity)
  ) {
    throw new Error("The Loop comment preview does not match this comment snapshot and replacement content");
  }
  await assertCurrentCredentialSnapshot(credentialSnapshot, signal);
  const current = await readLoopCommentWithSnapshot(
    workspaceId,
    taskId,
    commentId,
    signal,
    credentialSnapshot,
  );
  if (
    !sameLoopIdentity(current.identity, snapshot.identity) ||
    current.profile !== snapshot.profile ||
    current.gateway !== snapshot.gateway
  ) {
    throw new Error("The Octo Loop identity, profile, or gateway changed since this comment was read; re-read before writing");
  }
  if (current.comment.content !== snapshot.comment.content) {
    throw new Error("The Loop comment changed since it was read; re-read the latest comment before writing");
  }
  await assertCurrentCredentialSnapshot(credentialSnapshot, signal);
  if (content === current.comment.content) return current;
  await assertCurrentCredentialSnapshot(credentialSnapshot, signal);

  try {
    const { identity, profile, gateway, cleanupError, cleanupFailed } = await runLoopCli([
      "loop", "comment", "update", commentId,
      "--workspace-id", workspaceId,
      "--data", "@-",
    ], JSON.stringify({ content }), signal, credentialSnapshot);
    if (!sameLoopIdentity(identity, snapshot.identity)) {
      const cleanupDiagnostics = cleanupFailed
        ? ` Temporary credential snapshot cleanup also failed: ${errorText(cleanupError)}`
        : "";
      throw new LoopMutationOutcomeUnknownError(
        "update",
        `Loop comment update outcome is unknown because the pinned CLI identity changed after preview; re-read the comment before retrying.${cleanupDiagnostics}`,
      );
    }
    const result = {
      workspaceId,
      taskId,
      commentId,
      identity,
      ...(profile !== undefined ? { profile } : {}),
      gateway,
      comment: deepFreeze({ ...current.comment, content }) as LoopComment,
    };
    if (cleanupFailed) throw new LoopMutationConfirmedCleanupError("update", cleanupError, result);
    return result;
  } catch (error) {
    throw mutationUnknown("update", error, "Loop comment update outcome is unknown");
  }
}

export async function previewLoopComment(
  input: LoopCommentPreviewInput,
  expectedIdentity?: LoopIdentity,
  signal?: AbortSignal,
  profile?: string,
): Promise<LoopCommentPreview> {
  const normalized = normalizePreviewInput(input);
  const credentialSnapshot = await captureCredentialSnapshot(profile, signal);
  let parentIdentity: LoopIdentity | undefined;
  if (normalized.parentCommentId) {
    const parent = await readLoopCommentWithSnapshot(
      normalized.workspaceId,
      normalized.taskId,
      normalized.parentCommentId,
      signal,
      credentialSnapshot,
    );
    if (parent.profile !== credentialSnapshot.profile || parent.gateway !== credentialSnapshot.gateway) {
      throw new Error("The Loop reply target was read under a different profile or gateway");
    }
    assertExpectedIdentity(parent.identity, expectedIdentity);
    parentIdentity = parent.identity;
  }
  const { envelope, identity } = await runLoopCli([
    "loop", "task", "comment", "preview", normalized.taskId,
    "--workspace-id", normalized.workspaceId,
    "--data", "@-",
  ], JSON.stringify(previewBody(normalized)), signal, credentialSnapshot);
  assertExpectedIdentity(identity, expectedIdentity);
  if (parentIdentity && !sameLoopIdentity(identity, parentIdentity)) {
    throw new Error("The Octo Loop identity changed between reply target read and preview");
  }
  if (credentialProofs.get(identity) !== credentialSnapshot.proof) {
    throw new Error("The Octo Loop credentials changed while previewing the comment");
  }
  const experts = parsePreviewExperts(envelope.data);
  const preview = deepFreeze({
    input: normalized,
    identity,
    ...(credentialSnapshot.profile !== undefined ? { profile: credentialSnapshot.profile } : {}),
    gateway: credentialSnapshot.gateway,
    experts,
  });
  verifiedPreviews.add(preview);
  credentialSnapshots.set(preview, credentialSnapshot);
  return preview;
}
