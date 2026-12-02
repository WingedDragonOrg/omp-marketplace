
import {
  isRecord,
  OctoCliError,
  type OctoCliScope,
  type OctoDocument,
} from "./backend.ts";
import { mountExistingDocument, type MountExistingDocumentResult } from "./create-document.ts";
import type { DriveCredentialBinding } from "./drive-crud.ts";
import {
  assertLoopCredentialPinCurrent,
  LoopCredentialPinConfirmedResponseError,
  runLoopCliWithCredentialPin,
  sameLoopIdentity,
  type LoopCredentialPin,
  type LoopCredentialPinBinding,
  type LoopIdentity,
} from "./loop-backend.ts";

export type HtmlCredentialPin = LoopCredentialPin;

export interface HtmlDocumentOptions {
  readonly profile?: string;
  readonly credentialPin: HtmlCredentialPin;
  readonly binding: LoopCredentialPinBinding;
  readonly signal?: AbortSignal;
}

export interface HtmlDriveTarget {
  readonly spaceId: string;
  readonly parentId: string;
}

export interface HtmlCreateOptions extends HtmlDocumentOptions {
  readonly idempotencyKey: string;
  readonly driveTarget?: HtmlDriveTarget;
}

export type HtmlMutationStatus = "succeeded" | "rejected" | "unknown";
export type HtmlScopeCheck = "matched" | "mismatched" | "not-verified";
export interface HtmlDocumentSnapshot extends OctoDocument {
  readonly type: "html";
  readonly readBinding: LoopCredentialPinBinding;
}

export interface HtmlCreateResult {
  readonly creation: HtmlMutationStatus;
  readonly creationScope: HtmlScopeCheck;
  readonly mount: "not-requested" | "not-started" | HtmlMutationStatus;
  readonly mountScope: HtmlScopeCheck;
  readonly idempotencyKey: string;
  /** The CLI schema accepts the key, but server-side recovery semantics are unverified. */
  readonly idempotencyRecovery: "unsupported";
  readonly docId?: string;
  readonly docRef?: string;
  readonly uri?: string;
  readonly mountId?: string;
  readonly mountOperationId?: string;
  readonly driveTarget?: HtmlDriveTarget;
  readonly warning?: string;
  readonly error?: string;
}

export class HtmlConfirmedResponseError extends Error {
  readonly outcome = "confirmed" as const;
  readonly operation: "update";
  readonly result: unknown;
  readonly diagnostics: string;
  readonly scopeCheck: HtmlScopeCheck;

  constructor(diagnostics: string, result: unknown, scopeCheck: HtmlScopeCheck, cause?: unknown) {
    super(diagnostics, { cause });
    this.name = "HtmlConfirmedResponseError";
    this.operation = "update";
    this.diagnostics = diagnostics;
    this.result = result;
    this.scopeCheck = scopeCheck;
  }
}

function errorText(error: unknown): string {
  let message = error instanceof Error ? error.message : String(error);
  for (const name of ["OCTO_TOKEN", "OCTO_BOT_TOKEN", "OCTO_TASK_TOKEN"] as const) {
    const secret = process.env[name];
    if (secret) message = message.split(secret).join("[redacted]");
  }
  return message || "unknown error";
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

function requireHtml(value: unknown): string {
  if (typeof value !== "string") throw new Error("octo-cli returned invalid HTML source");
  return value;
}

function requireVersion(value: unknown, description: string): number {
  if (typeof value !== "number" || !Number.isInteger(value) || value < 1) {
    throw new Error(`octo-cli returned invalid ${description}`);
  }
  return value;
}

function freezeDeep<T>(value: T): T {
  if (value !== null && typeof value === "object" && !Object.isFrozen(value)) {
    for (const child of Object.values(value as Record<string, unknown>)) freezeDeep(child);
    Object.freeze(value);
  }
  return value;
}

function assertProfileMatches(profile: string | undefined, pin: HtmlCredentialPin): void {
  if (profile !== undefined && profile !== pin.profile) {
    throw new Error("The selected Octo profile does not match the pinned HTML operation identity.");
  }
}

function scopeFor(pin: HtmlCredentialPin): OctoCliScope {
  return freezeDeep({
    ...(pin.profile !== undefined ? { profile: pin.profile } : {}),
    gateway: pin.gateway,
    identity: pin.identity,
  });
}

function scopeMatchesPin(
  actual: { readonly identity: LoopIdentity; readonly profile?: string; readonly gateway: string },
  pin: HtmlCredentialPin,
): boolean {
  return actual.profile === pin.profile &&
    actual.gateway === pin.gateway &&
    sameLoopIdentity(actual.identity, pin.identity);
}

function snapshotFrom(
  docRef: string,
  html: string,
  version: number,
  pin: HtmlCredentialPin,
  binding: LoopCredentialPinBinding,
): HtmlDocumentSnapshot {
  return freezeDeep({
    id: docRef,
    type: "html" as const,
    text: html,
    version,
    scope: scopeFor(pin),
    backend: { slug: docRef },
    readBinding: Object.freeze({
      manager: binding.manager,
      session: binding.session,
      generation: binding.generation,
      callId: binding.callId,
    }),
  });
}

function assertSnapshotMatchesPin(
  snapshot: HtmlDocumentSnapshot,
  pin: HtmlCredentialPin,
  binding: LoopCredentialPinBinding,
  profile: string | undefined,
): { readonly slug: string; readonly version: number } {
  assertProfileMatches(profile, pin);
  if (
    snapshot.readBinding.manager !== binding.manager ||
    snapshot.readBinding.session !== binding.session ||
    snapshot.readBinding.generation !== binding.generation
  ) {
    throw new Error("The HTML snapshot belongs to a different OMP manager, session, or generation.");
  }
  const slug = snapshot.backend.slug;
  if (snapshot.type !== "html" || typeof slug !== "string" || slug.length === 0 || snapshot.id !== slug) {
    throw new Error("The HTML snapshot is missing its server-provided document reference.");
  }
  if (
    snapshot.scope.profile !== pin.profile ||
    snapshot.scope.gateway !== pin.gateway ||
    !sameLoopIdentity(snapshot.scope.identity as LoopIdentity, pin.identity)
  ) {
    throw new Error("The HTML snapshot identity, profile, or gateway differs from this pinned call; read it again before writing.");
  }
  if (typeof snapshot.version !== "number" || !Number.isInteger(snapshot.version) || snapshot.version < 1) {
    throw new Error("The HTML snapshot is missing its source version.");
  }
  return { slug, version: snapshot.version };
}

function confirmedResponse(error: unknown): { readonly result: unknown; readonly diagnostics: string } | undefined {
  if (error instanceof LoopCredentialPinConfirmedResponseError) {
    return { result: error.result, diagnostics: error.diagnostics };
  }
  if (isRecord(error) && error.outcome === "confirmed" && "result" in error) {
    return {
      result: error.result,
      diagnostics: typeof error.diagnostics === "string" ? error.diagnostics : errorText(error),
    };
  }
  return undefined;
}

function responseData(value: unknown): Record<string, unknown> | undefined {
  let current = value;
  for (let depth = 0; depth < 4; depth++) {
    if (!isRecord(current)) return undefined;
    if ("envelope" in current && isRecord(current.envelope)) {
      current = current.envelope;
      continue;
    }
    if ("data" in current) {
      current = current.data;
      continue;
    }
    if ("result" in current) {
      current = current.result;
      continue;
    }
    return current;
  }
  return undefined;
}

function mutationStatus(error: unknown): HtmlMutationStatus {
  if (error instanceof OctoCliError) return error.certainty;
  if (isRecord(error) && error.outcome === "unknown") return "unknown";
  return "rejected";
}

function resultBase(
  options: HtmlCreateOptions,
  overrides: Partial<HtmlCreateResult>,
): HtmlCreateResult {
  return {
    creation: "rejected",
    creationScope: "not-verified",
    mount: options.driveTarget ? "not-started" : "not-requested",
    mountScope: "not-verified",
    idempotencyKey: options.idempotencyKey,
    idempotencyRecovery: "unsupported",
    ...(options.driveTarget ? {
      driveTarget: { ...options.driveTarget },
      mountOperationId: options.binding.callId,
    } : {}),
    ...overrides,
  };
}


function setCreateReceipt(result: Partial<HtmlCreateResult>, data: Record<string, unknown>): Partial<HtmlCreateResult> {
  const docId = typeof data.doc_id === "string" && data.doc_id.length > 0 ? data.doc_id : undefined;
  const docRef = typeof data.slug === "string" && data.slug.length > 0 ? data.slug : undefined;
  return {
    ...result,
    ...(docId ? { docId } : {}),
    ...(docRef ? { docRef, uri: `octo://html/${encodeURIComponent(docRef)}` } : {}),
  };
}



export async function readHtmlDocument(
  docRef: string,
  options: HtmlDocumentOptions,
): Promise<HtmlDocumentSnapshot> {
  if (typeof docRef !== "string" || docRef.length === 0) throw new Error("An HTML document reference is required.");
  assertProfileMatches(options.profile, options.credentialPin);
  await assertLoopCredentialPinCurrent(options.credentialPin, options.binding, options.signal);
  const result = await runLoopCliWithCredentialPin(
    ["html", "source", docRef],
    undefined,
    options.credentialPin,
    options.binding,
    options.signal,
  );
  if (!scopeMatchesPin(result, options.credentialPin)) {
    throw new Error("The HTML source response identity, profile, or gateway did not match its pinned read call.");
  }
  if (result.cleanupFailed) {
    throw new Error(`The HTML source was read, but pinned credential cleanup failed: ${errorText(result.cleanupError)}`);
  }
  const data = requireRecord(result.envelope.data, "HTML source");
  const slug = requireString(data.slug, "HTML source slug");
  if (slug !== docRef) throw new Error(`Octo HTML source returned slug ${slug} for requested reference ${docRef}`);
  const version = requireVersion(data.version, "HTML source version");
  const html = requireHtml(data.html);
  return snapshotFrom(slug, html, version, options.credentialPin, options.binding);
}

export async function updateHtmlDocument(
  snapshot: HtmlDocumentSnapshot,
  html: string,
  options: HtmlDocumentOptions,
): Promise<HtmlDocumentSnapshot> {
  const pin = options.credentialPin;
  const { slug, version: sourceVersion } = assertSnapshotMatchesPin(snapshot, pin, options.binding, options.profile);
  await assertLoopCredentialPinCurrent(pin, options.binding, options.signal);
  const current = await readHtmlDocument(snapshot.id, options);
  if (
    current.version !== snapshot.version ||
    current.text !== snapshot.text ||
    current.scope.gateway !== snapshot.scope.gateway ||
    current.scope.profile !== snapshot.scope.profile ||
    !sameLoopIdentity(current.scope.identity as LoopIdentity, snapshot.scope.identity as LoopIdentity)
  ) {
    throw new Error("The Octo HTML snapshot is stale; read the latest source and reapply the intended edit before writing.");
  }
  if (html === snapshot.text) return current;

  await assertLoopCredentialPinCurrent(pin, options.binding, options.signal);
  const nextVersion = sourceVersion + 1;
  let result;
  try {
    result = await runLoopCliWithCredentialPin(
      ["html", "publish", "--data", "@-", "--no-retry"],
      JSON.stringify({ slug, html, version: nextVersion }),
      pin,
      options.binding,
      options.signal,
    );
  } catch (error) {
    const confirmed = confirmedResponse(error);
    if (confirmed) {
      throw new HtmlConfirmedResponseError(
        `The HTML update was confirmed by octo-cli, but its response identity could not be verified: ${errorText(error)}`,
        responseData(confirmed.result),
        "not-verified",
        error,
      );
    }
    throw error;
  }

  if (!scopeMatchesPin(result, pin)) {
    throw new HtmlConfirmedResponseError(
      "The HTML update was confirmed by octo-cli, but its response identity, profile, or gateway differs from the pinned call.",
      result.envelope.data,
      "mismatched",
    );
  }
  if (result.cleanupFailed) {
    throw new HtmlConfirmedResponseError(
      `The HTML update was confirmed, but pinned credential cleanup failed: ${errorText(result.cleanupError)}`,
      result.envelope.data,
      "matched",
    );
  }
  let responseSlug: string;
  let version: number;
  try {
    const data = requireRecord(result.envelope.data, "HTML publish response");
    responseSlug = requireString(data.slug, "HTML publish slug");
    version = requireVersion(data.version, "published HTML version");
  } catch (error) {
    throw new HtmlConfirmedResponseError(
      `The HTML update was confirmed, but its publish receipt was invalid: ${errorText(error)}`,
      result.envelope.data,
      "matched",
      error,
    );
  }
  if (responseSlug !== slug || version !== nextVersion) {
    throw new HtmlConfirmedResponseError(
      `The HTML update was confirmed, but octo-cli returned slug/version ${responseSlug}/${version}; expected ${slug}/${nextVersion}.`,
      result.envelope.data,
      "matched",
    );
  }
  return snapshotFrom(slug, html, version, pin, options.binding);
}

export async function createHtmlDocument(
  title: string,
  html: string,
  options: HtmlCreateOptions,
): Promise<HtmlCreateResult> {
  const target = options.driveTarget;
  let docId: string | undefined;
  let docRef: string | undefined;
  let uri: string | undefined;
  let mountId: string | undefined;
  let creation: HtmlMutationStatus = "rejected";
  let creationScope: HtmlScopeCheck = "not-verified";
  let mount: HtmlCreateResult["mount"] = target ? "not-started" : "not-requested";
  let mountScope: HtmlScopeCheck = "not-verified";
  let errorMessage: string | undefined;

  if (!options.idempotencyKey || options.idempotencyKey.trim() !== options.idempotencyKey) {
    errorMessage = "A stable, caller-persisted HTML creation idempotency key is required.";
    return resultBase(options, { creation, creationScope, mount, mountScope, error: errorMessage });
  }
  try {
    assertProfileMatches(options.profile, options.credentialPin);
    await assertLoopCredentialPinCurrent(options.credentialPin, options.binding, options.signal);
  } catch (error) {
    return resultBase(options, { creation, creationScope, mount, mountScope, error: errorText(error) });
  }

  let createRun;
  try {
    createRun = await runLoopCliWithCredentialPin(
      ["html", "publish", "--idempotency-key", options.idempotencyKey, "--data", "@-", "--no-retry"],
      JSON.stringify({ html, meta: { title } }),
      options.credentialPin,
      options.binding,
      options.signal,
    );
  } catch (error) {
    const confirmed = confirmedResponse(error);
    if (confirmed) {
      creation = "succeeded";
      creationScope = "not-verified";
      const data = responseData(confirmed.result);
      if (data) ({ docId, docRef, uri } = setCreateReceipt({ docId, docRef, uri }, data));
      errorMessage = `The HTML create was confirmed by octo-cli, but its response identity could not be verified: ${errorText(error)}`;
    } else {
      creation = mutationStatus(error);
      errorMessage = errorText(error);
    }
    return resultBase(options, {
      creation,
      creationScope,
      mount,
      mountScope,
      ...(docId ? { docId } : {}),
      ...(docRef ? { docRef } : {}),
      ...(uri ? { uri } : {}),
      error: errorMessage,
    });
  }

  creation = "succeeded";
  creationScope = scopeMatchesPin(createRun, options.credentialPin) ? "matched" : "mismatched";
  const createData = isRecord(createRun.envelope.data) ? createRun.envelope.data : undefined;
  if (createData) ({ docId, docRef, uri } = setCreateReceipt({ docId, docRef, uri }, createData));
  if (creationScope === "mismatched") {
    errorMessage = "The HTML create was confirmed, but the response identity, profile, or gateway differs from the pinned caller; no Drive mount was attempted.";
    return resultBase(options, {
      creation,
      creationScope,
      mount,
      mountScope,
      ...(docId ? { docId } : {}),
      ...(docRef ? { docRef } : {}),
      ...(uri ? { uri } : {}),
      error: errorMessage,
    });
  }
  if (!createData || !docId || !docRef) {
    errorMessage = "The HTML create was confirmed, but octo-cli returned no usable doc_id/slug receipt; do not create a replacement.";
    return resultBase(options, {
      creation,
      creationScope,
      mount,
      mountScope,
      ...(docId ? { docId } : {}),
      ...(docRef ? { docRef } : {}),
      ...(uri ? { uri } : {}),
      error: errorMessage,
    });
  }
  if (createRun.cleanupFailed) {
    errorMessage = `The HTML create was confirmed, but pinned credential cleanup failed: ${errorText(createRun.cleanupError)}`;
    return resultBase(options, {
      creation,
      creationScope,
      mount,
      mountScope,
      docId,
      docRef,
      uri,
      error: errorMessage,
    });
  }
  if (!target) {
    return resultBase(options, { creation, creationScope, mount, mountScope, docId, docRef, uri });
  }

  try {
    assertProfileMatches(options.profile, options.credentialPin);
    await assertLoopCredentialPinCurrent(options.credentialPin, options.binding, options.signal);
  } catch (error) {
    mount = "rejected";
    mountScope = "mismatched";
    errorMessage = `The HTML document was created, but the pinned identity changed before Drive mount; do not repeat the create: ${errorText(error)}`;
    return resultBase(options, {
      creation,
      creationScope,
      mount,
      mountScope,
      docId,
      docRef,
      uri,
      error: errorMessage,
    });
  }

  const credential: DriveCredentialBinding = {
    pin: options.credentialPin,
    binding: options.binding,
  };
  let mounted: MountExistingDocumentResult;
  try {
    mounted = await mountExistingDocument(
      target.spaceId,
      target.parentId,
      docId,
      credential,
      options.signal,
    );
  } catch (error) {
    mount = mutationStatus(error);
    errorMessage = `HTML document ${docId} exists; Drive mount result is ${mount}: ${errorText(error)}`;
    return resultBase(options, {
      creation,
      creationScope,
      mount,
      mountScope,
      docId,
      docRef,
      uri,
      error: errorMessage,
    });
  }

  const mountStep = mounted.steps.find((step) => step.operation === "mount");
  mountId = mounted.mountId;
  switch (mountStep?.status) {
    case "confirmed":
      mount = "succeeded";
      mountScope = "matched";
      break;
    case "confirmed-unverified":
      mount = "succeeded";
      mountScope = "not-verified";
      break;
    case "unknown":
      mount = "unknown";
      break;
    case "rejected":
      mount = "rejected";
      break;
    case "not-submitted":
      mount = "not-started";
      break;
    default:
      mount = mounted.outcome === "rejected" ? "rejected" : "unknown";
      break;
  }

  if (typeof mounted.documentId === "string" && mounted.documentId !== docId) {
    mountScope = "mismatched";
    errorMessage = `The Drive mount result names document ${mounted.documentId}, not the created document ${docId}; inspect the target before another mount.`;
  } else if (!mounted.ok) {
    errorMessage = mounted.error;
  }
  return resultBase(options, {
    creation,
    creationScope,
    mount,
    mountScope,
    docId,
    docRef,
    uri,
    ...(mountId ? { mountId } : {}),
    ...(mounted.ok && mounted.warning ? { warning: mounted.warning } : {}),
    ...(errorMessage ? { error: errorMessage } : {}),
  });
}
