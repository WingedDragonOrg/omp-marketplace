import { constants, createWriteStream } from "node:fs";
import { copyFile, link, lstat, mkdtemp, open, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { pipeline } from "node:stream/promises";
import type { ResourceContext } from "./resource.ts";

async function workspacePath(cwd: string, path: string) {
  const local = relative(cwd, resolve(cwd, path));
  if (!local || local === ".." || local.startsWith(`..${sep}`) || isAbsolute(local) || path.endsWith(sep)) {
    throw new Error("Octo transfer requires a file path inside the workspace");
  }
  const file = join(await realpath(cwd), local);
  if (await realpath(dirname(file)) !== dirname(file)) throw new Error("Octo workspace path may not traverse symlinks");
  return file;
}

export async function withUploadFile<T>(ctx: ResourceContext, path: string, run: (stagedPath: string) => Promise<T>): Promise<T> {
  const file = await workspacePath(ctx.cwd, path);
  const before = await lstat(file, { bigint: true });
  if (!before.isFile()) throw new Error("Octo upload requires a regular file, not a symlink or directory");
  const stage = await mkdtemp(join(tmpdir(), "octo-upload-"));
  try {
    // The CLI reopens by path during a transfer. Give it only an isolated copy of the opened inode.
    const snapshot = join(stage, basename(file));
    const source = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      const opened = await source.stat({ bigint: true });
      if (opened.ino !== before.ino || opened.dev !== before.dev || await realpath(file) !== file) {
        throw new Error("Octo upload source changed before capture");
      }
      await pipeline(source.createReadStream({ autoClose: false }), createWriteStream(snapshot, { flags: "wx", mode: 0o600 }), { signal: ctx.signal });
      const after = await source.stat({ bigint: true });
      if (before.ctimeNs !== after.ctimeNs || before.size !== after.size) throw new Error("Octo upload source changed during capture");
    } finally {
      await source.close();
    }
    ctx.signal?.throwIfAborted();
    return await run(snapshot);
  } finally {
    await rm(stage, { recursive: true, force: true });
  }
}

export async function withDownloadFile<T>(ctx: ResourceContext, path: string, run: (stagedPath: string) => Promise<T>): Promise<T> {
  const destination = await workspacePath(ctx.cwd, path);
  try {
    await lstat(destination);
    throw new Error("Octo download destination already exists");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
  const stage = await mkdtemp(join(tmpdir(), "octo-download-"));
  try {
    const snapshot = join(stage, "file");
    const result = await run(snapshot);
    ctx.signal?.throwIfAborted();
    if (!(await lstat(snapshot)).isFile()) throw new Error("Octo download requires a regular file, not a symlink or directory");
    // Recheck the parent after network I/O. Never overwrite a concurrent file or dangling symlink.
    if (await workspacePath(ctx.cwd, path) !== destination) throw new Error("Octo workspace changed during download");
    try {
      await link(snapshot, destination);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EXDEV") throw error;
      await copyFile(snapshot, destination, constants.COPYFILE_EXCL);
    }
    return result;
  } finally {
    await rm(stage, { recursive: true, force: true });
  }
}
