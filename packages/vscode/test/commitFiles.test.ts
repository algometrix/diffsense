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
    expect(await read("/r", "abc", "orders.py")).toBe("text of orders.py at abc");
    await read("/r", "abc", "orders.py");
    await read("/r", "def", "orders.py");
    expect(git.reads).toEqual(["abc:orders.py", "def:orders.py"]);
  });

  test("past its capacity it forgets the file read least recently", async () => {
    const git = fakeGit();
    const read = cachedFileReader(git.read, 2);
    await read("/r", "abc", "orders.py");
    await read("/r", "abc", "users.py");
    await read("/r", "abc", "orders.py");
    await read("/r", "abc", "invoices.py");
    await read("/r", "abc", "orders.py");
    await read("/r", "abc", "users.py");
    expect(git.reads).toEqual(["abc:orders.py", "abc:users.py", "abc:invoices.py", "abc:users.py"]);
  });

  test("a failed read is not kept, so the next lookup tries again", async () => {
    const git = fakeGit(new Set(["orders.py"]));
    const read = cachedFileReader(git.read);
    await expect(read("/r", "abc", "orders.py")).rejects.toThrow("no orders.py");
    await expect(read("/r", "abc", "orders.py")).rejects.toThrow("no orders.py");
    expect(git.reads).toEqual(["abc:orders.py", "abc:orders.py"]);
  });
});
