// The prompt gate. It never touches a prompt the user did not type, such as a
// background task's notification or another session's message: holding those
// loses results, and the context warning waits for the user's own next prompt.
// It never holds a prompt over plan limits either; Claude Code waits at a limit
// and resumes on its own.

import { burnNote, highestLimit, limitDetail } from './agents.ts'
import type { Config } from './config.ts'
import { MAIN, type PeerRecord, type Scope, type SessionState, countOnMachine, overrideCovers } from './state.ts'
import { weeklyPace } from './pace.ts'
import { count, dayClock, duration, sentence, tokens } from './text.ts'
import { ALLOW, type Allow, type Ask, type Drop, type Rule, SIGNATURE, type Verdict } from './verdict.ts'

/** Who a prompt came from, as far as the guard cares. */
export type PromptSource = 'user' | 'headless' | 'other'

export type PromptRequest = {
  source: PromptSource
  text: string
  /** Time since the session's last model response, when known. */
  idleMs?: number
  /** The harness says the prompt cache is still warm, so idle time doesn't matter. */
  cacheWarm?: boolean
  /** Typed while a turn runs, when nothing can compact; it joins a conversation in use. */
  midTurn?: boolean
  /** False for a prompt that sending it again would change. */
  resendable: boolean
}

const PROMPT_COMPACT = 'Compact, then send'
const PROMPT_SEND = 'Send anyway'
const PROMPT_CANCEL = 'Cancel'

const MARKERS: Readonly<Record<string, Scope>> = {
  '[allow-usage-guard]': 'all',
  '[allow-agent-burst]': 'agents',
}

/**
 * The bracket markers of earlier versions, when one is the whole prompt. They
 * act like `/agent-guard allow`: the prompt is not sent, so no model turn runs
 * and the model never reads the marker.
 */
export function markerScope(text: string): Scope | undefined {
  return MARKERS[text.trim().toLowerCase()]
}

export function promptGate(
  state: SessionState,
  peers: readonly PeerRecord[],
  config: Config,
  now: number,
  request: PromptRequest,
): Verdict | CompactThenSend {
  if (!config.enabled || request.source === 'other') return ALLOW
  const context = state.loops[MAIN]?.context
  if (context === undefined || overrideCovers(state, now, 'context')) return withNotes(state, peers, config, now, context)

  const hardLeased = state.leases['prompt-context'] !== undefined
  if (context >= config.contextHard && !hardLeased) {
    const detail = `this session holds ${tokens(context)} context tokens (limit ${tokens(config.contextHard)}), and sending re-reads all of them`
    if (state.canAsk && request.source === 'user') {
      return promptAsk('prompt-context', `This session holds ${tokens(context)} context tokens, and sending re-reads all of them; compacting first shrinks this request and every later one. Send this prompt?`, detail)
    }
    return drop('prompt-context', `${detail}. Compact the session first, or raise AGENT_GUARD_CONTEXT_HARD.`)
  }

  const idle = request.midTurn ? undefined : request.idleMs
  if (idle !== undefined && idle >= config.dormantMs && request.cacheWarm !== true && context >= config.dormantContext) {
    const detail = `this session was idle for ${duration(idle)}, so its prompt cache has likely expired and this request re-writes about ${tokens(context)} tokens`
    if (state.canAsk && request.source === 'user') {
      if (!config.dormantAsk && state.compactFailed !== true) {
        const first = compactFirst('dormant', detail, request.resendable)
        return { ...first, message: `${first.message} To send a prompt at full size instead, run /agent-guard allow context first.` }
      }
      return promptAsk('dormant', `${sentence(detail)}. Send this prompt?`, detail)
    }
    const recent = countOnMachine(state, peers, 'dormantResumes', now, config.windowMs)
    if (recent >= config.dormantMax) {
      return drop(
        'dormant',
        `${detail}, and ${count(recent, 'heavy idle session')} already resumed on this machine in the last ${duration(config.windowMs)} (limit ${config.dormantMax}). Try again later, or compact the session first.`,
      )
    }
    state.dormantResumes.push(now)
  }
  return withNotes(state, peers, config, now, context)
}

/** Compact first, by the user's choice or the dormant rule: drop the prompt, compact, then send it, or leave it in the input box when `resend` is false. */
export type CompactThenSend = { kind: 'compact-then-send'; rule: Rule; message: string; resend: boolean }

export type PromptOutcome = Allow | Drop | CompactThenSend

/**
 * Applies the user's answer to a prompt question. Dismissing it cancels.
 * `resendable` is false for a prompt that sending it again would change.
 */
export function resolvePromptAsk(state: SessionState, ask: Ask, answer: string | undefined, resendable: boolean): PromptOutcome {
  const trip = ask.trips[0]!
  if (answer === PROMPT_COMPACT) return compactFirst(trip.rule, trip.detail, resendable)
  if (answer === PROMPT_SEND) {
    if (trip.rule === 'prompt-context') state.leases['prompt-context'] = Number.MAX_SAFE_INTEGER
    return ALLOW
  }
  return drop(trip.rule, 'cancelled; your prompt is back in the input box.')
}

function compactFirst(rule: Rule, detail: string, resendable: boolean): CompactThenSend {
  const then = resendable
    ? 'your prompt is sent once that finishes'
    : 'your prompt is back in the input box, to send once that finishes, as sending it for you would drop its images and @ mentions'
  return { kind: 'compact-then-send', rule, message: `${SIGNATURE}: compacting first, because ${detail}; ${then}.`, resend: resendable }
}

function promptAsk(rule: 'prompt-context' | 'dormant', question: string, detail: string): Ask {
  return {
    kind: 'ask',
    family: 'prompt',
    loop: MAIN,
    trips: [{ rule, detail, leaseKey: rule, lease: { until: Number.MAX_SAFE_INTEGER } }],
    question,
    options: [PROMPT_COMPACT, PROMPT_SEND, PROMPT_CANCEL],
  }
}

function drop(rule: Rule, reason: string): Drop {
  return { kind: 'drop', rule, message: `${SIGNATURE}: ${reason}` }
}

/** The notes for a prompt the user chose to send, if Claude has not had them yet. */
export function promptNotes(state: SessionState, peers: readonly PeerRecord[], config: Config, now: number): string | undefined {
  const verdict = withNotes(state, peers, config, now, state.loops[MAIN]?.context)
  return verdict.kind === 'allow' ? verdict.note : undefined
}

/**
 * The notes on pace Claude has not had yet, for the result of a call that
 * started an agent. The fast burn is told only here; the week also goes with a
 * prompt, but one the guard sends itself after a compaction carries none.
 */
export function agentNotes(state: SessionState, peers: readonly PeerRecord[], config: Config, now: number): string | undefined {
  const notes = [burnNote(state, peers, config, now), paceNote(state, config, now)].filter((n) => n !== undefined)
  return notes.length === 0 ? undefined : notes.join('\n')
}

function withNotes(state: SessionState, peers: readonly PeerRecord[], config: Config, now: number, context: number | undefined): Verdict {
  const notes = [contextWarning(state, config, context), windDown(state, peers, config, now), paceNote(state, config, now)].filter((n) => n !== undefined)
  return notes.length === 0 ? ALLOW : { kind: 'allow', note: notes.join('\n') }
}

/**
 * Tells Claude once per session and week that the weekly window runs out days
 * early at this pace. A question would come once and be waved through; a note
 * changes what the session's agents cost.
 */
function paceNote(state: SessionState, config: Config, now: number): string | undefined {
  const pace = weeklyPace(state, config, now)
  if (!pace || state.pacedFor === pace.resetsAt) return undefined
  state.pacedFor = pace.resetsAt
  return `${SIGNATURE}: the weekly window is ${pace.percent}% used and at this pace runs out ${dayClock(pace.fullAt)}, before it resets ${dayClock(pace.resetsAt)}. Until it resets, run subagents on a smaller model where the task allows, keep fan-outs small, and tell the user before a large one.`
}

/** Tells Claude once, when the context first crosses the warning threshold. */
function contextWarning(state: SessionState, config: Config, context: number | undefined): string | undefined {
  if (context === undefined || context < config.contextWarn || state.warned) return undefined
  state.warned = true
  return `${SIGNATURE}: this session's context is ${tokens(context)} tokens. Keep this turn bounded, and recommend /compact to the user at the next natural break.`
}

/**
 * Tells Claude once, when a plan window on this machine reaches the percentage
 * at which new agents are refused, to finish the step and hand over: parallel
 * main sessions run on after agents stop, and a lockout cuts each one off
 * wherever it is. Told again only after the window falls back below it.
 */
function windDown(state: SessionState, peers: readonly PeerRecord[], config: Config, now: number): string | undefined {
  const limit = highestLimit(state, peers, now)
  if (!limit || limit.percent < config.limitDenyPercent) {
    state.windDown = false
    return undefined
  }
  if (state.windDown) return undefined
  state.windDown = true
  return `${SIGNATURE}: ${limitDetail(limit)}. Finish the step in progress, start nothing large, and end this turn with a short summary of what is done and what is left, so the work can resume after the reset.`
}
