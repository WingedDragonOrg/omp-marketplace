import { isRecord } from "./backend.ts";
import { loopTaskGuide } from "./loop-task-crud.ts";

export interface ListQuery {
  taskArgs: string[];
  limit?: number;
  offset?: number;
  fields?: string[];
  sort?: string;
  order?: "asc" | "desc";
}

export interface PageWindow {
  firstPage: number;
  pageSize: number;
  /** Exclusive end in the full, server-ordered collection. */
  end: number;
}

export function listEnd(query?: ListQuery): number {
  return query?.limit !== undefined && !query.sort ? (query.offset ?? 0) + query.limit : Infinity;
}

export function planPages(query: ListQuery | undefined, maxSize?: number): { pages?: PageWindow; query?: ListQuery } {
  if (!maxSize || !query || query.sort || (!query.limit && !query.offset)) return { query };
  const offset = query.offset ?? 0;
  const limit = query.limit ?? maxSize;
  let pageSize = Math.min(limit, maxSize);
  // Prefer the smallest single page covering the window; otherwise use full pages.
  while (pageSize < maxSize && offset % pageSize + limit > pageSize) pageSize++;
  const firstPage = Math.floor(offset / pageSize) + 1;
  return {
    pages: { firstPage, pageSize, end: listEnd(query) },
    query: firstPage === 1 ? query : { ...query, offset: offset % pageSize },
  };
}

const UUID = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i;
const LIST_KEYS = ["items", "entries", "spaces", "members", "data", "blobs", "docs", "files", "invites", "shares"];
const TASK_VALUES = loopTaskGuide("create");

export function parseListQuery(params: URLSearchParams, taskList: boolean): ListQuery {
  const query: ListQuery = { taskArgs: [] };
  const seen = new Set<string>();
  for (const [name, value] of params) {
    if (seen.has(name)) throw new Error(`Duplicate list parameter: ${name}`);
    seen.add(name);
    switch (name) {
      case "limit":
      case "offset": {
        const n = Number(value);
        if (!/^\d+$/.test(value) || !Number.isSafeInteger(n) || (name === "limit" && n === 0)) {
          throw new Error(`Invalid ${name}; expected a ${name === "limit" ? "positive" : "non-negative"} integer`);
        }
        query[name] = n;
        break;
      }
      case "fields":
      case "sort": {
        const fields = name === "fields" ? value.split(",") : [value];
        if (fields.some(field => !/^[a-zA-Z_][a-zA-Z0-9_]*$/.test(field) || field === "__proto__") ||
            new Set(fields).size !== fields.length) {
          throw new Error(`Invalid ${name}; expected distinct top-level field names`);
        }
        if (name === "fields") query.fields = fields;
        else query.sort = value;
        break;
      }
      case "order":
        if (value !== "asc" && value !== "desc") throw new Error("Invalid order; expected asc or desc");
        query.order = value;
        break;
      case "status":
      case "priority":
      case "assignee_id":
      case "label_ids": {
        if (!taskList) throw new Error(`${name} is only supported on Loop task lists`);
        const values = name === "assignee_id" ? [value] : value.split(",");
        const valid = name === "status" || name === "priority"
          ? values.every(item => TASK_VALUES[name].includes(item))
          : values.every(item => UUID.test(item));
        if (!valid) throw new Error(`Invalid Loop task filter: ${name}`);
        query.taskArgs.push(`--${name.replaceAll("_", "-")}`, value);
        break;
      }
      default:
        throw new Error(`Unknown list parameter: ${name}`);
    }
  }
  if (query.order && !query.sort) throw new Error("List order requires sort");
  return query;
}

export function applyListQuery(data: unknown, query: ListQuery): unknown {
  const { limit, offset = 0, fields, sort, order } = query;
  if (limit === undefined && !offset && !fields && !sort) return data;

  const key = isRecord(data) ? LIST_KEYS.find(name => Array.isArray(data[name])) : undefined;
  const list = key && isRecord(data) ? data[key] : data;
  if (!Array.isArray(list)) throw new Error("Expected an Octo collection for list parameters");
  let rows: unknown[] = list;
  if (sort) {
    const direction = order === "desc" ? -1 : 1;
    rows = rows.toSorted((a, b) => {
      const left = isRecord(a) && Object.hasOwn(a, sort) ? a[sort] : undefined;
      const right = isRecord(b) && Object.hasOwn(b, sort) ? b[sort] : undefined;
      if (left == null) return right == null ? 0 : 1;
      if (right == null) return -1;
      if (typeof left === "number" && typeof right === "number") return direction * (left - right);
      return direction * String(left).localeCompare(String(right));
    });
  }
  if (offset || limit !== undefined) rows = rows.slice(offset, limit === undefined ? undefined : offset + limit);
  if (fields) {
    rows = rows.map((row: unknown) => {
      if (!isRecord(row)) throw new Error("List fields require object records");
      const projected: Record<string, unknown> = {};
      for (const field of fields) {
        if (Object.hasOwn(row, field)) projected[field] = row[field];
      }
      return projected;
    });
  }
  return key && isRecord(data) ? { ...data, [key]: rows } : rows;
}
