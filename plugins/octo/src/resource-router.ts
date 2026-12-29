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
    : /^octo:\/\/loop\/workspaces\/[^/]+\/tasks\/[^/]+\/executions\/[^/]+$/.test(base) ? ["_actions"]
    : /^octo:\/\/loop\/workspaces\/[^/]+\/tasks\/[^/]+\/attachments\/[^/]+$/.test(base) ? ["_actions/download"]
    : /^octo:\/\/im\/[^/]+\/[^/]+\/messages\/\d+$/.test(base) ? ["context", "_actions/download"]
    : /^octo:\/\/docs\/[^/]+$/.test(base) ? ["metadata", "comments", "versions", "members", "attachments", "sheets"]
    : /^octo:\/\/html\/[^/]+$/.test(base) ? ["comments", "versions", "assets", "members"]
    : /^octo:\/\/drive\/files\/\d+$/.test(base) ? ["content", "shares", "copies", "versions", "_actions/download", "_actions/save-as"] : [];
  return Object.fromEntries([...names, "_schema"].map(name => [name, scopedPath({ path }, name)]));
}

function verificationPath(path: string) {
  const base = path.split("?", 1)[0]!;
  const suffix = path.slice(base.length);
  if (base.endsWith("/_actions/rerun")) return base.slice(0, -"/_actions/rerun".length) + "/executions" + suffix;
  if (base.endsWith("/_actions/subscribe")) return base.slice(0, -"/_actions/subscribe".length) + "/subscribers" + suffix;
  if (base.includes("/_actions/")) return base.slice(0, base.lastIndexOf("/_actions/")) + suffix;
  if (base.startsWith("octo://drive/")) {
    if (base.endsWith("/copies")) return base.slice(0, -"/copies".length) + suffix;
    if (base.includes("/mounts/")) return base.slice(0, base.lastIndexOf("/mounts/")) + suffix;
  }
  return path;
}

export function receipt(operation: string, uri: string, outcome = "confirmed", verifyUri = verificationPath(uri)) {
  const links = linksFor(uri);
  links.verify = verifyUri;
  return { operation, outcome, uri, links };
}

export function resourceReceipt(operation: string, path: string, data: unknown) {
  if (!isRecord(data)) return receipt(operation, path);
  const base = path.split("?", 1)[0]!;
  const suffix = path.slice(base.length);
  if (base.startsWith("octo://im/") && (operation === "create" || base.endsWith("/_actions/send-file")) && typeof data.uri === "string") {
    return receipt(operation, data.uri);
  }
  if (base.endsWith("/_actions/rerun") && typeof data.execution_id === "string" && uuid.test(data.execution_id)) {
    return receipt(operation, path, "confirmed", scopedPath({ path: verificationPath(path) }, data.execution_id));
  }
  if (base.endsWith("/children") && typeof data.task_id === "string" && uuid.test(data.task_id)) {
    return receipt(operation, base.replace(/\/[^/]+\/children$/, `/${data.task_id}`) + suffix);
  }
  if (base.endsWith("/attachments") && typeof data.attachment_id === "string" && uuid.test(data.attachment_id)) {
    return receipt(operation, scopedPath({ path }, data.attachment_id));
  }
  if (base.startsWith("octo://drive/")) {
    if (base.endsWith("/_actions/save-as") && typeof data.uri === "string" && typeof data.originalUri === "string") {
      const saved = receipt(operation, data.uri);
      saved.links.original = data.originalUri;
      return saved;
    }
    // Mounted document links do not create a share record. Verify the mount itself.
    if (base.endsWith("/shares") && typeof data.doc_id === "string") {
      return receipt(operation, path, "confirmed", base.slice(0, -"/shares".length) + suffix);
    }
    if (base.endsWith("/copies") || /\/folders\/\d+$/.test(base)) {
      const node = isRecord(data.root) ? data.root : data;
      const id = node.id ?? node.file_id;
      if (typeof id === "string" && /^\d+$/.test(id)) return receipt(operation, `octo://drive/files/${id}${suffix}`);
    }
  }
  return receipt(operation, path);
}

export function failureReceipt(operation: string, path: string, outcome: string, body: Record<string, unknown>, snapshot: unknown) {
  const base = path.split("?", 1)[0]!;
  let space: unknown;
  let parent: unknown;
  if (base.endsWith("/_actions/save-as") && isRecord(snapshot) && isRecord(snapshot.node) && isRecord(snapshot.node.metadata)) {
    space = snapshot.node.metadata.spaceId;
    parent = snapshot.node.metadata.parentId;
  } else if (base.startsWith("octo://drive/files/") && base.endsWith("/copies")) {
    space = body.target_space_id;
    parent = body.parent_id;
  }
  if (typeof space === "string" && typeof parent === "string" && /^\d+$/.test(parent)) {
    const folder = `octo://drive/spaces/${encodeURIComponent(space)}/folders/${parent}${path.slice(base.length)}`;
    return receipt(operation, path, outcome, folder);
  }
  return receipt(operation, path, outcome);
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
