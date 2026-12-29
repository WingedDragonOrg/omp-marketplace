import { isRecord } from "./backend.ts";
import { readDriveNode } from "./drive-crud.ts";
import { driveId } from "./drive-resources.ts";
import { readLoopWorkspacesWithCredentialPin } from "./loop-backend.ts";
import { resolveTaskIdentifier, type TaskMatch } from "./loop-identifier.ts";
import { request, scopedPath, type ResourceContext } from "./resource.ts";

const uuid = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i;
const issue = /^[a-z][a-z0-9_-]*-\d+$/i;
const control = /[\u0000-\u001f\u007f]/;

function valid(value: unknown): value is string {
  return typeof value === "string" && value.length > 0 && value.trim() === value && !control.test(value);
}

function segment(value: unknown): value is string {
  return valid(value) && value !== "." && value !== ".." && !/[/?#\\]/.test(value);
}

// Validate the raw spelling before URLSearchParams can discard empty fields or repair escapes.
function selectors(raw: string, configured?: string, allowed: readonly string[] = []) {
  const query = raw.slice(raw.indexOf("?") + 1);
  const params = new URLSearchParams();
  if (raw.includes("#") || control.test(raw)) throw new Error("Invalid Octo link: fragments and control characters are not supported");
  if (raw.includes("?")) {
    if (query.includes("?")) throw new Error("Invalid Octo link query");
    for (const field of query.split("&")) {
      const i = field.indexOf("=");
      const key = decodeURIComponent(field.slice(0, i));
      const value = decodeURIComponent(field.slice(i + 1).replace(/\+/g, " "));
      if (i < 1 || (key !== "profile" && !allowed.includes(key)) || params.has(key) || !valid(value)) {
        throw new Error("Invalid or duplicate Octo link parameter");
      }
      params.set(key, value);
    }
  }
  const profile = params.get("profile") ?? configured;
  if (profile !== undefined && (!valid(profile) || process.env.OCTO_CREDENTIAL_MODE === "task")) {
    throw new Error("Invalid or unavailable Octo profile selector");
  }
  return { params, profile, suffix: profile ? `?profile=${encodeURIComponent(profile)}` : "" };
}

export interface ResolvedAlias {
  path: string;
  expectedSpaceId?: string;
  task?: TaskMatch;
}

interface ReadAlias {
  profile?: string;
  resolve(ctx: ResourceContext): Promise<ResolvedAlias>;
}

async function taskPath(ctx: ResourceContext, workspace: string, identifier: string, suffix: string): Promise<ResolvedAlias> {
  const task = await resolveTaskIdentifier(ctx, workspace, identifier);
  return { path: `octo://loop/workspaces/${workspace}/tasks/${task.taskId}${suffix}`, task };
}

async function workspaceFor(ctx: ResourceContext, slug: string): Promise<string> {
  const { data } = await readLoopWorkspacesWithCredentialPin(ctx.pin, ctx.binding, ctx.signal);
  let workspace: string | undefined;
  for (const item of data) {
    if (item.slug !== slug) continue;
    if (workspace) throw new Error("Ambiguous Octo Loop workspace slug");
    workspace = (item.workspace_id as string).toLowerCase();
  }
  if (!workspace) throw new Error("No accessible Octo Loop workspace matches this slug");
  return workspace;
}

export function readAlias(raw: string, configured?: string): ReadAlias | undefined {
  const base = raw.split(/[?#]/, 1)[0]!;
  const direct = /^octo:\/\/loop\/workspaces\/([^/]+)\/tasks\/([^/]+)$/i.exec(base);
  if (direct) {
    const identifier = decodeURIComponent(direct[2]!);
    if (uuid.test(identifier) || !issue.test(identifier)) return;
    const workspace = direct[1]!.toLowerCase();
    if (!uuid.test(workspace)) throw new Error("Invalid Octo Loop workspace UUID");
    const { profile, suffix } = selectors(raw, configured);
    return { profile, resolve: ctx => taskPath(ctx, workspace, identifier, suffix) };
  }

  // Never normalize dot segments, userinfo, alternate ports or backslashes into a trusted route.
  const web = /^https:\/\/im\.deepminer\.com\.cn(\/.*)$/i.exec(base);
  if (!web) {
    if (/^https?:\/\/(?:[^/]*@)?im\.deepminer\.com\.cn(?:[:@][^/]*)?\/(?:drive|fleet)(?:\/|$)/i.test(base)) {
      throw new Error("Octo links require the trusted HTTPS origin without credentials or a custom port");
    }
    return;
  }
  const path = web[1]!;
  if (path.startsWith("/d/") && raw.includes("?") && new URLSearchParams(raw.slice(raw.indexOf("?") + 1)).has("sp")) {
    const { profile, suffix } = selectors(raw, configured, ["sp"]);
    const doc = decodeURIComponent(path.slice(3));
    if (!segment(doc) || doc === "_schema" || doc === "_help") throw new Error("Invalid Octo document ID");
    return { profile, async resolve() { return { path: `octo://docs/${encodeURIComponent(doc)}${suffix}` }; } };
  }
  if (path.startsWith("/fleet/")) {
    const link = /^\/fleet\/([^/]+)\/(issues|projects)\/([^/]+)$/.exec(path);
    if (!link) throw new Error("Invalid Octo Loop link");
    const slug = decodeURIComponent(link[1]!);
    const project = link[2] === "projects";
    const id = decodeURIComponent(link[3]!);
    if (!segment(slug) || !(project ? uuid : issue).test(id)) throw new Error("Invalid Octo Loop slug or identifier");
    const { profile, suffix } = selectors(raw, configured);
    return { profile, async resolve(ctx) {
      const workspace = await workspaceFor(ctx, slug);
      if (!project) return taskPath(ctx, workspace, id, suffix);
      return { path: `octo://loop/workspaces/${workspace}/projects/${id.toLowerCase()}${suffix}` };
    } };
  }
  if (path !== "/drive" && !path.startsWith("/drive/")) return;
  const file = /^\/drive\/f\/([^/]+)$/.exec(path);
  if (!file && path !== "/drive") throw new Error("Invalid Octo Drive link");
  const { params, profile, suffix } = selectors(raw, configured, file ? ["spaceId", "name"] : ["space", "file"]);
  const expectedSpaceId = params.get(file ? "spaceId" : "space") ?? undefined;
  const id = file ? decodeURIComponent(file[1]!) : params.get("file");
  if (!file && !expectedSpaceId && id !== null) throw new Error("Octo Drive folder links require a space");
  if (id !== null && !driveId(id, !file)) throw new Error("Invalid Octo Drive node ID");
  return { profile, async resolve(ctx) {
    const spaces = "octo://drive/spaces";
    if (file) return { path: `octo://drive/files/${id}${suffix}`, expectedSpaceId };
    if (!expectedSpaceId) return { path: spaces + suffix };
    const root = `${spaces}/${encodeURIComponent(expectedSpaceId)}`;
    if (id === null || id === "0") return { path: root + suffix };
    const { metadata } = await readDriveNode(id, ctx, ctx.signal);
    if (metadata.spaceId !== expectedSpaceId || metadata.kind !== "folder") throw new Error("Drive folder does not match this space");
    return { path: `${root}/folders/${id}${suffix}` };
  } };
}

export function discoveryGlob(raw: string, configured?: string): { path: string; profile?: string } | undefined {
  const base = raw.split(/[?#]/, 1)[0]!;
  if (!/^octo:\/\/(html|drive)\//i.test(base) || !base.endsWith("/*")) return;
  const { profile, suffix } = selectors(raw, configured);
  if (/^octo:\/\/html\/\*$/i.test(base)) return { profile, path: "octo://html/" + suffix };
  const match = /^octo:\/\/drive\/spaces(?:\/([^/]+)(?:\/folders\/([^/]+))?)?\/\*$/i.exec(base);
  if (!match) throw new Error("Unsupported Octo discovery glob; use html/* or drive/spaces[/<space>[/folders/<id>]]/*");
  let path = "octo://drive/spaces";
  if (match[1]) {
    const space = decodeURIComponent(match[1]);
    if (!valid(space) || /[*;]/.test(match[1])) throw new Error("Invalid Drive space ID");
    path += `/${encodeURIComponent(space)}`;
    if (match[2]) {
      if (!driveId(match[2], true)) throw new Error("Invalid Drive folder ID");
      path += `/folders/${match[2]}`;
    }
  }
  return { profile, path: path + suffix };
}

async function* htmlUris(ctx: ResourceContext, limit: number) {
  const requested = Math.min(100, limit + 1);
  let total: number | undefined;
  let size: number | undefined;
  for (let page = 1; ; page++) {
    const { data, _pagination: meta } = await request(ctx, ["html", "list", "--page", String(page), "--page-size", String(requested)]);
    if (!Array.isArray(data) || !isRecord(meta) || meta.page !== page ||
      typeof meta.page_size !== "number" || !Number.isSafeInteger(meta.page_size) || meta.page_size < 1 ||
      typeof meta.total !== "number" || !Number.isSafeInteger(meta.total) || meta.total < 0 ||
      (total !== undefined && (meta.total !== total || meta.page_size !== size)) ||
      data.length !== Math.min(meta.page_size, meta.total - (page - 1) * meta.page_size)) {
      throw new Error("Invalid or changed Octo HTML pagination");
    }
    total = meta.total;
    size = meta.page_size;
    for (const row of data) {
      if (!isRecord(row) || !segment(row.slug) || row.slug === "_schema" || row.slug === "_help") {
        throw new Error("Invalid Octo HTML document reference");
      }
      yield scopedPath(ctx, encodeURIComponent(row.slug));
    }
    if (page * size >= total) return;
  }
}

async function* driveUris(ctx: ResourceContext) {
  const [base, query] = ctx.path.split("?", 2);
  const [, spacePart, , parent = "0"] = base!.slice("octo://drive/spaces".length).split("/");
  const space = spacePart && decodeURIComponent(spacePart);
  const { data, _pagination } = await request(ctx, space ? ["drive", "browse", `--space-id=${space}`, `--parent-id=${parent}`] : ["drive", "space", "list"]);
  const rows = isRecord(data) && data[space ? "entries" : "spaces"];
  if (!isRecord(data) || !Array.isArray(rows)) throw new Error("Invalid Octo Drive listing");
  for (const meta of [data, data.page, _pagination]) {
    if (isRecord(meta) && (meta.truncated === true || meta.has_more === true || (meta.total !== undefined && meta.total !== rows.length))) {
      throw new Error("Incomplete Octo Drive listing");
    }
  }
  const suffix = query ? `?${query}` : "";
  for (const row of rows) {
    if (!isRecord(row) || !valid(row.id)) throw new Error("Invalid Drive listing ID");
    if (!space) {
      yield scopedPath(ctx, encodeURIComponent(row.id));
      continue;
    }
    if (!driveId(row.id) || row.id === parent || (row.space_id !== undefined && row.space_id !== space) ||
      (row.parent_id !== undefined && row.parent_id !== parent) || !["folder", "doc", "blob"].includes(row.type as string)) {
      throw new Error("Invalid or out-of-scope Drive directory entry");
    }
    yield row.type === "folder" ? `octo://drive/spaces/${spacePart}/folders/${row.id}${suffix}` : `octo://drive/files/${row.id}${suffix}`;
  }
}

export async function listDiscoveryGlob(ctx: ResourceContext, limit: number): Promise<{ files: string[]; truncated: boolean }> {
  const uris = ctx.path.startsWith("octo://html/") ? htmlUris(ctx, limit) : driveUris(ctx);
  const seen = new Set<string>();
  for await (const uri of uris) {
    if (seen.has(uri)) continue;
    if (seen.size === limit) return { files: [...seen], truncated: true };
    seen.add(uri);
  }
  return { files: [...seen], truncated: false };
}
