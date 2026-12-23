import { expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

type GatewayCall = {
  method: string;
  path: string;
  authorization: string | null;
  body?: Record<string, unknown>;
};
type HtmlDocument = { docId: string; slug: string; html: string; version: number };

const tokenA = "bf_native_crud_fixture_a";
const tokenB = "bf_native_crud_fixture_b";
const botId = "ob_native_crud_fixture";
const profile = "native-crud-integration";

test("real OMP routes native HTML CRUD through octo-cli without approval, preserving isolation and identity guards", async () => {
  const calls: GatewayCall[] = [];
  const documents = new Map<string, HtmlDocument>();
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(request) {
      const url = new URL(request.url);
      if (url.pathname === "/__stats" && request.method === "GET") {
        return Response.json({ mutations: calls.filter((call) => call.method === "POST" && call.path === "/docs-html/v1/docs").length });
      }
      const authorization = request.headers.get("authorization");
      if (authorization !== `Bearer ${tokenA}` && authorization !== `Bearer ${tokenB}`) {
        return Response.json({ error: { code: "unauthorized", message: "native CRUD fixture rejected credentials" } }, { status: 401 });
      }
      let body: Record<string, unknown> | undefined;
      if (request.method === "POST") {
        const value: unknown = await request.json();
        if (value === null || typeof value !== "object" || Array.isArray(value)) {
          return Response.json({ error: { code: "invalid_body", message: "expected an object" } }, { status: 400 });
        }
        body = value as Record<string, unknown>;
      }
      calls.push({ method: request.method, path: url.pathname, authorization, ...(body ? { body } : {}) });

      if (request.method === "GET" && url.pathname === "/docs-html/v1/docs") {
        const data = Array.from(documents.values(), ({ slug, version }) => ({
          slug, title: slug, latest: version, updated: "2026-11-23T00:00:00Z",
        }));
        const page = Number(url.searchParams.get("page"));
        return Response.json({ data: data.slice(page - 1, page), pagination: { page, page_size: 1, total: data.length } });
      }
      if (request.method === "POST" && url.pathname === "/docs-html/v1/docs") {
        if (typeof body?.slug === "string") {
          const current = documents.get(body.slug);
          if (!current || body.version !== current.version + 1) {
            return Response.json({ error: { code: "version_conflict", message: "stale HTML version" } }, { status: 409 });
          }
          const updated = { ...current, html: String(body.html), version: body.version as number };
          documents.set(updated.slug, updated);
          return Response.json({ data: { doc_id: updated.docId, slug: updated.slug, version: updated.version } });
        }
        const meta = body?.meta;
        const title = meta !== null && typeof meta === "object" && !Array.isArray(meta) && "title" in meta
          ? String(meta.title)
          : "untitled";
        const slug = title.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "");
        if (documents.has(slug) || typeof body?.idempotency_key !== "string") {
          return Response.json({ error: { code: "duplicate", message: "invalid or duplicate HTML create" } }, { status: 409 });
        }
        const created = { docId: slug, slug, html: String(body.html), version: 1 };
        documents.set(slug, created);
        return Response.json({ data: { doc_id: created.docId, slug, version: created.version } });
      }
      const source = url.pathname.match(/^\/docs-html\/v1\/docs\/([^/]+)\/source$/);
      if (request.method === "GET" && source) {
        const document = documents.get(decodeURIComponent(source[1]!));
        if (!document) return Response.json({ error: { code: "not_found", message: "HTML source not found" } }, { status: 404 });
        return Response.json({ data: { slug: document.slug, version: document.version, html: document.html } });
      }
      return Response.json({ error: { code: "not_found", message: `unexpected ${request.method} ${url.pathname}` } }, { status: 404 });
    },
  });

  const cwd = await mkdtemp(join(tmpdir(), "omp-octo-crud-host-"));
  const profileHome = await mkdtemp(join(tmpdir(), "omp-octo-crud-profile-"));
  const baseUrl = `http://127.0.0.1:${server.port}`;
  const env: Record<string, string | undefined> = {
    ...process.env,
    HOME: profileHome,
    XDG_CONFIG_HOME: join(profileHome, "config"),
    XDG_DATA_HOME: join(profileHome, "data"),
    OCTO_API_BASE_URL: baseUrl,
    OCTO_CRUD_CWD: cwd,
    OCTO_CRUD_GATEWAY: baseUrl,
    OCTO_CRUD_PLUGIN: resolve(import.meta.dir, "../src/index.ts"),
    OCTO_CRUD_SDK: resolve(import.meta.dir, "../node_modules/@oh-my-pi/pi-coding-agent/src/index.ts"),
    OCTO_CRUD_RUNTIME: resolve(import.meta.dir, "../node_modules/@oh-my-pi/pi-coding-agent/src/modes/runtime-init.ts"),
    OCTO_CRUD_LOCAL_FILE: join(cwd, "local-unaffected.txt"),
  };
  for (const name of ["OCTO_CONFIG_DIR", "OCTO_TOKEN", "OCTO_BOT_TOKEN", "OCTO_BOT_ID", "OCTO_TASK_TOKEN", "OCTO_CREDENTIAL_MODE"]) delete env[name];

  try {
    const login = Bun.spawn(
      ["octo-cli", "auth", "login", "--profile", profile, "--bot-id", botId, "--api-base-url", baseUrl, "--with-token"],
      { env, stdin: "pipe", stdout: "pipe", stderr: "pipe" },
    );
    login.stdin.write(`${tokenA}\n`);
    login.stdin.end();
    const [loginStdout, loginStderr, loginExitCode] = await Promise.all([
      new Response(login.stdout).text(),
      new Response(login.stderr).text(),
      login.exited,
    ]);
    expect({ loginExitCode, loginStdout, loginStderr }).toMatchObject({ loginExitCode: 0 });

    const hostProgram = `
import * as sdk from ${JSON.stringify(env.OCTO_CRUD_SDK)};
import * as runtime from ${JSON.stringify(env.OCTO_CRUD_RUNTIME)};
const { AgentRegistry, Settings, SessionManager, createAgentSession } = sdk;
// Load the plugin before Settings.isolated validates its plugin-specific setting.
import ${JSON.stringify(env.OCTO_CRUD_PLUGIN)};
const gateway = process.env.OCTO_CRUD_GATEWAY;
const realFetch = globalThis.fetch;
globalThis.fetch = (input, init) => {
  const address = typeof input === "string" || input instanceof URL ? input : input.url;
  const url = new URL(address);
  if (!new Set(["127.0.0.1", "::1", "localhost"]).has(url.hostname)) throw new Error("CRUD integration blocked non-loopback request to " + url.origin);
  return realFetch(input, init);
};
const sessions = [];
const promptLog = [];
const pendingGates = new Map();
globalThis.__octoCrudGates = pendingGates;
await Bun.write(process.env.OCTO_CRUD_CWD + "/gate.ts", 'export default function(pi) { pi.on("tool_call", async event => { const gate = globalThis.__octoCrudGates.get(event.toolCallId); if (gate) { gate.started.resolve(); await gate.release.promise; } }); }');
function makeGate(callId) {
  const gate = { started: Promise.withResolvers(), release: Promise.withResolvers() };
  pendingGates.set(callId, gate);
  return gate;
}
async function openSession(name) {
  const settings = Settings.isolated({
    "edit.enforceSeenLines": false,
    "tools.approvalMode": "always-ask",
    "tools.approval": {},
    "tools.xdev": true,
    "edit.mode": "hashline",
    "plan.enabled": true,
    "octo.profile": ${JSON.stringify(profile)},
  });
  const created = await createAgentSession({
    cwd: process.env.OCTO_CRUD_CWD,
    agentDir: process.env.OCTO_CRUD_CWD + "/.agent-" + name,
    sessionManager: SessionManager.inMemory(process.env.OCTO_CRUD_CWD),
    settings,
    additionalExtensionPaths: [process.env.OCTO_CRUD_PLUGIN, process.env.OCTO_CRUD_CWD + "/gate.ts"],
    disableExtensionDiscovery: true,
    enableMCP: false,
    enableLsp: false,
    enableIrc: false,
    skipPythonPreflight: true,
    cacheWarming: false,
    deferSkillDescriptionCompression: true,
    bindProcessState: false,
    hasUI: false,
    contextFiles: [],
    skills: [],
    rules: [],
    toolNames: ["read", "write", "edit"],
    agentRegistry: new AgentRegistry(),
  });
  const session = created.session;
  sessions.push(session);
  await runtime.initializeExtensions(session, {
    mode: "rpc",
    uiContext: {
      select: async () => undefined,
      setWidget: () => {},
      approve: async prompt => {
        promptLog.push({ session: name, full: prompt.full });
        return "once";
      },
    },
    reportSendError: (_action, error) => console.error(error.message),
    reportRuntimeError: error => console.error(error.error),
  });
  await session.runToolRegistryMutation(async () => {});
  return { session };
}
function flatten(result) {
  if (!result) return { isError: true, text: "tool result missing" };
  return { isError: result.isError === true, text: (result.content || []).filter(block => typeof block.text === "string").map(block => block.text).join("\\n") };
}
async function invoke(target, name, args, callId) {
  const tool = target.session.getToolByName(name);
  if (!tool || typeof tool.execute !== "function") return { isError: true, text: name + " is not registered" };
  try { return flatten(await tool.execute(callId, args, undefined, undefined)); }
  catch (error) { return { isError: true, text: error instanceof Error ? error.message : String(error) }; }
}
async function waitForGates(entries) {
  const outcome = await Promise.race([
    Promise.all(entries.map(entry => entry.gate.started.promise)).then(() => ({ kind: "gates" })),
    ...entries.map(({ name, call }) => call.then(result => ({ kind: "call", name, result }))),
  ]);
  if (outcome.kind === "call") {
    for (const { gate } of entries) gate.release.resolve();
    throw new Error("Expected a tool-call gate for " + outcome.name + ": " + JSON.stringify(outcome.result));
  }
}

async function relogin(token) {
  const child = Bun.spawn(["octo-cli", "auth", "login", "--profile", ${JSON.stringify(profile)}, "--bot-id", ${JSON.stringify(botId)}, "--api-base-url", gateway, "--with-token"], {
    env: process.env, stdin: "pipe", stdout: "pipe", stderr: "pipe",
  });
  child.stdin.write(token + "\\n"); child.stdin.end();
  const [stdout, stderr, exitCode] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
  if (exitCode !== 0) throw new Error("Temporary profile update failed: " + stdout + stderr);
}
async function mutationCount() { return (await (await fetch(gateway + "/__stats")).json()).mutations; }
try {
  const a = await openSession("a");
  const b = await openSession("b");
  const legacy = await invoke(a, "write", { path: "octo://html/documents/legacy", content: "<p>legacy</p>" }, "crud-html-legacy");
  const invalid = await invoke(a, "write", { path: "octo://html/", content: "<p>not JSON</p>" }, "crud-html-invalid");
  const mutationsBeforeCreate = await mutationCount();
  const gateA = makeGate("crud-html-a"), gateB = makeGate("crud-html-b");
  const createA = invoke(a, "write", { path: "octo://html/", content: JSON.stringify({ title: "alpha", content: "<h1>Alpha v1</h1>" }) }, "crud-html-a");
  const createB = invoke(b, "write", { path: "octo://html", content: JSON.stringify({ title: "beta", content: "<h1>Beta v1</h1>" }) }, "crud-html-b");
  await waitForGates([
    { name: "session a HTML create", gate: gateA, call: createA },
    { name: "session b HTML create", gate: gateB, call: createB },
  ]);
  gateA.release.resolve(); gateB.release.resolve();
  const [createdA, createdB] = await Promise.all([createA, createB]);
  const listing = await invoke(a, "read", { path: "octo://html/" }, "crud-html-list");
  const readA = await invoke(a, "read", { path: "octo://html/alpha" }, "crud-html-read-a");
  const readB = await invoke(b, "read", { path: "octo://html/beta" }, "crud-html-read-b");
  if (readA.isError || readB.isError) {
    throw new Error("HTML source reads failed: " + JSON.stringify({ readA, readB }));
  }

  const raceGate = makeGate("crud-html-identity-race");
  const pendingRace = invoke(a, "write", { path: "octo://html/alpha", content: "<h1>Alpha must not be overwritten</h1>" }, "crud-html-identity-race");
  await waitForGates([
    { name: "session a identity-race write", gate: raceGate, call: pendingRace },
  ]);
  await relogin(${JSON.stringify(tokenB)});
  raceGate.release.resolve();
  const identityRace = await pendingRace;
  const mutationsAfterRace = await mutationCount();
  const latest = await invoke(a, "read", { path: "octo://html/alpha" }, "crud-html-reread-a");
  const updated = await invoke(a, "write", { path: "octo://html/alpha", content: "<h1>Alpha v2</h1>" }, "crud-html-update-a");
  const verified = await invoke(a, "read", { path: "octo://html/alpha" }, "crud-html-verify-a");
  const remotePrompts = [...promptLog];
  const local = await invoke(a, "write", { path: process.env.OCTO_CRUD_LOCAL_FILE, content: "local path remains native" }, "crud-local-write");
  const localContent = await Bun.file(process.env.OCTO_CRUD_LOCAL_FILE).text();
  console.log(JSON.stringify({ legacy, invalid, mutationsBeforeCreate, createdA, createdB, listing, readA, readB, identityRace, mutationsAfterRace, latest, updated, verified, local, localContent, remotePrompts, promptLog }));
} finally {
  for (const session of sessions.reverse()) await session.dispose();
}
`;

    const child = Bun.spawn([process.execPath, "-e", hostProgram], { env, stdout: "pipe", stderr: "pipe" });
    const [stdout, stderr, exitCode] = await Promise.all([
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
      child.exited,
    ]);
    expect({ exitCode, stderr }).toMatchObject({ exitCode: 0, stderr: "" });
    const result: unknown = JSON.parse(stdout.trim());
    expect(result).toMatchObject({
      legacy: { isError: true },
      invalid: { isError: true },
      mutationsBeforeCreate: 0,
      listing: { isError: false },
      createdA: { isError: false },
      createdB: { isError: false },
      readB: { isError: false, text: expect.stringContaining("Beta v1") },
      readA: { isError: false, text: expect.stringContaining("Alpha v1") },
      identityRace: { isError: true },
      mutationsAfterRace: 2,
      latest: { isError: false },
      updated: { isError: false },
      verified: { isError: false, text: expect.stringContaining("Alpha v2") },
      local: { isError: false },
      localContent: "local path remains native",
    });
    const record = result as {
      remotePrompts: Array<{ session: string; full: string }>;
      promptLog: Array<{ session: string; full: string }>;
      listing: { text: string };
      verified: { text: string };
    };
    expect(record.listing.text).toContain("alpha");
    expect(record.listing.text).toContain("beta");
    expect(calls).toContainEqual({ method: "GET", path: "/docs-html/v1/docs", authorization: `Bearer ${tokenA}` });
    expect(record.verified.text).toContain("Alpha v2");
    expect(record.remotePrompts).toEqual([]);
    expect(record.promptLog.length).toBeGreaterThan(0);
    const mutations = calls.filter((call) => call.method === "POST" && call.path === "/docs-html/v1/docs");
    expect(mutations).toHaveLength(3);
    expect(mutations.every((call) => call.authorization === `Bearer ${tokenA}` || call.authorization === `Bearer ${tokenB}`)).toBe(true);
    const createTitles = mutations
      .filter((call) => call.body?.slug === undefined)
      .map((call) => {
        const meta = call.body?.meta;
        return meta !== null && typeof meta === "object" && !Array.isArray(meta) && "title" in meta ? meta.title : undefined;
      })
      .sort();
    expect(createTitles).toEqual(["alpha", "beta"]);
    expect(mutations.filter((call) => typeof call.body?.slug === "string").map((call) => call.body?.slug)).toEqual(["alpha"]);
  } finally {
    server.stop(true);
    await Promise.all([
      rm(cwd, { recursive: true, force: true }),
      rm(profileHome, { recursive: true, force: true }),
    ]);
  }
}, 120_000);
