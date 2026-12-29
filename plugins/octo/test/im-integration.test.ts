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
  const bytes = new Uint8Array([0, 255, 23, 0, 128]);
  const uploads: Uint8Array[] = [];
  const fileSends: Record<string, unknown>[] = [];
  const storageAuth: (string | null)[] = [];
  const fileId = "918273645012345679";
  const key = "chat/1792454400/5199e92f-910f-4147-8daf-ab0163c180f2.bin";
  const descriptor = { name: "report.bin", size: bytes.length, url: `file/preview/${key}` };
  const signed = `https://cdn.example.invalid/bucket/prod/${key}?X-Amz-Signature=secret-fixture`;
  const historicalId = "918273645012345680";
  const workSyncs: Record<string, unknown>[] = [];
  let wrongAnchor = false;
  let wrongChannel = false;
  let badFile = false;
  let authorizations = 0;
  const hit = {
    channel_id: "engineering", channel_type: 2, message_id: id, message_seq: 56,
    sender_id: "cli_bot", sender_name: "Helper", sent_at: "2026-10-20T00:00:00Z", message_kind: "text", snippet: text,
  };
  const server = Bun.serve({
    hostname: "127.0.0.1", port: 0,
    async fetch(req) {
      const url = new URL(req.url);
      const work = req.headers.get("authorization") === "Bearer bf_im_work";
      if (url.pathname === "/v1/bot/file/upload" && work) {
        const file = (await req.formData()).get("file") as File;
        uploads.push(new Uint8Array(await file.arrayBuffer()));
        return Response.json({ ...descriptor, url: uploads.length === 1 ? signed : descriptor.url, name: file.name });
      }
      if (decodeURIComponent(url.pathname) === `/v1/bot/file/download/${key}` && !url.search && work) {
        authorizations++;
        return Response.redirect(url.origin + "/storage?signature=secret-fixture", 302);
      }
      const body = req.method === "POST" ? await req.json() as Record<string, unknown> : {};
      switch (url.pathname) {
        case "/storage":
          storageAuth.push(req.headers.get("authorization"));
          return storageAuth.length <= 2 ? new Response(bytes) : new Response("signature=secret-fixture", { status: 403 });
        case "/bad-file": badFile = true; return Response.json({});
        case "/bad-anchor": wrongAnchor = true; return Response.json({});
        case "/bad-channel": wrongChannel = true; return Response.json({});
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
          if (work) {
            workSyncs.push(body);
            const payload = badFile ? { type: 8, ...descriptor, url: url.origin + "/storage" } : fileSends[0]?.payload;
            return Response.json({ messages: [
              { channel_id: "engineering", channel_type: 2, message_idstr: historicalId, message_seq: 91, payload: { type: 8, ...descriptor, url: signed } },
              { channel_id: "engineering", channel_type: 2, message_idstr: fileId, message_seq: 90, payload },
              { channel_id: "engineering", channel_type: 2, message_idstr: id, message_seq: 89, payload: { type: 1, content: "work only" } },
            ].filter(row => row.payload && (!body.start_message_seq || row.message_seq === body.start_message_seq)) });
          }
          syncs.push(body);
          if (body.start_message_seq === 0 && body.limit === 200) return Response.json({ messages: [] });
          return Response.json({ messages: [{
            message_idstr: id, message_seq: 56, from_uid: "cli_bot", timestamp: 1792454400,
            channel_id: wrongChannel ? "other" : body.channel_id, channel_type: body.channel_type,
            payload: Buffer.from(JSON.stringify({ type: 1, content, mention: { uids: [peer] } })).toString("base64"),
          }] });
        }
        case "/v1/bot/messages/_search": return Response.json({ data: [hit], pagination: { has_more: false } });
        case "/v1/bot/messages/_search_global_messages": return Response.json({
          data: [{ result_type: "message", message: hit }, { result_type: "file", file: { name: "release.pdf" } }],
          pagination: { has_more: false },
        });
        case "/v1/bot/messages/_search_around": return Response.json({
          before: [{ ...hit, message_id: "123", message_seq: 55, snippet: context }],
          anchor: wrongAnchor ? { ...hit, message_id: "999" } : hit, after: [],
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
          if (work) {
            fileSends.push(body);
            return body.channel_id === "uncertain" ? Response.json({ msg: "lost" }, { status: 503 })
              : Response.json({ message_id: fileId, message_seq: 90 });
          }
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
  const approvals = [];
  await initializeExtensions(session, {
    mode: "rpc",
    uiContext: {
      select: async () => undefined,
      setWidget: () => {},
      approve: async prompt => { approvals.push(prompt.full); return "once"; },
    },
    reportSendError: (_, e) => console.error(e), reportRuntimeError: e => console.error(e.error),
  });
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
  const transfer = (uri, path) => run("write", { path: uri + "?profile=work", content: JSON.stringify({ path }) });
  const header = result => result.text.match(/^\\[octo:.*#[0-9a-f]{4}\\]$/mi)?.[0];
  const edit = (heading, replacement, extra = []) => run("edit", {
    input: ["*** Begin Patch", heading, "PUT 1.=1:", "+" + replacement, ...extra, "*** End Patch"].join("\\n"),
  });
  const output = {};
  output.entry = await read("octo://");
  output.im = await read("octo://im/");
  output.help = await read("octo://im/_help");
  output.schema = await read("${messages}/_schema?profile=work");
  output.instanceSchema = await read("${message}/_schema?profile=work");
  output.groups = await glob("octo://im/groups");
  output.work = await run("glob", { path: "octo://im/groups/*?profile=work", limit: 1 });
  output.group = await read("${group}");
  output.members = await glob("${group}/members");
  output.threads = await glob("${group}/threads");
  output.threadPage = await read("${group}/threads?limit=2&offset=102&fields=uri");
  output.recent = await glob("${messages}");
  output.history = await read("${messages}?limit=1");
  output.workRead = await read("${message}?profile=work");
  output.grep = await run("grep", { path: "${messages}", pattern: "release\\\\s+decision" });
  output.find = await run("find", { path: "octo://im/", query: "Why wait?", grep_keywords: ["release"] });
  output.unread = await edit("[${message}#A001]", "unread");
  const found = output.find.text.match(/octo:\\/\\/im\\/groups\\/engineering\\/messages\\/\\d+/)[0];
  output.before = await read(found);
  output.context = await read(found + "/context");
  output.crossProfile = await read(found + "?profile=work");
  output.workContext = await read(found + "/context?profile=work");
  output.override = await run("write", { path: "${messages}", content: '{"content":"hello","channel_id":"someone-else"}' });
  output.uncertain = await send("octo://im/users/uncertain/messages");
  output.dm = await send("octo://im/users/${peer}/messages");
  output.thread = await send("octo://im/threads/${thread}/messages");
  output.sent = await send("${messages}");
  const sendFile = "${messages}/_actions/send-file";
  output.outside = await transfer(sendFile, "../report.bin");
  output.file = await transfer(sendFile, "report.bin");
  if (!output.file.ok) throw new Error(output.file.text);
  const download = JSON.parse(output.file.text).result.uri.split("?")[0] + "/_actions/download";
  output.copy = await transfer(download, "copy.bin");
  if (!output.copy.ok) throw new Error(output.copy.text);
  if (!approvals.some(p => p.includes("_actions/send-file")) || !approvals.some(p => p.includes("_actions/download"))) {
    throw new Error("Missing IM file transfer approval: " + JSON.stringify(approvals));
  }
  output.historical = await read("${messages}/${historicalId}?profile=work");
  output.oldCopy = await transfer("${messages}/${historicalId}/_actions/download", "historical.bin");
  output.exists = await transfer(download, "copy.bin");
  output.storageError = await transfer(download, "failed.bin");
  output.noFile = await transfer(found + "/_actions/download", "text.bin");
  await fetch("${gateway}/bad-file");
  output.badFile = await transfer(download, "bad.bin");
  output.lost = await transfer("octo://im/users/uncertain/messages/_actions/send-file", "report.bin");
  const heading = header(output.before);
  output.direct = await send("${message}");
  output.mixed = await edit(heading, "not sent", ["[local.txt#0000]", "PUT 1.=1:", "+also blocked"]);
  process.env.OCTO_TOKEN = "bf_other_fixture";
  output.switched = await edit(heading, "not from the other bot");
  output.bound = await read("${message}");
  process.env.OCTO_TOKEN = "bf_im_test";
  output.edited = await edit(heading, "amended");
  if (!output.edited.ok) throw new Error(output.edited.text);
  output.replay = await edit(heading, "requires a new read");
  output.after = await read(JSON.parse(output.edited.text).links.verify);
  await fetch("${gateway}/change");
  output.stale = await edit(header(output.after), "cannot overwrite");
  await fetch("${gateway}/bad-anchor");
  output.badAnchor = await read(found + "/context");
  await fetch("${gateway}/bad-channel");
  output.badChannel = await read(found);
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
    await Bun.write(join(cwd, "report.bin"), bytes);
    const child = Bun.spawn([process.execPath, "-e", program], {
      env: { ...fixtureEnv, OCTO_TOKEN: "bf_im_test" }, stdout: "pipe", stderr: "pipe",
    });
    const [stdout, stderr, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
    expect(code, stderr).toBe(0);
    const result = JSON.parse(stdout.split("IM_RESULT ")[1]!) as Record<string, { ok: boolean; text: string }>;
    const rejected = ["unread", "override", "uncertain", "direct", "mixed", "switched", "bound", "replay", "stale",
      "crossProfile", "outside", "exists", "storageError", "noFile", "badFile", "lost", "badAnchor", "badChannel"];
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
    expect(result.schema.text).toContain("_actions/send-file");
    expect(result.instanceSchema.text).toContain("/context");
    expect(result.instanceSchema.text).toContain("_actions/download");
    expect(JSON.parse(result.edited.text).result).toMatchObject({ edit: "accepted", visibility: "unverified" });
    expect(syncs.slice(2).every(sync => sync.start_message_seq === 56 && sync.limit === 1)).toBe(true);
    expect(result.context.text).toContain(context);
    expect(result.context.text).toContain(`${messages}/123`);
    expect(result.workContext.text).toContain(`${messages}/123?profile=work`);
    expect(result.workRead.text).toContain("work only");
    expect(result.crossProfile.text).toMatch(/profile changed since search/i);
    expect(result.crossProfile.text).not.toContain("work only");
    expect(workSyncs.some(sync => sync.start_message_seq === 56)).toBe(false);
    // The approved download validates the text message under work's own sequence, then rejects its type.
    expect(workSyncs.filter(sync => sync.start_message_seq === 89)).toHaveLength(1);
    expect(result.noFile.text).toContain("Expected an IM file message");
    expect(workSyncs[0].start_message_seq).toBe(0);
    expect(result.badAnchor.text).not.toContain(context);
    expect(result.badChannel.text).not.toContain("remote change");
    expect(result.file.text).toContain(`${messages}/${fileId}?profile=work`);
    expect(uploads).toEqual([bytes, bytes]);
    expect(fileSends).toEqual(["engineering", "uncertain"].map((channel_id, i) => ({
      channel_id, channel_type: i ? 1 : 2, payload: { type: 8, ...descriptor },
    })));
    expect(result.lost.text).toMatch(/upload.*succeeded.*unknown/i);
    expect(await Bun.file(join(cwd, "copy.bin")).bytes()).toEqual(bytes);
    expect(result.historical.text).toContain(descriptor.url);
    expect(await Bun.file(join(cwd, "historical.bin")).bytes()).toEqual(bytes);
    expect(await Bun.file(join(cwd, "failed.bin")).exists()).toBe(false);
    expect(storageAuth).toEqual([null, null, null]);
    expect(authorizations).toBe(3);
    expect(stdout + stderr).not.toContain("secret-fixture");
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
