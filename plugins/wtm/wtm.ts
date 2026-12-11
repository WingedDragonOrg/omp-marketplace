// /wtm — Git worktree lifecycle and Worktrunk merge integration for Oh My Pi.
//
// Worktrunk is used for create/reuse, list, remove, hooks,
// approvals, configured worktree paths, and merge. Existing lifecycle commands
// retain a native Git fallback; merge requires Worktrunk.
//
// OMP owns session migration through its built-in `/move`. Worktrunk owns Git
// lifecycle operations. A cleanup-enabled merge runs the whole Worktrunk pipeline
// in one invocation — Worktrunk removes the source worktree and branch — and then
// prepares a `/move` handoff; self removal deletes its source first, then prepares
// the handoff. Merge pre-checks conflicts in a sandboxed object store, so a
// conflicting source stops before Worktrunk touches the repository.
//
// `OMP_WORKTREE_DIR` overrides Worktrunk's configured path for new worktrees
// while preserving the historical <repo>-<branch-slug> layout.

import type { ExtensionAPI } from "@oh-my-pi/pi-coding-agent";
import * as path from "node:path";
import { homedir, tmpdir } from "node:os";
import { accessSync, constants, copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, realpathSync, rmSync } from "node:fs";

const HELP = `Usage:
  /wtm init                        ask the agent to initialize .config/wt.toml
  /wtm [branch] [--base <ref>]     create/reuse worktree + prepare /move
  /wtm list                        list this repo's worktrees
  /wtm rm <name|path> [-f] [-y]    remove one worktree; keep its branch
  /wtm rm self [-f] [-y]           remove current worktree + prepare /move
  /wtm rm --all [-f] [-y]          remove eligible worktrees except primary/current
  /wtm prune                       prune stale Git worktree metadata
  /wtm merge [target] [flags]      run Worktrunk's local merge pipeline

Merge flags:
  --no-squash --no-commit --no-rebase --no-remove --no-ff
  --stage all|tracked|none  --source <path>  -y

Handoff:
  Create/reuse prepares /move. A cleanup-enabled merge runs the pipeline, lets
  Worktrunk remove the source worktree and branch, then prepares /move to a live
  landing worktree. Self removal deletes the current worktree, then prepares
  /move to primary. Submit /move to apply a prepared handoff. -y skips only the
  current confirmation.

Conflict pre-check:
  Merge first verifies the integration in a sandboxed object store. A conflicting
  squash, rebase, or merge commit stops before Worktrunk runs; refs, index, and
  worktree stay unchanged.

Backend:
  Worktrunk provides paths, lifecycle hooks, approvals, and merge.
  Lifecycle commands fall back to native Git only before mutation. Merge never falls back.
  Explicit branch names are used verbatim and must pass Git ref validation.
  A slug names only the generated directory; collisions with another ref stop create.
  Failed switch/add is reconciled from Git; started writes are never retried.
  Unapproved project commands must first be approved with 'wt config approvals add'.
  -y skips only the current OMP confirmation. OMP_WORKTREE_DIR preserves the
  <repo>-<branch-slug> layout for newly created worktrees.`;

const INIT_PROMPT = `请为当前仓库初始化 Worktrunk。

语言要求：请使用触发本命令的用户当前会话语言回答；本会话使用中文时，默认使用简体中文回答，所有说明、结果和下一步都使用简体中文。代码、命令、路径和原始报错保留原文。

首先确认当前目录是非裸 Git checkout。如果是裸仓库，说明项目级 \`.config/wt.toml\` 需要 checkout，然后停止。否则，读取 WTM 文档 \`skill://wtm\`。接着检查仓库实际使用的工具链、package scripts、构建/测试/启动命令、当前 Worktrunk 版本以及已有的 \`.config/wt.toml\`。

根据实际情况创建或最小化更新 \`.config/wt.toml\`：
- 仓库需要时添加依赖/初始化 hook；
- 明确存在时添加非阻塞的 post-start 开发命令；
- 明确存在时添加 pre-merge 校验命令；
- 只有项目提供本地开发服务器时，才添加按分支区分的 \`[list]\` URL。
只使用仓库已经定义或文档说明的命令；端口和路径使用由分支安全派生的值；长时间运行的 post-start 命令用 \`wt step tether -- ...\` 包装，让进程树随 worktree 删除而结束。

保留现有配置和无关的项目行为。不要把 secrets 和个人偏好写入项目文件。说明最终的 hooks、审批步骤和校验命令，并用 Worktrunk 的只读命令或 dry-run 功能验证 TOML。不要提交变更、安装软件、启动长时间运行的服务器，也不要执行破坏性 Git 操作。
如果 Worktrunk 不可用，或项目信息不足以安全配置，请报告准确的下一步，不要自行编造配置。`;

type CommandArgumentParse =
  | { kind: "ok"; args: string[] }
  | { kind: "error"; detail: string };

function parseCommandArguments(raw: string): CommandArgumentParse {
  const args: string[] = [];
  let index = 0;
  while (index < raw.length) {
    while (index < raw.length && /\s/.test(raw[index])) index++;
    if (index >= raw.length) break;

    if (raw[index] !== '"') {
      const start = index;
      while (index < raw.length && !/\s/.test(raw[index])) index++;
      args.push(raw.slice(start, index));
      continue;
    }

    const start = index;
    index++;
    let escaped = false;
    while (index < raw.length) {
      const char = raw[index];
      if (escaped) {
        escaped = false;
      } else if (char === "\\") {
        escaped = true;
      } else if (char === '"') {
        index++;
        break;
      }
      index++;
    }
    if (index > raw.length || raw[index - 1] !== '"') {
      return { kind: "error", detail: "unterminated JSON string argument" };
    }
    if (index < raw.length && !/\s/.test(raw[index])) {
      return { kind: "error", detail: "a JSON string argument must end at a token boundary" };
    }

    const literal = raw.slice(start, index);
    try {
      const value: unknown = JSON.parse(literal);
      if (typeof value !== "string") {
        return { kind: "error", detail: "quoted arguments must decode to strings" };
      }
      args.push(value);
    } catch {
      return { kind: "error", detail: `invalid JSON string argument: ${literal}` };
    }
  }
  return { kind: "ok", args };
}

function buildMoveCommand(destination: string): string | null {
  if (/[\0\r\n]/.test(destination)) return null;
  return `/move "${destination}"`;
}

function worktreeBaseDir(): string {
  const env = process.env.OMP_WORKTREE_DIR;
  if (env) return env.replace(/^~(?=\/|$)/, homedir());
  return path.join(homedir(), ".omp", "wt");
}

interface CommandResult { code: number; out: string; err: string }

function runCommand(cwd: string, command: string[], env?: Record<string, string>): CommandResult {
  try {
    const proc = Bun.spawnSync(command, {
      cwd,
      env: env ? { ...process.env, ...env } : process.env,
      stdin: "ignore",
      stdout: "pipe",
      stderr: "pipe",
    });
    return {
      code: proc.exitCode ?? -1,
      out: new TextDecoder().decode(proc.stdout),
      err: new TextDecoder().decode(proc.stderr),
    };
  } catch (error) {
    return {
      code: -1,
      out: "",
      err: error instanceof Error ? error.message : String(error),
    };
  }
}

function runGit(cwd: string, args: string[]): CommandResult {
  return runCommand(cwd, ["git", ...args]);
}

type WorktrunkBackend =
  | { kind: "available"; executable: string }
  | { kind: "missing" }
  | { kind: "invalid"; executable: string; detail: string };

interface WorktrunkSwitchResult {
  action: string;
  branch: string;
  path: string;
}

function findExecutable(name: string): string | null {
  const directories = (process.env.PATH ?? "").split(path.delimiter).filter(Boolean);
  const extensions = process.platform === "win32"
    ? (process.env.PATHEXT ?? ".EXE;.CMD;.BAT;.COM").split(";")
    : [""];
  for (const directory of directories) {
    for (const extension of extensions) {
      const candidate = path.join(directory, `${name}${extension}`);
      try {
        accessSync(candidate, constants.X_OK);
        return candidate;
      } catch {
        // Keep searching PATH.
      }
    }
  }
  return null;
}

function resolveWorktrunk(cwd: string): WorktrunkBackend {
  const found = findExecutable("wt");
  if (!found) return { kind: "missing" };
  const executable = realPath(found) ?? path.resolve(found);
  const result = runCommand(cwd, [executable, "--version"]);
  if (result.code !== 0) {
    return { kind: "invalid", executable, detail: result.err.trim() || `exit ${result.code}` };
  }
  return { kind: "available", executable };
}

function runWorktrunk(backend: Extract<WorktrunkBackend, { kind: "available" }>, cwd: string, args: string[]): CommandResult {
  return runCommand(cwd, [backend.executable, ...args]);
}

function parseWorktrunkSwitch(out: string): WorktrunkSwitchResult | null {
  let value: unknown;
  try {
    value = JSON.parse(out);
  } catch {
    return null;
  }
  if (
    value === null ||
    typeof value !== "object" ||
    Array.isArray(value) ||
    !("action" in value) ||
    !("branch" in value) ||
    !("path" in value) ||
    typeof value.action !== "string" ||
    typeof value.branch !== "string" ||
    typeof value.path !== "string" ||
    !path.isAbsolute(value.path)
  ) {
    return null;
  }
  return { action: value.action, branch: value.branch, path: value.path };
}

interface WorktrunkListItem {
  branch: string | null;
  head: string;
  path: string;
  main: boolean;
  current: boolean;
  detached: boolean;
}

interface WorktrunkList {
  defaultBranch: string;
  items: WorktrunkListItem[];
}

type WorktrunkListProbe =
  | { kind: "ok"; list: WorktrunkList }
  | { kind: "error"; detail: string };

function parseWorktrunkList(out: string): WorktrunkList | null {
  let value: unknown;
  try {
    value = JSON.parse(out);
  } catch {
    return null;
  }
  if (
    value === null ||
    typeof value !== "object" ||
    Array.isArray(value) ||
    !("schema" in value) ||
    value.schema !== 2 ||
    !("repo" in value) ||
    value.repo === null ||
    typeof value.repo !== "object" ||
    Array.isArray(value.repo) ||
    !("default_branch" in value.repo) ||
    typeof value.repo.default_branch !== "string" ||
    !("collected" in value) ||
    value.collected === null ||
    typeof value.collected !== "object" ||
    Array.isArray(value.collected) ||
    !("ci" in value.collected) ||
    !("summary" in value.collected) ||
    typeof value.collected.ci !== "boolean" ||
    typeof value.collected.summary !== "boolean" ||
    !("items" in value) ||
    !Array.isArray(value.items)
  ) {
    return null;
  }

  const items: WorktrunkListItem[] = [];
  for (const item of value.items) {
    if (
      item === null ||
      typeof item !== "object" ||
      Array.isArray(item) ||
      !("branch" in item) ||
      (item.branch !== null && typeof item.branch !== "string") ||
      !("head" in item) ||
      item.head === null ||
      typeof item.head !== "object" ||
      Array.isArray(item.head) ||
      !("sha" in item.head) ||
      typeof item.head.sha !== "string" ||
      !("worktree" in item) ||
      item.worktree === null ||
      typeof item.worktree !== "object" ||
      Array.isArray(item.worktree) ||
      !("path" in item.worktree) ||
      !("main" in item.worktree) ||
      !("current" in item.worktree) ||
      !("detached" in item.worktree) ||
      typeof item.worktree.path !== "string" ||
      !path.isAbsolute(item.worktree.path) ||
      typeof item.worktree.main !== "boolean" ||
      typeof item.worktree.current !== "boolean" ||
      typeof item.worktree.detached !== "boolean"
    ) {
      return null;
    }
    items.push({
      branch: item.branch,
      head: item.head.sha,
      path: item.worktree.path,
      main: item.worktree.main,
      current: item.worktree.current,
      detached: item.worktree.detached,
    });
  }
  return { defaultBranch: value.repo.default_branch, items };
}

function probeWorktrunkList(
  backend: Extract<WorktrunkBackend, { kind: "available" }>,
  cwd: string,
): WorktrunkListProbe {
  const result = runWorktrunk(backend, cwd, [
    "list",
    "--format=json",
    "--config-set", "list.full=false",
    "--config-set", "list.summary=false",
    "--config-set", "list.json-schema=2",
  ]);
  if (result.code !== 0) {
    return { kind: "error", detail: result.err.trim() || `exit ${result.code}` };
  }
  const list = parseWorktrunkList(result.out);
  return list
    ? { kind: "ok", list }
    : { kind: "error", detail: "incompatible list JSON" };
}

interface WorktrunkRemoveResult {
  branch: string | null;
  path: string;
  branchOutcome: "not_attempted";
}

type WorktrunkRemoveOutcome =
  | { kind: "ok"; result: WorktrunkRemoveResult; stderr: string }
  | { kind: "error"; detail: string }
  | { kind: "incompatible"; detail: string; stderr: string };

function parseWorktrunkRemove(out: string): WorktrunkRemoveResult | null {
  let value: unknown;
  try {
    value = JSON.parse(out);
  } catch {
    return null;
  }
  // Worktrunk prints one array entry per removal; each WTM call removes exactly one worktree.
  if (!Array.isArray(value) || value.length !== 1) return null;
  const entry: unknown = value[0];
  if (
    entry === null ||
    typeof entry !== "object" ||
    Array.isArray(entry) ||
    !("kind" in entry) ||
    entry.kind !== "worktree" ||
    !("branch" in entry) ||
    (entry.branch !== null && typeof entry.branch !== "string") ||
    !("path" in entry) ||
    typeof entry.path !== "string" ||
    !path.isAbsolute(entry.path) ||
    !("branch_outcome" in entry) ||
    entry.branch_outcome !== "not_attempted" ||
    !("branch_checked_out_at" in entry) ||
    (entry.branch_checked_out_at !== null && typeof entry.branch_checked_out_at !== "string")
  ) {
    return null;
  }
  return {
    branch: entry.branch,
    path: entry.path,
    branchOutcome: entry.branch_outcome,
  };
}

function removeWithWorktrunk(
  backend: Extract<WorktrunkBackend, { kind: "available" }>,
  cwd: string,
  worktreePath: string,
  expectedBranch: string | null,
  force: boolean,
): WorktrunkRemoveOutcome {
  const args = [
    "remove",
    worktreePath,
    "--no-delete-branch",
    "--foreground",
    "--format=json",
  ];
  if (force) args.push("--force");
  const result = runWorktrunk(backend, cwd, args);
  if (result.code !== 0) {
    return { kind: "error", detail: filterWorktrunkStderr(result.err) || `exit ${result.code}` };
  }
  const parsed = parseWorktrunkRemove(result.out);
  if (!parsed) {
    return { kind: "incompatible", detail: "incompatible Worktrunk JSON", stderr: result.err };
  }
  if (canonicalPath(parsed.path) !== canonicalPath(worktreePath)) {
    return {
      kind: "incompatible",
      detail: `reported different worktree ${shortPath(parsed.path)}`,
      stderr: result.err,
    };
  }
  if (parsed.branch !== expectedBranch) {
    return {
      kind: "incompatible",
      detail: `reported branch ${parsed.branch ?? "(detached)"} instead of ${expectedBranch ?? "(detached)"}`,
      stderr: result.err,
    };
  }
  return { kind: "ok", result: parsed, stderr: result.err };
}

interface WorktrunkApprovalCommand {
  phase: string;
  name: string | null;
  template: string;
  approved: boolean;
}

interface WorktrunkApprovalState {
  state: "no_commands" | "approval_required" | "approved";
  commands: WorktrunkApprovalCommand[];
  stale: string[];
}

type WorktrunkApprovalCheck =
  | { kind: "approved" }
  | { kind: "blocked"; commands: WorktrunkApprovalCommand[]; stale: string[] }
  | { kind: "error"; detail: string };

function parseWorktrunkApprovals(out: string): WorktrunkApprovalState | null {
  let value: unknown;
  try {
    value = JSON.parse(out);
  } catch {
    return null;
  }
  if (
    value === null ||
    typeof value !== "object" ||
    Array.isArray(value) ||
    !("state" in value) ||
    (value.state !== "no_commands" && value.state !== "approval_required" && value.state !== "approved") ||
    !("commands" in value) ||
    !Array.isArray(value.commands) ||
    !("stale" in value) ||
    !Array.isArray(value.stale)
  ) {
    return null;
  }
  const stale: string[] = [];
  for (const entry of value.stale) {
    if (typeof entry !== "string") return null;
    stale.push(entry);
  }


  const commands: WorktrunkApprovalCommand[] = [];
  for (const command of value.commands) {
    if (
      command === null ||
      typeof command !== "object" ||
      Array.isArray(command) ||
      !("phase" in command) ||
      typeof command.phase !== "string" ||
      ("name" in command && command.name !== null && typeof command.name !== "string") ||
      !("template" in command) ||
      typeof command.template !== "string" ||
      !("approved" in command) ||
      typeof command.approved !== "boolean"
    ) {
      return null;
    }
    commands.push({
      phase: command.phase,
      name: "name" in command && typeof command.name === "string" ? command.name : null,
      template: command.template,
      approved: command.approved,
    });
  }
  return {
    state: value.state,
    commands,
    stale,
  };
}

function checkWorktrunkApprovals(
  backend: Extract<WorktrunkBackend, { kind: "available" }>,
  cwd: string,
  phases: readonly string[],
): WorktrunkApprovalCheck {
  const result = runWorktrunk(backend, cwd, ["config", "approvals", "list", "--format=json"]);
  if (result.code !== 0) {
    return { kind: "error", detail: result.err.trim() || `exit ${result.code}` };
  }
  const state = parseWorktrunkApprovals(result.out);
  if (!state) return { kind: "error", detail: "incompatible approvals JSON" };
  const commands = state.commands.filter((command) => phases.includes(command.phase) && !command.approved);
  if (commands.length > 0 || state.stale.length > 0) {
    return { kind: "blocked", commands, stale: state.stale };
  }
  return { kind: "approved" };
}

type Notify = (text: string, level: "info" | "error" | "warning") => void;

function reportApprovalBlock(notify: Notify, check: Extract<WorktrunkApprovalCheck, { kind: "blocked" }>): void {
  const lines = [
    ...check.commands.map((command) =>
      `${command.phase}${command.name ? `/${command.name}` : ""}: ${command.template}`
    ),
    ...check.stale.map((template) => `stale approval: ${template}`),
  ];
  notify(
    `Worktrunk project commands require native approval:\n${lines.map((line) => `  ${line}`).join("\n")}\n` +
    "Review the complete scope in this repository with `wt config approvals add`, then retry /wtm.",
    "warning",
  );
}

function filterWorktrunkStderr(stderr: string): string {
  return stderr.split("\n").filter((line) => {
    const plain = line.replace(/\x1b\[[0-9;]*m/g, "");
    return !(
      /cannot change directory.*shell integration/i.test(plain) ||
      /to enable automatic cd.*wt config shell install/i.test(plain) ||
      /to change directory, run (?:cd|wt switch)/i.test(plain) ||
      /shell restart.*activates shell integration/i.test(plain)
    );
  }).join("\n").trim();
}

function reportWorktrunkStderr(notify: Notify, stderr: string): void {
  const text = filterWorktrunkStderr(stderr);
  if (!text) return;
  const backgroundFailure = /post-(?:start|switch|commit|remove|merge).*(?:fail|error|exited)/is.test(text);
  notify(
    backgroundFailure
      ? `${text}\nInspect background hook output with \`wt config state logs\`.`
      : text,
    backgroundFailure ? "warning" : "info",
  );
}

type MergeStage = "all" | "tracked" | "none";

interface MergeOptions {
  target: string | null;
  source: string | null;
  noSquash: boolean;
  noCommit: boolean;
  noRebase: boolean;
  noRemove: boolean;
  noFf: boolean;
  stage: MergeStage;
  yes: boolean;
}

type MergeArgumentParse =
  | { kind: "ok"; options: MergeOptions }
  | { kind: "error"; detail: string };

function parseMergeArguments(args: string[]): MergeArgumentParse {
  const options: MergeOptions = {
    target: null,
    source: null,
    noSquash: false,
    noCommit: false,
    noRebase: false,
    noRemove: false,
    noFf: false,
    stage: "all",
    yes: false,
  };

  for (let index = 0; index < args.length; index++) {
    const arg = args[index];
    if (arg === "--no-squash") options.noSquash = true;
    else if (arg === "--no-commit") options.noCommit = true;
    else if (arg === "--no-rebase") options.noRebase = true;
    else if (arg === "--no-remove") options.noRemove = true;
    else if (arg === "--no-ff") options.noFf = true;
    else if (arg === "-y" || arg === "--yes") options.yes = true;
    else if (arg === "--source" || arg.startsWith("--source=")) {
      const value = arg === "--source" ? args[++index] : arg.slice("--source=".length);
      if (!value) return { kind: "error", detail: "--source requires an absolute worktree path" };
      if (options.source !== null) return { kind: "error", detail: "--source may be specified only once" };
      options.source = value;
    } else if (arg === "--stage" || arg.startsWith("--stage=")) {
      const value = arg === "--stage" ? args[++index] : arg.slice("--stage=".length);
      if (value !== "all" && value !== "tracked" && value !== "none") {
        return { kind: "error", detail: "--stage requires all, tracked, or none" };
      }
      options.stage = value;
    } else if (arg.startsWith("-")) {
      return { kind: "error", detail: `Unknown merge flag: ${arg}` };
    } else if (options.target) {
      return { kind: "error", detail: "Merge accepts at most one target branch" };
    } else {
      options.target = arg;
    }
  }
  return { kind: "ok", options };
}

function activeGitOperation(cwd: string): string | null {
  const statePaths: Array<[string, string]> = [
    ["rebase-merge", "rebase"],
    ["rebase-apply", "rebase"],
    ["MERGE_HEAD", "merge"],
    ["CHERRY_PICK_HEAD", "cherry-pick"],
    ["REVERT_HEAD", "revert"],
  ];
  for (const [gitPath, operation] of statePaths) {
    const result = runGit(cwd, ["rev-parse", "--path-format=absolute", "--git-path", gitPath]);
    if (result.code === 0 && existsSync(stripLineEnding(result.out))) return operation;
  }
  const status = runGit(cwd, ["status", "--porcelain"]);
  if (status.code === 0 && status.out.split("\n").some((line) => /^(?:DD|AU|UD|UA|DU|AA|UU) /.test(line))) {
    return "merge conflict";
  }
  return null;
}

// ---- merge conflict pre-check ----
//
// Worktrunk has no dry-run for `wt merge`, and a conflicting rebase stops with the
// rebase left open in the source worktree. WTM therefore replays the conflict-relevant parts
// of the pipeline — commit, squash, rebase, and the --no-ff merge commit — with
// `git merge-tree` in a sandboxed object store: a conflicting source is reported before
// Worktrunk starts, and the repository keeps its refs, index, and worktree.

const TREE_OID = /^[0-9a-f]{40,64}$/;
const MERGE_TREE_REQUIREMENT = "merge-tree --write-tree needs git 2.38 or newer";

interface SandboxedGit {
  directory: string;
  env: Record<string, string>;
}

/** Redirect object writes and index reads so the pre-check cannot modify the repository. */
function createSandboxedGit(cwd: string): SandboxedGit | null {
  const objects = runGit(cwd, ["rev-parse", "--path-format=absolute", "--git-path", "objects"]);
  const index = runGit(cwd, ["rev-parse", "--path-format=absolute", "--git-path", "index"]);
  if (objects.code !== 0 || index.code !== 0) return null;
  try {
    const directory = mkdtempSync(path.join(tmpdir(), "wtm-merge-check-"));
    const sandboxObjects = path.join(directory, "objects");
    mkdirSync(sandboxObjects);
    const sandboxIndex = path.join(directory, "index");
    const indexPath = stripLineEnding(index.out);
    // Worktrunk stages into the real index and reads its already-staged content, so the
    // pre-check works on a copy: every later git add/write-tree touches only the copy.
    copyFileSync(indexPath, sandboxIndex);
    const indexDirectory = path.dirname(indexPath);
    for (const name of readdirSync(indexDirectory)) {
      if (name.startsWith("sharedindex.")) copyFileSync(path.join(indexDirectory, name), path.join(directory, name));
    }
    return {
      directory,
      env: {
        GIT_OBJECT_DIRECTORY: sandboxObjects,
        GIT_ALTERNATE_OBJECT_DIRECTORIES: stripLineEnding(objects.out),
        GIT_INDEX_FILE: sandboxIndex,
      },
    };
  } catch {
    return null;
  }
}

type MergeTreeProbe =
  | { kind: "clean"; tree: string; paths: string[] }
  | { kind: "conflict"; tree: string; paths: string[] }
  | { kind: "unavailable"; detail: string };

function mergeTreeConflictPaths(out: string): string[] {
  const paths = new Set<string>();
  for (const line of out.split("\n")) {
    const match = /^\d{6,7} [0-9a-f]{40,64} [123]\t(.+)$/.exec(line);
    if (match) paths.add(match[1]);
  }
  return [...paths];
}

/** Three-way merge in the object store; exit code 1 means conflicts, and nothing is checked out. */
function probeMergeTree(
  cwd: string,
  env: Record<string, string>,
  base: string,
  ours: string,
  theirs: string,
): MergeTreeProbe {
  const result = runCommand(cwd, ["git", "merge-tree", "--write-tree", `--merge-base=${base}`, ours, theirs], env);
  const tree = result.out.split("\n")[0].trim();
  if (result.code === 0 && TREE_OID.test(tree)) return { kind: "clean", tree, paths: [] };
  if (result.code === 1 && TREE_OID.test(tree)) {
    return { kind: "conflict", tree, paths: mergeTreeConflictPaths(result.out) };
  }
  const detail = result.err.split("\n").map((line) => line.trim()).filter(Boolean)[0] ?? `exit ${result.code}`;
  return { kind: "unavailable", detail };
}

type IntegrationContent =
  | { kind: "ok"; tree: string }
  | { kind: "unavailable"; detail: string };

/** Content Worktrunk would integrate: the index copy plus what `--stage` commits. */
function integrationContent(
  cwd: string,
  sandbox: SandboxedGit,
  stage: MergeStage,
  dirty: boolean,
  sourceTip: string,
): IntegrationContent {
  if (!dirty) return { kind: "ok", tree: `${sourceTip}^{tree}` };
  if (stage !== "none") {
    // The copy already carries what the user staged; Worktrunk adds untracked files and
    // unstaged tracked changes for `all`, and tracked changes only for `tracked`.
    const staged = runCommand(cwd, ["git", "add", stage === "all" ? "-A" : "-u"], sandbox.env);
    if (staged.code !== 0) {
      return { kind: "unavailable", detail: `cannot stage the working tree (${staged.err.trim() || `exit ${staged.code}`})` };
    }
  }
  const written = runCommand(cwd, ["git", "write-tree"], sandbox.env);
  const tree = written.out.trim();
  if (written.code !== 0 || !TREE_OID.test(tree)) {
    return { kind: "unavailable", detail: `cannot read the staged tree (${written.err.trim() || `exit ${written.code}`})` };
  }
  return { kind: "ok", tree };
}

interface IntegrationStep {
  base: string;
  theirs: string;
  label: string;
  clean: string;
}

type MergePreCheck =
  | { kind: "clean"; detail: string }
  | { kind: "conflict"; detail: string }
  | { kind: "blocked"; detail: string };

function isAncestor(cwd: string, ancestor: string, descendant: string): boolean {
  return runGit(cwd, ["merge-base", "--is-ancestor", ancestor, descendant]).code === 0;
}

interface TargetUpstream {
  label: string;
  tip: string;
}

/** The fetched upstream of the target branch, which Worktrunk measures a lagging target against. */
function resolveTargetUpstream(cwd: string, target: string): TargetUpstream | null {
  const label = runGit(cwd, ["rev-parse", "--abbrev-ref", `${target}@{upstream}`]);
  if (label.code !== 0) return null;
  const labelText = stripLineEnding(label.out);
  const tip = runGit(cwd, ["rev-parse", "--verify", `${labelText}^{commit}`]);
  if (tip.code !== 0) return null;
  return { label: labelText, tip: stripLineEnding(tip.out) };
}

function checkMergeIntegration(
  sourcePath: string,
  sourceBranch: string,
  target: string,
  options: MergeOptions,
  statusLines: string[],
): MergePreCheck {
  if (sourceBranch === target) return { kind: "clean", detail: "source branch is the merge target" };
  const head = runGit(sourcePath, ["rev-parse", "HEAD^{commit}"]);
  const targetRef = runGit(sourcePath, ["rev-parse", "--verify", `refs/heads/${target}^{commit}`]);
  if (head.code !== 0 || targetRef.code !== 0) {
    return { kind: "blocked", detail: "cannot resolve the source and target commits" };
  }
  const sourceTip = stripLineEnding(head.out);
  const targetTip = stripLineEnding(targetRef.out);
  const dirty = statusLines.length > 0;
  if (options.noCommit && dirty) return { kind: "blocked", detail: "--no-commit requires a clean working tree" };

  // Worktrunk targets the local branch ref and never fetches. The squash and rebase steps measure
  // against the fetched upstream when the target lags it and the source is based on it; the commit
  // and plain merge steps do not. A target that kept its own commits while its upstream gained
  // others cannot fast-forward, so a source based on that newer upstream tip is refused.
  const measures = !options.noRebase || (!options.noSquash && !options.noCommit);
  const upstream = measures ? resolveTargetUpstream(sourcePath, target) : null;
  const targetBehindUpstream = upstream !== null && isAncestor(sourcePath, targetTip, upstream.tip);
  const sourceOnUpstream = upstream !== null && isAncestor(sourcePath, upstream.tip, sourceTip);
  if (upstream && sourceOnUpstream && !targetBehindUpstream && !isAncestor(sourcePath, upstream.tip, targetTip)) {
    return {
      kind: "blocked",
      detail: `${target} has diverged from ${upstream.label} and cannot fast-forward a branch based on it`,
    };
  }
  const measured = upstream !== null && targetBehindUpstream && sourceOnUpstream ? upstream : null;
  const base = measured ? measured.tip : targetTip;
  const against = measured ? ` (measured against ${measured.label})` : "";
  // Without a rebase the target must fast-forward to the source tip, which cannot conflict.
  if (options.noRebase && !options.noFf) return { kind: "clean", detail: "fast-forward only" };
  const mergeBaseResult = runGit(sourcePath, ["merge-base", base, sourceTip]);
  if (mergeBaseResult.code !== 0) {
    return { kind: "blocked", detail: `no merge base between ${sourceBranch} and ${target}` };
  }
  const mergeBase = stripLineEnding(mergeBaseResult.out);

  // Worktrunk reports "Already up to date" — and the final step is a plain fast-forward — only
  // while the measurement base is an ancestor of the source with no merge commit in between. A
  // source that merged the target or a side branch still replays its commits.
  const mergesBetween = runGit(sourcePath, ["rev-list", "--merges", "--count", `${base}..${sourceTip}`]);
  if (
    isAncestor(sourcePath, base, sourceTip) &&
    mergesBetween.code === 0 &&
    mergesBetween.out.trim() === "0"
  ) {
    return { kind: "clean", detail: `nothing to replay (${sourceBranch} already contains ${measured ? measured.label : target})` };
  }

  const sandbox = createSandboxedGit(sourcePath);
  if (!sandbox) return { kind: "blocked", detail: "cannot prepare an isolated Git object store" };
  try {
    const content = integrationContent(sourcePath, sandbox, options.stage, dirty, sourceTip);
    if (content.kind === "unavailable") return { kind: "blocked", detail: content.detail };

    const steps: IntegrationStep[] = [];
    if (options.noRebase) {
      // Without a rebase the graph from the earlier steps is preserved, so a merge commit simply
      // merges the source content into the target.
      steps.push({
        base: mergeBase,
        theirs: content.tree,
        label: " in the merge commit",
        clean: "the merge commit applies cleanly",
      });
    } else if (options.noCommit || options.noSquash) {
      // Preserved history is replayed commit by commit, like a rebase without merge commits.
      const replay = runGit(sourcePath, ["log", "--reverse", "--no-merges", "--format=%H%x09%h %s", `${base}..${sourceTip}`]);
      if (replay.code !== 0) return { kind: "blocked", detail: "cannot list the commits to replay" };
      for (const line of replay.out.split("\n").filter(Boolean)) {
        const [commit, subject] = line.split("\t");
        steps.push({
          base: `${commit}^`,
          theirs: `${commit}^{tree}`,
          label: ` while replaying ${subject ?? commit}`,
          clean: `${steps.length + 1} commits replay cleanly`,
        });
      }
      if (!options.noCommit && dirty) {
        steps.push({
          base: `${sourceTip}^{tree}`,
          theirs: content.tree,
          label: " while committing uncommitted changes",
          clean: `${steps.length + 1} commits replay cleanly`,
        });
      }
    } else {
      steps.push({
        base: mergeBase,
        theirs: content.tree,
        label: "",
        clean: "the squashed change applies cleanly",
      });
    }

    if (steps.length === 0) return { kind: "clean", detail: "nothing to replay" };
    let ours = `${base}^{tree}`;
    for (const step of steps) {
      const probe = probeMergeTree(sourcePath, sandbox.env, step.base, ours, step.theirs);
      if (probe.kind === "unavailable") return { kind: "blocked", detail: `${probe.detail} (${MERGE_TREE_REQUIREMENT})` };
      if (probe.kind === "conflict") {
        const files = probe.paths.length > 0 ? `: ${probe.paths.slice(0, 3).join(", ")}` : "";
        return { kind: "conflict", detail: `${sourceBranch} into ${target} would conflict${step.label}${files}${against}` };
      }
      ours = probe.tree;
    }
    return { kind: "clean", detail: `${steps[steps.length - 1].clean}${against}` };
  } finally {
    rmSync(sandbox.directory, { recursive: true, force: true });
  }
}

interface WorktrunkMergeResult {
  branch: string;
  committed: boolean;
  rebased: boolean;
  removed: boolean;
  squashed: boolean;
  target: string;
}

function parseWorktrunkMerge(out: string): WorktrunkMergeResult | null {
  let value: unknown;
  try {
    value = JSON.parse(out);
  } catch {
    return null;
  }
  if (
    value === null ||
    typeof value !== "object" ||
    Array.isArray(value) ||
    !("branch" in value) ||
    typeof value.branch !== "string" ||
    !("committed" in value) ||
    typeof value.committed !== "boolean" ||
    !("rebased" in value) ||
    typeof value.rebased !== "boolean" ||
    !("removed" in value) ||
    typeof value.removed !== "boolean" ||
    !("squashed" in value) ||
    typeof value.squashed !== "boolean" ||
    !("target" in value) ||
    typeof value.target !== "string"
  ) {
    return null;
  }
  return {
    branch: value.branch,
    committed: value.committed,
    rebased: value.rebased,
    removed: value.removed,
    squashed: value.squashed,
    target: value.target,
  };
}

function branchOid(cwd: string, branch: string): string | null {
  const result = runGit(cwd, ["rev-parse", "--verify", `refs/heads/${branch}^{commit}`]);
  return result.code === 0 ? result.out.trim() : null;
}

function canonicalPath(value: string): string {
  return realPath(value) ?? path.resolve(value);
}

function stripLineEnding(output: string): string {
  return output.replace(/\r?\n$/, "");
}


function worktrunkFallbackWarning(backend: Exclude<WorktrunkBackend, { kind: "available" } | { kind: "missing" }>): string {
  return `Worktrunk is not usable (${backend.detail}); using native Git.`;
}

/** realpathSync that tolerates missing paths (returns null instead of throwing). */
function realPath(p: string): string | null {
  try { return realpathSync(p); } catch { return null; }
}

function slugify(raw: string): string {
  const s = raw.trim().toLowerCase().replace(/[^a-z0-9._-]+/g, "-").replace(/^-+|-+$/g, "");
  return s || "wt";
}

type CreateArgumentParse =
  | { kind: "ok"; branch: string | null; baseRef: string | null }
  | { kind: "error"; detail: string };

function parseCreateArguments(args: string[]): CreateArgumentParse {
  let branch: string | null = null;
  let baseRef: string | null = null;
  let baseSeen = false;
  for (let index = 0; index < args.length; index++) {
    const arg = args[index];
    if (arg === "--base" || arg.startsWith("--base=")) {
      if (baseSeen) return { kind: "error", detail: "--base may be specified only once" };
      baseSeen = true;
      const value = arg === "--base" ? args[++index] : arg.slice("--base=".length);
      if (!value || value.startsWith("-")) return { kind: "error", detail: "--base requires a Git ref" };
      baseRef = value;
    } else if (arg.startsWith("-")) {
      return { kind: "error", detail: `Unknown create option: ${arg}` };
    } else if (branch !== null) {
      return { kind: "error", detail: "Create accepts at most one branch name" };
    } else {
      branch = arg;
    }
  }
  return { kind: "ok", branch, baseRef };
}

function validateBranchName(cwd: string, branch: string): string | null {
  if (!branch || branch.startsWith("-")) return "Git branch names cannot be empty or begin with '-'";
  const fullRef = runGit(cwd, ["check-ref-format", `refs/heads/${branch}`]);
  if (fullRef.code !== 0) {
    return fullRef.err.trim() || `Invalid Git branch name: ${branch}`;
  }
  const branchName = runGit(cwd, ["check-ref-format", "--branch", branch]);
  return branchName.code === 0
    ? null
    : branchName.err.trim() || `Invalid Git branch name: ${branch}`;
}

interface RemoveArguments {
  selector: string | null;
  force: boolean;
  yes: boolean;
  all: boolean;
}

type RemoveArgumentParse =
  | { kind: "ok"; options: RemoveArguments }
  | { kind: "error"; detail: string };

function parseRemoveArguments(args: string[]): RemoveArgumentParse {
  const options: RemoveArguments = { selector: null, force: false, yes: false, all: false };
  for (const arg of args) {
    if (arg === "-f" || arg === "--force") options.force = true;
    else if (arg === "-y" || arg === "--yes") options.yes = true;
    else if (arg === "-a" || arg === "--all") options.all = true;
    else if (arg.startsWith("-")) return { kind: "error", detail: `Unknown remove option: ${arg}` };
    else if (options.selector !== null) return { kind: "error", detail: "Remove accepts one selector" };
    else if (!arg) return { kind: "error", detail: "Remove selector cannot be empty" };
    else options.selector = arg;
  }
  if (options.all && options.selector !== null) {
    return { kind: "error", detail: "--all takes no selector" };
  }
  return { kind: "ok", options };
}

type GitWorktreeRead =
  | { kind: "ok"; entries: PorcelainWorktree[] }
  | { kind: "error"; detail: string };

type CreateReconciliation =
  | { kind: "confirmed"; entry: PorcelainWorktree; created: boolean }
  | { kind: "not_created"; detail: string }
  | { kind: "unknown"; detail: string };

interface PorcelainWorktree {
  path: string;
  branch: string | null;
  head: string;
  bare: boolean;
  detached: boolean;
  prunable: boolean;
}

function parsePorcelainWorktrees(out: string): PorcelainWorktree[] {
  const entries: PorcelainWorktree[] = [];
  let current: PorcelainWorktree | null = null;
  for (const field of out.split("\0")) {
    if (!field) {
      current = null;
      continue;
    }
    if (field.startsWith("worktree ")) {
      current = {
        path: field.slice(9),
        branch: null,
        head: "",
        bare: false,
        detached: false,
        prunable: false,
      };
      entries.push(current);
    } else if (current) {
      if (field.startsWith("HEAD ")) current.head = field.slice(5);
      else if (field.startsWith("branch ")) current.branch = field.slice(7).replace(/^refs\/heads\//, "");
      else if (field === "bare") current.bare = true;
      else if (field === "detached") current.detached = true;
      else if (field.startsWith("prunable")) current.prunable = true;
    }
  }
  return entries;
}

function readGitWorktrees(cwd: string): GitWorktreeRead {
  const result = runGit(cwd, ["worktree", "list", "--porcelain", "-z"]);
  return result.code === 0
    ? { kind: "ok", entries: parsePorcelainWorktrees(result.out) }
    : { kind: "error", detail: result.err.trim() || `exit ${result.code}` };
}

function listPorcelain(cwd: string): PorcelainWorktree[] {
  const result = readGitWorktrees(cwd);
  return result.kind === "ok" ? result.entries : [];
}

function worktreeRepositoryIdentity(worktreePath: string): string | null {
  if (!existsSync(worktreePath)) return null;
  const root = runGit(worktreePath, ["rev-parse", "--show-toplevel"]);
  if (root.code !== 0 || canonicalPath(stripLineEnding(root.out)) !== canonicalPath(worktreePath)) return null;
  const commonDir = runGit(worktreePath, ["rev-parse", "--path-format=absolute", "--git-common-dir"]);
  return commonDir.code === 0 ? canonicalPath(stripLineEnding(commonDir.out)) : null;
}

function isLiveWorktreePath(worktreePath: string, repositoryIdentity?: string): boolean {
  const identity = worktreeRepositoryIdentity(worktreePath);
  return identity !== null && (repositoryIdentity === undefined || identity === repositoryIdentity);
}

function isLiveWorktree(entry: PorcelainWorktree, repositoryIdentity?: string): boolean {
  return !entry.bare && !entry.prunable && isLiveWorktreePath(entry.path, repositoryIdentity);
}

function reconcileCreateOutcome(
  cwd: string,
  branch: string,
  repositoryIdentity: string,
  expectedPath: string | null,
  branchExistedBefore: boolean,
  beforeEntries: PorcelainWorktree[],
): CreateReconciliation {
  const inventory = readGitWorktrees(cwd);
  const currentIdentity = worktreeRepositoryIdentity(cwd);
  const branchRef = runGit(cwd, ["show-ref", "--verify", "--quiet", `refs/heads/${branch}`]);
  const expectedPathExists = expectedPath !== null && existsSync(expectedPath);
  const expectedPathIdentity = expectedPathExists && expectedPath
    ? worktreeRepositoryIdentity(expectedPath)
    : null;
  if (inventory.kind === "error") {
    return {
      kind: "unknown",
      detail: [
        `Git worktree registration could not be read: ${inventory.detail}`,
        `repository identity ${currentIdentity === repositoryIdentity ? "matches" : "could not be confirmed"}`,
        `branch ref ${branchRef.code === 0 ? "exists" : branchRef.code === 1 ? "is absent" : "could not be read"}`,
        expectedPath
          ? `expected directory ${shortPath(expectedPath)} ${expectedPathExists ? "exists" : "is absent"}`
          : "Worktrunk's configured directory is not exposed to WTM",
      ].join("; "),
    };
  }
  if (currentIdentity !== repositoryIdentity) {
    return {
      kind: "unknown",
      detail: `the current repository identity changed during the operation; branch ref ${branchRef.code === 0 ? "exists" : "is absent"}`,
    };
  }
  if (branchRef.code !== 0 && branchRef.code !== 1) {
    return { kind: "unknown", detail: `branch ${branch} could not be read: ${branchRef.err.trim() || `exit ${branchRef.code}`}` };
  }
  const beforeBranchEntries = beforeEntries.filter((entry) => entry.branch === branch);
  const branchEntries = inventory.entries.filter((entry) => entry.branch === branch);
  const liveBranchEntries = branchEntries.filter((entry) => isLiveWorktree(entry, repositoryIdentity));
  if (branchEntries.length > 1) {
    return { kind: "unknown", detail: `multiple Git registrations point at branch ${branch}, including stale or non-live entries` };
  }
  if (liveBranchEntries.length === 1) {
    if (branchRef.code !== 0) {
      return { kind: "unknown", detail: `Git registered ${liveBranchEntries[0].path} for ${branch}, but the branch ref is absent` };
    }
    const entry = liveBranchEntries[0];
    const existedAtThisPath = beforeBranchEntries.some((before) =>
      canonicalPath(before.path) === canonicalPath(entry.path) && isLiveWorktree(before, repositoryIdentity)
    );
    return { kind: "confirmed", entry, created: !existedAtThisPath };
  }
  if (branchEntries.length > 0) {
    return {
      kind: "unknown",
      detail: `Git has a registration for ${branch}, but its directory or repository identity is not live`,
    };
  }
  if (beforeBranchEntries.length > 0) {
    return {
      kind: "unknown",
      detail: `the prior ${branch} registration disappeared during the operation`,
    };
  }

  if (expectedPath) {
    const pathEntry = inventory.entries.find((entry) => canonicalPath(entry.path) === canonicalPath(expectedPath));
    if (pathEntry) {
      return {
        kind: "unknown",
        detail: `expected directory ${shortPath(expectedPath)} is registered for ${pathEntry.branch ?? "a detached worktree"}`,
      };
    }
    if (expectedPathExists) {
      return {
        kind: "unknown",
        detail: expectedPathIdentity === repositoryIdentity
          ? `expected directory ${shortPath(expectedPath)} belongs to this repository but is not registered`
          : `expected directory ${shortPath(expectedPath)} exists but is not a live worktree of this repository`,
      };
    }
  }

  if (branchRef.code === 0 && !branchExistedBefore) {
    return { kind: "unknown", detail: `branch ${branch} now exists without a matching live worktree registration` };
  }
  return {
    kind: "not_created",
    detail: `Git found no live registration or newly created branch ref for ${branch}`,
  };
}

/** Resolve a user-supplied selector (name or path) to a porcelain worktree entry. */
function resolveWorktree(cwd: string, selector: string): PorcelainWorktree | null {
  const repositoryIdentity = worktreeRepositoryIdentity(cwd);
  if (!repositoryIdentity) return null;
  const entries = listPorcelain(cwd).filter((entry) => isLiveWorktree(entry, repositoryIdentity));
  const abs = path.resolve(cwd, selector);
  const base = worktreeBaseDir();
  // Realpath both candidates and entries: the user may pass a symlinked path
  // (e.g. /tmp on macOS) while git porcelain reports resolved /private/tmp paths.
  const candidates = [abs, path.resolve(base, selector), path.resolve(base, `${path.basename(stripLineEnding(runGit(cwd, ["rev-parse", "--show-toplevel"]).out))}-${selector}`)]
    .map((c) => realPath(c) ?? c);
  const exactBranch = entries.filter((entry) => entry.branch === selector);
  if (exactBranch.length === 1) return exactBranch[0];
  if (exactBranch.length > 1) return null;
  return entries.find((entry) =>
    candidates.some((candidate) => candidate === (realPath(entry.path) ?? path.resolve(entry.path)))
  ) ?? null;
}

function shortPath(p: string): string {
  const home = homedir();
  return p.startsWith(home + path.sep) ? "~" + p.slice(home.length) : p;
}

export default function (pi: ExtensionAPI) {
  pi.setLabel("WTM Worktree Manager");

  pi.registerCommand("wtm", {
    description: "Manage Git worktrees with Worktrunk lifecycle and merge automation",
    getArgumentCompletions(arg: string) {
      if (arg.includes(" ")) return null;
      const c = arg.trim().toLowerCase();
      const items = [
        { label: "init", value: "init", description: "ask the agent to initialize .config/wt.toml" },
        { label: "list", value: "list", description: "list this repo's worktrees" },
        { label: "merge", value: "merge ", description: "run Worktrunk's local merge pipeline" },
        { label: "rm", value: "rm ", description: "remove a worktree" },
        { label: "--all", value: "--all", description: "with rm: remove all other worktrees" },
        { label: "prune", value: "prune", description: "prune stale worktree metadata" },
        { label: "--base", value: "--base ", description: "git ref to base a new worktree on (default HEAD)" },
      ];
      const hits = c ? items.filter((i) => i.label.startsWith(c)) : items;
      return hits.length > 0 ? hits : null;
    },
    async handler(rawArgs: string, ctx) {
      const ui = ctx.ui;
      const notify = (text: string, level: "info" | "error" | "warning") => {
        try { ui.notify(text, level); } catch { console.error(text); }
      };

      const prepareMoveHandoff = (destination: string): boolean => {
        const resolvedDestination = canonicalPath(destination);
        const command = buildMoveCommand(resolvedDestination);
        if (!command) {
          notify(
            `Worktree remains at ${shortPath(resolvedDestination)}, but its path contains a line break or NUL and cannot be represented as one /move command.`,
            "error",
          );
          return false;
        }
        if (ctx.hasUI && typeof ui.setEditorText === "function") {
          try {
            ui.setEditorText(command);
          } catch {
            // The notification below remains a copyable handoff.
          }
        }
        notify(
          [
            `Worktree ready at ${shortPath(resolvedDestination)}; the move command is ready:`,
            `  ${command}`,
          ].join("\n"),
          "info",
        );
        return true;
      };

      const parsedCommand = parseCommandArguments(rawArgs ?? "");
      if (parsedCommand.kind === "error") {
        notify(`Cannot parse /wtm arguments: ${parsedCommand.detail}.`, "error");
        return;
      }
      const argv = parsedCommand.args;
      const sub = (argv[0] ?? "").toLowerCase();

      if (argv.includes("-h") || argv.includes("--help") || sub === "help") {
        notify(HELP, "info");
        return;
      }

      // ---- shared precondition: git repo ----
      const isList = sub === "list" || sub === "ls";
      const repository = runGit(ctx.cwd, ["rev-parse", isList ? "--show-toplevel" : "--git-dir"]);
      // Bare repositories have no top-level directory but are still valid list targets.
      if (repository.code !== 0 && (!isList || runGit(ctx.cwd, ["rev-parse", "--git-dir"]).code !== 0)) {
        notify("Not a git repository — /wtm needs a git checkout.", "error");
        return;
      }

      // ---- Worktrunk project configuration ----
      if (sub === "init") {
        if (runGit(ctx.cwd, ["rev-parse", "--is-bare-repository"]).out.trim() === "true") {
          notify("/wtm init requires a non-bare Git checkout.", "error");
          return;
        }
        try {
          await pi.sendUserMessage(INIT_PROMPT);
          notify("Sent the Worktrunk initialization prompt to the agent.", "info");
        } catch (error) {
          const detail = error instanceof Error ? error.message : String(error);
          notify(`Could not send the Worktrunk initialization prompt: ${detail}`, "error");
        }
        return;
      }

      // ---- merge ----
      if (sub === "merge") {
        const parsedArguments = parseMergeArguments(argv.slice(1));
        if (parsedArguments.kind === "error") {
          notify(`${parsedArguments.detail}\n${HELP}`, "error");
          return;
        }
        const options = parsedArguments.options;
        const backend = resolveWorktrunk(ctx.cwd);
        if (backend.kind === "missing") {
          notify("Worktrunk is required for /wtm merge. Install Worktrunk, ensure wt is on PATH, and retry.", "error");
          return;
        }
        if (backend.kind !== "available") {
          notify(`Worktrunk is not usable for /wtm merge (${backend.detail}).`, "error");
          return;
        }

        const probe = probeWorktrunkList(backend, ctx.cwd);
        if (probe.kind === "error") {
          notify(`Worktrunk merge capability probe failed: ${probe.detail}. Repository unchanged.`, "error");
          return;
        }

        const currentRootResult = runGit(ctx.cwd, ["rev-parse", "--show-toplevel"]);
        if (currentRootResult.code !== 0) {
          notify(`Cannot resolve the current worktree: ${currentRootResult.err.trim()}`, "error");
          return;
        }
        const currentPath = stripLineEnding(currentRootResult.out);
        const currentCanonical = canonicalPath(currentPath);
        const currentRepositoryIdentity = worktreeRepositoryIdentity(currentPath);
        const registered = listPorcelain(ctx.cwd);
        const current = registered.find((entry) => canonicalPath(entry.path) === currentCanonical);
        if (!currentRepositoryIdentity || !current || !isLiveWorktree(current, currentRepositoryIdentity)) {
          notify("The current session is not in a live registered worktree.", "error");
          return;
        }

        if (options.source !== null && !path.isAbsolute(options.source)) {
          notify("--source requires an absolute worktree path.", "error");
          return;
        }
        const sourcePath = options.source === null ? currentPath : canonicalPath(options.source);
        const sourceCanonical = canonicalPath(sourcePath);
        const sourceRepositoryIdentity = worktreeRepositoryIdentity(sourcePath);
        const source = registered.find((entry) => canonicalPath(entry.path) === sourceCanonical);
        if (
          !sourceRepositoryIdentity ||
          sourceRepositoryIdentity !== currentRepositoryIdentity ||
          !source ||
          !source.branch ||
          !isLiveWorktree(source, currentRepositoryIdentity)
        ) {
          notify("/wtm merge requires --source to name a live registered branch worktree in the current repository.", "error");
          return;
        }

        const target = options.target ?? probe.list.defaultBranch;
        const targetBefore = branchOid(currentPath, target);
        const sourceBefore = branchOid(sourcePath, source.branch);
        if (!targetBefore) {
          notify(`Target branch ${target} does not exist locally; /wtm merge never fetches.`, "error");
          return;
        }
        if (!sourceBefore) {
          notify(`Cannot resolve source branch ${source.branch}.`, "error");
          return;
        }

        const inProgress = activeGitOperation(sourcePath);
        if (inProgress) {
          notify(
            `Source ${source.branch} has an in-progress ${inProgress}; resolve or abort it in ${shortPath(sourcePath)} before starting a new merge.`,
            "error",
          );
          return;
        }

        const primaryMetadata = probe.list.items.find((item) => item.main);
        const primaryPath = primaryMetadata && isLiveWorktreePath(primaryMetadata.path, currentRepositoryIdentity)
          ? primaryMetadata.path
          : null;
        const targetWorktree = registered.find((entry) =>
          entry.branch === target &&
          canonicalPath(entry.path) !== sourceCanonical &&
          isLiveWorktree(entry, currentRepositoryIdentity)
        );
        const sourceIsPrimary = primaryPath ? canonicalPath(primaryPath) === sourceCanonical : false;
        const cleanupCanRemoveSource = !options.noRemove && !sourceIsPrimary && source.branch !== target;
        const statusLines = runGit(sourcePath, ["status", "--porcelain"]).out.split("\n").filter(Boolean);
        const sessionIsSource = currentCanonical === sourceCanonical;
        // Cleanup deletes the directory this session may live in, so every command after the
        // pipeline starts — and the /move handoff — uses a landing worktree, never the source.
        // `git worktree list` reports the main worktree first; that ordering is the fallback
        // when Worktrunk metadata is missing or points at another repository.
        const mainWorktree = registered[0];
        const landingPath = targetWorktree?.path ??
          (primaryPath && canonicalPath(primaryPath) !== sourceCanonical ? primaryPath : null) ??
          (mainWorktree &&
          canonicalPath(mainWorktree.path) !== sourceCanonical &&
          isLiveWorktree(mainWorktree, currentRepositoryIdentity)
            ? mainWorktree.path
            : null);
        const executionCwd = landingPath ?? currentPath;

        // Cleanup deletes the session's own directory, so it only starts once a landing
        // worktree can be represented as one /move command.
        if (sessionIsSource && cleanupCanRemoveSource) {
          if (!landingPath) {
            notify(
              "Cannot find a live landing worktree for /move; repository unchanged. " +
              "Run /wtm merge from another worktree, or keep the source with --no-remove.",
              "error",
            );
            return;
          }
          if (!buildMoveCommand(canonicalPath(landingPath))) {
            notify(
              `Landing worktree ${shortPath(landingPath)} contains a line break or NUL and cannot be represented as one /move command; repository unchanged.`,
              "error",
            );
            return;
          }
        }

        const approvalPhases = ["pre-merge", "post-merge"];
        if (!options.noCommit) {
          approvalPhases.push("pre-commit", "post-commit", "commit-template-append");
        }
        if (!options.noRemove && source.branch !== target) {
          approvalPhases.push("pre-remove", "post-remove", "post-switch");
        }
        const approval = checkWorktrunkApprovals(backend, sourcePath, approvalPhases);
        if (approval.kind === "error") {
          notify(`Worktrunk approval probe failed: ${approval.detail}. Repository unchanged.`, "error");
          return;
        }
        if (approval.kind === "blocked") {
          reportApprovalBlock(notify, approval);
          return;
        }

        const preCheck = checkMergeIntegration(sourcePath, source.branch, target, options, statusLines);
        if (preCheck.kind !== "clean") {
          notify(
            preCheck.kind === "conflict"
              ? `Conflict pre-check: ${preCheck.detail}. Worktrunk was not started; refs, index, and worktree are unchanged. ` +
                `Rebase ${source.branch} onto ${target} or resolve the overlap and retry; \`wt merge ${target}\` runs the pipeline without this pre-check.`
              : `Conflict pre-check blocked ${source.branch} into ${target}: ${preCheck.detail}. Worktrunk was not started; refs, index, and worktree are unchanged. ` +
                `Commit or clean the source and retry; \`wt merge ${target}\` runs the pipeline without this pre-check.`,
            "error",
          );
          return;
        }

        const staged = statusLines.filter((line) => line[0] !== " " && line[0] !== "?").length;
        const unstaged = statusLines.filter((line) => line[1] !== " " && line[0] !== "?").length;
        const untracked = statusLines.filter((line) => line.startsWith("??")).length;
        const commits = runGit(sourcePath, ["rev-list", "--count", `${target}..${source.branch}`]).out.trim();
        if (!options.yes) {
          const summary = [
            `Source: ${source.branch} (${sourceBefore.slice(0, 12)})`,
            `Target: ${target} (${targetBefore.slice(0, 12)})`,
            `Changes: ${staged} staged, ${unstaged} unstaged, ${untracked} untracked`,
            `Commits ahead: ${commits || "unknown"}`,
            `Stage: ${options.stage}`,
            `Commit: ${options.noCommit ? "disabled" : "enabled"}`,
            `Squash: ${options.noSquash || options.noCommit ? "disabled" : "enabled"}`,
            `Rebase: ${options.noRebase ? "disabled" : "enabled"}`,
            `Fast-forward: ${options.noFf ? "merge commit" : "required"}`,
            `Cleanup: ${options.noRemove ? "disabled" : cleanupCanRemoveSource ? "enabled" : "preserved by Worktrunk"}`,
            `Conflicts: none (${preCheck.detail})`,
            "Message: existing commits, configured Worktrunk generator, or deterministic fallback",
          ].join("\n");
          const confirmed = ctx.hasUI ? await ui.confirm("Merge worktree", summary) : true;
          if (!confirmed) {
            notify("Cancelled.", "info");
            return;
          }
        }

        const mergeArgs = ["merge", target, "--stage", options.stage];
        if (options.noSquash) mergeArgs.push("--no-squash");
        if (options.noCommit) mergeArgs.push("--no-commit");
        if (options.noRebase) mergeArgs.push("--no-rebase");
        if (options.noRemove) mergeArgs.push("--no-remove");
        if (options.noFf) mergeArgs.push("--no-ff");
        mergeArgs.push("--format=json", "-C", sourcePath);

        const result = runWorktrunk(backend, executionCwd, mergeArgs);
        const parsed = result.code === 0 ? parseWorktrunkMerge(result.out) : null;
        const compatibleResult = parsed && parsed.branch === source.branch && parsed.target === target
          ? parsed
          : null;
        const targetAfter = branchOid(executionCwd, target);
        const targetState = targetAfter === null
          ? "absent or unreadable"
          : targetAfter !== targetBefore ? "updated" : "unchanged";
        const afterEntries = listPorcelain(executionCwd);
        const sourceRegistered = afterEntries.some((entry) => canonicalPath(entry.path) === sourceCanonical);
        const sourceBranchPresent = branchOid(executionCwd, source.branch) !== null;
        const sourcePathPresent = existsSync(sourcePath);
        const cleanup = result.code === 0 && compatibleResult?.removed
          ? "cleanup scheduled"
          : "cleanup not confirmed";
        const state = [
          `target ${target} ${targetState}`,
          `source worktree ${sourceRegistered ? "registered" : "not registered"}`,
          `source branch ${sourceBranchPresent ? "present" : "absent"}`,
          `source path ${sourcePathPresent ? "present" : "absent"}`,
          cleanup,
        ].join("; ");
        const sourceRemoved = !sourceRegistered && !sourcePathPresent;
        // A cleanup-enabled merge owns the source worktree and branch; the session only needs
        // /move once that directory is gone (or Worktrunk reports the removal as scheduled).
        const strandSession = sessionIsSource && (sourceRemoved || (compatibleResult?.removed === true && cleanupCanRemoveSource));
        const session = sessionIsSource
          ? strandSession
            ? sourceRemoved
              ? `Source worktree ${shortPath(sourcePath)} was removed with its branch.`
              : `Worktrunk cleanup is scheduled; source worktree ${shortPath(sourcePath)} may still be removed.`
            : `Session remains at source worktree ${shortPath(sourcePath)}.`
          : primaryPath && canonicalPath(primaryPath) === currentCanonical
            ? `Session remains at primary worktree ${shortPath(currentPath)}; primary branch may differ from merge target ${target}.`
            : current.branch === target
              ? `Session remains at target worktree ${shortPath(currentPath)}.`
              : `Session remains at safe worktree ${shortPath(currentPath)}.`;

        if (result.code !== 0) {
          notify(
            `Worktrunk merge failed or partially completed: ${filterWorktrunkStderr(result.err) || `exit ${result.code}`}. ${state}. ${session} Native Git was not retried.`,
            "error",
          );
        } else if (!compatibleResult) {
          notify(
            `Worktrunk merge returned incompatible JSON after execution. ${state}. ${session} Native Git was not retried.`,
            "error",
          );
        } else {
          notify(`Worktrunk merge completed: ${state}. ${session}`, "info");
          reportWorktrunkStderr(notify, result.err);
        }
        if (strandSession) {
          if (landingPath) prepareMoveHandoff(landingPath);
          else notify(
            `No live worktree remains for a /move handoff; restart the session from another worktree of this repository.`,
            "error",
          );
        }
        return;
      }

      // ---- list ----
      if (isList) {
        const currentPath = realPath(ctx.cwd) ?? ctx.cwd;
        const backend = resolveWorktrunk(ctx.cwd);
        if (backend.kind === "available") {
          const probe = probeWorktrunkList(backend, ctx.cwd);
          if (probe.kind === "ok") {
            const lines = probe.list.items.map((item) => {
              const ref = item.branch ? `[${item.branch}]` : item.detached ? `(detached ${item.head.slice(0, 7)})` : "(?)";
              const here = item.current || (realPath(item.path) ?? item.path) === currentPath ? "  <- current" : "";
              return `  ${shortPath(item.path).padEnd(46)} ${ref}${here}`;
            });
            notify(`Worktrees (default ${probe.list.defaultBranch}):\n${lines.join("\n")}`, "info");
            return;
          }
          notify(`Worktrunk list probe failed (${probe.detail}); using native Git.`, "warning");
        } else if (backend.kind !== "missing") {
          notify(worktrunkFallbackWarning(backend), "warning");
        }

        const entries = listPorcelain(ctx.cwd);
        const lines = entries.map((entry) => {
          const ref = entry.bare ? "(bare)" : entry.branch ? `[${entry.branch}]` : entry.detached ? `(detached ${entry.head.slice(0, 7)})` : "(?)";
          const here = (realPath(entry.path) ?? entry.path) === currentPath ? "  <- current" : "";
          return `  ${shortPath(entry.path).padEnd(46)} ${ref}${here}`;
        });
        notify(`Worktrees of ${shortPath(stripLineEnding(repository.out))}:\n${lines.join("\n")}`, "info");
        return;
      }

      // ---- prune ----
      if (sub === "prune") {
        const r = runGit(ctx.cwd, ["worktree", "prune"]);
        if (r.code !== 0) { notify(`git worktree prune failed: ${r.err}`, "error"); return; }
        notify("Pruned stale worktree metadata.", "info");
        return;
      }

      // ---- rm ----
      if (sub === "rm" || sub === "remove" || sub === "del") {
        const parsedRemove = parseRemoveArguments(argv.slice(1));
        if (parsedRemove.kind === "error") {
          notify(`${parsedRemove.detail}\nUsage: /wtm rm <name|path|self> [-f] [-y] | /wtm rm --all [-f] [-y]`, "error");
          return;
        }
        const { force, yes, all, selector } = parsedRemove.options;

        // main working tree (where the session falls back to when removing its own worktree)
        const commonDir = stripLineEnding(runGit(ctx.cwd, ["rev-parse", "--path-format=absolute", "--git-common-dir"]).out);
        const configuredWorktree = runGit(ctx.cwd, ["config", "--path", "--get", "core.worktree"]);
        const repositoryIdentity = worktreeRepositoryIdentity(ctx.cwd);
        const configuredWorktreePath = stripLineEnding(configuredWorktree.out);
        let mainPath = repositoryIdentity && configuredWorktree.code === 0 &&
          isLiveWorktreePath(configuredWorktreePath, repositoryIdentity)
          ? configuredWorktreePath
          : repositoryIdentity && commonDir &&
              isLiveWorktreePath(path.dirname(commonDir), repositoryIdentity)
            ? path.dirname(commonDir)
            : "";

        let worktrunkBackend: Extract<WorktrunkBackend, { kind: "available" }> | null = null;
        const detectedBackend = resolveWorktrunk(ctx.cwd);
        if (detectedBackend.kind === "available") {
          const probe = probeWorktrunkList(detectedBackend, ctx.cwd);
          if (probe.kind === "ok") {
            worktrunkBackend = detectedBackend;
            const primary = probe.list.items.find((item) => item.main);
            if (primary && repositoryIdentity && isLiveWorktreePath(primary.path, repositoryIdentity)) mainPath = primary.path;
          } else {
            notify(`Worktrunk remove probe failed (${probe.detail}); using native Git.`, "warning");
          }
        } else if (detectedBackend.kind !== "missing") {
          notify(worktrunkFallbackWarning(detectedBackend), "warning");
        }

        // ---- rm --all: remove every worktree except the current one and the main tree ----
        if (all) {
          if (selector) {
            notify("--all takes no selector — use /wtm rm --all or /wtm rm <name|path|self>", "error");
            return;
          }
          // Realpath both sides: ctx.cwd may be a symlinked path (e.g. /tmp on macOS)
          // while git porcelain reports the resolved path — lexical equality misses it
          // and would treat the session's own worktree as removable.
          const cwdAbs = realPath(ctx.cwd) ?? path.resolve(ctx.cwd);
          const mainAbs = mainPath ? realPath(mainPath) ?? path.resolve(mainPath) : "";
          // skip: the main tree, the session's own worktree, bare entries, and stale
          // registrations whose directory is gone (those are cleaned by the final prune)
          const victims = listPorcelain(ctx.cwd).filter((entry) => {
            const candidate = canonicalPath(entry.path);
            return candidate !== cwdAbs && candidate !== mainAbs &&
              repositoryIdentity !== null && isLiveWorktree(entry, repositoryIdentity);
          });
          if (victims.length === 0) {
            notify("No other worktrees to remove.", "info");
            return;
          }
          const dirty = victims.filter((v) => runGit(v.path, ["status", "--porcelain"]).out.trim() !== "");
          if (dirty.length > 0 && !force) {
            notify(
              `${dirty.length} of ${victims.length} worktree(s) have uncommitted changes (e.g. ${shortPath(dirty[0].path)}).\nUse -f to remove anyway.`,
              "warning",
            );
            return;
          }
          if (worktrunkBackend) {
            const approval = checkWorktrunkApprovals(worktrunkBackend, ctx.cwd, ["pre-remove", "post-remove"]);
            if (approval.kind === "error") {
              notify(`Worktrunk approval probe failed (${approval.detail}); using native Git.`, "warning");
              worktrunkBackend = null;
            } else if (approval.kind === "blocked") {
              reportApprovalBlock(notify, approval);
              return;
            }
          }

          if (!yes) {
            const msg =
              `Remove ${victims.length} worktree(s)?\n` +
              victims.map((v) => `  ${shortPath(v.path)}${v.branch ? ` [${v.branch}]` : ""}`).join("\n") +
              (dirty.length > 0 ? `\nUncommitted changes in ${dirty.length} worktree(s) will be lost.` : "");
            const ok = ctx.hasUI ? await ui.confirm("Remove worktrees", msg) : true;
            if (!ok) { notify("Cancelled.", "info"); return; }
          }
          const gitCwd = mainPath || ctx.cwd;
          const removedPaths: string[] = [];
          const issues: string[] = [];
          for (const victim of victims) {
            if (!repositoryIdentity || !isLiveWorktreePath(victim.path, repositoryIdentity)) {
              issues.push(`${shortPath(victim.path)} (no longer a live worktree in the current repository)`);
              continue;
            }
            if (worktrunkBackend) {
              const beforeWorktrees = listPorcelain(gitCwd).filter((entry) => isLiveWorktree(entry, repositoryIdentity));
              const outcome = removeWithWorktrunk(worktrunkBackend, gitCwd, victim.path, victim.branch, force);
              if (outcome.kind !== "error") reportWorktrunkStderr(notify, outcome.stderr);
              const victimReal = canonicalPath(victim.path);
              const afterWorktrees = listPorcelain(gitCwd).filter((entry) => isLiveWorktree(entry, repositoryIdentity));
              const stillRegistered = afterWorktrees.some((entry) => canonicalPath(entry.path) === victimReal);
              const removed = !stillRegistered && !existsSync(victim.path);
              const unexpected = beforeWorktrees.filter((entry) =>
                canonicalPath(entry.path) !== victimReal &&
                !afterWorktrees.some((after) => canonicalPath(after.path) === canonicalPath(entry.path))
              );
              if (removed) removedPaths.push(shortPath(victim.path));
              if (outcome.kind === "error") {
                issues.push(`${shortPath(victim.path)} (${outcome.detail}${removed ? "; removal confirmed" : ""})`);
              } else if (outcome.kind === "incompatible") {
                issues.push(`${shortPath(victim.path)} (${outcome.detail}${removed ? "; removal confirmed" : ""})`);
              } else if (!removed) {
                issues.push(`${shortPath(victim.path)} (still registered after Worktrunk success)`);
              }
              if (unexpected.length > 0) {
                issues.push(`unexpectedly removed ${unexpected.map((entry) => shortPath(entry.path)).join(", ")}`);
              }
              continue;
            }

            const args = ["worktree", "remove"];
            if (force) args.push("--force");
            args.push(victim.path);
            const result = runGit(gitCwd, args);
            if (result.code === 0) removedPaths.push(shortPath(victim.path));
            else issues.push(`${shortPath(victim.path)} (${result.err.trim() || `exit ${result.code}`})`);
          }
          runGit(gitCwd, ["worktree", "prune"]);
          notify(
            issues.length === 0
              ? `Removed ${removedPaths.length} worktree(s):\n${removedPaths.map((removed) => `  ${removed}`).join("\n")}`
              : `Removed ${removedPaths.length}, issues ${issues.length}:\n${issues.join("\n")}`,
            issues.length === 0 ? "info" : "warning",
          );
          return;
        }

        if (!selector) {
          notify("Usage: /wtm rm <name|path|self> [-f] [-y] | /wtm rm --all [-f] [-y]", "error");
          return;
        }

        const isSelf = selector === "self" || selector === ".";
        const cwdReal = realPath(ctx.cwd) ?? path.resolve(ctx.cwd);
        const mainReal = mainPath ? realPath(mainPath) ?? path.resolve(mainPath) : "";
        const target = isSelf
          ? listPorcelain(ctx.cwd).find((e) => (realPath(e.path) ?? path.resolve(e.path)) === cwdReal) ?? null
          : resolveWorktree(ctx.cwd, selector);
        if (!target) {
          notify(isSelf ? "Current directory is not a linked worktree (already on the main tree)." : `No live worktree in the current repository matches "${selector}". Try /wtm list.`, "error");
          return;
        }

        const targetReal = realPath(target.path) ?? path.resolve(target.path);
        const targetIsCwd = targetReal === cwdReal;
        if (mainReal && targetReal === mainReal) {
          notify("Refusing to remove the main working tree.", "error");
          return;
        }
        if (!isSelf && targetIsCwd) {
          notify(`This is the session's worktree — use /wtm rm self (removes it and prepares a move to ${shortPath(mainPath)}).`, "warning");
          return;
        }

        let selfMoveDestination: string | null = null;
        if (isSelf && targetIsCwd) {
          if (!mainPath || !repositoryIdentity || !isLiveWorktreePath(mainPath, repositoryIdentity)) {
            notify("Cannot determine a live primary worktree for the move handoff.", "error");
            return;
          }
          selfMoveDestination = mainPath;
          if (!buildMoveCommand(canonicalPath(mainPath))) {
            prepareMoveHandoff(mainPath);
            return;
          }
        }

        if (!repositoryIdentity || !isLiveWorktreePath(target.path, repositoryIdentity)) {
          notify(`Refusing to remove ${shortPath(target.path)} because it is not a live worktree in the current repository.`, "error");
          return;
        }

        // dirty check → confirm
        const dirty = runGit(target.path, ["status", "--porcelain"]).out.trim();
        if (dirty && !force) {
          notify(`Worktree ${shortPath(target.path)} has uncommitted changes:\n${dirty.split("\n").slice(0, 5).join("\n")}\nUse -f to remove anyway.`, "warning");
          return;
        }
        if (worktrunkBackend) {
          const approval = checkWorktrunkApprovals(worktrunkBackend, ctx.cwd, ["pre-remove", "post-remove"]);
          if (approval.kind === "error") {
            notify(`Worktrunk approval probe failed (${approval.detail}); using native Git.`, "warning");
            worktrunkBackend = null;
          } else if (approval.kind === "blocked") {
            reportApprovalBlock(notify, approval);
            return;
          }
        }

        if (!yes) {
          const msg = `Remove worktree ${shortPath(target.path)}${target.branch ? ` (branch ${target.branch}, HEAD ${target.head.slice(0, 12)})` : ""}?` +
            (dirty ? "\nUncommitted changes will be lost." : "");
          const ok = ctx.hasUI ? await ui.confirm("Remove worktree", msg) : true;
          if (!ok) { notify("Cancelled.", "info"); return; }
        }

        if (!isLiveWorktreePath(target.path, repositoryIdentity)) {
          notify(`Refusing to remove ${shortPath(target.path)} because its repository identity changed after confirmation.`, "error");
          return;
        }


        const gitCwd = mainPath || ctx.cwd;
        if (worktrunkBackend) {
          const beforeWorktrees = listPorcelain(gitCwd).filter((entry) => isLiveWorktree(entry, repositoryIdentity));
          const outcome = removeWithWorktrunk(worktrunkBackend, gitCwd, target.path, target.branch, force);
          if (outcome.kind !== "error") reportWorktrunkStderr(notify, outcome.stderr);
          const afterWorktrees = listPorcelain(gitCwd).filter((entry) => isLiveWorktree(entry, repositoryIdentity));
          const stillRegistered = afterWorktrees.some((entry) => canonicalPath(entry.path) === targetReal);
          const removed = !stillRegistered && !existsSync(target.path);
          const unexpected = beforeWorktrees.filter((entry) =>
            canonicalPath(entry.path) !== targetReal &&
            !afterWorktrees.some((after) => canonicalPath(after.path) === canonicalPath(entry.path))
          );
          if (!removed) {
            const outcomeDetail = outcome.kind === "error"
              ? outcome.detail
              : outcome.kind === "incompatible"
                ? outcome.detail
                : "worktree is still registered";
            const collateral = unexpected.length > 0
              ? `; unexpectedly removed ${unexpected.map((entry) => shortPath(entry.path)).join(", ")}`
              : "";
            notify(`Worktrunk remove failed for ${shortPath(target.path)}: ${outcomeDetail}${collateral}`, "error");
            return;
          }

          runGit(gitCwd, ["worktree", "prune"]);
          const details: string[] = [];
          if (outcome.kind === "error") details.push(`command reported ${outcome.detail}`);
          else if (outcome.kind === "incompatible") details.push(outcome.detail);
          if (unexpected.length > 0) {
            details.push(`unexpectedly removed ${unexpected.map((entry) => shortPath(entry.path)).join(", ")}`);
          }
          const detail = details.length > 0 ? `; ${details.join("; ")}` : "";
          notify(
            `Removed worktree ${shortPath(target.path)}${detail}`,
            details.length > 0 ? "warning" : "info",
          );
          if (selfMoveDestination) prepareMoveHandoff(selfMoveDestination);
          return;
        }

        const args = ["worktree", "remove"];
        if (force) args.push("--force");
        args.push(target.path);
        const result = runGit(gitCwd, args);
        if (result.code !== 0) {
          notify(`git worktree remove failed: ${result.err}`, "error");
          return;
        }
        runGit(gitCwd, ["worktree", "prune"]);
        notify(`Removed worktree ${shortPath(target.path)}`, "info");
        if (selfMoveDestination) prepareMoveHandoff(selfMoveDestination);
        return;
      }

      // ---- create (default) ----
      const parsedCreate = parseCreateArguments(argv);
      if (parsedCreate.kind === "error") {
        notify(`${parsedCreate.detail}\n${HELP}`, "error");
        return;
      }
      const stamp = new Date().toISOString().replace(/[-:T]/g, "").slice(0, 12);
      const name = parsedCreate.branch ?? `wt-${stamp}`;
      const invalidBranch = validateBranchName(ctx.cwd, name);
      if (invalidBranch) {
        notify(`Invalid Git branch name "${name}": ${invalidBranch}. Repository unchanged.`, "error");
        return;
      }
      const baseRef = parsedCreate.baseRef ?? "";
      const rootResult = runGit(ctx.cwd, ["rev-parse", "--show-toplevel"]);
      if (rootResult.code !== 0) {
        notify(`Cannot resolve the Git checkout: ${rootResult.err.trim() || `exit ${rootResult.code}`}`, "error");
        return;
      }
      const root = stripLineEnding(rootResult.out);
      const repositoryIdentity = worktreeRepositoryIdentity(ctx.cwd);
      if (!repositoryIdentity) {
        notify("Cannot verify the current repository identity; create stopped before changing Git state.", "error");
        return;
      }
      const beforeInventory = readGitWorktrees(ctx.cwd);
      if (beforeInventory.kind === "error") {
        notify(`Cannot read Git worktree registrations: ${beforeInventory.detail}. Create stopped before changing Git state.`, "error");
        return;
      }
      const beforeEntries = beforeInventory.entries;
      const beforeBranchEntries = beforeEntries.filter((entry) => entry.branch === name);
      const liveBranchEntries = beforeBranchEntries.filter((entry) => isLiveWorktree(entry, repositoryIdentity));
      if (liveBranchEntries.length > 1 || beforeBranchEntries.length !== liveBranchEntries.length) {
        notify(
          `Cannot confirm a unique live worktree for branch ${name}; its Git registration is stale, foreign, or duplicated. Repository unchanged.`,
          "error",
        );
        return;
      }
      const branchExistedBefore = branchOid(ctx.cwd, name) !== null;
      if (liveBranchEntries.length === 1 && !branchExistedBefore) {
        notify(`Git registered a live worktree for ${name}, but its branch ref cannot be resolved. Repository unchanged.`, "error");
        return;
      }

      const baseDir = worktreeBaseDir();
      const directorySlug = slugify(name);
      const wtPath = path.join(baseDir, `${path.basename(root)}-${directorySlug}`);
      const expectedWorktrunkPath = process.env.OMP_WORKTREE_DIR ? wtPath : null;
      const pathConflict = (targetPath: string): string | null => {
        const registration = beforeEntries.find((entry) => canonicalPath(entry.path) === canonicalPath(targetPath));
        if (registration) {
          return `Path ${shortPath(targetPath)} is already registered for ${registration.branch ?? "a detached worktree"}`;
        }
        if (existsSync(targetPath)) {
          return `Path ${shortPath(targetPath)} already exists and is not a registered worktree for branch ${name}`;
        }
        return null;
      };

      const reportCreateFailure = (
        operation: string,
        detail: string,
        reconciliation: CreateReconciliation,
        worktrunkStarted: boolean,
      ): void => {
        const noRetry = worktrunkStarted ? "Native Git was not retried." : "No additional write was attempted.";
        if (reconciliation.kind === "confirmed") {
          prepareMoveHandoff(reconciliation.entry.path);
          const state = reconciliation.created ? "appeared during this command" : "was already registered";
          notify(
            `${operation}: ${detail}. Git confirms a live registered worktree for branch ${name} at ${shortPath(reconciliation.entry.path)} (${state}). ${noRetry}`,
            "error",
          );
        } else if (reconciliation.kind === "not_created") {
          notify(
            `${operation}: ${detail}. Git confirms the worktree was not created for branch ${name}: ${reconciliation.detail}. ${noRetry}`,
            "error",
          );
        } else {
          notify(
            `${operation}: ${detail}. Git cannot confirm whether a worktree was created for branch ${name}: ${reconciliation.detail}. Inspect /wtm list and Git state before retrying. ${noRetry}`,
            "error",
          );
        }
      };

      const backend = resolveWorktrunk(ctx.cwd);
      if (backend.kind === "available") {
        const probe = probeWorktrunkList(backend, ctx.cwd);
        if (probe.kind === "error") {
          notify(`Worktrunk switch probe failed (${probe.detail}); using native Git.`, "warning");
        } else {
          if (expectedWorktrunkPath && liveBranchEntries.length === 0) {
            const conflict = pathConflict(expectedWorktrunkPath);
            if (conflict) {
              notify(`${conflict}; refusing to reuse a colliding worktree directory. Repository unchanged.`, "error");
              return;
            }
          }
          const worktreeExists = liveBranchEntries.length === 1;
          const phases = worktreeExists
            ? ["pre-switch", "post-switch"]
            : ["pre-switch", "pre-start", "post-start", "post-switch"];
          const approval = checkWorktrunkApprovals(backend, ctx.cwd, phases);
          if (approval.kind === "error") {
            notify(`Worktrunk approval probe failed (${approval.detail}); using native Git.`, "warning");
          } else if (approval.kind === "blocked") {
            reportApprovalBlock(notify, approval);
            return;
          } else {
            const worktrunkArgs = ["switch"];
            if (!branchExistedBefore) {
              worktrunkArgs.push("--create", name, `--base=${baseRef || "@"}`);
            } else {
              worktrunkArgs.push(name);
            }
            worktrunkArgs.push("--no-cd", "--format=json");
            if (process.env.OMP_WORKTREE_DIR) {
              worktrunkArgs.push("--config-set", `worktree-path=${JSON.stringify(wtPath)}`);
            }

            const result = runWorktrunk(backend, ctx.cwd, worktrunkArgs);
            const switchDetail = filterWorktrunkStderr(result.err);
            const reconcile = (reportedPath: string | null = expectedWorktrunkPath) =>
              reconcileCreateOutcome(
                ctx.cwd,
                name,
                repositoryIdentity,
                reportedPath,
                branchExistedBefore,
                beforeEntries,
              );
            if (result.code !== 0) {
              reportCreateFailure(
                "Worktrunk switch failed",
                switchDetail || `exit ${result.code}`,
                reconcile(),
                true,
              );
              return;
            }

            const switched = parseWorktrunkSwitch(result.out);
            if (!switched) {
              const detail = ["incompatible Worktrunk JSON", switchDetail].filter(Boolean).join(": ");
              reportCreateFailure("Worktrunk switch returned incompatible JSON", detail, reconcile(), true);
              return;
            }

            const afterInventory = readGitWorktrees(ctx.cwd);
            const switchedEntry = afterInventory.kind === "ok"
              ? afterInventory.entries.find((entry) => canonicalPath(entry.path) === canonicalPath(switched.path))
              : null;
            if (
              switched.branch !== name ||
              !switchedEntry ||
              switchedEntry.branch !== name ||
              !isLiveWorktree(switchedEntry, repositoryIdentity) ||
              branchOid(ctx.cwd, name) === null
            ) {
              const detail = afterInventory.kind === "error"
                ? afterInventory.detail
                : `reported ${switched.branch} at ${shortPath(switched.path)}, which is not a live Git registration for ${name}`;
              reportCreateFailure(
                "Worktrunk switch result was incompatible",
                [detail, switchDetail].filter(Boolean).join(": "),
                reconcile(switched.path),
                true,
              );
              return;
            }
            notify(`${worktreeExists ? "Reusing" : "Created"} Worktrunk worktree: ${shortPath(switchedEntry.path)} (branch ${name})`, "info");
            reportWorktrunkStderr(notify, result.err);
            prepareMoveHandoff(switchedEntry.path);
            return;
          }
        }
      } else if (backend.kind !== "missing") {
        notify(worktrunkFallbackWarning(backend), "warning");
      }

      if (liveBranchEntries.length === 1) {
        const existing = liveBranchEntries[0];
        notify(`Reusing existing worktree: ${shortPath(existing.path)} (branch ${name})`, "info");
        prepareMoveHandoff(existing.path);
        return;
      }

      const conflict = pathConflict(wtPath);
      if (conflict) {
        notify(`${conflict}; refusing to reuse a colliding worktree directory. Repository unchanged.`, "error");
        return;
      }
      const gitArgs = ["worktree", "add"];
      if (branchExistedBefore) gitArgs.push(wtPath, name);
      else if (baseRef) gitArgs.push(wtPath, "-b", name, baseRef);
      else gitArgs.push(wtPath, "-b", name);
      const result = runGit(ctx.cwd, gitArgs);
      if (result.code !== 0) {
        const detail = result.err.trim() || `exit ${result.code}`;
        reportCreateFailure(
          "git worktree add failed",
          detail,
          reconcileCreateOutcome(ctx.cwd, name, repositoryIdentity, wtPath, branchExistedBefore, beforeEntries),
          false,
        );
        return;
      }

      const afterInventory = readGitWorktrees(ctx.cwd);
      const destination = afterInventory.kind === "ok"
        ? afterInventory.entries.find((entry) =>
          canonicalPath(entry.path) === canonicalPath(wtPath) &&
          entry.branch === name &&
          isLiveWorktree(entry, repositoryIdentity)
        )
        : null;
      if (!destination || branchOid(ctx.cwd, name) === null) {
        const reconciliation = reconcileCreateOutcome(
          ctx.cwd,
          name,
          repositoryIdentity,
          wtPath,
          branchExistedBefore,
          beforeEntries,
        );
        reportCreateFailure(
          "git worktree add succeeded but Git verification failed",
          afterInventory.kind === "error"
            ? afterInventory.detail
            : `could not verify ${shortPath(wtPath)} as a live worktree for ${name}`,
          reconciliation,
          false,
        );
        return;
      }
      notify(`Created worktree: ${shortPath(destination.path)} (branch ${name})`, "info");
      prepareMoveHandoff(destination.path);
    },
  });
}
