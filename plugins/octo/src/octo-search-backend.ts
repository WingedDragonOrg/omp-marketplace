import { isRecord, OctoCliError, type OctoCliEnvelope } from "./backend.ts";
import { imMessageUri, type ImChannel } from "./im-channels.ts";
import { imCandidate, imChannelArgs, imContext, searchChannel, type ImSearchMessage } from "./im-search.ts";
import {
  assertLoopCredentialPinCurrent,
  captureLoopCredentialPin,
  LoopCredentialPinConfirmedResponseError,
  runLoopCliWithCredentialPin,
  type LoopCredentialPin,
  type LoopCredentialPinBinding,
} from "./loop-backend.ts";

export interface SearchOctoCandidatesOptions {
  readonly kind: "docs" | "loop" | "drive" | "im";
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
  readonly around?: (message: ImSearchMessage) => Promise<string>;
}

const PAGE_SIZE = 50;
const MAX_PAGES_PER_TERM = 100;
const MAX_FOLDER_BROWSES = 100;
const UUID_PATTERN = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i;
const MAX_DRIVE_ID = "18446744073709551615";

type SearchPage = {
  readonly items: unknown[];
  readonly total?: number;
  readonly cursor?: string;
  readonly truncated?: boolean;
  readonly page?: number;
  readonly pageSize?: number;
  readonly hasMore?: boolean;
};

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
  if (kind === "loop" || process.env.OCTO_CREDENTIAL_MODE !== "task") return;
  const domain = kind === "docs" ? "Docs" : kind === "im" ? "IM" : "Drive";
  throw new OctoCliError(
    `OCTO_CREDENTIAL_MODE=task only allows Loop commands; ${domain} search was not started.`,
    "rejected",
    "credential_mode_restricted",
  );
}

function ensureCompleteSearchWarning(kind: SearchOctoCandidatesOptions["kind"]): string {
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
  if (options.kind === "loop") {
    if (options.spaceId !== undefined) throw new Error("Loop task search does not accept a Drive space ID.");
    if (typeof options.workspaceId !== "string" || !UUID_PATTERN.test(options.workspaceId)) {
      throw new Error("Loop task search requires an explicit workspace UUID.");
    }
    return { terms, workspaceId: options.workspaceId.toLowerCase() };
  }
  if (options.workspaceId !== undefined) throw new Error(`${options.kind} search does not accept a Loop workspace ID.`);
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
async function* browseDriveFolder(
  spaceId: string,
  folderId: string,
  verified: Set<string>,
  warnings: Set<string>,
  options: SearchOctoCandidatesOptions,
  pin: LoopCredentialPin,
  assertCurrent: SearchOctoCandidatesResult["assertCurrent"],
): AsyncGenerator<void> {
  const folders = new Set([folderId]);
  const invalid = "Drive browse returned invalid directory entries; coverage is incomplete.";
  for (const parentId of folders) {
    let envelope: OctoCliEnvelope;
    try {
      envelope = await runPage(
        ["drive", "browse", `--space-id=${spaceId}`, `--parent-id=${parentId}`],
        pin, options.binding, options.signal,
      );
    } catch (error) {
      await handlePageFailure(error, options.signal, assertCurrent);
      warnings.add(`Drive browse failed; unverified candidates were omitted and coverage is incomplete (${responseErrorKind(error)}).`);
      continue;
    }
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
      if (folders.size < MAX_FOLDER_BROWSES) folders.add(entry.id);
      else warnings.add(`Drive browse reached the ${MAX_FOLDER_BROWSES}-folder limit; coverage is incomplete.`);
    }
    yield;
  }
}

export async function searchOctoCandidates(options: SearchOctoCandidatesOptions): Promise<SearchOctoCandidatesResult> {
  const scope = validateOptions(options);
  throwIfAborted(options.signal);
  assertTaskModeAllowsSearch(options.kind);
  const pin = await captureLoopCredentialPin(options.profile, options.binding, options.signal);
  if (pin.profile !== options.profile) throw new Error("The Octo CLI did not preserve the requested profile selection.");
  const assertCurrent = (signal?: AbortSignal): Promise<void> =>
    assertLoopCredentialPinCurrent(pin, options.binding, signal);
  await assertCurrent(options.signal);
  assertTaskModeAllowsSearch(options.kind);

  const candidates = new Map<string, OctoSearchCandidate>();
  const warnings = new Set<string>([ensureCompleteSearchWarning(options.kind)]);
  const reportFailure = async (termIndex: number, page: number, returned: number, error: unknown): Promise<void> => {
    await handlePageFailure(error, options.signal, assertCurrent);
    warnings.add(
      `${options.kind} search term ${termIndex + 1} failed at page ${page} after returning ${returned} candidate rows; coverage is incomplete (${responseErrorKind(error)}).`,
    );
  };

  if (options.kind === "im") {
    if (pin.identity.bot_kind === "app_bot") throw new Error("App Bot credentials cannot search IM; use a User Bot or user API key.");
    if (pin.identity.bot_kind === "user_key") warnings.add("user_key 仅可搜索；只能读取索引预览，非完整消息原文，覆盖不完整。");
  }
  const around = async (message: ImSearchMessage): Promise<string> => {
    const uri = imMessageUri(message.channel, message.messageId, options.profile);
    if (candidates.get(uri)?.im !== message) throw new Error("IM context requires a candidate from this search");
    const args = ["message", "search", "around", ...imChannelArgs(message.channel), `--anchor-message-id=${message.messageId}`, "--page-size=3"];
    const envelope = await runPage(args, pin, options.binding, options.signal);
    return imContext(envelope.data, message);
  };
  const result = (rows: OctoSearchCandidate[]): SearchOctoCandidatesResult => ({
    candidates: rows,
    warnings: [...warnings],
    assertCurrent,
    ...(options.kind === "im" ? { around } : {}),
  });
  const canContinue = (): boolean => {
    throwIfAborted(options.signal);
    if (candidates.size !== options.maxCandidates) return true;
    warnings.add(`${options.kind} search reached the ${options.maxCandidates}-candidate limit; coverage is incomplete.`);
    return false;
  };

  // Resume one traversal across index pages, only until the next hit is verified.
  const verified = options.folderId === undefined ? undefined : new Set<string>();
  let folders = verified && browseDriveFolder(scope.spaceId!, options.folderId!, verified, warnings, options, pin, assertCurrent);
  const acceptPage = async (
    items: unknown[],
    convert: (value: unknown) => OctoSearchCandidate,
    context: string,
  ): Promise<void> => {
    const added: OctoSearchCandidate[] | undefined = options.onPage ? [] : undefined;
    for (const item of items) {
      if (!canContinue()) break;
      if (options.kind === "im" && !options.channel && isRecord(item) && item.result_type === "file") continue;
      let candidate: OctoSearchCandidate;
      try {
        candidate = convert(item);
      } catch (error) {
        warnings.add(`${context}: one candidate was omitted because its resource identity or scope was invalid (${responseErrorKind(error)}).`);
        continue;
      }
      if (candidates.has(candidate.uri)) continue;
      if (verified) {
        while (folders && !verified.has(candidate.uri)) {
          if ((await folders.next()).done) folders = undefined;
        }
        if (!verified.has(candidate.uri)) continue;
      }
      candidates.set(candidate.uri, candidate);
      added?.push(candidate);
    }
    if (added?.length && options.onPage) {
      throwIfAborted(options.signal);
      await options.onPage(result(added));
      throwIfAborted(options.signal);
    }
  };

  if (options.kind === "docs" || options.kind === "im") {
    const domain = options.kind === "im" ? "IM" : "Docs";
    const convert = options.kind === "im"
      ? (item: unknown) => imCandidate(item, options.channel, options.profile)
      : (item: unknown) => docsCandidate(item, options.profile);
    cursorTerms: for (let termIndex = 0; termIndex < scope.terms.length; termIndex++) {
      const term = scope.terms[termIndex]!;
      let cursor: string | undefined;
      let returned = 0;
      let expectedTotal: number | undefined;
      const seenCursors = new Set<string>();
      for (let pageNumber = 1; pageNumber <= MAX_PAGES_PER_TERM; pageNumber++) {
        if (!canContinue()) break cursorTerms;
        let page: SearchPage;
        try {
          const args = cursorArgs(options.kind, options.channel, term, cursor);
          page = cursorPage(await runPage(args, pin, options.binding, options.signal), domain);
        } catch (error) {
          await reportFailure(termIndex, pageNumber, returned, error);
          break;
        }
        if (page.total !== undefined) {
          if (expectedTotal !== undefined && expectedTotal !== page.total) {
            warnings.add(`${domain} search term ${termIndex + 1} changed its declared total between pages; coverage is incomplete.`);
            break;
          }
          expectedTotal = page.total;
        }
        if (page.truncated === true) {
          warnings.add(`${domain} search term ${termIndex + 1} reports truncated results at page ${pageNumber}; coverage is incomplete.`);
        }
        returned += page.items.length;
        await acceptPage(page.items, convert, `${domain} search term ${termIndex + 1}`);
        if (page.cursor === undefined || options.kind === "im" && page.hasMore === false) {
          if (expectedTotal !== undefined && returned < expectedTotal) {
            warnings.add(`${domain} search term ${termIndex + 1} returned ${returned} of ${expectedTotal} declared candidates without a next cursor; coverage is incomplete.`);
          } else if (options.kind === "im" && page.hasMore === true) {
            warnings.add(`IM search term ${termIndex + 1} reported more results without a next cursor; coverage is incomplete.`);
          } else if (page.items.length >= PAGE_SIZE && !(options.kind === "im" && page.hasMore === false)) {
            warnings.add(`${domain} search term ${termIndex + 1} returned a full page without a next cursor; coverage is incomplete.`);
          }
          break;
        }
        if (seenCursors.has(page.cursor)) {
          warnings.add(`${domain} search term ${termIndex + 1} repeated a cursor at page ${pageNumber}; pagination stopped with incomplete coverage.`);
          break;
        }
        seenCursors.add(page.cursor);
        cursor = page.cursor;
        if (pageNumber === MAX_PAGES_PER_TERM) {
          warnings.add(`${domain} search term ${termIndex + 1} reached the ${MAX_PAGES_PER_TERM}-page safety limit; coverage is incomplete.`);
        }
      }
    }
  } else if (options.kind === "loop") {
    const workspaceId = scope.workspaceId!;
    const convert = (item: unknown) => loopCandidate(item, workspaceId, options.profile);
    loopTerms: for (let termIndex = 0; termIndex < scope.terms.length; termIndex++) {
      const term = scope.terms[termIndex]!;
      let returned = 0;
      let firstTotal: number | undefined;
      let firstPageSize: number | undefined;
      for (let pageNumber = 1; pageNumber <= MAX_PAGES_PER_TERM; pageNumber++) {
        if (!canContinue()) break loopTerms;
        let page: SearchPage;
        try {
          const envelope = await runPage(loopArgs(term, workspaceId, pageNumber), pin, options.binding, options.signal);
          page = loopPage(envelope);
        } catch (error) {
          await reportFailure(termIndex, pageNumber, returned, error);
          break;
        }
        if (page.page !== pageNumber || page.pageSize === undefined || page.pageSize < 1 || page.total === undefined) {
          warnings.add(`Loop search term ${termIndex + 1} returned invalid page metadata at page ${pageNumber}; coverage is incomplete.`);
          break;
        }
        if ((firstTotal !== undefined && page.total !== firstTotal) ||
          (firstPageSize !== undefined && page.pageSize !== firstPageSize)) {
          warnings.add(`Loop search term ${termIndex + 1} changed pagination metadata between pages; coverage is incomplete.`);
          break;
        }
        firstTotal ??= page.total;
        firstPageSize ??= page.pageSize;
        const expectedLength = Math.min(page.pageSize, Math.max(0, page.total - (pageNumber - 1) * page.pageSize));
        if (page.items.length !== expectedLength) {
          warnings.add(`Loop search term ${termIndex + 1} returned ${page.items.length} rows at page ${pageNumber}, expected ${expectedLength}; coverage is incomplete.`);
        }
        if (page.truncated === true) {
          warnings.add(`Loop search term ${termIndex + 1} reports truncated results at page ${pageNumber}; coverage is incomplete.`);
        }
        returned += page.items.length;
        await acceptPage(page.items, convert, `Loop search term ${termIndex + 1}`);
        const pageCount = page.total === 0 ? 1 : Math.ceil(page.total / page.pageSize);
        if (pageNumber >= pageCount) {
          if (returned !== page.total) {
            warnings.add(`Loop search term ${termIndex + 1} returned ${returned} of ${page.total} declared candidates; coverage is incomplete.`);
          }
          break;
        }
        if (page.items.length === 0) {
          warnings.add(`Loop search term ${termIndex + 1} ended early at page ${pageNumber}; coverage is incomplete.`);
          break;
        }
        if (pageNumber === MAX_PAGES_PER_TERM) {
          warnings.add(`Loop search term ${termIndex + 1} reached the ${MAX_PAGES_PER_TERM}-page safety limit; coverage is incomplete.`);
        }
      }
    }
  } else {
    const spaceId = scope.spaceId;
    const convert = (item: unknown) => driveCandidate(item, options.profile, spaceId);
    driveTerms: for (let termIndex = 0; termIndex < scope.terms.length; termIndex++) {
      const term = scope.terms[termIndex]!;
      let returned = 0;
      for (let pageNumber = 0; pageNumber < MAX_PAGES_PER_TERM; pageNumber++) {
        if (!canContinue()) break driveTerms;
        let page: SearchPage;
        try {
          const envelope = await runPage(driveArgs(term, spaceId, pageNumber), pin, options.binding, options.signal);
          page = drivePage(envelope);
        } catch (error) {
          await reportFailure(termIndex, pageNumber, returned, error);
          break;
        }
        if (page.page !== undefined && page.page !== pageNumber) {
          warnings.add(`Drive search term ${termIndex + 1} returned unexpected page index ${page.page}; coverage is incomplete.`);
          break;
        }
        if (page.truncated === true) warnings.add(`Drive search term ${termIndex + 1} reports truncated index results at page ${pageNumber}; coverage is incomplete.`);
        returned += page.items.length;
        await acceptPage(page.items, convert, `Drive search term ${termIndex + 1}`);
        const explicitMore = page.hasMore;
        const effectivePageSize = page.pageSize && page.pageSize > 0 ? page.pageSize : PAGE_SIZE;
        const totalHasMore = page.total !== undefined && returned < page.total;
        const inferredMore = page.items.length >= effectivePageSize || totalHasMore;
        const hasMore = explicitMore ?? inferredMore;
        if (!hasMore) {
          if (page.total !== undefined && returned < page.total) {
            warnings.add(`Drive search term ${termIndex + 1} returned ${returned} rows below its estimated total ${page.total}; the estimate does not establish complete coverage.`);
          }
          break;
        }
        if (page.items.length === 0) {
          warnings.add(`Drive search term ${termIndex + 1} reported more pages after an empty page ${pageNumber}; pagination stopped with incomplete coverage.`);
          break;
        }
        if (pageNumber === MAX_PAGES_PER_TERM - 1) {
          warnings.add(`Drive search term ${termIndex + 1} reached the ${MAX_PAGES_PER_TERM}-page safety limit; coverage is incomplete.`);
        }
      }
    }
  }

  throwIfAborted(options.signal);
  await assertCurrent(options.signal);
  return result([...candidates.values()]);
}
