import { type Engine, describe, expect, test } from 'claude-code/testing'

import { SPECS } from '../core/index.ts'
import { SESSION_ID, T0, journalRows, respond, start, world } from './harness.ts'

const HOUR = 3_600_000
/** What `$.session.compact()` answers when it worked. */
const COMPACTED = { messages: [{ role: 'user', text: 'summary', toolUses: [] }], tokensBefore: 0, tokensAfter: 0 }
const typed = (text: string) => ({ text, origin: { kind: 'composer' }, wait: false }) as never
const headless = (text: string) => ({ text, origin: { kind: 'sdk' }, wait: false }) as never

describe('heavy prompt', () => {
  test('at 520k the user is asked before the prompt re-reads it all', async ($, on) => {
    const w = world(on, { answers: ['Send anyway'], contextTokens: 520_000 })
    await start($, w, true)
    expect(await $.prompt.submit(typed('next step'))).toEqual({
      text: 'next step',
      context: [expect.stringMatching(/^agent-usage-guard: this session's context is 520k tokens\. Keep this turn bounded/)],
    })
    expect(w.questions[0]).toBe('This session holds 520k context tokens, and sending re-reads all of them; compacting first shrinks this request and every later one. Send this prompt?')
    expect(w.options[0]).toEqual(['Compact, then send', 'Send anyway', 'Cancel'])
    expect(await $.prompt.submit(typed('and another'))).toEqual({ text: 'and another' })
    expect(w.questions).toHaveLength(1)
  })

  test('compact, then send drops the prompt, compacts, and sends it as the user\'s own', async ($, on) => {
    const w = world(on, { answers: ['Compact, then send'], contextTokens: 520_000 })
    await start($, w, true)
    const result = (await $.prompt.submit(typed('next step'))) as Record<string, unknown>
    expect(result.drop).toBe(
      'agent-usage-guard: compacting first, because this session holds 520k context tokens (limit 500k), and sending re-reads all of them; your prompt is sent once that finishes.',
    )
    await w.clock.settle()
    expect(w.compactions).toBe(1)
    expect(w.submits).toEqual([expect.objectContaining({ text: 'next step', origin: expect.objectContaining({ kind: 'plugin', asUser: true }) })])
    expect(journalRows(w).filter((r) => r.ev === 'answer')).toEqual([expect.objectContaining({ rule: 'prompt-context', answer: 'compact' })])
  })

  test('compact, then send takes the dropped prompt back out of the input box before sending it', async ($, on) => {
    const w = world(on, { answers: ['Compact, then send'], contextTokens: 520_000 })
    await start($, w, true)
    await $.prompt.submit(typed('next step'))
    w.draft = 'next step' // Claude Code puts a dropped prompt back in the input box
    await w.clock.settle()
    expect(w.draft).toBe('')
    expect(w.submits).toHaveLength(1)
  })

  test('compact, then send takes the prompt back out when Claude Code puts it back late', async ($, on) => {
    const w = world(on, {
      answers: ['Compact, then send'],
      contextTokens: 520_000,
      compactResult: () => {
        w.draft = 'merge' // the put-back lands after the guard first looked
        return { messages: [{ role: 'user', text: 'summary', toolUses: [] }], tokensBefore: 0, tokensAfter: 0 }
      },
    })
    await start($, w, true)
    await $.prompt.submit(typed('merge'))
    await w.clock.settle()
    expect(w.draft).toBe('')
    expect(w.submits).toHaveLength(1)
  })

  test('compact, then send leaves a different draft in the input box', async ($, on) => {
    const w = world(on, { answers: ['Compact, then send'], contextTokens: 520_000 })
    await start($, w, true)
    await $.prompt.submit(typed('next step'))
    w.draft = 'next step, and add tests'
    await w.clock.settle()
    expect(w.draft).toBe('next step, and add tests')
  })

  test('a prompt with an image or an @ mention is compacted for, then left in the input box, as a resend would drop them', async ($, on) => {
    const w = world(on, { answers: ['Compact, then send', 'Compact, then send'], contextTokens: 520_000 })
    await start($, w, true)
    const image = { text: 'what is wrong here? [Image #1]', attachments: [{ type: 'image', id: 'img-1' }], origin: { kind: 'composer' }, wait: false } as never
    for (const prompt of [image, typed('fix the typo in @README.md')]) {
      const result = (await $.prompt.submit(prompt)) as Record<string, unknown>
      expect(result.drop).toMatch(/; your prompt is back in the input box, to send once that finishes, as sending it for you would drop its images and @ mentions\.$/)
      await w.clock.settle()
    }
    expect(w.compactions).toBe(2)
    expect(w.submits).toEqual([])
    expect(w.fills).toEqual([])
  })

  const slash = (extra: Record<string, unknown> = {}) => ({ text: '/goal do 1 to 5', origin: { kind: 'composer' }, wait: false, ...extra }) as never
  const GOAL = { command: { name: 'goal', args: 'do 1 to 5' } }

  test('compact, then send runs a slash command again as a command, since Claude Code refuses it as a prompt', async ($, on) => {
    const w = world(on, { answers: ['Compact, then send'], contextTokens: 520_000 })
    await start($, w, true)
    await $.prompt.submit(slash(GOAL))
    w.draft = '/goal do 1 to 5'
    await w.clock.settle()
    expect(w.commands).toEqual([{ command: 'goal', args: 'do 1 to 5' }])
    expect(w.submits).toEqual([])
    expect(w.draft).toBe('')
  })

  test('a slash command that will not run for a plugin goes back in the input box', async ($, on) => {
    const w = world(on, { answers: ['Compact, then send'], contextTokens: 520_000, commandFails: true })
    await start($, w, true)
    await $.prompt.submit(slash(GOAL))
    await w.clock.settle()
    expect(w.draft).toBe('/goal do 1 to 5')
    expect(w.logs).toContainEqual(expect.stringMatching(/^could not send your prompt \(.+\), so your prompt is back in the input box\.$/))
  })

  test('a slash command Claude Code does not name stays in the input box after compacting', async ($, on) => {
    const w = world(on, { answers: ['Compact, then send'], contextTokens: 520_000 })
    await start($, w, true)
    const result = (await $.prompt.submit(slash())) as Record<string, unknown>
    expect(result.drop).toMatch(/your prompt is back in the input box, to send once that finishes/)
    await w.clock.settle()
    expect(w.compactions).toBe(1)
    expect(w.submits).toEqual([])
    expect(w.commands).toEqual([])
  })

  test('a compaction a hook vetoes puts the prompt back instead of sending it at full size', async ($, on) => {
    const w = world(on, { answers: ['Compact, then send'], contextTokens: 520_000, compactResult: () => ({ skip: 'a PreCompact hook blocked it' }) })
    await start($, w, true)
    await $.prompt.submit(typed('next step'))
    await w.clock.settle()
    expect(w.submits).toEqual([])
    expect(w.fills).toEqual(['next step'])
    expect(w.logs).toContainEqual('could not compact (a PreCompact hook blocked it), so your prompt is back in the input box.')
  })

  test('a compaction that fails puts the prompt back too, ahead of anything typed meanwhile', async ($, on) => {
    const w = world(on, {
      answers: ['Compact, then send'],
      contextTokens: 520_000,
      compactResult: () => {
        w.draft = 'and then'
        throw new Error('the summary request failed')
      },
    })
    await start($, w, true)
    await $.prompt.submit(typed('next step'))
    await w.clock.settle()
    expect(w.submits).toEqual([])
    expect(w.draft).toBe('next step\nand then')
    // The test kit words the failure its own way.
    expect(w.logs).toContainEqual(expect.stringMatching(/^could not compact \(.+\), so your prompt is back in the input box\.$/))
  })

  test('cancel leaves the prompt for Claude Code to put back, so it is not doubled', async ($, on) => {
    const w = world(on, { answers: ['Cancel'], contextTokens: 520_000 })
    await start($, w, true)
    const result = (await $.prompt.submit(typed('next step'))) as Record<string, unknown>
    expect(result.drop).toBe('agent-usage-guard: cancelled; your prompt is back in the input box.')
    expect(w.fills).toEqual([])
  })

  test('dismissing the question also cancels', async ($, on) => {
    const w = world(on, { answers: [undefined], contextTokens: 520_000 })
    await start($, w, true)
    expect(String(((await $.prompt.submit(typed('x'))) as Record<string, unknown>).drop)).toMatch(/cancelled/)
  })

  test('a headless prompt at 520k is held with a reason', async ($, on) => {
    const w = world(on, { contextTokens: 520_000 })
    await start($, w, false)
    const result = (await $.prompt.submit(headless('go'))) as Record<string, unknown>
    expect(result.drop).toBe(
      'agent-usage-guard: this session holds 520k context tokens (limit 500k), and sending re-reads all of them. Compact the session first, or raise AGENT_GUARD_CONTEXT_HARD.',
    )
  })

  test('a scheduled, channel or Slack prompt at 520k is held with a reason, even in a session someone could be asked in', async ($, on) => {
    const w = world(on, { contextTokens: 520_000 })
    await start($, w, true)
    for (const origin of [{ kind: 'scheduled-trigger' }, { kind: 'channel', server: 'slack' }, { kind: 'slack-ping' }]) {
      const result = (await $.prompt.submit({ text: 'check the build', origin, wait: false } as never)) as Record<string, unknown>
      expect(String(result.drop)).toMatch(/^agent-usage-guard: this session holds 520k context tokens/)
    }
    expect(w.questions).toEqual([])
  })

  test('a marker from a channel or a schedule is an ordinary prompt, never an override', async ($, on) => {
    const w = world(on)
    await start($, w, true)
    for (const origin of [{ kind: 'channel', server: 'slack' }, { kind: 'scheduled-trigger' }]) {
      expect(await $.prompt.submit({ text: '[allow-usage-guard]', origin, wait: false } as never)).toEqual({ text: '[allow-usage-guard]' })
    }
    expect(journalRows(w).some((r) => r.ev === 'override')).toBe(false)
  })

  test('a background task\'s notification is never held', async ($, on) => {
    const w = world(on, { contextTokens: 520_000 })
    await start($, w, true)
    const note = { text: '<task-notification>done</task-notification>', origin: { kind: 'task-notification' }, wait: false } as never
    expect(await $.prompt.submit(note)).toMatchObject({ text: '<task-notification>done</task-notification>' })
    expect(w.questions).toEqual([])
  })
})

describe('dormant resume', () => {
  test('a heavy session resumed two hours after it was last active compacts first, without asking, then sends the prompt', async ($, on) => {
    const w = world(on, { contextTokens: 200_000 })
    await start($, w, true)
    await respond($, w, 200_000)
    await $.session.end({ reason: 'exit' } as never)
    await w.clock.advance(2 * HOUR)
    await $.classic.SessionStart({ source: 'resume', transcript_path: '/t.jsonl' } as never)
    expect(await $.prompt.submit(typed('continue'))).toEqual({
      drop: 'agent-usage-guard: compacting first, because this session was idle for 2 h, so its prompt cache has likely expired and this request re-writes about 200k tokens; your prompt is sent once that finishes. To send a prompt at full size instead, run /agent-guard allow context first.',
    })
    await w.clock.settle()
    expect(w.questions).toEqual([])
    expect(w.compactions).toBe(1)
    expect(w.submits).toEqual([expect.objectContaining({ text: 'continue' })])
    expect(journalRows(w).filter((r) => r.rule === 'dormant')).toEqual([expect.objectContaining({ ev: 'compact', ctx: '150-300k' })])
  })

  /** A session with 200k of context, idle for two hours. */
  const dormant = async ($: Engine, w: ReturnType<typeof world>) => {
    await start($, w, true)
    await respond($, w, 200_000)
    await w.clock.advance(2 * HOUR)
  }

  test('a prompt something else drops when it is sent again goes back in the input box', async ($, on) => {
    let compacted = false
    const w = world(on, {
      contextTokens: 200_000,
      compactResult: () => {
        compacted = true
        return COMPACTED
      },
      submitDrop: () => (compacted ? 'blocked by a settings hook' : undefined),
    })
    await dormant($, w)
    await $.prompt.submit(typed('continue'))
    await w.clock.settle()
    expect(w.draft).toBe('continue')
    expect(w.logs).toContainEqual(expect.stringMatching(/^could not send your prompt \(.*blocked by a settings hook.*\), so your prompt is back in the input box\.$/))
  })

  test('prompts typed during the compaction wait for it, and are sent in the order they were typed', async ($, on) => {
    const w = world(on, {
      contextTokens: 200_000,
      compactResult: async () => {
        expect(await $.prompt.submit(typed('second'))).toEqual({ drop: 'agent-usage-guard: this session is compacting; your prompt is sent once that finishes.' })
        return COMPACTED
      },
    })
    await dormant($, w)
    await $.prompt.submit(typed('first'))
    await w.clock.settle()
    expect(w.compactions).toBe(1)
    expect(w.submits.map((s) => s.text)).toEqual(['first', 'second'])
  })

  test('a /clear between two waiting prompts keeps the second out of the new session', async ($, on) => {
    const w: ReturnType<typeof world> = world(on, {
      contextTokens: 200_000,
      compactResult: async () => {
        await $.prompt.submit(typed('second'))
        return COMPACTED
      },
      submitDrop: async (text) => {
        if (text !== 'first') return undefined
        w.sessionId = 'sess-0002-bbbb'
        await $.classic.SessionStart({ source: 'clear', transcript_path: '/t.jsonl' } as never)
        return undefined
      },
    })
    await dormant($, w)
    await $.prompt.submit(typed('first'))
    await w.clock.settle()
    expect(w.submits.map((s) => s.text)).toEqual(['first'])
    expect(w.draft).toBe('second')
  })

  test('a prompt typed while a failed one is put back is judged by itself, not lost with it', async ($, on) => {
    let late: unknown
    const w: ReturnType<typeof world> = world(on, {
      contextTokens: 200_000,
      answers: ['Send anyway'],
      compactResult: () => ({ skip: 'a PreCompact hook blocked it' }),
      onFill: async (text) => {
        if (text === 'first') late = await $.prompt.submit(typed('second'))
      },
    })
    await dormant($, w)
    await $.prompt.submit(typed('first'))
    await w.clock.settle()
    expect(w.draft).toBe('first')
    expect(late).toMatchObject({ text: 'second' })
  })

  test('an error in the middle gives the prompt back', async ($, on) => {
    let compacted = false
    const w = world(on, {
      contextTokens: 200_000,
      compactResult: () => {
        compacted = true
        return COMPACTED
      },
      onSessionId: () => {
        if (compacted) throw new Error('the host is gone')
      },
    })
    await dormant($, w)
    await $.prompt.submit(typed('continue'))
    await w.clock.settle()
    expect(w.submits).toEqual([])
    expect(w.draft).toBe('continue')
  })

  test('a prompt queued while a turn runs is never held for a compaction, which could not run', async ($, on) => {
    const w = world(on, { contextTokens: 200_000 })
    await dormant($, w)
    expect(await $.prompt.submit({ text: 'and then this', origin: { kind: 'composer' }, wait: false, turnId: 't' } as never)).toMatchObject({ text: 'and then this' })
    expect(w.compactions).toBe(0)
  })

  test('a prompt is not sent into another session when a /clear comes first', async ($, on) => {
    const w: ReturnType<typeof world> = world(on, {
      contextTokens: 200_000,
      compactResult: async () => {
        w.sessionId = 'sess-0002-bbbb'
        await $.classic.SessionStart({ source: 'clear', transcript_path: '/t.jsonl' } as never)
        return COMPACTED
      },
    })
    await dormant($, w)
    await $.prompt.submit(typed('for the old session'))
    await w.clock.settle()
    expect(w.submits).toEqual([])
    expect(w.draft).toBe('for the old session')
  })

  test('a compaction that failed is not reported as one, and a draft that only contains the prompt does not hide its loss', async ($, on) => {
    const w: ReturnType<typeof world> = world(on, {
      contextTokens: 200_000,
      compactResult: () => {
        w.draft = 'do not merge'
        return { skip: 'a PreCompact hook blocked it' }
      },
    })
    await dormant($, w)
    await $.prompt.submit(typed('merge'))
    await w.clock.settle()
    expect(w.draft).toBe('merge\ndo not merge')
    expect(journalRows(w).filter((r) => r.ev === 'compact')).toEqual([])
  })

  test('with AGENT_GUARD_DORMANT_ASK=1 it asks before re-writing the cache', async ($, on) => {
    const w = world(on, { answers: ['Send anyway'], contextTokens: 200_000, env: { AGENT_GUARD_DORMANT_ASK: '1' } })
    await start($, w, true)
    await respond($, w, 200_000)
    await w.clock.advance(2 * HOUR)
    expect(await $.prompt.submit(typed('continue'))).toEqual({ text: 'continue' })
    expect(w.questions[0]).toBe('This session was idle for 2 h, so its prompt cache has likely expired and this request re-writes about 200k tokens. Send this prompt?')
    expect(w.compactions).toBe(0)
  })

  test('after a compaction that failed it asks, so a prompt can always be sent', async ($, on) => {
    const w = world(on, { answers: ['Send anyway'], contextTokens: 200_000, compactResult: () => ({ skip: 'a PreCompact hook blocked it' }) })
    await start($, w, true)
    await respond($, w, 200_000)
    await w.clock.advance(2 * HOUR)
    await $.prompt.submit(typed('continue'))
    await w.clock.settle()
    expect(w.draft).toBe('continue')
    expect(await $.prompt.submit(typed('continue'))).toEqual({ text: 'continue' })
    expect(w.questions).toHaveLength(1)
  })

  test('/agent-guard allow context sends it at full size', async ($, on) => {
    const w = world(on, { contextTokens: 200_000 })
    await start($, w, true)
    await respond($, w, 200_000)
    await w.clock.advance(2 * HOUR)
    await $.command.run({ command: 'agent-guard', args: 'allow context', origin: { kind: 'composer' } } as never)
    expect(await $.prompt.submit(typed('continue'))).toEqual({ text: 'continue' })
    expect(w.compactions).toBe(0)
  })

  test('a session whose cache Claude Code still calls warm is left alone', async ($, on) => {
    const w = world(on, { contextTokens: 200_000, cacheWarm: true })
    await start($, w, true)
    await respond($, w, 200_000)
    await w.clock.advance(2 * HOUR)
    expect(await $.prompt.submit(typed('continue'))).toEqual({ text: 'continue' })
    expect(w.compactions).toBe(0)
  })

  test("a heavy session Claude Code compacted while idle is not asked", async ($, on) => {
    const w = world(on, { contextTokens: 250_000 })
    await start($, w, true)
    await respond($, w, 250_000)
    await w.clock.advance(HOUR - 6 * 60_000) // idle compaction runs about 54 minutes in
    await $.classic.PostCompact({ trigger: 'auto' } as never)
    w.setContext(20_000)
    await w.clock.advance(HOUR)
    expect(await $.prompt.submit(typed('continue'))).toEqual({ text: 'continue' })
    expect(w.questions).toEqual([])
  })

  test('a light session, or one with no recorded response, is not asked', async ($, on) => {
    const w = world(on, { contextTokens: 100_000, store: { [`last-active:${SESSION_ID}`]: T0 - 2 * HOUR } })
    await start($, w, true)
    await $.classic.SessionStart({ source: 'resume', transcript_path: '/t.jsonl' } as never)
    expect(await $.prompt.submit(typed('continue'))).toEqual({ text: 'continue' })
    w.store.delete(`last-active:${SESSION_ID}`)
    w.setContext(200_000)
    expect(await $.prompt.submit(typed('continue'))).toEqual({ text: 'continue' })
    expect(w.questions).toEqual([])
  })

  test('headless: one heavy dormant resume per window on the machine', async ($, on) => {
    const peer = { v: 2, at: T0 - 60_000, running: 0, starts: [], agentTokens: [], dormantResumes: [T0 - 60_000] }
    const w = world(on, { contextTokens: 200_000, store: { 'peer:other': peer, [`last-active:${SESSION_ID}`]: T0 - 2 * HOUR } })
    await start($, w, false)
    await $.classic.SessionStart({ source: 'resume', transcript_path: '/t.jsonl' } as never)
    const result = (await $.prompt.submit(headless('continue'))) as Record<string, unknown>
    expect(String(result.drop)).toMatch(/1 heavy idle session already resumed on this machine in the last 10 min \(limit 1\)/)
  })
})

describe('weekly pace', () => {
  const DAY = 24 * HOUR
  /** The week that resets five days from T0, so two of its days are gone. */
  const week = (percent: number, resetsAt = T0 + 5 * DAY) =>
    ({ context: { window: 1_000_000 }, rateLimits: [{ kind: 'seven_day', percentUsed: percent, resetsAt: new Date(resetsAt).toISOString() }], changed: ['rateLimits'] }) as never

  test('a week on pace to run out days early shows in the status line, and Claude hears it once', async ($, on) => {
    const w = world(on)
    await start($, w, true)
    await $.session.measure(week(40)) // 40% in 2 days: full after 5, two days early
    expect(w.statuses.at(-1)).toMatch(/^week runs out \w{3} \d\d:\d\d at this pace \(40% used, resets \w{3} \d\d:\d\d\)$/)
    const first = (await $.prompt.submit(typed('a'))) as Record<string, unknown>
    expect(first.context).toEqual([expect.stringMatching(/^agent-usage-guard: the weekly window is 40% used and at this pace runs out .+ smaller model where the task allows/)])
    expect(await $.prompt.submit(typed('b'))).toEqual({ text: 'b' })
    expect(w.questions).toEqual([])
    expect(journalRows(w).filter((r) => r.ev === 'note')).toEqual([expect.objectContaining({ rule: 'weekly-pace', kind: 'seven_day', pct: 40, resets: T0 + 5 * DAY })])
  })

  test('Claude hears of the week as it starts an agent, if no prompt told it', async ($, on) => {
    const w = world(on)
    await start($, w, true)
    await $.prompt.submit(typed('a'))
    await $.session.measure(week(40))
    const call = { tool: 'Agent', description: 'test agent', prompt: 'work' } as never
    expect(((await $.tool.call(call)) as Record<string, unknown>).context).toEqual([expect.stringMatching(/the weekly window is 40% used/)])
    expect(await $.prompt.submit(typed('b'))).toEqual({ text: 'b' })
    expect(journalRows(w).filter((r) => r.ev === 'note')).toHaveLength(1)
  })

  test('an even week, one that ends within a day of its reset, and a small share say nothing', async ($, on) => {
    const w = world(on)
    await start($, w, true)
    for (const percent of [28, 33, 19]) {
      await $.session.measure(week(percent))
      expect(await $.prompt.submit(typed('a'))).toEqual({ text: 'a' })
    }
    expect(w.statuses.filter(Boolean)).toEqual([])
  })

  test('a note on a prompt that was dropped is still owed', async ($, on) => {
    let dropping = true
    const w = world(on, { submitDrop: () => (dropping ? 'blocked by a settings hook' : undefined) })
    await start($, w, true)
    await $.session.measure(week(40))
    await $.prompt.submit(typed('a'))
    expect(journalRows(w).filter((r) => r.ev === 'note')).toEqual([])
    dropping = false
    expect(((await $.prompt.submit(typed('b'))) as Record<string, unknown>).context).toEqual([expect.stringMatching(/the weekly window is 40% used/)])
  })

  test('the line stays after a /clear, and a reset time that is not a time says nothing', async ($, on) => {
    const w = world(on)
    await start($, w, true)
    await $.session.measure(week(40))
    w.sessionId = 'sess-0002-bbbb'
    await $.classic.SessionStart({ source: 'clear', transcript_path: '/t.jsonl' } as never)
    expect(((await $.prompt.submit(typed('a'))) as Record<string, unknown>).context).toEqual([expect.stringMatching(/the weekly window is 40% used/)])
    await $.session.measure({ context: { window: 1_000_000 }, rateLimits: [{ kind: 'seven_day', percentUsed: 41, resetsAt: 'soon' }], changed: ['rateLimits'] } as never)
    expect(w.statuses.at(-1)).toBeUndefined()
    expect(await $.prompt.submit(typed('b'))).toEqual({ text: 'b' })
  })

  test('AGENT_GUARD_WEEKLY_PACE_PERCENT=101 turns it off', async ($, on) => {
    const w = world(on, { env: { AGENT_GUARD_WEEKLY_PACE_PERCENT: '101' } })
    await start($, w, true)
    await $.session.measure(week(60))
    expect(await $.prompt.submit(typed('a'))).toEqual({ text: 'a' })
  })
})

describe('context warning', () => {
  test('Claude is told once when the context passes 300k', async ($, on) => {
    const w = world(on, { contextTokens: 310_000 })
    await start($, w, true)
    const first = (await $.prompt.submit(typed('a'))) as Record<string, unknown>
    expect(first.context).toEqual([
      "agent-usage-guard: this session's context is 310k tokens. Keep this turn bounded, and recommend /compact to the user at the next natural break.",
    ])
    const second = (await $.prompt.submit(typed('b'))) as Record<string, unknown>
    expect(second.context).toBeUndefined()
  })

  test("a background task's notification leaves the warning for the next prompt the user types", async ($, on) => {
    const w = world(on, { contextTokens: 310_000 })
    await start($, w, true)
    const note = { text: '<task-notification>done</task-notification>', origin: { kind: 'task-notification' }, wait: false } as never
    expect(await $.prompt.submit(note)).toEqual({ text: '<task-notification>done</task-notification>' })
    const next = (await $.prompt.submit(typed('next'))) as Record<string, unknown>
    expect(next.context).toEqual([expect.stringMatching(/^agent-usage-guard: this session's context is 310k tokens\./)])
  })

  test('nothing is added below the threshold', async ($, on) => {
    const w = world(on, { contextTokens: 120_000 })
    await start($, w, true)
    expect(await $.prompt.submit(typed('a'))).toEqual({ text: 'a' })
  })
})

describe('wind-down note', () => {
  const RESETS = '2027-01-15T15:00:00.000Z'
  const measure = (percent: number, resetsAt = RESETS) => ({
    context: { window: 1_000_000 },
    rateLimits: [{ kind: 'five_hour', percentUsed: percent, resetsAt }],
    changed: ['rateLimits'],
  })
  const WIND_DOWN = /^agent-usage-guard: the 5-hour window is 96% used \(resets \d\d:\d\d\)\. Finish the step in progress, start nothing large, and end this turn with a short summary of what is done and what is left/

  test('from 95% Claude is told once to finish the step and hand over, and the report counts it', async ($, on) => {
    const w = world(on)
    await start($, w, true)
    await $.session.measure(measure(96) as never)
    const first = (await $.prompt.submit(typed('a'))) as Record<string, unknown>
    expect(first.context).toEqual([expect.stringMatching(WIND_DOWN)])
    expect(await $.prompt.submit(typed('b'))).toEqual({ text: 'b' })
    expect(journalRows(w).filter((r) => r.ev === 'note')).toEqual([expect.objectContaining({ rule: 'wind-down', kind: 'five_hour', pct: 96 })])
    const report = await $.command.run({ command: 'agent-guard', args: 'report 7' } as never)
    expect(report.text).toMatch(/Wind-down notes: 1 in 1 session/)
  })

  test("another session's reading reaches an idle session's next prompt", async ($, on) => {
    const limit = { at: T0 - 60_000, kind: 'five_hour', percent: 96, resetsAt: Date.parse(RESETS) }
    const peer = { v: 2, at: T0 - 60_000, running: 0, starts: [], agentTokens: [], dormantResumes: [], limit }
    const w = world(on, { store: { 'peer:other': peer } })
    await start($, w, false)
    const result = (await $.prompt.submit(headless('go'))) as Record<string, unknown>
    expect(result.context).toEqual([expect.stringMatching(WIND_DOWN)])
  })

  test('below 95% nothing is added, and a new window past it is told again', async ($, on) => {
    const w = world(on)
    await start($, w, true)
    await $.session.measure(measure(94) as never)
    expect(await $.prompt.submit(typed('a'))).toEqual({ text: 'a' })
    await $.session.measure(measure(96) as never)
    expect(((await $.prompt.submit(typed('b'))) as Record<string, unknown>).context).toEqual([expect.stringMatching(WIND_DOWN)])
    await w.clock.advance(4 * HOUR)
    await $.session.measure(measure(10, '2027-01-15T20:00:00.000Z') as never)
    expect(await $.prompt.submit(typed('c'))).toEqual({ text: 'c' })
    await $.session.measure(measure(96, '2027-01-15T20:00:00.000Z') as never)
    expect(((await $.prompt.submit(typed('d'))) as Record<string, unknown>).context).toEqual([expect.stringMatching(WIND_DOWN)])
  })

  test("a background task's notification leaves the note for the user's next prompt", async ($, on) => {
    const w = world(on)
    await start($, w, true)
    await $.session.measure(measure(96) as never)
    const note = { text: '<task-notification>done</task-notification>', origin: { kind: 'task-notification' }, wait: false } as never
    expect(await $.prompt.submit(note)).toEqual({ text: '<task-notification>done</task-notification>' })
    expect(((await $.prompt.submit(typed('next'))) as Record<string, unknown>).context).toEqual([expect.stringMatching(WIND_DOWN)])
  })

  test('with the context warning, both reach Claude in one note', async ($, on) => {
    const w = world(on, { contextTokens: 310_000 })
    await start($, w, true)
    await $.session.measure(measure(96) as never)
    const result = (await $.prompt.submit(typed('a'))) as Record<string, unknown>
    expect(result.context).toEqual([expect.stringMatching(/^agent-usage-guard: this session's context is 310k tokens\..*\nagent-usage-guard: the 5-hour window is 96% used/s)])
  })

  test('a prompt sent after the heavy-context question carries the note', async ($, on) => {
    const w = world(on, { answers: ['Send anyway'], contextTokens: 520_000 })
    await start($, w, true)
    await $.session.measure(measure(96) as never)
    const result = (await $.prompt.submit(typed('a'))) as Record<string, unknown>
    expect(String(result.context)).toMatch(/the 5-hour window is 96% used/)
  })
})

describe('switches', () => {
  test('AGENT_GUARD=0 turns every gate off', async ($, on) => {
    const w = world(on, { contextTokens: 900_000, env: { AGENT_GUARD: '0' } })
    await start($, w, false)
    expect(await $.prompt.submit(headless('go'))).toEqual({ text: 'go' })
    const status = await $.command.run({ command: 'agent-guard', args: '' } as never)
    expect(status.text).toBe('Off: AGENT_GUARD is set to turn it off.')
  })

  test('the status names the version of the copy that runs', async ($, on) => {
    const w = world(on)
    const reads: string[] = []
    on('fs.read', ($, e) => {
      reads.push(e.path)
      return { value: '{ "name": "agent-usage-guard", "version": "9.9.9" }' }
    })
    await start($, w, false)
    const status = await $.command.run({ command: 'agent-guard', args: 'status' } as never)
    expect(status.text).toMatch(/^On \(9\.9\.9\)\.\n/)
    expect(reads).toEqual([expect.stringMatching(/\/\.claude-plugin\/plugin\.json$/)])
  })

  test('a malformed threshold keeps its default and shows up in the status', async ($, on) => {
    const w = world(on, { env: { AGENT_GUARD_AGENT_MAX: 'lots' } })
    await start($, w, false)
    const status = await $.command.run({ command: 'agent-guard', args: 'status' } as never)
    expect(status.text).toMatch(/Config: AGENT_GUARD_AGENT_MAX=lots is not a number from 1 to 1000; using 4\./)
    expect(status.text).toMatch(/\(limit 4\)/)
  })

  test('every threshold variable is read', async ($, on) => {
    const w = world(on, { env: Object.fromEntries(SPECS.map((spec) => [spec.env, 'lots'])) })
    await start($, w, false)
    const status = await $.command.run({ command: 'agent-guard', args: 'status' } as never)
    for (const spec of SPECS) expect(status.text).toContain(`Config: ${spec.env}=lots is not a number`)
  })
})
