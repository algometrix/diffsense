// Writes a file so a reader sees either the old content or the new content, never a half-written file.
import { randomBytes } from "node:crypto";
import { open, rename, unlink } from "node:fs/promises";
import { basename, dirname, join } from "node:path";

function writeFailure(path: string, cause: unknown): Error {
  const reason = (cause as NodeJS.ErrnoException).code ?? "unknown error";
  return new Error(`Cannot write ${path}: ${reason}`, { cause });
}

export async function writeFileAtomic(path: string, text: string): Promise<void> {
  const temp = join(dirname(path), `.${basename(path)}.${randomBytes(6).toString("hex")}.tmp`);
  // "wx" creates the file exclusively, so an existing file of that name is never overwritten.
  const handle = await open(temp, "wx").catch((error: unknown) => {
    throw writeFailure(path, error);
  });
  try {
    try {
      await handle.writeFile(text, "utf8");
    } finally {
      await handle.close();
    }
    await rename(temp, path);
  } catch (error) {
    // The write or rename error is the one reported; a failure to clean up the temp file is ignored.
    await unlink(temp).catch(() => undefined);
    throw writeFailure(path, error);
  }
}
