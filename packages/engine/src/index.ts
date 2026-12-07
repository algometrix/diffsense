// The engine's public entry point: build a report, and the types and errors that come with it.
export * from "./report.js";
export * from "./errors.js";
export { buildReport, type BuildOptions } from "./build.js";
export { SHORT_SHA } from "./limits.js";
export { MAX_ROUTE_HOPS } from "./views/routes.js";
