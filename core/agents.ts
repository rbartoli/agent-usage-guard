// The agent gate: every subagent, teammate, workflow agent and resumed agent
// passes here before it starts.

import type { Config } from './config.ts'
import { type LimitReading, type LoopId, type PeerRecord, type SessionState, countOnMachine, overrideCovers, runningAgents, tokensWithin } from './state.ts'
import { count, duration, join, sentence, shortClock, tokens, windowName } from './text.ts'
import { ALLOW, type Ask, type Deny, SIGNATURE, type Trip, type Verdict, leaseEnd, refuse } from './verdict.ts'

export type AgentRequest = {
  /** The loop asking for the agent. */
  loop: LoopId
  /** Layers below the main conversation the new agent would run at. */
  depth: number
  /** True when a finished agent is being sent a new task. */
  resume: boolean
  /** It runs on Haiku: the running and starts caps leave it out. */
  cheap?: boolean
  /** A previous run used Haiku. Keep the token budget without exempting this start. */
  possibleHaiku?: boolean
  /**
   * `teammate` when the loop asking is a teammate or runs under one, `unknown`
   * when that could not be read. Only these are held to the depth limit:
   * Claude Code's own nesting limit (`CLAUDE_CODE_MAX_SUBAGENT_SPAWN_DEPTH`)
   * covers every other agent, and not teammates.
   */
  team?: 'teammate' | 'unknown'
}

/** A model id or alias for Haiku, the tier the running and starts caps leave out. */
export function isHaiku(model: string | undefined): boolean {
  return model !== undefined && /haiku/i.test(model)
}

const AGENT_ALLOW = 'Allow'
/**
 * How long an approval of the subagent token budget lasts. A busy hour brings
 * one burst after another, and asking again at each burst only asks the same
 * question: over 30 days of use, 29 such questions were all allowed.
 */
const AGENT_TOKENS_LIFT_MS = 60 * 60_000
const AGENT_REFUSE = "Don't start it"

export function agentGate(
  state: SessionState,
  peers: readonly PeerRecord[],
  config: Config,
  now: number,
  request: AgentRequest,
): Verdict {
  if (!config.enabled || overrideCovers(state, now, 'agents')) return ALLOW
  const what = request.resume ? 'resuming this agent' : 'this agent'

  if (request.team !== undefined && request.depth > config.depthMax) {
    const who = request.team === 'teammate' ? 'a teammate, or an agent under one,' : 'an agent'
    const base = `${request.resume ? 'This agent cannot be resumed' : 'This agent was not started'}: ${who} may not start agents of its own here (depth limit ${config.depthMax}). Do the work yourself and report back.`
    return refuse(state, config, now, 'depth', 'depth', base, true)
  }
  if (state.fuseUntil !== undefined && now < state.fuseUntil) {
    const base = `Agent spawns in this session are paused until ${shortClock(state.fuseUntil)} after repeated refused agent calls. Continue without agents; the user can lift this with /agent-guard allow.`
    return refuse(state, config, now, 'fuse', 'fuse', base, false)
  }

  const limit = highestLimit(state, peers, now)
  if (limit && limit.percent >= config.limitDenyPercent) {
    const base = `${sentence(what)} was refused: ${limitDetail(limit)}, and the guard keeps the rest of the window for the user. Continue without agents; the user can lift this with /agent-guard allow.`
    return refuse(state, config, now, 'limit-deny', 'limit-deny', base, true)
  }

  const trips = agentTrips(state, peers, config, now, limit, request).filter((t) => !leased(state, t, now))
  if (trips.length === 0) return ALLOW

  const details = join(trips.map((t) => t.detail))
  const declinedAt = state.refusals.agents
  if (declinedAt !== undefined && now < declinedAt) {
    const base = `The user declined new agents for now (${details}). Continue without starting agents; the user can lift this with /agent-guard allow.`
    return refuse(state, config, now, trips[0]!.rule, `agents:${trips[0]!.rule}`, base, true)
  }
  if (!state.canAsk) return unattended(state, config, now, trips, details, request.resume)
  return {
    kind: 'ask',
    family: 'agents',
    loop: request.loop,
    trips,
    question: `${sentence(details)}. Allowing lifts ${trips.length > 1 ? 'these limits' : 'this limit'} ${liftSpan(trips, now)}. ${request.resume ? 'Resume this agent' : 'Start this agent'}?`,
    options: [AGENT_ALLOW, AGENT_REFUSE],
  }
}

/**
 * Applies the user's answer to an agents question. Any answer other than the
 * allow label refuses, and typed words reach the model so it can act on them.
 * `answer` is undefined when the question was dismissed.
 */
export function resolveAgentAsk(
  state: SessionState,
  config: Config,
  now: number,
  ask: Ask,
  answer: string | undefined,
  resume = false,
): Verdict {
  if (answer === AGENT_ALLOW) {
    for (const trip of ask.trips) state.leases[trip.leaseKey] = Math.max(state.leases[trip.leaseKey] ?? 0, leaseEnd(trip.lease, now))
    return ALLOW
  }
  state.refusals.agents = now + config.windowMs
  const details = join(ask.trips.map((t) => t.detail))
  const said =
    answer === undefined
      ? `The user dismissed the question about ${resume ? 'resuming' : 'starting'} it`
      : answer === AGENT_REFUSE
        ? `The user chose not to ${resume ? 'resume' : 'start'} it`
        : `The user answered "${answer}" instead of allowing it`
  const base = `${notRun(resume)}: ${details}. ${said}. Continue without starting agents unless the user says otherwise.`
  return refuse(state, config, now, ask.trips[0]!.rule, `agents:${ask.trips[0]!.rule}`, base, true)
}

/**
 * Holds back a call that tripped while the user is already being asked the
 * same question. It does not wait for the answer, which could outlast the
 * hook's time limit, and it is not a refusal of the condition: no ladder rung,
 * no fuse.
 */
export function heldForQuestion(subject: 'agents' | 'heavy'): Deny {
  const message =
    subject === 'agents'
      ? 'The user is being asked about starting agents. Wait for that answer, then start this agent again.'
      : 'The user is being asked whether to keep working at this context size. Wait for that answer, then make this call again.'
  return { kind: 'deny', rule: 'asking', message: `${message} [${SIGNATURE}]` }
}

function agentTrips(
  state: SessionState,
  peers: readonly PeerRecord[],
  config: Config,
  now: number,
  limit: LimitReading | undefined,
  { cheap, possibleHaiku }: AgentRequest,
): Trip[] {
  const window = config.windowMs
  const span = duration(window)
  const lease = { forMs: window }
  const trips: Trip[] = []

  const running = runningAgents(state) + peers.reduce((sum, p) => sum + p.running, 0)
  if (!cheap && running >= config.agentMax) {
    trips.push({
      rule: 'concurrency',
      detail: `${count(running, 'agent')} ${running === 1 ? 'is' : 'are'} running on this machine (limit ${config.agentMax})`,
      leaseKey: 'concurrency',
      lease,
    })
  }

  const starts = countOnMachine(state, peers, 'starts', now, window)
  if (!cheap && starts >= config.rollingMax) {
    trips.push({
      rule: 'starts',
      detail: `${count(starts, 'agent')} started on this machine in the last ${span} (limit ${config.rollingMax})`,
      leaseKey: 'starts',
      lease,
    })
  }

  // Where this session's plan reports its percentage, burn and the plan windows
  // judge the spend: a token count can't tell how large the plan's window is.
  // Haiku agents keep the count, as nothing else holds a run of them below 80%.
  const planKnown = state.limits.five_hour !== undefined && fiveHourReading(state, peers, now, window) !== undefined
  const processed = planKnown && !cheap && !possibleHaiku
    ? 0
    : tokensWithin(state.agentTokens, now, window) + peers.reduce((sum, p) => sum + tokensWithin(p.agentTokens, now, window), 0)
  if (processed >= config.agentTokensMax) {
    trips.push({
      rule: 'agent-tokens',
      detail: `subagents processed ${tokens(processed)} tokens in the last ${span} (limit ${tokens(config.agentTokensMax)})`,
      leaseKey: 'agent-tokens',
      lease: { forMs: AGENT_TOKENS_LIFT_MS },
      tokens: processed,
    })
  }

  // Someone at the keyboard sees a fast burn in the status line instead (`burnDetail`).
  const burning = state.canAsk ? undefined : burnDetail(state, peers, config, now)
  if (burning) trips.push({ rule: 'burn', detail: burning, leaseKey: 'burn', lease })

  if (limit && limit.percent >= config.limitAskPercent) {
    trips.push({
      rule: 'limit',
      detail: limitDetail(limit),
      leaseKey: `limit:${limit.kind}`,
      lease: limit.resetsAt === undefined ? lease : { until: limit.resetsAt },
    })
  }
  return trips
}

/** How the question words the time allowing lasts: the longest of the trips'. */
function liftSpan(trips: readonly Trip[], now: number): string {
  const { lease } = trips.reduce((a, b) => (leaseEnd(b.lease, now) > leaseEnd(a.lease, now) ? b : a))
  return 'until' in lease ? `until ${shortClock(lease.until)}` : `for ${duration(lease.forMs)}`
}

function unattended(state: SessionState, config: Config, now: number, trips: Trip[], details: string, resume: boolean): Deny {
  const first = trips[0]!
  const advice: Record<string, string> = {
    concurrency: 'Wait for a running agent to finish before starting another',
    starts: 'Starts free up as they age out of the window; batch the work or do it yourself',
    'agent-tokens': 'Do the remaining work yourself instead of in agents',
    burn: 'Continue without agents until the burn slows',
    limit: 'Continue without agents',
  }
  const base = `${notRun(resume)}: ${details}. Nobody can approve it in this session. ${advice[first.rule] ?? 'Continue without agents'}.`
  return refuse(state, config, now, first.rule, `agents:${first.rule}`, base, true)
}

function leased(state: SessionState, trip: Trip, now: number): boolean {
  const until = state.leases[trip.leaseKey]
  return until !== undefined && now < until
}

/** The most-used plan window with a current reading, from this session or its peers. */
export function highestLimit(state: SessionState, peers: readonly PeerRecord[], now: number): LimitReading | undefined {
  const readings = [...Object.values(state.limits), ...peers.flatMap((p) => (p.limit ? [p.limit] : []))]
  const freshest = new Map<string, LimitReading>()
  for (const r of readings) {
    if (r.resetsAt !== undefined && r.resetsAt <= now) continue
    const seen = freshest.get(r.kind)
    if (!seen || r.at > seen.at) freshest.set(r.kind, r)
  }
  let highest: LimitReading | undefined
  for (const r of freshest.values()) if (!highest || r.percent > highest.percent) highest = r
  return highest
}

export function limitDetail(limit: LimitReading): string {
  const reset = limit.resetsAt === undefined ? '' : ` (resets ${shortClock(limit.resetsAt)})`
  return `the ${windowName(limit.kind)} window is ${limit.percent}% used${reset}`
}

/** The freshest 5-hour reading on this machine, if it is of the current window and from within `windowMs`. */
export function fiveHourReading(state: SessionState, peers: readonly PeerRecord[], now: number, windowMs: number): LimitReading | undefined {
  const readings = [state.limits.five_hour, ...peers.map((p) => p.limit)].filter(
    (r): r is LimitReading => r?.kind === 'five_hour' && now - r.at < windowMs && (r.resetsAt === undefined || r.resetsAt > now),
  )
  return readings.length === 0 ? undefined : readings.reduce((a, b) => (b.at > a.at ? b : a))
}

/** Below this, a forecast names no time: of six such windows, three locked out, all over an hour and a half later than it said. */
const FORECAST_MIN_PERCENT = 50

/** What to say while the 5-hour window burns fast, or undefined while it doesn't. */
export function burnDetail(state: SessionState, peers: readonly PeerRecord[], config: Config, now: number): string | undefined {
  const burned = burn(state, peers, now, config.windowMs)
  if (!burned) return undefined
  const forecast = burned.fullAt !== undefined && burned.resetsAt !== undefined
  if (burned.points >= config.burnPercent || (forecast && burned.percent < FORECAST_MIN_PERCENT)) {
    return `the 5-hour window rose ${burned.points} points in the last ${duration(config.windowMs)} (now ${burned.percent}%)`
  }
  if (burned.fullAt === undefined || burned.resetsAt === undefined) return undefined
  return `at this pace the 5-hour window fills by ${shortClock(burned.fullAt)}, before it resets at ${shortClock(burned.resetsAt)} (now ${burned.percent}%)`
}

/** The times at which a burn shown now may be over: a reading ages out, the window resets, or the forecast comes due. */
export function burnEnds(state: SessionState, peers: readonly PeerRecord[], config: Config, now: number): number[] {
  const burned = burn(state, peers, now, config.windowMs)
  if (!burned) return []
  const readings = [...state.limitHistory, ...peers.flatMap((p) => (p.limit ? [p.limit] : []))]
  return [...readings.map((r) => r.at + config.windowMs), burned.resetsAt, burned.fullAt].filter((t) => t !== undefined)
}

/**
 * Tells Claude once per session and 5-hour window that it burns fast, as it
 * starts an agent, where someone could be asked. Not with a prompt: a session
 * that starts no agents has nothing to hold back. A question held every agent
 * until its answer, and the answer was nearly always yes; where nobody can
 * answer, the gate refuses.
 */
export function burnNote(state: SessionState, peers: readonly PeerRecord[], config: Config, now: number): string | undefined {
  if (!config.enabled || !state.canAsk || overrideCovers(state, now, 'agents')) return undefined
  const detail = burnDetail(state, peers, config, now)
  if (!detail) return undefined
  const resetsAt = fiveHourReading(state, peers, now, config.windowMs)?.resetsAt ?? 0
  if (state.burnedFor === resetsAt) return undefined
  state.burnedFor = resetsAt
  return `${SIGNATURE}: ${detail}. Start no more agents than the task needs, run them on a smaller model where it allows, and tell the user the window may run out.`
}

/** A rise shorter or smaller than this is too coarse to project a pace from: readings move in steps. */
const PACE_MIN_MS = 2 * 60_000
const PACE_MIN_POINTS = 2
/**
 * How far ahead a pace is trusted. A few minutes of usage say little about
 * the hours after, and every new agent checks again, so a pace that holds is
 * caught as the window fills.
 */
const PACE_HORIZON_MS = 60 * 60_000

/**
 * Points the 5-hour window rose within the rolling window, across this
 * machine, and, at the pace of that rise, when it fills if that comes within
 * the next hour and before it resets.
 */
function burn(
  state: SessionState,
  peers: readonly PeerRecord[],
  now: number,
  windowMs: number,
): { points: number; percent: number; resetsAt?: number; fullAt?: number } | undefined {
  const own = state.limits.five_hour
  const peerReadings = peers.flatMap((p) => (p.limit?.kind === 'five_hour' ? [p.limit] : []))
  const current = [own, ...peerReadings].reduce<LimitReading | undefined>(
    (best, r) => (r && (!best || r.at > best.at) ? r : best),
    undefined,
  )
  if (!current || (current.resetsAt !== undefined && current.resetsAt <= now)) return undefined
  const sameWindow = [...state.limitHistory, ...peerReadings].filter(
    (r) => r.kind === 'five_hour' && r.resetsAt === current.resetsAt && now - r.at < windowMs,
  )
  if (sameWindow.length === 0) return undefined
  const lowest = Math.min(...sameWindow.map((r) => r.percent))
  const points = Math.round((current.percent - lowest) * 10) / 10
  const first = sameWindow.reduce((a, b) => (b.at < a.at ? b : a))
  const span = current.at - first.at
  const rise = current.percent - first.percent
  let fullAt: number | undefined
  if (span >= PACE_MIN_MS && rise >= PACE_MIN_POINTS && current.resetsAt !== undefined) {
    const at = current.at + ((100 - current.percent) * span) / rise
    if (at > now && at < current.resetsAt && at - now <= PACE_HORIZON_MS) fullAt = at
  }
  return { points, percent: current.percent, ...(current.resetsAt === undefined ? {} : { resetsAt: current.resetsAt }), ...(fullAt === undefined ? {} : { fullAt }) }
}

function notRun(resume: boolean): string {
  return resume ? 'This agent was not resumed' : 'This agent was not started'
}
