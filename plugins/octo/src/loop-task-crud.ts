import { isDeepStrictEqual } from "node:util";

import { isRecord, OctoCliError } from "./backend.ts";
import {
  assertLoopCredentialPinCurrent,
  LoopCredentialPinConfirmedResponseError,
  LoopTaskMutationConfirmedCleanupError,
  LoopTaskMutationConfirmedResponseError,
  LoopTaskMutationOutcomeUnknownError,
  readLoopTaskWithCredentialPin,
  readLoopWorkspacesWithCredentialPin,
  runLoopCliWithCredentialPin,
  sameLoopIdentity,
  type LoopCredentialPin,
  type LoopCredentialPinBinding,
  type LoopIdentity,
  type LoopCredentialPinRunResult,
  type LoopRead,
} from "./loop-backend.ts";

const UUID_PATTERN = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i;
const CREATE_FIELDS: Record<string, true> = {
  title: true,
  description: true,
  due_date: true,
  start_date: true,
  status: true,
  priority: true,
  assignee_id: true,
  assignee_type: true,
  assignee_octo_uid: true,
  attachment_ids: true,
  parent_task_id: true,
  project_id: true,
};
const UPDATE_FIELDS: Record<string, true> = {
  ...CREATE_FIELDS,
  position: true,
  handoff_note: true,
  suppress_run: true,
};
const STATUS_VALUES: Record<string, true> = {
  backlog: true,
  todo: true,
  in_progress: true,
  in_review: true,
  done: true,
  blocked: true,
  cancelled: true,
};
const PRIORITY_VALUES: Record<string, true> = {
  urgent: true,
  high: true,
  medium: true,
  low: true,
  none: true,
};
const ASSIGNEE_TYPES: Record<string, true> = {
  expert: true,
  expert_team: true,
  member: true,
};

export function loopTaskGuide(operation: "create" | "update") {
  return {
    required: operation === "create" ? ["title"] : [],
    fields: Object.keys(operation === "create" ? CREATE_FIELDS : UPDATE_FIELDS),
    status: Object.keys(STATUS_VALUES),
    priority: Object.keys(PRIORITY_VALUES),
    assignee_type: Object.keys(ASSIGNEE_TYPES),
    assignment: "Use assignee_type with assignee_id or, for member, assignee_octo_uid. Assignment may trigger execution.",
    dates: "YYYY-MM-DD",
    effects: "Assignment and status changes may trigger execution or notifications.",
    example: operation === "create" ? { title: "修复登录问题" } : { priority: "medium" },
  };
}

const ASSIGNEE_FIELDS = ["assignee_id", "assignee_type", "assignee_octo_uid"] as const;
const NONPERSISTED_UPDATE_FIELDS: Record<string, true> = {
  handoff_note: true,
  suppress_run: true,
};
const taskPlansSymbol = Symbol.for("oh-my-pi.octo.loop.task-crud.prepared.v1");
const globalState = globalThis as unknown as Record<PropertyKey, unknown>;

export interface LoopTaskMutationReview {
  readonly previewAvailable: false;
  readonly notice: string;
  readonly statusMayAffectExecution: boolean;
  readonly assignmentMayAffectExecution: boolean;
  readonly executionMayBeTriggered: boolean;
  readonly cancellationMayOccur: boolean;
  readonly notificationsMayOccur: boolean;
  readonly handoffMayInvokeExecution: boolean;
  readonly suppressRunRequested: boolean;
}

export interface LoopTaskMutationPlan {
  readonly operation: "create" | "update";
  readonly workspaceId: string;
  readonly taskId?: string;
  readonly fields: Readonly<Record<string, unknown>>;
  readonly identity: LoopIdentity;
  readonly profile?: string;
  readonly gateway: string;
  readonly before?: LoopRead<Readonly<Record<string, unknown>>>;
  readonly review: LoopTaskMutationReview;
}

interface PreparedTaskMutation {
  readonly pin: LoopCredentialPin;
  readonly binding: LoopCredentialPinBinding;
  readonly identity: LoopIdentity;
  readonly fieldsFingerprint: string;
  readonly before?: LoopRead<Readonly<Record<string, unknown>>>;
}

const existingTaskPlans = globalState[taskPlansSymbol];
const preparedTaskPlans = (() => {
  if (existingTaskPlans instanceof WeakMap) {
    return existingTaskPlans as WeakMap<object, PreparedTaskMutation>;
  }
  if (existingTaskPlans !== undefined) {
    throw new Error("Invalid process-wide Loop task mutation registry");
  }
  const generated = new WeakMap<object, PreparedTaskMutation>();
  Object.defineProperty(globalThis, taskPlansSymbol, {
    value: generated,
    enumerable: false,
    writable: false,
    configurable: false,
  });
  return generated;
})();

function taskErrorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function cloneAndFreeze<T>(value: T): T {
  if (value === null || typeof value !== "object") return value;
  if (Array.isArray(value)) {
    return Object.freeze(value.map((item) => cloneAndFreeze(item))) as T;
  }
  const copy: Record<string, unknown> = {};
  for (const [key, child] of Object.entries(value as Record<string, unknown>)) {
    copy[key] = cloneAndFreeze(child);
  }
  return Object.freeze(copy) as T;
}

function freezeLoopRead<T>(snapshot: LoopRead<T>): LoopRead<T> {
  return Object.freeze({
    data: cloneAndFreeze(snapshot.data),
    identity: snapshot.identity,
    ...(snapshot.profile !== undefined ? { profile: snapshot.profile } : {}),
    gateway: snapshot.gateway,
    ...(snapshot._pagination !== undefined ? { _pagination: cloneAndFreeze(snapshot._pagination) } : {}),
  });
}

function normalizeTaskFields(value: unknown, operation: "create" | "update"): Readonly<Record<string, unknown>> {
  if (!isRecord(value)) throw new Error(`Loop task ${operation} content must be a JSON object`);
  const allowed = operation === "create" ? CREATE_FIELDS : UPDATE_FIELDS;
  const fields: Record<string, unknown> = {};

  for (const [key, field] of Object.entries(value)) {
    if (!Object.hasOwn(allowed, key)) throw new Error(`Unsupported Loop task ${operation} field '${key}'`);
    if (field === undefined) throw new Error(`Loop task field '${key}' cannot be undefined`);
    switch (key) {
      case "title":
        if (typeof field !== "string" || field.trim().length === 0) {
          throw new Error("Loop task title must be a non-empty string");
        }
        fields[key] = field;
        break;
      case "description":
      case "handoff_note":
        if (typeof field !== "string") throw new Error(`Loop task field '${key}' must be a string`);
        fields[key] = field;
        break;
      case "assignee_octo_uid":
        if (typeof field !== "string") {
          throw new Error("Loop task assignee_octo_uid must be a string");
        }
        fields[key] = field;
        break;
      case "due_date":
      case "start_date":
        if (operation === "update" && field === null) {
          fields[key] = null;
          break;
        }
        if (typeof field !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(field)) {
          throw new Error(`Loop task field '${key}' must use YYYY-MM-DD`);
        }
        if (new Date(`${field}T00:00:00Z`).toISOString().slice(0, 10) !== field) {
          throw new Error(`Loop task field '${key}' is not a valid calendar date`);
        }
        fields[key] = field;
        break;
      case "status":
        if (typeof field !== "string" || !Object.hasOwn(STATUS_VALUES, field)) {
          throw new Error("Loop task status must be a CLI-supported lifecycle status");
        }
        fields[key] = field;
        break;
      case "priority":
        if (typeof field !== "string" || !Object.hasOwn(PRIORITY_VALUES, field)) {
          throw new Error("Loop task priority must be a CLI-supported priority");
        }
        fields[key] = field;
        break;
      case "assignee_type":
        if (operation === "update" && field === null) {
          fields[key] = null;
          break;
        }
        if (typeof field !== "string" || !Object.hasOwn(ASSIGNEE_TYPES, field)) {
          throw new Error("Loop task assignee_type must be expert, expert_team, or member");
        }
        fields[key] = field;
        break;
      case "assignee_id":
      case "parent_task_id":
      case "project_id":
        if (operation === "update" && field === null) {
          fields[key] = null;
          break;
        }
        if (typeof field !== "string" || !UUID_PATTERN.test(field)) {
          throw new Error(`Loop task field '${key}' must be a UUID${operation === "update" ? " or null" : ""}`);
        }
        fields[key] = field.toLowerCase();
        break;
      case "attachment_ids":
        if (!Array.isArray(field) || field.some((id) => typeof id !== "string" || !UUID_PATTERN.test(id))) {
          throw new Error("Loop task attachment_ids must be an array of UUID strings");
        }
        fields[key] = Object.freeze(field.map((id) => (id as string).toLowerCase()));
        break;
      case "position":
        if (typeof field !== "number" || !Number.isFinite(field)) {
          throw new Error("Loop task position must be a finite number");
        }
        fields[key] = field;
        break;
      case "suppress_run":
        if (typeof field !== "boolean") throw new Error("Loop task suppress_run must be a boolean");
        fields[key] = field;
        break;
    }
  }

  if (operation === "create" && (typeof fields.title !== "string" || fields.title.trim().length === 0)) {
    throw new Error("Loop task creation requires a non-empty title");
  }
  if (operation === "update" && Object.keys(fields).length === 0) {
    throw new Error("Loop task update requires at least one mutable field");
  }
  if (Object.hasOwn(fields, "assignee_id") && Object.hasOwn(fields, "assignee_octo_uid")) {
    throw new Error("Loop task assignee_id and assignee_octo_uid cannot be combined");
  }
  if (Object.hasOwn(fields, "assignee_octo_uid") && fields.assignee_type !== "member") {
    throw new Error("Loop task assignee_octo_uid requires assignee_type=member");
  }
  if (
    Object.hasOwn(fields, "assignee_type") && fields.assignee_type !== null &&
    !Object.hasOwn(fields, "assignee_id") && !Object.hasOwn(fields, "assignee_octo_uid")
  ) {
    throw new Error("Loop task assignee_type requires an assignee selector");
  }
  if (
    operation === "update" &&
    (fields.assignee_type === null || fields.assignee_id === null) &&
    !(fields.assignee_type === null && fields.assignee_id === null)
  ) {
    throw new Error("Clearing a Loop task assignee requires both assignee_type and assignee_id to be null");
  }
  return Object.freeze(fields);
}

function copyBinding(binding: LoopCredentialPinBinding): LoopCredentialPinBinding {
  if (
    !binding || typeof binding !== "object" ||
    !binding.manager || typeof binding.manager !== "object" ||
    !binding.session || typeof binding.session !== "object" ||
    !Number.isSafeInteger(binding.generation) || binding.generation < 0 ||
    typeof binding.callId !== "string" || binding.callId.length === 0
  ) {
    throw new Error("A Loop task mutation requires manager, session, generation, and callId binding");
  }
  return Object.freeze({
    manager: binding.manager,
    session: binding.session,
    generation: binding.generation,
    callId: binding.callId,
  });
}

function bindingMatches(left: LoopCredentialPinBinding, right: LoopCredentialPinBinding): boolean {
  return left.manager === right.manager && left.session === right.session &&
    left.generation === right.generation && left.callId === right.callId;
}

function assertPinnedReadScope(
  actual: LoopRead<Readonly<Record<string, unknown>>>,
  identity: LoopIdentity,
  profile: string | undefined,
  gateway: string,
): void {
  if (
    !sameLoopIdentity(actual.identity, identity) ||
    actual.profile !== profile ||
    actual.gateway !== gateway
  ) {
    throw new Error("The Loop task identity, profile, or gateway changed; no task write was submitted");
  }
}

function makeReview(
  operation: "create" | "update",
  fields: Readonly<Record<string, unknown>>,
  before?: LoopRead<Readonly<Record<string, unknown>>>,
): LoopTaskMutationReview {
  const statusMayAffectExecution = Object.hasOwn(fields, "status") &&
    (operation === "create" || !isDeepStrictEqual(fields.status, before?.data.status));
  const assignmentMayAffectExecution = ASSIGNEE_FIELDS.some((field) =>
    Object.hasOwn(fields, field) &&
    (operation === "create" || !isDeepStrictEqual(fields[field], before?.data[field]))
  );
  const handoffMayInvokeExecution = Object.hasOwn(fields, "handoff_note");
  const suppressRunRequested = fields.suppress_run === true;
  return Object.freeze({
    previewAvailable: false,
    notice: "octo-cli has no task mutation preview; execution, cancellation, and notification effects are not authoritatively previewed.",
    statusMayAffectExecution,
    assignmentMayAffectExecution,
    executionMayBeTriggered: operation === "create" || statusMayAffectExecution ||
      assignmentMayAffectExecution || handoffMayInvokeExecution || fields.suppress_run === false,
    cancellationMayOccur: statusMayAffectExecution && fields.status === "cancelled",
    notificationsMayOccur: operation === "create" || statusMayAffectExecution ||
      assignmentMayAffectExecution || handoffMayInvokeExecution,
    handoffMayInvokeExecution,
    suppressRunRequested,
  });
}

function makePlan(
  operation: "create" | "update",
  workspaceId: string,
  taskId: string | undefined,
  fields: Readonly<Record<string, unknown>>,
  pin: LoopCredentialPin,
  binding: LoopCredentialPinBinding,
  before?: LoopRead<Readonly<Record<string, unknown>>>,
): LoopTaskMutationPlan {
  const frozenBefore = before ? freezeLoopRead(before) : undefined;
  const plan: LoopTaskMutationPlan = Object.freeze({
    operation,
    workspaceId,
    ...(taskId !== undefined ? { taskId } : {}),
    fields,
    identity: pin.identity,
    ...(pin.profile !== undefined ? { profile: pin.profile } : {}),
    gateway: pin.gateway,
    ...(frozenBefore !== undefined ? { before: frozenBefore } : {}),
    review: makeReview(operation, fields, frozenBefore),
  });
  preparedTaskPlans.set(plan, {
    pin,
    binding: copyBinding(binding),
    identity: pin.identity,
    fieldsFingerprint: JSON.stringify(fields),
    ...(frozenBefore !== undefined ? { before: frozenBefore } : {}),
  });
  return plan;
}

function assertWorkspaceAccess(
  workspaces: LoopRead<readonly Readonly<Record<string, unknown>>[]>,
  workspaceId: string,
  pin: LoopCredentialPin,
): void {
  if (
    !sameLoopIdentity(workspaces.identity, pin.identity) ||
    workspaces.profile !== pin.profile ||
    workspaces.gateway !== pin.gateway
  ) {
    throw new Error("The Loop workspace identity, profile, or gateway differs from the credential pin");
  }
  if (!workspaces.data.some((workspace) =>
    typeof workspace.workspace_id === "string" && workspace.workspace_id.toLowerCase() === workspaceId
  )) {
    throw new Error(`Loop workspace ${workspaceId} is not accessible to the pinned identity`);
  }
}

export async function prepareLoopTaskCreate(
  workspaceId: string,
  fields: unknown,
  pin: LoopCredentialPin,
  binding: LoopCredentialPinBinding,
  expectedIdentity?: LoopIdentity,
  signal?: AbortSignal,
): Promise<LoopTaskMutationPlan> {
  if (!UUID_PATTERN.test(workspaceId)) throw new Error("Invalid Loop task workspace UUID");
  const selectedWorkspace = workspaceId.toLowerCase();
  const normalized = normalizeTaskFields(fields, "create");
  await assertLoopCredentialPinCurrent(pin, binding, signal);
  if (expectedIdentity && !sameLoopIdentity(expectedIdentity, pin.identity)) {
    throw new Error("The Loop task create identity differs from the caller's approved identity");
  }
  const workspaces = await readLoopWorkspacesWithCredentialPin(pin, binding, signal);
  assertWorkspaceAccess(workspaces, selectedWorkspace, pin);
  return makePlan("create", selectedWorkspace, undefined, normalized, pin, binding);
}

export async function prepareLoopTaskUpdate(
  workspaceId: string,
  taskId: string,
  snapshot: LoopRead<Readonly<Record<string, unknown>>>,
  fields: unknown,
  pin: LoopCredentialPin,
  binding: LoopCredentialPinBinding,
  expectedIdentity?: LoopIdentity,
  signal?: AbortSignal,
): Promise<LoopTaskMutationPlan> {
  if (!UUID_PATTERN.test(workspaceId) || !UUID_PATTERN.test(taskId)) {
    throw new Error("Invalid Loop task workspace or task UUID");
  }
  const selectedWorkspace = workspaceId.toLowerCase();
  const selectedTask = taskId.toLowerCase();
  const normalized = normalizeTaskFields(fields, "update");
  if (
    !snapshot || !isRecord(snapshot.data) ||
    typeof snapshot.data.task_id !== "string" || snapshot.data.task_id.toLowerCase() !== selectedTask ||
    snapshot.data.workspace_id !== undefined &&
      (typeof snapshot.data.workspace_id !== "string" || snapshot.data.workspace_id.toLowerCase() !== selectedWorkspace) ||
    !sameLoopIdentity(snapshot.identity, pin.identity) ||
    snapshot.profile !== pin.profile || snapshot.gateway !== pin.gateway
  ) {
    throw new Error("The Loop task read snapshot does not match the pinned workspace, task, identity, or gateway");
  }
  await assertLoopCredentialPinCurrent(pin, binding, signal);
  if (expectedIdentity && !sameLoopIdentity(expectedIdentity, pin.identity)) {
    throw new Error("The Loop task update identity differs from the caller's approved identity");
  }
  const current = await readLoopTaskWithCredentialPin(selectedWorkspace, selectedTask, pin, binding, signal);
  assertPinnedReadScope(current, pin.identity, pin.profile, pin.gateway);
  if (!isDeepStrictEqual(snapshot.data, current.data)) {
    throw new Error("The Loop task changed since it was read; re-read the latest task before writing");
  }
  return makePlan("update", selectedWorkspace, selectedTask, normalized, pin, binding, snapshot);
}

function taskResponse(
  value: unknown,
  workspaceId: string,
  expectedTaskId?: string,
): Readonly<Record<string, unknown>> {
  if (!isRecord(value)) throw new Error("octo-cli returned an invalid Loop task mutation response");
  let taskId = expectedTaskId;
  if (value.task_id !== undefined) {
    if (typeof value.task_id !== "string" || !UUID_PATTERN.test(value.task_id)) {
      throw new Error("octo-cli returned a task mutation response with an invalid task_id");
    }
    const responseTaskId = value.task_id.toLowerCase();
    if (expectedTaskId && responseTaskId !== expectedTaskId) {
      throw new Error("octo-cli returned a different Loop task than requested");
    }
    taskId = responseTaskId;
  }
  if (!taskId) throw new Error("octo-cli did not return a task_id for the created task");
  if (
    value.workspace_id !== undefined &&
    (typeof value.workspace_id !== "string" || value.workspace_id.toLowerCase() !== workspaceId)
  ) {
    throw new Error("octo-cli returned a task mutation response for a different workspace");
  }
  return cloneAndFreeze({
    ...value,
    task_id: taskId,
    ...(value.workspace_id !== undefined ? { workspace_id: workspaceId } : {}),
  });
}

function assertFieldsApplied(
  observed: Readonly<Record<string, unknown>>,
  fields: Readonly<Record<string, unknown>>,
): void {
  for (const [key, expected] of Object.entries(fields)) {
    if (Object.hasOwn(NONPERSISTED_UPDATE_FIELDS, key)) continue;
    const actual = observed[key];
    if (expected === null) {
      if (actual !== null && actual !== undefined) {
        throw new Error(`Loop task field '${key}' was not cleared as requested`);
      }
    } else if (!isDeepStrictEqual(actual, expected)) {
      throw new Error(`Loop task field '${key}' does not match the submitted value`);
    }
  }
}

function unknownTaskMutation(
  operation: "create" | "update",
  error: unknown,
): LoopTaskMutationOutcomeUnknownError {
  if (error instanceof LoopTaskMutationOutcomeUnknownError) return error;
  const diagnostics = taskErrorText(error);
  return new LoopTaskMutationOutcomeUnknownError(
    operation,
    `Loop task ${operation} outcome is unknown: ${diagnostics}; re-read the task to verify its current state. Do not retry automatically.`,
    error,
  );
}

export async function commitLoopTaskMutation(
  plan: LoopTaskMutationPlan,
  binding: LoopCredentialPinBinding,
  signal?: AbortSignal,
): Promise<LoopRead<Readonly<Record<string, unknown>>>> {
  if (!plan || typeof plan !== "object") throw new Error("Invalid Loop task mutation plan");
  const prepared = preparedTaskPlans.get(plan);
  if (!prepared) throw new Error("Loop task mutation plan is not a verified, unused plan");
  preparedTaskPlans.delete(plan);
  const selectedBinding = copyBinding(binding);
  if (!bindingMatches(prepared.binding, selectedBinding)) {
    throw new Error("Loop task mutation plan belongs to a different manager, session, generation, or call");
  }
  if (
    plan.operation !== (prepared.before ? "update" : "create") ||
    !UUID_PATTERN.test(plan.workspaceId) ||
    !sameLoopIdentity(plan.identity, prepared.identity) ||
    plan.profile !== prepared.pin.profile ||
    plan.gateway !== prepared.pin.gateway ||
    JSON.stringify(plan.fields) !== prepared.fieldsFingerprint ||
    !isDeepStrictEqual(plan.before?.data, prepared.before?.data) ||
    (plan.before !== undefined && prepared.before !== undefined &&
      !sameLoopIdentity(plan.before.identity, prepared.before.identity))
  ) {
    throw new Error("Loop task mutation request or snapshot changed after preparation");
  }

  await assertLoopCredentialPinCurrent(prepared.pin, selectedBinding, signal);
  if (prepared.before) {
    if (!plan.taskId) throw new Error("Loop task update plan has no task target");
    const current = await readLoopTaskWithCredentialPin(
      plan.workspaceId,
      plan.taskId,
      prepared.pin,
      selectedBinding,
      signal,
    );
    assertPinnedReadScope(current, prepared.identity, prepared.pin.profile, prepared.pin.gateway);
    if (!isDeepStrictEqual(current.data, prepared.before.data)) {
      throw new Error("The Loop task changed since it was read; re-read the latest task before writing");
    }
  } else {
    const workspaces = await readLoopWorkspacesWithCredentialPin(prepared.pin, selectedBinding, signal);
    assertWorkspaceAccess(workspaces, plan.workspaceId, prepared.pin);
  }
  await assertLoopCredentialPinCurrent(prepared.pin, selectedBinding, signal);

  const args = plan.operation === "create"
    ? ["loop", "task", "create", "--workspace-id", plan.workspaceId, "--data", "@-"]
    : ["loop", "task", "update", plan.taskId!, "--workspace-id", plan.workspaceId, "--data", "@-"];
  let result: LoopCredentialPinRunResult;
  try {
    result = await runLoopCliWithCredentialPin(
      args,
      JSON.stringify(plan.fields),
      prepared.pin,
      selectedBinding,
      signal,
    );
  } catch (error) {
    if (
      error instanceof LoopTaskMutationOutcomeUnknownError ||
      error instanceof LoopTaskMutationConfirmedResponseError
    ) {
      throw error;
    }
    if (error instanceof LoopCredentialPinConfirmedResponseError) {
      throw new LoopTaskMutationConfirmedResponseError(
        plan.operation,
        error.diagnostics,
        error.result,
        error,
      );
    }
    if (error instanceof OctoCliError && error.certainty === "rejected") throw error;
    throw unknownTaskMutation(plan.operation, error);
  }

  const responseResult = { data: result.envelope.data };
  if (result.cleanupFailed) {
    throw new LoopTaskMutationConfirmedCleanupError(plan.operation, result.cleanupError, responseResult);
  }

  let responseTask: Readonly<Record<string, unknown>>;
  try {
    responseTask = taskResponse(result.envelope.data, plan.workspaceId, plan.taskId);
  } catch (error) {
    throw new LoopTaskMutationConfirmedResponseError(
      plan.operation,
      `Loop task ${plan.operation} was confirmed by octo-cli, but its response could not be validated: ${taskErrorText(error)}`,
      responseResult,
      error,
    );
  }

  try {
    const observed = await readLoopTaskWithCredentialPin(
      plan.workspaceId,
      responseTask.task_id as string,
      prepared.pin,
      selectedBinding,
      signal,
    );
    assertPinnedReadScope(observed, prepared.identity, prepared.pin.profile, prepared.pin.gateway);
    assertFieldsApplied(observed.data, plan.fields);
    return observed;
  } catch (error) {
    throw new LoopTaskMutationConfirmedResponseError(
      plan.operation,
      `Loop task ${plan.operation} was confirmed by octo-cli, but post-write verification failed: ${taskErrorText(error)}`,
      responseResult,
      error,
    );
  }
}

export {
  LoopTaskMutationConfirmedCleanupError,
  LoopTaskMutationConfirmedResponseError,
  LoopTaskMutationOutcomeUnknownError,
};
