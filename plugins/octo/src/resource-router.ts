import { isRecord } from "./backend.ts";
import { matchDocs } from "./docs-resources.ts";
import { matchDrive, driveFolderWrite } from "./drive-resources.ts";
import { matchHtml } from "./html-resources.ts";
import { matchIm } from "./im-resources.ts";
import { matchLoop } from "./loop-resources.ts";
import { matchSheets } from "./sheet-resources.ts";
import { scopedPath, type ResourceRoute } from "./resource.ts";
import { parseListQuery, type ListQuery } from "./resource-query.ts";

const uuid = /^[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}$/i;
const taskResources = ["comments", "children", "labels", "timeline", "executions", "attachments", "subscribers", "usage", "_actions"];

export function linksFor(path: string) {
  const base = path.split("?", 1)[0]!.replace(/\/$/, "");
  const names = /^octo:\/\/loop\/workspaces\/[^/]+\/tasks\/[^/]+$/.test(base) ? taskResources
    : /^octo:\/\/loop\/workspaces\/[^/]+\/tasks\/[^/]+\/comments\/[^/]+$/.test(base) ? ["replies"]
    : /^octo:\/\/docs\/[^/]+$/.test(base) ? ["metadata", "comments", "versions", "members", "attachments", "sheets"]
    : /^octo:\/\/html\/[^/]+$/.test(base) ? ["comments", "versions", "assets", "members"]
    : /^octo:\/\/drive\/files\/\d+$/.test(base) ? ["content", "shares", "copies", "versions", "_actions/download"] : [];
  return Object.fromEntries([...names, "_schema"].map(name => [name, scopedPath({ path }, name)]));
}

export function receipt(operation: string, uri: string, outcome = "confirmed") {
  return { operation, outcome, uri, links: linksFor(uri) };
}

export function localDirectory(path: string, profile?: string) {
  const suffix = profile ? `?profile=${encodeURIComponent(profile)}` : "";
  if (/^octo:\/\/\/?$/i.test(path)) return {
    docs: `octo://docs/${suffix}`, html: `octo://html/${suffix}`, drive: `octo://drive/spaces/${suffix}`,
    loop: `octo://loop/workspaces/${suffix}`, im: `octo://im/${suffix}`, help: "octo://_help",
  };
  const task = /^octo:\/\/loop\/workspaces\/([^/]+)\/tasks\/([^/]+)\/$/.exec(path);
  if (task && uuid.test(task[1]!) && uuid.test(task[2]!)) {
    const uri = path.slice(0, -1) + suffix;
    return { uri, links: linksFor(uri) };
  }
}

function match(segments: readonly string[], content?: string): ResourceRoute | undefined {
  switch (segments[0]) {
    case "docs": return matchSheets(segments) ?? matchDocs(segments);
    case "html": return matchHtml(segments);
    case "im": return matchIm(segments);
    case "loop": return matchLoop(segments);
    case "drive": {
      if (segments.length === 5 && segments[1] === "spaces" && segments[3] === "folders" && /^\d+$/.test(segments[4]!) && content !== undefined) {
        const body: unknown = JSON.parse(content);
        if (isRecord(body)) return driveFolderWrite(body, segments);
      }
      return matchDrive(segments);
    }
  }
}

export interface ResourceTarget {
  path: string;
  profile?: string;
  route: ResourceRoute;
}

// Parse only paths belonging to the additional resources. Existing text documents
// and hashline selectors retain their own URL grammar.
export function resourceTarget(raw: string, configured?: string, content?: string): ResourceTarget | undefined {
  if (!/^octo:\/\/(?:(?:docs|html|loop|drive)\/|im(?=\/|\?|$))/i.test(raw)) return;
  const [base, query] = raw.split(/\?/, 2);
  const parts = base!.slice(7).replace(/\/$/, "").split("/");
  if (parts.length < 3 && parts[0]!.toLowerCase() !== "im") return;
  const segments = parts.map(part => decodeURIComponent(part));
  if (segments.some(part => !part || /[/?#\\\u0000-\u001f\u007f]/.test(part) || part === "." || part === "..")) return;
  segments[0] = segments[0]!.toLowerCase();
  const route = match(segments, content);
  if (!route) return;
  const params = new URLSearchParams(query);
  if (raw.includes("#") || (query !== undefined && (params.size !== 1 || !params.has("profile") || raw.indexOf("?") !== raw.lastIndexOf("?")))) {
    throw new Error(`Invalid resource query '${raw}'; use only ?profile=<name> on writes`);
  }
  const profile = params.get("profile") ?? configured;
  if (profile !== undefined && (!profile || profile.trim() !== profile || /[\u0000-\u001f\u007f]/.test(profile) || process.env.OCTO_CREDENTIAL_MODE === "task")) {
    throw new Error("Invalid or unavailable Octo profile selector");
  }
  const path = base!.replace(/\/$/, "") + (profile ? `?profile=${encodeURIComponent(profile)}` : "");
  return { path, profile, route };
}

export function listRequest(raw: string): { path: string; query?: ListQuery } {
  const i = raw.indexOf("?");
  if (i === -1 || !/^octo:\/\//i.test(raw)) return { path: raw };
  const params = new URLSearchParams(raw.slice(i + 1));
  if (params.size === 0 || (params.size === 1 && params.has("profile"))) return { path: raw };
  if (raw.includes("#") || params.getAll("profile").length > 1) throw new Error("Invalid Octo query: fragment or duplicate profile");
  const base = raw.slice(0, i);
  const profile = params.get("profile");
  params.delete("profile");
  const taskList = /^octo:\/\/loop\/workspaces\/[^/]+\/tasks\/?$/i.test(base);
  return { path: base + (profile === null ? "" : `?profile=${encodeURIComponent(profile)}`), query: parseListQuery(params, taskList) };
}
