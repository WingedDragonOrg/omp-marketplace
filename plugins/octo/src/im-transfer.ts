import { isRecord, OctoCliError } from "./backend.ts";
import { imMessageUri, type ImChannel } from "./im-channels.ts";
import { assertLoopCredentialPinCurrent } from "./loop-backend.ts";
import { request, type ResourceContext, type ResourceRoute } from "./resource.ts";
import { withDownloadFile, withUploadFile } from "./workspace-transfer.ts";

type Row = Record<string, unknown>;

function transferPath(ctx: ResourceContext, channel: ImChannel, body: Row) {
  if (Object.keys(body).length !== 1 || typeof body.path !== "string" || !body.path.trim()) {
    throw new Error("Provide only a workspace path; the IM target comes from the URI");
  }
  const kind = ctx.pin.identity.bot_kind;
  if (kind === "user_key" || (kind === "app_bot" && channel.channel_type !== 1)) {
    throw new Error("IM file transfer requires a User Bot, or an App Bot in a direct message");
  }
  return body.path;
}

// The upload endpoint can return a CDN URL (including a bucket/environment prefix and a signature).
// Keep only the chat key. The bot download endpoint reapplies the configured storage prefix itself.
export function chatKey(value: unknown): string | undefined {
  if (typeof value !== "string" || /[\\\u0000-\u001f\u007f]/.test(value)) return;
  const absolute = /^https?:\/\/([^/?#]+)\/([^?#]*)/i.exec(value);
  let path: string;
  if (absolute) {
    if (!URL.canParse(value) || absolute[1]!.includes("@") || /%2f/i.test(absolute[2]!)) return;
    // Validate the original path, before the URL parser can silently resolve traversal segments.
    try { path = decodeURIComponent(absolute[2]!); } catch { return; }
  } else {
    path = value.replace(/^\/?(?:file\/preview\/)?/, "");
    if (!path.startsWith("chat/")) return;
  }
  // The gateway unescapes the supplied key again. Reject ambiguous escapes and form-encoded plus signs.
  if (/[\\?#%+:\u0000-\u001f\u007f]/.test(path) || path.includes("..")) return;
  const segments = path.split("/");
  if (segments.some(part => !part || part === ".")) return;
  const index = segments.indexOf("chat");
  if (index < 0 || index === segments.length - 1 || index !== segments.lastIndexOf("chat")) return;
  return index ? segments.slice(index).join("/") : path;
}

export function sendFile(channel: ImChannel, send: (
  ctx: ResourceContext, channel: ImChannel, payload: Row,
) => Promise<{ message_id: string; uri: string }>): ResourceRoute {
  return {
    operation: "action", transfer: "upload",
    schema: { operations: [{ tool: "write", action: "send-file", format: "json", example: { path: "report.pdf" },
      effects: "Upload a workspace file and send it to this channel. May notify recipients." }] },
    async write(ctx, body) {
      const path = transferPath(ctx, channel, body);
      return withUploadFile(ctx, path, async stagedPath => {
        let file: unknown;
        try {
          file = (await request(ctx, ["file", "upload", "--type", "chat", "--file", stagedPath, "--no-retry"])).data;
        } catch (error) {
          const outcome = error instanceof OctoCliError ? error.certainty : "unknown";
          throw new OctoCliError(`IM file upload ${outcome}; send not started`, outcome);
        }
        const key = isRecord(file) ? chatKey(file.url) : undefined;
        if (!isRecord(file) || !key || typeof file.name !== "string" || !file.name.trim() ||
            typeof file.size !== "number" || !Number.isSafeInteger(file.size) || file.size < 0) {
          throw new OctoCliError("IM file upload succeeded but the file descriptor is invalid; send not started", "rejected");
        }
        try {
          const { message_id, uri } = await send(ctx, channel, { type: 8, url: `file/preview/${key}`, name: file.name, size: file.size });
          return { upload: "succeeded", send: "accepted", message_id, uri };
        } catch (error) {
          const outcome = error instanceof OctoCliError ? error.certainty : "unknown";
          const status = error instanceof Error && error.name === "CredentialSnapshotError" ? "not started (identity changed)" : outcome;
          throw new OctoCliError(`IM file upload succeeded; send ${status}. Check the channel before any new request`, outcome);
        }
      });
    },
  };
}

export function downloadFile(channel: ImChannel, id: string, read: (ctx: ResourceContext) => Promise<unknown>): ResourceRoute {
  return {
    operation: "action", transfer: "download",
    schema: { operations: [{ tool: "write", action: "download", format: "json", example: { path: "copy.pdf" },
      effects: "Download the verified file message to a new workspace file." }] },
    async write(ctx, body) {
      const path = transferPath(ctx, channel, body);
      return withDownloadFile(ctx, path, async stagedPath => {
        const message = await read(ctx);
        const payload = isRecord(message) && isRecord(message.payload) ? message.payload : undefined;
        const key = payload?.type === 8 ? chatKey(payload.url) : undefined;
        if (!payload || !key) {
          throw new Error("Expected an IM file message with a chat storage key");
        }
        let size: number;
        try {
          const { data } = await request(ctx, ["file", "download", key]);
          if (!isRecord(data) || data.status !== 302 || typeof data.url !== "string") throw new Error("Missing download grant");
          const url = new URL(data.url);
          const local = url.protocol === "http:" && url.origin === new URL(ctx.pin.gateway).origin &&
            ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname);
          if ((!local && url.protocol !== "https:") || url.username || url.password) throw new Error("Invalid storage URL");
          await assertLoopCredentialPinCurrent(ctx.pin, ctx.binding, ctx.signal);
          const response = await fetch(url, { redirect: "error", credentials: "omit", signal: ctx.signal });
          if (response.status !== 200) throw new Error("Storage refused download");
          size = await Bun.write(stagedPath, response);
          if (payload.size !== undefined && size !== payload.size) throw new Error("Incomplete file");
        } catch {
          // Both CLI diagnostics and network errors may quote the signed URL.
          throw new Error("IM attachment download failed; check the file, identity and storage permission");
        }
        await assertLoopCredentialPinCurrent(ctx.pin, ctx.binding, ctx.signal);
        return { path, size, uri: imMessageUri(channel, id, ctx.pin.profile) };
      });
    },
  };
}
