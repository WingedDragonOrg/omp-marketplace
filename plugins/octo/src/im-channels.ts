export type ImChannel = { channel_id: string; channel_type: 1 | 2 | 5 };

const channels = { 1: "users", 2: "groups", 5: "threads" } as const;

export function validImId(id: unknown): id is string {
  return typeof id === "string" && id.length > 0 && id.trim() === id && id !== "." && id !== ".." &&
    !/^-|[/?#\\\u0000-\u001f\u007f]/.test(id);
}

export function validMessageId(id: unknown): id is string {
  return typeof id === "string" && /^[1-9]\d*$/.test(id);
}

export function imChannel(kind: string, id: string): ImChannel | undefined {
  if (!validImId(id)) return;
  if (kind === "users") return { channel_id: id, channel_type: 1 };
  if (kind === "groups") return { channel_id: id, channel_type: 2 };
  if (kind === "threads") {
    const split = id.indexOf("____");
    if (split > 0 && validImId(id.slice(0, split)) && validImId(id.slice(split + 4))) {
      return { channel_id: id, channel_type: 5 };
    }
  }
}

export function imMessageUri(channel: ImChannel, messageId?: string, profile?: string): string {
  const base = `octo://im/${channels[channel.channel_type]}/${encodeURIComponent(channel.channel_id)}/messages`;
  return base + (messageId === undefined ? "" : `/${encodeURIComponent(messageId)}`) +
    (profile === undefined ? "" : `?profile=${encodeURIComponent(profile)}`);
}
