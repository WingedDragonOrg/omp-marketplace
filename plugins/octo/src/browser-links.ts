import { lexer, type Token, type Tokens } from "@oh-my-pi/pi-utils/marked";
import { loopBrowserPath, type LoopBrowserTarget } from "./loop-browser-links.ts";
import { resourceBrowserPath, type ResourceBrowserTarget } from "./resource-browser-links.ts";
import type { ResourceContext } from "./resource.ts";

export type BrowserTarget = (LoopBrowserTarget | ResourceBrowserTarget) & { profile?: string };

export function browserPath(target: BrowserTarget, ctx: ResourceContext): Promise<string> {
  switch (target.kind) {
    case "loop":
    case "loopProject":
    case "task":
      return loopBrowserPath(target, ctx);
    default:
      return resourceBrowserPath(target, ctx);
  }
}

export function* octoLinkMatches(text: string): Iterable<{ url: string; index: number }> {
  for (const match of text.matchAll(/(?<![\w/:])octo:\/\/(?:[\w%./?=&+~:#@-]|,(?!octo:\/\/))+/gi)) {
    let url = match[0].replace(/[.,:]+$/, "");
    const next = text[match.index + match[0].length];
    if (next === "<" && url.endsWith("/")) continue;
    if (next === "]") url = url.replace(/#[0-9A-F]{4}$/i, "");
    yield { url, index: match.index };
  }
}

// Only transform prose and single-URI code spans. Preserve existing Markdown links,
// code blocks and their source positions even when the same URI occurs again.
export function linkOctoResources(text: string, targetFor: (url: string) => BrowserTarget | undefined): string {
  if (!/octo:\/\//i.test(text)) return text;
  let cursor = 0;
  let copied = 0;
  let result = "";
  function visit(tokens: Token[]) {
    for (const token of tokens) {
      if (token.type === "list") {
        visit((token as Tokens.List).items);
        continue;
      }
      if (token.type === "table") {
        const table = token as Tokens.Table;
        for (const cell of table.header) visit(cell.tokens);
        for (const row of table.rows) for (const cell of row) visit(cell.tokens);
        continue;
      }
      if (token.type !== "link" && token.type !== "image" && "tokens" in token && Array.isArray(token.tokens)) {
        visit(token.tokens);
        continue;
      }
      const at = text.indexOf(token.raw, cursor);
      if (at < 0) continue;
      cursor = at + token.raw.length;
      if (token.type === "link") {
        const { href, text: label } = token as Tokens.Link;
        if (/^octo:\/\//i.test(href) && !targetFor(href)) {
          result += text.slice(copied, at) + label;
          copied = cursor;
        }
        continue;
      }
      if (token.type !== "text" && token.type !== "codespan") continue;
      for (const { url, index } of octoLinkMatches(token.raw)) {
        if (!targetFor(url)) continue;
        if (token.type === "codespan") {
          if (token.text !== url) continue;
          result += text.slice(copied, at) + `[${token.raw}](<${url}>)`;
          copied = cursor;
        } else {
          const start = at + index;
          result += text.slice(copied, start) + `[${url}](<${url}>)`;
          copied = start + url.length;
        }
      }
    }
  }
  visit(lexer(text));
  return copied ? result + text.slice(copied) : text;
}
