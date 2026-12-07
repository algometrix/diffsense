import { SHORT_SHA } from "./limits.js";

/**
 * An error the user can fix (a wrong ref, a bad setup file, a missing git): the CLI prints its message as it is
 * and exits 2. Any other error is a failure of the engine itself.
 */
export abstract class DiffsenseError extends Error {}

/** The setup file is not valid: bad YAML, an unknown key, a value of the wrong type or over a limit. */
export class ConfigError extends DiffsenseError {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = "ConfigError";
  }
}

export class NotAGitRepoError extends DiffsenseError {
  constructor(dir: string) {
    super(`Not a git repository: ${dir}`);
    this.name = "NotAGitRepoError";
  }
}

/** The git program could not be started (not installed, or not on PATH). */
export class GitNotFoundError extends DiffsenseError {
  constructor() {
    super("The git program was not found. Install git, or put it on PATH, and run diffsense again.");
    this.name = "GitNotFoundError";
  }
}

/** A git command ran longer than the time limit (a slow network fetch in a partial clone, a stuck helper). */
export class GitTimeoutError extends DiffsenseError {
  readonly command: string;
  constructor(command: string, timeoutMs: number) {
    const limit = timeoutMs >= 1000 ? `${timeoutMs / 1000} s` : `${timeoutMs} ms`;
    super(`git ${command} did not finish within ${limit} and was stopped.`);
    this.name = "GitTimeoutError";
    this.command = command;
  }
}

export class UnknownRefError extends DiffsenseError {
  readonly ref: string;
  constructor(ref: string) {
    super(`Unknown git ref: ${ref}`);
    this.name = "UnknownRefError";
    this.ref = ref;
  }
}

export class TooManyFilesError extends DiffsenseError {
  readonly count: number;
  constructor(count: number) {
    super(`Too many changed files: ${count}`);
    this.name = "TooManyFilesError";
    this.count = count;
  }
}

/** Who chose the base ref: the caller, the setup file, or the default branch when neither named one. */
export type BaseChooser = "caller" | "setup-file" | "default-branch";

const CHOSEN_BY: Record<BaseChooser, string> = {
  caller: "given with --base",
  "setup-file": "named in the setup file",
  "default-branch": "the default branch",
};

/** Both refs exist but share no history, so there is no commit to compare against. */
export class NoMergeBaseError extends DiffsenseError {
  constructor(
    readonly base: { ref: string; sha: string; chosenBy: BaseChooser },
    readonly head: { ref: string; sha: string },
  ) {
    super(
      `${base.ref} (${base.sha.slice(0, SHORT_SHA)}, ${CHOSEN_BY[base.chosenBy]}) and ${head.ref} (${head.sha.slice(0, SHORT_SHA)}) ` +
        `both exist but share no history, so there is nothing to compare. ` +
        `Pass --base <ref> with a ref that shares history with ${head.ref}.`,
    );
    this.name = "NoMergeBaseError";
  }
}

/**
 * The setup file at head names a base that is the reviewed commit itself (or a commit that contains it), so the
 * report would be empty. A branch must not be able to hide its own change that way.
 */
export class BaseEqualsHeadError extends DiffsenseError {
  readonly base: string;
  /** is-head: the base is the reviewed commit; contains-head: the base already contains it (merged). */
  constructor(base: string, relation: "is-head" | "contains-head") {
    const what = relation === "is-head" ? "points at the reviewed commit" : "already contains the reviewed commit";
    super(`The setup file's base ("${base}") ${what}, so there is nothing to compare. Pass --base <ref> with the branch this change goes into.`);
    this.name = "BaseEqualsHeadError";
    this.base = base;
  }
}
