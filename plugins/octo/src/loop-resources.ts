import { isRecord } from "./backend.ts";
import { LoopCredentialPinConfirmedResponseError } from "./loop-backend.ts";
import { commitLoopTaskMutation, loopTaskGuide, prepareLoopTaskCreate } from "./loop-task-crud.ts";
import { request, scopedPath, type ResourceContext, type ResourceMatcher, type ResourceRoute } from "./resource.ts";
import { withDownloadFile, withUploadFile } from "./workspace-transfer.ts";

const uuid = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i;
const exampleId = "11111111-1111-4111-8111-111111111111";
const list = { tool: "read", action: "list" };
const get = { tool: "read", action: "get" };
const create = { tool: "write", action: "create" };
const taskGuide = loopTaskGuide("create");
const childGuide = {
  ...create, ...taskGuide, fields: taskGuide.fields.filter(field => field !== "parent_task_id"),
  parent: "parent_task_id is bound to the task in the path.",
};
const labelGuide = {
  ...create, fields: ["name", "color"], required: ["name"], example: { name: "Bug", color: "#cc0000" },
  effects: "Creates a workspace label. The plugin supports name and color; Fleet validates label fields.",
};
const attachGuide = {
  ...create, fields: ["label_id"], required: ["label_id"], example: { label_id: exampleId },
  effects: "Attaches an existing workspace label to this task.",
};
const projectGuide = {
  tool: "write", action: "update", required: [], example: { status: "in_progress" },
  fields: ["title", "description", "icon", "lead_type", "lead_id", "lead_octo_uid", "priority", "status"],
  priority: ["urgent", "high", "medium", "low", "none"],
  status: ["planned", "in_progress", "paused", "completed", "cancelled"],
  lead: "Use lead_type (member or expert) with lead_id (UUID), or member with lead_octo_uid. Clear with lead_type and lead_id both null.",
  effects: "Updates only supplied fields. Read this project first. Set description or icon to null to clear.",
};
const rerun = {
  tool: "write", action: "rerun", fields: ["execution_id"], required: ["execution_id"], example: { execution_id: exampleId },
  effects: "Queues a replacement execution from the selected prior execution; may start work and incur usage.",
};
const subscribe = {
  tool: "write", action: "subscribe", fields: ["user_type", "user_id"], required: [], example: {},
  user_type: ["member", "expert", "expert_team"],
  effects: "Subscribes the current principal to task notifications, or the specified user_type and user_id (workspace UUID of the actor).",
};
const cancel = {
  tool: "write", action: "cancel", fields: [], required: [], example: {},
  effects: "Requests cancellation of this task execution only; running work may be interrupted.",
};
const upload = {
  tool: "write", action: "upload", fields: ["path"], required: ["path"], example: { path: "report.pdf" },
  effects: "Uploads a workspace file to this task after approval. Use the returned attachment_id in comment attachment_ids.",
};
const download = {
  tool: "write", action: "download", fields: ["path"], required: ["path"], example: { path: "copy.pdf" },
  effects: "Verifies task membership and saves the attachment to a new workspace file after approval.",
};

type Body = Record<string, unknown>;

function checkFields(body: Body, guide: { fields: string[]; required: string[] }) {
  for (const key of Object.keys(body)) {
    if (!guide.fields.includes(key)) throw new Error(`Unsupported Loop field: ${key}`);
  }
  for (const key of guide.required) {
    if (!Object.hasOwn(body, key)) throw new Error(`Missing Loop field: ${key}`);
  }
}

export function checkUuid(value: unknown, key: string): asserts value is string {
  if (typeof value !== "string" || !uuid.test(value)) throw new Error(`Expected a UUID for ${key}`);
}

function checkProject(body: Body) {
  checkFields(body, projectGuide);
  if (!Object.keys(body).length) throw new Error("Supply at least one project field");
  if ("title" in body && (typeof body.title !== "string" || !body.title.trim())) throw new Error("Invalid project title");
  for (const key of ["description", "icon"]) {
    if (key in body && body[key] !== null && typeof body[key] !== "string") throw new Error(`Invalid project ${key}`);
  }
  for (const key of ["priority", "status"] as const) {
    const value = body[key];
    if (key in body && (typeof value !== "string" || !projectGuide[key].includes(value))) throw new Error(`Invalid project ${key}`);
  }
  if (!("lead_type" in body || "lead_id" in body || "lead_octo_uid" in body)) return;
  if ("lead_octo_uid" in body) {
    if (body.lead_type !== "member" || "lead_id" in body || typeof body.lead_octo_uid !== "string" ||
      !body.lead_octo_uid.trim() || body.lead_octo_uid.length > 128) throw new Error(projectGuide.lead);
  } else if (body.lead_type !== null || body.lead_id !== null) {
    if (body.lead_type !== "member" && body.lead_type !== "expert") throw new Error(projectGuide.lead);
    checkUuid(body.lead_id, "lead_id");
  }
}

const taskLists = {
  children: ["child", "task_id"], labels: ["label", "label_id"], timeline: ["timeline", "event_id"],
  executions: ["execution", "execution_id"], attachments: ["attachment", "attachment_id"], subscribers: ["subscriber", "user_id"],
} as const;
const pageSize = 100;

export async function* loopResourcePages(ctx: ResourceContext, args: string[], workspace: string, idField: string) {
  let count = 0;
  const seen = new Set<string>();
  let total: number | undefined;
  const { firstPage = 1, pageSize: requestedSize = pageSize, end = Infinity } = ctx.pages ?? {};
  const skipped = (firstPage - 1) * requestedSize;
  let size = requestedSize;
  for (let page = firstPage; ; page++) {
    const { data, _pagination: meta } = await request(ctx, [...args, "--page", String(page), "--page-size", String(requestedSize)]);
    if (!Array.isArray(data) || !isRecord(meta) || meta.page !== page ||
      typeof meta.total !== "number" || !Number.isSafeInteger(meta.total) || meta.total < 0 ||
      typeof meta.page_size !== "number" || !Number.isSafeInteger(meta.page_size) || meta.page_size < 1 ||
      (page > 1 && meta.page_size !== size) || (total !== undefined && meta.total !== total) ||
      data.length !== Math.min(meta.page_size, Math.max(0, meta.total - skipped - count))) {
      throw new Error("Invalid or changed Loop pagination; no partial list returned");
    }
    total = meta.total;
    size = meta.page_size;
    for (const row of data) {
      if (!isRecord(row) || (row.workspace_id !== undefined && row.workspace_id !== workspace)) {
        throw new Error("Invalid or out-of-workspace Loop record");
      }
      // Fleet exposes open records. Only use the collection's own identifier, not related task/actor IDs.
      const id = row[idField] ?? row.id;
      if (typeof id === "string") {
        const key = idField === "user_id" ? `${row.user_type}:${id}` : uuid.test(id) ? id.toLowerCase() : id;
        if (seen.has(key)) throw new Error(`Loop pagination returned a duplicate ${idField}`);
        seen.add(key);
      }
    }
    count += data.length;
    yield data as Body[];
    if (skipped + count >= Math.min(total, end)) return;
  }
}

async function readPages(ctx: ResourceContext, args: string[], workspace: string, idField: string) {
  const records: Body[] = [];
  for await (const page of loopResourcePages(ctx, args, workspace, idField)) records.push(...page);
  return records;
}

function transferPath(body: Body): string {
  checkFields(body, upload);
  if (typeof body.path !== "string" || !body.path.trim()) throw new Error("Expected a workspace file path");
  return body.path;
}

function taskFileOrExecution(
  workspace: string, task: string, item: "attachments" | "executions", sub?: string, directory?: string, action?: string,
): ResourceRoute | undefined {
  const [command, idField] = taskLists[item];
  const scope = ["--workspace-id", workspace];
  const args = ["loop", "task", command, "list", task, ...scope];
  const target = sub?.toLowerCase();
  const check = (row: Body) => {
    const id = row[idField] ?? row.id;
    checkUuid(id, idField);
    if ((row.task_id !== undefined && row.task_id !== task) ||
      (row.workspace_id !== undefined && row.workspace_id !== workspace)) {
      throw new Error(`Loop ${command} belongs to a different task or workspace`);
    }
    return id.toLowerCase();
  };
  const read = async (ctx: ResourceContext) => {
    const rows: Body[] = [];
    for await (const page of loopResourcePages(ctx, args, workspace, idField)) {
      let found: Body | undefined;
      for (const row of page) {
        const id = check(row);
        if (!target) rows.push({ ...row, uri: scopedPath(ctx, id) });
        else if (id === target) found = row;
      }
      if (found) return { ...found, uri: ctx.path };
    }
    if (target) throw new Error(`Loop ${command} ${target} not found in task ${task}`);
    return rows;
  };
  if (!target) {
    const instance = `${item}/<${idField}>`;
    if (item === "executions") return { collection: true, pageSize, schema: { operations: [list], instance }, read };
    return {
      collection: true, pageSize, operation: "action", transfer: "upload", schema: { operations: [list, upload], instance }, read,
      async write(ctx, body) {
        return withUploadFile(ctx, transferPath(body), async staged => {
          const { data } = await request(ctx, ["loop", "attachment", "upload", "--task-id", task, "--file", staged, ...scope, "--no-retry"]);
          try {
            if (!isRecord(data)) throw new Error("Missing attachment metadata");
            return { ...data, attachment_id: check(data) };
          } catch (error) {
            throw new LoopCredentialPinConfirmedResponseError(
              "Loop upload succeeded but attachment identity or ownership could not be verified. Check the task; do not repeat the upload.",
              { data }, error,
            );
          }
        });
      },
    };
  }
  if (!uuid.test(target)) return;
  if (!directory) {
    const effects = item === "executions" ? "Read this URI again to track the current execution status."
      : "Read attachment metadata. Write to _actions/download to save a copy.";
    return { schema: { operations: [{ ...get, effects }] }, read };
  }
  if (directory !== "_actions") return;
  if (item === "executions") return actions(workspace, task, action, target);
  if (!action) return {
    collection: true, schema: { operations: [list] },
    localRead: path => [{ ...download, path: scopedPath({ path }, "download") }],
  };
  if (action !== "download") return;
  return {
    operation: "action", transfer: "download", schema: { operations: [download] },
    async write(ctx, body) {
      const path = transferPath(body);
      return withDownloadFile(ctx, path, async staged => {
        await read(ctx);
        await request(ctx, ["loop", "attachment", "download", target, "--output", staged, ...scope, "--no-retry"]);
        return { attachment_id: target, path };
      });
    },
  };
}

function actions(workspace: string, task: string, name?: string, execution?: string): ResourceRoute | undefined {
  const available = execution ? [cancel] : [rerun, subscribe];
  if (name === undefined) {
    return {
      collection: true, schema: { operations: [list] },
      localRead: path => available.map(action => ({ ...action, path: scopedPath({ path }, action.action) })),
    };
  }
  const guide = available.find(item => item.action === name);
  if (!guide) return;
  return {
    operation: "action", schema: { operations: [guide] },
    async write(ctx, body) {
      checkFields(body, guide);
      const scope = ["--workspace-id", workspace, "--no-retry"];
      if (execution) {
        return (await request(ctx, ["loop", "task", "execution", "cancel", task, execution, ...scope])).data;
      }
      if (guide === rerun) {
        checkUuid(body.execution_id, "execution_id");
      } else if ("user_type" in body || "user_id" in body) {
        checkUuid(body.user_id, "user_id");
        if (typeof body.user_type !== "string" || !subscribe.user_type.includes(body.user_type)) throw new Error("Invalid user_type");
      }
      return (await request(ctx, ["loop", "task", guide.action, task, ...scope], body)).data;
    },
  };
}

export const matchLoop: ResourceMatcher = segments => {
  const [domain, root, ws, group, rawId, item, sub, directory, action] = segments;
  if (domain !== "loop" || root !== "workspaces" || !ws || !uuid.test(ws)) return;
  const workspace = ws.toLowerCase();
  const scope = ["--workspace-id", workspace];
  if (group === "labels" && segments.length === 4) {
    return {
      collection: true, operation: "create", schema: { operations: [list, labelGuide] },
      async write(ctx, body) {
        checkFields(body, labelGuide);
        for (const [key, value] of Object.entries(body)) {
          if (typeof value !== "string" || !value.trim()) throw new Error(`Invalid label ${key}`);
        }
        return (await request(ctx, ["loop", "label", "create", ...scope, "--no-retry"], body)).data;
      },
    };
  }
  if (!rawId || !uuid.test(rawId)) return;
  const id = rawId.toLowerCase();
  if ((group === "projects" || group === "experts") && segments.length === 5) {
    const kind = group === "projects" ? "project" : "expert";
    const read = async (ctx: ResourceContext) => {
      const { data } = await request(ctx, ["loop", kind, "get", id, ...scope]);
      if (!isRecord(data) || (data.workspace_id !== undefined && data.workspace_id !== workspace) ||
        (data[`${kind}_id`] ?? data.id) !== id) throw new Error(`Unexpected Loop ${kind} identity or workspace`);
      return data;
    };
    if (group === "experts") return { schema: { operations: [get] }, read };
    return {
      operation: "update", schema: { operations: [get, projectGuide] }, read,
      async write(ctx, body) {
        checkProject(body);
        return (await request(ctx, ["loop", "project", "update", id, ...scope, "--no-retry"], body)).data;
      },
    };
  }
  if (group === "expert-teams" && item === "members" && segments.length === 6) {
    return {
      collection: true, pageSize, schema: { operations: [list] },
      read: ctx => readPages(ctx, ["loop", "expert-team", "member", "list", id, ...scope], workspace, "expert_id"),
    };
  }
  if (group !== "tasks" || !item) return;
  if (item === "_actions" && segments.length <= 7) return actions(workspace, id, sub);
  if ((item === "executions" || item === "attachments") && segments.length <= 9) {
    return taskFileOrExecution(workspace, id, item, sub, directory, action);
  }
  if (segments.length !== 6) return;
  if (item === "usage") {
    return { schema: { operations: [get] }, read: async ctx => (await request(ctx, ["loop", "task", "usage", id, ...scope])).data };
  }
  if (!Object.hasOwn(taskLists, item)) return;
  const [command, idField] = taskLists[item as keyof typeof taskLists];
  const read = (ctx: ResourceContext) => readPages(ctx, ["loop", "task", command, "list", id, ...scope], workspace, idField);
  if (item === "children") {
    return {
      collection: true, pageSize, operation: "create", schema: { operations: [list, childGuide] }, read,
      async write(ctx, body) {
        checkFields(body, childGuide);
        const plan = await prepareLoopTaskCreate(workspace, { ...body, parent_task_id: id }, ctx.pin, ctx.binding, ctx.pin.identity, ctx.signal);
        return (await commitLoopTaskMutation(plan, ctx.binding, ctx.signal)).data;
      },
    };
  }
  if (item === "labels") {
    return {
      collection: true, pageSize, operation: "create", schema: { operations: [list, attachGuide] }, read,
      async write(ctx, body) {
        checkFields(body, attachGuide);
        checkUuid(body.label_id, "label_id");
        return (await request(ctx, ["loop", "task", "label", "add", id, ...scope, "--no-retry"], body)).data;
      },
    };
  }
  return { collection: true, pageSize, schema: { operations: [list] }, read };
};
