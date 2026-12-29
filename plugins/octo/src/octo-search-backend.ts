import { isRecord, OctoCliError, type OctoCliEnvelope } from "./backend.ts";
import { imMessageUri, type ImChannel } from "./im-channels.ts";
import { imCandidate, imChannelArgs, imContext, searchChannel, type ImSearchMessage } from "./im-search.ts";
import {
  assertLoopCredentialPinCurrent,
  captureLoopCredentialPin,
  LoopCredentialPinConfirmedResponseError,
  runLoopCliWithCredentialPin,
  sameLoopIdentity,
  type LoopCredentialPin,
  type LoopCredentialPinBinding,
} from "./loop-backend.ts";
import { PAGE_SIZE, SearchPages, type SearchPage } from "./search-pages.ts";

export interface SearchOctoCandidatesOptions {
  readonly kind: "docs" | "loop" | "drive" | "im" | "html" | "comments" | "replies";
  readonly checkpoint?: SearchCheckpoint;
  readonly taskId?: string;
  readonly commentId?: string;
  readonly channel?: ImChannel;
  readonly terms: string[];
  readonly workspaceId?: string;
  readonly spaceId?: string;
  readonly folderId?: string;
  readonly profile?: string;
  readonly binding: LoopCredentialPinBinding;
  readonly signal?: AbortSignal;
  readonly maxCandidates?: number;
  readonly onPage?: (page: SearchOctoCandidatesResult) => Promise<void>;
}

export interface OctoSearchCandidate {
  readonly uri: string;
  readonly im?: ImSearchMessage;
  readonly commentText?: string;
  readonly contentUri?: string;
  readonly title?: string;
  readonly excerpt?: string;
  readonly excerptSource?: "index";
  readonly type: string;
  readonly contentAvailability: "not-fetched" | "metadata-only" | "content-addressable" | "unreadable" | "unknown";
}

export interface SearchOctoCandidatesResult {
  readonly candidates: OctoSearchCandidate[];
  readonly warnings: string[];
  readonly assertCurrent: (signal?: AbortSignal) => Promise<void>;
  readonly around?: (message: ImSearchMessage, signal?: AbortSignal) => Promise<string>;
}

const MAX_CANDIDATES = 100;
const MAX_FOLDER_BROWSES = 100;
const COMMENT_RECORD_LIMIT = 2_000;
const UUID_PATTERN = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i;
const MAX_DRIVE_ID = "18446744073709551615";

function throwIfAborted(signal?: AbortSignal): void {
  if (signal?.aborted) {
    throw signal.reason instanceof Error ? signal.reason : new DOMException("The operation was aborted.", "AbortError");
  }
}

function scopedUri(uri: string, profile: string | undefined): string {
  return profile === undefined ? uri : `${uri}?profile=${encodeURIComponent(profile)}`;
}

function optionalString(record: Record<string, unknown>, keys: readonly string[]): string | undefined {
  for (const key of keys) {
    const value = record[key];
    if (typeof value === "string" && value.length > 0) return value;
  }
  return undefined;
}

function optionalCount(value: unknown): number | undefined {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : undefined;
}

function isControlText(value: string): boolean {
  return /[\u0000-\u001f\u007f]/.test(value);
}

function collectionPage(
  envelope: OctoCliEnvelope,
  description: string,
): { items: unknown[]; body?: Record<string, unknown>; pagination?: Record<string, unknown> } {
  const data = envelope.data;
  if (Array.isArray(data)) {
    return {
      items: data,
      pagination: isRecord(envelope._pagination) ? envelope._pagination : undefined,
    };
  }
  if (!isRecord(data)) throw new Error(`octo-cli returned invalid ${description} search page`);
  if (Array.isArray(data.items)) {
    const pagination = isRecord(envelope._pagination)
      ? envelope._pagination
      : isRecord(data.pagination)
        ? data.pagination
        : isRecord(data._pagination)
          ? data._pagination
          : undefined;
    return { items: data.items, body: data, pagination };
  }
  if (Array.isArray(data.data)) {
    const pagination = isRecord(envelope._pagination)
      ? envelope._pagination
      : isRecord(data.pagination)
        ? data.pagination
        : undefined;
    return { items: data.data, body: data, pagination };
  }
  throw new Error(`octo-cli returned invalid ${description} search items`);
}

function pageMetadata(page: SearchPage, record: Record<string, unknown> | undefined): SearchPage {
  if (!record) return page;
  const total = optionalCount(record.total);
  const pageValue = optionalCount(record.page ?? record.page_index ?? record.pageIndex);
  const pageSize = optionalCount(record.page_size ?? record.pageSize);
  const cursorValue = record.nextCursor ?? record.next_cursor;
  const cursor = typeof cursorValue === "string" && cursorValue.length > 0 ? cursorValue : undefined;
  const truncated = typeof record.truncated === "boolean" ? record.truncated : undefined;
  const hasMoreValue = record.has_more ?? record.hasMore ?? record.has_next_page ?? record.hasNextPage;
  const hasMore = typeof hasMoreValue === "boolean" ? hasMoreValue : undefined;
  return {
    items: page.items,
    ...(total !== undefined ? { total } : {}),
    ...(cursor !== undefined ? { cursor } : {}),
    ...(truncated !== undefined ? { truncated } : {}),
    ...(pageValue !== undefined ? { page: pageValue } : {}),
    ...(pageSize !== undefined ? { pageSize } : {}),
    ...(hasMore !== undefined ? { hasMore } : {}),
  };
}

function cursorPage(envelope: OctoCliEnvelope, domain: string): SearchPage {
  const result = collectionPage(envelope, domain);
  const metadata = { ...result.pagination, ...result.body };
  return pageMetadata({ items: result.items }, metadata);
}

function loopPage(envelope: OctoCliEnvelope): SearchPage {
  const result = collectionPage(envelope, "Loop task");
  return pageMetadata({ items: result.items }, result.pagination ?? result.body);
}

function drivePage(envelope: OctoCliEnvelope): SearchPage {
  const result = collectionPage(envelope, "Drive");
  const metadata = { ...result.pagination, ...result.body };
  return pageMetadata({ items: result.items }, metadata);
}

function indexedExcerpt(record: Record<string, unknown>, nested?: Record<string, unknown>): string | undefined {
  const fields = [record, ...(nested && nested !== record ? [nested] : [])];
  for (const source of fields) {
    for (const key of ["excerpt", "snippet", "highlight", "highlight_text", "highlightText", "content_snippet", "contentSnippet"]) {
      const value = source[key];
      if (typeof value === "string" && value.length > 0) return value;
      if (Array.isArray(value)) {
        const text = value.filter((item): item is string => typeof item === "string" && item.length > 0).join("\n…\n");
        if (text) return text;
      }
      if (isRecord(value)) {
        const text = Object.values(value)
          .flatMap((item) => Array.isArray(item) ? item : [item])
          .filter((item): item is string => typeof item === "string" && item.length > 0)
          .join("\n…\n");
        if (text) return text;
      }
    }
    const highlights = source.highlights;
    if (Array.isArray(highlights)) {
      const text = highlights.filter((item): item is string => typeof item === "string" && item.length > 0).join("\n…\n");
      if (text) return text;
    }
  }
  return undefined;
}

function makeCandidate(
  uri: string,
  profile: string | undefined,
  record: Record<string, unknown>,
  type: string,
  contentAvailability: OctoSearchCandidate["contentAvailability"],
  contentUri?: string,
  nested?: Record<string, unknown>,
): OctoSearchCandidate {
  const excerpt = indexedExcerpt(record, nested);
  const title = optionalString(record, ["title", "name", "file_name", "fileName"]) ??
    (nested ? optionalString(nested, ["title", "name", "file_name", "fileName"]) : undefined);
  return Object.freeze({
    uri: scopedUri(uri, profile),
    ...(contentUri !== undefined ? { contentUri: scopedUri(contentUri, profile) } : {}),
    ...(title !== undefined ? { title } : {}),
    ...(excerpt !== undefined ? { excerpt, excerptSource: "index" as const } : {}),
    type,
    contentAvailability,
  });
}

function docsCandidate(item: unknown, profile: string | undefined): OctoSearchCandidate {
  if (!isRecord(item)) throw new Error("invalid Docs candidate record");
  const id = optionalString(item, ["docId", "doc_id", "document_id", "documentId", "id"]);
  if (!id || isControlText(id)) throw new Error("missing Docs document ID");
  const type = optionalString(item, ["docType", "doc_type", "type"]) ?? "document";
  return makeCandidate(`octo://docs/${encodeURIComponent(id)}`, profile, item, type, "not-fetched");
}

function loopCandidate(item: unknown, workspaceId: string, profile: string | undefined): OctoSearchCandidate {
  if (!isRecord(item)) throw new Error("invalid Loop task candidate record");
  const id = optionalString(item, ["task_id", "taskId", "id"]);
  if (!id || !UUID_PATTERN.test(id)) throw new Error("invalid Loop task ID; expected a UUID");
  const candidateWorkspace = optionalString(item, ["workspace_id", "workspaceId"]);
  if (candidateWorkspace && candidateWorkspace.toLowerCase() !== workspaceId) {
    throw new Error("Loop task candidate belongs to another workspace");
  }
  return makeCandidate(
    `octo://loop/workspaces/${encodeURIComponent(workspaceId)}/tasks/${encodeURIComponent(id.toLowerCase())}`,
    profile,
    item,
    "task",
    "not-fetched",
  );
}

export function isDriveParentId(value: unknown): value is string {
  return typeof value === "string" && /^(?:0|[1-9]\d*)$/.test(value) &&
    (value.length < MAX_DRIVE_ID.length || value.length === MAX_DRIVE_ID.length && value <= MAX_DRIVE_ID);
}

function driveCandidate(item: unknown, profile: string | undefined, spaceId: string | undefined): OctoSearchCandidate {
  if (!isRecord(item)) throw new Error("invalid Drive candidate record");
  const node = isRecord(item.node) ? item.node : item;
  const id = optionalString(node, ["file_id", "fileId", "id"]);
  if (!id || !/^\d+$/.test(id)) throw new Error("Drive candidate ID is not a lossless decimal string");
  const canonicalId = id.replace(/^0+(?=\d)/, "");
  if (canonicalId === "0" || !isDriveParentId(canonicalId)) {
    throw new Error("Drive candidate ID is outside the unsigned 64-bit range");
  }
  const nodeSpace = optionalString(node, ["space_id", "spaceId"]);
  if (spaceId !== undefined && nodeSpace !== spaceId) {
    throw new Error(nodeSpace ? "Drive candidate belongs to another space" : "Drive candidate has no verifiable space ID");
  }
  const type = (optionalString(node, ["type", "kind", "node_type", "nodeType", "file_type", "fileType"]) ?? "unknown").toLowerCase();
  const explicitlyUnreadable = node.readable === false || node.can_read === false || node.canRead === false;
  const uri = `octo://drive/files/${id}`;
  if (explicitlyUnreadable) {
    return makeCandidate(uri, profile, item, type, "unreadable", undefined, node);
  }
  if (type === "folder") return makeCandidate(uri, profile, item, type, "metadata-only", undefined, node);
  if (type === "blob" || type === "doc") {
    return makeCandidate(uri, profile, item, type, "content-addressable", `${uri}/content`, node);
  }
  return makeCandidate(uri, profile, item, type, "unknown", undefined, node);
}

function responseErrorKind(error: unknown): string {
  if (error instanceof OctoCliError) return error.errorType ?? error.name;
  if (error instanceof Error) return error.name || "Error";
  return "unknown error";
}
class SearchCredentialCleanupError extends Error {
  constructor() {
    super("The private Octo credential snapshot could not be removed; search results were withheld.");
    this.name = "SearchCredentialCleanupError";
  }
}


function isIdentityFailure(error: unknown): boolean {
  return error instanceof LoopCredentialPinConfirmedResponseError ||
    (error instanceof OctoCliError && (error.name === "CredentialSnapshotError" || error.errorType === "CredentialSnapshotError"));
}
function assertTaskModeAllowsSearch(kind: SearchOctoCandidatesOptions["kind"]): void {
  if (kind === "loop" || kind === "comments" || kind === "replies" || process.env.OCTO_CREDENTIAL_MODE !== "task") return;
  const domain = kind === "docs" ? "Docs" : kind === "im" ? "IM" : kind === "html" ? "HTML" : "Drive";
  throw new OctoCliError(
    `OCTO_CREDENTIAL_MODE=task only allows Loop commands; ${domain} search was not started.`,
    "rejected",
    "credential_mode_restricted",
  );
}

function ensureCompleteSearchWarning(kind: SearchOctoCandidatesOptions["kind"]): string {
  if (kind === "html") return "HTML search checks readable source from the current document listing only.";
  if (kind === "comments" || kind === "replies") return `Loop ${kind} search checks comment content in the selected task only.`;
  const domain = kind === "loop" ? "Loop task" : kind === "docs" ? "Docs" : kind === "im" ? "IM" : "Drive";
  return `${domain} search returns indexed server-side candidates, not a complete scan; matching resources may be omitted.`;
}

function validateOptions(options: SearchOctoCandidatesOptions): { terms: string[]; workspaceId?: string; spaceId?: string } {
  if (options.maxCandidates !== undefined && (!Number.isSafeInteger(options.maxCandidates) || options.maxCandidates < 1)) {
    throw new Error("Octo search maxCandidates must be a positive safe integer.");
  }
  if (!Array.isArray(options.terms)) throw new Error("Octo search terms must be an array of strings.");
  const terms: string[] = [];
  const seenTerms = new Set<string>();
  for (const raw of options.terms) {
    if (typeof raw !== "string") throw new Error("Octo search terms must be an array of strings.");
    let term = raw.trim();
    if (options.kind === "im" && term.length > 64) term = Array.from(term).slice(0, 64).join("");
    if (!term) continue;
    if (isControlText(term)) throw new Error("Octo search terms cannot contain control characters.");
    if (!seenTerms.has(term)) {
      seenTerms.add(term);
      terms.push(term);
    }
  }
  if (terms.length === 0) throw new Error("Octo search requires at least one non-empty search term.");

  if (options.channel !== undefined &&
    (options.kind !== "im" || !searchChannel(options.channel.channel_type, options.channel.channel_id))) {
    throw new Error("IM search requires a valid conversation scope.");
  }
  if (options.kind === "im" && options.spaceId !== undefined) throw new Error("IM search does not accept a Drive space ID.");
  if (options.folderId !== undefined &&
    (options.kind !== "drive" || !options.spaceId || !isDriveParentId(options.folderId))) {
    throw new Error("Drive folder search requires a space ID and a decimal uint64 parent ID.");
  }
  const comments = options.kind === "comments" || options.kind === "replies";
  if (comments ? !options.taskId || !UUID_PATTERN.test(options.taskId) : options.taskId !== undefined) {
    throw new Error("Only Loop comment and reply searches accept and require a task UUID.");
  }
  if (options.kind === "replies" ? !options.commentId || !UUID_PATTERN.test(options.commentId) : options.commentId !== undefined) {
    throw new Error("Only Loop reply searches accept and require a parent comment UUID.");
  }
  if (options.kind === "loop" || comments) {
    if (options.spaceId !== undefined) throw new Error("Loop task search does not accept a Drive space ID.");
    if (typeof options.workspaceId !== "string" || !UUID_PATTERN.test(options.workspaceId)) {
      throw new Error("Loop task search requires an explicit workspace UUID.");
    }
    return { terms: comments ? [terms[0]!] : terms, workspaceId: options.workspaceId.toLowerCase() };
  }
  if (options.workspaceId !== undefined) throw new Error(`${options.kind} search does not accept a Loop workspace ID.`);
  if (options.kind === "html") {
    if (options.spaceId !== undefined) throw new Error("HTML search does not accept a Drive space ID.");
    return { terms: [terms[0]!] };
  }
  if (options.kind === "docs" && options.spaceId !== undefined) throw new Error("Docs search does not accept a Drive space ID.");
  if (options.kind === "drive" && options.spaceId !== undefined && (!options.spaceId || isControlText(options.spaceId))) {
    throw new Error("Drive space search requires a non-empty space ID without control characters.");
  }
  return { terms, ...(options.kind === "drive" && options.spaceId !== undefined ? { spaceId: options.spaceId } : {}) };
}

async function runPage(
  args: string[],
  pin: LoopCredentialPin,
  binding: LoopCredentialPinBinding,
  signal?: AbortSignal,
): Promise<OctoCliEnvelope> {
  throwIfAborted(signal);
  const result = await runLoopCliWithCredentialPin(args, undefined, pin, binding, signal);
  if (result.cleanupFailed) throw new SearchCredentialCleanupError();
  await assertLoopCredentialPinCurrent(pin, binding, signal);
  return result.envelope;
}

async function handlePageFailure(
  error: unknown,
  signal: AbortSignal | undefined,
  assertCurrent: (signal?: AbortSignal) => Promise<void>,
): Promise<void> {
  if (error instanceof SearchCredentialCleanupError) throw error;
  if (error instanceof Error && error.message.includes("Temporary credential snapshot cleanup also failed:")) {
    throw new SearchCredentialCleanupError();
  }
  if (error instanceof OctoCliError && (
    ["auth_error", "permission", "credential_mode_restricted"].includes(error.errorType?.toLowerCase() ?? "") ||
    error.message.includes("OCTO_CREDENTIAL_MODE=task only allows Loop commands")
  )) throw error;
  if (isIdentityFailure(error)) {
    throw new Error("The Octo identity, gateway, or credential snapshot changed during search; results were withheld.");
  }
  throwIfAborted(signal);
  await assertCurrent(signal);
}

function cursorArgs(kind: "docs" | "im", channel: ImChannel | undefined, term: string, cursor: string | undefined): string[] {
  return [
    kind === "im" ? "message" : "docs", "search", ...imChannelArgs(channel), `--keyword=${term}`, `--page-size=${PAGE_SIZE}`,
    ...(cursor !== undefined ? [`--cursor=${cursor}`] : []),
  ];
}

function loopArgs(term: string, workspaceId: string, page: number): string[] {
  const flags = [
    `--workspace-id=${workspaceId}`,
    `--page=${page}`,
    `--page-size=${PAGE_SIZE}`,
  ];
  return term.startsWith("-")
    ? ["loop", "task", "search", ...flags, "--", term]
    : ["loop", "task", "search", term, ...flags];
}

function driveArgs(term: string, spaceId: string | undefined, page: number): string[] {
  return [
    "drive", "search", `--q=${term}`,
    `--scope=${spaceId === undefined ? "all" : "space"}`,
    ...(spaceId !== undefined ? [`--space-id=${spaceId}`] : []),
    `--page-index=${page}`,
    `--page-size=${PAGE_SIZE}`,
  ];
}

// Search supports only all/space. Breadcrumbs are names, not IDs, and indexed
// parent IDs can be stale. Intersect hits with live, verified directory edges.
interface DriveTraversal {
  readonly verified: Set<string>;
  // Insertion order is the BFS queue. A folder stays pending if its request
  // is aborted, but completed edges survive the next call's new signal.
  readonly folders: Map<string, boolean>;
}

async function* browseDriveFolder(
  spaceId: string,
  { verified, folders }: DriveTraversal,
  warnings: Set<string>,
  options: SearchOctoCandidatesOptions,
  pin: LoopCredentialPin,
  assertCurrent: SearchOctoCandidatesResult["assertCurrent"],
): AsyncGenerator<void> {
  const invalid = "Drive browse returned invalid directory entries; coverage is incomplete.";
  for (const [parentId, complete] of folders) {
    if (complete) continue;
    let envelope: OctoCliEnvelope;
    try {
      envelope = await runPage(
        ["drive", "browse", `--space-id=${spaceId}`, `--parent-id=${parentId}`],
        pin, options.binding, options.signal,
      );
    } catch (error) {
      await handlePageFailure(error, options.signal, assertCurrent);
      warnings.add(`Drive browse failed; unverified candidates were omitted and coverage is incomplete (${responseErrorKind(error)}).`);
      folders.set(parentId, true);
      continue;
    }
    folders.set(parentId, true);
    const data = envelope.data;
    if (!isRecord(data) || !Array.isArray(data.entries)) {
      warnings.add(invalid);
      continue;
    }
    // Drive v1 returns the full listing; page_size does not limit entries.
    for (const meta of [data, data.page, envelope._pagination]) {
      if (!isRecord(meta)) continue;
      if (meta.truncated === true || meta.has_more === true ||
        (meta.total !== undefined && meta.total !== data.entries.length)) {
        warnings.add("Drive browse reported a partial listing; coverage is incomplete.");
      }
    }
    for (const entry of data.entries) {
      if (!isRecord(entry) || entry.space_id !== spaceId || entry.parent_id !== parentId ||
        !isDriveParentId(entry.id) || entry.id === "0" || folders.has(entry.id) ||
        (entry.type !== "folder" && entry.type !== "blob" && entry.type !== "doc")) {
        warnings.add(invalid);
        continue;
      }
      verified.add(scopedUri(`octo://drive/files/${entry.id}`, options.profile));
      if (entry.type !== "folder") continue;
      if (folders.size < MAX_FOLDER_BROWSES) folders.set(entry.id, false);
      else warnings.add(`Drive browse reached the ${MAX_FOLDER_BROWSES}-folder limit; coverage is incomplete.`);
    }
    yield;
  }
}

interface SearchState {
  owner?: LoopCredentialPinBinding;
  pin?: LoopCredentialPin;
  assertCurrent?: SearchOctoCandidatesResult["assertCurrent"];
  key?: string;
  pages?: SearchPages;
  readonly warnings: Set<string>;
  drive?: DriveTraversal;
  readonly seen: Set<string>;
  readonly pending: OctoSearchCandidate[];
  readonly prefetched: Map<number, SearchPage | null>;
  parentFound: boolean;
}

const progress = Symbol.for("oh-my-pi.octo.search-progress.v1");
export interface SearchCheckpoint {
  readonly more: boolean;
  readonly assertCurrent?: SearchOctoCandidatesResult["assertCurrent"];
  readonly [progress]: SearchState;
}

export function createSearchCheckpoint(): SearchCheckpoint {
  const state: SearchState = {
    warnings: new Set(), seen: new Set(), pending: [], prefetched: new Map(), parentFound: false,
  };
  return {
    [progress]: state,
    get more() { return state.pending.length > 0 || (state.pages?.more ?? true); },
    get assertCurrent() { return state.assertCurrent; },
  };
}

function htmlCandidate(item: unknown, profile?: string): OctoSearchCandidate {
  if (!isRecord(item) || typeof item.slug !== "string" || !item.slug || isControlText(item.slug) ||
    item.slug.trim() !== item.slug || /^_(help|schema)$/i.test(item.slug) ||
    item.slug.startsWith("-") || item.slug === "." || item.slug === ".." || /[/\\?#]/.test(item.slug)) {
    throw new Error("Invalid HTML document slug");
  }
  return { uri: scopedUri(`octo://html/${encodeURIComponent(item.slug)}`, profile), type: "html", contentAvailability: "not-fetched" };
}

function commentCandidate(
  item: unknown, workspace: string, task: string, parent: string | undefined, profile: string | undefined, state: SearchState,
): OctoSearchCandidate | undefined {
  if (!isRecord(item) || typeof item.comment_id !== "string" || !UUID_PATTERN.test(item.comment_id) ||
    typeof item.task_id !== "string" || item.task_id.toLowerCase() !== task ||
    (item.workspace_id !== undefined && (typeof item.workspace_id !== "string" || item.workspace_id.toLowerCase() !== workspace)) ||
    typeof item.content !== "string" || item.truncated === true ||
    (item.parent_id !== null && (typeof item.parent_id !== "string" || !UUID_PATTERN.test(item.parent_id)))) {
    throw new Error("Invalid Loop comment identity or content");
  }
  const id = item.comment_id.toLowerCase();
  const parentId = item.parent_id?.toLowerCase();
  if (id === parentId) throw new Error("Self-referencing Loop comment");
  if (parent) {
    if (id === parent) state.parentFound = true;
    if (parentId !== parent) return;
  }
  return {
    uri: scopedUri(`octo://loop/workspaces/${workspace}/tasks/${task}/comments/${id}`, profile),
    type: "comment", commentText: item.content, contentAvailability: "content-addressable",
  };
}

export async function searchOctoCandidates(options: SearchOctoCandidatesOptions): Promise<SearchOctoCandidatesResult> {
  const scope = validateOptions(options);
  const { binding, signal, kind, profile } = options;
  const task = options.taskId?.toLowerCase();
  const parent = options.commentId?.toLowerCase();
  const checkpoint = options.checkpoint ?? createSearchCheckpoint();
  const state = checkpoint[progress];
  const key = JSON.stringify([kind, options.terms, profile, scope.workspaceId, task, parent, scope.spaceId, options.folderId, options.channel]);
  throwIfAborted(signal);
  assertTaskModeAllowsSearch(kind);
  if (state.owner && (state.key !== key || state.owner.manager !== binding.manager || state.owner.session !== binding.session ||
    state.owner.generation !== binding.generation)) throw new Error("Different Octo search or session for checkpoint.");
  await state.assertCurrent?.(signal);
  const pin = await captureLoopCredentialPin(profile, binding, signal);
  if (pin.profile !== profile || state.pin && (state.pin.gateway !== pin.gateway || !sameLoopIdentity(state.pin.identity, pin.identity))) {
    throw new Error("The Octo identity, gateway, or credential snapshot changed during search; results were withheld.");
  }
  const assertCurrent = (currentSignal?: AbortSignal) => assertLoopCredentialPinCurrent(pin, binding, currentSignal);
  state.owner = binding;
  state.pin = pin;
  state.key = key;
  state.assertCurrent = assertCurrent;
  await assertCurrent(signal);
  assertTaskModeAllowsSearch(kind);

  const { warnings, pending, seen, prefetched } = state;
  const pages = state.pages ??= new SearchPages(kind, scope.terms, warnings);
  const candidates: OctoSearchCandidate[] = [];
  const limit = Math.min(options.maxCandidates ?? MAX_CANDIDATES, MAX_CANDIDATES);
  warnings.add(ensureCompleteSearchWarning(kind));
  const messages = new WeakMap<ImSearchMessage, string>();
  if (kind === "im") {
    if (pin.identity.bot_kind === "app_bot") throw new Error("App Bot credentials cannot search IM; use a User Bot or user API key.");
    if (pin.identity.bot_kind === "user_key") warnings.add("user_key 仅可搜索；只能读取索引预览，非完整消息原文，覆盖不完整。");
  }
  const around = async (message: ImSearchMessage, currentSignal = signal): Promise<string> => {
    if (messages.get(message) !== imMessageUri(message.channel, message.messageId, profile)) {
      throw new Error("IM context requires a candidate from this search");
    }
    const args = ["message", "search", "around", ...imChannelArgs(message.channel), `--anchor-message-id=${message.messageId}`, "--page-size=3"];
    const envelope = await runPage(args, pin, binding, currentSignal);
    return imContext(envelope.data, message);
  };
  const result = (rows: OctoSearchCandidate[]): SearchOctoCandidatesResult => ({
    candidates: rows,
    warnings: [...warnings],
    assertCurrent,
    ...(options.kind === "im" ? { around } : {}),
  });

  const getPage = async (index: number, number: number): Promise<SearchPage | null> => {
    const term = scope.terms[index]!;
    const run = (args: string[]) => runPage(args, pin, binding, signal);
    try {
      switch (kind) {
        case "im": case "docs":
          return cursorPage(await run(cursorArgs(kind, options.channel, term, pages.cursor)), kind);
        case "drive":
          return drivePage(await run(driveArgs(term, scope.spaceId, number)));
        case "loop":
          return loopPage(await run(loopArgs(term, scope.workspaceId!, number)));
        case "html":
          return cursorPage(await run(["html", "list", `--page=${number}`, `--page-size=${PAGE_SIZE}`]), "HTML");
        case "comments": case "replies":
          return loopPage(await run(["loop", "task", "comment", "list", task!, `--workspace-id=${scope.workspaceId}`,
            `--page=${number}`, `--page-size=${PAGE_SIZE}`]));
      }
    } catch (error) {
      await handlePageFailure(error, signal, assertCurrent);
      warnings.add(`${kind} search term ${index + 1} failed at page ${number} after returning ${index === pages.term ? pages.returned : 0} candidate rows; coverage is incomplete (${responseErrorKind(error)}).`);
      return null;
    }
  };

  const fetchPage = async (): Promise<SearchPage | null> => {
    const index = pages.term;
    if (!prefetched.has(index)) {
      if (kind !== "loop" || pages.number !== 1 || !/^[\w-]+-\d+$/.test(scope.terms[index]!)) {
        return getPage(index, pages.number);
      }
      // Buffer only a single wave of first pages. Never leave a request running
      // while handing off candidates, including on cancellation or auth errors.
      const wave: Promise<void>[] = [];
      const width = Math.min(4, limit - candidates.length);
      for (let i = index; i < scope.terms.length && i < index + width && /^[\w-]+-\d+$/.test(scope.terms[i]!); i++) {
        if (!prefetched.has(i)) wave.push(getPage(i, 1).then(page => { prefetched.set(i, page); }));
      }
      for (const settled of await Promise.allSettled(wave)) {
        if (settled.status === "rejected") throw settled.reason;
      }
    }
    const page = prefetched.get(index)!;
    prefetched.delete(index);
    return page;
  };

  const convert = (item: unknown): OctoSearchCandidate | undefined => {
    switch (kind) {
      case "im":
        if (!options.channel && isRecord(item) && item.result_type === "file") return;
        return imCandidate(item, options.channel, profile);
      case "docs": return docsCandidate(item, profile);
      case "drive": return driveCandidate(item, profile, scope.spaceId);
      case "loop": return loopCandidate(item, scope.workspaceId!, profile);
      case "html": return htmlCandidate(item, profile);
      case "comments": case "replies": return commentCandidate(item, scope.workspaceId!, task!, parent, profile, state);
    }
  };
  // Resume one traversal across index pages, only until the next hit is verified.
  const drive = options.folderId === undefined ? undefined : state.drive ??= {
    verified: new Set<string>(), folders: new Map([[options.folderId, false]]),
  };
  let folders = drive && browseDriveFolder(scope.spaceId!, drive, warnings, options, pin, assertCurrent);
  while (checkpoint.more && candidates.length < limit) {
    throwIfAborted(signal);
    // Drain any already-fetched identifiers in order, so duplicate and empty
    // results don't create a spurious continuation at the exact batch limit.
    while (pages.more && (!pending.length || (parent && !state.parentFound) || prefetched.has(pages.term))) {
      const page = await fetchPage();
      if (!page) {
        pages.finishTerm();
        continue;
      }
      const context = pages.context;
      const commentCount = task ? pages.returned + page.items.length : 0;
      if (task && Math.max(page.total ?? 0, commentCount) >= COMMENT_RECORD_LIMIT) {
        warnings.add(`Loop comment pagination reached the CLI's ${COMMENT_RECORD_LIMIT}-record limit; truncation is possible and coverage is incomplete.`);
      }
      if (!pages.advance(page)) continue;
      if (commentCount >= COMMENT_RECORD_LIMIT && pages.more) pages.finishTerm();
      for (const item of page.items) {
        try {
          const candidate = convert(item);
          if (!candidate || seen.has(candidate.uri)) continue;
          seen.add(candidate.uri);
          pending.push(candidate);
        } catch (error) {
          warnings.add(`${context}: one candidate was omitted because its resource identity or scope was invalid (${responseErrorKind(error)}).`);
        }
      }
    }
    // Replies may precede their parent, even by several pages.
    if (parent && !state.parentFound) {
      throw new Error(`The parent Loop comment could not be verified in the selected task; coverage is incomplete. ${[...warnings].join(" ")}`);
    }

    const batch: OctoSearchCandidate[] = [];
    let consumed = 0;
    for (const candidate of pending) {
      if (batch.length + candidates.length >= limit) break;
      // Don't hold already verified matches behind another browse request.
      if (batch.length && folders && !drive!.verified.has(candidate.uri)) break;
      consumed++;
      if (drive) {
        while (folders && !drive.verified.has(candidate.uri)) {
          if ((await folders.next()).done) folders = undefined;
        }
        if (!drive.verified.has(candidate.uri)) continue;
      }
      if (candidate.im) messages.set(candidate.im, candidate.uri);
      batch.push(candidate);
    }
    throwIfAborted(signal);
    candidates.push(...batch);
    // Ownership transfers at invocation, not promise settlement. In particular,
    // an interrupted judge may have already finished non-adjacent batch items.
    let handedOff: Promise<void> | undefined;
    try {
      if (batch.length) handedOff = options.onPage?.(result(batch));
    } finally {
      pending.splice(0, consumed);
    }
    await handedOff;
  }
  throwIfAborted(signal);
  await assertCurrent(signal);
  const output = result(candidates);
  if (checkpoint.more) output.warnings.push(`${kind} search reached the ${limit}-candidate limit; coverage is incomplete.`);
  return output;
}
