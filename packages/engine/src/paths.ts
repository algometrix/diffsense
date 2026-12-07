// Repo-relative folder names as a person writes them (in the setup file or on the command line), cleaned once.

/** A repo-relative folder without `./` or `/` in front or `/` at the end; "" for the repo root. */
export function normalFolder(folder: string): string {
  const trimmed = folder.replace(/^(\.\/)+/, "").replace(/^\/+|\/+$/g, "");
  return trimmed === "." ? "" : trimmed;
}
