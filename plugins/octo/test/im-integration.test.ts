import { expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const group = "octo://im/groups/engineering";
const messages = `${group}/messages`;
const id = "918273645012345678";
const message = `${messages}/${id}`;
const thread = "engineering____plans";
const peer = "alice";
const text = "release decision";
const context = "waiting for validation";

test("native IM tools discover readable URIs, search with context, and edit only an unchanged message", async () => {
  const cwd = await mkdtemp(join(tmpdir(), "octo-im-host-"));
  const syncs: Record<string, unknown>[] = [];
  const threadWindows: { start: number; size: number }[] = [];
  const globIdentities: string[] = [];
  let uncertainSends = 0;
  const sends: unknown[] = [];
  const edits: Record<string, unknown>[] = [];
  const judgeInputs: string[] = [];
  let content = text;
  const hit = {
    channel_id: "engineering", channel_type: 2, message_id: id, message_seq: 56,
    sender_id: "cli_bot", sender_name: "Helper", sent_at: "2026-10-20T00:00:00Z", message_kind: "text", snippet: text,
  };
  const server = Bun.serve({
    hostname: "127.0.0.1", port: 0,
    async fetch(req) {
      const url = new URL(req.url);
      const body = req.method === "POST" ? await req.json() as Record<string, unknown> : {};
      switch (url.pathname) {
        case "/v1/bot/groups": {
          globIdentities.push(req.headers.get("authorization")!);
          return Response.json([{ group_no: "engineering", name: "Engineering" }, { group_no: "another", name: "Another" }]);
        }
        case "/v1/bot/groups/engineering": return Response.json({ group_no: "engineering", name: "Engineering" });
        case "/v1/bot/groups/engineering/members": return Response.json([{ uid: peer, name: "Alice" }]);
        case "/v1/bot/groups/engineering/threads": {
          const size = Number(url.searchParams.get("page_size"));
          const start = (Number(url.searchParams.get("page_index")) - 1) * size;
          threadWindows.push({ start, size });
          const count = 114;
          const list = Array.from({ length: Math.min(size, count - start) }, (_, i) => ({
            group_no: "engineering", short_id: start + i === 0 ? "plans" : `topic${start + i}`,
          }));
          return Response.json({ list, count });
        }
        case "/v1/bot/messages/sync": {
          syncs.push(body);
          return Response.json({ messages: [{
            message_idstr: id, message_seq: 56, from_uid: "cli_bot", timestamp: 1792454400,
            channel_id: body.channel_id, channel_type: body.channel_type,
            payload: Buffer.from(JSON.stringify({ type: 1, content, mention: { uids: [peer] } })).toString("base64"),
          }] });
        }
        case "/v1/bot/messages/_search": return Response.json({ data: [hit], pagination: { has_more: false } });
        case "/v1/bot/messages/_search_global_messages": return Response.json({
          data: [{ result_type: "message", message: hit }, { result_type: "file", file: { name: "release.pdf" } }],
          pagination: { has_more: false },
        });
        case "/v1/bot/messages/_search_around": return Response.json({
          before: [{ ...hit, message_id: "123", message_seq: 55, snippet: context }], anchor: hit, after: [],
        });
        case "/v1/chat/completions": {
          const prompt = JSON.stringify(body.messages);
          judgeInputs.push(prompt);
          const chunk = (delta: object, finish_reason: string | null) => `data: ${JSON.stringify({
            id: "im-judge", object: "chat.completion.chunk", created: 1, model: body.model,
            choices: [{ index: 0, delta, finish_reason }],
          })}\n\n`;
          return new Response(chunk({ role: "assistant", content: prompt.includes(context) ? "yes" : "no" }, null) +
            chunk({}, "stop") + "data: [DONE]\n\n", { headers: { "content-type": "text/event-stream" } });
        }
        case "/v1/bot/sendMessage":
          if (body.channel_id === "uncertain") {
            uncertainSends++;
            return Response.json({ msg: "gateway lost the receipt" }, { status: 503 });
          }
          sends.push(body);
          return new Response(`{"message_id":${id},"message_seq":56,"client_msg_no":"local"}`, { headers: { "content-type": "application/json" } });
        case "/v1/bot/message/edit":
          edits.push(body);
          content = JSON.parse(String(body.content_edit)).content;
          return Response.json({ status: 200 });
        case "/change":
          content = "remote change";
          return Response.json({});
        default: return new Response(url.pathname, { status: 404 });
      }
    },
  });
  try {
    const sdk = resolve(import.meta.dir, "../node_modules/@oh-my-pi/pi-coding-agent/src");
    const plugin = resolve(import.meta.dir, "../src/index.ts");
    const gateway = `http://127.0.0.1:${server.port}`;
    const judge = join(cwd, "judge.ts");
    await Bun.write(judge, `export default pi => { pi.registerProvider("im-test", {
      api: "openai-completions", baseUrl: "${gateway}/v1", apiKey: "local-judge",
      models: [{ id: "local", name: "Local judge", reasoning: false, input: ["text"], supportsTools: false,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 8192, maxTokens: 512 }],
    }); };`);
    const program = `
import { AgentRegistry, Settings, SessionManager, createAgentSession } from ${JSON.stringify(join(sdk, "index.ts"))};
import { initializeExtensions } from ${JSON.stringify(join(sdk, "modes/runtime-init.ts"))};
import ${JSON.stringify(plugin)};
const cwd = process.env.HOME;
const originalFetch = globalThis.fetch;
globalThis.fetch = (input, init) => {
  const url = new URL(input instanceof Request ? input.url : input);
  if (url.origin !== "${gateway}") throw new Error("Non-fixture request: " + url.origin);
  return originalFetch(input, init);
};
const { session } = await createAgentSession({
  cwd, agentDir: cwd + "/.agent", sessionManager: SessionManager.inMemory(cwd), agentRegistry: new AgentRegistry(),
  settings: Settings.isolated({ "tools.approvalMode": "write", "tools.xdev": true, "edit.mode": "hashline", "find.enabled": "on" }),
  additionalExtensionPaths: ${JSON.stringify([plugin, judge])}, disableExtensionDiscovery: true, enableMCP: false,
  enableLsp: false, enableIrc: false, skipPythonPreflight: true, cacheWarming: false, deferSkillDescriptionCompression: true,
  bindProcessState: false, hasUI: false, contextFiles: [], skills: [], rules: [],
});
try {
  await initializeExtensions(session, { mode: "rpc", reportSendError: (_, e) => console.error(e), reportRuntimeError: e => console.error(e.error) });
  await session.runToolRegistryMutation(async () => {});
  session.settings.setProjectModelRole("judge", "im-test/local");
  let seq = 0;
  async function run(name, args) {
    try {
      const r = await session.getToolByName(name).execute("im-" + ++seq, args);
      return { ok: !r.isError, text: r.content.map(b => b.text).join("\\n") };
    } catch (e) { return { ok: false, text: e.message }; }
  }
  const read = path => run("read", { path });
  const glob = path => run("glob", { path: path + "/*", limit: 1 });
  const send = path => run("write", { path, content: JSON.stringify({ content: "hello" }) });
  const header = result => result.text.match(/^\\[octo:.*#[0-9a-f]{4}\\]$/mi)?.[0];
  const edit = (heading, replacement, extra = []) => run("edit", {
    input: ["*** Begin Patch", heading, "PUT 1.=1:", "+" + replacement, ...extra, "*** End Patch"].join("\\n"),
  });
  const output = {};
  output.entry = await read("octo://");
  output.im = await read("octo://im/");
  output.help = await read("octo://im/_help");
  output.schema = await read("${messages}/_schema?profile=work");
  output.groups = await glob("octo://im/groups");
  output.work = await run("glob", { path: "octo://im/groups/*?profile=work", limit: 1 });
  output.group = await read("${group}");
  output.members = await glob("${group}/members");
  output.threads = await glob("${group}/threads");
  output.threadPage = await read("${group}/threads?limit=2&offset=102&fields=uri");
  output.recent = await glob("${messages}");
  output.history = await read("${messages}?limit=1");
  output.grep = await run("grep", { path: "${messages}", pattern: "release\\\\s+decision" });
  output.find = await run("find", { path: "octo://im/", query: "Why wait?", grep_keywords: ["release"] });
  output.unread = await edit("[${message}#A001]", "unread");
  output.override = await run("write", { path: "${messages}", content: '{"content":"hello","channel_id":"someone-else"}' });
  output.uncertain = await send("octo://im/users/uncertain/messages");
  output.dm = await send("octo://im/users/${peer}/messages");
  output.thread = await send("octo://im/threads/${thread}/messages");
  output.sent = await send("${messages}");
  output.before = await read("${message}");
  const heading = header(output.before);
  output.direct = await send("${message}");
  output.mixed = await edit(heading, "not sent", ["[local.txt#0000]", "PUT 1.=1:", "+also blocked"]);
  process.env.OCTO_TOKEN = "bf_other_fixture";
  output.switched = await edit(heading, "not from the other bot");
  output.bound = await read("${message}");
  process.env.OCTO_TOKEN = "bf_im_test";
  output.edited = await edit(heading, "amended");
  output.replay = await edit(heading, "requires a new read");
  output.after = await read("${message}");
  await fetch("${gateway}/change");
  output.stale = await edit(header(output.after), "cannot overwrite");
  console.log("IM_RESULT " + JSON.stringify(output));
} finally { await session.dispose(); }
`;
    const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith("OCTO_")));
    const fixtureEnv = {
      ...env, HOME: cwd, XDG_CONFIG_HOME: join(cwd, "config"), XDG_DATA_HOME: join(cwd, "data"),
      OCTO_CONFIG_DIR: join(cwd, ".octo-cli"), OCTO_API_BASE_URL: gateway,
    };
    const login = Bun.spawn(["octo-cli", "auth", "login", "--profile", "work", "--bot-id", "ob_work", "--with-token"], {
      env: fixtureEnv, stdin: new Blob(["bf_im_work\n"]), stdout: "ignore", stderr: "pipe",
    });
    expect(await login.exited, await new Response(login.stderr).text()).toBe(0);
    const child = Bun.spawn([process.execPath, "-e", program], {
      env: { ...fixtureEnv, OCTO_TOKEN: "bf_im_test" }, stdout: "pipe", stderr: "pipe",
    });
    const [stdout, stderr, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
    expect(code, stderr).toBe(0);
    const result = JSON.parse(stdout.split("IM_RESULT ")[1]!) as Record<string, { ok: boolean; text: string }>;
    const rejected = ["unread", "override", "uncertain", "direct", "mixed", "switched", "bound", "replay", "stale"];
    expect(Object.entries(result).filter(([key, item]) => item.ok === rejected.includes(key))).toEqual([]);
    for (const key of rejected) expect(result[key].ok).toBe(false);
    expect(result.entry.text).toContain("octo://im/");
    expect(result.im.text).toContain("octo://im/groups");
    expect(result.im.text).toContain("octo://im/_help");
    expect(result.help.text).toContain("messages");
    expect(result.schema.text).toContain(`${messages}?profile=work`);
    expect(result.groups.text).toContain(group);
    expect(result.groups.text).not.toContain("octo://im/groups/another");
    expect(result.work.text).toContain(`${group}?profile=work`);
    expect(globIdentities).toEqual(["Bearer bf_im_test", "Bearer bf_im_work"]);
    expect(result.group.text).toContain(messages);
    expect(result.members.text).toContain(peer);
    expect(result.threads.text).toContain(`octo://im/threads/${thread}`);
    expect(result.threadPage.text).toContain("octo://im/threads/engineering____topic102");
    expect(result.threadPage.text).toContain("octo://im/threads/engineering____topic103");
    expect(threadWindows).toEqual([{ start: 0, size: 2 }, { start: 102, size: 2 }]);
    expect(result.recent.text).toContain(message);
    expect(result.history.text).toContain(text);
    expect(result.grep.text).toContain(message);
    expect(result.grep.text).toContain(text);
    expect(result.grep.text).toContain("Helper");
    expect(result.find.text).not.toContain("release.pdf");
    expect(syncs.slice(2, 4)).toEqual(Array(2).fill({
      channel_id: "engineering", channel_type: 2, start_message_seq: 56, end_message_seq: 55, limit: 1, pull_mode: 0,
    }));
    expect(judgeInputs.join("\n")).toContain(context);
    expect(result.find.text).toContain(message);
    expect(result.unread.text).toMatch(/read.*before|previously read/i);
    expect(result.switched.text).toMatch(/identity|credential/i);
    expect(result.bound.text).toMatch(/identity|credential/i);
    expect(result.uncertain.text).toContain('"outcome":"unknown"');
    expect(uncertainSends).toBe(1);
    expect(result.sent.text).toContain(message);
    expect(result.before.text).toContain(text);
    expect(result.after.text).toContain("amended");
    expect(result.stale.text).toMatch(/stale snapshot/i);
    expect(sends).toEqual([[1, peer], [5, thread], [2, "engineering"]].map(([channel_type, channel_id]) => ({
      channel_id, channel_type, payload: { type: 1, content: "hello" },
    })));
    expect(edits).toHaveLength(1);
    expect(edits[0]).toMatchObject({ channel_id: "engineering", channel_type: 2, message_id: id, message_seq: 56 });
    expect(JSON.parse(String(edits[0].content_edit))).toEqual({ type: 1, content: "amended", mention: { uids: [peer] } });
  } finally {
    server.stop(true);
    await rm(cwd, { recursive: true, force: true });
  }
}, 30000);
