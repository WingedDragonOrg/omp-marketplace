import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import skillGate from "./index";

test("command and read explain failed env gates without exposing their values", async () => {
	const cwd = await mkdtemp(join(tmpdir(), "omp-gate-"));
	const variable = "OMP_GATE_TEST_" + crypto.randomUUID().replaceAll("-", "");
	const sentinel = "private-test-value";
	const filePath = join(cwd, "SKILL.md");
	const hooks = new Map<string, Function>();
	let command!: Function;
	const notices: string[] = [];
	const ctx = { cwd, hasUI: true, ui: { notify: (message: string) => notices.push(message) } };
	try {
		process.env[variable] = sentinel;
		await writeFile(filePath, `---\nwhen:\n  all:\n    - env: { ${variable}: production }\n    - env: { ${variable}: '/^prod/' }\n---\n`);
		skillGate({
			pi: { getActiveSkills: () => [{ name: "deployment", filePath }] },
			on: (name: string, fn: Function) => hooks.set(name, fn),
			registerCommand: (_: string, entry: { handler: Function }) => { command = entry.handler; },
		} as unknown as Parameters<typeof skillGate>[0]);
		await command("refresh", ctx);
		const refusal = await hooks.get("tool_call")!({ toolName: "read", input: { path: "skill://deployment" } }, ctx);
		assert.equal(refusal.block, true);
		for (const diagnostic of [notices[0], refusal.reason]) {
			assert.ok(diagnostic.includes(variable));
			assert.ok(diagnostic.includes("match"));
			assert.ok(!diagnostic.includes(sentinel));
		}
		process.env[variable] = "production";
		await command("refresh", ctx);
		assert.match(notices.at(-1)!, /on\s+deployment/);
		assert.equal(await hooks.get("tool_call")!({ toolName: "read", input: { path: "skill://deployment" } }, ctx), undefined);
	} finally {
		delete process.env[variable];
		await rm(cwd, { recursive: true, force: true });
	}
});
