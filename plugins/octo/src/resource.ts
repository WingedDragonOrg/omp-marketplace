import type { DriveCredentialBinding } from "./drive-crud.ts";
import { runLoopCliWithCredentialPin } from "./loop-backend.ts";
import type { ListQuery, PageWindow } from "./resource-query.ts";

export interface ResourceContext extends DriveCredentialBinding {
  readonly signal?: AbortSignal;
  readonly cwd: string;
  readonly path: string;
  readonly query?: ListQuery;
  readonly pages?: PageWindow;
  readonly imMessageSeq?: number;
}

export interface ResourceRoute {
  readonly collection?: boolean;
  readonly pageSize?: number;
  readonly schema: Record<string, unknown>;
  readonly read?: (ctx: ResourceContext) => Promise<unknown>;
  readonly messageView?: (data: unknown) => { text: string; editable: boolean; partial?: boolean };
  readonly operation?: "create" | "update" | "action";
  readonly write?: (ctx: ResourceContext, body: Record<string, unknown>, snapshot?: unknown) => Promise<unknown>;
  readonly localRead?: (path: string) => unknown;
  readonly transfer?: "upload" | "download";
}

export type ResourceMatcher = (segments: readonly string[]) => ResourceRoute | undefined;

export function scopedPath(ctx: { path: string }, suffix: string) {
  const [base, query] = ctx.path.split("?", 2);
  return `${base!.replace(/\/$/, "")}/${suffix.replace(/^\//, "")}${query ? `?${query}` : ""}`;
}

export async function request(ctx: ResourceContext, args: string[], body?: unknown) {
  const result = await runLoopCliWithCredentialPin(
    body === undefined ? args : [...args, "--data", "@-"],
    body === undefined ? undefined : JSON.stringify(body), ctx.pin, ctx.binding, ctx.signal,
  );
  if (result.cleanupFailed) {
    throw new Error(`Octo returned a successful response but credential cleanup failed; do not repeat the request: ${result.cleanupError}`);
  }
  return result.envelope;
}
