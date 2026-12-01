import { atom, read, update } from 'claude-code'
import type { EngineInterface, Register } from 'claude-code'

import { bytesToText, configModel, freshFile, line, summarize, takeIn, tokens, when, windowName } from './codex'
import type { FileState, Summary } from './codex'

const shown = atom({ plugin: 'codex-usage', key: 'line' } as const, 'Codex: N/A')
const isOff = atom({ plugin: 'codex-usage', key: 'isOff' } as const, false)

const COMMAND = 'codex'
const OFF_KEY = 'isOff'
const MINUTE = 60_000
const DAY = 24 * 60 * MINUTE
// Codex's folders are listed again this often; the files found are read every minute.
const WALK_EVERY = 5 * MINUTE
// Files touched within this long are read whole (once, then only what is added).
const RECENT = 2 * DAY
// The newest file, when older than that, is read from this far before its end.
const TAIL = 2 * 1024 * 1024
const CHUNK = 4 * 1024 * 1024 - 1024

let isReady = false
let running: Promise<void> | null = null
let home: string | null = null
let walkedAt = 0
let paths: Array<{ path: string; size: number; mtimeMs: number }> = []
const files = new Map<string, FileState>()
let latest: Summary | null = null

async function codexHome($: EngineInterface): Promise<string | null> {
  const own = await $.env.get('CODEX_HOME')
  if (own !== undefined && own !== '') return own.replaceAll('\\', '/')
  const user = (await $.env.get('USERPROFILE')) ?? (await $.env.get('HOME'))
  return user === undefined || user === '' ? null : `${user.replaceAll('\\', '/')}/.codex`
}

/** Every rollout file under sessions/, with its size and time; folders only, no file is opened. */
async function walk($: EngineInterface, root: string): Promise<Array<{ path: string; size: number; mtimeMs: number }>> {
  const found: Array<{ path: string; size: number; mtimeMs: number }> = []
  const dirs = async (path: string) => (await $.fs.list(path)).filter(e => e.kind === 'dir' && /^\d+$/.test(e.name)).map(e => `${path}/${e.name}`)
  for (const year of await dirs(`${root}/sessions`)) {
    for (const month of await dirs(year)) {
      for (const day of await dirs(month)) {
        for (const e of await $.fs.list(day)) {
          if (e.kind === 'file' && e.name.startsWith('rollout-') && e.name.endsWith('.jsonl')) found.push({ path: `${day}/${e.name}`, size: e.size, mtimeMs: e.mtimeMs })
        }
      }
    }
  }
  return found
}

// The engine reads files up to this size; a larger one is read through a small command.
const READ_LIMIT = 4 * 1024 * 1024

// Windows: the bytes from CU_OFFSET to CU_END, complete lines only, and of those only
// the three kinds the mod uses; then where the last complete line ended.
const PS_SCRIPT = [
  '[Console]::OutputEncoding = [Text.Encoding]::UTF8',
  '$f = [IO.File]::Open($env:CU_PATH, "Open", "Read", "ReadWrite, Delete")',
  'try {',
  '  $start = [long]$env:CU_OFFSET; $n = [int]([long]$env:CU_END - $start)',
  '  $buf = New-Object byte[] $n; [void]$f.Seek($start, "Begin")',
  '  $got = 0; while ($got -lt $n) { $r = $f.Read($buf, $got, $n - $got); if ($r -le 0) { break }; $got += $r }',
  '  $last = [Array]::LastIndexOf($buf, [byte]10, $got - 1)',
  '  if ($last -ge 0) {',
  '    foreach ($l in [Text.Encoding]::UTF8.GetString($buf, 0, $last + 1).Split([char]10)) {',
  "      if ($l.Contains('\"token_count\"') -or $l.Contains('\"turn_context\"') -or $l.Contains('\"session_meta\"')) { [Console]::Out.WriteLine($l) }",
  '    }',
  '  }',
  '  [Console]::Out.WriteLine("@@END " + ($start + $last + 1))',
  '} finally { $f.Close() }',
].join('; ')

let isWindows: boolean | null = null

/** A script as PowerShell's -EncodedCommand takes it: UTF-16LE, then base64. */
function utf16Base64(text: string): string {
  const abc = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/'
  const bytes: number[] = []
  for (let i = 0; i < text.length; i += 1) {
    const c = text.charCodeAt(i)
    bytes.push(c & 0xff, c >> 8)
  }
  let out = ''
  for (let i = 0; i < bytes.length; i += 3) {
    const n = (bytes[i] << 16) | ((bytes[i + 1] ?? 0) << 8) | (bytes[i + 2] ?? 0)
    out += abc[(n >> 18) & 63] + abc[(n >> 12) & 63] + (i + 1 < bytes.length ? abc[(n >> 6) & 63] : '=') + (i + 2 < bytes.length ? abc[n & 63] : '=')
  }
  return out
}

/** The new part of a file as text, and the byte offset reading should go on from. */
async function readNew($: EngineInterface, path: string, offset: number, size: number): Promise<{ text: string; end: number }> {
  if (size <= READ_LIMIT) {
    const text = bytesToText((await $.fs.read(path, { as: 'bytes', offset, length: size - offset })).base64)
    return { text, end: size }
  }
  // A drive letter means Windows (the engine here has no platform call to ask).
  isWindows ??= /^[A-Za-z]:/.test(path)
  const env = { CU_PATH: path, CU_OFFSET: String(offset), CU_END: String(size) }
  if (isWindows) {
    // Encoded, so no quoting of the script's own quotes can go wrong on the way.
    const run = await $.process.run(['powershell', '-NoProfile', '-NonInteractive', '-EncodedCommand', utf16Base64(PS_SCRIPT)], { env, timeoutMs: 60_000 })
    const at = run.stdout.lastIndexOf('@@END ')
    if (run.exitCode !== 0 || at < 0) throw new Error('could not read a large Codex log')
    return { text: run.stdout.slice(0, at).replace(/\r\n/g, '\n'), end: Number(run.stdout.slice(at + 6).trim()) }
  }
  // Elsewhere: the same lines through tail and grep. A line still being written is cut, and skipped.
  const run = await $.process.run(
    ['sh', '-c', 'tail -c +$((CU_OFFSET + 1)) "$CU_PATH" | head -c $((CU_END - CU_OFFSET)) | grep -E \'"(token_count|turn_context|session_meta)"\' || true'],
    { env, timeoutMs: 60_000 },
  )
  if (run.exitCode !== 0) throw new Error('could not read a large Codex log')
  return { text: run.stdout.endsWith('\n') || run.stdout === '' ? run.stdout : `${run.stdout}\n`, end: size }
}

/** Reads what was added to a file since the last time, never more than the file holds. */
async function catchUp($: EngineInterface, path: string, size: number, fromTail: boolean, keepFrom: number): Promise<void> {
  let file = files.get(path)
  if (file === undefined || size < file.offset) {
    file = freshFile()
    files.set(path, file)
    if (fromTail && size > TAIL) {
      // An old file: only its end, for the last model, limit and time. Its first line is cut, so dropped.
      const { text, end } = await readNew($, path, size - TAIL, size)
      const cut = text.indexOf('\n')
      file.offset = end
      takeIn(file, cut < 0 ? '' : text.slice(cut + 1), keepFrom)
      return
    }
  }
  if (file.offset >= size) return
  if (size <= READ_LIMIT) {
    while (file.offset < size) {
      const { text } = await readNew($, path, file.offset, Math.min(size, file.offset + CHUNK))
      if (text.length === 0) break
      file.offset += text.length
      takeIn(file, text, keepFrom)
    }
    return
  }
  const { text, end } = await readNew($, path, file.offset, size)
  // Complete lines only came back; a line cut by the earlier reads is no longer needed.
  file.rest = ''
  file.offset = end
  takeIn(file, text, keepFrom)
}

function startOfDay(now: number): number {
  const d = new Date(now)
  return new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime()
}

/** One reading at a time; a call during one waits for it. */
function refresh($: EngineInterface): Promise<void> {
  running ??= readAll($).finally(() => {
    running = null
  })
  return running
}

async function readAll($: EngineInterface): Promise<void> {
  try {
    const now = await $.clock.now()
    home ??= await codexHome($)
    if (home === null) throw new Error('no home folder')
    if (now - walkedAt >= WALK_EVERY || paths.length === 0) {
      paths = await walk($, home)
      walkedAt = now
    } else {
      // Between walks, only the known recent files are looked at again.
      for (const p of paths) {
        if (now - p.mtimeMs > RECENT && files.has(p.path)) continue
        try {
          const st = await $.fs.stat(p.path)
          p.size = st.size
          p.mtimeMs = st.mtimeMs
        } catch {
          // Gone since the walk; the next walk forgets it.
        }
      }
    }
    const keepFrom = startOfDay(now) - DAY
    const newest = paths.reduce<(typeof paths)[number] | null>((a, b) => (a === null || b.mtimeMs > a.mtimeMs ? b : a), null)
    for (const p of paths) {
      const isRecent = now - p.mtimeMs <= RECENT
      if (!isRecent && p !== newest) continue
      await catchUp($, p.path, p.size, !isRecent, keepFrom)
    }
    // Files no longer looked at are let go.
    const looked = new Set(paths.filter(p => now - p.mtimeMs <= RECENT || p === newest).map(p => p.path))
    for (const path of [...files.keys()]) if (!looked.has(path)) files.delete(path)

    let config = { model: null as string | null, effort: null as string | null }
    try {
      config = configModel(await $.fs.read(`${home}/config.toml`))
    } catch {
      // No config: the logs alone say the model.
    }
    latest = summarize(files.values(), config, startOfDay(now), now)
    const text = line(latest, now)
    await update($, shown, () => text)
  } catch {
    latest = null
    await update($, shown, () => 'Codex: N/A').catch(() => undefined)
  }
}

async function setUp($: EngineInterface): Promise<void> {
  if (isReady) return
  isReady = true
  try {
    await $.command.register({ name: COMMAND, description: 'Codex の使用量: "/codex" で詳しく、"/codex off" で隠す、"/codex on" で表示' })
  } catch {
    // The footer still works without the command.
  }
  try {
    const off = (await $.store.get(OFF_KEY)) === true
    await update($, isOff, () => off)
  } catch {
    // Shown by default.
  }
  void refresh($)
  $.clock.every(MINUTE, () => void refresh($))
}

function details(s: Summary | null, now: number): string {
  if (s === null || (s.model === null && s.lastAt === null)) {
    return 'Codex の記録が見つかりませんでした（Codex: N/A）。Codex を一度使うと表示されます。'
  }
  const rows = [
    `モデル: ${s.model ?? '不明'}${s.effort === null ? '' : `（考える深さ: ${s.effort}）`}`,
    `今日使ったトークン: ${tokens(s.today)}`,
    `最新の会話のトークン: ${s.session === null ? '不明' : tokens(s.session)}`,
    s.left === null
      ? '使用上限の残り: 記録なし'
      : `使用上限の残り: ${Math.round(s.left)}%${s.windowMinutes === null ? '' : `（${windowName(s.windowMinutes)}ごとの上限）`}${s.resetsAt === null ? '' : `、リセット ${when(s.resetsAt, now)}`}`,
    `最後に Codex を使った時刻: ${s.lastAt === null ? '不明' : when(s.lastAt, now)}`,
    '',
    '1分ごとに、増えた分だけ読み直します。~/.codex の中は読むだけで、変更しません。',
    '隠す: /codex off　表示: /codex on',
  ]
  return rows.join('\n')
}

export const register: Register = on => {
  on('session.start', async ($, e, next) => {
    await setUp($)
    return next(e)
  })

  on('turn.complete', async ($, e, next) => {
    const done = await next(e)
    await setUp($)
    return done
  })

  on('ui.render', { component: 'SessionMode' }, async ($, e, next) => {
    const theirs = await next(e)
    if (await read($, isOff)) return theirs
    const text = await read($, shown)
    const { Box, Text } = $.ui.resolve(e)
    return (
      <Box flexDirection="row" alignItems="center" gap={1}>
        {theirs}
        <Text key="codex-usage" dimColor>
          {text}
        </Text>
      </Box>
    )
  })

  on('command.run', { command: COMMAND }, async ($, e) => {
    await setUp($)
    const arg = e.args.trim().toLowerCase()
    if (arg === 'off' || arg === 'on') {
      await $.store.set(OFF_KEY, arg === 'off')
      await update($, isOff, () => arg === 'off')
      return { text: arg === 'off' ? 'Codex の表示を隠しました。また出すには /codex on と入力してください。' : 'Codex の表示を出しました。' }
    }
    await refresh($)
    return { text: details(latest, await $.clock.now()) }
  })
}
