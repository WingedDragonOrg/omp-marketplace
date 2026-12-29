import { expect, test } from "bun:test";
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

type Identity = "profile-a" | "profile-b" | "task" | "judge" | "unknown";
type SearchCall = {
  domain: "docs" | "loop" | "drive";
  identity: Identity;
  query: string;
  cursor?: string;
  page?: number;
  pageIndex?: number;
  scope?: string;
  spaceId?: string;
  workspaceId?: string;
};
type GatewayStats = {
  searches: number;
  judgments: number;
  enumerations: number;
  docsContentReads: Record<string, number>;
  loopTaskReads: Record<string, number>;
  driveContentReads: Record<string, number>;
  otherUriReads: number;
};



const WORKSPACE_ID = "11111111-1111-4111-8111-111111111111";
const TASK_POSITIVE_ID = "22222222-2222-4222-8222-222222222222";
const TASK_NEGATIVE_ID = "33333333-3333-4333-8333-333333333333";
const PARENT = "44444444-4444-4444-8444-444444444444";
const DIRECT = "55555555-5555-4555-8555-555555555555";
const NESTED = "66666666-6666-4666-8666-666666666666";
const UNRELATED = "77777777-7777-4777-8777-777777777777";
const DRIVE_SPACE_ID = "drive-search-fixture-space";
const DRIVE_POSITIVE_ID = "18446744073709551615";
const DRIVE_NEGATIVE_ID = "18446744073709551614";
const DRIVE_METADATA_POSITIVE_ID = "18446744073709551613";
const DRIVE_METADATA_NEGATIVE_ID = "18446744073709551612";
const DRIVE_METADATA_POSITIVE_NAME = "DriveMetadataMarker product launch validation records";
const DRIVE_METADATA_NEGATIVE_NAME = "DriveMetadataMarker office maintenance archive";
const DRIVE_METADATA_INDEX_EXCERPT = "INDEX_ONLY_EXCERPT_SENTINEL";
const PROFILE_A_TOKEN = "bf_octo_search_profile_a_fixture";
const PROFILE_B_TOKEN = "bf_octo_search_profile_b_fixture";
const TASK_TOKEN = "bf_octo_search_task_fixture";
const JUDGE_TOKEN = "octo-search-deterministic-judge-fixture";
const POSITIVE_REASON = "The product launch was cancelled because the required validation deadline slipped past the release window.";
const NEGATIVE_REASON = "Maintenance moved the launch date; validation passed on time and no cancellation occurred.";
const LONG_LINE = "a".repeat(16_384) + "b";

function paragraph(text: string) {
  return { type: "paragraph", content: [{ type: "text", text }] };
}
function paragraphWithBreaks(lines: string[]) {
  const content: Array<{ type: "hardBreak" } | { type: "text"; text: string }> = [];
  for (const [index, text] of lines.entries()) {
    if (index > 0) content.push({ type: "hardBreak" });
    content.push({ type: "text", text });
  }
  return { type: "paragraph", content };
}

function addCount(map: Map<string, number>, key: string) {
  map.set(key, (map.get(key) ?? 0) + 1);
}

function mapRecord(map: Map<string, number>): Record<string, number> {
  return Object.fromEntries(map);
}

function profileFor(request: Request): Identity {
  const authorization = request.headers.get("authorization") ?? "";
  if (authorization === `Bearer ${PROFILE_A_TOKEN}`) return "profile-a";
  if (authorization === `Bearer ${PROFILE_B_TOKEN}`) return "profile-b";
  if (authorization === `Bearer ${TASK_TOKEN}`) return "task";
  if (authorization === `Bearer ${JUDGE_TOKEN}`) return "judge";
  return "unknown";
}

function docsText(id: string, identity: Identity): string[] | undefined {
  if (id === "d_search_resumed") return [POSITIVE_REASON];
  if (id === "d_search_positive") {
    return [
      `Profile ${identity} launch decision.`,
      POSITIVE_REASON,
      "The note contains the actual decision text.",
    ];
  }
  if (id === "d_search_negative") {
    return [
      `Profile ${identity} launch schedule.`,
      NEGATIVE_REASON,
      "The search index excerpt is not part of this document body.",
      "DOCS_NEGATIVE_OUTSIDE_1",
      "DOCS_NEGATIVE_OUTSIDE_2",
      "DOCS_NEGATIVE_OUTSIDE_3",
      "DOCS_NEGATIVE_OUTSIDE_4",
    ];
  }
  if (id === "d_search_long_line") return [LONG_LINE];
  return undefined;
}

function loopTask(id: string, identity: Identity): Record<string, unknown> | undefined {
  if (id === TASK_POSITIVE_ID) {
    return {
      task_id: TASK_POSITIVE_ID,
      workspace_id: WORKSPACE_ID,
      title: `Profile ${identity} launch decision`,
      description: POSITIVE_REASON,
      status: "done",
      priority: "high",
    };
  }
  if (id === TASK_NEGATIVE_ID) {
    return {
      task_id: TASK_NEGATIVE_ID,
      workspace_id: WORKSPACE_ID,
      title: `Profile ${identity} launch schedule`,
      description: NEGATIVE_REASON,
      status: "todo",
      priority: "medium",
    };
  }
  return undefined;
}

function driveText(id: string): string | undefined {
  if (id === DRIVE_POSITIVE_ID) {
    return [
      "Drive release decision.",
      POSITIVE_REASON,
      "DRIVE_CONTEXT_AFTER_1",
      "DRIVE_CONTEXT_AFTER_2",
      "DRIVE_CONTEXT_AFTER_3",
      "DRIVE_CONTEXT_OUTSIDE",
      "DRIVE_CONTEXT_FAR_1",
      "DRIVE_CONTEXT_FAR_2",
      "DRIVE_CONTEXT_FAR_3",
      "DRIVE_CONTEXT_FAR_4",
      "DRIVE_CONTEXT_FAR_5",
      "DRIVE_CONTEXT_FAR_6",
    ].join("\n");
  }
  if (id === DRIVE_NEGATIVE_ID) {
    return [
      "Drive maintenance schedule.",
      NEGATIVE_REASON,
      "The indexed excerpt is not in this body.",
      "DRIVE_NEGATIVE_OUTSIDE_1",
      "DRIVE_NEGATIVE_OUTSIDE_2",
      "DRIVE_NEGATIVE_OUTSIDE_3",
      "DRIVE_NEGATIVE_OUTSIDE_4",
      "DRIVE_NEGATIVE_OUTSIDE_5",
      "DRIVE_NEGATIVE_OUTSIDE_6",
      "DRIVE_NEGATIVE_OUTSIDE_7",
      "DRIVE_NEGATIVE_OUTSIDE_8",
      "DRIVE_NEGATIVE_OUTSIDE_9",
    ].join("\n");
  }
  return undefined;
}
function driveNodeMetadata(id: string): Record<string, unknown> | undefined {
  if (id === DRIVE_METADATA_POSITIVE_ID) {
    return {
      file_id: id,
      id,
      name: DRIVE_METADATA_POSITIVE_NAME,
      space_id: DRIVE_SPACE_ID,
      parent_id: "0",
      type: "folder",
      mime_type: "application/vnd.octo.folder",
      description: "Product launch validation records",
    };
  }
  if (id === DRIVE_METADATA_NEGATIVE_ID) {
    return {
      file_id: id,
      id,
      name: DRIVE_METADATA_NEGATIVE_NAME,
      space_id: DRIVE_SPACE_ID,
      parent_id: "0",
      type: "folder",
      mime_type: "application/vnd.octo.folder",
      description: "Office maintenance archive",
    };
  }
  if (driveText(id) === undefined) return undefined;
  return {
    file_id: id,
    name: id === DRIVE_POSITIVE_ID ? "Launch decision" : "Maintenance update",
    space_id: DRIVE_SPACE_ID,
    parent_id: id === DRIVE_POSITIVE_ID ? "742" : "0",
    type: "blob",
    mime_type: "text/markdown",
  };
}

function startGateway(group: IntegrationGroup) {
  const searches: SearchCall[] = [];
  const judgePrompts: Array<{ system: string; user: string }> = [];
  const judgeInstructionFailures: string[] = [];
  const unexpected: string[] = [];
  const enumerations: string[] = [];
  const docReads: Array<{ identity: Identity; id: string; kind: "metadata" | "content" }> = [];
  const loopReads: Array<{ identity: Identity; id: string }> = [];
  const driveReads: Array<{ identity: Identity; id: string; kind: "node" | "download" | "content" }> = [];
  const otherUriReads: string[] = [];
  const lists: string[] = [];
  const docsContentCounts = new Map<string, number>();
  const loopTaskCounts = new Map<string, number>();
  const driveContentCounts = new Map<string, number>();
  const cancelStarted = Promise.withResolvers<void>();
  const cancelRelease = Promise.withResolvers<void>();
  const gateway = {
    searches,
    judgeInstructionFailures,
    judgePrompts,
    unexpected,
    enumerations,
    docReads,
    loopReads,
    driveReads,
    otherUriReads,
    lists,
    releaseCancel: () => cancelRelease.resolve(),
  };

  const stats = (): GatewayStats => ({
    searches: searches.length,
    judgments: judgePrompts.length,
    enumerations: enumerations.length,
    docsContentReads: mapRecord(docsContentCounts),
    loopTaskReads: mapRecord(loopTaskCounts),
    driveContentReads: mapRecord(driveContentCounts),
    otherUriReads: otherUriReads.length,
  });

  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(request) {
      const url = new URL(request.url);
      const identity = profileFor(request);

      if (url.pathname === "/__stats") return Response.json(stats());
      if (url.pathname === "/__wait-cancel") {
        await cancelStarted.promise;
        return new Response(null, { status: 204 });
      }
      if (url.pathname === "/__release-cancel" && request.method === "POST") {
        cancelRelease.resolve();
        return new Response(null, { status: 204 });
      }
      if (url.pathname === "/ordinary-uri.md" && request.method === "GET") {
        otherUriReads.push(url.pathname);
        return new Response("REMOTE_URI_SENTINEL_FOR_SEARCH\n", {
          headers: { "content-type": "text/markdown; charset=utf-8" },
        });
      }

      if (url.pathname.endsWith("/chat/completions") && request.method === "POST") {
        const body = await request.json() as {
          model?: string;
          stream?: boolean;
          messages?: Array<{ role?: string; content?: unknown }>;
        };
        const messageText = (message: { content?: unknown }) => {
          if (typeof message.content === "string") return message.content;
          if (Array.isArray(message.content)) {
            return message.content.map(part => {
              if (part && typeof part === "object" && "text" in part && typeof part.text === "string") return part.text;
              return "";
            }).join("\n");
          }
          return "";
        };
        const system = (body.messages ?? []).filter(message => message.role === "system").map(messageText).join("\n");
        const user = (body.messages ?? []).filter(message => message.role === "user").map(messageText).join("\n");
        judgePrompts.push({ system, user });
        if (/judgefailmarker/i.test(`${system}\n${user}`)) {
          return Response.json({ error: { message: "fixture judge unavailable" } }, { status: 400 });
        }

        const candidateBlock = user.match(/<(candidates|passages)>([\s\S]*?)<\/\1>/);
        const candidateContents = candidateBlock?.[2] ?? user;
        const keyMatches = [...candidateContents.matchAll(/(?:^|\n)\s*((?:c\d{3})|(?:p\d{2}))\s*:/g)];
        const stateKeys = keyMatches.map(match => match[1]!);
        const systemKeys = [...system.matchAll(/Question\s+`([^`]+)`:/g)].map(match => match[1]!);
        const candidateKeyByQuestion = new Map<string, string>();
        if (candidateBlock?.[1] === "candidates") {
          const questionHeaders = [...system.matchAll(/Question\s+`([^`]+)`:/g)];
          // OMP emits a Question header only for multi-question prompts.
          if (questionHeaders.length === 0 && stateKeys.length === 1) {
            const key = stateKeys[0]!;
            if (system.includes(`Evaluate only state.candidates[${JSON.stringify(key)}] against state.query.`)) {
              candidateKeyByQuestion.set(key, key);
            }
          }
          for (let index = 0; index < questionHeaders.length; index++) {
            const header = questionHeaders[index]!;
            const questionId = header[1]!;
            const instructionStart = (header.index ?? 0) + header[0].length;
            const instructionEnd = questionHeaders[index + 1]?.index ?? system.length;
            const instruction = system.slice(instructionStart, instructionEnd);
            const references = stateKeys.filter(key => instruction.includes(key));
            if (!/\bcandidate\b/i.test(instruction) || references.length !== 1 || references[0] !== questionId) {
              const message = `question ${questionId} must explicitly identify its corresponding candidate key`;
              judgeInstructionFailures.push(message);
              return Response.json({ error: { message: `fixture judge: ${message}` } }, { status: 400 });
            }
            candidateKeyByQuestion.set(questionId, references[0]!);
          }
          if (candidateKeyByQuestion.size !== stateKeys.length) {
            const message = "each candidate must have one explicitly keyed judge question";
            judgeInstructionFailures.push(message);
            return Response.json({ error: { message: `fixture judge: ${message}` } }, { status: 400 });
          }
        }
        const ids = systemKeys.length > 0 ? systemKeys : stateKeys;
        const sectionFor = (id: string) => {
          const marker = new RegExp(`(?:^|\\n)\\s*${id}\\s*:`);
          const match = marker.exec(candidateContents);
          if (!match) return candidateContents;
          const start = match.index + match[0].length;
          const tail = candidateContents.slice(start);
          const next = tail.search(/\n\s*(?:c\d{3}|p\d{2})\s*:/);
          return tail.slice(0, next < 0 ? tail.length : next);
        };
        const answerFor = (id?: string) => {
          const candidateKey = id ? candidateKeyByQuestion.get(id) ?? id : stateKeys[0];
          const content = candidateKey ? sectionFor(candidateKey) : user;
          const launchReason = /product\s+launch\s+was\s+cancelled\s+because\s+the\s+required\s+validation\s+deadline\s+slipped\s+past\s+the\s+release\s+window/i.test(content);
          const localNameRelevant = /local-search-sentinel\.txt/i.test(content) && /local search sentinel/i.test(user);
          const localBodyRelevant = /LOCAL_SENTINEL_FOR_SEARCH/i.test(content) && /local|sentinel/i.test(user);
          const metadataFolderRelevant = /DriveMetadataMarker product launch validation records/i.test(content);
          return launchReason || localNameRelevant || localBodyRelevant || metadataFolderRelevant ? "yes" : "no";
        };
        const answerText = ids.length <= 1
          ? answerFor(ids[0])
          : ids.map(id => `${id}: ${answerFor(id)}`).join("\n");
        const responseModel = body.model ?? "deterministic";
        const event = (choices: unknown[], usage?: unknown) => ({
          id: "chatcmpl-octo-search-fixture",
          object: "chat.completion.chunk",
          created: 1,
          model: responseModel,
          choices,
          ...(usage ? { usage } : {}),
        });
        if (body.stream !== true) {
          return Response.json({
            id: "chatcmpl-octo-search-fixture",
            object: "chat.completion",
            created: 1,
            model: responseModel,
            choices: [{ index: 0, message: { role: "assistant", content: answerText }, finish_reason: "stop" }],
            usage: { prompt_tokens: 32, completion_tokens: 4, total_tokens: 36 },
          });
        }
        const stream = [
          `data: ${JSON.stringify(event([{ index: 0, delta: { role: "assistant", content: answerText }, finish_reason: null }]))}\n\n`,
          `data: ${JSON.stringify(event([{ index: 0, delta: {}, finish_reason: "stop" }], { prompt_tokens: 32, completion_tokens: 4, total_tokens: 36 }))}\n\n`,
          "data: [DONE]\n\n",
        ].join("");
        return new Response(stream, {
          headers: { "content-type": "text/event-stream; charset=utf-8", "cache-control": "no-cache" },
        });
      }

      if (request.method === "GET" && url.pathname === "/docs-html/v1/docs") {
        lists.push(`html:${identity}`);
        const data = ["standalone-positive", "standalone-negative"].map(slug => ({
          slug, title: POSITIVE_REASON, latest: 1, updated: "2026-11-23T00:00:00Z",
        }));
        return Response.json({ data, pagination: { page: 1, page_size: 50, total: 2 } });
      }
      const source = /^\/docs-html\/v1\/docs\/(standalone-positive|standalone-negative)\/source$/.exec(url.pathname);
      if (request.method === "GET" && source) {
        const slug = source[1]!;
        const html = `<p>${slug.endsWith("positive") ? POSITIVE_REASON : NEGATIVE_REASON}</p>`;
        return Response.json({ data: { slug, version: 1, html } });
      }
      if (request.method === "GET" && url.pathname === "/v1/bot/docs") {
        enumerations.push("docs-list");
        return Response.json({ error: "directory listing is forbidden in search integration" }, { status: 403 });
      }
      if (request.method === "POST" && url.pathname === "/v1/bot/docs/search") {
        const body = await request.json() as Record<string, unknown>;
        const query = String(body.keyword ?? body.q ?? "");
        const cursor = String(body.cursor ?? url.searchParams.get("cursor") ?? "");
        searches.push({ domain: "docs", identity, query, ...(cursor ? { cursor } : {}) });
        if (group === "resume") {
          const doc = (docId: string) => ({ docId, title: docId, docType: "doc" });
          return Response.json(cursor
            ? { total: 3, items: [doc("d_search_positive"), doc("d_search_resumed")] }
            : { total: 3, items: [doc("d_search_positive")], nextCursor: "docs-next" });
        }
        if (identity === "task") {
          return Response.json({ error: { code: "credential_mode_restricted", message: "task credentials do not permit Docs search" } }, { status: 403 });
        }
        if (query.includes("cancelholdmarker")) {
          cancelStarted.resolve();
          await cancelRelease.promise;
        }
        if (query.includes("paginationgapmarker") && cursor === "docs-next") {
          return Response.json({ error: { code: "fixture_unavailable", message: "second Docs page failed" } }, { status: 503 });
        }
        if (query.trim().toLowerCase() === "a") {
          return Response.json({
            total: 1,
            items: [{ docId: "d_search_long_line", title: "Long-line truncation fixture", docType: "doc", excerpt: "long line candidate" }],
          });
        }
        const items = query.includes("readfailmarker")
          ? [{ docId: "d_search_denied", title: "Read failure candidate", docType: "doc", excerpt: "readfailmarker appears only in the indexed excerpt; NEVER_RETURN_AS_MATCH" }]
          : cursor
            ? [{ docId: "d_search_positive", title: "Launch decision", docType: "doc", excerpt: "duplicate candidate from the next cursor page" }]
            : [
              { docId: "d_search_positive", title: "Launch decision", docType: "doc", excerpt: "indexed excerpt: release window" },
              { docId: "d_search_negative", title: "Maintenance update", docType: "doc", excerpt: "indexed excerpt: release window, but the body does not match" },
            ];
        return Response.json({ total: query.includes("readfailmarker") ? 1 : 3, items, ...(cursor ? {} : { nextCursor: "docs-next" }) });
      }
      const docMetadata = url.pathname.match(/^\/v1\/bot\/docs\/(d_[a-z_]+)$/);
      if (request.method === "GET" && docMetadata) {
        const id = docMetadata[1]!;
        docReads.push({ identity, id, kind: "metadata" });
        if (id === "d_search_denied") {
          return Response.json({ error: { code: "permission_denied", message: "fixture document read denied" } }, { status: 403 });
        }
        if (!docsText(id, identity)) return Response.json({ error: "unknown fixture document" }, { status: 404 });
        return Response.json({ docId: id, docType: "doc", title: id, role: "reader" });
      }
      const docContent = url.pathname.match(/^\/v1\/bot\/docs\/(d_[a-z_]+)\/content$/);
      if (request.method === "GET" && docContent) {
        const id = docContent[1]!;
        docReads.push({ identity, id, kind: "content" });
        addCount(docsContentCounts, `${identity}:${id}`);
        const lines = docsText(id, identity);
        if (!lines) return Response.json({ error: "unknown fixture document" }, { status: 404 });
        const content = id === "d_search_positive"
          ? [
            paragraph(lines[0]!),
            paragraphWithBreaks([
              "DOCS_CONTEXT_BEFORE_OUTSIDE",
              "DOCS_CONTEXT_BEFORE",
              lines[1]!,
              "DOCS_CONTEXT_AFTER_1",
              "DOCS_CONTEXT_AFTER_2",
              "DOCS_CONTEXT_AFTER_3",
              "DOCS_CONTEXT_AFTER_OUTSIDE",
            ]),
            paragraph(lines[2]!),
            paragraph("DOCS_CONTEXT_FINAL_OUTSIDE"),
          ]
          : lines.map(paragraph);
        return Response.json({
          docId: id,
          doc: { type: "doc", content },
          schemaVersion: 1,
          baseVersion: "v1",
        });
      }

      if (request.method === "GET" && url.pathname === "/fleet/api/v1/workspaces") {
        return Response.json({
          data: [{ workspace_id: WORKSPACE_ID, name: "Search fixture workspace", slug: "search-fixture", description: "Loopback test workspace", context: null, settings: {}, repos: [], issue_prefix: "SEARCH", avatar_url: null, created_at: "2026-11-11T00:00:00Z", updated_at: "2026-11-11T00:00:00Z" }],
          pagination: { page: 1, page_size: 20, total: 1 },
        });
      }
      if (request.method === "GET" && url.pathname === "/fleet/api/v1/tasks") {
        enumerations.push("loop-task-list");
        return Response.json({ error: "task enumeration is forbidden in search integration" }, { status: 403 });
      }
      if (request.method === "GET" && url.pathname === "/fleet/api/v1/tasks/_search") {
        const query = url.searchParams.get("q") ?? "";
        const page = Number(url.searchParams.get("page") ?? "1");
        const pageSize = Number(url.searchParams.get("page_size") ?? url.searchParams.get("pageSize") ?? "20");
        const workspaceId = request.headers.get("x-workspace-id") ?? url.searchParams.get("workspace_id") ?? url.searchParams.get("workspaceId") ?? "";
        searches.push({ domain: "loop", identity, query, page, workspaceId });
        if (identity !== "profile-a" && identity !== "profile-b" && identity !== "task") {
          return Response.json({ error: { code: "unauthorized", message: "fixture requires an Octo identity" } }, { status: 401 });
        }
        if (workspaceId.toLowerCase() !== WORKSPACE_ID.toLowerCase()) {
          return Response.json({ error: "wrong workspace scope" }, { status: 403 });
        }
        if (page > 1 && query.includes("loopfailmarker")) {
          return Response.json({ error: { code: "fixture_unavailable", message: "second Loop page failed" } }, { status: 503 });
        }
        const item = (id: string) => ({ ...loopTask(id, identity), excerpt: "indexed excerpt: release window" });
        const data = page === 1
          ? Array.from({ length: pageSize }, () => item(TASK_POSITIVE_ID))
          : [item(TASK_NEGATIVE_ID)];
        return Response.json({ data, pagination: { page, page_size: pageSize, total: pageSize + 1 } });
      }
      const taskComments = url.pathname.match(/^\/fleet\/api\/v1\/tasks\/([0-9a-f-]+)\/comments$/i);
      if (request.method === "GET" && taskComments) {
        if (group === "list-search" && taskComments[1] === TASK_POSITIVE_ID) {
          lists.push(`comments:${identity}`);
          const row = (comment_id: string, parent_id: string | null, content: string) =>
            ({ comment_id, parent_id, content, task_id: TASK_POSITIVE_ID, attachments: [] });
          const data = [
            row(PARENT, null, NEGATIVE_REASON), row(DIRECT, PARENT, POSITIVE_REASON),
            row(NESTED, DIRECT, POSITIVE_REASON), row(UNRELATED, PARENT, NEGATIVE_REASON),
          ];
          return Response.json({ data, pagination: { page: 1, page_size: 50, total: data.length } });
        }
        return Response.json({ data: [], pagination: { page: 1, page_size: 20, total: 0 } });
      }
      const taskDetail = url.pathname.match(/^\/fleet\/api\/v1\/tasks\/([0-9a-f-]+)$/i);
      if (request.method === "GET" && taskDetail) {
        const id = taskDetail[1]!;
        const workspaceId = request.headers.get("x-workspace-id") ?? "";
        loopReads.push({ identity, id });
        addCount(loopTaskCounts, `${identity}:${id}`);
        if (workspaceId.toLowerCase() !== WORKSPACE_ID.toLowerCase()) {
          return Response.json({ error: "wrong workspace scope" }, { status: 403 });
        }
        const task = loopTask(id, identity);
        return task ? Response.json({ data: task }) : Response.json({ error: "unknown fixture task" }, { status: 404 });
      }

      if (request.method === "GET" && url.pathname === "/v1/bot/drive/browse") {
        if (identity === "profile-a" && url.searchParams.get("space_id") === DRIVE_SPACE_ID &&
          url.searchParams.get("parent_id") === "742") {
          return Response.json({ entries: [{ ...driveNodeMetadata(DRIVE_POSITIVE_ID), id: DRIVE_POSITIVE_ID }] });
        }
        enumerations.push("drive-browse");
        return Response.json({ error: "Drive traversal is forbidden in search integration" }, { status: 403 });
      }
      if (request.method === "GET" && url.pathname === "/v1/bot/drive/spaces") {
        enumerations.push("drive-space-list");
        return Response.json({ error: "Drive space enumeration is forbidden in search integration" }, { status: 403 });
      }
      if (request.method === "POST" && url.pathname === "/v1/bot/drive/search") {
        const body = await request.json() as Record<string, unknown>;
        const query = String(body.q ?? body.query ?? "");
        const scope = String(body.scope ?? "");
        const spaceId = String(body.space_id ?? body.spaceId ?? "");
        const pageIndex = Number(body.page_index ?? body.pageIndex ?? 0);
        searches.push({ domain: "drive", identity, query, pageIndex, scope, ...(spaceId ? { spaceId } : {}) });
        if (identity === "task") {
          return Response.json({ error: { code: "credential_mode_restricted", message: "task credentials do not permit Drive search" } }, { status: 403 });
        }
        if (identity !== "profile-a" && identity !== "profile-b") {
          return Response.json({ error: { code: "unauthorized", message: "fixture requires a profile identity" } }, { status: 401 });
        }
        if (scope !== "all" && scope !== "space") return Response.json({ error: "wrong Drive scope" }, { status: 400 });
        if (scope === "space" && spaceId !== DRIVE_SPACE_ID) return Response.json({ error: "wrong Drive space" }, { status: 403 });
        const pageSize = Number(body.page_size ?? body.pageSize ?? "20");
        const truncated = query.toLowerCase().includes("truncationmarker");
        const metadataSearch = /drivemetadatamarker|index_only_excerpt_sentinel/i.test(query);
        const item = (id: string) => ({
          file_id: id,
          id,
          name: id === DRIVE_POSITIVE_ID ? "Launch decision" : "Maintenance update",
          space_id: DRIVE_SPACE_ID,
          parent_id: "0",
          type: "blob",
          mime_type: "text/markdown",
          excerpt: "indexed excerpt: release window",
        });
        const metadataItem = (id: string) => ({ ...driveNodeMetadata(id)!, excerpt: DRIVE_METADATA_INDEX_EXCERPT });
        const items = metadataSearch
          ? pageIndex === 0 ? [metadataItem(DRIVE_METADATA_POSITIVE_ID), metadataItem(DRIVE_METADATA_NEGATIVE_ID)] : []
          : truncated
            ? [item(DRIVE_POSITIVE_ID)]
            : pageIndex === 0
              ? Array.from({ length: pageSize }, () => item(DRIVE_POSITIVE_ID))
              : [item(DRIVE_NEGATIVE_ID)];
        return Response.json({
          items,
          total: metadataSearch ? 2 : truncated ? 1 : pageSize + 1,
          page_index: pageIndex,
          page_size: pageSize,
          has_more: metadataSearch ? false : !truncated && pageIndex === 0,
          truncated,
        });
      }
      if (request.method === "GET" && url.pathname === "/signed-content") {
        const id = url.searchParams.get("id") ?? "";
        driveReads.push({ identity, id, kind: "content" });
        addCount(driveContentCounts, id);
        const content = driveText(id);
        if (content === undefined) return new Response("unknown fixture file", { status: 404 });
        return new Response(content, { headers: { "content-type": "text/markdown; charset=utf-8" } });
      }
      const driveFile = url.pathname.match(/^\/v1\/bot\/drive\/files\/(\d+)(\/download)?$/);
      if (driveFile && request.method === "GET") {
        const id = driveFile[1]!;
        if (driveFile[2]) {
          driveReads.push({ identity, id, kind: "download" });
          if (driveText(id) === undefined) return Response.json({ error: "unknown fixture file" }, { status: 404 });
          return Response.json({ url: `${url.origin}/signed-content?id=${id}` });
        }
        const node = driveNodeMetadata(id);
        if (!node) return Response.json({ error: "unknown fixture file" }, { status: 404 });
        driveReads.push({ identity, id, kind: "node" });
        return Response.json(node);
      }

      unexpected.push(`${request.method} ${url.pathname}`);
      return Response.json({ error: `unexpected fixture request ${request.method} ${url.pathname}` }, { status: 404 });
    },
  });
  return { server, gateway };
}

async function makeRealCliWrapper(directory: string, realCli: string): Promise<void> {
  const wrapper = join(directory, "octo-cli");
  await writeFile(wrapper, `#!${process.execPath}
const { spawnSync } = require("node:child_process");
const { appendFileSync, readFileSync } = require("node:fs");
const args = process.argv.slice(2);
appendFileSync(process.env.OCTO_SEARCH_ARGV, JSON.stringify(args) + "\\n");
const result = spawnSync(${JSON.stringify(realCli)}, args, { input: readFileSync(0), encoding: "utf8", env: process.env });
if (result.error) {
  process.stderr.write(result.error.message);
  process.exitCode = 1;
} else {
  process.stderr.write(result.stderr || "");
  process.stdout.write(result.stdout || "");
  process.exitCode = result.status ?? 1;
}
`, "utf8");
  await chmod(wrapper, 0o700);
}

function command(args: string[], parts: string[]): boolean {
  for (let index = 0; index <= args.length - parts.length; index++) {
    if (parts.every((part, offset) => args[index + offset] === part)) return true;
  }
  return false;
}

function flag(args: string[], name: string): string | undefined {
  const prefix = `${name}=`;
  const equal = args.find(argument => argument.startsWith(prefix));
  if (equal !== undefined) return equal.slice(prefix.length);
  const index = args.indexOf(name);
  return index >= 0 ? args[index + 1] : undefined;
}


function visibleMarkdownText(text: string): string {
  return text.replace(/\\([\x21-\x2F\x3A-\x40\x5B-\x60\x7B-\x7E])/g, "$1");
}

function reportedIncomplete(result: { isError: boolean; text: string }): boolean {
  return result.isError || /incomplete|partial|truncat|coverage|warning|failed|unavailable|denied|permission|unreadable|unable|skipped|cancel(?:led|ed)?|abort|失败|不完整|截断|警告|取消|中断|不可用|拒绝|未取得/i.test(result.text);
}

const integrationGroups = [
  "resume",
  "list-search",
  "docs",
  "loop",
  "drive-grep",
  "drive-find",
  "drive-folder",
  "drive-metadata",
  "validation",
  "docs-failures",
  "loop-failure",
  "drive-failure",
  "read-disabled",
  "find-disabled",
  "find-bind-failure",
  "read-denied",
  "read-prompt",
  "search-no-update-snapshot",
  "session-isolation",
  "identity-switch",
  "task-credentials",
  "passthrough",
] as const;
type IntegrationGroup = typeof integrationGroups[number];

async function runIntegrationGroup(testGroup: IntegrationGroup) {
  const realCli = Bun.which("octo-cli");
  expect(realCli, "the integration requires the installed real octo-cli executable").toBeDefined();
  const { server, gateway } = startGateway(testGroup);
  const cwd = await mkdtemp(join(tmpdir(), "omp-octo-search-host-"));
  const home = await mkdtemp(join(tmpdir(), "omp-octo-search-home-"));
  const wrapperDir = join(cwd, "cli-wrapper");
  const localFile = join(cwd, "local-search-sentinel.txt");
  const argvLog = join(cwd, "octo-cli-argv.jsonl");
  const pluginPath = resolve(import.meta.dir, "../src/index.ts");
  const sdkPath = resolve(import.meta.dir, "../node_modules/@oh-my-pi/pi-coding-agent/src/index.ts");
  const runtimeInitPath = resolve(import.meta.dir, "../node_modules/@oh-my-pi/pi-coding-agent/src/modes/runtime-init.ts");
  const judgeExtensionPath = join(cwd, "deterministic-judge.ts");
  const toolCallObserverPath = join(cwd, "tool-call-observer.ts");
  const toolCallLogPath = join(cwd, "tool-call-observer.jsonl");


  await mkdir(wrapperDir, { recursive: true });
  await writeFile(localFile, "ordinary local fixture\nLOCAL_SENTINEL_FOR_SEARCH\n", "utf8");
  await writeFile(argvLog, "", "utf8");
  await writeFile(toolCallLogPath, "", "utf8");
  await makeRealCliWrapper(wrapperDir, realCli!);
  await writeFile(judgeExtensionPath, `export default function(pi) {
  // Use OMP's public provider registration API; find resolves the active session's real ChainJudge.
  pi.registerProvider("octo-search-test", {
    api: "openai-completions",
    baseUrl: process.env.OCTO_SEARCH_GATEWAY + "/v1",
    apiKey: "${JUDGE_TOKEN}",
    models: [{
      id: "deterministic",
      name: "Deterministic local search judge",
      reasoning: false,
      input: ["text"],
      supportsTools: false,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
      contextWindow: 8192,
      maxTokens: 1024,
    }],
  });
}
`, "utf8");

  await writeFile(toolCallObserverPath, `import { appendFileSync } from "node:fs";
export default function(pi) {
  pi.on("tool_call", event => {
    if (event.toolName === "find") {
      appendFileSync(process.env.OCTO_SEARCH_TOOL_CALL_LOG, JSON.stringify({ toolName: event.toolName, input: event.input }) + "\\n");
    }
  });
}
`, "utf8");

  // This source string runs in an isolated child host, so it must dynamically resolve the repository's actual SDK modules.
  const hostProgram = `
const sdk = await import(${JSON.stringify(sdkPath)});
await import(${JSON.stringify(resolve(import.meta.dir, "../node_modules/@oh-my-pi/pi-coding-agent/src/config/registry.ts"))});
await import(${JSON.stringify(resolve(import.meta.dir, "../node_modules/@oh-my-pi/pi-coding-agent/src/config/settings-ui.ts"))});
const runtime = await import(${JSON.stringify(runtimeInitPath)});
await import(process.env.OCTO_SEARCH_PLUGIN);
const { AgentRegistry, Settings, SessionManager, createAgentSession } = sdk;
const cwd = process.env.OCTO_SEARCH_CWD;
const gateway = process.env.OCTO_SEARCH_GATEWAY;
const loopbackHosts = new Set(["127.0.0.1", "::1", "localhost"]);
const realFetch = globalThis.fetch;
globalThis.fetch = (input, init) => {
  const address = typeof input === "string" || input instanceof URL ? input : input.url;
  const url = new URL(address);
  if (!loopbackHosts.has(url.hostname)) throw new Error("octo search integration blocked non-loopback request to " + url.origin);
  return realFetch(input, init);
};
function useLazyToolDescriptions(target) {
  const infos = target.getAllToolInfos();
  target.getAllToolInfos = () => infos.map(info => ({
    ...info,
    get description() { return target.getToolByName(info.name).description; },
  }));
}
const sessions = [];
const approvalPrompts = [];
async function openSession(name, profile, options = {}) {
  const settings = Settings.isolated({
    "tools.approvalMode": options.approvalMode || "write",
    "tools.approval": options.approval || {},
    "tools.xdev": true,
    "edit.mode": "hashline",
    "find.enabled": options.findEnabled ?? "on",
    "octo.profile": profile,
  });
  const created = await createAgentSession({
    cwd,
    agentDir: cwd + "/.agent-search-" + name,
    sessionManager: SessionManager.inMemory(cwd),
    settings,
    additionalExtensionPaths: [
      ...(options.observeToolCalls ? [process.env.OCTO_SEARCH_TOOL_CALL_OBSERVER] : []),
      ...(options.withoutOctoPlugin ? [] : [process.env.OCTO_SEARCH_PLUGIN]),
      process.env.OCTO_SEARCH_JUDGE_PLUGIN,
    ],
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
    agentRegistry: new AgentRegistry(),
    ...(options.toolNames ? { toolNames: options.toolNames } : {}),
  });
  const target = created.session;
  sessions.push(target);
  useLazyToolDescriptions(target);
  if (options.makeFindUnbindable) {
    let candidate = target.getToolByName("find");
    const seen = new Set();
    let sealed = false;
    while (candidate && typeof candidate === "object" && !seen.has(candidate)) {
      seen.add(candidate);
      if (candidate.constructor?.name === "FindTool") {
        const executeSymbol = Object.getOwnPropertySymbols(candidate).find(symbol => symbol.description === "OutputMeta.UnwrappedExecute");
        const descriptor = executeSymbol && Object.getOwnPropertyDescriptor(candidate, executeSymbol);
        if (!executeSymbol || !descriptor?.configurable || typeof descriptor.value !== "function") {
          throw new Error("Could not make the session-local native FindTool execute binding non-configurable");
        }
        Object.defineProperty(candidate, executeSymbol, { ...descriptor, configurable: false });
        sealed = true;
        break;
      }
      const wrappedTool = Object.getOwnPropertyDescriptor(candidate, "tool")?.value;
      if (!wrappedTool || typeof wrappedTool !== "object") break;
      candidate = wrappedTool;
    }
    if (!sealed) throw new Error("Could not locate the session-local native FindTool instance for binding-failure fixture");
  }
  await runtime.initializeExtensions(target, {
    mode: "rpc",
    ...(options.approvalAnswer ? {
      uiContext: {
        select: async () => undefined,
        setWidget: () => {},
        approve: async prompt => {
          const answer = options.approvalAnswer;
          approvalPrompts.push({ session: name, full: prompt.full, compact: prompt.compact, answer });
          return answer;
        },
      },
    } : {}),
    reportSendError: (_action, error) => console.error(error.message),
    reportRuntimeError: error => console.error(error.error),
  });
  await target.runToolRegistryMutation(async () => {});
  target.settings.setProjectModelRole("judge", "octo-search-test/deterministic");
  return target;
}
function flatten(result) {
  if (!result) return { isError: true, text: "tool result missing" };
  return {
    isError: result.isError === true,
    text: (result.content || []).filter(block => typeof block.text === "string").map(block => block.text).join("\\n"),
  };
}
async function invoke(name, args, callId, target = sessions[0], signal) {
  const tool = target.getToolByName(name);
  if (!tool || typeof tool.execute !== "function") return { isError: true, text: name + " is not registered" };
  try {
    return flatten(await tool.execute(callId, args, signal));
  } catch (error) {
    return { isError: true, text: error instanceof Error ? error.message : String(error) };
  }
}
async function invokeWithDetails(name, args, callId, target = sessions[0]) {
  const tool = target.getToolByName(name);
  if (!tool || typeof tool.execute !== "function") return { isError: true, text: name + " is not registered", details: null };
  try {
    const raw = await tool.execute(callId, args);
    return { ...flatten(raw), details: raw && raw.details != null ? raw.details : null };
  } catch (error) {
    return { isError: true, text: error instanceof Error ? error.message : String(error), details: null };
  }
}
function toolTier(name, args, target = sessions[0]) {
  const tool = target.getToolByName(name);
  if (!tool) return null;
  const decision = typeof tool.approval === "function" ? tool.approval(args) : tool.approval;
  return typeof decision === "string" ? decision : decision && typeof decision.tier === "string" ? decision.tier : null;
}
function provenance(target) {
  const out = {};
  for (const name of ["grep", "find", "read"]) {
    const info = target.getAllToolInfos().find(candidate => candidate.name === name);
    out[name] = { source: info && info.sourceInfo ? info.sourceInfo.source : null, builtIn: target.hasBuiltInTool(name) };
  }
  return out;
}
async function getStats() {
  return await (await fetch(gateway + "/__stats")).json();
}
function readDeltas(before, after) {
  const diff = (left, right) => {
    const out = {};
    for (const key of new Set([...Object.keys(left || {}), ...Object.keys(right || {})])) {
      const amount = (right[key] || 0) - (left[key] || 0);
      if (amount !== 0) out[key] = amount;
    }
    return out;
  };
  return {
    docs: diff(before.docsContentReads, after.docsContentReads),
    loop: diff(before.loopTaskReads, after.loopTaskReads),
    drive: diff(before.driveContentReads, after.driveContentReads),
  };
}
async function relogin(profile, botId, token) {
  const child = Bun.spawn([process.env.OCTO_SEARCH_REAL_CLI, "auth", "login", "--profile", profile, "--bot-id", botId, "--with-token"], {
    env: process.env,
    stdin: "pipe",
    stdout: "pipe",
    stderr: "pipe",
  });
  child.stdin.write(token + "\\n");
  child.stdin.end();
  const [stdout, stderr, exitCode] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ]);
  return { exitCode, stdout, stderr };
}
const testGroup = process.env.OCTO_SEARCH_GROUP;
const isGroup = (...groups) => groups.includes(testGroup);
const result = {};
try {
  const sessionOptions = isGroup("read-disabled")
    ? { toolNames: ["grep", "find"] }
    : isGroup("find-disabled")
      ? { findEnabled: "off" }
      : isGroup("find-bind-failure")
        ? { makeFindUnbindable: true, observeToolCalls: true }
        : isGroup("read-denied")
          ? { approvalMode: "write", approval: { read: "deny" } }
          : isGroup("read-prompt")
            ? { approvalMode: "always-ask", approval: { grep: "allow", find: "allow", read: "prompt" }, approvalAnswer: "deny" }
            : isGroup("search-no-update-snapshot")
              ? { approvalMode: "write", approval: { write: "prompt" }, approvalAnswer: "deny" }
              : {};
  const session = await openSession("profile-a", "profile-a", sessionOptions);
  result.readApprovalConfiguration = {
    mode: sessionOptions.approvalMode || "write",
    policy: sessionOptions.approval || {},
    readToolEnabled: Boolean(session.getToolByName("read")),
    toolNames: sessionOptions.toolNames || null,
  };
  result.provenance = provenance(session);
  result.approval = {
    grep: toolTier("grep", { pattern: "release window", path: "octo://docs?profile=profile-a" }, session),
    find: toolTier("find", { query: "Why was the product launch cancelled?", path: "octo://docs?profile=profile-a" }, session),
  };


  function grepLineUri(text, marker) {
    const line = text.split(String.fromCharCode(10)).find(candidate => candidate.includes(marker));
    if (!line) throw new Error("grep output omitted matching line: " + marker);
    const separator = line.indexOf(": ");
    if (separator < 0) throw new Error("grep output line has no URI/content separator: " + line);
    const uri = line.slice(0, separator);
    if (!uri.startsWith("octo://") || !uri.includes("?profile=profile-a")) {
      throw new Error("grep output line URI lacks explicit profile: " + uri);
    }
    return uri;
  }
  function rawLineUri(uri) {
    const queryIndex = uri.indexOf("?profile=");
    const selectorStart = uri.lastIndexOf(":", queryIndex);
    const range = uri.slice(selectorStart + 1, queryIndex);
    const bounds = range.split("-");
    if (queryIndex < 0 || selectorStart < 0 || bounds.length !== 2 || bounds.some(bound => !bound || !Number.isInteger(Number(bound)))) {
      throw new Error("grep output URI is not an explicit profile line range: " + uri);
    }
    return uri.slice(0, selectorStart) + ":raw:" + bounds[0] + uri.slice(queryIndex);
  }
  const docsRoot = "octo://docs/?profile=profile-a";
  const loopRoot = "octo://loop/workspaces/${WORKSPACE_ID}?profile=profile-a";
  const driveAllRoot = "octo://drive?profile=profile-a";
  const driveSpaceRoot = "octo://drive/spaces/${DRIVE_SPACE_ID}?profile=profile-a";
  const pattern = "release window";
  const localFixturePath = cwd + "/local-search-sentinel.txt";

  if (isGroup("resume")) {
    for (const kind of ["grep", "find"]) {
      const params = kind === "grep" ? { pattern, path: docsRoot } :
        { query: "Why was the product launch cancelled?", grep_keywords: [], path: docsRoot };
      const updates = [];
      const timer = new AbortController();
      const timeout = AbortSignal.timeout;
      // Only the isolated child clock changes; cut at a deterministic batch boundary.
      const budget = kind === "grep" ? 30000 : 20000;
      let first;
      AbortSignal.timeout = ms => ms === budget ? timer.signal : timeout.call(AbortSignal, ms);
      try {
        first = await session.getToolByName(kind).execute(kind + "-first", params, undefined, update => {
          updates.push(update);
          if (update.details?.processed === 1) timer.abort(new DOMException("fixture deadline", "TimeoutError"));
        });
      } finally {
        AbortSignal.timeout = timeout;
      }
      const path = first.details?.nextPath;
      const second = path && await invokeWithDetails(kind, { ...params, path }, kind + "-second");
      result[kind] = { first: { ...flatten(first), details: first.details }, second, updates };
    }
  }
  if (isGroup("list-search")) {
    const comments = "octo://loop/workspaces/${WORKSPACE_ID}/tasks/${TASK_POSITIVE_ID}/comments";
    for (const [name, root] of [["html", "octo://html/"], ["comments", comments], ["replies", comments + "/${PARENT}/replies"]]) {
      const path = root + "?profile=profile-a";
      const grep = await invokeWithDetails("grep", { path, pattern }, name + "-grep");
      const find = await invokeWithDetails("find", { path, query: "Why was the product launch cancelled?", grep_keywords: [] }, name + "-find");
      const uri = grep.details?.files?.[0];
      result[name] = { grep, find, read: uri && await invoke("read", { path: uri }, name + "-read") };
    }
  }
  if (isGroup("docs", "session-isolation", "identity-switch")) {
    result.grepDocs = await invoke("grep", { pattern, path: docsRoot, case: true }, "grep-docs", session);
  }
  if (isGroup("docs")) {
    result.readDocsMatchUri = grepLineUri(result.grepDocs.text, "The product launch was cancelled");
    result.readDocsMatch = await invoke("read", { path: result.readDocsMatchUri }, "read-docs-grep-line", session);
    result.readDocsRawMatchUri = rawLineUri(result.readDocsMatchUri);
    result.readDocsRawMatch = await invoke("read", { path: result.readDocsRawMatchUri }, "read-docs-grep-line-raw", session);
    result.longLineAnchoredRegex = await invokeWithDetails("grep", { pattern: "^a+$", path: docsRoot, case: true }, "long-line-anchored-regex", session);
    result.findDocs = await invoke("find", { query: "Why was the product launch cancelled?", grep_keywords: ["deadline"], path: docsRoot }, "find-docs", session);
  }
  if (isGroup("loop")) {
    result.grepLoop = await invoke("grep", { pattern, path: loopRoot, case: true }, "grep-loop", session);
    result.findLoop = await invoke("find", { query: "Which task explains why the product launch was cancelled?", grep_keywords: ["deadline"], path: loopRoot }, "find-loop", session);
  }

  if (isGroup("find-disabled")) {
    result.findToolAvailable = Boolean(session.getToolByName("find"));
    result.grepDocs = await invoke("grep", { pattern, path: docsRoot, case: true }, "find-disabled-grep-docs", session);
    result.grepLoop = await invoke("grep", { pattern, path: loopRoot, case: true }, "find-disabled-grep-loop", session);
    result.readDocs = await invoke("read", { path: "octo://docs/d_search_positive?profile=profile-a" }, "find-disabled-read-docs", session);
  }
  if (isGroup("find-bind-failure")) {
    result.findToolAvailable = Boolean(session.getToolByName("find"));
    const blockedBefore = await getStats();
    result.findOctoBlocked = await invoke("find", {
      query: "Why was the product launch cancelled?",
      grep_keywords: ["deadline"],
      path: docsRoot,
    }, "find-unbound-octo", session);
    const blockedAfter = await getStats();
    result.findOctoBlockedStats = {
      searches: blockedAfter.searches - blockedBefore.searches,
      judgments: blockedAfter.judgments - blockedBefore.judgments,
      enumerations: blockedAfter.enumerations - blockedBefore.enumerations,
      reads: readDeltas(blockedBefore, blockedAfter),
    };
    result.findLocalAllowed = await invoke("find", {
      query: "Where is the local search sentinel?",
      grep_keywords: ["LOCAL_SENTINEL_FOR_SEARCH"],
      path: localFixturePath,
    }, "find-unbound-local", session);
    result.readAfterFindBindFailure = await invoke("read", {
      path: "octo://docs/d_search_positive?profile=profile-a",
    }, "read-after-find-unbound", session);
    result.findToolCalls = (await Bun.file(process.env.OCTO_SEARCH_TOOL_CALL_LOG).text())
      .split(/\\r?\\n/)
      .filter(Boolean)
      .map(line => JSON.parse(line));
  }
  if (isGroup("drive-grep")) {
    result.grepDriveAll = await invoke("grep", { pattern, path: driveAllRoot, case: true }, "grep-drive-all", session);
    result.grepDriveSpace = await invoke("grep", { pattern, path: driveSpaceRoot, case: true }, "grep-drive-space", session);
    result.readDriveAllMatchUri = grepLineUri(result.grepDriveAll.text, "The product launch was cancelled");
    result.readDriveAllMatch = await invoke("read", { path: result.readDriveAllMatchUri }, "read-drive-all-grep-line", session);
    result.readDriveSpaceMatchUri = grepLineUri(result.grepDriveSpace.text, "The product launch was cancelled");
    result.readDriveSpaceMatch = await invoke("read", { path: result.readDriveSpaceMatchUri }, "read-drive-space-grep-line", session);
    result.readDriveAllRawMatchUri = rawLineUri(result.readDriveAllMatchUri);
    result.readDriveAllRawMatch = await invoke("read", { path: result.readDriveAllRawMatchUri }, "read-drive-all-grep-line-raw", session);
    result.readDriveSpaceRawMatchUri = rawLineUri(result.readDriveSpaceMatchUri);
    result.readDriveSpaceRawMatch = await invoke("read", { path: result.readDriveSpaceRawMatchUri }, "read-drive-space-grep-line-raw", session);
  }
  if (isGroup("drive-find")) {
    result.findDriveAll = await invoke("find", { query: "What caused the product launch to be cancelled?", grep_keywords: ["deadline"], path: driveAllRoot }, "find-drive-all", session);
    result.findDriveSpace = await invoke("find", { query: "Which file explains the product launch cancellation?", grep_keywords: ["deadline"], path: driveSpaceRoot }, "find-drive-space", session);
  }
  if (isGroup("drive-folder")) {
    const path = "octo://drive/spaces/${DRIVE_SPACE_ID}/folders/742/?profile=profile-a";
    result.grepDriveFolder = await invokeWithDetails("grep", { pattern, path, case: true }, "grep-drive-folder", session);
    result.findDriveFolder = await invokeWithDetails("find", {
      query: "Which file explains the product launch cancellation?", grep_keywords: ["deadline"], path,
    }, "find-drive-folder", session);
  }
  if (isGroup("drive-metadata")) {
    result.grepDriveMetadataName = await invokeWithDetails("grep", { pattern: "DriveMetadataMarker", path: driveAllRoot, case: true }, "grep-drive-metadata-name", session);
    result.grepDriveMetadataExcerpt = await invokeWithDetails("grep", { pattern: "INDEX_ONLY_EXCERPT_SENTINEL", path: driveAllRoot, case: true }, "grep-drive-metadata-excerpt", session);
    result.findDriveMetadata = await invokeWithDetails("find", {
      query: "Which DriveMetadataMarker folder contains the product launch validation records?",
      grep_keywords: ["DriveMetadataMarker"],
      path: driveAllRoot,
    }, "find-drive-metadata", session);
    result.driveMetadataReadUri = "octo://drive/files/${DRIVE_METADATA_POSITIVE_ID}?profile=profile-a";
    result.readDriveMetadata = await invoke("read", { path: result.driveMetadataReadUri }, "read-drive-metadata", session);
  }
  if (isGroup("identity-switch")) {
    result.readBeforeIdentitySwitch = await invoke("read", { path: "octo://docs/d_search_positive?profile=profile-a" }, "read-before-switch", session);
    result.reloginProfileA = await relogin("profile-a", "ob_octo_search_profile_a", "${PROFILE_B_TOKEN}");
    const identityReadBefore = await getStats();
    result.readAfterIdentitySwitch = await invoke("read", { path: "octo://docs/d_search_positive?profile=profile-a" }, "read-after-switch", session);
    const identityReadAfter = await getStats();
    result.identitySwitchReadDeltas = readDeltas(identityReadBefore, identityReadAfter);
  }

  if (isGroup("validation")) {
    const validationBefore = await getStats();
    result.invalidRegex = await invoke("grep", { pattern: "[", path: docsRoot }, "invalid-regex", session);
    result.noLiteralRegex = await invoke("grep", { pattern: ".*", path: docsRoot }, "no-literal-regex", session);
    result.noLiteralNestedAlternation = await invoke("grep", { pattern: "(?:foo|\\\\d+)", path: docsRoot }, "no-literal-nested-alternation", session);
    result.emptyFind = await invoke("find", { query: "  \\t ", path: docsRoot }, "empty-find", session);
    result.mixedLocalOctoPath = await invoke("grep", { pattern, path: docsRoot + ";" + cwd + "/local-search-sentinel.txt" }, "mixed-local-octo", session);
    result.excludedOctoPath = await invoke("grep", { pattern, path: docsRoot + ";!octo://docs/d_search_negative?profile=profile-a" }, "excluded-octo", session);
    result.unsupportedLoopRoot = await invoke("find", { query: "Why was the product launch cancelled?", grep_keywords: ["deadline"], path: "octo://loop/workspaces?profile=profile-a" }, "unsupported-loop-root", session);
    result.unsupportedDriveFolder = await invoke("find", { query: "Why was the product launch cancelled?", grep_keywords: ["deadline"], path: "octo://drive/folders/${DRIVE_SPACE_ID}?profile=profile-a" }, "unsupported-drive-folder", session);
    const validationAfter = await getStats();
    result.validationStats = {
      searchesBefore: validationBefore.searches,
      searchesAfter: validationAfter.searches,
      judgmentsBefore: validationBefore.judgments,
      judgmentsAfter: validationAfter.judgments,
      enumerationsBefore: validationBefore.enumerations,
      enumerationsAfter: validationAfter.enumerations,
    };
  }

  if (isGroup("read-disabled", "read-denied", "read-prompt")) {
    const before = await getStats();
    result.readGateGrep = await invoke("grep", { pattern, path: docsRoot, case: true }, "read-gate-grep", session);
    result.readGateFind = await invoke("find", { query: "Why was the product launch cancelled?", grep_keywords: ["deadline"], path: docsRoot }, "read-gate-find", session);
    const after = await getStats();
    result.readGateDeltas = {
      searches: after.searches - before.searches,
      judgments: after.judgments - before.judgments,
      reads: readDeltas(before, after),
    };
    result.readGateApprovals = approvalPrompts;
  }

  if (isGroup("search-no-update-snapshot")) {
    result.searchBeforeUpdate = await invoke("grep", { pattern, path: loopRoot, case: true }, "search-before-update", session);
    result.findBeforeUpdate = await invoke("find", { query: "Which task explains why the product launch was cancelled?", grep_keywords: ["deadline"], path: loopRoot }, "find-before-update", session);
    const before = await getStats();
    result.loopTaskReadsBeforeUpdate = before.loopTaskReads;
    const promptCountBefore = approvalPrompts.length;
    result.unreadSearchUpdate = await invoke("write", {
      path: "octo://loop/workspaces/${WORKSPACE_ID}/tasks/${TASK_POSITIVE_ID}?profile=profile-a",
      content: JSON.stringify({ title: "must not be submitted" }),
    }, "unread-search-update", session);
    const after = await getStats();
    result.loopTaskReadsAfterUpdate = after.loopTaskReads;
    result.updateApprovalPromptDelta = approvalPrompts.length - promptCountBefore;
  }

  if (isGroup("docs-failures")) {
    result.readFailure = await invoke("grep", { pattern: "readfailmarker", path: docsRoot }, "candidate-read-failure", session);
    result.docsPaginationFailure = await invoke("grep", { pattern: "paginationgapmarker", path: docsRoot }, "docs-pagination-failure", session);
    result.judgeFailure = await invoke("find", { query: "JUDGEFAILMARKER: Why was the product launch cancelled?", grep_keywords: ["deadline"], path: docsRoot }, "judge-failure", session);
    const cancelBefore = await getStats();
    const cancelController = new AbortController();
    const cancelPending = invoke("grep", { pattern: "cancelholdmarker", path: docsRoot }, "search-cancel", session, cancelController.signal);
    let cancelWaitError = "";
    try {
      await fetch(gateway + "/__wait-cancel", { signal: AbortSignal.timeout(8000) });
    } catch (error) {
      cancelWaitError = error instanceof Error ? error.message : String(error);
    }
    cancelController.abort(new Error("fixture search cancelled"));
    await fetch(gateway + "/__release-cancel", { method: "POST" });
    result.cancelled = await cancelPending;
    result.cancelWaitError = cancelWaitError;
    const cancelAfter = await getStats();
    result.cancelReadDeltas = readDeltas(cancelBefore, cancelAfter);
  }
  if (isGroup("loop-failure")) {
    result.loopPaginationFailure = await invoke("grep", { pattern: "loopfailmarker", path: loopRoot }, "loop-pagination-failure", session);
  }
  if (isGroup("drive-failure")) {
    result.driveTruncated = await invoke("grep", { pattern: "truncationmarker", path: driveSpaceRoot }, "drive-truncated", session);
  }
  if (isGroup("session-isolation")) {
    const sessionB = await openSession("profile-b", "profile-b");
    result.twoSessionsConcurrent = session !== sessionB;
    result.profileBUnboundRead = await invoke("read", { path: "octo://docs/d_search_positive?profile=profile-a" }, "profile-b-unbound-read", sessionB);
    result.profileBGrep = await invoke("grep", { pattern, path: "octo://docs?profile=profile-b", case: true }, "profile-b-grep", sessionB);
    result.profileBFind = await invoke("find", { query: "Why was the product launch cancelled?", grep_keywords: ["deadline"], path: "octo://docs?profile=profile-b" }, "profile-b-find", sessionB);
    result.profileBBodyRead = await invoke("read", { path: "octo://docs/d_search_positive?profile=profile-b" }, "profile-b-body-read", sessionB);
  }

  if (isGroup("task-credentials")) {
    const oldCredentialMode = process.env.OCTO_CREDENTIAL_MODE;
    const oldTaskToken = process.env.OCTO_TASK_TOKEN;
    process.env.OCTO_CREDENTIAL_MODE = "task";
    process.env.OCTO_TASK_TOKEN = "${TASK_TOKEN}";
    try {
      result.taskModeDocs = await invoke("grep", { pattern: "taskmodedocsmarker", path: "octo://docs" }, "task-mode-docs", session);
      result.taskModeDrive = await invoke("grep", { pattern: "taskmodedrivemarker", path: "octo://drive" }, "task-mode-drive", session);
      result.taskModeLoop = await invoke("grep", { pattern, path: "octo://loop/workspaces/${WORKSPACE_ID}" }, "task-mode-loop", session);
    } finally {
      if (oldCredentialMode === undefined) delete process.env.OCTO_CREDENTIAL_MODE;
      else process.env.OCTO_CREDENTIAL_MODE = oldCredentialMode;
      if (oldTaskToken === undefined) delete process.env.OCTO_TASK_TOKEN;
      else process.env.OCTO_TASK_TOKEN = oldTaskToken;
    }
  }
  if (isGroup("passthrough")) {
    const nativeSession = await openSession("native-http-baseline", "profile-a", { withoutOctoPlugin: true });
    const localPath = cwd + "/local-search-sentinel.txt";
    const remotePath = gateway + "/ordinary-uri.md";
    result.localGrepBaseline = await invoke("grep", { pattern: "LOCAL_SENTINEL_FOR_SEARCH", path: localPath, case: true }, "local-grep-baseline", nativeSession);
    result.localGrep = await invoke("grep", { pattern: "LOCAL_SENTINEL_FOR_SEARCH", path: localPath, case: true }, "local-grep", session);
    const mixedDocAndLocalPath = JSON.stringify(["octo://docs/d_search_positive?profile=profile-a", localPath]);
    result.mixedPathGrep = await invoke("grep", { pattern: "release|LOCAL_SENTINEL_FOR_SEARCH", path: mixedDocAndLocalPath, case: true }, "mixed-doc-local-grep", session);
    const nativeRemoteBefore = await getStats();
    result.remoteUriGrepBaseline = await invoke("grep", { pattern: "REMOTE_URI_SENTINEL_FOR_SEARCH", path: remotePath, case: true }, "other-uri-grep-baseline", nativeSession);
    const nativeRemoteAfter = await getStats();
    result.remoteUriGrepBaselineRequests = nativeRemoteAfter.otherUriReads - nativeRemoteBefore.otherUriReads;
    const delegatedRemoteBefore = await getStats();
    result.remoteUriGrep = await invoke("grep", { pattern: "REMOTE_URI_SENTINEL_FOR_SEARCH", path: remotePath, case: true }, "other-uri-grep", session);
    const delegatedRemoteAfter = await getStats();
    result.remoteUriGrepRequests = delegatedRemoteAfter.otherUriReads - delegatedRemoteBefore.otherUriReads;
    result.localFindBaseline = await invoke("find", { query: "Where is the local search sentinel?", grep_keywords: ["LOCAL_SENTINEL_FOR_SEARCH"], path: localPath }, "local-find-baseline", nativeSession);
    result.localFind = await invoke("find", { query: "Where is the local search sentinel?", grep_keywords: ["LOCAL_SENTINEL_FOR_SEARCH"], path: localPath }, "local-find", session);
  }

  result.finalStats = await getStats();
  console.log("OCTO_SEARCH_HOST_RESULT " + JSON.stringify(result));
} finally {
  for (const current of sessions.reverse()) await current.dispose();
}
`;

  try {
    const baseEnv: Record<string, string | undefined> = {
      ...process.env,
      HOME: home,
      XDG_CONFIG_HOME: join(home, ".config"),
      XDG_DATA_HOME: join(home, ".local", "share"),
      OCTO_CONFIG_DIR: join(home, ".octo-cli"),
      OCTO_API_BASE_URL: `http://127.0.0.1:${server.port}`,
      OCTO_CREDENTIAL_MODE: "",
      OCTO_SEARCH_CWD: cwd,
      OCTO_SEARCH_GATEWAY: `http://127.0.0.1:${server.port}`,
      OCTO_SEARCH_PLUGIN: pluginPath,
      OCTO_SEARCH_JUDGE_PLUGIN: judgeExtensionPath,
      OCTO_SEARCH_TOOL_CALL_OBSERVER: toolCallObserverPath,
      OCTO_SEARCH_TOOL_CALL_LOG: toolCallLogPath,
      OCTO_SEARCH_GROUP: testGroup,
      OCTO_SEARCH_ARGV: argvLog,
      OCTO_SEARCH_REAL_CLI: realCli!,
      PATH: `${join(wrapperDir)}:${process.env.PATH ?? ""}`,
      NO_PROXY: "127.0.0.1,localhost,::1",
      no_proxy: "127.0.0.1,localhost,::1",
      HTTP_PROXY: "",
      HTTPS_PROXY: "",
      ALL_PROXY: "",
    };
    for (const key of ["OCTO_TOKEN", "OCTO_BOT_TOKEN", "OCTO_BOT_ID", "OCTO_PROFILE", "OCTO_TASK_TOKEN", "OCTO_CREDENTIAL_MODE"]) delete baseEnv[key];
    const loginEnv: Record<string, string | undefined> = { ...baseEnv, PATH: process.env.PATH ?? "", OCTO_CREDENTIAL_MODE: "" };
    for (const [profile, botId, token] of [
      ["profile-a", "ob_octo_search_profile_a", PROFILE_A_TOKEN],
      ["profile-b", "ob_octo_search_profile_b", PROFILE_B_TOKEN],
    ]) {
      const login = Bun.spawn(
        [realCli!, "auth", "login", "--profile", profile, "--bot-id", botId, "--with-token"],
        { env: loginEnv, stdin: "pipe", stdout: "pipe", stderr: "pipe" },
      );
      login.stdin.write(token + "\n");
      login.stdin.end();
      const [stderr, exitCode] = await Promise.all([new Response(login.stderr).text(), login.exited]);
      expect({ exitCode, stderr }, `could not seed isolated ${profile} octo-cli profile`).toMatchObject({ exitCode: 0 });
    }

    const child = Bun.spawn([process.execPath, "-e", hostProgram], {
      cwd,
      env: { ...baseEnv, OCTO_CREDENTIAL_MODE: "", PI_EDIT_VARIANT: "hashline", PI_STRICT_EDIT_MODE: "1" },
      stdout: "pipe",
      stderr: "pipe",
    });
    const [stdout, stderr, exitCode] = await Promise.all([
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
      child.exited,
    ]);
    expect(exitCode, stderr).toBe(0);
    const resultLine = stdout.split(/\r?\n/).find(line => line.startsWith("OCTO_SEARCH_HOST_RESULT "));
    expect(resultLine, `${stdout}\n${stderr}`).toBeDefined();
    const result = JSON.parse(resultLine!.slice("OCTO_SEARCH_HOST_RESULT ".length));

    if (testGroup === "read-disabled") {
      expect(result.provenance.read).toEqual({ source: null, builtIn: false });
      expect(result.readApprovalConfiguration).toMatchObject({
        mode: "write",
        policy: {},
        readToolEnabled: false,
        toolNames: ["grep", "find"],
      });
    } else if (testGroup === "find-disabled") {
      expect(result.provenance).toEqual({
        grep: { source: "builtin", builtIn: true },
        find: { source: null, builtIn: false },
        read: { source: "builtin", builtIn: true },
      });
      expect(result.approval.grep).toBe("read");
      expect(result.approval.find).toBeNull();
    } else {
      expect(result.provenance).toEqual({
        grep: { source: "builtin", builtIn: true },
        find: { source: "builtin", builtIn: true },
        read: { source: "builtin", builtIn: true },
      });
      expect(result.approval.grep).toBe("read");
      expect(result.approval.find).toBe("read");
    }

    const docsUri = "octo://docs/d_search_positive?profile=profile-a";
    const loopUri = `octo://loop/workspaces/${WORKSPACE_ID}/tasks/${TASK_POSITIVE_ID}?profile=profile-a`;
    const driveUri = "octo://drive/";
    const argv = (await readFile(argvLog, "utf8")).split(/\r?\n/).filter(Boolean).map(line => JSON.parse(line) as string[]);
    const docsCommands = argv.filter(args => command(args, ["docs", "search"]));
    const loopCommands = argv.filter(args => command(args, ["loop", "task", "search"]));
    const driveCommands = argv.filter(args => command(args, ["drive", "search"]));
    const loopUpdateCommands = argv.filter(args => command(args, ["loop", "task", "update"]));


    if (testGroup === "read-disabled" || testGroup === "read-denied" || testGroup === "read-prompt") {
      expect(result.readGateGrep.isError || reportedIncomplete(result.readGateGrep)).toBe(true);
      expect(result.readGateFind.isError || reportedIncomplete(result.readGateFind)).toBe(true);
      expect(result.readGateDeltas.judgments).toBe(0);
      expect(result.readGateDeltas.searches).toBe(gateway.searches.length);
      expect(result.readGateDeltas.judgments).toBe(gateway.judgePrompts.length);
      expect(result.readGateDeltas.reads).toEqual({ docs: {}, loop: {}, drive: {} });
      expect(gateway.docReads).toEqual([]);
      expect(gateway.judgePrompts).toEqual([]);
      expect(gateway.enumerations).toEqual([]);
      expect(visibleMarkdownText(result.readGateGrep.text)).not.toContain(POSITIVE_REASON);
      expect(visibleMarkdownText(result.readGateFind.text)).not.toContain(POSITIVE_REASON);
      if (testGroup === "read-disabled") {
        expect(result.readApprovalConfiguration.readToolEnabled).toBe(false);
        expect(result.readGateApprovals).toEqual([]);
      } else if (testGroup === "read-denied") {
        expect(result.readApprovalConfiguration).toMatchObject({ mode: "write", policy: { read: "deny" }, readToolEnabled: true });
        expect(result.readGateApprovals).toEqual([]);
      } else {
        expect(result.readApprovalConfiguration).toMatchObject({
          mode: "always-ask",
          policy: { grep: "allow", find: "allow", read: "prompt" },
          readToolEnabled: true,
        });
        const readGateApprovals = result.readGateApprovals as Array<{
          session: string;
          full: string;
          compact: string;
          answer: "deny";
        }>;
        expect(readGateApprovals.length).toBeGreaterThan(0);
        expect(readGateApprovals.every(prompt => prompt.answer === "deny")).toBe(true);
        expect(readGateApprovals.map(prompt => prompt.full).join("\\n")).toMatch(/read/i);
      }
    }

    if (testGroup === "find-disabled") {
      expect(result.findToolAvailable).toBe(false);
      expect(result.grepDocs.isError, JSON.stringify(result.grepDocs)).toBe(false);
      expect(visibleMarkdownText(result.grepDocs.text)).toContain(POSITIVE_REASON);
      expect(result.grepDocs.text).toContain("?profile=profile-a");
      expect(result.grepLoop.isError, JSON.stringify(result.grepLoop)).toBe(false);
      expect(visibleMarkdownText(result.grepLoop.text)).toContain(POSITIVE_REASON);
      expect(result.grepLoop.text).toContain(loopUri);
      expect(result.readDocs.isError, JSON.stringify(result.readDocs)).toBe(false);
      expect(visibleMarkdownText(result.readDocs.text)).toContain(POSITIVE_REASON);
      expect(docsCommands.some(args => flag(args, "--profile") === "profile-a")).toBe(true);
      expect(loopCommands.some(args => flag(args, "--workspace-id") === WORKSPACE_ID && flag(args, "--profile") === "profile-a")).toBe(true);
      expect(gateway.searches.some(call => call.domain === "docs" && call.identity === "profile-a")).toBe(true);
      expect(gateway.searches.some(call => call.domain === "loop" && call.identity === "profile-a" && call.workspaceId === WORKSPACE_ID)).toBe(true);
      expect(gateway.docReads.some(read => read.id === "d_search_positive" && read.kind === "content" && read.identity === "profile-a")).toBe(true);
      expect(gateway.loopReads.some(read => read.id === TASK_POSITIVE_ID && read.identity === "profile-a")).toBe(true);
      expect(gateway.enumerations).toEqual([]);
    }

    if (testGroup === "find-bind-failure") {
      expect(result.findToolAvailable).toBe(true);
      expect(result.findOctoBlocked.isError, JSON.stringify(result.findOctoBlocked)).toBe(true);
      expect(result.findOctoBlocked.text).toContain("Octo find index search is unavailable");
      expect(result.findOctoBlocked.text).toContain("Octo cannot bind native find");
      expect(result.findOctoBlocked.text).toContain("native directory traversal was blocked");
      expect(result.findOctoBlockedStats).toEqual({
        searches: 0,
        judgments: 0,
        enumerations: 0,
        reads: { docs: {}, loop: {}, drive: {} },
      });
      expect(result.findLocalAllowed.isError, JSON.stringify(result.findLocalAllowed)).toBe(false);
      expect(result.findLocalAllowed.text).toContain("local-search-sentinel.txt");
      const localFindRanges = result.findLocalAllowed.text.match(/local-search-sentinel[.]txt:[0-9]+(?:-[0-9]+)?/g) ?? [];
      expect(localFindRanges).toEqual(["local-search-sentinel.txt:1-2"]);
      expect(result.readAfterFindBindFailure.isError, JSON.stringify(result.readAfterFindBindFailure)).toBe(false);
      expect(visibleMarkdownText(result.readAfterFindBindFailure.text)).toContain(POSITIVE_REASON);
      expect(result.findToolCalls).toHaveLength(2);
      expect(JSON.stringify(result.findToolCalls)).toContain("octo://docs/?profile=profile-a");
      expect(JSON.stringify(result.findToolCalls)).toContain(localFile);
      expect(gateway.judgePrompts.some(prompt => prompt.user.includes("LOCAL_SENTINEL_FOR_SEARCH"))).toBe(true);
      expect(gateway.searches).toEqual([]);
      expect(gateway.enumerations).toEqual([]);
      expect(docsCommands).toEqual([]);
      expect(loopCommands).toEqual([]);
      expect(driveCommands).toEqual([]);
      expect(gateway.docReads.some(read => read.id === "d_search_positive" && read.kind === "content" && read.identity === "profile-a")).toBe(true);
    }

    if (testGroup === "search-no-update-snapshot") {
      expect(result.searchBeforeUpdate.isError).toBe(false);
      expect(visibleMarkdownText(result.searchBeforeUpdate.text)).toContain(POSITIVE_REASON);
      expect(result.findBeforeUpdate.isError, JSON.stringify(result.findBeforeUpdate)).toBe(false);
      expect(visibleMarkdownText(result.findBeforeUpdate.text)).toContain(POSITIVE_REASON);
      expect(result.findBeforeUpdate.text).toMatch(/judged|判断/i);
      expect(Object.keys(result.loopTaskReadsBeforeUpdate).some(key => key.includes(TASK_POSITIVE_ID))).toBe(true);
      expect(result.unreadSearchUpdate.isError).toBe(true);
      expect(result.unreadSearchUpdate.text).toMatch(/No Loop task snapshot.*read it before updating/i);
      expect(result.loopTaskReadsAfterUpdate).toEqual(result.loopTaskReadsBeforeUpdate);
      expect(result.updateApprovalPromptDelta).toBe(0);
      expect(gateway.loopReads.some(read => read.id === TASK_POSITIVE_ID && read.identity === "profile-a")).toBe(true);
      expect(loopUpdateCommands).toEqual([]);
    }
    expect(gateway.judgeInstructionFailures).toEqual([]);
    if (testGroup === "resume") {
      for (const kind of ["grep", "find"]) {
        const { first, second, updates } = result[kind];
        expect(first.isError, JSON.stringify(first)).toBe(false);
        expect(first.details.timedOut).toBe(true);
        expect(first.details.nextPath).toMatch(/^octo:\/\/docs\/\?resume=[\w-]+&profile=profile-a$/);
        expect(first.text).toContain(first.details.nextPath);
        expect(second.isError, JSON.stringify(second)).toBe(false);
        expect(second.details.nextPath).toBeUndefined();
        const uris = [first, second].flatMap(r => r.details.files ?? r.details.hits.map((h: { uri: string }) => h.uri));
        expect(uris).toEqual([docsUri, "octo://docs/d_search_resumed?profile=profile-a"]);
        expect(JSON.stringify(updates)).not.toContain(POSITIVE_REASON);
      }
      expect(gateway.docReads.filter(r => r.kind === "content").map(r => r.id)).toEqual([
        "d_search_positive", "d_search_resumed", "d_search_positive", "d_search_resumed",
      ]);
      const terms = ["release", "window", "Why was the product launch cancelled?"];
      expect(gateway.searches.map(({ query, cursor }) => [query, cursor])).toEqual(
        terms.flatMap(term => [[term, undefined], [term, "docs-next"]]),
      );
    }
    if (testGroup === "list-search") {
      const comments = `octo://loop/workspaces/${WORKSPACE_ID}/tasks/${TASK_POSITIVE_ID}/comments/`;
      const direct = `${comments}${DIRECT}?profile=profile-a`;
      for (const [name, expected] of Object.entries({
        html: ["octo://html/standalone-positive?profile=profile-a"],
        comments: [direct, `${comments}${NESTED}?profile=profile-a`],
        replies: [direct],
      })) {
        const { grep, find, read } = result[name];
        expect(grep.details?.files, JSON.stringify(grep)).toEqual(expected);
        expect(find.details?.hits?.map((hit: { uri: string }) => hit.uri), JSON.stringify(find)).toEqual(expected);
        expect(read.isError, read.text).toBe(false);
        expect(read.text).toContain("validation deadline");
      }
      expect(gateway.lists.filter(l => l === "html:profile-a")).toHaveLength(2);
      expect(gateway.lists.filter(l => l === "comments:profile-a").length).toBeLessThanOrEqual(8);
      expect(gateway.searches).toEqual([]);
    }

    if (testGroup === "docs") {
      expect(result.grepDocs.isError, JSON.stringify(result.grepDocs)).toBe(false);
      expect(visibleMarkdownText(result.grepDocs.text)).toContain(POSITIVE_REASON);
      expect(result.grepDocs.text).not.toContain("d_search_negative");
      expect(result.grepDocs.text).toContain("octo://docs/d_search_positive");
      expect(result.grepDocs.text).toContain("?profile=profile-a");
      expect(result.grepDocs.text).toMatch(/:5\b|(?:^|\n)\s*5\s*[:|│]/);
      expect(result.readDocsMatchUri).toBe("octo://docs/d_search_positive:5-5?profile=profile-a");
      expect(result.readDocsMatch.isError).toBe(false);
      expect(visibleMarkdownText(result.readDocsMatch.text)).toContain(POSITIVE_REASON);
      const docsContext = visibleMarkdownText(result.readDocsMatch.text);
      expect(docsContext).toContain("DOCS_CONTEXT_BEFORE");
      expect(docsContext).toContain("DOCS_CONTEXT_AFTER_1");
      expect(docsContext).toContain("DOCS_CONTEXT_AFTER_2");
      expect(docsContext).toContain("DOCS_CONTEXT_AFTER_3");
      expect(docsContext).not.toContain("DOCS_CONTEXT_BEFORE_OUTSIDE");
      expect(docsContext).not.toContain("DOCS_CONTEXT_AFTER_OUTSIDE");
      expect(docsContext).not.toContain("DOCS_CONTEXT_FINAL_OUTSIDE");
      expect(visibleMarkdownText(result.readDocsMatch.text)).not.toContain("Profile profile-a launch decision.");
      expect(visibleMarkdownText(result.readDocsMatch.text)).not.toContain("The note contains the actual decision text.");
      expect(result.readDocsRawMatchUri).toBe("octo://docs/d_search_positive:raw:5?profile=profile-a");
      expect(result.readDocsRawMatch.isError).toBe(false);
      const docsRawLine = visibleMarkdownText(result.readDocsRawMatch.text);
      expect(docsRawLine).toContain(POSITIVE_REASON);
      expect(docsRawLine).not.toContain("DOCS_CONTEXT_BEFORE");
      expect(docsRawLine).not.toContain("DOCS_CONTEXT_AFTER_1");
      expect(docsRawLine).not.toContain("DOCS_CONTEXT_AFTER_2");
      expect(docsRawLine).not.toContain("DOCS_CONTEXT_AFTER_3");
      expect(result.longLineAnchoredRegex.isError).toBe(false);
      expect(result.longLineAnchoredRegex.details.candidates).toBeGreaterThan(0);
      expect(result.longLineAnchoredRegex.details.read).toBeGreaterThan(0);
      expect(result.longLineAnchoredRegex.details.matches).toBe(0);
      expect(result.longLineAnchoredRegex.details.files).toEqual([]);
      expect(result.findDocs.isError).toBe(false);
      expect(result.findDocs.text).toContain(docsUri);
      expect(visibleMarkdownText(result.findDocs.text)).toContain(POSITIVE_REASON);
      expect(result.findDocs.text).not.toContain("d_search_negative");
      expect(result.findDocs.text).toMatch(/judged|判断/i);
      expect(result.findDocs.text).toContain("?profile=profile-a");
      const prompts = gateway.judgePrompts.map(prompt => `${prompt.system}\n${prompt.user}`);
      expect(prompts.some(prompt => prompt.includes("Why was the product launch cancelled?"))).toBe(true);
      expect(prompts.some(prompt => prompt.includes(POSITIVE_REASON.slice(0, -1)))).toBe(true);
      expect(prompts.some(prompt => prompt.includes(NEGATIVE_REASON.slice(0, -1)))).toBe(true);
      expect(docsCommands.some(args => flag(args, "--keyword")?.includes("release"))).toBe(true);
      expect(docsCommands.some(args => flag(args, "--cursor") === "docs-next")).toBe(true);
      expect(docsCommands.some(args => flag(args, "--profile") === "profile-a")).toBe(true);
      expect(gateway.searches.some(call => call.domain === "docs" && call.cursor === "docs-next")).toBe(true);
      expect(gateway.searches.some(call => call.domain === "docs" && call.identity === "profile-a" && call.query.toLowerCase().includes("deadline"))).toBe(true);
      expect(gateway.docReads.some(read => read.id === "d_search_positive" && read.kind === "content" && read.identity === "profile-a")).toBe(true);
      expect(gateway.docReads.some(read => read.id === "d_search_negative" && read.kind === "content" && read.identity === "profile-a")).toBe(true);
      expect(gateway.docReads.some(read => read.id === "d_search_long_line" && read.kind === "content" && read.identity === "profile-a")).toBe(true);
    }

    if (testGroup === "loop") {
      expect(result.grepLoop.isError, JSON.stringify(result.grepLoop)).toBe(false);
      expect(visibleMarkdownText(result.grepLoop.text)).toContain(POSITIVE_REASON);
      expect(result.grepLoop.text).toContain(loopUri);
      expect(result.grepLoop.text).not.toContain(TASK_POSITIVE_ID + ":");
      expect(result.grepLoop.text).not.toContain(TASK_NEGATIVE_ID);
      expect(result.findLoop.isError).toBe(false);
      expect(result.findLoop.text).toContain(loopUri);
      expect(visibleMarkdownText(result.findLoop.text)).toContain(POSITIVE_REASON);
      expect(result.findLoop.text).not.toContain(TASK_NEGATIVE_ID);
      expect(result.findLoop.text).not.toContain(TASK_POSITIVE_ID + ":");
      expect(result.findLoop.text).toContain("?profile=profile-a");
      expect(result.findLoop.text).toMatch(/judged|判断/i);
      const prompts = gateway.judgePrompts.map(prompt => `${prompt.system}\n${prompt.user}`);
      expect(prompts.some(prompt => prompt.includes("Which task explains why the product launch was cancelled?"))).toBe(true);
      expect(prompts.some(prompt => prompt.includes(POSITIVE_REASON.slice(0, -1)))).toBe(true);
      expect(prompts.some(prompt => prompt.includes(NEGATIVE_REASON.slice(0, -1)))).toBe(true);
      expect(loopCommands.some(args => flag(args, "--workspace-id") === WORKSPACE_ID)).toBe(true);
      expect(loopCommands.some(args => flag(args, "--page") === "1")).toBe(true);
      expect(loopCommands.some(args => flag(args, "--page") === "2")).toBe(true);
      expect(loopCommands.some(args => flag(args, "--profile") === "profile-a")).toBe(true);
      expect(gateway.searches.some(call => call.domain === "loop" && call.page === 2 && call.workspaceId === WORKSPACE_ID)).toBe(true);
      expect(gateway.searches.some(call => call.domain === "loop" && call.identity === "profile-a" && call.query.toLowerCase().includes("deadline"))).toBe(true);
      expect(gateway.loopReads.some(read => read.id === TASK_POSITIVE_ID && read.identity === "profile-a")).toBe(true);
      expect(gateway.loopReads.some(read => read.id === TASK_NEGATIVE_ID && read.identity === "profile-a")).toBe(true);
    }

    if (testGroup === "drive-grep") {
      for (const [scope, grepResult] of [["all", result.grepDriveAll], ["space", result.grepDriveSpace]] as const) {
        expect(grepResult.isError, `${scope} Drive grep: ${JSON.stringify(grepResult)}`).toBe(false);
        expect(visibleMarkdownText(grepResult.text)).toContain(POSITIVE_REASON);
        expect(grepResult.text).not.toContain(DRIVE_NEGATIVE_ID);
        expect(grepResult.text).toContain(driveUri);
        expect(grepResult.text).toContain(DRIVE_POSITIVE_ID);
        expect(grepResult.text).toContain("?profile=profile-a");
        expect(grepResult.text).toMatch(/:2\b|(?:^|\n)\s*2\s*[:|│]/);
      }
      for (const [uri, readResult] of [
        [result.readDriveAllMatchUri, result.readDriveAllMatch],
        [result.readDriveSpaceMatchUri, result.readDriveSpaceMatch],
      ] as const) {
        expect(uri).toContain(DRIVE_POSITIVE_ID);
        expect(uri).toMatch(/:2-2\?profile=profile-a$/);
        expect(readResult.isError).toBe(false);
        const driveContext = visibleMarkdownText(readResult.text);
        expect(driveContext).toContain("Drive release decision.");
        expect(driveContext).toContain(POSITIVE_REASON);
        expect(driveContext).toContain("DRIVE_CONTEXT_AFTER_1");
        expect(driveContext).toContain("DRIVE_CONTEXT_AFTER_2");
        expect(driveContext).toContain("DRIVE_CONTEXT_AFTER_3");
        expect(driveContext).not.toContain("DRIVE_CONTEXT_OUTSIDE");
        expect(driveContext).not.toContain("DRIVE_CONTEXT_FAR_1");
      }
      for (const [uri, readResult] of [
        [result.readDriveAllRawMatchUri, result.readDriveAllRawMatch],
        [result.readDriveSpaceRawMatchUri, result.readDriveSpaceRawMatch],
      ] as const) {
        expect(uri).toBe(`octo://drive/files/${DRIVE_POSITIVE_ID}/content:raw:2?profile=profile-a`);
        expect(readResult.isError).toBe(false);
        const rawLine = visibleMarkdownText(readResult.text);
        expect(rawLine).toContain(POSITIVE_REASON);
        expect(rawLine).not.toContain("Drive release decision.");
        expect(rawLine).not.toContain("DRIVE_CONTEXT_AFTER_1");
        expect(rawLine).not.toContain("DRIVE_CONTEXT_AFTER_2");
        expect(rawLine).not.toContain("DRIVE_CONTEXT_AFTER_3");
      }
      expect(driveCommands.some(args => flag(args, "--scope") === "all")).toBe(true);
      expect(driveCommands.some(args => flag(args, "--scope") === "space" && flag(args, "--space-id") === DRIVE_SPACE_ID)).toBe(true);
      expect(driveCommands.some(args => flag(args, "--page-index") === "0")).toBe(true);
      expect(driveCommands.some(args => flag(args, "--page-index") === "1")).toBe(true);
      expect(driveCommands.some(args => flag(args, "--profile") === "profile-a")).toBe(true);
      expect(gateway.searches.some(call => call.domain === "drive" && call.scope === "all" && call.pageIndex === 1)).toBe(true);
      expect(gateway.searches.some(call => call.domain === "drive" && call.scope === "space" && call.spaceId === DRIVE_SPACE_ID && call.pageIndex === 1)).toBe(true);
      expect(gateway.searches.some(call => call.domain === "drive" && call.identity === "profile-a" && call.query.toLowerCase().includes("release"))).toBe(true);
      for (const id of [DRIVE_POSITIVE_ID, DRIVE_NEGATIVE_ID]) {
        expect(gateway.driveReads.some(read => read.id === id && read.kind === "node" && read.identity === "profile-a")).toBe(true);
        expect(gateway.driveReads.some(read => read.id === id && read.kind === "download" && read.identity === "profile-a")).toBe(true);
        expect(gateway.driveReads.some(read => read.id === id && read.kind === "content")).toBe(true);
      }
    }

    if (testGroup === "drive-find") {
      for (const [findResult, query] of [
        [result.findDriveAll, "What caused the product launch to be cancelled?"],
        [result.findDriveSpace, "Which file explains the product launch cancellation?"],
      ] as const) {
        expect(findResult.isError).toBe(false);
        expect(findResult.text).toContain(driveUri);
        expect(findResult.text).toContain(DRIVE_POSITIVE_ID);
        expect(findResult.text).toContain("?profile=profile-a");
        expect(visibleMarkdownText(findResult.text)).toContain(POSITIVE_REASON);
        expect(findResult.text).not.toContain(DRIVE_NEGATIVE_ID);
        expect(findResult.text).toMatch(/judged|判断/i);
        expect(gateway.judgePrompts.some(prompt => prompt.user.includes(query) || prompt.system.includes(query))).toBe(true);
      }
      expect(gateway.judgePrompts.some(prompt => prompt.user.includes(POSITIVE_REASON.slice(0, -1)) || prompt.system.includes(POSITIVE_REASON.slice(0, -1)))).toBe(true);
      expect(gateway.judgePrompts.some(prompt => prompt.user.includes(NEGATIVE_REASON.slice(0, -1)) || prompt.system.includes(NEGATIVE_REASON.slice(0, -1)))).toBe(true);
      expect(driveCommands.some(args => flag(args, "--scope") === "all")).toBe(true);
      expect(driveCommands.some(args => flag(args, "--scope") === "space" && flag(args, "--space-id") === DRIVE_SPACE_ID)).toBe(true);
      expect(driveCommands.some(args => flag(args, "--page-index") === "0")).toBe(true);
      expect(driveCommands.some(args => flag(args, "--page-index") === "1")).toBe(true);
      expect(driveCommands.some(args => flag(args, "--profile") === "profile-a")).toBe(true);
      expect(gateway.searches.some(call => call.domain === "drive" && call.scope === "all" && call.identity === "profile-a" && call.query.toLowerCase().includes("deadline"))).toBe(true);
      expect(gateway.searches.some(call => call.domain === "drive" && call.scope === "space" && call.spaceId === DRIVE_SPACE_ID && call.identity === "profile-a" && call.query.toLowerCase().includes("deadline"))).toBe(true);
      for (const id of [DRIVE_POSITIVE_ID, DRIVE_NEGATIVE_ID]) {
        expect(gateway.driveReads.some(read => read.id === id && read.kind === "node" && read.identity === "profile-a")).toBe(true);
        expect(gateway.driveReads.some(read => read.id === id && read.kind === "download" && read.identity === "profile-a")).toBe(true);
        expect(gateway.driveReads.some(read => read.id === id && read.kind === "content")).toBe(true);
      }
    }
    if (testGroup === "drive-folder") {
      for (const scoped of [result.grepDriveFolder, result.findDriveFolder]) {
        expect(scoped.isError, JSON.stringify(scoped)).toBe(false);
        expect(scoped.details.candidates).toBe(1);
        expect(scoped.text).toContain(driveUri);
        expect(visibleMarkdownText(scoped.text)).toContain(POSITIVE_REASON);
      }
      expect(result.grepDriveFolder.details.truncated).toBe(true);
      expect(result.findDriveFolder.details.coverage).toBe("partial");
      expect(gateway.driveReads.some(read => read.id === DRIVE_NEGATIVE_ID)).toBe(false);
      expect(gateway.judgePrompts.some(prompt => prompt.user.includes(NEGATIVE_REASON.slice(0, -1)))).toBe(false);
    }
    if (testGroup === "drive-metadata") {
      const positiveUri = `octo://drive/files/${DRIVE_METADATA_POSITIVE_ID}?profile=profile-a`;
      const negativeUri = `octo://drive/files/${DRIVE_METADATA_NEGATIVE_ID}?profile=profile-a`;
      for (const grepResult of [result.grepDriveMetadataName, result.grepDriveMetadataExcerpt]) {
        expect(grepResult.isError, JSON.stringify(grepResult)).toBe(false);
        expect(grepResult.details.candidates).toBe(2);
        expect(grepResult.details.read).toBe(0);
        expect(grepResult.details.matches).toBe(0);
        expect(grepResult.details.matchingResources).toBe(0);
        expect(grepResult.details.files).toEqual([]);
      }
      expect(result.findDriveMetadata.isError, JSON.stringify(result.findDriveMetadata)).toBe(false);
      expect(result.findDriveMetadata.details.candidates).toBe(2);
      expect(result.findDriveMetadata.details.judged).toBe(2);
      expect(result.findDriveMetadata.details.unjudged).toBe(0);
      const metadataHits = result.findDriveMetadata.details.hits as Array<{ uri: string }>;
      expect(metadataHits.map(hit => hit.uri)).toEqual([positiveUri]);
      expect(result.findDriveMetadata.text).toContain(positiveUri);
      expect(result.findDriveMetadata.text).not.toContain(negativeUri);
      expect(result.findDriveMetadata.text).toContain(DRIVE_METADATA_POSITIVE_NAME);
      expect(result.findDriveMetadata.text).not.toContain(DRIVE_METADATA_NEGATIVE_NAME);
      expect(result.findDriveMetadata.text).not.toContain(DRIVE_METADATA_INDEX_EXCERPT);
      expect(result.findDriveMetadata.text).not.toMatch(/octo:\/\/drive\/files\/\d+:\d+(?:-\d+)?\?profile=/);
      expect(result.driveMetadataReadUri).toBe(positiveUri);
      expect(result.readDriveMetadata.isError, JSON.stringify(result.readDriveMetadata)).toBe(false);
      expect(result.readDriveMetadata.text).toContain(DRIVE_METADATA_POSITIVE_NAME);
      expect(result.readDriveMetadata.text).not.toContain(DRIVE_METADATA_INDEX_EXCERPT);
      expect(result.readDriveMetadata.text).not.toContain("/content");
      expect(result.readDriveMetadata.text).not.toMatch(/octo:\/\/drive\/files\/\d+:\d+(?:-\d+)?\?profile=/);
      const judgeText = gateway.judgePrompts.map(prompt => `${prompt.system}\n${prompt.user}`).join("\n");
      expect(judgeText).toContain(DRIVE_METADATA_POSITIVE_NAME);
      expect(judgeText).toContain(DRIVE_METADATA_NEGATIVE_NAME);
      expect(gateway.judgeInstructionFailures).toEqual([]);
      expect(driveCommands.length).toBeGreaterThan(0);
      expect(driveCommands.every(args => flag(args, "--scope") === "all" && flag(args, "--profile") === "profile-a")).toBe(true);
      expect(driveCommands.some(args => flag(args, "--page-index") === "0")).toBe(true);
      expect(gateway.searches.some(call =>
        call.domain === "drive" &&
        call.identity === "profile-a" &&
        call.scope === "all" &&
        call.pageIndex === 0 &&
        call.query.toLowerCase().includes("drivemetadatamarker")
      )).toBe(true);
      for (const id of [DRIVE_METADATA_POSITIVE_ID, DRIVE_METADATA_NEGATIVE_ID]) {
        expect(gateway.driveReads.some(read => read.id === id && read.kind === "node" && read.identity === "profile-a")).toBe(true);
        expect(gateway.driveReads.some(read => read.id === id && read.kind !== "node")).toBe(false);
      }
      expect(gateway.enumerations).toEqual([]);
    }

    if (testGroup === "validation") {
      expect(result.invalidRegex.isError).toBe(true);
      expect(result.noLiteralRegex.isError).toBe(true);
      expect(result.noLiteralNestedAlternation.isError).toBe(true);
      expect(result.emptyFind.isError).toBe(true);
      expect(result.mixedLocalOctoPath.isError).toBe(true);
      expect(result.excludedOctoPath.isError).toBe(true);
      expect(result.unsupportedDriveFolder.isError).toBe(true);
      expect(result.unsupportedLoopRoot.isError).toBe(true);
      expect(result.validationStats.searchesAfter).toBe(result.validationStats.searchesBefore);
      expect(result.validationStats.judgmentsAfter).toBe(result.validationStats.judgmentsBefore);
      expect(result.validationStats.enumerationsAfter).toBe(result.validationStats.enumerationsBefore);
      expect(gateway.searches).toEqual([]);
    }

    if (testGroup === "docs-failures") {
      expect(reportedIncomplete(result.readFailure)).toBe(true);
      expect(result.readFailure.text).not.toContain("NEVER_RETURN_AS_MATCH");
      expect(reportedIncomplete(result.docsPaginationFailure)).toBe(true);
      expect(reportedIncomplete(result.judgeFailure)).toBe(true);
      expect(result.judgeFailure.text).not.toMatch(/^no hits\b/i);
      expect(result.cancelWaitError).toBe("");
      expect(reportedIncomplete(result.cancelled)).toBe(true);
      expect(result.cancelReadDeltas.docs).toEqual({});
      expect(gateway.searches.some(call => call.domain === "docs" && call.cursor === "docs-next" && call.query.includes("paginationgapmarker"))).toBe(true);
    }

    if (testGroup === "loop-failure") {
      expect(reportedIncomplete(result.loopPaginationFailure)).toBe(true);
      expect(gateway.searches.some(call => call.domain === "loop" && call.query.includes("loopfailmarker") && call.page === 2 && call.workspaceId === WORKSPACE_ID)).toBe(true);
      expect(loopCommands.some(args => flag(args, "--workspace-id") === WORKSPACE_ID && flag(args, "--page") === "2")).toBe(true);
    }

    if (testGroup === "drive-failure") {
      expect(reportedIncomplete(result.driveTruncated)).toBe(true);
      expect(gateway.searches.some(call => call.domain === "drive" && call.query.toLowerCase().includes("truncationmarker"))).toBe(true);
      expect(driveCommands.some(args => flag(args, "--scope") === "space" && flag(args, "--space-id") === DRIVE_SPACE_ID)).toBe(true);
    }

    if (testGroup === "session-isolation") {
      expect(result.twoSessionsConcurrent).toBe(true);
      expect(result.grepDocs.isError).toBe(false);
      expect(result.profileBUnboundRead.isError).toBe(false);
      expect(visibleMarkdownText(result.profileBUnboundRead.text)).toContain(POSITIVE_REASON);
      expect(visibleMarkdownText(result.profileBUnboundRead.text)).toContain("Profile profile-a");
      expect(result.profileBBodyRead.isError).toBe(false);
      expect(visibleMarkdownText(result.profileBBodyRead.text)).toContain(POSITIVE_REASON);
      expect(visibleMarkdownText(result.profileBBodyRead.text)).toContain("Profile profile-b");
      expect(result.profileBGrep.isError).toBe(false);
      expect(result.profileBGrep.text).toContain("octo://docs/d_search_positive");
      expect(result.profileBGrep.text).toContain("?profile=profile-b");
      expect(result.profileBFind.isError, JSON.stringify(result.profileBFind)).toBe(false);
      expect(result.profileBFind.text).toContain("octo://docs/d_search_positive");
      expect(result.profileBFind.text).toContain("?profile=profile-b");
      expect(visibleMarkdownText(result.profileBFind.text)).toContain(POSITIVE_REASON);
      expect(result.profileBFind.text).not.toContain("d_search_negative");
      expect(gateway.searches.some(call => call.domain === "docs" && call.identity === "profile-a" && call.query.toLowerCase().includes("release"))).toBe(true);
      expect(gateway.searches.some(call => call.domain === "docs" && call.identity === "profile-b" && call.query.toLowerCase().includes("release"))).toBe(true);
      expect(docsCommands.some(args => flag(args, "--profile") === "profile-a")).toBe(true);
      expect(docsCommands.some(args => flag(args, "--profile") === "profile-b")).toBe(true);
      expect(gateway.docReads.some(read => read.id === "d_search_positive" && read.kind === "content" && read.identity === "profile-a")).toBe(true);
      expect(gateway.docReads.some(read => read.id === "d_search_positive" && read.kind === "content" && read.identity === "profile-b")).toBe(true);
    }

    if (testGroup === "identity-switch") {
      expect(result.grepDocs.isError).toBe(false);
      expect(result.readBeforeIdentitySwitch.isError).toBe(false);
      expect(visibleMarkdownText(result.readBeforeIdentitySwitch.text)).toContain(POSITIVE_REASON);
      expect(visibleMarkdownText(result.readBeforeIdentitySwitch.text)).toContain("Profile profile-a");
      expect(result.reloginProfileA.exitCode).toBe(0);
      expect(result.readAfterIdentitySwitch.isError).toBe(true);
      expect(visibleMarkdownText(result.readAfterIdentitySwitch.text)).not.toContain(POSITIVE_REASON);
      expect(result.identitySwitchReadDeltas.docs).toEqual({});
      expect(docsCommands.some(args => flag(args, "--profile") === "profile-a")).toBe(true);
      expect(gateway.searches.some(call => call.domain === "docs" && call.identity === "profile-a" && call.query.toLowerCase().includes("release"))).toBe(true);
    }

    if (testGroup === "task-credentials") {
      expect(result.taskModeDocs.isError).toBe(true);
      expect(result.taskModeDrive.isError).toBe(true);
      expect(result.taskModeLoop.isError).toBe(false);
      expect(result.taskModeLoop.text).toContain(TASK_POSITIVE_ID);
      expect(result.taskModeLoop.text).not.toContain("?profile=profile-a");
      expect(gateway.searches.some(call => call.domain === "loop" && call.identity === "task" && call.workspaceId === WORKSPACE_ID)).toBe(true);
      expect(gateway.searches.filter(call => call.query.includes("taskmodedocsmarker") || call.query.includes("taskmodedrivemarker")).every(call => call.identity === "task" || call.identity === "unknown")).toBe(true);
      expect(loopCommands.some(args => flag(args, "--profile") === undefined)).toBe(true);
    }

    if (testGroup === "passthrough") {
      expect(result.localGrepBaseline.isError, JSON.stringify(result.localGrepBaseline)).toBe(false);
      expect(result.localGrep.isError).toBe(false);
      expect(result.localGrep.text).toBe(result.localGrepBaseline.text);
      expect(result.localGrep.text).toContain("LOCAL_SENTINEL_FOR_SEARCH");
      expect({
        isError: result.remoteUriGrep.isError,
        text: result.remoteUriGrep.text,
      }).toEqual({
        isError: result.remoteUriGrepBaseline.isError,
        text: result.remoteUriGrepBaseline.text,
      });
      if (result.remoteUriGrepBaseline.isError) {
        expect(result.remoteUriGrepBaseline.text).toContain("Cannot search URL output because this session cannot materialize read artifacts.");
      } else {
        expect(result.remoteUriGrepBaseline.text).toContain("REMOTE_URI_SENTINEL_FOR_SEARCH");
      }
      expect(result.remoteUriGrepRequests).toBe(result.remoteUriGrepBaselineRequests);
      expect(gateway.otherUriReads.length).toBe(result.remoteUriGrepRequests + result.remoteUriGrepBaselineRequests);
      expect(result.localFindBaseline.isError).toBe(false);
      expect(result.localFind.isError).toBe(false);
      expect(result.localFind.text).toContain("local-search-sentinel.txt");
      const localFindRanges = (text: string) => text.match(/local-search-sentinel\.txt:\d+(?:-\d+)?/g) ?? [];
      const nativeFindRanges = localFindRanges(result.localFindBaseline.text);
      expect(nativeFindRanges).toEqual(["local-search-sentinel.txt:1-2"]);
      expect(localFindRanges(result.localFind.text)).toEqual(nativeFindRanges);
      expect((await readFile(localFile, "utf8")).split(/\r?\n/)[1]).toBe("LOCAL_SENTINEL_FOR_SEARCH");
      expect(result.mixedPathGrep.isError, JSON.stringify(result.mixedPathGrep)).toBe(false);
      const mixedGrepLines: string[] = result.mixedPathGrep.text.split(/\r?\n/);
      const docsGroupStart = mixedGrepLines.findIndex(line => line.includes("d_search_positive"));
      const localGroupStart = mixedGrepLines.findIndex(line => line.includes("local-search-sentinel.txt"));
      expect(docsGroupStart).toBeGreaterThanOrEqual(0);
      expect(localGroupStart).toBeGreaterThanOrEqual(0);
      const docsGroupEnd = localGroupStart > docsGroupStart ? localGroupStart : mixedGrepLines.length;
      const localGroupEnd = docsGroupStart > localGroupStart ? docsGroupStart : mixedGrepLines.length;
      const docsGroup = visibleMarkdownText(mixedGrepLines.slice(docsGroupStart, docsGroupEnd).join("\n"));
      const localGroup = visibleMarkdownText(mixedGrepLines.slice(localGroupStart, localGroupEnd).join("\n"));
      expect(docsGroup).toContain("octo://docs/d_search_positive");
      expect(docsGroup).toContain("*5|" + POSITIVE_REASON);
      expect(localGroup).toMatch(/\*2(?:\||:)LOCAL_SENTINEL_FOR_SEARCH/);
      expect(gateway.docReads.some(read => read.id === "d_search_positive" && read.kind === "content" && read.identity === "profile-a")).toBe(true);
      expect(docsCommands).toEqual([]);
      expect(gateway.searches).toEqual([]);
      expect(gateway.enumerations).toEqual([]);
    }

    expect(gateway.enumerations).toEqual([]);
    expect(gateway.unexpected).toEqual([]);
  } finally {
    gateway.releaseCancel();
    server.stop();
    await Promise.all([
      rm(cwd, { recursive: true, force: true }),
      rm(home, { recursive: true, force: true }),
    ]);
  }
}
for (const testGroup of integrationGroups) {
  test("real OMP builtin search: " + testGroup, () => runIntegrationGroup(testGroup), 120_000);
}
