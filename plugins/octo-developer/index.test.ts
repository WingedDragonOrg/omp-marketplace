import { expect, test } from "bun:test";

// The entry point is intentionally loaded dynamically while this test-first
// slice has no production module yet. A missing file must fail the capability
// assertion, not abort the suite with an uncaught module-resolution error.
const INDEX_ENTRY = ["./src", "index"].join("/");
const HEAD_SHA = "a".repeat(40);

type UnknownRecord = Record<string, unknown>;
type SchemaNode = UnknownRecord & {
  optional?: () => SchemaNode;
  nullable?: () => SchemaNode;
};
type ToolDefinition = UnknownRecord & {
  name: string;
  execute?: (...args: readonly unknown[]) => Promise<unknown> | unknown;
};

async function loadIndexModule(): Promise<UnknownRecord> {
  try {
    return (await import(INDEX_ENTRY)) as UnknownRecord;
  } catch {
    return {};
  }
}

function schema(kind: string, fields: UnknownRecord = {}): SchemaNode {
  const node: SchemaNode = {
    kind,
    ...fields,
    optional: () => schema("optional", { inner: node }),
    nullable: () => schema("nullable", { inner: node }),
  };
  return node;
}

const zod = {
  object(shape: UnknownRecord): SchemaNode {
    return schema("object", { shape });
  },
  enum(values: readonly string[]): SchemaNode {
    return schema("enum", { values });
  },
  string(): SchemaNode {
    return schema("string");
  },
  boolean(): SchemaNode {
    return schema("boolean");
  },
  number(): SchemaNode {
    return schema("number");
  },
  unknown(): SchemaNode {
    return schema("unknown");
  },
  array(inner: SchemaNode): SchemaNode {
    return schema("array", { inner });
  },
  record(inner: SchemaNode): SchemaNode {
    return schema("record", { inner });
  },
  optional(inner: SchemaNode): SchemaNode {
    return schema("optional", { inner });
  },
  nullable(inner: SchemaNode): SchemaNode {
    return schema("nullable", { inner });
  },
};

function githubResponse(args: readonly string[]): string {
  if (args.includes("view")) {
    return JSON.stringify({
      number: 887,
      headRefOid: HEAD_SHA,
      url: "https://github.com/Mininglamp-OSS/octo-server/pull/887",
      state: "OPEN",
      mergeable: "MERGEABLE",
      mergeStateStatus: "CLEAN",
      reviewDecision: "APPROVED",
      statusCheckRollup: [{ context: "ci/test", state: "SUCCESS", detailsUrl: "https://ci/887" }],
    });
  }
  if (args.includes("graphql")) {
    return JSON.stringify({
      data: {
        repository: {
          pullRequest: {
            reviewThreads: {
              nodes: [
                {
                  id: "thread-1",
                  path: "src/review.ts",
                  line: 42,
                  isResolved: true,
                  comments: { nodes: [] },
                },
              ],
              pageInfo: { hasNextPage: false, endCursor: null },
            },
          },
        },
      },
    });
  }
  const request = args.find(argument => argument.includes("repos/")) ?? "";
  if (request.includes("/pulls/887/reviews")) {
    return JSON.stringify([
      {
        id: 1,
        user: { login: "alice" },
        state: "APPROVED",
        commit_id: HEAD_SHA,
        body: "formal approval from alice",
        submitted_at: "2026-09-11T00:01:00Z",
        html_url: "https://github.com/Mininglamp-OSS/octo-server/pull/887#review-1",
      },
      {
        id: 2,
        user: { login: "bob" },
        state: "APPROVED",
        commit_id: HEAD_SHA,
        body: "formal approval from bob",
        submitted_at: "2026-09-11T00:02:00Z",
        html_url: "https://github.com/Mininglamp-OSS/octo-server/pull/887#review-2",
      },
    ]);
  }
  if (request.includes("/issues/887/comments")) {
    return JSON.stringify([
      {
        id: 3,
        user: { login: "dana" },
        body: "ordinary PR comment",
        created_at: "2026-09-11T00:03:00Z",
        updated_at: "2026-09-11T00:03:00Z",
        html_url: "https://github.com/Mininglamp-OSS/octo-server/issues/887#issuecomment-3",
      },
    ]);
  }
  if (request.includes("/pulls/887/comments")) {
    return JSON.stringify([
      {
        id: 4,
        user: { login: "erin" },
        body: "inline review comment",
        created_at: "2026-09-11T00:04:00Z",
        updated_at: "2026-09-11T00:04:00Z",
        html_url: "https://github.com/Mininglamp-OSS/octo-server/pull/887#discussion_r4",
        path: "src/review.ts",
        line: 42,
      },
    ]);
  }
  return JSON.stringify([]);
}

function detailsOf(result: unknown): UnknownRecord {
  expect(result).toBeDefined();
  expect(typeof result).toBe("object");
  const details = (result as UnknownRecord).details;
  expect(typeof details).toBe("object");
  return details as UnknownRecord;
}

async function executeTool(
  tool: ToolDefinition,
  params: UnknownRecord,
  context: UnknownRecord,
): Promise<unknown> {
  expect(typeof tool.execute, "octo_pr must expose a callable execute boundary").toBe("function");
  return tool.execute?.("test-call", params, new AbortController().signal, undefined, context);
}
type Deferred<T> = {
  promise: Promise<T>;
  resolve(value: T): void;
};

function deferred<T>(): Deferred<T> {
  let resolvePromise!: (value: T) => void;
  const promise = new Promise<T>(resolve => {
    resolvePromise = resolve;
  });
  return { promise, resolve: resolvePromise };
}

async function createLifecycleHarness() {
  const module = await loadIndexModule();
  const extension = module.default;
  const tools: ToolDefinition[] = [];
  const handlers = new Map<string, Array<(event: unknown, context: unknown) => unknown>>();
  const sessions = new Map<
    string,
    { entries: Array<{ customType: string; data: UnknownRecord }>; notifications: UnknownRecord[] }
  >();
  const sessionData = (sessionId: string) => {
    let saved = sessions.get(sessionId);
    if (!saved) {
      saved = { entries: [], notifications: [] };
      sessions.set(sessionId, saved);
    }
    return saved;
  };
  let activeSessionId = "session-a";
  let pendingView:
    | { started: Deferred<void>; response: Deferred<UnknownRecord> }
    | undefined;
  let viewCalls = 0;
  const timers: Array<{ callback: () => unknown; delayMs: number; active: boolean }> = [];
  const host = new Proxy(
    {
      zod,
      registerTool(definition: ToolDefinition): void {
        tools.push(definition);
      },
      async exec(_command: string, args: readonly string[]): Promise<UnknownRecord> {
        if (args.includes("view")) {
          viewCalls += 1;
          if (pendingView) {
            const delayed = pendingView;
            pendingView = undefined;
            delayed.started.resolve(undefined);
            return delayed.response.promise;
          }
        }
        return { code: 0, stdout: githubResponse(args), stderr: "", killed: false };
      },
      appendEntry(customType: string, data: UnknownRecord): void {
        sessionData(activeSessionId).entries.push({ customType, data });
      },
      sendMessage(message: UnknownRecord): void {
        sessionData(activeSessionId).notifications.push(message);
      },
      on(event: string, handler: (event: unknown, context: unknown) => unknown): void {
        const registered = handlers.get(event) ?? [];
        registered.push(handler);
        handlers.set(event, registered);
      },
    } as UnknownRecord,
    {
      get(target, property, receiver) {
        if (property in target) return Reflect.get(target, property, receiver);
        const noop = (): undefined => undefined;
        Reflect.set(target, property, noop);
        return noop;
      },
    },
  );
  (extension as (pi: UnknownRecord) => void)(host);
  const tool = tools.find(candidate => candidate.name === "octo_pr")!;
  const context = {
    cwd: "/tmp/octo-developer-test",
    hasUI: false,
    sessionManager: {
      getSessionId: () => activeSessionId,
      getCwd: () => "/tmp/octo-developer-test",
      getBranch: () =>
        sessionData(activeSessionId).entries.map(entry => ({
          type: "custom",
          customType: entry.customType,
          data: entry.data,
        })),
    },
    setInterval(callback: () => unknown, delayMs: number): UnknownRecord {
      const timer = { callback, delayMs, active: true };
      timers.push(timer);
      return timer;
    },
    setTimeout(callback: () => unknown, delayMs: number): UnknownRecord {
      const timer = { callback, delayMs, active: true };
      timers.push(timer);
      return timer;
    },
    clearTimer(timer: UnknownRecord): void {
      timer.active = false;
    },
    ui: { notify: () => undefined },
  } as UnknownRecord;

  return {
    tool,
    context,
    sessionData,
    activeSessionId: () => activeSessionId,
    async dispatch(event: string): Promise<void> {
      for (const handler of handlers.get(event) ?? []) await handler({}, context);
    },
    async switchTo(sessionId: string): Promise<void> {
      await this.dispatch("session_before_switch");
      activeSessionId = sessionId;
      await this.dispatch("session_switch");
    },
    deferNextView(): { started: Promise<void>; resolve(response: UnknownRecord): void } {
      const started = deferred<void>();
      const response = deferred<UnknownRecord>();
      pendingView = { started, response };
      return { started: started.promise, resolve: response.resolve };
    },
    viewCalls: () => viewCalls,
    activeTimers: () => timers.filter(timer => timer.active),
  };
}

test("fresh status while paused is explicitly unverified and does not resume polling", async () => {
  const harness = await createLifecycleHarness();
  await executeTool(harness.tool, { action: "watch", pr: "887" }, harness.context);
  const priorViewCalls = harness.viewCalls();
  const priorEntries = harness.sessionData("session-a").entries.length;

  await harness.dispatch("session_shutdown");
  const fresh = detailsOf(
    await executeTool(harness.tool, { action: "status", fresh: true }, harness.context),
  );

  expect(fresh).toMatchObject({
    status: "error",
    ready: false,
    watching: false,
    sessionId: "session-a",
    freshness: "unverified",
  });
  expect(fresh.error).toMatch(/not verified|paused/i);
  expect(harness.viewCalls()).toBe(priorViewCalls);
  expect(harness.activeTimers()).toHaveLength(0);

  await harness.dispatch("session_start");

  expect(harness.viewCalls()).toBeGreaterThan(priorViewCalls);
  expect(harness.activeTimers()).toHaveLength(1);
  expect(harness.sessionData("session-a").entries).toHaveLength(priorEntries);
  expect(harness.sessionData("session-a").notifications).toHaveLength(0);
});

test("an in-flight fresh query interrupted by session switching is unverified and isolated", async () => {
  const harness = await createLifecycleHarness();
  await executeTool(harness.tool, { action: "watch", pr: "887" }, harness.context);
  const priorEntries = harness.sessionData("session-a").entries.length;
  const delayed = harness.deferNextView();
  const freshPromise = executeTool(
    harness.tool,
    { action: "status", fresh: true },
    harness.context,
  );
  await delayed.started;

  await harness.switchTo("session-b");
  delayed.resolve({ code: 0, stdout: githubResponse(["view"]), stderr: "", killed: false });
  const fresh = detailsOf(await freshPromise);

  expect(fresh).toMatchObject({
    status: "error",
    ready: false,
    watching: false,
    sessionId: "session-a",
    freshness: "unverified",
  });
  expect(fresh.error).toMatch(/session changed|paused|not verified/i);
  expect(harness.sessionData("session-a").entries).toHaveLength(priorEntries);
  expect(harness.sessionData("session-b").entries).toHaveLength(0);
  expect(harness.sessionData("session-a").notifications).toHaveLength(0);
  expect(harness.sessionData("session-b").notifications).toHaveLength(0);

  const callsWhileSwitched = harness.viewCalls();
  expect(harness.activeTimers()).toHaveLength(0);
  await harness.switchTo("session-a");

  expect(harness.viewCalls()).toBeGreaterThan(callsWhileSwitched);
  expect(harness.activeTimers()).toHaveLength(1);
  expect(harness.sessionData("session-a").entries).toHaveLength(priorEntries);
  expect(harness.sessionData("session-a").notifications).toHaveLength(0);
});

test("a session round trip cannot make an old fresh query look current", async () => {
  const harness = await createLifecycleHarness();
  await executeTool(harness.tool, { action: "watch", pr: "887" }, harness.context);
  const initialEntries = harness.sessionData("session-a").entries.length;
  const oldQuery = harness.deferNextView();
  const freshPromise = executeTool(
    harness.tool,
    { action: "status", fresh: true },
    harness.context,
  );
  await oldQuery.started;

  await harness.switchTo("session-b");
  const resumedQuery = harness.deferNextView();
  const returnToOriginalSession = harness.switchTo("session-a");
  await resumedQuery.started;

  oldQuery.resolve({
    code: 0,
    stdout: githubResponse(["view"]).replace(HEAD_SHA, "b".repeat(40)),
    stderr: "",
    killed: false,
  });
  const fresh = detailsOf(await freshPromise);

  expect(fresh).toMatchObject({
    status: "error",
    ready: false,
    watching: true,
    sessionId: "session-a",
    headSha: HEAD_SHA,
    freshness: "unverified",
  });
  expect(harness.sessionData("session-a").entries).toHaveLength(initialEntries);
  expect(harness.sessionData("session-b").entries).toHaveLength(0);
  expect(harness.activeTimers()).toHaveLength(0);

  resumedQuery.resolve({ code: 0, stdout: githubResponse(["view"]), stderr: "", killed: false });
  await returnToOriginalSession;

  expect(harness.activeTimers()).toHaveLength(1);
  expect(harness.sessionData("session-a").entries).toHaveLength(initialEntries);
  expect(harness.sessionData("session-a").notifications).toHaveLength(0);
});

test("an interrupted initial watch is discarded across A-B-A without affecting its replacement", async () => {
  const harness = await createLifecycleHarness();
  const oldQuery = harness.deferNextView();
  const oldWatch = executeTool(
    harness.tool,
    { action: "watch", pr: "887" },
    harness.context,
  );
  await oldQuery.started;

  await harness.switchTo("session-b");
  await harness.switchTo("session-a");
  expect(harness.activeTimers()).toHaveLength(0);
  expect(harness.sessionData("session-a").entries).toHaveLength(0);

  const replacementQuery = harness.deferNextView();
  const replacementWatch = executeTool(
    harness.tool,
    { action: "watch", pr: "887" },
    harness.context,
  );
  await replacementQuery.started;
  oldQuery.resolve({
    code: 0,
    stdout: githubResponse(["view"]).replace(HEAD_SHA, "b".repeat(40)),
    stderr: "",
    killed: false,
  });

  expect(detailsOf(await oldWatch)).toMatchObject({
    status: "error",
    ready: false,
    sessionId: "session-a",
  });
  expect(harness.activeTimers()).toHaveLength(0);
  expect(harness.sessionData("session-a").entries).toHaveLength(0);

  replacementQuery.resolve({ code: 0, stdout: githubResponse(["view"]), stderr: "", killed: false });
  expect(detailsOf(await replacementWatch)).toMatchObject({
    status: "ready",
    ready: true,
    watching: true,
    sessionId: "session-a",
  });
  expect(harness.activeTimers()).toHaveLength(1);
  expect(harness.sessionData("session-a").entries).toHaveLength(1);
});

test("shutdown cancels an unconfirmed initial watch without restoring it", async () => {
  const harness = await createLifecycleHarness();
  const delayed = harness.deferNextView();
  const watchPromise = executeTool(
    harness.tool,
    { action: "watch", pr: "887" },
    harness.context,
  );
  await delayed.started;

  await harness.dispatch("session_shutdown");
  expect(harness.activeTimers()).toHaveLength(0);
  delayed.resolve({ code: 0, stdout: githubResponse(["view"]), stderr: "", killed: false });
  expect(detailsOf(await watchPromise)).toMatchObject({
    status: "error",
    ready: false,
    sessionId: "session-a",
  });
  const callsAfterShutdown = harness.viewCalls();
  await harness.dispatch("session_start");

  expect(harness.viewCalls()).toBe(callsAfterShutdown);
  expect(harness.activeTimers()).toHaveLength(0);
  expect(harness.sessionData("session-a").entries).toHaveLength(0);
});

test("a session switch during the first watch query leaves no restorable watch or false cancellation", async () => {
  const harness = await createLifecycleHarness();
  const delayed = harness.deferNextView();
  const watchPromise = executeTool(
    harness.tool,
    { action: "watch", pr: "887" },
    harness.context,
  );
  await delayed.started;
  expect(harness.sessionData("session-a").entries).toHaveLength(0);

  await harness.switchTo("session-b");
  delayed.resolve({ code: 0, stdout: githubResponse(["view"]), stderr: "", killed: false });
  const watch = detailsOf(await watchPromise);
  expect(watch).toMatchObject({ status: "error", ready: false, sessionId: "session-a" });
  expect(harness.sessionData("session-a").entries).toHaveLength(0);
  expect(harness.sessionData("session-b").entries).toHaveLength(0);
  expect(harness.sessionData("session-a").notifications).toHaveLength(0);
  expect(harness.sessionData("session-b").notifications).toHaveLength(0);

  const callsAfterFailedStart = harness.viewCalls();
  await harness.switchTo("session-a");
  expect(harness.viewCalls()).toBe(callsAfterFailedStart);

  const cancelled = await executeTool(harness.tool, { action: "cancel" }, harness.context);
  expect((cancelled as UnknownRecord).isError).toBe(true);
  expect(detailsOf(cancelled)).toMatchObject({ status: "error", cancelled: false, sessionId: "session-a" });
  expect(harness.sessionData("session-a").entries).toHaveLength(0);
});

test("registered octo_pr actions expose session state and recover from a query timeout", async () => {
  const module = await loadIndexModule();
  const extension = module.default;
  const tools: ToolDefinition[] = [];
  let executionKilled = false;
  let commentBody = "ordinary PR comment";
  const updates: UnknownRecord[] = [];
  const persistedEntries: Array<{ customType: string; data: UnknownRecord }> = [];
  const notifications: string[] = [];
  const host = new Proxy(
    {
      zod,
      registerTool(definition: ToolDefinition): void {
        tools.push(definition);
      },
      async exec(_command: string, args: readonly string[]): Promise<UnknownRecord> {
        if (executionKilled) return { code: -1, stdout: "", stderr: "", killed: true };
        return { code: 0, stdout: githubResponse(args).replace("ordinary PR comment", commentBody), stderr: "", killed: false };
      },
      appendEntry(customType: string, data: UnknownRecord): void {
        persistedEntries.push({ customType, data });
      },
      sendMessage(message: UnknownRecord): void {
        updates.push(message);
      },
      on(): void {
        // Lifecycle registration is driven by the real host in production.
      },
    } as UnknownRecord,
    {
      get(target, property, receiver) {
        if (property in target) return Reflect.get(target, property, receiver);
        const noop = (): undefined => undefined;
        Reflect.set(target, property, noop);
        return noop;
      },
    },
  );

  (extension as (pi: UnknownRecord) => void)(host);
  const tool = tools.find(candidate => candidate.name === "octo_pr");
  expect(tool, "the extension must register the octo_pr tool").toBeDefined();

  const timers: UnknownRecord[] = [];
  const sessionId = "index-test-session";
  const context = {
    cwd: "/tmp/octo-developer-test",
    hasUI: false,
    sessionManager: {
      getSessionId: () => sessionId,
      getCwd: () => "/tmp/octo-developer-test",
    },
    setInterval(callback: () => unknown, delayMs: number): UnknownRecord {
      const timer = { callback, delayMs, active: true };
      timers.push(timer);
      return timer;
    },
    setTimeout(callback: () => unknown, delayMs: number): UnknownRecord {
      const timer = { callback, delayMs, active: true };
      timers.push(timer);
      return timer;
    },
    clearTimer(timer: UnknownRecord): void {
      timer.active = false;
    },
    ui: {
      notify(message: string): void {
        notifications.push(message);
      },
    },
  } as UnknownRecord;

  const watchResult = await executeTool(tool!, { action: "watch" }, context);
  const watched = detailsOf(watchResult);
  expect(watched).toMatchObject({
    status: "ready",
    ready: true,
    headSha: HEAD_SHA,
    watching: true,
    pr: "https://github.com/Mininglamp-OSS/octo-server/pull/887",
  });
  expect((watched.approvals as readonly UnknownRecord[]).map(item => item.author)).toEqual(["alice", "bob"]);
  expect((watched.issueComments as readonly UnknownRecord[])[0]?.body).toBe("ordinary PR comment");
  expect((watched.reviewComments as readonly UnknownRecord[])[0]?.body).toBe("inline review comment");
  const content = (watchResult as UnknownRecord).content as readonly UnknownRecord[];
  const serialized = JSON.parse(String(content[0]?.text)) as UnknownRecord;
  expect(serialized).toMatchObject({
    status: "ready",
    headSha: HEAD_SHA,
    pr: "https://github.com/Mininglamp-OSS/octo-server/pull/887",
    issueComments: [{ body: "ordinary PR comment" }],
    reviewComments: [{ body: "inline review comment" }],
  });
  const savedEvidence = persistedEntries.find(
    entry => entry.customType === "com.wingeddragon.octo-pr.watch" && typeof entry.data.lastFingerprint === "string",
  );
  expect(savedEvidence?.data.ref).toBe("https://github.com/Mininglamp-OSS/octo-server/pull/887");
  expect(savedEvidence?.data.headSha).toBe(HEAD_SHA);
  const cached = detailsOf(await executeTool(tool!, { action: "status" }, context));
  expect(cached).toMatchObject({ status: "ready", ready: true, headSha: HEAD_SHA, watching: true });

  executionKilled = true;
  const timedOut = detailsOf(await executeTool(tool!, { action: "status", fresh: true }, context));
  expect(timedOut).toMatchObject({ status: "error", ready: false, watching: true });
  expect(timedOut.error).toMatch(/gh pr view.*timed out/i);
  expect(detailsOf(await executeTool(tool!, { action: "status" }, context)).error).toBe(timedOut.error);

  executionKilled = false;
  const recovered = detailsOf(await executeTool(tool!, { action: "status", fresh: true }, context));
  expect(recovered).toMatchObject({ status: "ready", ready: true, headSha: HEAD_SHA });
  expect(recovered.error).toBeUndefined();
  expect(updates).toEqual([]);

  commentBody = "new review discussion";
  const activeTimer = timers.find(timer => timer.active === true);
  await (activeTimer!.callback as () => Promise<void>)();
  expect(updates).toHaveLength(1);
  expect((updates[0]?.details as UnknownRecord).issueComments).toMatchObject([{ body: commentBody }]);

  const cancelled = detailsOf(await executeTool(tool!, { action: "cancel" }, context));
  expect(cancelled).toMatchObject({ status: "cancelled", ready: false, watching: false, cancelled: true });
  expect(persistedEntries.at(-1)?.data).toMatchObject({
    action: "cancel",
    ref: "https://github.com/Mininglamp-OSS/octo-server/pull/887",
  });
  expect(timers.every(timer => timer.active === false)).toBe(true);

  const afterCancel = detailsOf(await executeTool(tool!, { action: "status" }, context));
  expect(afterCancel).toMatchObject({ status: "cancelled", watching: false, cancelled: true });
  expect(notifications).toEqual([]);
});
 
