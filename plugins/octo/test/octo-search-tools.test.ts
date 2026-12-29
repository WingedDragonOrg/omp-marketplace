import { setImmediate as nextTurn } from "node:timers/promises";
import { expect, test } from "bun:test";
import type { ToolSession } from "@oh-my-pi/pi-coding-agent/tools";
import { loadThemeSync } from "@oh-my-pi/pi-tui/theme/loader";
import { toolRenderers, type ToolRenderResult } from "@oh-my-pi/pi-tui/tools";
import { OctoCliError } from "../src/backend.ts";
import { imCandidate, imContext } from "../src/im-search.ts";

import {
  assertOctoSearchReadBinding,
  clearOctoSearchBindingsForManager,
  bodyFromReadResult,
  classifyOctoSearchPath,
  createJudgeRequest,
  createOctoSearchExecutor,
  extractRequiredSearchTerms,
  normalizeOctoResourceIdentity,
  octoSearchFallbackError,
  type SearchDependencies,
} from "../src/octo-search-tools.ts";

const cwd = process.cwd();

function searchDependencies(): SearchDependencies {
  const session = { cwd, settings: {} } as unknown as ToolSession;
  const manager = {};
  const signal = new AbortController().signal;
  return {
    session,
    manager,
    selectProfile: () => ({ explicitProfile: false }),
    beginOperation: () => ({
      binding: { manager, session, generation: 1, callId: "unit-search" } as never,
      signal,
      assertCurrent: async () => {},
      release: () => {},
    }),
    withProfile: async (_profile, execute) => execute(),
  };
}

test("classifies only the supported Octo collection roots", async () => {
  expect(await classifyOctoSearchPath("octo://docs/", cwd)).toEqual({
    kind: "supported",
    scope: { kind: "docs", explicitProfile: false },
  });
  expect(await classifyOctoSearchPath("octo://loop/workspaces/11111111-1111-4111-8111-111111111111", cwd)).toEqual({
    kind: "supported",
    scope: { kind: "loop", workspaceId: "11111111-1111-4111-8111-111111111111", explicitProfile: false },
  });
  expect(await classifyOctoSearchPath("octo://drive/spaces/space-42?profile=work", cwd)).toEqual({
    kind: "supported",
    scope: { kind: "drive", spaceId: "space-42", profile: "work", explicitProfile: true },
  });
  expect(await classifyOctoSearchPath("octo://drive/spaces/shared%3A42/folders/18446744073709551615/?profile=work", cwd)).toEqual({
    kind: "supported",
    scope: { kind: "drive", spaceId: "shared:42", folderId: "18446744073709551615", profile: "work", explicitProfile: true },
  });
});

test("rejects unsupported collections while preserving native mixed single-resource paths", async () => {
  for (const path of [
    "octo://drive/spaces/space-42/folders/folder-7",
    "octo://drive/spaces/space-42/folders/18446744073709551616",
    "octo://drive/spaces/space-42/folders/7/files",
    "octo://drive/spaces/space-42/folders//7",
    "octo://drive/spaces//folders/",
    "octo://drive/spaces/space-42/folders/7;local://notes",
    "octo://drive/spaces/space-42/folders/7?profile=a&profile=b",
    "octo://loop/workspaces/current",
    "octo://docs/nested/collection",
    "octo://unrecognized/resource",
    "octo://docs;local://notes",
    "local://notes;octo://docs",
  ]) {
    expect((await classifyOctoSearchPath(path, cwd)).kind).toBe("unsupported");
  }
  expect((await classifyOctoSearchPath("octo://docs/document-7", cwd)).kind).toBe("other");
  expect((await classifyOctoSearchPath("octo://docs/document-7;local://notes", cwd)).kind).toBe("other");
  expect((await classifyOctoSearchPath(JSON.stringify(["local://notes", "octo://docs/document-7"]), cwd)).kind).toBe("other");
  expect((await classifyOctoSearchPath(JSON.stringify(["octo://docs/document-7", "local-file"]), cwd)).kind).toBe("other");
  expect((await classifyOctoSearchPath(JSON.stringify(["octo://docs", "local-file"]), cwd)).kind).toBe("unsupported");
  expect(await octoSearchFallbackError({}, "grep", { path: "octo://unrecognized/resource" }, cwd)).toContain("blocked");
  expect((await classifyOctoSearchPath("local://notes", cwd)).kind).toBe("other");
});

test("normalizes read aliases to one stable resource identity", () => {
  expect(normalizeOctoResourceIdentity("octo://docs/doc-7:12-15?profile=work")).toBe("docs:doc-7");
  expect(normalizeOctoResourceIdentity("octo://drive/files/18446744073709551615?profile=work")).toBe("drive:18446744073709551615");
  expect(normalizeOctoResourceIdentity("octo://drive/files/18446744073709551615/content:12-15?profile=work")).toBe("drive:18446744073709551615");
  expect(normalizeOctoResourceIdentity("octo://loop/workspaces/11111111-1111-4111-8111-111111111111/tasks/22222222-2222-4222-8222-222222222222?profile=work"))
    .toBe("loop:11111111-1111-4111-8111-111111111111:22222222-2222-4222-8222-222222222222");
  const task = "octo://loop/workspaces/11111111-1111-4111-8111-111111111111/tasks/22222222-2222-4222-8222-222222222222";
  const first = `${task}/comments/33333333-3333-4333-8333-333333333333`;
  const other = `${task}/comments/44444444-4444-4444-8444-444444444444`;
  expect(normalizeOctoResourceIdentity(first)).not.toBe(normalizeOctoResourceIdentity(task));
  expect(normalizeOctoResourceIdentity(first)).not.toBe(normalizeOctoResourceIdentity(other));
  expect(normalizeOctoResourceIdentity("octo://html/standalone?profile=work")).toBe("html:standalone");
});
test("excludes truncated source lines from grep and find bodies", () => {
  const candidate = { uri: "octo://docs/doc-7" } as never;
  const columnLimited = bodyFromReadResult({
    content: [{ type: "text", text: "verified\ncut line\nverified again" }],
    details: {
      totalLines: 3,
      displayContent: { text: "verified\ncut line\nverified again", startLine: 1, lineNumbers: [1, 2, 3] },
      meta: { limits: { columnTruncated: { maxColumn: 10, lines: { first: 2, last: 2 } } } },
    },
  }, candidate, { kind: "docs", explicitProfile: false });
  expect(columnLimited?.text).toBe("verified\n\nverified again");
  expect(columnLimited?.segments.map(segment => segment.lineNumbers)).toEqual([[1], [3]]);
  expect(columnLimited?.complete).toBe(false);

  const partialLine = bodyFromReadResult({
    content: [{ type: "text", text: "a partial prefix…" }],
    details: {
      totalLines: 1,
      displayContent: { text: "a partial prefix…", startLine: 1, lineNumbers: [1] },
      truncation: { truncated: true, firstLineExceedsLimit: true },
    },
  }, candidate, { kind: "docs", explicitProfile: false });
  expect(partialLine?.text).toBe("");
  expect(partialLine?.segments).toEqual([]);
  expect(partialLine?.complete).toBe(false);
});

test("extracts conservative necessary literals across regex structure", () => {
  expect(extractRequiredSearchTerms("alpha\\s+beta|gamma")).toEqual(["alpha", "beta", "gamma"]);
  expect(extractRequiredSearchTerms("a+b")).toEqual(["a", "b"]);
  expect(extractRequiredSearchTerms("alpha{2}beta")).toEqual(["alpha", "beta"]);
  expect(extractRequiredSearchTerms("(?:\\d+|\\w+)error")).toEqual(["error"]);
  expect(() => extractRequiredSearchTerms("(?:foo|\\d+)")).toThrow();
  expect(extractRequiredSearchTerms("(?:foo|\\d+)error")).toEqual(["error"]);
  expect(extractRequiredSearchTerms("prefix(?:foo|\\d+)")).toEqual(["prefix"]);
  expect(() => extractRequiredSearchTerms("foo|\\d+")).toThrow();
  expect(extractRequiredSearchTerms("foo|bar")).toEqual(["foo", "bar"]);
  expect(extractRequiredSearchTerms("(?:foo|bar)")).toEqual(["foo", "bar"]);
});

test("recalls complete numbered identifiers only for literal alternatives", () => {
  expect(extractRequiredSearchTerms("OCTO-(1859|1885|1890|1877)")).toEqual([
    "OCTO-1859", "OCTO-1885", "OCTO-1890", "OCTO-1877",
  ]);
  expect(extractRequiredSearchTerms("dev2-007")).toEqual(["dev2-007"]);
  for (const pattern of ["^(?:AB-1|AB-2)$", "\\bAB-(?:1|2)\\b", "\\A(AB-(1|2))\\z", "AB-1|AB-2"]) {
    expect(extractRequiredSearchTerms(pattern)).toEqual(["AB-1", "AB-2"]);
  }
  expect(extractRequiredSearchTerms("AB-(1|2)?")).toEqual(["AB"]);
  expect(extractRequiredSearchTerms("AB-(1|\\d+)")).toEqual(["AB"]);
});

test("refuses regex forms whose necessary search terms cannot be proven", () => {
  for (const pattern of ["\\d+", "\\1error", "\\Qerror\\E", "\\x65rror", "(?=error)issue", "(?x)error"]) {
    expect(() => extractRequiredSearchTerms(pattern)).toThrow();
  }
});
test("each find judge question names exactly one candidate key", () => {
  const request = createJudgeRequest("the requested topic", [
    { key: "c000", text: "positive candidate body" },
    { key: "c001", text: "negative candidate body" },
  ]);
  expect(request.questions.c000?.instructions).toContain('state.candidates["c000"]');
  expect(request.questions.c000?.instructions).not.toContain('state.candidates["c001"]');
  expect(request.questions.c001?.instructions).toContain('state.candidates["c001"]');
  expect(request.questions.c001?.instructions).not.toContain('state.candidates["c000"]');
  expect(request.questions.c000?.instructions).toContain("state.query");
});

test("native executor preserves non-Octo and single-resource fallback but rejects mixed scopes", async () => {
  const deps = searchDependencies();
  const tool = {};
  const calls: unknown[][] = [];
  const original = function (this: object, ...args: unknown[]) {
    expect(this).toBe(tool);
    calls.push(args);
    return { native: true };
  };
  const execute = createOctoSearchExecutor("grep", tool, original, deps);

  const localArgs = ["call-local", { path: "local://notes", pattern: "note" }];
  expect(await execute.call(tool, ...localArgs)).toEqual({ native: true });
  const resourceArgs = ["call-resource", { path: "octo://docs/doc-7", pattern: "note" }];
  expect(await execute.call(tool, ...resourceArgs)).toEqual({ native: true });
  expect(calls).toEqual([localArgs, resourceArgs]);

  const mixed = await execute.call(tool, "call-mixed", { path: "local://notes;octo://docs", pattern: "note" }) as { isError?: boolean };
  expect(mixed.isError).toBe(true);
  expect(calls).toHaveLength(2);
});

test("empty semantic queries and unindexable regexes fail before backend work", async () => {
  const deps = searchDependencies();
  const findTool = {};
  const grepTool = {};
  let nativeCalls = 0;
  const original = () => { nativeCalls++; return { native: true }; };
  const find = createOctoSearchExecutor("find", findTool, original, deps);
  const grep = createOctoSearchExecutor("grep", grepTool, original, deps);

  const emptyFind = await find.call(findTool, "find-empty", {
    path: "octo://docs", query: "  ", grep_keywords: [],
  }) as { isError?: boolean };
  const unindexableGrep = await grep.call(grepTool, "grep-unindexable", {
    path: "octo://docs", pattern: "\\d+",
  }) as { isError?: boolean };
  expect(emptyFind.isError).toBe(true);
  expect(unindexableGrep.isError).toBe(true);
  expect(nativeCalls).toBe(0);
});
test("invalid native regex syntax is rejected before Octo search", async () => {
  let backendCalls = 0;
  const deps: SearchDependencies = {
    ...searchDependencies(),
    searchCandidates: async () => {
      backendCalls++;
      return { candidates: [], warnings: [], assertCurrent: async () => {} };
    },
  };
  const tool = {};
  const execute = createOctoSearchExecutor("grep", tool, () => ({ native: true }), deps);

  expect(extractRequiredSearchTerms("foo{2,1}")).toEqual(["foo"]);
  for (const pattern of ["foo(", "foo{2,1}", "(?i)foo"]) {
    const output = await execute.call(tool, `invalid-${pattern}`, {
      path: "octo://docs",
      pattern,
    }) as { isError?: boolean };
    expect(output.isError).toBe(true);
  }
  expect(backendCalls).toBe(0);
});
test("Octo grep accepts gitignore and preserves native file details for matches", async () => {
  let searchCalls = 0;
  const body = "before\nneedle in body\nafter\n";
  const deps: SearchDependencies = {
    ...searchDependencies(),
    searchCandidates: async () => {
      searchCalls++;
      return {
        candidates: [{ uri: "octo://docs/doc-7" }] as never,
        warnings: [],
        assertCurrent: async () => {},
      };
    },
    readCandidate: async () => ({
      content: [{ type: "text", text: body }],
      details: {
        totalLines: 3,
        displayContent: { text: body, startLine: 1, lineNumbers: [1, 2, 3] },
      },
    }),
  };
  const tool = {};
  const execute = createOctoSearchExecutor("grep", tool, () => ({ native: true }), deps);
  const outputs = [];
  for (const gitignore of [true, false, undefined]) {
    const params = {
      path: "octo://docs",
      pattern: "needle",
      ...(gitignore === undefined ? {} : { gitignore }),
    };
    outputs.push(await execute.call(tool, `gitignore-${String(gitignore)}`, params) as {
      isError?: boolean;
      content?: Array<{ type: string; text?: string }>;
      details?: {
        candidates?: number;
        read?: number;
        matchingResources?: number;
        matches?: number;
        skip?: number;
        truncated?: boolean;
        files?: unknown[];
        fileMatches?: unknown[];
        matchesByFile?: unknown[];
      };
    });
  }

  expect(searchCalls).toBe(3);
  for (const output of outputs) {
    expect(output.isError).not.toBe(true);
    expect(output.details).toMatchObject({
      candidates: 1,
      read: 1,
      matchingResources: 1,
      matches: 1,
      skip: 0,
      truncated: false,
      files: ["octo://docs/doc-7"],
      fileMatches: [{ path: "octo://docs/doc-7", count: 1 }],
      matchesByFile: [{
        uri: "octo://docs/doc-7",
        contentUri: "octo://docs/doc-7",
        matches: [{ lineNumber: 2, line: "needle in body" }],
      }],
    });
    expect(output.content?.map(block => block.text ?? "").join("\n")).toContain("needle in body");
    expect(output.content?.map(block => block.text ?? "").join("\n")).toContain("octo://docs/doc-7");
  }
});

test("Octo grep reports partial body coverage and preserves verified matches and boundaries", async () => {
  const run = async (pattern: string, text: string, totalLines: number) => {
    const lineCount = text.split("\n").length - Number(text.endsWith("\n"));
    const base = searchDependencies();
    const deps: SearchDependencies = {
      ...base,
      searchCandidates: async () => ({
        candidates: [{ uri: "octo://docs/doc-7" }] as never,
        warnings: [],
        assertCurrent: async () => {},
      }),
      readCandidate: async () => ({
        content: [{ type: "text", text }],
        details: {
          totalLines,
          displayContent: {
            text,
            startLine: 1,
            lineNumbers: Array.from({ length: lineCount }, (_, index) => index + 1),
          },
        },
      }),
    };
    const tool = {};
    const execute = createOctoSearchExecutor("grep", tool, () => ({ native: true }), deps);
    return await execute.call(tool, `boundary-${pattern}`, {
      path: "octo://docs",
      pattern,
    }) as { details?: { files?: unknown[]; warnings?: string[]; truncated?: boolean } };
  };

  const fullText = await run("foo\\nbar\\z", "foo\nbar\n", 2);
  expect(fullText.details?.files).toEqual([]);

  const truncatedText = await run("bar\\n\\z", "foo\nbar\n", 3);
  expect(truncatedText.details?.files).toEqual([]);
  expect(truncatedText.details?.warnings?.some(warning => warning.includes("边界"))).toBe(true);

  expect((await run("needle", "foo\nbar\n", 3)).details).toMatchObject({ files: [], truncated: true });
  expect((await run("bar", "foo\nbar\n", 3)).details).toMatchObject({ files: ["octo://docs/doc-7"], truncated: true });
  expect((await run("needle", "foo\nbar\n", 2)).details).toMatchObject({ files: [], truncated: false });
});

test("Octo candidate reads fail closed instead of falling back to a raw read tool", async () => {
  const base = searchDependencies();
  let rawReadCalls = 0;
  const session = {
    ...base.session,
    getToolByName: () => ({
      execute: async () => {
        rawReadCalls++;
        return {
          content: [{ type: "text", text: "unauthorized candidate body" }],
          details: { displayContent: { text: "unauthorized candidate body", startLine: 1, lineNumbers: [1] } },
        };
      },
    }),
  } as unknown as ToolSession;
  const deps: SearchDependencies = {
    ...base,
    session,
    searchCandidates: async () => ({
      candidates: [{ uri: "octo://docs/doc-7" }] as never,
      warnings: [],
      assertCurrent: async () => {},
    }),
  };
  const tool = {};
  const execute = createOctoSearchExecutor("grep", tool, () => ({ native: true }), deps);
  const output = await execute.call(tool, "refuse-raw-read", {
    path: "octo://docs",
    pattern: "unauthorized",
  }) as { details?: { files?: unknown[]; read?: number } };

  expect(rawReadCalls).toBe(0);
  expect(output.details?.files).toEqual([]);
  expect(output.details?.read).toBe(0);
});
test("denied candidate reads never initialize or send content to the find judge", async () => {
  const base = searchDependencies();
  let judgeRegistryReads = 0;
  const session = Object.defineProperty({ ...base.session }, "modelRegistry", {
    get() {
      judgeRegistryReads++;
      return undefined;
    },
  }) as unknown as ToolSession;
  const deps: SearchDependencies = {
    ...base,
    session,
    searchCandidates: async () => ({
      candidates: [{ uri: "octo://docs/doc-7" }] as never,
      warnings: [],
      assertCurrent: async () => {},
    }),
    readCandidate: async () => ({
      isError: true,
      content: [{ type: "text", text: "read denied" }],
      details: { displayContent: { text: "private candidate body", startLine: 1, lineNumbers: [1] } },
    }),
  };
  const tool = {};
  const execute = createOctoSearchExecutor("find", tool, () => ({ native: true }), deps);
  const output = await execute.call(tool, "find-denied-read", {
    path: "octo://docs",
    query: "the requested topic",
    grep_keywords: [],
  }) as { details?: { read?: number; judged?: number; hits?: unknown[] } };

  expect(judgeRegistryReads).toBe(0);
  expect(output.details?.read).toBe(0);
  expect(output.details?.judged).toBe(0);
  expect(output.details?.hits).toEqual([]);
});
test("judges Drive folders from live node metadata without presenting body or line evidence", async () => {
  const base = searchDependencies();
  const readPaths: string[] = [];
  const judgeCandidates: Record<string, string>[] = [];
  const deps: SearchDependencies = {
    ...base,
    searchCandidates: async () => ({
      candidates: [
        {
          uri: "octo://drive/files/101",
          title: "Index title only",
          excerpt: "INDEX_ONLY_MUST_NOT_REACH_JUDGE",
          excerptSource: "index",
          type: "folder",
          contentAvailability: "metadata-only",
        },
        {
          uri: "octo://drive/files/102",
          title: "Index title only",
          excerpt: "INDEX_ONLY_MUST_NOT_REACH_JUDGE",
          excerptSource: "index",
          type: "folder",
          contentAvailability: "metadata-only",
        },
      ] as never,
      warnings: [],
      assertCurrent: async () => {},
    }),
    readCandidate: async readPath => {
      readPaths.push(readPath);
      const id = /files\/(\d+)/.exec(readPath)?.[1] ?? "";
      const metadata = JSON.stringify({
        file_id: id,
        name: id === "101" ? "FOLDER_MATCH" : "UNRELATED_FOLDER",
        space_id: "space-a",
        parent_id: "0",
        type: "folder",
      });
      return {
        content: [{ type: "text", text: metadata }],
        details: { displayContent: { text: metadata, startLine: 1, lineNumbers: [1] } },
      };
    },
    createFindJudge: () => ({
      judge: async (request: ReturnType<typeof createJudgeRequest>) => {
        judgeCandidates.push({ ...request.state.candidates });
        const answers = Object.fromEntries(Object.entries(request.state.candidates).map(([key, text]) => [
          key,
          { type: "noul", noul: text.includes("FOLDER_MATCH") ? 0.9 : 0.1 },
        ]));
        return { answers };
      },
    }) as never,
  };
  const tool = {};
  const execute = createOctoSearchExecutor("find", tool, () => ({ native: true }), deps);
  const output = await execute.call(tool, "find-drive-folder-metadata", {
    path: "octo://drive/spaces/space-a",
    query: "Find the folder about matching records",
    grep_keywords: [],
  }) as {
    content?: Array<{ text?: string }>;
    details?: {
      read?: number;
      metadataRead?: number;
      judged?: number;
      unjudged?: number;
      hits?: Array<Record<string, unknown>>;
    };
  };
  const evidence = Object.values(judgeCandidates[0] ?? {}).join("\n");

  expect(readPaths).toEqual(["octo://drive/files/101", "octo://drive/files/102"]);
  expect(evidence).toContain("Drive 节点元数据");
  expect(evidence).toContain("FOLDER_MATCH");
  expect(evidence).not.toContain("INDEX_ONLY_MUST_NOT_REACH_JUDGE");
  expect(output.details?.read).toBe(0);
  expect(output.details?.metadataRead).toBe(2);
  expect(output.details?.judged).toBe(2);
  expect(output.details?.unjudged).toBe(0);
  expect(output.details?.hits).toHaveLength(1);
  expect(output.details?.hits?.[0]).toMatchObject({
    uri: "octo://drive/files/101",
    evidenceSource: "drive-node-metadata",
    fullTextRead: false,
  });
  expect(output.details?.hits?.[0]).not.toHaveProperty("lineNumber");
  expect(output.content?.[0]?.text).toContain("Drive 节点元数据，非正文");
});

test("falls back from non-text Drive content to node metadata but never around permission denial", async () => {
  const base = searchDependencies();
  const readPaths: string[] = [];
  const deps: SearchDependencies = {
    ...base,
    searchCandidates: async () => ({
      candidates: [
        {
          uri: "octo://drive/files/201",
          contentUri: "octo://drive/files/201/content",
          type: "blob",
          contentAvailability: "content-addressable",
        },
        {
          uri: "octo://drive/files/202",
          contentUri: "octo://drive/files/202/content",
          type: "blob",
          contentAvailability: "content-addressable",
        },
      ] as never,
      warnings: [],
      assertCurrent: async () => {},
    }),
    readCandidate: async readPath => {
      readPaths.push(readPath);
      if (readPath === "octo://drive/files/201/content") {
        return { isError: true, content: [{ type: "text", text: "Drive blob is not a supported text resource" }] };
      }
      if (readPath === "octo://drive/files/202/content") {
        return { isError: true, content: [{ type: "text", text: "permission denied" }] };
      }
      if (readPath === "octo://drive/files/201") {
        const metadata = JSON.stringify({
          file_id: "201",
          name: "BINARY_MATCH",
          space_id: "space-a",
          parent_id: "0",
          type: "blob",
        });
        return {
          content: [{ type: "text", text: metadata }],
          details: { displayContent: { text: metadata, startLine: 1, lineNumbers: [1] } },
        };
      }
      throw new Error(`Unexpected candidate read: ${readPath}`);
    },
    createFindJudge: () => ({
      judge: async (request: ReturnType<typeof createJudgeRequest>) => ({
        answers: Object.fromEntries(Object.entries(request.state.candidates).map(([key, text]) => [
          key,
          { type: "noul", noul: text.includes("BINARY_MATCH") ? 0.9 : 0.1 },
        ])),
      }),
    }) as never,
  };
  const tool = {};
  const execute = createOctoSearchExecutor("find", tool, () => ({ native: true }), deps);
  const output = await execute.call(tool, "find-drive-binary-metadata", {
    path: "octo://drive/spaces/space-a",
    query: "Find the binary record",
    grep_keywords: [],
  }) as {
    details?: {
      read?: number;
      metadataRead?: number;
      judged?: number;
      unjudged?: number;
      hits?: Array<Record<string, unknown>>;
      warnings?: string[];
    };
  };

  expect(readPaths).toEqual([
    "octo://drive/files/201/content",
    "octo://drive/files/202/content",
    "octo://drive/files/201",
  ]);
  expect(output.details?.read).toBe(0);
  expect(output.details?.metadataRead).toBe(1);
  expect(output.details?.judged).toBe(1);
  expect(output.details?.unjudged).toBe(1);
  expect(output.details?.hits?.[0]).toMatchObject({
    uri: "octo://drive/files/201",
    evidenceSource: "drive-node-metadata",
    fullTextRead: false,
  });
  expect(output.details?.warnings?.join("\n").toLowerCase()).toContain("permission denied");
});

test("delegates mixed single-resource paths to native grep but rejects mixed collections", async () => {
  const base = searchDependencies();
  const nativeCalls: unknown[][] = [];
  let searchCalls = 0;
  let operationStarts = 0;
  const nativeResult = { content: [{ type: "text", text: "native grep result" }] };
  const singleResourceParams = {
    path: JSON.stringify(["octo://docs/document-7", "local-file"]),
    pattern: "needle",
  };
  const tool = {};
  const original = async (...args: unknown[]) => {
    nativeCalls.push(args);
    return nativeResult;
  };
  const execute = createOctoSearchExecutor("grep", tool, original, {
    ...base,
    beginOperation: (toolCallId, signal) => {
      operationStarts++;
      return base.beginOperation(toolCallId, signal);
    },
    searchCandidates: async () => {
      searchCalls++;
      return { candidates: [], warnings: [], assertCurrent: async () => {} };
    },
  });

  const nativeOutput = await execute.call(tool, "native-mixed", singleResourceParams);
  expect(nativeOutput).toBe(nativeResult);
  expect(nativeCalls).toHaveLength(1);
  expect(nativeCalls[0]?.[0]).toBe("native-mixed");
  expect(nativeCalls[0]?.[1]).toBe(singleResourceParams);
  expect(operationStarts).toBe(0);
  expect(searchCalls).toBe(0);

  const rejected = await execute.call(tool, "collection-mixed", {
    path: JSON.stringify(["octo://docs", "local-file"]),
    pattern: "needle",
  }) as { isError?: boolean };
  expect(rejected.isError).toBe(true);
  expect(nativeCalls).toHaveLength(1);
  expect(operationStarts).toBe(0);
  expect(searchCalls).toBe(0);
});

test("single document find judges all text rather than pruning by keywords", async () => {
  const pages = ["a".repeat(4100), "semantic evidence near the end"];
  const seen: string[] = [];
  const paths: string[] = [];
  const deps: SearchDependencies = {
    ...searchDependencies(),
    pinDocumentSearch: async () => async () => {},
    readCandidate: async path => {
      paths.push(path);
      const second = path.includes(":2-");
      const text = pages[second ? 1 : 0]!;
      return {
        content: [{ type: "text", text }],
        details: {
          totalLines: 2,
          displayContent: { text, startLine: second ? 2 : 1, lineNumbers: [second ? 2 : 1] },
          ...(!second ? { truncation: { truncated: true } } : {}),
        },
      };
    },
    createFindJudge: () => ({
      judge: async (request: { state: { candidates: Record<string, string> } }) => {
        seen.push(...Object.values(request.state.candidates));
        return { answers: Object.fromEntries(Object.entries(request.state.candidates).map(([key, text]) =>
          [key, { type: "noul", noul: text.includes("semantic evidence") ? 0.9 : 0.1 }])) };
      },
    }) as never,
  };
  const tool = {};
  const execute = createOctoSearchExecutor("find", tool, () => { throw new Error("unexpected native search"); }, deps);
  const found = await execute.call(tool, "document-find", {
    path: "octo://docs/doc-7", query: "related concept", grep_keywords: ["absent"],
  }) as { details: { coverage: string; hits: unknown[]; judged: number } };
  expect(paths).toEqual(["octo://docs/doc-7", "octo://docs/doc-7:2-"]);
  expect(seen.join("")).toBe(pages.join(""));
  expect(found.details.coverage).toBe("complete");
  expect(found.details.hits).toHaveLength(1);
  expect(found.details.judged).toBe(3);
});

test("single document find reports unjudged content and rejects unrelated text", async () => {
  let answer = true;
  const deps: SearchDependencies = {
    ...searchDependencies(),
    pinDocumentSearch: async () => async () => {},
    readCandidate: async () => ({
      content: [{ type: "text", text: "unrelated text" }],
      details: { totalLines: 1, displayContent: { text: "unrelated text", startLine: 1, lineNumbers: [1] } },
    }),
    createFindJudge: () => ({
      judge: async () => ({ answers: answer ? { c0: { type: "noul", noul: 0.1 } } : {} }),
    }) as never,
  };
  const tool = {};
  const execute = createOctoSearchExecutor("find", tool, () => ({}), deps);
  const params = { path: "octo://docs/doc-8", query: "a different subject", grep_keywords: [] };
  const negative = await execute.call(tool, "document-negative", params) as { details: { coverage: string; hits: unknown[] } };
  expect(negative.details.coverage).toBe("complete");
  expect(negative.details.hits).toEqual([]);
  answer = false;
  const incomplete = await execute.call(tool, "document-unanswered", params) as { details: { coverage: string; hits: unknown[] } };
  expect(incomplete.details.coverage).toBe("partial");
  expect(incomplete.details.hits).toEqual([]);
});

test("IM scopes cannot widen through invalid channels, profile changes or mixed paths", async () => {
  for (const path of ["octo://im/groups", "octo://im/threads/t/messages", "octo://im/users//messages",
    "octo://im/threads/g____--profile/messages", "octo://im/groups/g/messages/1e5",
    "octo://im/users/a/messages?profile=x&profile=y", "octo://im/;local://notes"]) {
    expect((await classifyOctoSearchPath(path, cwd)).kind).toBe("unsupported");
  }
  expect(await classifyOctoSearchPath("octo://im/users/alice/messages?profile=work", cwd)).toMatchObject({
    kind: "supported", scope: { kind: "im", channel: { channel_type: 1, channel_id: "alice" }, profile: "work" },
  });
  const deps = searchDependencies();
  const tool = {};
  const grep = createOctoSearchExecutor("grep", tool, () => ({ native: true }), deps);
  let reads = 0;
  deps.readCandidate = async () => { reads++; };
  deps.searchCandidates = async () => ({
    candidates: [{ uri: "octo://im/users/alice/messages/7?profile=other" }] as never,
    warnings: [], assertCurrent: async () => {},
  });
  expect((await grep.call(tool, "profile", { path: "octo://im/", pattern: "release" })).isError).toBe(true);
  expect(reads).toBe(0);
});

test("IM grep verifies only the authorized body, not the sender, and treats previews as fragments", async () => {
  const path = "octo://im/users/alice/messages";
  const uri = `${path}/7`;
  const reads: string[] = [];
  const deps = searchDependencies();
  deps.searchCandidates = async () => ({
    candidates: ["alice", "bob"].map(channel_id => imCandidate({
      channel_id, message_id: "7", message_seq: 56, sender_name: "Helper", sent_at: "2026-01-01",
    }, { channel_id, channel_type: 1 })),
    warnings: [], assertCurrent: async () => {},
  });
  deps.readCandidate = async (readPath, _call, _index, _signal, _operation, seq) => {
    reads.push(`${readPath}@${seq}`);
    return { content: [], details: { imPartial: true, totalLines: 1, displayContent: { text: "release", startLine: 1 } } };
  };
  const tool = {};
  const grep = createOctoSearchExecutor("grep", tool, () => ({}), deps);
  const run = (pattern: string) => grep.call(tool, pattern, { path, pattern });
  expect((await run("Helper")).details.files).toEqual([]);
  expect((await run("^release$")).details.files).toEqual([]);
  const match = await run("release");
  expect(match.details).toMatchObject({ files: [uri], truncated: true });
  expect(match.content[0].text).toMatch(/Helper.*2026-01-01/);
  expect(match.content[0].text).toContain("索引预览");
  expect(match.details.matchesByFile[0].matches[0].lineNumber).toBeUndefined();
  expect(reads).toEqual(Array(3).fill(`${uri}@56`));
});

test("denied IM reads never fetch nearby messages or submit search snippets to Judge", async () => {
  const deps = searchDependencies();
  let around = 0;
  let reads = 0;
  deps.searchCandidates = async () => ({
    candidates: [{
      uri: "octo://im/groups/g/messages/7", type: "message", contentAvailability: "content-addressable",
      im: { channel: { channel_id: "g", channel_type: 2 }, messageId: "7", messageSeq: 42, sender: "Helper", sentAt: "2026-01-01" },
    }],
    warnings: [], assertCurrent: async () => {},
    around: async () => { around++; return "private context"; },
  });
  deps.readCandidate = async (_path, _call, _index, _signal, _operation, seq) => {
    if (seq === 42) reads++;
    return { isError: true, content: [], details: { displayContent: { text: "private message" } } };
  };
  const tool = {};
  const find = createOctoSearchExecutor("find", tool, () => ({}), deps);
  const output = await find.call(tool, "find-denied", { path: "octo://im/", query: "release", grep_keywords: [] });
  expect(output.details).toMatchObject({ judged: 0, hits: [] });
  expect(reads).toBe(1);
  expect(around).toBe(0);
});

test("IM context requires the exact anchor and rejects neighboring hits from other conversations", () => {
  const channel = { channel_type: 2, channel_id: "g" } as const;
  const anchor = { channel_id: "g", message_id: "7", message_seq: 0xffffffff };
  const target = imCandidate(anchor, channel).im!;
  expect(target.messageSeq).toBe(0xffffffff);
  expect(imCandidate({ ...anchor, message_seq: 0x100000000 }, channel).im?.messageSeq).toBeUndefined();
  const neighbor = { ...anchor, message_id: "8", snippet: "nearby" };
  expect(imContext({ anchor, after: [neighbor] }, target)).toContain("nearby");
  expect(() => imContext({ anchor: neighbor }, target)).toThrow(/anchor/);
  expect(() => imContext({ anchor, before: [{ ...neighbor, channel_type: 1 }] }, target)).toThrow(/conversation/);
  expect(() => imContext({ anchor, after: [{ ...neighbor, channel_id: "other" }] }, target)).toThrow(/conversation/);
});

function docsPage(count: number) {
  return {
    candidates: Array.from({ length: count }, (_, index) => ({
      uri: `octo://docs/${index}`, type: "doc", contentAvailability: "content-addressable" as const,
    })),
    warnings: [], assertCurrent: async () => {},
  };
}

function verifiedLine(index: number) {
  return { content: [], details: { displayContent: { text: `target ${index}`, startLine: 1 } } };
}

for (const kind of ["grep", "find"] as const) {
  const params = { path: "octo://docs", pattern: "target", query: "target", grep_keywords: [] };
  test(`${kind} bounds concurrent reads and preserves candidate order across streamed pages and final tail`, async () => {
    const deps = searchDependencies();
    let active = 0;
    let peak = 0;
    const reads: number[] = [];
    const judged: [string, string][] = [];
    deps.searchCandidates = async ({ onPage, maxCandidates }) => {
      expect(maxCandidates).toBe(100);
      await onPage!(docsPage(5));
      if (kind === "find") expect(judged[4]).toEqual(["c004", "target 4"]);
      return docsPage(6);
    };
    deps.readCandidate = async (_uri, _call, index) => {
      reads.push(index);
      peak = Math.max(peak, ++active);
      await nextTurn();
      if (index === 0) await nextTurn();
      active--;
      return verifiedLine(index);
    };
    deps.createFindJudge = () => ({
      judge: async ({ state }: { state: { candidates: Record<string, string> } }) => {
        judged.push(...Object.entries(state.candidates));
        return { answers: Object.fromEntries(Object.keys(state.candidates).map(key => [key, { type: "noul", noul: 1 }])) };
      },
    }) as never;
    const execute = createOctoSearchExecutor(kind, {}, () => ({}), deps);
    const { details } = await execute(kind, { ...params, skip: 1 });
    expect(peak).toBe(4);
    expect(reads).toEqual([0, 1, 2, 3, 4, 5]);
    if (kind === "grep") {
      expect(details.files).toEqual(reads.slice(1).map(i => `octo://docs/${i}`));
      expect(details.matchesByFile).toMatchObject(reads.slice(1).map(i => ({ matches: [{ line: `target ${i}` }] })));
    } else {
      expect(judged).toEqual(reads.map(i => [`c00${i}`, `target ${i}`]));
      expect(details.hits).toMatchObject(reads.map(i => ({ uri: `octo://docs/${i}` })));
    }
  });

  test(`${kind} retains verified hits when the next index page times out but fails closed on identity changes`, async () => {
    for (const changed of [false, true]) {
      const deps = searchDependencies();
      const timer = new AbortController();
      deps.timeoutSignal = () => timer.signal;
      deps.searchCandidates = async ({ onPage, signal }) => {
        await onPage!({ ...docsPage(1), assertCurrent: async () => {
          if (changed && timer.signal.aborted) throw new Error("identity changed");
        } });
        timer.abort(new DOMException("deadline", "TimeoutError"));
        throw signal!.reason;
      };
      deps.readCandidate = async () => verifiedLine(0);
      deps.createFindJudge = () => ({ judge: async () => ({ answers: { c000: { type: "noul", noul: 1 } } }) }) as never;
      const execute = createOctoSearchExecutor(kind, {}, () => ({}), deps);
      const output = await execute(kind, params);
      if (changed) {
        expect(output.isError).toBe(true);
        expect(output.content[0].text).toContain("identity changed");
        expect(output.content[0].text).not.toContain("target 0");
      } else {
        expect(output.isError).not.toBe(true);
        expect(output.details).toMatchObject({ timedOut: true, coverage: "partial", read: 1, candidates: 1 });
        expect(output.content[0].text).toContain("target 0");
        expect(output.content[0].text).toContain("未完成");
      }
    }
  });

  test(`${kind} drains started reads on caller cancellation without starting more work`, async () => {
    const deps = searchDependencies();
    const caller = new AbortController();
    const begin = deps.beginOperation;
    let finished = 0;
    let started = 0;
    let atRelease = -1;
    deps.beginOperation = id => ({ ...begin(id), signal: caller.signal, release: () => { atRelease = finished; } });
    deps.searchCandidates = async () => docsPage(7);
    deps.readCandidate = async (_uri, _call, index, signal) => {
      if (++started === 4) caller.abort();
      await nextTurn();
      finished++;
      signal.throwIfAborted();
      return verifiedLine(index);
    };
    const execute = createOctoSearchExecutor(kind, {}, () => ({}), deps);
    const output = await execute(kind, params, caller.signal);
    expect(output.isError).toBe(true);
    expect(output.details).toMatchObject({ cancelled: true, timedOut: false });
    expect(output.details.nextPath).toBeUndefined();
    expect(output.details.hits ?? output.details.files).toBeUndefined();
    expect(started).toBe(4);
    expect(atRelease).toBe(4);
  });
}

test("grep keeps a confirmed sibling when another candidate in the same batch stalls", async () => {
  const deps = searchDependencies();
  const timer = new AbortController();
  deps.timeoutSignal = () => timer.signal;
  const stalled = Promise.withResolvers<void>();
  const reads: number[] = [];
  let bodyReturned = false;
  let validated = 0;
  deps.searchCandidates = async () => ({
    ...docsPage(6),
    assertCurrent: async () => {
      // Allow the first body and its native grep result to pass the pin checks.
      if (bodyReturned && ++validated === 2) setImmediate(stalled.resolve);
    },
  });
  deps.readCandidate = async (_uri, _call, index, signal) => {
    reads.push(index);
    if (index === 0) {
      await nextTurn();
      bodyReturned = true;
      return verifiedLine(index);
    }
    await stalled.promise;
    timer.abort(new DOMException("deadline", "TimeoutError"));
    throw signal.reason;
  };
  const execute = createOctoSearchExecutor("grep", {}, () => ({}), deps);
  const output = await execute("stall", { path: "octo://docs", pattern: "target" });
  expect(reads).toEqual([0, 1, 2, 3]);
  expect(output.details).toMatchObject({
    files: ["octo://docs/0"], read: 1, processed: 1, candidates: 6, timedOut: true, truncated: true,
  });
});

test("wrapped deadline allows verified results only if neither credentials nor cleanup failed", async () => {
  for (const failure of ["timeout", "credentials", "cleanup"]) {
    const deps = searchDependencies();
    const timer = new AbortController();
    deps.timeoutSignal = () => timer.signal;
    deps.readCandidate = async () => verifiedLine(0);
    deps.searchCandidates = async ({ onPage }) => {
      await onPage!(docsPage(1));
      timer.abort(new DOMException("deadline", "TimeoutError"));
      if (failure === "cleanup") {
        throw new OctoCliError("deadline; Temporary credential snapshot cleanup also failed: denied", "rejected", undefined, "AbortError");
      }
      const message = failure === "credentials" ? "identity changed" : "deadline";
      throw new OctoCliError(`${message}; the pinned request was not started.`, "rejected", undefined,
        failure === "credentials" ? "CredentialSnapshotError" : "AbortError");
    };
    const execute = createOctoSearchExecutor("grep", {}, () => ({}), deps);
    const output = await execute("wrapped", { path: "octo://docs", pattern: "target" });
    if (failure === "timeout") {
      expect(output.details).toMatchObject({ files: ["octo://docs/0"], timedOut: true });
    } else {
      expect(output.isError).toBe(true);
      expect(output.content[0].text).toContain(failure === "cleanup" ? "cleanup also failed" : "identity changed");
      expect(output.content[0].text).not.toContain("target 0");
    }
  }
});

test("grep drains verified tail pages once, preserving skip, profile and the original proof", async () => {
  const deps = searchDependencies();
  let current = true;
  let recalls = 0;
  const page = docsPage(47);
  deps.selectProfile = path => ({ explicitProfile: true, profile: new URL(path).searchParams.get("profile")! });
  deps.searchCandidates = async () => {
    recalls++;
    return { ...page, assertCurrent: async () => { if (!current) throw new Error("credentials changed"); } };
  };
  let reads = 0;
  deps.readCandidate = async (_path, _call, index) => { reads++; return verifiedLine(index); };
  const execute = createOctoSearchExecutor("grep", {}, () => ({}), deps);
  const params = { path: "octo://docs/?profile=work", pattern: "target", skip: 3 };
  const first = await execute("first", params);
  const path = first.details.nextPath;
  expect(path).toMatch(/^octo:\/\/docs\/\?resume=[\w-]+&profile=work$/);
  expect(first.content[0].text).toContain(path);
  for (const change of [{ pattern: "other" }, { skip: 1 }, { case: false }, { path: path.replace("docs", "html") }]) {
    expect((await execute("mismatch", { ...params, path, ...change })).isError).toBe(true);
  }
  const claimed = await Promise.all(["second", "raced"].map(id => execute(id, { ...params, path })));
  expect(claimed.filter(r => r.isError)).toHaveLength(1);
  const second = claimed.find(r => !r.isError);
  const third = await execute("third", { ...params, path: second.details.nextPath });
  expect([first, second, third].map(r => r.details.files.length)).toEqual([20, 20, 4]);
  expect([first, second, third].flatMap(r => r.details.files)).toEqual(page.candidates.slice(3).map(c => c.uri + "?profile=work"));
  expect(third.details.nextPath).toBeUndefined();
  expect([recalls, reads]).toEqual([1, 47]);
  const fresh = await execute("fresh", params);
  current = false;
  const invalid = await execute("invalid", { ...params, path: fresh.details.nextPath });
  expect(invalid.isError).toBe(true);
  expect(invalid.details.files ?? invalid.details.nextPath).toBeUndefined();
});

test("grep resumes only interrupted siblings and never emits body text in progress", async () => {
  const deps = searchDependencies();
  const deadline = new AbortController();
  deps.timeoutSignal = () => deadline.signal;
  const completed = Promise.withResolvers<void>();
  const seen: number[] = [];
  let checks = 0;
  let returned = false;
  deps.searchCandidates = async () => ({
    ...docsPage(5), assertCurrent: async () => {
      if (returned && ++checks === 2) setImmediate(completed.resolve);
    },
  });
  deps.readCandidate = async (path, _call, _index, signal) => {
    const n = Number(path.split("/").at(-1));
    seen.push(n);
    if (deadline.signal.aborted) return verifiedLine(n);
    if (n === 2) { await nextTurn(); returned = true; return verifiedLine(n); }
    await completed.promise;
    deadline.abort(new DOMException("deadline", "TimeoutError"));
    throw signal.reason;
  };
  const execute = createOctoSearchExecutor("grep", {}, () => ({}), deps);
  const updates: unknown[] = [];
  const first = await execute("first", { path: "octo://docs", pattern: "target" }, undefined, (u: unknown) => updates.push(u));
  expect(first.details.files).toEqual(["octo://docs/2"]);
  expect(updates.length).toBeGreaterThan(0);
  expect(JSON.stringify(updates)).not.toMatch(/target|octo:\/\//);
  expect(seen.splice(0).sort()).toEqual([0, 1, 2, 3]);
  deps.timeoutSignal = undefined;
  const second = await execute("second", { path: first.details.nextPath, pattern: "target" });
  expect(second.details.files).toEqual([0, 1, 3, 4].map(n => `octo://docs/${n}`));
  // Existing bindings require another identity check, so these reads can start after the fresh one.
  expect(seen.sort()).toEqual([0, 1, 3, 4]);
  expect(second.details.nextPath).toBeUndefined();
});

test("find preserves authorized, unjudged bodies but invalidates them on close or credential change", async () => {
  for (const mode of ["resume", "close", "changed"]) {
    const deps = searchDependencies();
    const timer = new AbortController();
    let current = true;
    let reads = 0;
    let judgments = 0;
    deps.timeoutSignal = () => timer.signal;
    deps.searchCandidates = async () => ({ ...docsPage(2), assertCurrent: async () => {
      if (!current) throw new Error("identity changed");
    } });
    deps.readCandidate = async (_path, _call, index) => { reads++; return verifiedLine(index); };
    deps.createFindJudge = () => ({ judge: async () => {
      if (++judgments === 1) {
        timer.abort(new DOMException("deadline", "TimeoutError"));
        throw timer.signal.reason;
      }
      return { answers: { c000: { type: "noul", noul: 1 }, c001: { type: "noul", noul: 0 } } };
    } }) as never;
    const execute = createOctoSearchExecutor("find", {}, () => ({}), deps);
    const params = { path: "octo://docs", query: "reason", grep_keywords: ["target"] };
    const first = await execute("first", params);
    expect(first.details).toMatchObject({ read: 2, judged: 0, timedOut: true, hits: [] });
    expect(first.details.nextPath).toContain("?resume=");
    deps.timeoutSignal = undefined;
    if (mode === "close") clearOctoSearchBindingsForManager(deps.manager);
    if (mode === "changed") current = false;
    const second = await execute("second", { ...params, path: first.details.nextPath });
    if (mode === "resume") {
      expect(second.details).toMatchObject({ read: 0, judged: 2, hits: [{ uri: "octo://docs/0" }] });
      expect(judgments).toBe(2);
    } else {
      expect(second.isError).toBe(true);
      expect(second.details.nextPath ?? second.details.hits).toBeUndefined();
      expect(judgments).toBe(1);
    }
    expect(reads).toBe(2);
  }
});

test("prefetched comments still require native read and bind only their own URI", async () => {
  const task = "octo://loop/workspaces/11111111-1111-4111-8111-111111111111/tasks/22222222-2222-4222-8222-222222222222";
  const path = `${task}/comments`;
  const uri = `${path}/33333333-3333-4333-8333-333333333333`;
  const deps = searchDependencies();
  deps.searchCandidates = async () => ({
    ...docsPage(0), candidates: [{ uri, type: "comment", commentText: "sensitive target", contentAvailability: "content-addressable" }],
  });
  const supplied: unknown[] = [];
  deps.readCandidate = async (...args) => { supplied.push(args[6]); return { isError: true, content: [] }; };
  let judges = 0;
  deps.createFindJudge = () => { judges++; throw new Error("denied"); };
  for (const kind of ["find", "grep"] as const) {
    const execute = createOctoSearchExecutor(kind, {}, () => ({}), deps);
    const output = await execute(kind, { path, query: "target", pattern: "target", grep_keywords: [] });
    expect(output.details.hits ?? output.details.files).toEqual([]);
    expect(JSON.stringify(output)).not.toContain("sensitive");
  }
  expect(judges).toBe(0);
  expect(supplied).toEqual(Array(2).fill({ uri, content: "sensitive target" }));
  expect(await assertOctoSearchReadBinding(deps.session, deps.manager, 1, uri, undefined)).toBe(true);
  expect(await assertOctoSearchReadBinding(deps.session, deps.manager, 1, task, undefined)).toBe(false);
});

test("find hands off the unprocessed suffix at the candidate budget without replaying recall", async () => {
  const deps = searchDependencies();
  const page = docsPage(103);
  const reads: string[] = [];
  let recalls = 0;
  deps.searchCandidates = async () => { recalls++; return page; };
  deps.readCandidate = async (uri, _callId, index) => { reads.push(uri); return verifiedLine(index); };
  deps.createFindJudge = () => ({
    judge: async ({ questions }: { questions: Record<string, unknown> }) => ({
      answers: Object.fromEntries(Object.keys(questions).map(key => [key, { type: "noul", noul: 1 }])),
    }),
  }) as never;
  const execute = createOctoSearchExecutor("find", {}, () => ({}), deps);
  const params = { path: "octo://docs", query: "target", grep_keywords: [] };
  const first = await execute("one", params);
  expect(first.details.judged).toBe(100);
  const second = await execute("two", { ...params, path: first.details.nextPath });
  expect(second.details.judged).toBe(3);
  expect(second.details.nextPath).toBeUndefined();
  expect([...first.details.hits, ...second.details.hits].map(hit => hit.uri)).toEqual(page.candidates.map(c => c.uri));
  expect(reads).toEqual(page.candidates.map(c => c.uri));
  expect(recalls).toBe(1);
});

test("a deadline before obtaining an identity cannot mint a continuation", async () => {
  const deps = searchDependencies();
  const clock = new AbortController();
  deps.timeoutSignal = () => clock.signal;
  deps.searchCandidates = async ({ signal }) => {
    clock.abort(new DOMException("deadline", "TimeoutError"));
    throw signal!.reason;
  };
  const execute = createOctoSearchExecutor("grep", {}, () => ({}), deps);
  const output = await execute("first", { path: "octo://docs", pattern: "target" });
  expect(output.isError).toBe(true);
  expect(output.details.timedOut).toBe(true);
  expect(output.details.nextPath ?? output.details.files).toBeUndefined();
});

test("find retries only missing, invalid or failed judgments, and only on explicit continuation", async () => {
  const deps = searchDependencies();
  const submitted: string[][] = [];
  let reads = 0;
  deps.searchCandidates = async ({ onPage }) => {
    await onPage!(docsPage(4));
    return docsPage(6);
  };
  deps.readCandidate = async (_path, _call, index) => { reads++; return verifiedLine(index); };
  deps.createFindJudge = () => ({
    judge: async ({ state }: { state: { candidates: Record<string, string> } }) => {
      submitted.push(Object.values(state.candidates));
      if (submitted.length === 1) return { answers: {
        c000: { type: "noul", noul: 1 }, c002: { type: "noul", noul: 0 }, c003: { type: "noul", noul: 5 },
      } };
      if (submitted.length === 2) throw new Error("judge temporarily unavailable");
      return { answers: Object.fromEntries(Object.keys(state.candidates).map(key => [key, { type: "noul", noul: 1 }])) };
    },
  }) as never;
  const execute = createOctoSearchExecutor("find", {}, () => ({}), deps);
  const params = { query: "target", grep_keywords: [], path: "octo://docs" };
  const first = await execute("first", params);
  expect(first.details).toMatchObject({ judged: 2, unanswered: 4, hits: [{ uri: "octo://docs/0" }] });
  expect(first.details.nextPath).toContain("?resume=");
  expect(submitted).toEqual([["target 0", "target 1", "target 2", "target 3"], ["target 4", "target 5"]]);
  const second = await execute("second", { ...params, path: first.details.nextPath });
  expect(submitted.slice(2)).toEqual([["target 1", "target 3", "target 4", "target 5"]]);
  expect(second.details.hits.map((h: { uri: string }) => h.uri)).toEqual([1, 3, 4, 5].map(i => `octo://docs/${i}`));
  expect(second.details.nextPath).toBeUndefined();
  expect(reads).toBe(6);
});

for (const kind of ["grep", "find"] as const) {
  test(`${kind} exposes completed read progress while an earlier sibling is still running`, async () => {
    const deps = searchDependencies();
    const updates: number[] = [];
    const release = Promise.withResolvers<void>();
    let firstFinished = false;
    deps.searchCandidates = async () => docsPage(4);
    deps.readCandidate = async (_path, _call, index) => {
      if (index === 0) {
        await release.promise;
        firstFinished = true;
      }
      return verifiedLine(index);
    };
    deps.createFindJudge = () => ({ judge: async () => ({ answers: {} }) }) as never;
    const execute = createOctoSearchExecutor(kind, {}, () => ({}), deps);
    const params = { query: "target", grep_keywords: [], pattern: "target", path: "octo://docs" };
    const output = await execute(kind, params, undefined, (u: { details: { read: number } }) => {
      if (!firstFinished) updates.push(u.details.read);
      if (u.details.read === 3) release.resolve();
    });
    expect(updates.at(-1)).toBe(3);
    expect(output.details.read).toBe(4);
  });
}

test("real TUI search cards render live counts, explicit continuations, and single-document hits", async () => {
  const theme = loadThemeSync("dark");
  for (const kind of ["grep", "find"] as const) {
    const renderer = toolRenderers[kind]!;
    const render = (value: ToolRenderResult, isPartial: boolean, expanded: boolean) => {
      const opts = { isPartial, expanded };
      const card = renderer.renderResult(value, opts, theme)!;
      return [Bun.stripANSI(card.render(500).join("\n")), JSON.stringify(renderer.describeResult!(value, opts))];
    };
    const deps = searchDependencies();
    deps.pinDocumentSearch = async () => async () => {};
    deps.searchCandidates = async () => docsPage(kind === "find" ? 2 : 21);
    deps.readCandidate = async (_path, _call, index) => verifiedLine(index);
    deps.createFindJudge = () => ({
      judge: async () => ({
        answers: { c000: { type: "noul", noul: 0.9 }, c0: { type: "noul", noul: 0.9 } },
        usage: { input: 100, output: 5, cost: { total: 0.03 } },
      }),
    }) as never;
    const execute = createOctoSearchExecutor(kind, {}, () => ({}), deps);
    const params = { query: "target", grep_keywords: [], pattern: "target", path: "octo://docs" };
    const updates: ToolRenderResult[] = [];
    const first = await execute("first", params, undefined, (u: ToolRenderResult) => updates.push(u));
    for (const text of render(updates.at(-1)!, true, false)) expect(text).toContain("已读");
    for (const expanded of [false, true]) {
      for (const text of render(first, false, expanded)) expect(text).toContain(first.details.nextPath);
    }
    if (kind === "find") {
      expect(first.details.stats).toMatchObject({ requests: 1, unanswered: 1, inputTokens: 100, cost: 0.03 });
      expect(first.details.stats.failures).toEqual([]);
      const docUpdates: ToolRenderResult[] = [];
      const doc = await execute("doc", { ...params, path: "octo://docs/doc-7" }, undefined,
        (u: ToolRenderResult) => docUpdates.push(u));
      for (const text of render(docUpdates.at(-1)!, true, false)) expect(text).toContain("已判断 1");
      for (const text of render(doc, false, true)) expect(text).toContain("doc-7");
      deps.createFindJudge = () => ({ judge: async () => { throw new Error("no answers"); } }) as never;
      const failed = await execute("failed", params);
      for (const text of render(failed, false, false)) expect(text).toContain(failed.details.nextPath);
    }
  }
});
