import { isRecord, OctoCliError } from "./backend.ts";
import { imChannel, imMessageUri, validImId, validMessageId, type ImChannel } from "./im-channels.ts";
import { imWindow } from "./im-search.ts";
import { chatKey, downloadFile, sendFile } from "./im-transfer.ts";
import { sameLoopIdentity } from "./loop-backend.ts";
import { planPages } from "./resource-query.ts";
import { request, scopedPath, type ResourceContext, type ResourceMatcher, type ResourceRoute } from "./resource.ts";

type Row = Record<string, unknown>;
const get = { tool: "read", action: "get" };
const list = { tool: "read", action: "list" };

function rows(data: unknown): Row[] {
  if (data === null) return []; // Go nil slice
  if (!Array.isArray(data) || !data.every(isRecord)) throw new Error("Expected an Octo IM list");
  return data;
}

function collection(read: NonNullable<ResourceRoute["read"]>): ResourceRoute {
  return { collection: true, schema: { operations: [list] }, read };
}

function groupLinks(uri: string) {
  return { members: scopedPath({ path: uri }, "members"), threads: scopedPath({ path: uri }, "threads"), messages: scopedPath({ path: uri }, "messages") };
}

async function groups(ctx: ResourceContext) {
  return rows((await request(ctx, ["group", "list"])).data).map(group => {
    if (!validImId(group.group_no)) throw new Error("Invalid IM group_no");
    const uri = scopedPath(ctx, encodeURIComponent(group.group_no));
    return { ...group, uri, links: groupLinks(uri) };
  });
}

async function members(ctx: ResourceContext, group: string, uid?: string) {
  const data = rows((await request(ctx, ["group", "members", group])).data);
  const selected = ctx.pin.profile;
  function member(item: Row) {
    if (!validImId(item.uid)) throw new Error("Invalid IM member uid");
    const uri = uid ? ctx.path : scopedPath(ctx, encodeURIComponent(item.uid));
    return { ...item, uri, links: { messages: imMessageUri({ channel_id: item.uid, channel_type: 1 }, undefined, selected) } };
  }
  if (!uid) return data.map(member);
  const item = data.find(row => row.uid === uid);
  if (!item) throw new Error("Member not found in this group");
  return member(item);
}

function threadInfo(item: unknown, group: string, selected?: string, short?: string) {
  if (!isRecord(item) || !validImId(item.short_id) || (short && short !== item.short_id) ||
      (item.group_no !== undefined && item.group_no !== group)) throw new Error("Unexpected IM thread or parent group");
  const id = `${group}____${item.short_id}`;
  if (item.channel_id !== undefined && item.channel_id !== id) throw new Error("Unexpected IM thread channel_id");
  const uri = `octo://im/threads/${encodeURIComponent(id)}` + (selected ? `?profile=${encodeURIComponent(selected)}` : "");
  return { ...item, uri, links: { messages: scopedPath({ path: uri }, "messages") } };
}

async function threads(ctx: ResourceContext, group: string) {
  const items = [];
  const selected = ctx.pin.profile;
  const { firstPage = 1, pageSize = 100, end = Infinity } = ctx.pages ?? {};
  const skipped = (firstPage - 1) * pageSize;
  for (let page = firstPage; ; page++) {
    const { data } = await request(ctx, ["thread", "list", group, "--page-index", String(page), "--page-size", String(pageSize)]);
    if (!isRecord(data) || typeof data.count !== "number") throw new Error("Expected paged IM thread list");
    const batch = rows(data.list);
    for (const item of batch) items.push(threadInfo(item, group, selected));
    if (skipped + items.length >= Math.min(data.count, end)) return items;
    if (!batch.length) throw new Error("Incomplete IM thread list");
  }
}

function messageId(row: Row): string {
  const id = row.message_idstr || row.message_id;
  if (!validMessageId(id)) throw new Error("Missing exact Octo message_id");
  return id;
}

function payloadOf(row: Row): Row {
  const value: unknown = typeof row.payload === "string"
    ? JSON.parse(Buffer.from(row.payload, "base64").toString("utf8")) : row.payload;
  if (!isRecord(value)) throw new Error("Expected an IM message payload object");
  if (value.type === 8 && value.url !== undefined) {
    const key = chatKey(value.url);
    const url = key ? `file/preview/${key}` : undefined;
    if (url !== value.url) return { ...value, url };
  }
  return value;
}

// A sync-verified position is a hint only. Retaining the pin would also retain its credential snapshot.
type Position = { identity: ResourceContext["pin"]["identity"]; gateway: string; seq: number };
type Positions = { manager: object; generation: number; entries: Map<string, Position> };
const positionsKey = Symbol.for("oh-my-pi.octo.im.positions.v1");
const shared = globalThis as typeof globalThis & { [positionsKey]?: WeakMap<object, Positions> };
const positions = shared[positionsKey] ??= new WeakMap<object, Positions>();

function positionsFor({ binding }: ResourceContext) {
  const { manager, session, generation } = binding;
  const previous = positions.get(session);
  if (previous?.manager === manager && previous.generation === generation) return previous.entries;
  const entries = new Map<string, Position>();
  positions.set(session, { manager, generation, entries });
  return entries;
}

function sameChannel(row: Row, channel: ImChannel) {
  if (row.channel_type !== channel.channel_type) return false;
  if (row.channel_id === channel.channel_id) return true;
  // DM sync can return the internal peer pair rather than the public peer ID.
  if (channel.channel_type !== 1 || typeof row.channel_id !== "string") return false;
  const pair = row.channel_id.split("@");
  return pair.length === 2 && pair.every(validImId) && pair.includes(channel.channel_id);
}

async function history(ctx: ResourceContext, channel: ImChannel, id?: string) {
  const selected = ctx.pin.profile;
  const uriOnly = ctx.query?.fields?.length === 1 && ctx.query.fields[0] === "uri" && !ctx.query.sort;
  const items = [];
  const target = id ? Infinity : (ctx.query?.offset ?? 0) + (ctx.query?.limit ?? 50);
  const key = id && imMessageUri(channel, id, selected);
  const entries = key ? positionsFor(ctx) : undefined;
  const known = key ? entries?.get(key) : undefined;
  const exact = id ? ctx.imMessageSeq ?? (known && known.gateway === ctx.pin.gateway &&
    sameLoopIdentity(known.identity, ctx.pin.identity) ? known.seq : undefined) : undefined;
  let start = exact ?? 0;
  for (;;) {
    const limit = exact === undefined ? Math.min(200, target - items.length) : 1;
    const { data } = await request(ctx, ["message", "sync"], {
      ...channel, start_message_seq: start, end_message_seq: exact === undefined ? 0 : exact - 1, pull_mode: 0, limit,
    });
    if (!isRecord(data)) throw new Error("Expected IM message history");
    const batch = rows(data.messages);
    if (exact !== undefined && (batch.length !== 1 || batch[0]!.message_seq !== exact || messageId(batch[0]!) !== id)) {
      throw new Error("IM search result does not match the requested message ID and sequence");
    }
    let oldest = Infinity;
    for (const row of batch) {
      const seq = row.message_seq;
      if (typeof seq !== "number" || !Number.isSafeInteger(seq) || seq < 1 || (start && seq > start)) {
        throw new Error("Invalid IM history sequence or repeated page");
      }
      oldest = Math.min(oldest, seq);
      if (!sameChannel(row, channel)) {
        throw new Error("Unexpected IM history channel");
      }
    }
    if (!id) batch.sort((a, b) => Number(b.message_seq) - Number(a.message_seq));
    for (const row of batch) {
      if (row.is_deleted) continue;
      const mid = messageId(row);
      if (id && mid !== id) continue;
      if (id && entries && key) {
        const payload = payloadOf(row);
        entries.delete(key);
        if (entries.size >= 2048) entries.delete(entries.keys().next().value!);
        entries.set(key, { identity: ctx.pin.identity, gateway: ctx.pin.gateway, seq: row.message_seq as number });
        return { ...row, ...channel, message_id: mid, payload };
      }
      const uri = imMessageUri(channel, mid, selected);
      items.push(uriOnly ? { uri } : { ...row, ...channel, message_id: mid, payload: payloadOf(row), uri });
    }
    // Pull mode 0 includes start; sending zero again would restart at the newest page.
    if (exact !== undefined || items.length >= target || batch.length < limit || oldest <= 1) break;
    start = oldest - 1;
  }
  if (id) throw new Error("Message not found in this IM channel");
  return items;
}

async function preview(ctx: ResourceContext, channel: ImChannel, id: string) {
  const { data } = await request(ctx, ["message", "search", "around"], { ...channel, anchor_message_id: id, page_size: 1 });
  const anchor = isRecord(data) && data.anchor;
  if (!isRecord(anchor) || anchor.message_id !== id || anchor.channel_id !== channel.channel_id ||
      (anchor.channel_type !== undefined && anchor.channel_type !== channel.channel_type) || typeof anchor.snippet !== "string") {
    throw new Error("Missing or mismatched IM search anchor");
  }
  return { partial: true, snippet: anchor.snippet };
}

function messageView(data: unknown) {
  if (!isRecord(data)) throw new Error("Expected an IM message");
  if (data.partial && typeof data.snippet === "string") return { text: data.snippet, editable: false, partial: true };
  const payload = payloadOf(data);
  if (payload.type === 1 && typeof payload.content === "string") return { text: payload.content, editable: true };
  const editable = payload.type !== 1 && Number.isInteger(payload.type) && (payload.type !== 8 || !!payload.url);
  return { text: JSON.stringify(payload, null, 2), editable };
}

function sendPayload(body: Row) {
  if (Object.keys(body).length !== 1) throw new Error("Provide only content or payload; the IM target comes from the URI");
  const payload = typeof body.content === "string" ? { type: 1, content: body.content } : body.payload;
  if (!isRecord(payload) || typeof payload.type !== "number" || !Number.isInteger(payload.type) || payload.type <= 0 ||
      (payload.type === 1 && (typeof payload.content !== "string" || !payload.content.trim()))) {
    throw new Error("Expected non-empty content or an IM payload with a positive integer type");
  }
  return payload;
}

async function send(ctx: ResourceContext, channel: ImChannel, payload: Row) {
  const { data } = await request(ctx, ["message", "send"], { ...channel, payload });
  const receipt = isRecord(data) ? data : undefined;
  const id = receipt?.message_idstr || receipt?.message_id;
  if (!validMessageId(id)) {
    throw new OctoCliError("IM send returned no exact message ID; check the conversation before retrying", "unknown");
  }
  return { ...receipt, message_id: id, uri: imMessageUri(channel, id, ctx.pin.profile) };
}

function messages(channel: ImChannel): ResourceRoute {
  return {
    collection: true, operation: "create",
    schema: { operations: [
      { ...list, description: "Newest first, default 50. Use limit and offset for older messages." },
      { tool: "glob", action: "list", description: "Append /* to list recent message URIs." },
      { tool: "grep", action: "search", description: "Search this channel's indexed messages by pattern." },
      { tool: "find", action: "search", description: "Search this channel with a question and grep_keywords." },
      { tool: "write", action: "send-file", description: "Append /_actions/send-file to upload and send a workspace file.", example: { path: "report.pdf" } },
      {
        tool: "write", action: "create", format: "json", fields: { content: "Text", payload: "Raw IM object with integer type" },
        example: { content: "Hello" }, effects: "Send exactly one of content or payload to this channel. May notify recipients.",
      },
    ] },
    read: ctx => history(ctx, channel),
    async write(ctx, body) {
      return send(ctx, channel, sendPayload(body));
    },
  };
}

function message(channel: ImChannel, id: string): ResourceRoute {
  return {
    operation: "update", messageView,
    schema: { operations: [
      get,
      { tool: "read", action: "context", description: "Append /context for read-only index snippets and message URIs." },
      { tool: "write", action: "download", description: "For file messages append /_actions/download to save a new workspace file.", example: { path: "copy.pdf" } },
      { tool: "edit", action: "hashline", requires: "read",
        effects: "Edit your own message as text or same-type JSON. User-key previews are read-only. Read again to verify visible content." },
    ] },
    read: ctx => ctx.pin.identity.bot_kind === "user_key" ? preview(ctx, channel, id) : history(ctx, channel, id),
    async write(ctx, body, snapshot) {
      if (!isRecord(snapshot) || snapshot.message_id !== id || snapshot.channel_id !== channel.channel_id ||
          snapshot.channel_type !== channel.channel_type || ctx.pin.identity.bot_kind === "user_key") {
        throw new Error("Read the exact IM message with a bot before editing");
      }
      if (typeof body.content !== "string" || Object.keys(body).length !== 1) throw new Error("Expected edited IM content");
      const original = payloadOf(snapshot);
      const payload = original.type === 1 ? { ...original, content: body.content } : JSON.parse(body.content);
      if (!isRecord(payload) || payload.type !== original.type) throw new Error("IM edits must preserve the payload type");
      const { data } = await request(ctx, ["message", "edit"], {
        ...channel, message_id: id, message_seq: snapshot.message_seq, content_edit: JSON.stringify(payload),
      });
      return { edit: "accepted", visibility: "unverified", response: data };
    },
  };
}

export const matchIm: ResourceMatcher = segments => {
  const [domain, kind, id, resource, child] = segments;
  if (domain !== "im") return;
  if (segments.length === 1) return {
    schema: { operations: [get] },
    localRead: path => ({
      groups: scopedPath({ path }, "groups"),
      directMessages: scopedPath({ path }, "users/<uid>/messages"),
      groupMessages: scopedPath({ path }, "groups/<groupId>/messages"),
      threadMessages: scopedPath({ path }, "threads/<threadId>/messages"),
      help: "octo://im/_help",
    }),
  };
  if (segments.length === 2 && kind === "groups") return collection(groups);
  if (!kind || !id) return;
  const channel = imChannel(kind, id);
  if (!channel) return;
  if (resource === "messages") {
    if (segments.length === 4) return messages(channel);
    if (segments.length === 6 && child === "_actions" && segments[5] === "send-file") {
      return sendFile(channel, send);
    }
    if (!validMessageId(child)) return;
    if (segments.length === 5) return message(channel, child);
    if (segments.length === 6 && segments[5] === "context") return {
      schema: { operations: [{ ...get, description: "Read-only search index snippets around this message, not full messages." }] },
      async read(ctx) {
        const { data } = await request(ctx, ["message", "search", "around"], { ...channel, anchor_message_id: child, page_size: 20 });
        return imWindow(data, channel, child, ctx.pin.profile);
      },
    };
    if (segments.length === 7 && segments[5] === "_actions" && segments[6] === "download") {
      return downloadFile(channel, child, ctx => history(ctx, channel, child));
    }
    return;
  }
  if (kind === "threads" && segments.length === 3) {
    const split = id.indexOf("____");
    const group = id.slice(0, split), short = id.slice(split + 4);
    return { schema: { operations: [get] }, read: async ctx =>
      threadInfo((await request(ctx, ["thread", "get", group, short])).data, group, ctx.pin.profile, short) };
  }
  if (kind !== "groups") return;
  if (segments.length === 3) return { schema: { operations: [get] }, async read(ctx) {
    const { data } = await request(ctx, ["group", "get", id]);
    if (!isRecord(data) || data.group_no !== id) throw new Error("Unexpected IM group");
    return { ...data, uri: ctx.path, links: groupLinks(ctx.path) };
  } };
  if (segments.length === 4 && resource === "threads") return { ...collection(ctx => threads(ctx, id)), pageSize: 100 };
  if (resource === "members") {
    if (segments.length === 4) return collection(ctx => members(ctx, id));
    if (segments.length === 5 && validImId(child)) return { schema: { operations: [get] }, read: ctx => members(ctx, id, child) };
  }
};

export async function imGlob(ctx: ResourceContext & { route: ResourceRoute }, limit: number) {
  const plan = planPages({ taskArgs: [], fields: ["uri"], limit: limit + 1 }, ctx.route.pageSize);
  const items = rows(await ctx.route.read!({ ...ctx, ...plan }));
  return { files: items.slice(0, limit).map(item => String(item.uri)), truncated: items.length > limit };
}
