// Public surface of the plugin core. The implementation is split by concern:
// types (the request and its literals), endpoint (where the board lives),
// command (request → vb argv), format (vb JSON → the tool's text), client (the
// one subprocess) and run (the Effect program and its error edge).
export * from './types.ts';
export { endpoint, saveEndpoint, saveEndpointIn, sessionProfile } from './endpoint.ts';
export { command, joinBrief, provenance, repoChannel } from './command.ts';
export { runBoard } from './run.ts';
