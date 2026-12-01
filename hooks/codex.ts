// Reads what Codex itself records, without the engine: plain functions over text.
//
// Where the figures come from (Codex CLI 0.166, as found in ~/.codex):
// - config.toml: a top-level `model = "..."` line (and `model_reasoning_effort`).
// - sessions/YYYY/MM/DD/rollout-*.jsonl: one JSON object per line.
//   - `session_meta`: payload.source is an object with `subagent` for Codex's own helpers.
//   - `turn_context`: payload.model and payload.effort for each turn.
//   - `event_msg` whose payload.type is `token_count`: payload.info.total_token_usage
//     (the conversation's running total) and payload.rate_limits.primary / .secondary
//     ({ used_percent, window_minutes, resets_at } with resets_at in seconds).

export type Limit = { usedPercent: number; windowMinutes: number | null; resetsAt: number | null }

/** What one rollout file has said so far. */
export type FileState = {
  offset: number
  rest: string
  isSub: boolean
  total: number
  model: string | null
  modelAt: number
  effort: string | null
  lastAt: number
  limits: Limit[]
  limitsAt: number
  /** Growth of the conversation's total, by time: kept for the last two days only. */
  gains: Array<{ at: number; tokens: number }>
}

export function freshFile(): FileState {
  return { offset: 0, rest: '', isSub: false, total: 0, model: null, modelAt: 0, effort: null, lastAt: 0, limits: [], limitsAt: 0, gains: [] }
}

const B64 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/'

/**
 * Base64 to one character per byte. Every field read here is ASCII, and JSON stays
 * valid when the bytes of other characters are taken one by one, so no UTF-8
 * decoding is needed and a read that ends inside a character harms nothing.
 */
export function bytesToText(b64: string): string {
  const out: string[] = []
  let bits = 0
  let value = 0
  let chunk = ''
  for (let i = 0; i < b64.length; i += 1) {
    const at = B64.indexOf(b64[i])
    if (at < 0) continue
    value = (value << 6) | at
    bits += 6
    if (bits >= 8) {
      bits -= 8
      chunk += String.fromCharCode((value >> bits) & 0xff)
      if (chunk.length >= 8192) {
        out.push(chunk)
        chunk = ''
      }
    }
  }
  out.push(chunk)
  return out.join('')
}

function asTime(value: unknown): number {
  if (typeof value !== 'string') return 0
  const at = Date.parse(value)
  return Number.isFinite(at) ? at : 0
}

function asLimit(value: unknown): Limit | null {
  if (value === null || typeof value !== 'object') return null
  const v = value as Record<string, unknown>
  if (typeof v.used_percent !== 'number') return null
  return {
    usedPercent: v.used_percent,
    windowMinutes: typeof v.window_minutes === 'number' ? v.window_minutes : null,
    resetsAt: typeof v.resets_at === 'number' ? v.resets_at * 1000 : null,
  }
}

/** Takes in newly read text of one file; `keepFrom` drops older gains. */
export function takeIn(file: FileState, text: string, keepFrom: number): void {
  const lines = (file.rest + text).split('\n')
  file.rest = lines.pop() ?? ''
  for (const line of lines) {
    // Only three kinds of line matter; the rest (messages, tool output) are skipped unparsed.
    const isMeta = line.includes('"session_meta"')
    const isTurn = line.includes('"turn_context"')
    const isCount = line.includes('"token_count"')
    if (!isMeta && !isTurn && !isCount) continue
    let j: Record<string, unknown>
    try {
      j = JSON.parse(line) as Record<string, unknown>
    } catch {
      continue
    }
    const at = asTime(j.timestamp)
    const p = (j.payload ?? {}) as Record<string, unknown>
    if (at > file.lastAt) file.lastAt = at
    if (j.type === 'session_meta') {
      const source = p.source
      file.isSub = source !== null && typeof source === 'object' && 'subagent' in (source as object)
    } else if (j.type === 'turn_context') {
      if (typeof p.model === 'string' && at >= file.modelAt) {
        file.model = p.model
        file.modelAt = at
        file.effort = typeof p.effort === 'string' ? p.effort : null
      }
    } else if (j.type === 'event_msg' && p.type === 'token_count') {
      const info = (p.info ?? null) as Record<string, unknown> | null
      const usage = (info?.total_token_usage ?? null) as Record<string, unknown> | null
      const total = typeof usage?.total_tokens === 'number' ? usage.total_tokens : null
      if (total !== null) {
        // The same total can be told twice; only growth is use. A smaller total starts afresh.
        if (total > file.total) file.gains.push({ at, tokens: total - file.total })
        file.total = total
      }
      const rl = (p.rate_limits ?? null) as Record<string, unknown> | null
      if (rl !== null && at >= file.limitsAt) {
        const limits = [asLimit(rl.primary), asLimit(rl.secondary)].filter((l): l is Limit => l !== null)
        if (limits.length > 0) {
          file.limits = limits
          file.limitsAt = at
        }
      }
    }
  }
  if (file.gains.length > 0 && file.gains[0].at < keepFrom) file.gains = file.gains.filter(g => g.at >= keepFrom)
}

/** The top-level `model = "..."` and `model_reasoning_effort = "..."`; nothing else is read. */
export function configModel(text: string): { model: string | null; effort: string | null } {
  let model: string | null = null
  let effort: string | null = null
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim()
    if (line.startsWith('[')) break // the first table ends the top level
    const m = /^(model|model_reasoning_effort)\s*=\s*["']([^"']*)["']/.exec(line)
    if (m === null) continue
    if (m[1] === 'model') model = m[2]
    else effort = m[2]
  }
  return { model, effort }
}

export type Summary = {
  model: string | null
  effort: string | null
  today: number
  session: number | null
  /** Smallest share left across the windows, 0-100; null when none is known. */
  left: number | null
  resetsAt: number | null
  windowMinutes: number | null
  lastAt: number | null
}

export function summarize(files: Iterable<FileState>, config: { model: string | null; effort: string | null }, dayStart: number, now: number): Summary {
  let today = 0
  let main: FileState | null = null
  let limitsFrom: FileState | null = null
  let lastAt = 0
  for (const f of files) {
    for (const g of f.gains) if (g.at >= dayStart) today += g.tokens
    if (f.lastAt > lastAt) lastAt = f.lastAt
    if (!f.isSub && f.model !== null && (main === null || f.modelAt > main.modelAt)) main = f
    if (f.limits.length > 0 && (limitsFrom === null || f.limitsAt > limitsFrom.limitsAt)) limitsFrom = f
  }
  let left: number | null = null
  let resetsAt: number | null = null
  let windowMinutes: number | null = null
  for (const l of limitsFrom?.limits ?? []) {
    // Past its reset time, a window starts again full.
    const share = l.resetsAt !== null && l.resetsAt <= now ? 100 : Math.max(0, Math.min(100, 100 - l.usedPercent))
    if (left === null || share < left) {
      left = share
      resetsAt = l.resetsAt !== null && l.resetsAt > now ? l.resetsAt : null
      windowMinutes = l.windowMinutes
    }
  }
  return {
    model: main?.model ?? config.model,
    effort: main?.effort ?? config.effort,
    today,
    session: main === null ? null : main.total,
    left,
    resetsAt,
    windowMinutes,
    lastAt: lastAt === 0 ? null : lastAt,
  }
}

export function tokens(n: number): string {
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(1)}M`
  if (n >= 1_000) return `${(n / 1_000).toFixed(1)}k`
  return String(n)
}

function two(n: number): string {
  return n < 10 ? `0${n}` : String(n)
}

/** Local month/day and time, with the day left out when it is today. */
export function when(at: number, now: number): string {
  const d = new Date(at)
  const n = new Date(now)
  const time = `${two(d.getHours())}:${two(d.getMinutes())}`
  const sameDay = d.getFullYear() === n.getFullYear() && d.getMonth() === n.getMonth() && d.getDate() === n.getDate()
  return sameDay ? time : `${d.getMonth() + 1}/${d.getDate()} ${time}`
}

export function line(s: Summary | null, now: number): string {
  if (s === null || (s.model === null && s.lastAt === null)) return 'Codex: N/A'
  const parts = [`Codex: ${s.model ?? '?'}`, `Today ${tokens(s.today)} tok`]
  if (s.left !== null) parts.push(`Limit left ${Math.round(s.left)}%`)
  if (s.lastAt !== null) parts.push(`Last ${when(s.lastAt, now)}`)
  return parts.join(' | ')
}

export function windowName(minutes: number | null): string {
  if (minutes === null) return ''
  if (minutes === 10080) return '1週間'
  if (minutes % 1440 === 0) return `${minutes / 1440}日`
  if (minutes % 60 === 0) return `${minutes / 60}時間`
  return `${minutes}分`
}
