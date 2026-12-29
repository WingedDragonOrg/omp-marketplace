import { isRecord } from "./backend.ts";
import { loopTaskGuide } from "./loop-task-crud.ts";
import { scopedPath } from "./resource.ts";

const documentFields = ["title", "content"];
const fileFields = ["type", "name", "content"];
const mountedFields = ["type", ...documentFields];
export const commentFields = ["content", "attachment_ids", "suppress_expert_ids"];

export function parseCreationBody(content: string, drive: boolean) {
  let body: unknown;
  try {
    body = JSON.parse(content);
  } catch {
    throw new Error("Octo collection writes require a JSON object; read the collection's _schema for examples");
  }
  if (!isRecord(body)) throw new Error("Octo collection writes require a JSON object");
  const type = drive ? body.type : "document";
  if (type !== "file" && type !== "document" && type !== "html") {
    throw new Error("Drive type must be file, document or html");
  }
  const fields = !drive ? documentFields : type === "file" ? fileFields : mountedFields;
  const key = type === "file" ? "name" : "title";
  const name = body[key];
  if (typeof name !== "string" || !name.trim() || /[\u0000-\u001f\u007f]/.test(name)) {
    throw new Error(`Octo ${key} must be a non-empty single-line string`);
  }
  if (typeof body.content !== "string") throw new Error("Octo content must be a string");
  const extra = Object.keys(body).find(field => !fields.includes(field));
  if (extra) throw new Error(`Unsupported Octo creation field '${extra}'`);
  return { type, name, content: body.content } as const;
}

export type SchemaResource = "docs" | "html" | "document" | "folder" | "node" | "mount" | "list" | "workspace" | "content" |
  "tasks" | "task" | "comments" | "reply" | "comment";

export function resourceSchema(path: string, resource: SchemaResource) {
  const read = { tool: "read", action: "list" };
  const detail = { tool: "read", action: "get" };
  const edit = { tool: "edit", action: "hashline", requires: "read" };
  const create = { tool: "write", action: "create", format: "json" };
  const update = { tool: "write", action: "update", requires: "read" };
  const glob = { tool: "glob", action: "list URIs", path: scopedPath({ path }, "*") };
  const search = [
    { tool: "grep", action: "match readable text", resume: "Continue with nextPath and the same pattern and options" },
    { tool: "find", action: "judge relevance", resume: "Continue with nextPath and the same query and grep_keywords" },
  ];
  switch (resource) {
    case "docs":
    case "html": {
      const html = resource === "html";
      return { path, operations: [read, {
        ...create, fields: documentFields, required: documentFields,
        example: { title: "Weekly", content: html ? "<h1>Weekly</h1>" : "# Weekly" },
        effects: html ? "Publish an HTML document" : "Create a document and import Markdown",
      }, glob, ...search] };
    }
    case "document":
    case "comment":
      return { path, operations: [detail, {
        ...update, format: "text", example: resource === "comment" ? "Updated comment" : "Updated source",
        effects: resource === "comment" ? "Replace comment text; mentions may notify or trigger experts" : "Replace the full source in its original format",
      }, edit] };
    case "folder":
      return { path, operations: [read, {
        ...create, fields: fileFields, required: fileFields, type: "file",
        example: { type: "file", name: "notes.txt", content: "Notes" }, effects: "Upload a UTF-8 file",
      }, {
        ...create, type: "folder", fields: ["type", "name"], required: ["type", "name"],
        example: { type: "folder", name: "Reports" }, effects: "Create a child folder",
      }, {
        ...create, type: "upload", fields: ["type", "path", "name"], required: ["type", "path"],
        example: { type: "upload", path: "report.pdf" }, effects: "Upload a workspace file with approval",
      }, ...["document", "html"].map(type => ({
        ...create, fields: mountedFields, required: mountedFields, type,
        example: { type, title: "Notes", content: type === "html" ? "<p>Notes</p>" : "# Notes" },
        effects: "Create and mount a document; creation may succeed even if mounting fails",
      })), glob, ...search] };
    case "node":
      return { path, operations: [detail, { ...edit, action: "MV", effects: "Move or rename the node" }] };
    case "mount":
      return { path, operations: [{ tool: "write", action: "recover mount", example: "", effects: "Check or recover an existing document mount" }] };
    case "tasks":
      return { path, operations: [read, { ...create, ...loopTaskGuide("create") }, {
        tool: "read", action: "get by identifier", path: scopedPath({ path }, "OCTO-1859"),
        effects: "Resolve one exact task in this workspace. Use the returned UUID path for updates.",
      }] };
    case "task":
      return { path, operations: [detail, { ...update, format: "partial JSON", ...loopTaskGuide("update") }, edit] };
    case "comments":
    case "reply":
      return { path, operations: [read, {
        ...create, fields: commentFields, required: ["content"], example: { content: "回复内容" },
        attachment_ids: "UUID[]", suppress_expert_ids: "UUID[]", effects: "May notify members or trigger experts",
      }, ...search] };
    case "list":
      if (!path.startsWith("octo://drive/")) return { path, operations: [read] };
      return { path, operations: [read, glob, ...search.map(op => ({
        ...op, path: path.replace(/^octo:\/\/drive\/spaces\/?(?=\?|$)/, "octo://drive/"),
      }))] };
    case "content":
      return { path, operations: [{ ...detail, effects: "For a text blob, read the whole file before saving a new copy." }, {
        tool: "write", action: "save-as", path: path.replace(/\/content(?=\?|$)/, "/_actions/save-as"),
        requires: "read", fields: ["name", "content"], example: { name: "notes-v2.txt", content: "Updated text" },
        effects: "Upload a new text file in the same folder; the original node and shares stay unchanged.",
      }] };
    case "workspace":
      return { path, operations: [detail, ...search] };
  }
}
