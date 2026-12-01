import { expect, mock, test } from 'claude-code/testing'

import { bytesToText, configModel, freshFile, line, summarize, takeIn } from './codex'

const HOME = 'C:/Users/someone/.codex'
// 2026-12-01 15:00 local time.
const NOW = new Date(2026, 11, 1, 15, 0).getTime()
const iso = (h: number, m = 0, day = 1) => new Date(2026, 11, day, h, m).toISOString()

const meta = (sub: boolean) => JSON.stringify({ timestamp: iso(9), type: 'session_meta', payload: { source: sub ? { subagent: { other: 'guardian' } } : 'vscode' } })
const turn = (at: string, model: string) => JSON.stringify({ timestamp: at, type: 'turn_context', payload: { model, effort: 'high' } })
const count = (at: string, total: number, used = 36) =>
  JSON.stringify({
    timestamp: at,
    type: 'event_msg',
    payload: {
      type: 'token_count',
      info: { total_token_usage: { total_tokens: total }, last_token_usage: { total_tokens: 1 } },
      rate_limits: { primary: { used_percent: used, window_minutes: 10080, resets_at: Math.floor((NOW + 3 * 86_400_000) / 1000) }, secondary: null },
    },
  })
const message = (at: string) => JSON.stringify({ timestamp: at, type: 'response_item', payload: { type: 'message', content: 'こんにちは、日本語のメッセージ' } })

/** Text to base64 as UTF-8, as the engine answers a bytes read. */
function base64(text: string): string {
  const bytes = Array.from(new TextEncoder().encode(text))
  let bin = ''
  for (const b of bytes) bin += String.fromCharCode(b)
  return btoa(bin)
}

function world(on: Parameters<Parameters<typeof test>[1]>[1], files: Record<string, string>, config?: string) {
  const clock = mock.clock(on, { now: NOW })
  mock.env(on, { USERPROFILE: 'C:\\Users\\someone' })
  mock.store(on)
  const reads: string[] = []
  const writes: string[] = []
  const norm = (e: unknown) => (e as { path: string }).path.replace(/\\/g, '/')
  const bytesOf = (path: string) => new TextEncoder().encode(files[path])
  on('session.start', (_, e) => ({ cwd: e.cwd }))
  on('command.register', () => ({ value: { command: 'codex' } }) as never)
  // The engine's own footer, beneath the mod.
  on('ui.render', { component: 'SessionMode' }, ($, e) => {
    const { Text } = $.ui.resolve(e)
    return <Text>MODES</Text>
  })
  on('fs.write', e => {
    writes.push(norm(e))
    return {} as never
  })
  on('fs.list', (_, e) => {
    const dir = norm(e)
    const names = new Map<string, 'file' | 'dir'>()
    for (const path of Object.keys(files)) {
      if (!path.startsWith(`${dir}/`)) continue
      const rest = path.slice(dir.length + 1).split('/')
      names.set(rest[0], rest.length === 1 ? 'file' : 'dir')
    }
    if (names.size === 0) throw new Error('ENOENT')
    return { value: [...names].map(([name, kind]) => ({ name, kind, size: kind === 'file' ? bytesOf(`${dir}/${name}`).length : 0, mtimeMs: kind === 'file' ? NOW - 60_000 : 0, isLink: false })) } as never
  })
  on('fs.stat', (_, e) => {
    const path = norm(e)
    if (files[path] === undefined) throw new Error('ENOENT')
    return { value: { kind: 'file', size: bytesOf(path).length, mtimeMs: NOW - 60_000, isLink: false } } as never
  })
  on('fs.read', (_, e) => {
    const path = norm(e)
    reads.push(path)
    if (path === `${HOME}/config.toml`) {
      if (config === undefined) throw new Error('ENOENT')
      return { value: config } as never
    }
    if (files[path] === undefined) throw new Error('ENOENT')
    const req = e as { offset?: number; length?: number }
    const all = bytesOf(path)
    const part = all.slice(req.offset ?? 0, (req.offset ?? 0) + (req.length ?? all.length))
    let bin = ''
    for (const b of part) bin += String.fromCharCode(b)
    return { value: { base64: btoa(bin) } } as never
  })
  return { clock, reads, writes }
}

const footer = { plugin: 'codex-usage', surface: 'desktop', component: 'SessionMode', props: { modes: [] } } as never

test('the footer shows the model, today\'s tokens, the limit left and the last activity', async ($, on) => {
  const day = `${HOME}/sessions/2026/12/01`
  const main = [meta(false), turn(iso(10), 'gpt-6.2-astra'), message(iso(10, 1)), count(iso(10, 2), 10_000), count(iso(10, 2), 10_000), count(iso(11), 12_300, 36)].join('\n') + '\n'
  const helper = [meta(true), turn(iso(11, 5), 'codex-auto-review'), count(iso(11, 6), 500, 30)].join('\n') + '\n'
  const { clock, reads, writes } = world(on, { [`${day}/rollout-a.jsonl`]: main, [`${day}/rollout-b.jsonl`]: helper }, 'model = "gpt-6.1"\n[mcp_servers.x]\nmodel = "not this"\n')
  await $.session.start({ cwd: '/', surface: 'desktop', isInteractive: true } as never)
  await clock.settle()
  const ui = await $.ui.mount(footer)
  // The helper's model is not "the model"; the told-twice 10,000 counts once; 12,300 + 500 today.
  expect(await ui.find({ text: 'Codex: gpt-6.2-astra | Today 12.8k tok | Limit left 70% | Last 11:06' }), 'the line').toBeDefined()
  expect(writes, 'nothing written').toEqual([])
  expect(reads.some(p => /auth|cred/i.test(p)), 'no login files').toBe(false)
  await ui.unmount()
})

test('only what was added is read on the next minute, and yesterday\'s use is not today\'s', async ($, on) => {
  const today = `${HOME}/sessions/2026/12/01/rollout-a.jsonl`
  const yesterday = `${HOME}/sessions/2026/11/30/rollout-y.jsonl`
  const files: Record<string, string> = {
    [today]: [meta(false), turn(iso(9), 'gpt-6.2-astra'), count(iso(9, 30), 2_000)].join('\n') + '\n',
    [yesterday]: [meta(false), turn(iso(22, 0, 0), 'gpt-6.2-astra'), count(iso(22, 0, 0), 50_000), count(iso(0, 30), 53_000)].join('\n') + '\n',
  }
  const { clock, reads } = world(on, files)
  await $.session.start({ cwd: '/', surface: 'desktop', isInteractive: true } as never)
  await clock.settle()
  const ui = await $.ui.mount(footer)
  // 2,000 today in one file, and 3,000 of the other after midnight.
  expect(await ui.find({ text: /Today 5\.0k tok/ }), 'today only').toBeDefined()
  const before = reads.filter(p => p === today).length
  files[today] += count(iso(14, 59), 3_000) + '\n'
  await clock.advance(60_000)
  await clock.settle()
  expect(await ui.find({ text: /Today 6\.0k tok/ }), 'the added line').toBeDefined()
  expect(reads.filter(p => p === today).length - before, 'one small read').toBe(1)
  await ui.unmount()
})

test('with no Codex folder the footer says N/A, and /codex off hides it', async ($, on) => {
  const { clock } = world(on, {})
  await $.session.start({ cwd: '/', surface: 'desktop', isInteractive: true } as never)
  await clock.settle()
  const ui = await $.ui.mount(footer)
  expect(await ui.find({ text: 'Codex: N/A' }), 'N/A').toBeDefined()
  const told = (await $.command.run({ command: 'codex', args: 'off' } as never)) as { text: string }
  expect(told.text).toContain('/codex on')
  await clock.settle()
  expect(await ui.find({ text: /Codex/ }), 'hidden').toBeUndefined()
  await $.command.run({ command: 'codex', args: 'on' } as never)
  await clock.settle()
  expect(await ui.find({ text: 'Codex: N/A' }), 'back').toBeDefined()
  await ui.unmount()
})

test('/codex explains the figures in Japanese', async ($, on) => {
  const day = `${HOME}/sessions/2026/12/01`
  world(on, { [`${day}/rollout-a.jsonl`]: [meta(false), turn(iso(10), 'gpt-6.2-astra'), count(iso(10, 2), 12_300)].join('\n') + '\n' })
  await $.session.start({ cwd: '/', surface: 'desktop', isInteractive: true } as never)
  const told = (await $.command.run({ command: 'codex', args: '' } as never)) as { text: string }
  expect(told.text).toContain('モデル: gpt-6.2-astra')
  expect(told.text).toContain('使用上限の残り: 64%（1週間ごとの上限）')
  expect(told.text).toContain('最新の会話のトークン: 12.3k')
})

test('the pieces: odd lines, a cut line, a reset window, the config\'s top level', () => {
  const f = freshFile()
  const keep = NOW - 2 * 86_400_000
  const whole = `${meta(false)}\nnot json\n${turn(iso(10), 'm1')}\n${count(iso(10), 100)}\n`
  // Fed in two pieces cut inside a line, as reads by range are.
  takeIn(f, whole.slice(0, 50), keep)
  takeIn(f, whole.slice(50), keep)
  expect(f.model).toBe('m1')
  expect(f.total).toBe(100)
  expect(bytesToText(base64('a\nb'))).toBe('a\nb')
  const reset = summarize([{ ...f, limits: [{ usedPercent: 90, windowMinutes: 300, resetsAt: NOW - 1 }] }], { model: null, effort: null }, NOW - 3_600_000, NOW)
  expect(reset.left, 'past its reset, the window is full again').toBe(100)
  expect(configModel('model = "a"\nmodel_reasoning_effort = "max"\n[x]\nmodel = "b"\n')).toEqual({ model: 'a', effort: 'max' })
  expect(line(null, NOW)).toBe('Codex: N/A')
})
