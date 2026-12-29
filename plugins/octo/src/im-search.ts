import { isRecord } from "./backend.ts";
import { imChannel, imMessageUri, validMessageId, type ImChannel } from "./im-channels.ts";
import type { OctoSearchCandidate } from "./octo-search-backend.ts";

export type ImSearchMessage = {
  channel: ImChannel;
  messageId: string;
  messageSeq?: number;
  sender: string;
  sentAt: string;
};

export function searchChannel(type: unknown, id: unknown): ImChannel | undefined {
  if (typeof id !== "string") return;
  return imChannel(type === 1 ? "users" : type === 2 ? "groups" : type === 5 ? "threads" : "", id);
}

export function imChannelArgs(channel?: ImChannel): string[] {
  return channel ? [`--chat-id=${channel.channel_id}`, `--channel-type=${channel.channel_type}`] : [];
}

function label(value: unknown): string {
  return typeof value === "string" ? value.replace(/[\u0000-\u001f\u007f]/g, " ").trim().slice(0, 128) : "";
}

function messageHit(value: unknown, scope?: ImChannel): ImSearchMessage {
  if (!isRecord(value) || !validMessageId(value.message_id)) throw new Error("Invalid IM message ID");
  const channel = searchChannel(value.channel_type === undefined ? scope?.channel_type : value.channel_type, value.channel_id);
  if (!channel || scope && (scope.channel_id !== channel.channel_id || scope.channel_type !== channel.channel_type)) {
    throw new Error("IM search returned a message outside the selected conversation");
  }
  const name = label(value.sender_name);
  const id = label(value.sender_id);
  return {
    channel, messageId: value.message_id,
    ...(typeof value.message_seq === "number" && Number.isInteger(value.message_seq) && value.message_seq > 0 && value.message_seq <= 0xffffffff
      ? { messageSeq: value.message_seq } : {}),
    sender: name && id && name !== id ? `${name} (${id})` : name || id || "未知发送者",
    sentAt: label(value.sent_at) || "未知时间",
  };
}

export function imCandidate(item: unknown, scope?: ImChannel, profile?: string): OctoSearchCandidate {
  if (!scope) {
    if (!isRecord(item) || item.result_type !== "message") throw new Error("Invalid global IM result");
    item = item.message;
  }
  const im = messageHit(item, scope);
  return { uri: imMessageUri(im.channel, im.messageId, profile), im, type: "message", contentAvailability: "content-addressable" };
}

export function imContext(data: unknown, target: ImSearchMessage): string {
  if (!isRecord(data) || messageHit(data.anchor, target.channel).messageId !== target.messageId) {
    throw new Error("IM context did not identify the requested anchor message");
  }
  const lines: string[] = [];
  for (const side of ["before", "after"] as const) {
    const rows = data[side] ?? [];
    if (!Array.isArray(rows)) throw new Error("Invalid IM context window");
    for (const row of side === "before" ? rows.slice(-3) : rows.slice(0, 3)) {
      const hit = messageHit(row, target.channel);
      if (hit.messageId === target.messageId || !isRecord(row) || typeof row.snippet !== "string" || !row.snippet.trim()) continue;
      lines.push(`${side} | ${hit.sender} · ${hit.sentAt}: ${row.snippet.slice(0, 320)}`);
    }
  }
  return lines.join("\n");
}
