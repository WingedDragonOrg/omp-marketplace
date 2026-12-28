import { afterEach, beforeEach, expect, test } from "bun:test";
import type { ExtensionAPI } from "@oh-my-pi/pi-coding-agent";
import { ToolExecutionComponent } from "@oh-my-pi/pi-tui/chat/tool-execution";
import { extensionLinkLabels, setExtensionLinkPicking, setExtensionLinks, stripExtensionLinkMarkers } from "@oh-my-pi/pi-tui/render/extension-links";
import { applyHyperlinkSetting } from "@oh-my-pi/pi-tui/render/hyperlink";
import { installOctoToolLinks } from "../src/tool-links.ts";

const doc = "octo://docs/d_1?profile=work";
const list = "octo://docs/?fields=docId,title&limit=5";
const valid = (url: string) => url === doc || url === list;
const cleanup: (() => void)[] = [];

function start(targetFor: (url: string) => boolean = valid, manager = {}) {
  const handlers = new Map<string, Function>();
  installOctoToolLinks({ on: (name: string, handler: Function) => handlers.set(name, handler) } as unknown as ExtensionAPI, targetFor);
  const emit = (type: string) => handlers.get(type)!({ type }, { mode: "tui", sessionManager: manager });
  emit("session_start");
  const stop = () => emit("session_shutdown");
  cleanup.push(stop);
  return stop;
}

function card(name: string, args: object, text: string, details?: unknown) {
  const component = new ToolExecutionComponent(name, args, {}, undefined, {
    requestRender() {}, requestComponentRender() {}, resetDisplay() {},
  });
  cleanup.push(() => component.dispose());
  component.setArgsComplete();
  const result = { content: [{ type: "text", text }], details };
  const before = structuredClone(result);
  component.updateResult(result);
  return (width = 160, expanded = false) => {
    component.setExpanded(expanded);
    const rows = component.render(width);
    expect(result).toEqual(before);
    return rows;
  };
}

const urls = (rows: readonly string[]) => rows.flatMap(extensionLinkLabels).map(link => link.url);
const plain = (rows: readonly string[]) => rows.map(row => Bun.stripANSI(stripExtensionLinkMarkers(row)));

beforeEach(() => {
  setExtensionLinks(["octo", "other"]);
  setExtensionLinkPicking(() => true);
  applyHyperlinkSetting("always");
});

afterEach(() => {
  for (const dispose of cleanup.splice(0).reverse()) dispose();
  applyHyperlinkSetting("auto");
  setExtensionLinkPicking(undefined);
  setExtensionLinks([]);
});

test("native read keeps the stock card, expansion and source bytes, tagging only routed targets", () => {
  const args = { path: "octo://_help/" };
  const text = [`${doc}，${list}. octo://docs/d_1/_schema`, ...Array(14).fill("line"), doc].join("\n");
  const stock = card("read", args, text);
  const collapsed = plain(stock());
  const expanded = plain(stock(160, true));
  start();
  const linked = card("read", args, text);
  expect(plain(linked())).toEqual(collapsed);
  expect(urls(linked())).toEqual([doc, list]);
  expect(plain(linked(160, true))).toEqual(expanded);
  expect(urls(linked(160, true))).toEqual([doc, list, doc]);
});

test("grep, find, glob and write use OMP markers instead of nested terminal hyperlinks", () => {
  start();
  const frames = [
    card("grep", { pattern: "term" }, `result: ${doc}`),
    card("find", { query: "term" }, "", {
      query: "term", threshold: 0.4, elapsedMs: 1, keywords: [],
      stats: { filesRead: 1, failed: 0, failures: [], inputTokens: 20, cost: 0 },
      hits: [{ rel: doc, contentScore: 0.9, ranges: [], linesSeen: 1 }],
    }),
    card("glob", { path: "octo://docs/*" }, doc, { fileCount: 1, files: [doc], cwd: "/tmp" }),
    card("write", { path: doc, content: "body" }, "written"),
  ];
  for (const frame of frames) {
    const rows = frame();
    expect(urls(rows)).toEqual([doc]);
    expect(rows.map(stripExtensionLinkMarkers).join("\n")).not.toContain("\x1b]8;");
  }
});

test("clipping a long search hit never opens a different document or drops its profile", () => {
  const path = `octo://docs/${"a".repeat(100)}?profile=work`;
  start(url => url.startsWith("octo://docs/"));
  const frame = card("grep", { pattern: "term" }, path);
  expect(urls(frame(60))).toEqual([path]);
});

test("reloaded sessions do not stack markers or remove another session's links; settings gate ordinary terminals", () => {
  const manager = {};
  const old = start(() => false, manager);
  const active = start(valid, manager);
  const second = start();
  old();
  const draw = () => urls(card("grep", { pattern: "term" }, doc)());
  expect(draw()).toEqual([doc]);
  second();
  setExtensionLinkPicking(() => false);
  expect(draw()).toEqual([]);
  setExtensionLinkPicking(() => true);
  setExtensionLinks(["other"]);
  expect(card("grep", { pattern: "term" }, doc)().join("\n")).not.toContain("omp-extension-link");
  setExtensionLinks(["octo"]);
  expect(draw()).toEqual([doc]);
  active();
  expect(draw()).toEqual([]);
});
