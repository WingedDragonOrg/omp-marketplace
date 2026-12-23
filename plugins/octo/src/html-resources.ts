import { isRecord } from "./backend.ts";
import { request, type ResourceMatcher } from "./resource.ts";

const list = { tool: "read", action: "list" };
const commentFields = {
  text: "Non-empty comment text",
  version: "Optional non-negative integer, decimal string, v-prefixed decimal string, or latest",
  parent_id: "Optional thread root ID for a reply; omit anchor for replies",
  anchor: "Optional root comment anchor object (text or element by aid)",
};

function validateComment(body: Record<string, unknown>) {
  for (const key of Object.keys(body)) {
    if (!Object.hasOwn(commentFields, key)) throw new Error(`Unsupported HTML comment field: ${key}`);
  }
  const { text, version, parent_id, anchor } = body;
  if (typeof text !== "string" || !text.trim()) throw new Error("HTML comment requires non-empty text");
  if (version !== undefined && !(typeof version === "number" && Number.isSafeInteger(version) && version >= 0)
    && !(typeof version === "string" && /^(?:latest|v?[0-9]+)$/.test(version))) {
    throw new Error(`Invalid HTML comment version: ${commentFields.version}`);
  }
  if (parent_id !== undefined && (typeof parent_id !== "string" || !parent_id.trim())) {
    throw new Error("HTML comment parent_id must be a non-empty thread root ID");
  }
  if (anchor !== undefined && (!isRecord(anchor) || parent_id !== undefined)) {
    throw new Error("HTML comment anchor must be an object on a root comment");
  }
}

export const matchHtml: ResourceMatcher = (segments) => {
  const [domain, docRef, resource, version] = segments;
  if (domain !== "html" || !docRef || docRef === "_schema" || docRef === "." || docRef === ".."
    || docRef.startsWith("-") || /[/?#\\\u0000-\u001f\u007f]/.test(docRef)) return undefined;

  if (resource === "versions" && segments.length === 4 && version && /^[1-9][0-9]*$/.test(version)
    && Number.isSafeInteger(Number(version))) {
    return {
      schema: { operations: [{ tool: "read", action: "get" }] },
      async read(ctx) {
        const { data } = await request(ctx, ["html", "source", docRef, "--version", version]);
        if (!isRecord(data) || data.slug !== docRef || data.version !== Number(version) || typeof data.html !== "string") {
          throw new Error("HTML source document or version mismatch, or missing HTML");
        }
        return data;
      },
    };
  }
  if (segments.length !== 3) return undefined;
  if (resource === "comments") {
    return {
      collection: true,
      operation: "create",
      schema: {
        operations: [list, {
          tool: "write", action: "create", fields: commentFields, required: ["text"],
          example: { text: "Please clarify this section.", version: "latest" },
          effects: "Posts a comment or reply on this HTML document. Requires commenter access or higher.",
        }],
      },
      async read(ctx) {
        // The CLI reports offset metadata but returns all comments in one request, without paging flags.
        const { data } = await request(ctx, ["html", "comment", "list", "--slug", docRef, "--version", "all"]);
        if (isRecord(data) && Array.isArray(data.items)
          && Object.keys(data).every(key => ["items", "total", "page", "page_size"].includes(key))) return data.items;
        return data;
      },
      async write(ctx, body) {
        validateComment(body);
        return (await request(ctx, ["html", "comment", "add"], { ...body, slug: docRef })).data;
      },
    };
  }
  let args: string[];
  switch (resource) {
    case "versions": args = ["html", "versions", docRef]; break;
    case "assets": args = ["html", "asset", "ls", docRef]; break;
    case "members": args = ["html", "grant", "list", docRef]; break;
    default: return undefined;
  }
  return {
    collection: true,
    schema: { operations: [list] },
    async read(ctx) {
      return (await request(ctx, args)).data;
    },
  };
};
