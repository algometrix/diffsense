// Size limits on text the engine copies from the reviewed repo into a report, shared by the engine and its rule packs.

/** How many leading characters of a commit sha the report and messages show. */
export const SHORT_SHA = 7;

/** Longest source text copied into the report (an unrecognised entry, a log line, a query). */
export const MAX_TEXT = 120;
