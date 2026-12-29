import { expect, test } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runOctoCliEnvelope } from "../src/backend.ts";
import { failureReceipt, receipt, resourceReceipt } from "../src/resource-router.ts";

const workspace = "11111111-1111-4111-8111-111111111111";
const id = "22222222-2222-4222-8222-222222222222";
const task = `octo://loop/workspaces/${workspace}/tasks/${id}`;
const next = "33333333-3333-4333-8333-333333333333";
const profile = "?profile=work%2BA";
const node = "octo://drive/files/9007199254740993";
const messages = "octo://im/groups/fixture/messages";

test("action verification distinguishes accepted work from the resource actually affected", () => {
  const rerun = `${task}/_actions/rerun${profile}`;
  expect(resourceReceipt("action", rerun, { execution_id: next }).links.verify).toBe(`${task}/executions/${next}${profile}`);
  for (const data of [{}, { execution_id: "../other" }]) {
    expect(resourceReceipt("action", rerun, data).links.verify).toBe(`${task}/executions${profile}`);
  }
  const attachment = resourceReceipt("create", `${task}/attachments${profile}`, { attachment_id: next });
  expect(attachment.links.verify).toBe(`${task}/attachments/${next}${profile}`);
  expect(attachment.links["_actions/download"]).toBe(`${task}/attachments/${next}/_actions/download${profile}`);
  const child = resourceReceipt("create", `${task}/children${profile}`, { task_id: next });
  expect(child.links.verify).toBe(`octo://loop/workspaces/${workspace}/tasks/${next}${profile}`);
  const sent = resourceReceipt("action", `${messages}/_actions/send-file${profile}`, { uri: `${messages}/9007199254740993${profile}` });
  expect(sent.links.context).toBe(`${messages}/9007199254740993/context${profile}`);
  expect(sent.links.verify).toBe(`${messages}/9007199254740993${profile}`);
});

test("unknown writes lead back to the scoped instance or its collection without inventing successful IDs", () => {
  for (const [path, target] of [
    [`${task}/_actions/rerun`, `${task}/executions`],
    [`${task}/executions/${next}/_actions/cancel`, `${task}/executions/${next}`],
    [`${task}/_actions/subscribe`, `${task}/subscribers`],
    [`${messages}/_actions/send-file`, messages],
    [`${messages}/7/_actions/download`, `${messages}/7`],
    [`${node}/_actions/download`, node],
    [`${node}/shares`, `${node}/shares`],
    ["octo://drive/spaces/s/folders/0/mounts/d_1", "octo://drive/spaces/s/folders/0"],
    ["octo://html/copies", "octo://html/copies"],
  ]) {
    const failed = receipt("action", path + profile, "unknown");
    expect(failed.outcome).toBe("unknown");
    expect(failed.links.verify, path).toBe(target + profile);
  }
  const metadata = { spaceId: "shared:work", parentId: "42" };
  const folder = `octo://drive/spaces/shared%3Awork/folders/42${profile}`;
  expect(failureReceipt("action", `${node}/_actions/save-as${profile}`, "unknown", {}, { node: { metadata } }).links.verify).toBe(folder);
  expect(failureReceipt("create", `${node}/copies${profile}`, "unknown", { target_space_id: "shared:work", parent_id: "42" }, undefined).links.verify).toBe(folder);
});

test("Drive uses the copied root, not a share ID or the source node, and keeps both versions addressable", () => {
  const copy = resourceReceipt("create", `${node}/copies${profile}`, { root: { id: "9007199254740995" }, total_rows: 3 });
  expect(copy.links.verify).toBe(`octo://drive/files/9007199254740995${profile}`);
  const shares = `${node}/shares${profile}`;
  expect(resourceReceipt("create", shares, { share_id: "987", drive_file_id: "9007199254740993" }).links.verify).toBe(shares);
  expect(resourceReceipt("create", shares, { doc_id: "d_one" }).links.verify).toBe(node + profile);
  const saved = resourceReceipt("action", `${node}/_actions/save-as${profile}`, {
    uri: `octo://drive/files/12${profile}`, originalUri: node + profile,
  });
  expect(saved.links.original).toBe(node + profile);
  expect(saved.links.verify).toBe(`octo://drive/files/12${profile}`);
});

test("real CLI uploads whose acknowledgments are lost are unknown and submitted just once", async () => {
  const home = await mkdtemp(join(tmpdir(), "octo-lost-upload-"));
  const source = join(home, "report.txt");
  const received: string[] = [];
  const server = Bun.serve({
    hostname: "127.0.0.1", port: 0,
    async fetch(request) {
      const file = (await request.formData()).get("file") as File;
      received.push(`${new URL(request.url).pathname}:${await file.text()}`);
      return Response.json({ error: { code: "unavailable", message: "receipt lost" } }, { status: 503 });
    },
  });
  try {
    await writeFile(source, "bytes");
    const environment = { replaceOcto: true, values: { HOME: home, OCTO_TOKEN: "bf_receipt_fixture", OCTO_API_BASE_URL: server.url.origin } };
    for (const args of [
      ["file", "upload", "--type=chat", "--file", source],
      ["loop", "attachment", "upload", "--workspace-id", workspace, "--task-id", id, "--file", source],
    ]) {
      await expect(runOctoCliEnvelope(args, undefined, undefined, environment)).rejects.toMatchObject({ certainty: "unknown" });
    }
    expect(received).toEqual(["/v1/bot/file/upload:bytes", "/fleet/api/v1/attachments:bytes"]);
  } finally {
    server.stop(true);
    await rm(home, { recursive: true, force: true });
  }
});
