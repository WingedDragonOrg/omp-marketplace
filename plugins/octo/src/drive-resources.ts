import { basename } from "node:path";
import { isRecord, OctoCliError } from "./backend.ts";
import { createDriveFile } from "./create-document.ts";
import { readDriveContent, readDriveNode, type DriveTextContent } from "./drive-crud.ts";
import { assertLoopCredentialPinCurrent, sameLoopIdentity } from "./loop-backend.ts";
import { listEnd } from "./resource-query.ts";
import { request, type ResourceContext, type ResourceMatcher, type ResourceRoute } from "./resource.ts";
import { withDownloadFile, withUploadFile } from "./workspace-transfer.ts";

export function driveId(value: unknown, allowRoot = false): value is string {
  if (allowRoot && value === "0") return true;
  return typeof value === "string" && /^[1-9]\d{0,19}$/.test(value) &&
    (value.length < 20 || value <= "18446744073709551615");
}

function fields(body: Record<string, unknown>, allowed: string[]) {
  for (const key of Object.keys(body)) {
    if (!allowed.includes(key)) throw new Error(`Unknown Drive field: ${key}`);
  }
}

function text(value: unknown, field: string): string {
  if (typeof value !== "string" || !value.trim() || /[\x00-\x1f\x7f]/.test(value)) {
    throw new Error(`Drive ${field} must be a non-empty string without control characters`);
  }
  return value;
}

function documentRef(value: unknown, field: string) {
  const ref = text(value, field);
  if (/^[-.]|[\\/%?#]/.test(ref)) throw new Error(`Invalid Drive ${field}`);
  return ref;
}

async function versions(ctx: ResourceContext, id: string) {
  const { metadata } = await readDriveNode(id, ctx, ctx.signal);
  if (metadata.kind !== "doc") throw new Error(`Drive ${metadata.kind} nodes do not expose version history`);
  const ref = documentRef(metadata.documentId, "document ID");
  const { data: doc } = await request(ctx, ["docs", "get", ref]);
  if (!isRecord(doc) || doc.docId !== ref) throw new Error("Invalid mounted document metadata");
  if (doc.docType === "html") {
    const slug = documentRef(doc.octoDocSlug, "HTML slug");
    const { data } = await request(ctx, ["html", "versions", slug]);
    if (!Array.isArray(data)) throw new Error("Invalid HTML versions response");
    return data;
  }
  const end = listEnd(ctx.query);
  const items: unknown[] = [];
  const cursors = new Set<number>();
  const args = ["docs", "versions", "list", ref, "--kind=all"];
  for (;;) {
    const { data } = await request(ctx, args);
    if (!isRecord(data) || !Array.isArray(data.items)) throw new Error("Invalid Docs versions response");
    items.push(...data.items);
    const cursor = data.nextCursor;
    if (cursor == null || cursor === 0) return items;
    if (typeof cursor !== "number" || !Number.isSafeInteger(cursor) || cursor < 0 || cursors.has(cursor)) {
      throw new Error("Invalid or repeated Docs versions cursor");
    }
    if (items.length >= end) return items;
    cursors.add(cursor);
    args[5] = `--cursor=${cursor}`;
  }
}

async function saveAs(ctx: ResourceContext, id: string, body: Record<string, unknown>, snapshot?: DriveTextContent) {
  fields(body, ["name", "content"]);
  const name = text(body.name, "name");
  const content = body.content;
  if (typeof content !== "string") throw new Error("Drive content must be a string");
  if (!snapshot || snapshot.node.metadata.id !== id || snapshot.node.metadata.kind !== "blob") {
    throw new Error("Read the full text blob at /content before using Drive save-as");
  }
  const { credential: { pin, binding }, metadata: original } = snapshot.node;
  if (name === original.name) throw new Error("Drive save-as requires a new name");
  if (binding.manager !== ctx.binding.manager || binding.session !== ctx.binding.session ||
      binding.generation !== ctx.binding.generation || pin.profile !== ctx.pin.profile ||
      pin.gateway !== ctx.pin.gateway || !sameLoopIdentity(pin.identity, ctx.pin.identity)) {
    throw new Error("Drive save-as identity or session changed; read /content again");
  }
  await assertLoopCredentialPinCurrent(pin, binding, ctx.signal);
  const current = await readDriveContent(id, ctx, ctx.signal);
  const node = current.node.metadata;
  if (node.id !== original.id || node.kind !== original.kind || node.name !== original.name ||
      node.spaceId !== original.spaceId || node.parentId !== original.parentId ||
      node.mimeType !== original.mimeType || current.text !== snapshot.text) {
    throw new Error("Drive source changed; read /content again before saving a copy");
  }
  const suffix = ctx.pin.profile === undefined ? "" : `?profile=${encodeURIComponent(ctx.pin.profile)}`;
  const originalUri = `octo://drive/files/${id}/content${suffix}`;
  const result = await createDriveFile(node.spaceId, node.parentId, name, content, ctx, ctx.signal);
  if (!result.ok) {
    const target = result.fileId ? ` File ID: ${result.fileId}.` : "";
    throw new OctoCliError(`Drive save-as ${result.outcome}: ${result.error}.${target} Original: ${originalUri}`,
      result.outcome === "unknown" ? "unknown" : "rejected");
  }
  if (!driveId(result.fileId) || result.fileId === id) {
    throw new OctoCliError(`Drive save-as outcome unknown: no distinct valid file ID. Original: ${originalUri}`, "unknown");
  }
  return {
    uri: `octo://drive/files/${result.fileId}/content${suffix}`, originalUri, fileId: result.fileId,
    ...(result.warning ? { warning: result.warning } : {}),
  };
}

export function driveFolderWrite(body: Record<string, unknown>, segments: readonly string[]): ResourceRoute | undefined {
  const [domain, spaces, space, folders, parent] = segments;
  if (segments.length !== 5 || domain !== "drive" || spaces !== "spaces" || !space || folders !== "folders" || !driveId(parent, true)) return;
  if (body.type === "folder") return {
    collection: true, operation: "create",
    schema: { operations: [{ tool: "write", action: "create", fields: { type: "folder", name: "string" }, required: ["type", "name"],
      example: { type: "folder", name: "Reports" }, effects: "Create a child folder." }] },
    async write(ctx, input) {
      fields(input, ["type", "name"]);
      if (input.type !== "folder") throw new Error("Expected type: folder");
      return (await request(ctx, ["drive", "folder", "create", `--space-id=${text(space, "space ID")}`, `--parent-id=${parent}`, `--name=${text(input.name, "name")}`])).data;
    },
  };
  if (body.type === "upload") return {
    collection: true, operation: "create", transfer: "upload",
    schema: { operations: [{ tool: "write", action: "create", fields: { type: "upload", path: "workspace file", name: "string" }, required: ["type", "path"],
      example: { type: "upload", path: "report.pdf" }, effects: "Upload a local file into this folder." }] },
    async write(ctx, input) {
      fields(input, ["type", "path", "name"]);
      if (input.type !== "upload") throw new Error("Expected type: upload");
      const path = text(input.path, "path");
      const name = input.name === undefined ? basename(path) : text(input.name, "name");
      const spaceId = text(space, "space ID");
      return withUploadFile(ctx, path, async staged =>
        (await request(ctx, ["drive", "upload", "file", staged, `--space-id=${spaceId}`, `--parent-id=${parent}`, `--name=${name}`])).data);
    },
  };
}

export const matchDrive: ResourceMatcher = (segments) => {
  const [domain, files, id, resource, action] = segments;
  if (domain !== "drive" || files !== "files" || !driveId(id)) return;
  if (segments.length === 5 && resource === "_actions" && action === "save-as") return {
    operation: "action",
    schema: { operations: [{ tool: "write", action: "save-as", fields: { name: "new name", content: "full UTF-8 text" },
      required: ["name", "content"], example: { name: "notes-v2.txt", content: "Revised notes" },
      effects: "Read the full blob /content first. Recheck the source and upload a new file in the same folder; the original and its shares remain unchanged." }] },
    write: (ctx, body, snapshot) => saveAs(ctx, id, body, snapshot as DriveTextContent | undefined),
  };
  if (segments.length === 5 && resource === "_actions" && action === "download") return {
    operation: "action", transfer: "download",
    schema: { operations: [{ tool: "write", action: "download", fields: { path: "new workspace file" }, required: ["path"],
      example: { path: "report.pdf" }, effects: "Download a Drive blob without overwriting existing files." }] },
    async write(ctx, body) {
      fields(body, ["path"]);
      const path = text(body.path, "path");
      const { data } = await withDownloadFile(ctx, path, staged =>
        request(ctx, ["drive", "download", "file", id, `--output=${staged}`]));
      return { file_id: id, path, ...(isRecord(data) && typeof data.sha256 === "string" ? { sha256: data.sha256 } : {}) };
    },
  };
  if (segments.length !== 4) return;
  if (resource === "versions") return {
    collection: true,
    schema: { operations: [{ tool: "read", action: "list", effects: "Mounted Docs and HTML document history only; blobs and folders have no history API." }] },
    read: ctx => versions(ctx, id),
  };
  if (resource === "copies") return {
    collection: true, operation: "create",
    schema: { operations: [{ tool: "write", action: "create", fields: { parent_id: "decimal uint64 string; 0 for root", target_space_id: "string", name: "string" },
      required: ["parent_id"], example: { parent_id: "0", name: "Copy" }, effects: "Copy a file or folder subtree. Duplicate names are allowed." }] },
    async write(ctx, body) {
      fields(body, ["parent_id", "target_space_id", "name"]);
      if (!driveId(body.parent_id, true)) throw new Error("Drive parent_id must be a decimal uint64 string");
      const args = ["drive", "file", "copy", id, `--parent-id=${body.parent_id}`];
      if (body.target_space_id !== undefined) args.push(`--target-space-id=${text(body.target_space_id, "target_space_id")}`);
      if (body.name !== undefined) args.push(`--name=${text(body.name, "name")}`);
      return (await request(ctx, args)).data;
    },
  };
  if (resource === "shares") return {
    collection: true, operation: "create",
    schema: { operations: [
      { tool: "read", action: "list", effects: "Only links created by this identity for this file." },
      { tool: "write", action: "create", fields: { permission: "view | download (default)", expires_in_seconds: "nonnegative integer; 0 defaults to 7 days" },
        required: [], example: { permission: "view", expires_in_seconds: 86400 }, effects: "Create a blob share. Mounted document links grant no new permissions; blob options do not apply." },
    ] },
    async read(ctx) {
      const { data } = await request(ctx, ["drive", "share", "list"]);
      if (!isRecord(data) || !Array.isArray(data.shares)) throw new Error("Invalid Drive shares response");
      return data.shares.filter(share => isRecord(share) && share.drive_file_id === id);
    },
    async write(ctx, body) {
      fields(body, ["permission", "expires_in_seconds"]);
      const args = ["drive", "share", "create", id];
      if (body.permission !== undefined) {
        if (body.permission !== "view" && body.permission !== "download") throw new Error("Drive permission must be view or download");
        args.push(`--permission=${body.permission}`);
      }
      const ttl = body.expires_in_seconds;
      if (ttl !== undefined) {
        if (typeof ttl !== "number" || !Number.isSafeInteger(ttl) || ttl < 0) throw new Error("Drive expires_in_seconds must be a nonnegative integer");
        args.push(`--expires-in-seconds=${ttl}`);
      }
      return (await request(ctx, args)).data;
    },
  };
};
