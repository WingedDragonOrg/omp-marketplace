import { isRecord } from "./backend.ts";
import { listEnd } from "./resource-query.ts";
import { request, type ResourceContext, type ResourceMatcher, type ResourceRoute } from "./resource.ts";

const get = { tool: "read", action: "get" };
const list = { tool: "read", action: "list" };
const attachmentCoverage = "Distinct attrs.attachId references in the live rich-text document body only; not an inventory of uploads, other document types or historical versions.";

function positiveId(value: string | undefined): value is string {
  return !!value && /^[1-9]\d*$/.test(value) && Number.isSafeInteger(Number(value));
}

function allowFields(body: Record<string, unknown>, fields: Record<string, unknown>) {
  for (const key of Object.keys(body)) {
    if (!Object.hasOwn(fields, key)) throw new Error(`Unsupported Docs field: ${key}`);
  }
}

function requireText(value: unknown, field: string): asserts value is string {
  if (typeof value !== "string" || !value.trim()) throw new Error(`Docs ${field} must be a non-empty string`);
}

async function listPages(ctx: ResourceContext, args: string[]) {
  const end = listEnd(ctx.query);
  const result: unknown[] = [];
  const seen = new Set<number>();
  for (;;) {
    const { data } = await request(ctx, args);
    if (!isRecord(data) || !Array.isArray(data.items)) throw new Error("Docs list response is missing items");
    for (const item of data.items) result.push(item);
    const cursor = data.nextCursor;
    if (cursor == null) return result;
    if (typeof cursor !== "number" || !Number.isSafeInteger(cursor) || cursor <= 0 || seen.has(cursor)) {
      throw new Error("Invalid or repeated Docs pagination cursor");
    }
    if (result.length >= end) return result;
    if (!seen.size) args.push("--cursor", String(cursor));
    else args[args.length - 1] = String(cursor);
    seen.add(cursor);
  }
}

async function readAttachments(ctx: ResourceContext, docId: string) {
  // The CLI has get/resolve but no attachment list. Never resolve or fetch signed URLs here.
  const { data } = await request(ctx, ["docs", "content", "get", docId]);
  if (!isRecord(data) || !isRecord(data.doc) || data.doc.type !== "doc") {
    throw new Error("Docs attachments require a live rich-text document body");
  }
  const counts = new Map<string, number>();
  const pending: unknown[] = [data.doc];
  while (pending.length) {
    const node = pending.pop();
    if (!isRecord(node)) throw new Error("Invalid Docs body node");
    const id = isRecord(node.attrs) && node.attrs.attachId;
    if (typeof id === "string" && id.trim()) counts.set(id, (counts.get(id) ?? 0) + 1);
    if (node.content === undefined) continue;
    if (!Array.isArray(node.content)) throw new Error("Invalid Docs body content");
    for (let i = node.content.length - 1; i >= 0; i--) pending.push(node.content[i]);
  }
  return { coverage: attachmentCoverage, items: Array.from(counts, ([attachId, references]) => ({ attachId, references })) };
}

const commentFields = {
  body: "Non-empty comment text",
  idempotencyKey: "Required for PPT: 1–128 printable ASCII characters without spaces; reuse only for an identical retry",
};
const rootFields = {
  ...commentFields,
  anchorText: "Exact selected text for a rich-text document, or display text with opaque positions",
  blockPath: "Optional comma-separated child indexes for anchorText, e.g. 0,2",
  occurrence: "Optional 1-based integer match for anchorText",
  anchorStart: "Base64 editor position, sheet cell key or board anchor; requires anchorEnd",
  anchorEnd: "Base64 end position; use the same value for both ends of a sheet cell",
  anchor: "PPT only: {kind: document|slide|element|point, versionSeq: null|positive integer, baseRevision?, slideId?, elementId?, elementIds?, x?, y?}",
};

function validateRoot(body: Record<string, unknown>) {
  if (body.anchor !== undefined) {
    allowFields(body, { ...commentFields, anchor: true });
    if (!body.idempotencyKey) throw new Error("PPT anchors require idempotencyKey");
    const anchor = body.anchor;
    if (!isRecord(anchor)) throw new Error("Expected a PPT anchor object");
    allowFields(anchor, { kind: true, versionSeq: true, baseRevision: true, slideId: true, elementId: true, elementIds: true, x: true, y: true });
    if (typeof anchor.kind !== "string" || !["document", "slide", "element", "point"].includes(anchor.kind)) {
      throw new Error("Invalid PPT anchor kind");
    }
    // The backend checks slide/element membership, revision and coordinates against the target deck.
    return;
  }
  if (body.anchorText !== undefined) requireText(body.anchorText, "anchorText");
  if (body.anchorStart !== undefined || body.anchorEnd !== undefined) {
    requireText(body.anchorStart, "anchorStart");
    requireText(body.anchorEnd, "anchorEnd");
    if (body.blockPath !== undefined || body.occurrence !== undefined) throw new Error("blockPath and occurrence require a text-only anchor");
    return;
  }
  if (body.anchorText === undefined) throw new Error("A root comment requires anchorText, anchorStart and anchorEnd together, or a PPT anchor");
  if (body.blockPath !== undefined && (typeof body.blockPath !== "string" || !/^\d+(,\d+)*$/.test(body.blockPath))) {
    throw new Error("Invalid Docs blockPath: use comma-separated child indexes");
  }
  if (body.occurrence !== undefined && (typeof body.occurrence !== "number" || !Number.isSafeInteger(body.occurrence) || body.occurrence < 1)) {
    throw new Error("Docs occurrence must be a positive integer");
  }
}

function comments(docId: string, rootId?: string): ResourceRoute {
  const fields = rootId ? commentFields : rootFields;
  return {
    collection: true,
    operation: "create",
    schema: { operations: [
      { ...list, description: rootId ? "Replies to this root" : "Comment threads, including resolved threads" },
      {
        tool: "write", action: "create", fields, required: ["body"],
        example: rootId ? { body: "Agreed" } : { body: "Please clarify", anchorText: "selected text" },
        effects: rootId ? `Post a reply to thread ${rootId}; parentId comes from the path.`
          : "Start a thread. Supply anchorText, paired anchorStart/anchorEnd, or a PPT anchor with idempotencyKey.",
      },
    ] },
    read: ctx => listPages(ctx, rootId ? ["docs", "comments", "replies", docId, rootId]
      : ["docs", "comments", "list", docId, "--includeResolved", "1"]),
    async write(ctx, body) {
      allowFields(body, fields);
      requireText(body.body, "body");
      if (!rootId) validateRoot(body);
      const { idempotencyKey, ...payload } = body;
      const args = ["docs", "comments", "add", docId, "--no-retry"];
      if (idempotencyKey !== undefined) {
        if (typeof idempotencyKey !== "string" || !/^[!-~]{1,128}$/.test(idempotencyKey)) throw new Error("Invalid Docs idempotencyKey");
        args.push(`--idempotency-key=${idempotencyKey}`);
      }
      if (rootId) payload.parentId = Number(rootId);
      return (await request(ctx, args, payload)).data;
    },
  };
}

export const matchDocs: ResourceMatcher = segments => {
  const [domain, docId, resource, id, child] = segments;
  if (domain !== "docs" || !docId || docId === "_schema" || !/^[A-Za-z0-9_][A-Za-z0-9_-]*$/.test(docId)) return;
  if (segments.length === 5 && resource === "comments" && positiveId(id) && child === "replies") return comments(docId, id);
  if (segments.length === 4 && resource === "versions" && positiveId(id)) {
    return {
      schema: { operations: [{ ...get, description: "Read-only decoded historical snapshot by docVersionSeq" }] },
      read: async ctx => (await request(ctx, ["docs", "versions", "state", docId, id])).data,
    };
  }
  if (segments.length !== 3) return;
  switch (resource) {
    case "metadata": {
      const fields = { title: "Non-empty new title" };
      return {
        operation: "update",
        schema: { operations: [get, {
          tool: "write", action: "update", fields, required: ["title"], example: { title: "Review notes" },
          effects: "Rename the document after reading metadata. Requires admin access.",
        }] },
        read: async ctx => (await request(ctx, ["docs", "get", docId])).data,
        async write(ctx, body) {
          allowFields(body, fields);
          requireText(body.title, "title");
          return (await request(ctx, ["docs", "rename", docId], body)).data;
        },
      };
    }
    case "comments": return comments(docId);
    case "versions": return {
      collection: true,
      schema: { operations: [{ ...list, description: "Manual and automatic snapshots. Use docVersionSeq as the version path segment." }] },
      read: ctx => listPages(ctx, ["docs", "versions", "list", docId, "--kind", "all"]),
    };
    case "members": return {
      collection: true,
      schema: { operations: [list] },
      read: ctx => listPages(ctx, ["docs", "members", "list", docId]),
    };
    case "attachments": return {
      collection: true,
      schema: { operations: [{ ...list, description: attachmentCoverage }] },
      read: ctx => readAttachments(ctx, docId),
    };
  }
};
