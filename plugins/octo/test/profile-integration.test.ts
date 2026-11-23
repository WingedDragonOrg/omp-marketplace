import { expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

test("Octo CLI profiles override environment credentials and keep document edits profile-scoped", async () => {
  const home = await mkdtemp(join(tmpdir(), "omp-octo-profile-"));
  const identities: string[] = [];
  const writes: string[] = [];
  const identityMarkers = new Map([
    ["Bearer bf_default_fixture", "default"],
    ["Bearer bf_other_fixture", "other"],
    ["Bearer bf_env_fixture", "environment"],
    ["Bearer bf_alias_fixture", "environment-alias"],
    ["Bearer bf_task_fixture", "task"],
  ]);
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch(request) {
      const authorization = request.headers.get("authorization") ?? "";
      identities.push(identityMarkers.get(authorization) ?? "unexpected");
      const url = new URL(request.url);
      if (request.method !== "GET") writes.push(`${request.method} ${url.pathname}`);
      if (url.pathname === "/v1/bot/docs/d_profile") {
        return Response.json({ docId: "d_profile", docType: "doc", title: "Fixture", role: "reader" });
      }
      if (url.pathname === "/v1/bot/docs/d_profile/content") {
        return Response.json({ docId: "d_profile", doc: { type: "doc", content: [{ type: "paragraph", content: [{ type: "text", text: "Fixture" }] }] }, schemaVersion: 1, baseVersion: "v1" });
      }
      return new Response("unexpected request", { status: 404 });
    },
  });
  const env: Record<string, string | undefined> = {
    ...process.env,
    HOME: home,
    OCTO_CONFIG_DIR: join(home, ".octo-cli"),
    OCTO_API_BASE_URL: `http://127.0.0.1:${server.port}`,
  };
  delete env.OCTO_TOKEN;
  delete env.OCTO_BOT_TOKEN;
  delete env.OCTO_BOT_ID;
  delete env.OCTO_TASK_TOKEN;
  delete env.OCTO_CREDENTIAL_MODE;
  try {
    for (const [profile, bot, token] of [["default", "ob_default", "bf_default_fixture"], ["other", "ob_other", "bf_other_fixture"]]) {
      const login = Bun.spawn(["octo-cli", "auth", "login", "--profile", profile, "--bot-id", bot, "--with-token"], { env, stdin: "pipe", stdout: "pipe", stderr: "pipe" });
      login.stdin.write(`${token}\n`);
      login.stdin.end();
      const [exitCode] = await Promise.all([new Response(login.stdout).text(), new Response(login.stderr).text(), login.exited]).then(([, , code]) => [code] as const);
      expect(exitCode).toBe(0);
    }
    const backend = resolve(import.meta.dir, "../src/backend.ts");
    const program = `import { readDocument } from ${JSON.stringify(backend)}; const doc = await readDocument("d_profile"); console.log(doc.text);`;
    const cases = [
      { vars: {}, identity: "default" },
      { vars: { OCTO_BOT_ID: "ob_other" }, identity: "other" },
      { vars: { OCTO_TOKEN: "bf_env_fixture", OCTO_BOT_ID: "ob_other" }, identity: "environment" },
      { vars: { OCTO_BOT_TOKEN: "bf_alias_fixture", OCTO_BOT_ID: "ob_other" }, identity: "environment-alias" },
    ];
    for (const entry of cases) {
      identities.length = 0;
      const child = Bun.spawn([process.execPath, "-e", program], { env: { ...env, ...entry.vars }, stdout: "pipe", stderr: "pipe" });
      const [stdout, stderr, exitCode] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
      expect({ exitCode, stdout, stderr }).toEqual({ exitCode: 0, stdout: "Fixture\n", stderr: "" });
      expect(identities).toEqual([entry.identity, entry.identity]);
    }

    identities.length = 0;
    const explicitProfileProgram = `import { readDocument } from ${JSON.stringify(backend)}; const doc = await readDocument("d_profile", undefined, "other"); console.log(doc.text);`;
    const explicit = Bun.spawn([process.execPath, "-e", explicitProfileProgram], {
      env: { ...env, OCTO_TOKEN: "bf_env_fixture", OCTO_BOT_ID: "ob_other" },
      stdout: "pipe",
      stderr: "pipe",
    });
    const [explicitStdout, explicitStderr, explicitExit] = await Promise.all([
      new Response(explicit.stdout).text(),
      new Response(explicit.stderr).text(),
      explicit.exited,
    ]);
    expect({ explicitExit, explicitStdout, explicitStderr }).toEqual({
      explicitExit: 0,
      explicitStdout: "Fixture\n",
      explicitStderr: "",
    });
    expect(identities).toEqual(["other", "other"]);

    identities.length = 0;
    const mismatchProgram = `import { readDocument, writeDocument } from ${JSON.stringify(backend)}; const doc = await readDocument("d_profile", undefined, "default"); try { await writeDocument(doc, "Changed", undefined, "other"); throw new Error("cross-profile write unexpectedly succeeded"); } catch (error) { if (!(error instanceof Error) || !error.message.includes("selected Octo profile")) throw error; } console.log("rejected");`;
    const mismatch = Bun.spawn([process.execPath, "-e", mismatchProgram], {
      env: { ...env, OCTO_TOKEN: "bf_env_fixture", OCTO_BOT_ID: "ob_other" },
      stdout: "pipe",
      stderr: "pipe",
    });
    const [mismatchStdout, mismatchStderr, mismatchExit] = await Promise.all([
      new Response(mismatch.stdout).text(),
      new Response(mismatch.stderr).text(),
      mismatch.exited,
    ]);
    expect({ mismatchExit, mismatchStdout, mismatchStderr }).toEqual({
      mismatchExit: 0,
      mismatchStdout: "rejected\n",
      mismatchStderr: "",
    });
    expect(identities).toEqual(["default", "default"]);
    expect(writes).toEqual([]);

    identities.length = 0;
    const taskExplicit = Bun.spawn([process.execPath, "-e", explicitProfileProgram], {
      env: { ...env, OCTO_CREDENTIAL_MODE: "task", OCTO_TASK_TOKEN: "bf_task_fixture" },
      stdout: "pipe",
      stderr: "pipe",
    });
    const [taskOutput, taskError, taskExit] = await Promise.all([
      new Response(taskExplicit.stdout).text(),
      new Response(taskExplicit.stderr).text(),
      taskExplicit.exited,
    ]);
    expect(taskExit).not.toBe(0);
    expect(taskError).toContain("Explicit Octo profiles are unavailable in task credential mode");
    expect(`${taskOutput}${taskError}`).not.toContain("bf_task_fixture");
    expect(identities).toEqual([]);

    const task = Bun.spawn([process.execPath, "-e", program], {
      env: { ...env, OCTO_CREDENTIAL_MODE: "task", OCTO_TASK_TOKEN: "bf_task_fixture" },
      stdout: "pipe",
      stderr: "pipe",
    });
    const [taskErrorImplicit, taskExitImplicit] = await Promise.all([new Response(task.stderr).text(), task.exited]);
    expect(taskExitImplicit).not.toBe(0);
    expect(taskErrorImplicit).toContain("OCTO_CREDENTIAL_MODE=task only allows Loop commands");
    expect(taskErrorImplicit).not.toContain("bf_task_fixture");
    expect(identities).toEqual([]);
  } finally {
    server.stop();
    await rm(home, { recursive: true, force: true });
  }
}, 30000);
