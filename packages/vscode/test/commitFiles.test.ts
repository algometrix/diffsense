import { describe, expect, test } from "vitest";
import { cachedFileReader } from "../src/commitFiles.js";

/** Reads from a fixed table and counts reads; git is an outside program. */
function fakeGit(failing: ReadonlySet<string> = new Set()) {
  const reads: string[] = [];
  const read = async (_root: string, commit: string, file: string): Promise<string> => {
    reads.push(`${commit}:${file}`);
    if (failing.has(file)) throw new Error(`no ${file} at ${commit}`);
    return `text of ${file} at ${commit}`;
  };
  return { reads, read };
}

describe("cachedFileReader", () => {
  test("a file read once at a commit is not read again", async () => {
    const git = fakeGit();
    const read = cachedFileReader(git.read);
    expect(await read("/r", "abc", "tickets.py")).toBe("text of tickets.py at abc");
    await read("/r", "abc", "tickets.py");
    await read("/r", "def", "tickets.py");
    expect(git.reads).toEqual(["abc:tickets.py", "def:tickets.py"]);
  });

  test("past its capacity it forgets the file read least recently", async () => {
    const git = fakeGit();
    const read = cachedFileReader(git.read, 2);
    await read("/r", "abc", "tickets.py");
    await read("/r", "abc", "users.py");
    await read("/r", "abc", "tickets.py");
    await read("/r", "abc", "receipts.py");
    await read("/r", "abc", "tickets.py");
    await read("/r", "abc", "users.py");
    expect(git.reads).toEqual(["abc:tickets.py", "abc:users.py", "abc:receipts.py", "abc:users.py"]);
  });

  test("a failed read is not kept, so the next lookup tries again", async () => {
    const git = fakeGit(new Set(["tickets.py"]));
    const read = cachedFileReader(git.read);
    await expect(read("/r", "abc", "tickets.py")).rejects.toThrow("no tickets.py");
    await expect(read("/r", "abc", "tickets.py")).rejects.toThrow("no tickets.py");
    expect(git.reads).toEqual(["abc:tickets.py", "abc:tickets.py"]);
  });
});
