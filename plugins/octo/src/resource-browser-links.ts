import { matchDocs } from "./docs-resources.ts";
import { readDriveNode } from "./drive-crud.ts";
import { matchDrive } from "./drive-resources.ts";
import { matchHtml } from "./html-resources.ts";
import type { ListQuery } from "./resource-query.ts";
import type { ResourceContext } from "./resource.ts";
import { matchSheets } from "./sheet-resources.ts";

export type ResourceBrowserTarget =
  | { kind: "docs" }
  | { kind: "document"; id: string }
  | { kind: "drive"; spaceId?: string; parentId?: string }
  | { kind: "file"; fileId: string };

export function resourceBrowserTarget(segments: readonly string[], query?: ListQuery): ResourceBrowserTarget | undefined {
  const [domain, key, id, child, parentId] = segments;
  if (domain === "docs" || domain === "html") {
    if (segments.length === 1) return { kind: "docs" };
    if (!key) return;
    if (segments.length === 2) {
      if (!query) return { kind: "document", id: key };
      return;
    }
    // Comments, history and sheet selection are in-document UI, not standalone routes.
    const route = domain === "html" ? matchHtml(segments) : matchSheets(segments) ?? matchDocs(segments);
    if (route?.read && (!query || route.collection)) return { kind: "document", id: key };
    return;
  }
  if (domain !== "drive") return;
  if (segments.length === 1 || (key === "spaces" && segments.length === 2)) return { kind: "drive" };
  if (key === "spaces" && id) {
    if (segments.length === 3) return { kind: "drive", spaceId: id };
    if (segments.length === 5 && child === "folders" && parentId && /^\d+$/.test(parentId)) {
      return { kind: "drive", spaceId: id, parentId };
    }
  }
  if (key !== "files" || !id || !/^\d+$/.test(id)) return;
  if (segments.length === 3 || (segments.length === 4 && child === "content")) {
    if (!query) return { kind: "file", fileId: id };
    return;
  }
  const route = matchDrive(segments);
  if (route?.read && (!query || route.collection)) return { kind: "file", fileId: id };
}

function drivePath(space: string, file?: string): string {
  const params = new URLSearchParams({ space });
  if (file && file !== "0") params.set("file", file);
  return `/drive?${params}`;
}

export async function resourceBrowserPath(target: ResourceBrowserTarget, ctx: ResourceContext): Promise<string> {
  switch (target.kind) {
    case "docs":
      return "/docs";
    case "document":
      return `/d/${encodeURIComponent(target.id)}`;
    case "drive":
      return target.spaceId ? drivePath(target.spaceId, target.parentId) : "/drive";
    case "file": {
      const { metadata } = await readDriveNode(target.fileId, ctx, ctx.signal);
      if (metadata.kind === "folder") return drivePath(metadata.spaceId, metadata.id);
      if (metadata.kind === "doc") {
        if (!metadata.documentId) throw new Error("Octo did not return the mounted document ID");
        const space = metadata.documentSpaceId;
        return `/d/${encodeURIComponent(metadata.documentId)}${space ? `?sp=${encodeURIComponent(space)}` : ""}`;
      }
      const params = new URLSearchParams({ name: metadata.name, spaceId: metadata.spaceId });
      return `/drive/f/${metadata.id}?${params}`;
    }
  }
}
