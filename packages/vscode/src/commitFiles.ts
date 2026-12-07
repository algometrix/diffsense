// Reading files as they are at a commit, with a small cache for lookups made on every cursor move. No `vscode` import.
import { fileAt } from "./git.js";

/** Reads a file as it is at a commit. */
export type ReadCommitFile = (repoRoot: string, commit: string, file: string) => Promise<string>;

/** Files read at a commit are kept: the cursor stays in a few files, and a commit's files never change. */
export const MAX_CACHED_FILES = 64;

/** `read`, remembering the last files read. A failed read is forgotten, so the next lookup tries again. */
export function cachedFileReader(read: ReadCommitFile = fileAt, capacity = MAX_CACHED_FILES): ReadCommitFile {
  const cache = new Map<string, Promise<string>>();
  return (repoRoot, commit, file) => {
    const key = JSON.stringify([repoRoot, commit, file]);
    const known = cache.get(key);
    // Taken out and put back, so the files read least recently go first.
    if (known) cache.delete(key);
    const text = known ?? read(repoRoot, commit, file);
    cache.set(key, text);
    if (!known) void text.catch(() => cache.delete(key));
    const [oldest] = cache.keys();
    if (cache.size > capacity && oldest !== undefined) cache.delete(oldest);
    return text;
  };
}
