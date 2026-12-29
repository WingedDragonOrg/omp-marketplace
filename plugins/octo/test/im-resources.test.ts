import { expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { matchIm } from "../src/im-resources.ts";
import type { ResourceContext } from "../src/resource.ts";

test("IM rejects flag-like route segments and message target overrides", async () => {
  for (const path of ["im/groups/--help", "im/threads/g____--profile", "im/threads/g/messages", "im/users/u/messages/0"]) {
    expect(matchIm(path.split("/"))).toBeUndefined();
  }
  const send = matchIm("im/users/u/messages".split("/"))!.write!;
  for (const body of [{ content: "x", channel_id: "v" }, { content: "x", payload: { type: 2 } }, { payload: { type: "1" } }]) {
    await expect(send({} as ResourceContext, body)).rejects.toThrow(/payload|content|channel_id/i);
  }
});

test("real CLI resolves member and thread globs, pages backwards and keeps edits in the selected DM", async () => {
  const home = await mkdtemp(join(tmpdir(), "octo-im-resources-"));
  const edits: unknown[] = [];
  const id = "918273645012345678";
  const server = Bun.serve({ hostname: "127.0.0.1", port: 0, async fetch(req) {
    const url = new URL(req.url);
    const thread = { group_no: "g", short_id: "s", channel_id: "g____s", name: "Plan" };
    switch (url.pathname) {
      case "/v1/bot/groups/g/members": return Response.json([{ uid: "alice", name: "Alice" }]);
      case "/v1/bot/groups/g/threads": return Response.json({ count: 1, list: [thread] });
      case "/v1/bot/groups/g/threads/s": return Response.json(thread);
      case "/v1/bot/messages/sync": {
        const body = await req.json() as Record<string, unknown>;
        if (body.channel_id !== "alice" || body.channel_type !== 1 || body.pull_mode !== 0) break;
        const start = body.start_message_seq;
        if (start === 42 && body.limit === 1 && body.end_message_seq === 41) {
          return Response.json({ messages: [{ channel_id: "alice", channel_type: 1, message_seq: 42, message_idstr: "123" }] });
        }
        if (start !== 0 && start !== 1) break;
        const messages = Array.from({ length: start === 0 ? 200 : 1 }, (_, i) => ({
          channel_id: "internal-pair", channel_type: 1, message_seq: start === 0 ? i + 2 : 1,
          message_idstr: start === 0 ? String(1000 + i) : id,
          payload: Buffer.from(JSON.stringify({ type: 8, url: "file", name: "old" })).toString("base64"),
        }));
        return Response.json({ messages });
      }
      case "/v1/bot/message/edit": edits.push(await req.json()); return Response.json({ status: 200 });
      case "/v1/user/messages/_search_around": return Response.json({ anchor: {
        channel_id: "alice", message_id: id, snippet: "index only…",
      } });
    }
    return new Response(null, { status: 404 });
  } });
  try {
    const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith("OCTO_")));
    const child = Bun.spawn([process.execPath, "-e", `
      import { imGlob } from ${JSON.stringify(new URL("../src/im-resources.ts", import.meta.url).href)};
      import { resourceTarget } from ${JSON.stringify(new URL("../src/resource-router.ts", import.meta.url).href)};
      import { captureLoopCredentialPin } from ${JSON.stringify(new URL("../src/loop-backend.ts", import.meta.url).href)};
      const binding = { manager: {}, session: {}, generation: 1, callId: "im-roundtrip" };
      const ctx = { binding, pin: await captureLoopCredentialPin(undefined, binding), cwd: process.env.HOME };
      const result = {};
      for (const name of ["members", "threads"]) {
        const {files} = await imGlob({...ctx, ...resourceTarget("octo://im/groups/g/" + name)}, 1);
        result[name] = await resourceTarget(files[0]).route.read({...ctx, path: files[0]});
      }
      const path = "octo://im/users/alice/messages/${id}";
      const {route} = resourceTarget(path);
      const snapshot = await route.read({...ctx, path});
      const payload = JSON.parse(route.messageView(snapshot).text);
      const edit = patch => route.write({...ctx, path}, {content: JSON.stringify({...payload, ...patch})}, snapshot);
      try { await edit({type: 2}); } catch (e) { result.invalid = e.message; }
      await edit({name: "new"});
      try { await route.read({...ctx, path, imMessageSeq: 42}); } catch (e) { result.mismatch = e.message; }
      process.env.OCTO_TOKEN = "uk_im_fixture";
      const pin = await captureLoopCredentialPin(undefined, binding);
      result.preview = route.messageView(await route.read({...ctx, pin, path}));
      console.log(JSON.stringify(result));
    `], { env: { ...env, HOME: home, OCTO_TOKEN: "bf_im_fixture", OCTO_API_BASE_URL: `http://127.0.0.1:${server.port}` }, stdout: "pipe", stderr: "pipe" });
    const [stdout, stderr, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
    expect(code, stderr).toBe(0);
    expect(JSON.parse(stdout)).toMatchObject({ members: { uid: "alice" }, threads: { name: "Plan" }, invalid: expect.stringMatching(/type/i),
      mismatch: expect.stringMatching(/message ID and sequence/),
      preview: { editable: false, partial: true, text: "index only…" } });
    expect(edits).toEqual([{ channel_id: "alice", channel_type: 1, message_id: id, message_seq: 1,
      content_edit: JSON.stringify({ type: 8, url: "file", name: "new" }) }]);
  } finally {
    server.stop(true);
    await rm(home, { recursive: true, force: true });
  }
}, 30000);
