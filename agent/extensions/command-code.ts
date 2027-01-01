/**
 * Auto-discovered loader for the CommandCode provider extension.
 *
 * The implementation lives at `agent/command-code.ts`; this one-level-deep
 * extension entry lets Pi discover it without editing the user-owned
 * `settings.json` extension list.
 */
export { default } from "../command-code.ts";
