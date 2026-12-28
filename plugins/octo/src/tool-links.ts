import type { ExtensionAPI } from "@oh-my-pi/pi-coding-agent";
import { VERSION } from "@oh-my-pi/pi-utils";
import { isRecord } from "./backend.ts";
import { octoLinkMatches } from "./browser-links.ts";

type TargetFor = (url: string) => unknown;
type Rows = readonly string[];
interface ToolRenderResult {
  content: readonly { text?: string }[];
  details?: unknown;
}
export type Decorate = (rows: Rows, result: ToolRenderResult, args: unknown) => Rows;

// OMP 19 replaced component renderers with reactive terminal painters.
const adapter = VERSION.startsWith("18.")
  ? await import("./tool-component-links.ts")
  : await import("./tool-painter-links.ts");
const { formatExtensionLink } = adapter;

// Search cards clip rows without an ellipsis. When a visible ID or profile runs
// into the edge, resolve it against the uncut display inputs, never a guessed ID.
function sourceUrls(result: ToolRenderResult, args: unknown): Set<string> {
  const urls = new Set<string>();
  function add(text: unknown) {
    if (typeof text !== "string") return;
    for (const { url } of octoLinkMatches(text)) urls.add(url);
  }
  if (isRecord(args)) {
    add(args.path ?? args.file_path);
    add(args.content);
  }
  const details = result.details;
  if (isRecord(details)) {
    add(details.scopePath);
    add(isRecord(details.displayContent) ? details.displayContent.text : details.displayContent);
    if (Array.isArray(details.files)) details.files.forEach(add);
    if (Array.isArray(details.hits)) for (const hit of details.hits) if (isRecord(hit)) add(hit.rel);
  }
  for (const block of result.content) add(block.text);
  return urls;
}

// OMP colors path segments independently. Match on visible text but wrap the
// original styled bytes so syntax highlighting and card columns stay intact.
function decorateRows(rows: Rows, targetFor: TargetFor, result: ToolRenderResult, args: unknown): Rows {
  let output: string[] | undefined;
  let sources: Set<string> | undefined;
  for (let row = 0; row < rows.length; row++) {
    const line = rows[row]!;
    if (!/octo/i.test(line)) continue;
    let ordinal = 0;
    function decorate(text: string): string {
      if (!/octo/i.test(text) || text.includes("\x1b]")) return text;
      const sgr = /\x1b\[[0-9:;]*m/g;
      const plain = text.replace(sgr, "");
      let style = sgr.exec(text);
      let skipped = 0;
      let cursor = 0;
      let decorated = "";
      for (const match of octoLinkMatches(plain)) {
        let href = match.url;
        const end = match.index + href.length;
        if (/^[\s│─…]*$/.test(plain.slice(end))) {
          sources ??= sourceUrls(result, args);
          if (!sources.has(href)) {
            let full: string | undefined;
            for (const url of sources) {
              if (!url.startsWith(href)) continue;
              if (full) {
                full = undefined;
                break;
              }
              full = url;
            }
            if (!full) continue;
            href = full;
          }
        }
        if (!targetFor(href)) continue;
        while (style && style.index <= match.index + skipped) {
          skipped += style[0].length;
          style = sgr.exec(text);
        }
        const start = match.index + skipped;
        while (style && style.index < end + skipped) {
          skipped += style[0].length;
          style = sgr.exec(text);
        }
        decorated += text.slice(cursor, start);
        cursor = end + skipped;
        decorated += formatExtensionLink(text.slice(start, cursor), href, `octo:${row}:${ordinal++}`);
      }
      return cursor ? decorated + text.slice(cursor) : text;
    }

    // Find and grep can already emit OSC 8 for protocol paths. Glob may
    // resolve the same path under cwd. Replace those links, never nest OSC 8
    // or rewrite the label of a link owned by another extension.
    const links = /\x1b\]8;([^;\x07\x1b]*);([^\x07\x1b]+)(?:\x07|\x1b\\)(.*?)\x1b\]8;;(?:\x07|\x1b\\)/g;
    let cursor = 0;
    let next = "";
    for (const link of line.matchAll(links)) {
      const [, params, href, label] = link;
      next += decorate(line.slice(cursor, link.index));
      if (/^octo:\/\//i.test(href!)) {
        if (!targetFor(href!)) next += label;
        else if (params!.startsWith("id=omp-extension-link")) next += link[0];
        else next += formatExtensionLink(label!, href!, `octo:${row}:${ordinal++}`);
      } else if (!params!.startsWith("id=omp-extension-link") &&
          /^(?:file|vscode):\/\/.*\/octo(?::|%3A)\//i.test(href!) && /octo:\/\//i.test(label!)) {
        next += decorate(label!);
      } else next += link[0];
      cursor = link.index + link[0].length;
    }
    next += decorate(line.slice(cursor));
    if (next !== line) {
      output ??= rows.slice();
      output[row] = next;
    }
  }
  return output ?? rows;
}

interface LinkOwner {
  targetFor: TargetFor;
  cache: WeakMap<Rows, Rows>;
}

interface ToolLinks {
  sessions: Map<object, LinkOwner>;
  restore: (() => void)[];
  current?: LinkOwner;
}

function attach(state: ToolLinks) {
  const decorate: Decorate = (rows, result, args) => {
    const owner = state.current;
    if (!owner) return rows;
    const cached = owner.cache.get(rows);
    if (cached) return cached;
    const linked = decorateRows(rows, owner.targetFor, result, args);
    owner.cache.set(rows, linked);
    return linked;
  };
  for (const name of ["read", "grep", "find", "glob", "write", "edit"]) {
    state.restore.push(adapter.attach(name, decorate));
  }
}
const key = Symbol.for("octo.tool-links");

export function installOctoToolLinks(pi: ExtensionAPI, targetFor: TargetFor): void {
  // The host can reevaluate extension modules while keeping its TUI registry.
  // A delayed shutdown must not detach the replacement session's renderer.
  const registry = adapter.registry as { [key]?: ToolLinks };
  const state: ToolLinks = registry[key] ??= { sessions: new Map(), restore: [] };
  const owner: LinkOwner = { targetFor, cache: new WeakMap() };
  pi.on("session_start", (_event, context) => {
    if (context.mode !== "tui") return;
    if (!state.sessions.size) attach(state);
    state.sessions.set(context.sessionManager, owner);
    state.current = owner;
  });
  pi.on("session_shutdown", (_event, context) => {
    if (state.sessions.get(context.sessionManager) !== owner) return;
    state.sessions.delete(context.sessionManager);
    if (state.current === owner) {
      state.current = undefined;
      for (const remaining of state.sessions.values()) state.current = remaining;
    }
    if (!state.sessions.size) for (const restore of state.restore.splice(0)) restore();
  });
}
