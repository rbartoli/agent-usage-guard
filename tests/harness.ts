// Stubs for everything the mod asks Claude Code for, so each test drives the
// real hooks module with no session, model, network or disk.

import type { On, RenderElement } from 'claude-code'
import { type Engine, type MockClock, mock } from 'claude-code/testing'

export const T0 = Date.UTC(2027, 0, 15, 12, 0, 0)
export const SESSION_ID = 'sess-0001-aaaa'

type ToolEvent = Readonly<Record<string, unknown>> & { tool: string }

export type WorldOptions = {
  now?: number
  env?: Record<string, string>
  store?: Record<string, unknown>
  /** Answers for questions, in order; `undefined` dismisses the dialog. */
  answers?: Array<string | undefined>
  /** The session has no AskUserQuestion tool, as with `--tools Agent,Read`. */
  noQuestionTool?: boolean
  /** Holds each question open until it resolves, so a test can look while it is asked. */
  questionHeld?: () => Promise<void>
  /** The question dialog fails to open, as on an engine error. */
  askFails?: boolean
  /** Claude Code's answer to a tool call the test fires; a promise keeps the call running. */
  toolResult?: (e: ToolEvent) => Record<string, unknown> | Promise<Record<string, unknown>>
  /** What `$.session.compact()` answers, such as `{ skip }` when a hook vetoes it. */
  compactResult?: () => Record<string, unknown> | Promise<Record<string, unknown>>
  /** Why Claude Code or another hook drops a prompt that got past the guard; undefined lets it in. */
  submitDrop?: (text: string) => string | undefined | Promise<string | undefined>
  /** Runs whenever the mod asks for the session's id, so a test can fail that call. */
  onSessionId?: () => void
  /** Runs before the input box takes a text. */
  onFill?: (text: string) => Promise<void>
  /** The model a spawn reports it runs on when the call names none, as an agent's own definition picks. */
  spawnModel?: string
  /** Runs inside every agent spawn before it answers, so a test can hold one while it starts. */
  onSpawn?: () => Promise<void>
  /** What `$.session.usage()` reports for the main context. */
  contextTokens?: number
  /** Whether `$.session.usage()` calls the prompt cache warm; it leaves the cache out until a response. */
  cacheWarm?: boolean
  /** `$.command.run()` rejects, as for a command only a person may run. */
  commandFails?: boolean
  /** `$.agent.list()` fails, as on an engine error. */
  agentListFails?: boolean
}

/** One agent as `$.agent.list()` lists it: the fields the guard reads. */
export type ListedAgent = { id: string; teammateId?: string; parentId?: string }

type Message = { role: 'user' | 'assistant'; text: string }

export type World = {
  clock: MockClock
  store: Map<string, unknown>
  questions: string[]
  options: string[][]
  logs: string[]
  statuses: Array<string | undefined>
  fills: string[]
  /** The input box's text: what fills put there, or what a test says Claude Code put back. */
  draft: string
  submits: Array<Record<string, unknown>>
  /** Slash commands the mod ran with `$.command.run`. */
  commands: Array<{ command: string; args: string }>
  compactions: number
  ran: string[]
  setContext(tokens: number | undefined): void
  /** The usage the next model request reports. */
  nextUsage: Record<string, number> | undefined
  /** While true, the store refuses every write, as when it is full. */
  storeFull: boolean
  /** The id `$.session.id()` reports: a /clear or a resume changes it. */
  sessionId: string
  /** The main transcript `$.session.messages()` returns. */
  transcript: Message[]
  /** What `$.agent.list()` returns: every agent spawned, and any a test adds, such as one started before the guard loaded. */
  agents: ListedAgent[]
}

export function world(on: On, options: WorldOptions = {}): World {
  const clock = mock.clock(on, { now: options.now ?? T0 })
  mock.env(on, options.env ?? {})
  const store = new Map<string, unknown>(Object.entries(options.store ?? {}))
  const answers = [...(options.answers ?? [])]
  let contextTokens = options.contextTokens
  const w: World = {
    clock,
    store,
    questions: [],
    options: [],
    logs: [],
    statuses: [],
    fills: [],
    draft: '',
    submits: [],
    commands: [],
    compactions: 0,
    ran: [],
    setContext(tokens) {
      contextTokens = tokens
    },
    nextUsage: undefined,
    storeFull: false,
    sessionId: SESSION_ID,
    transcript: [],
    agents: [],
  }

  on('store.get', ($, e) => ({ value: structuredClone(store.get(e.key)) }))
  on('store.set', ($, e) => {
    if (w.storeFull) throw new Error('the store would pass 4 MiB')
    store.set(e.key, structuredClone(e.value))
    return { value: undefined }
  })
  on('store.delete', ($, e) => {
    store.delete(e.key)
    return { value: undefined }
  })
  on('store.keys', () => ({ value: [...store.keys()] }))
  on('command.register', () => ({ value: undefined }) as never)
  on('session.id', () => {
    options.onSessionId?.()
    return { value: w.sessionId }
  })
  on('session.messages', () => ({ value: w.transcript.map((m) => ({ ...m, toolUses: [] })) }) as never)
  on('session.usage', () => ({
    value: { startedAt: T0, context: { window: 1_000_000, ...(contextTokens === undefined ? {} : { tokens: contextTokens }) }, rateLimits: [], ...(options.cacheWarm === undefined ? {} : { promptCache: { isWarm: options.cacheWarm, ttl: '1h' } }) },
  }))
  on('session.compact', async () => {
    w.compactions += 1
    return ((await options.compactResult?.()) ?? { messages: [{ role: 'user', text: 'summary', toolUses: [] }], tokensBefore: 0, tokensAfter: 0 }) as never
  })
  on('ui.log', ($, e) => {
    w.logs.push(e.text)
    return { value: undefined }
  })
  on('ui.status', ($, e) => {
    w.statuses.push(e.text)
    return { value: undefined }
  })
  on('prompt.fill', async ($, e) => {
    await options.onFill?.(e.text)
    w.fills.push(e.text)
    w.draft = e.text
    return { isFilled: true } as never
  })
  on('prompt.read', () => ({ value: { text: w.draft, cursor: w.draft.length } }) as never)
  on('prompt.submit', async ($, e) => {
    const drop = await options.submitDrop?.(e.text)
    if (drop !== undefined) return { drop }
    if (e.origin?.kind === 'plugin') w.submits.push(e as Record<string, unknown>)
    return { text: e.text, ...(e.context ? { context: e.context } : {}) }
  })
  on('command.run', ($, e) => {
    if (e.origin?.kind === 'plugin') {
      if (options.commandFails) throw new Error('only a person can run this command')
      w.commands.push({ command: e.command, args: e.args })
    }
    return {}
  })
  on('session.start', () => ({ cwd: '/work' }))
  on('session.end', () => ({ sessionId: SESSION_ID }))
  for (const name of ['SessionStart', 'PostCompact', 'Stop', 'UserPromptSubmit', 'PostToolUse', 'SubagentStart', 'StopFailure'] as const) {
    on(`classic.${name}`, () => ({}))
  }
  on('turn.step', async function* ($, e) {
    const usage = w.nextUsage ? { ...w.nextUsage, model: 'claude-test' } : null
    w.nextUsage = undefined
    return { turnId: e.turnId, index: e.index, answer: '', toolUses: [], stopReason: 'end_turn', usage } as never
  })
  on('turn.complete', () => ({ text: '' }))
  // The engine's own band above the prompt: empty, as with no survey.
  on('ui.render', { component: 'AbovePrompt' }, ($, e) => {
    const { Box } = $.ui.resolve(e)
    return h(Box, null) as RenderElement
  })
  on('session.measure', ($, e) => ({ changed: e.changed }))
  on('agent.spawn', async ($, e) => {
    const resumed = (e.resume as { agentId: string } | undefined)?.agentId
    const agentId = resumed ?? `agent-${w.ran.filter((r) => r === 'spawn').length}`
    await options.onSpawn?.()
    if (resumed === undefined) {
      w.agents.push({
        id: agentId,
        ...(e.isTeammate ? { teammateId: `${String(e.name ?? 'mate')}@team` } : {}),
        ...(e.parentAgentId ? { parentId: String(e.parentAgentId) } : {}),
      })
    }
    return { model: (e.model as string | undefined) ?? options.spawnModel ?? 'claude-test', agentId } as never
  })
  on('agent.list', () => {
    if (options.agentListFails) throw new Error('the agent list could not be read')
    return { value: w.agents.map((a) => ({ description: 'test agent', type: a.teammateId ? 'teammate' : 'general-purpose', status: 'running', ...a })) } as never
  })
  on('tool.call', async ($, e) => {
    if (e.tool === 'AskUserQuestion') {
      await options.questionHeld?.()
      if (options.noQuestionTool) return { deny: 'no tool named "AskUserQuestion" in this session' }
      if (options.askFails) throw new Error('the dialog could not open')
      const questions = e.questions as Array<{ question: string; options: Array<{ label: string }> }>
      const question = questions[0]!
      w.questions.push(question.question)
      w.options.push(question.options.map((o) => o.label))
      const answer = answers.shift()
      if (answer === undefined) return { deny: 'The user dismissed the question.' }
      return { result: { answers: { [question.question]: answer } } }
    }
    w.ran.push(e.tool)
    return (options.toolResult?.(e as ToolEvent) ?? { result: 'ok' }) as never
  })
  return w
}

/** Starts the session the way Claude Code does, then runs the housekeeping timer. */
export async function start($: Engine, w: World, interactive: boolean): Promise<void> {
  await $.session.start({ surface: interactive ? 'terminal' : null, isInteractive: interactive, cwd: '/work' })
  await w.clock.settle()
}

/** Fires one agent spawn from the main loop, or from `parent`; `extra` adds input such as `isTeammate`. */
export async function spawn($: Engine, w: World, parent?: string, extra: Record<string, unknown> = {}): Promise<Record<string, unknown>> {
  w.ran.push('spawn')
  return (await $.agent.spawn({
    prompt: 'work',
    description: 'test agent',
    subagentType: 'general-purpose',
    ...(parent ? { parentAgentId: parent } : {}),
    ...extra,
  } as never)) as Record<string, unknown>
}

/** Reports one finished model request whose input side is `context` tokens, in the main loop or `agentId`'s. */
export async function respond($: Engine, w: World, context: number, agentId?: string): Promise<void> {
  w.nextUsage = usageOf(context)
  const stream = $.turn.step({ turnId: 't', index: 0, model: 'claude-test', messageCount: 1, ...(agentId ? { agentId } : {}) } as never)
  let step = await stream.next()
  while (step.done !== true) step = await stream.next()
}

/** Ends the main turn, as Claude Code does after its last request: answered, interrupted, or dead on an API error. */
export async function endTurn($: Engine, reason: 'answer' | 'aborted' | 'error' = 'answer'): Promise<void> {
  await $.turn.complete({ turnId: 't', reason, answer: '', durationMs: 1, isAborted: reason === 'aborted' } as never)
}

export function usageOf(context: number): Record<string, number> {
  return { input_tokens: 10, output_tokens: 100, cache_read_input_tokens: context - 10, cache_creation_input_tokens: 0 }
}

export function journalRows(w: World): Array<Record<string, unknown>> {
  return [...w.store.entries()].filter(([k]) => k.startsWith('journal:')).flatMap(([, v]) => v as Array<Record<string, unknown>>)
}
