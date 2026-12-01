/** The footer text, such as "Codex: gpt-6.2-astra | Today 12.3k tok | Limit left 64%". */
export type Line = string

/** Whether the footer text is hidden; the same switch as /codex off. */
export type IsOff = boolean

declare module 'claude-code' {
  interface PluginState {
    'codex-usage': { line: Line; isOff: IsOff }
  }
}
