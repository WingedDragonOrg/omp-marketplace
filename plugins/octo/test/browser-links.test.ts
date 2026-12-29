import { expect, test } from "bun:test";
import { extractMarkdownLinks } from "@oh-my-pi/pi-tui/components/markdown";
import { linkOctoResources } from "../src/browser-links.ts";
import { octoBrowserTarget } from "../src/native-tools.ts";

const render = (text: string) => linkOctoResources(text, octoBrowserTarget);

const task = "octo://loop/workspaces/11111111-1111-4111-8111-111111111111/tasks/22222222-2222-4222-8222-222222222222";

test("Octo links preserve the destination in prose, inline code, lists, tables and labelled links", () => {
  const doc = "octo://docs/d_1?profile=work";
  const html = "octo://html/demo";
  const file = "octo://drive/files/123";
  const text = `任务：${task}。\n\n- \`${doc}\`\n- [详情](${task})\n\n| HTML | Drive |\n|---|---|\n| ${html} | ${file} |`;
  const linked = render(text);
  expect(extractMarkdownLinks(linked).map(link => link.href)).toEqual([task, doc, task, html, file]);
  expect(linked).toContain(`[详情](${task})`);
  expect(render(linked)).toBe(linked);
});

test("Octo examples, actions and malformed targets stay inert and do not consume a later real link", () => {
  const examples = `\`\`\`text\n${task}\n\`\`\`\n\n\`read ${task}\` [${task}](https://example.org)\n\n${task}/_actions/rerun octo://docs/%2e%2e octo://docs/d_1?profile=x&profile=y`;
  expect(render(examples)).toBe(examples);
  const linked = render(`${examples}\n\n(${task})`);
  expect(linked.startsWith(examples)).toBe(true);
  expect(extractMarkdownLinks(linked).map(link => link.href)).toEqual(["https://example.org", task]);
});

test("filtered links preserve the full query, profile, commas and terminal punctuation boundaries", () => {
  const list = task.slice(0, task.lastIndexOf("/"));
  const filtered = `${list}/?status=todo,in_progress&priority=high&fields=title,status&profile=team%2Bqa`;
  const docs = "octo://docs/?fields=docId,title&sort=title&order=desc&limit=10&offset=0";
  const result = render(`筛选：${filtered}，${docs}.`);
  expect(extractMarkdownLinks(result).map(link => link.href)).toEqual([filtered, docs]);
  expect(octoBrowserTarget(filtered)?.profile).toBe("team+qa");
  for (const suffix of ["?status=nope", "?status=todo&profile=a&profile=b", "?limit=0", "?url=https://example.org"]) {
    expect(render(list + suffix)).toBe(list + suffix);
  }
  expect(render(task + "?limit=1")).toBe(task + "?limit=1");
});

test("native read and search selectors link to their resources without absorbing snapshot tags", () => {
  const urls = ["octo://docs/d_example:3-5,8?profile=dev", "octo://drive/files/42/content:6-9", `${task}/comments/33333333-3333-4333-8333-333333333333:1-4`];
  const result = render(`[octo://docs/d_example#A019]\n\n${urls.join("\n\n")}`);
  expect(extractMarkdownLinks(result).map(link => link.href)).toEqual(["octo://docs/d_example", ...urls]);
  expect(result).toContain("#A019]");
});

test("unavailable operations stay inert even as explicit Markdown links", () => {
  for (const uri of ["octo://_help", "octo://loop/_help", "octo://html/_help", "octo://docs/_help", `${task}/_schema`, `${task}/_actions/subscribe`, "octo://docs/%5Fschema", "octo://drive/files/7/_actions/download", "octo://drive/files/7/copies", "octo://docs/%2e%2e", "octo://docs/%zz"]) {
    expect(render(uri)).toBe(uri);
    expect(extractMarkdownLinks(render(`[操作](${uri})`))).toEqual([]);
  }
});
