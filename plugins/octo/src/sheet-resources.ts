import { isRecord } from "./backend.ts";
import { request, type ResourceContext, type ResourceMatcher } from "./resource.ts";

function coordinate(address: string) {
  const match = /^([A-Z]{1,2})([1-9]\d{0,4})$/.exec(address);
  if (!match) return;
  let column = 0;
  for (const letter of match[1]) column = column * 26 + letter.charCodeAt(0) - 64;
  const row = Number(match[2]);
  if (column <= 100 && row <= 10000) return { row: row - 1, column: column - 1 };
}

function validCell(cell: unknown): boolean {
  if (cell === null) return true;
  if (!isRecord(cell)) return false;
  const keys = Object.keys(cell);
  return keys.length > 0 && keys.every((key) => {
    const value = cell[key];
    switch (key) {
      case "v": return value === null || typeof value === "string" || typeof value === "boolean" || Number.isFinite(value);
      case "f": return typeof value === "string";
      case "s": case "p": return isRecord(value);
      case "t": return Number.isFinite(value);
      default: return false;
    }
  });
}

export const matchSheets: ResourceMatcher = (segments) => {
  const [domain, docId, collection, sheetId, resource, range] = segments;
  if (domain !== "docs" || collection !== "sheets" || !docId || docId === "_schema" || !/^[\w][\w-]*$/.test(docId)) return;
  if (segments.length === 3) {
    return {
      collection: true,
      schema: { operations: [{ tool: "read", action: "list", description: "Worksheet IDs, names, order and grid sizes. Read <sheetId>/ranges/A1:F20 for cells." }] },
      async read(ctx) {
        const { data } = await request(ctx, ["docs", "sheet", "list", docId]);
        if (!isRecord(data) || data.docId !== docId || !Array.isArray(data.items)) throw new Error("Invalid worksheet directory");
        return data.items;
      },
    };
  }
  if (segments.length !== 6 || resource !== "ranges" || !sheetId || !/^[\w-]{1,64}$/.test(sheetId) || !range) return;
  const corners = range.split(":");
  if (corners.length !== 2) return;
  const start = coordinate(corners[0]);
  const end = coordinate(corners[1]);
  if (!start || !end || start.row > end.row || start.column > end.column) return;

  const prefix = `${sheetId}!`;
  const inRange = (key: string) => {
    if (!key.startsWith(prefix)) return false;
    const indices = /^(0|[1-9]\d{0,3}):(0|[1-9]\d?)$/.exec(key.slice(prefix.length));
    if (!indices) return false;
    const row = Number(indices[1]);
    const column = Number(indices[2]);
    return start.row <= row && row <= end.row && start.column <= column && column <= end.column;
  };

  return {
    operation: "update",
    schema: {
      operations: [
        { tool: "read", action: "get", description: "Sparse cells in an inclusive rectangle within A1:CV10000 and the workbook baseVersion." },
        {
          tool: "write", action: "update", required: ["cells"],
          fields: { cells: `Nonempty map keyed ${prefix}row:col (absolute, zero-based, inside ${range}). Values: null or a nonempty {v?: string|number|boolean|null, f?: string, s?: object, p?: object, t?: number}.` },
          example: { cells: { [`${prefix}${start.row}:${start.column}`]: { v: "Example" } } },
          effects: "Read this range first. One version-guarded batch replaces listed cells, including styles and formulas; null deletes. Unlisted cells stay unchanged. Setting a cell may grow the grid.",
        },
      ],
    },
    async read(ctx: ResourceContext) {
      // The CLI scopes by worksheet, not rectangle. Filter each page before retaining cells.
      const cells: Record<string, unknown> = {};
      const cursors = new Set<string>();
      let cursor: string | undefined;
      let baseVersion: string | undefined;
      for (;;) {
        const args = ["docs", "sheet", "get", docId, `--sheet-id=${sheetId}`, "--limit", "1000"];
        if (cursor) args.push(`--cursor=${cursor}`);
        const { data } = await request(ctx, args);
        if (!isRecord(data) || data.docId !== docId || data.sheetId !== sheetId || !isRecord(data.sheetCells) ||
          typeof data.hasMore !== "boolean" || typeof data.baseVersion !== "string" || !data.baseVersion) {
          throw new Error("Invalid worksheet page; scoped and paged sheet reads are required");
        }
        if (baseVersion && data.baseVersion !== baseVersion) throw new Error("Worksheet changed between pages; read the range again");
        baseVersion = data.baseVersion;
        for (const key in data.sheetCells) {
          if (inRange(key)) cells[key] = data.sheetCells[key];
        }
        if (!data.hasMore) return { docId, sheetId, range, baseVersion, cells };
        if (typeof data.nextCursor !== "string" || !data.nextCursor || cursors.has(data.nextCursor)) {
          throw new Error("Missing or repeated worksheet cursor");
        }
        cursor = data.nextCursor;
        cursors.add(cursor);
      }
    },
    async write(ctx, body, snapshot) {
      if (!isRecord(snapshot) || snapshot.docId !== docId || snapshot.sheetId !== sheetId || snapshot.range !== range ||
        typeof snapshot.baseVersion !== "string" || !snapshot.baseVersion) {
        throw new Error("Read the same range first to obtain its versioned snapshot");
      }
      if (Object.keys(body).length !== 1 || !isRecord(body.cells) || !Object.keys(body.cells).length) {
        throw new Error("Expected only a nonempty cells map");
      }
      for (const key in body.cells) {
        if (!inRange(key)) throw new Error(`Cell key must use ${prefix}row:col inside range ${range}`);
        if (!validCell(body.cells[key])) throw new Error(`Invalid cells entry ${key}: use {v,f,s,p,t} or null`);
      }
      const { data } = await request(ctx, ["docs", "sheet", "edit", docId, `--base-version=${snapshot.baseVersion}`], body);
      return data;
    },
  };
};
