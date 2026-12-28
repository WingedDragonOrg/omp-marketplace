import type { Decorate } from "./tool-links.ts";

// OMP 19 supplies these modules in the running host, not in the 18.x SDK.
const paintModule = "@oh-my-pi/pi-tui/term/paint";
const mdModule = "@oh-my-pi/pi-tui/term/painters/md";
const linksModule = "@oh-my-pi/pi-tui/text/markdown/links";
const { painterFor, defineRolePainter } = await import(paintModule);
const { routedLinkSchemes } = await import(mdModule);
const { extensionLinkMarker, takeExtensionLinks } = await import(linksModule);
export const registry = painterFor;

interface ToolNode {
  props(): { title?: string; text?: string; target?: string; term?: { args?: unknown; content?: string; output?: string; files?: string[] } };
  children(): readonly ToolNode[];
}

export function formatExtensionLink(label: string, href: string): string {
  return extensionLinkMarker(href, `\x1b[4m${label}\x1b[24m`);
}

export function attach(name: string, decorate: Decorate) {
  const role = `omp.tool.${name}`;
  const key = { kind: "tool", props: () => ({ role }) };
  const original = painterFor(key);
  function wrapped(node: ToolNode, context: unknown) {
    const block = original(node, context);
    if (!routedLinkSchemes().includes("octo") || !block.rows.some((row: string) => /octo/i.test(row))) return block;
    const { target, term } = node.props();
    const content = [target, term?.content, term?.output].map(text => ({ type: "text", text }));
    if (name === "find" || name === "glob") {
      function collect(child: ToolNode) {
        const { title, text } = child.props();
        if (title || text) content.push({ type: "text", text: title ?? text });
        child.children().forEach(collect);
      }
      node.children().forEach(collect);
    }
    const marked = decorate(block.rows, { content, details: term }, term?.args);
    if (marked === block.rows) return block;
    // Just like the Markdown painter, consume the markers before writing to the
    // terminal. The transcript routes a select hit's item to link_activate.
    const hits = [...(block.hits ?? [])];
    const rows = marked.map((line, row) => {
      const taken = takeExtensionLinks(line);
      for (const link of taken.links) {
        hits.push({ row, col: link.start, width: link.end - link.start, height: 1, node, item: link.href });
      }
      return taken.row;
    });
    return { ...block, rows, hits };
  }
  defineRolePainter("tool", role, wrapped);
  return () => {
    if (painterFor(key) === wrapped) defineRolePainter("tool", role, original);
  };
}
