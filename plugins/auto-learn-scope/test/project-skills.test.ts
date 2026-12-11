import { afterEach, describe, expect, test } from "bun:test";
import { execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, mkdir, readFile, readdir, rm, stat, symlink, writeFile, link } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

type UnknownRecord = Record<string, unknown>;
type ProjectSkillInput = {
  cwd: string;
  name: string;
  description?: string;
  body?: string;
};
type ProjectSkillWriter = {
  create(input: ProjectSkillInput): Promise<{ path: string }>;
  update(input: ProjectSkillInput): Promise<{ path: string }>;
  delete(input: Pick<ProjectSkillInput, "cwd" | "name">): Promise<void>;
};
type ProjectSkillsModule = UnknownRecord & {
  createProjectSkillWriter?: () => ProjectSkillWriter;
};

type RepositoryFixture = {
  root: string;
  cwd: string;
};

const modulePromise: Promise<ProjectSkillsModule> = import("../src/project-skills")
  .then(module => module as ProjectSkillsModule)
  .catch(() => ({}));
const temporaryRoots: string[] = [];

async function pathExists(path: string): Promise<boolean> {
  try {
    await stat(path);
    return true;
  } catch {
    return false;
  }
}

async function makeRepository(): Promise<RepositoryFixture> {
  const root = await mkdtemp(join(tmpdir(), "auto-learn-scope-repo-"));
  temporaryRoots.push(root);
  execFileSync("git", ["init", "--quiet", root], { stdio: "ignore" });
  const cwd = join(root, "packages", "app");
  await mkdir(cwd, { recursive: true });
  return { root, cwd };
}

async function makeDirectoryWithoutGit(): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), "auto-learn-scope-no-git-"));
  temporaryRoots.push(root);
  return root;
}

async function writer(): Promise<ProjectSkillWriter> {
  const module = await modulePromise;
  if (typeof module.createProjectSkillWriter !== "function") {
    throw new Error("src/project-skills.ts must export createProjectSkillWriter()");
  }
  return module.createProjectSkillWriter();
}

function skillFile(root: string, name: string): string {
  return join(root, ".omp", "skills", name, "SKILL.md");
}

function skillDirectory(root: string, name: string): string {
  return join(root, ".omp", "skills", name);
}

function standardSkillText(name: string, description: string, body: string): string {
  return `---\nname: ${name}\ndescription: ${description}\n---\n\n${body.trim()}\n`;
}

async function runChild(source: string): Promise<{ code: number | null; stdout: string; stderr: string }> {
  const child = spawn(process.execPath, ["-e", source], { stdio: ["ignore", "pipe", "pipe"] });
  let stdout = "";
  let stderr = "";
  child.stdout?.setEncoding("utf8");
  child.stdout?.on("data", (chunk: string) => {
    stdout += chunk;
  });
  child.stderr?.setEncoding("utf8");
  child.stderr?.on("data", (chunk: string) => {
    stderr += chunk;
  });
  const [code] = (await once(child, "close")) as [number | null];
  return { code, stdout, stderr };
}

function runInterruptedProjectCreate(root: string, name: string, afterPublish: boolean): Promise<number | null> {
  const moduleUrl = new URL("../src/project-skills.ts", import.meta.url).href;
  const target = skillFile(root, name);
  const exitCode = afterPublish ? 87 : 86;
  const source = `
    import { mock } from "bun:test";
    import * as fs from "node:fs/promises";
    const originalLink = fs.link;
    mock.module("node:fs/promises", () => ({
      ...fs,
      async link(source, destination) {
        if (String(destination) === ${JSON.stringify(target)}) {
          ${afterPublish ? "await originalLink(source, destination);" : ""}
          process.exit(${exitCode});
        }
        return originalLink(source, destination);
      },
    }));
    const { createProjectSkillWriter } = await import(${JSON.stringify(moduleUrl)});
    await createProjectSkillWriter().create({
      cwd: ${JSON.stringify(root)},
      name: ${JSON.stringify(name)},
      description: "Interrupted create.",
      body: "Complete temporary content.",
    });
    process.exit(0);
  `;
  return runChild(source).then(result => result.code);
}

function runCreateWithWriteFailure(root: string, name: string): Promise<{ code: number | null; stdout: string; stderr: string }> {
  const moduleUrl = new URL("../src/project-skills.ts", import.meta.url).href;
  const source = `
    import { mock } from "bun:test";
    import * as fs from "node:fs/promises";
    const originalOpen = fs.open;
    mock.module("node:fs/promises", () => ({
      ...fs,
      async open(...args) {
        const handle = await originalOpen(...args);
        if (!String(args[0]).includes(".SKILL.md.tmp-")) return handle;
        return {
          async writeFile() {
            const error = new Error("injected temporary write failure");
            error.code = "EIO";
            throw error;
          },
          close: () => handle.close(),
        };
      },
    }));
    const { createProjectSkillWriter } = await import(${JSON.stringify(moduleUrl)});
    try {
      await createProjectSkillWriter().create({
        cwd: ${JSON.stringify(root)},
        name: ${JSON.stringify(name)},
        description: "Failed create.",
        body: "Body.",
      });
      process.stdout.write("unexpected success");
      process.exit(87);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      process.stdout.write(message);
      if (!message.includes("temporary file could not be written safely")) process.exitCode = 88;
    }
  `;
  return runChild(source);
}

function runConcurrentProjectCreate(
  root: string,
  name: string,
  description: string,
  body: string,
  marker: string,
  otherMarker: string,
): Promise<{ code: number | null; stdout: string; stderr: string }> {
  const moduleUrl = new URL("../src/project-skills.ts", import.meta.url).href;
  const source = `
    import { access, writeFile } from "node:fs/promises";
    const marker = ${JSON.stringify(join(root, marker))};
    const otherMarker = ${JSON.stringify(join(root, otherMarker))};
    await writeFile(marker, "ready", "utf8");
    const deadline = Date.now() + 5000;
    let ready = false;
    while (!ready && Date.now() < deadline) {
      try {
        await access(otherMarker);
        ready = true;
      } catch {
        // Child processes coordinate through filesystem markers; fake timers cannot advance the other process.
        await new Promise(resolve => setTimeout(resolve, 5));
      }
    }
    if (!ready) process.exit(89);
    const { createProjectSkillWriter } = await import(${JSON.stringify(moduleUrl)});
    try {
      await createProjectSkillWriter().create({
        cwd: ${JSON.stringify(root)},
        name: ${JSON.stringify(name)},
        description: ${JSON.stringify(description)},
        body: ${JSON.stringify(body)},
      });
      process.stdout.write("created");
    } catch (error) {
      process.stdout.write(error instanceof Error ? error.message : String(error));
    }
  `;
  return runChild(source);
}

afterEach(async () => {
  await Promise.all(temporaryRoots.splice(0).map(root => rm(root, { recursive: true, force: true })));
});

describe("project skill writer", () => {
  test("project create writes standard frontmatter and body below the repository without a global managed skill", async () => {
    const { root, cwd } = await makeRepository();
    const projectWriter = await writer();
    const result = await projectWriter.create({
      cwd,
      name: " Demo-Run ",
      description: "A reusable procedure.",
      body: "# Demo Run\n\n1. Run the command.",
    });

    const file = skillFile(root, "demo-run");
    expect(result.path).toBe(file);
    expect(await readFile(file, "utf8")).toBe(
      standardSkillText("demo-run", "A reusable procedure.", "# Demo Run\n\n1. Run the command."),
    );
    expect((await stat(file)).nlink).toBe(1);
    expect(await pathExists(join(root, ".omp", "managed-skills"))).toBe(false);
    expect(await pathExists(join(root, ".omp", "agent", "managed-skills"))).toBe(false);
  });

  test("project create rejects an existing skill and preserves its original file", async () => {
    const { root, cwd } = await makeRepository();
    const projectWriter = await writer();
    const input = { cwd, name: "repeatable", description: "Original.", body: "Original body." };
    await projectWriter.create(input);

    await expect(projectWriter.create({ ...input, body: "Replacement body." })).rejects.toThrow(/exist|create|update/i);
    expect(await readFile(skillFile(root, "repeatable"), "utf8")).toBe(
      standardSkillText("repeatable", "Original.", "Original body."),
    );
    expect((await stat(skillFile(root, "repeatable"))).nlink).toBe(1);
  });

  test("project create retries successfully after interruption before publication", async () => {
    const { root, cwd } = await makeRepository();
    const name = "interrupted-before-publish";
    const exitCode = await runInterruptedProjectCreate(root, name, false);
    const directory = skillDirectory(root, name);
    const temporaryFiles = (await readdir(directory)).filter(entry => entry.startsWith(".SKILL.md.tmp-"));

    expect(exitCode).toBe(86);
    expect(await pathExists(skillFile(root, name))).toBe(false);
    expect(temporaryFiles.length).toBe(1);
    expect(await readFile(join(directory, temporaryFiles[0]!), "utf8")).toBe(
      standardSkillText(name, "Interrupted create.", "Complete temporary content."),
    );
    expect((await stat(join(directory, temporaryFiles[0]!))).nlink).toBe(1);

    const result = await (await writer()).create({
      cwd,
      name,
      description: "Retry create.",
      body: "Retry body.",
    });
    expect(result.path).toBe(skillFile(root, name));
    expect(await readFile(result.path, "utf8")).toBe(standardSkillText(name, "Retry create.", "Retry body."));
    expect((await stat(result.path)).nlink).toBe(1);
  });

  test("project create repairs a published temporary hard link after interruption before cleanup", async () => {
    const { root, cwd } = await makeRepository();
    const name = "interrupted-after-publish";
    const expected = standardSkillText(name, "Interrupted create.", "Complete temporary content.");
    expect(await runInterruptedProjectCreate(root, name, true)).toBe(87);

    const file = skillFile(root, name);
    expect(await readFile(file, "utf8")).toBe(expected);
    expect((await stat(file)).nlink).toBe(2);
    await expect(
      (await writer()).create({ cwd, name, description: "Retry create.", body: "Retry body." }),
    ).rejects.toThrow(/already exists|update/i);
    expect((await stat(file)).nlink).toBe(1);
    expect((await readdir(skillDirectory(root, name))).filter(entry => entry.startsWith(".SKILL.md.tmp-"))).toHaveLength(0);
  });

  test("a temporary-file write error leaves no visible skill or temporary residue", async () => {
    const { root } = await makeRepository();
    const name = "failed-write";
    const result = await runCreateWithWriteFailure(root, name);

    expect(result.code).toBe(0);
    expect(result.stdout).toMatch(/temporary file could not be written safely/i);
    expect(await pathExists(skillFile(root, name))).toBe(false);
    expect(await readdir(skillDirectory(root, name))).toEqual([]);
  });

  test("two independent creators publish exactly one complete file without replacing the winner", async () => {
    const { root } = await makeRepository();
    const name = "racing-creators";
    const firstBody = "First complete body.";
    const secondBody = "Second complete body.";
    const [first, second] = await Promise.all([
      runConcurrentProjectCreate(root, name, "First writer.", firstBody, ".creator-a-ready", ".creator-b-ready"),
      runConcurrentProjectCreate(root, name, "Second writer.", secondBody, ".creator-b-ready", ".creator-a-ready"),
    ]);

    expect(first.code).toBe(0);
    expect(second.code).toBe(0);
    expect([first.stdout, second.stdout].filter(result => result === "created")).toHaveLength(1);
    expect([first.stdout, second.stdout].filter(result => /already exists/.test(result))).toHaveLength(1);
    const persisted = await readFile(skillFile(root, name), "utf8");
    expect([
      standardSkillText(name, "First writer.", firstBody),
      standardSkillText(name, "Second writer.", secondBody),
    ]).toContain(persisted);
    expect((await stat(skillFile(root, name))).nlink).toBe(1);
    expect((await readdir(skillDirectory(root, name))).filter(entry => entry.startsWith(".SKILL.md.tmp-"))).toHaveLength(0);
  });

  test("project create rejects an existing symlink without changing its target", async () => {
    const { root, cwd } = await makeRepository();
    const target = join(root, "existing-skill-target.md");
    await writeFile(target, "preserve this target", "utf8");
    await mkdir(skillDirectory(root, "existing-link"), { recursive: true });
    await symlink(target, skillFile(root, "existing-link"), "file");

    await expect(
      (await writer()).create({ cwd, name: "existing-link", description: "Replacement.", body: "Replacement body." }),
    ).rejects.toThrow(/symlink|exists|safe/i);
    expect(await readFile(target, "utf8")).toBe("preserve this target");
  });

  test("project create preserves existing hard links and unrelated staging-like paths", async () => {
    const { root, cwd } = await makeRepository();
    const name = "existing-hard-link";
    const file = skillFile(root, name);
    const otherLink = join(root, "outside-hard-link.md");
    const stagingLikeFile = join(skillDirectory(root, name), ".SKILL.md.tmp-123-0-0123456789abcdef01234567");
    await mkdir(skillDirectory(root, name), { recursive: true });
    await writeFile(file, "existing user content", "utf8");
    await link(file, otherLink);
    await writeFile(stagingLikeFile, "unrelated staging-like user file", "utf8");

    await expect(
      (await writer()).create({ cwd, name, description: "Replacement.", body: "Replacement body." }),
    ).rejects.toThrow(/already exists|update/i);
    expect(await readFile(file, "utf8")).toBe("existing user content");
    expect(await readFile(otherLink, "utf8")).toBe("existing user content");
    expect((await stat(file)).nlink).toBe(2);
    expect(await readFile(stagingLikeFile, "utf8")).toBe("unrelated staging-like user file");
  });
 


  test("project update rejects a missing skill without creating a file", async () => {
    const { root, cwd } = await makeRepository();
    const projectWriter = await writer();

    await expect(
      projectWriter.update({ cwd, name: "missing", description: "Description.", body: "Body." }),
    ).rejects.toThrow(/exist|create/i);
    expect(await pathExists(skillFile(root, "missing"))).toBe(false);
  });

  test("project delete rejects a missing skill without removing an unrelated path", async () => {
    const { root, cwd } = await makeRepository();
    const projectWriter = await writer();
    const unrelated = join(root, "keep.txt");
    await writeFile(unrelated, "keep", "utf8");

    await expect(projectWriter.delete({ cwd, name: "missing" })).rejects.toThrow(/exist|delete/i);
    expect(await readFile(unrelated, "utf8")).toBe("keep");
  });

  test("project update replaces only an existing regular skill file", async () => {
    const { root, cwd } = await makeRepository();
    const projectWriter = await writer();
    await projectWriter.create({ cwd, name: "replace-me", description: "Before.", body: "Before body." });

    const result = await projectWriter.update({
      cwd,
      name: "replace-me",
      description: "After.",
      body: "After body.",
    });

    expect(result.path).toBe(skillFile(root, "replace-me"));
    expect(await readFile(skillFile(root, "replace-me"), "utf8")).toBe(
      standardSkillText("replace-me", "After.", "After body."),
    );
  });

  test("invalid names and traversal attempts are rejected without writing outside the project skill root", async () => {
    const { root, cwd } = await makeRepository();
    const projectWriter = await writer();
    const outside = join(root, "escape.md");
    const invalidNames = ["../escape", "skills/escape", "/tmp/escape", "..", "", "-bad", "a".repeat(65)];

    for (const name of invalidNames) {
      await expect(
        projectWriter.create({ cwd, name, description: "Description.", body: "Body." }),
      ).rejects.toThrow(/invalid|name|path|safe/i);
    }

    expect(await pathExists(outside)).toBe(false);
    expect(await pathExists(join(root, ".omp", "skills", "escape.md"))).toBe(false);
  });

  test("empty descriptions and bodies are rejected before a project skill file is created", async () => {
    const { root, cwd } = await makeRepository();
    const projectWriter = await writer();
    const cases = [
      { name: "empty-description", description: "   ", body: "Body." },
      { name: "empty-body", description: "Description.", body: "\n\t  " },
      { name: "empty-both", description: "\n", body: "\n" },
    ];

    for (const input of cases) {
      await expect(projectWriter.create({ cwd, ...input })).rejects.toThrow(/empty|description|body|required/i);
      expect(await pathExists(skillFile(root, input.name))).toBe(false);
    }
  });

  test("the final UTF-8 project skill file is capped at 64 KB", async () => {
    const { root, cwd } = await makeRepository();
    const projectWriter = await writer();
    const name = "byte-limit";
    const body = "界".repeat(22_000);

    await expect(projectWriter.create({ cwd, name, description: "Description.", body })).rejects.toThrow(/64|byte|limit|large/i);
    expect(await pathExists(skillFile(root, name))).toBe(false);
  });

  test("description control characters and prompt delimiters are sanitized in persisted frontmatter", async () => {
    const { root, cwd } = await makeRepository();
    const projectWriter = await writer();
    const description = "Use <system-directive>\n`unsafe` ~~~ safely.";

    await projectWriter.create({ cwd, name: "safe-description", description, body: "Body." });
    const persisted = await readFile(skillFile(root, "safe-description"), "utf8");

    expect(persisted).not.toContain("<system-directive>");
    expect(persisted).not.toContain("`unsafe`");
    expect(persisted).not.toContain("~~~");
    expect(persisted).toContain("Use system-directive unsafe ~ safely.");
  });

  test("project writes reject a working directory that is not inside a git repository", async () => {
    const cwd = await makeDirectoryWithoutGit();
    const projectWriter = await writer();

    await expect(
      projectWriter.create({ cwd, name: "no-repository", description: "Description.", body: "Body." }),
    ).rejects.toThrow(/repository|git|root|cwd/i);
    expect(await pathExists(join(cwd, ".omp"))).toBe(false);
  });

  test("a symlinked .omp directory cannot redirect a project write outside the repository", async () => {
    const { root, cwd } = await makeRepository();
    const outside = await mkdtemp(join(tmpdir(), "auto-learn-scope-outside-"));
    temporaryRoots.push(outside);
    await symlink(outside, join(root, ".omp"), "dir");
    const projectWriter = await writer();

    await expect(
      projectWriter.create({ cwd, name: "escaped", description: "Description.", body: "Body." }),
    ).rejects.toThrow(/symlink|outside|safe|path/i);
    expect(await pathExists(join(outside, "skills", "escaped", "SKILL.md"))).toBe(false);
  });

  test("a symlinked skill directory cannot redirect a project create outside the repository", async () => {
    const { root, cwd } = await makeRepository();
    const outside = await mkdtemp(join(tmpdir(), "auto-learn-scope-outside-"));
    temporaryRoots.push(outside);
    await mkdir(join(root, ".omp", "skills"), { recursive: true });
    await symlink(outside, skillDirectory(root, "escaped"), "dir");
    const projectWriter = await writer();

    await expect(
      projectWriter.create({ cwd, name: "escaped", description: "Description.", body: "Body." }),
    ).rejects.toThrow(/symlink|outside|safe|path/i);
    expect(await pathExists(join(outside, "SKILL.md"))).toBe(false);
  });

  test("a symlinked SKILL.md is rejected during update and its target remains unchanged", async () => {
    const { root, cwd } = await makeRepository();
    const projectWriter = await writer();
    await projectWriter.create({ cwd, name: "linked", description: "Original.", body: "Original body." });
    const target = join(root, "outside.md");
    await writeFile(target, "outside original", "utf8");
    await rm(skillFile(root, "linked"));
    await symlink(target, skillFile(root, "linked"), "file");

    await expect(
      projectWriter.update({ cwd, name: "linked", description: "New.", body: "New body." }),
    ).rejects.toThrow(/symlink|regular|safe|overwrite/i);
    expect(await readFile(target, "utf8")).toBe("outside original");
  });

  test("an update rejects a shared-inode hard-linked SKILL.md without changing either link", async () => {
    const { root, cwd } = await makeRepository();
    const projectWriter = await writer();
    await projectWriter.create({ cwd, name: "hard-linked", description: "Original.", body: "Original body." });
    const otherLink = join(root, "outside-hard-link.md");
    await link(skillFile(root, "hard-linked"), otherLink);

    await expect(
      projectWriter.update({ cwd, name: "hard-linked", description: "New.", body: "New body." }),
    ).rejects.toThrow(/hard|link|shared|regular/i);
    expect(await readFile(skillFile(root, "hard-linked"), "utf8")).toBe(
      standardSkillText("hard-linked", "Original.", "Original body."),
    );
    expect(await readFile(otherLink, "utf8")).toBe(
      standardSkillText("hard-linked", "Original.", "Original body."),
    );
  });

  test("an update rejects a non-regular SKILL.md instead of replacing a directory", async () => {
    const { root, cwd } = await makeRepository();
    const projectWriter = await writer();
    await mkdir(skillDirectory(root, "directory-target"), { recursive: true });
    await mkdir(skillFile(root, "directory-target"), { recursive: true });

    await expect(
      projectWriter.update({ cwd, name: "directory-target", description: "Description.", body: "Body." }),
    ).rejects.toThrow(/regular|directory|file|overwrite/i);
    expect(await pathExists(skillFile(root, "directory-target"))).toBe(true);
  });

  test("delete refuses a symlinked skill directory without deleting its outside target", async () => {
    const { root, cwd } = await makeRepository();
    const outside = await mkdtemp(join(tmpdir(), "auto-learn-scope-outside-"));
    temporaryRoots.push(outside);
    await writeFile(join(outside, "keep.txt"), "keep", "utf8");
    await mkdir(join(root, ".omp", "skills"), { recursive: true });
    await symlink(outside, skillDirectory(root, "linked-delete"), "dir");
    const projectWriter = await writer();

    await expect(projectWriter.delete({ cwd, name: "linked-delete" })).rejects.toThrow(/symlink|outside|safe/i);
    expect(await readFile(join(outside, "keep.txt"), "utf8")).toBe("keep");
  });

  test("same-name concurrent mutations are committed in invocation order", async () => {
    const { root, cwd } = await makeRepository();
    const projectWriter = await writer();
    const creating = projectWriter.create({ cwd, name: "serialized", description: "First.", body: "First body." });
    const updating = projectWriter.update({ cwd, name: "serialized", description: "Second.", body: "Second body." });

    const results = await Promise.allSettled([creating, updating]);
    expect(results[0]?.status).toBe("fulfilled");
    expect(results[1]?.status).toBe("fulfilled");
    expect(await readFile(skillFile(root, "serialized"), "utf8")).toBe(
      standardSkillText("serialized", "Second.", "Second body."),
    );
  });

  test("different-name concurrent creates both complete without manual serialization", async () => {
    const { root, cwd } = await makeRepository();
    const projectWriter = await writer();

    await Promise.all([
      projectWriter.create({ cwd, name: "first", description: "First.", body: "First body." }),
      projectWriter.create({ cwd, name: "second", description: "Second.", body: "Second body." }),
    ]);

    expect(await pathExists(skillFile(root, "first"))).toBe(true);
    expect(await pathExists(skillFile(root, "second"))).toBe(true);
  });
});
