import { constants, createWriteStream } from "node:fs";
import { copyFile, link, lstat, mkdtemp, open, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { pipeline } from "node:stream/promises";
import { isRecord } from "./backend.ts";
import { readDriveNode } from "./drive-crud.ts";
import { listEnd } from "./resource-query.ts";
import { request, type ResourceContext, type ResourceMatcher, type ResourceRoute } from "./resource.ts";

function driveId(value: unknown, allowRoot = false): value is string {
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

async function workspacePath(cwd: string, path: string) {
  const local = relative(cwd, resolve(cwd, path));
  if (!local || local === ".." || local.startsWith(`..${sep}`) || isAbsolute(local) || path.endsWith(sep)) {
    throw new Error("Drive transfer requires a file path inside the workspace");
  }
  const file = join(await realpath(cwd), local);
  if (await realpath(dirname(file)) !== dirname(file)) throw new Error("Drive workspace path may not traverse symlinks");
  return file;
}

async function upload(ctx: ResourceContext, path: string, name: string, space: string, parent: string) {
  const file = await workspacePath(ctx.cwd, path);
  const before = await lstat(file, { bigint: true });
  if (!before.isFile()) throw new Error("Drive upload requires a regular file, not a symlink or directory");
  const stage = await mkdtemp(join(tmpdir(), "octo-upload-"));
  try {
    // The CLI reopens by path during a transfer. Give it only an isolated copy of the opened inode.
    const snapshot = join(stage, basename(file));
    const source = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      const opened = await source.stat({ bigint: true });
      if (opened.ino !== before.ino || opened.dev !== before.dev || await realpath(file) !== file) {
        throw new Error("Drive upload source changed before capture");
      }
      await pipeline(source.createReadStream({ autoClose: false }), createWriteStream(snapshot, { flags: "wx", mode: 0o600 }), { signal: ctx.signal });
      const after = await source.stat({ bigint: true });
      if (before.ctimeNs !== after.ctimeNs || before.size !== after.size) throw new Error("Drive upload source changed during capture");
    } finally {
      await source.close();
    }
    return (await request(ctx, ["drive", "upload", "file", snapshot, `--space-id=${space}`, `--parent-id=${parent}`, `--name=${name}`])).data;
  } finally {
    await rm(stage, { recursive: true, force: true });
  }
}

async function download(ctx: ResourceContext, id: string, path: string) {
  const destination = await workspacePath(ctx.cwd, path);
  try {
    await lstat(destination);
    throw new Error("Drive download destination already exists");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
  const stage = await mkdtemp(join(tmpdir(), "octo-download-"));
  try {
    const snapshot = join(stage, "file");
    const { data } = await request(ctx, ["drive", "download", "file", id, `--output=${snapshot}`]);
    ctx.signal?.throwIfAborted();
    // Recheck the parent after network I/O. Publication must refuse even a newly created or dangling symlink.
    if (await workspacePath(ctx.cwd, path) !== destination) throw new Error("Drive workspace changed during download");
    try {
      await link(snapshot, destination);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EXDEV") throw error;
      await copyFile(snapshot, destination, constants.COPYFILE_EXCL);
    }
    return { file_id: id, path, ...(isRecord(data) && typeof data.sha256 === "string" ? { sha256: data.sha256 } : {}) };
  } finally {
    await rm(stage, { recursive: true, force: true });
  }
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
      return upload(ctx, path, input.name === undefined ? basename(path) : text(input.name, "name"), text(space, "space ID"), parent);
    },
  };
}

export const matchDrive: ResourceMatcher = (segments) => {
  const [domain, files, id, resource, action] = segments;
  if (domain !== "drive" || files !== "files" || !driveId(id)) return;
  if (segments.length === 5 && resource === "_actions" && action === "download") return {
    operation: "action", transfer: "download",
    schema: { operations: [{ tool: "write", action: "download", fields: { path: "new workspace file" }, required: ["path"],
      example: { path: "report.pdf" }, effects: "Download a Drive blob without overwriting existing files." }] },
    async write(ctx, body) {
      fields(body, ["path"]);
      return download(ctx, id, text(body.path, "path"));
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
