// The guard's state for one session, plus the small record each session
// publishes for the others on the same machine. Everything here is plain JSON,
// so an adapter can keep it in memory, in a key-value store, or in a file
// between hook processes.
//
// The core updates a SessionState in place, inside synchronous functions only:
// one adapter owns one state, and no update spans an await, so concurrent hooks
// in the same process cannot interleave halfway through a change.

/** `main` for the main conversation, otherwise the agent's id. */
export type LoopId = string

export const MAIN: LoopId = 'main'

export type AgentKind = 'subagent' | 'teammate' | 'workflow' | 'fork'

export type AgentRecord = {
  id: string
  kind: AgentKind
  /** Layers below the main conversation: 1 for an agent the main loop started. */
  depth: number
  running: boolean
  startedAt: number
  name?: string
  /** It runs on Haiku, so the running and starts counts leave it out. */
  cheap?: boolean
}

export type LoopState = {
  /** Input tokens of the loop's latest model request: what the next one re-reads. */
  context?: number
  /** When the loop last finished a model request or a tool call. */
  activeAt?: number
  /** Tool calls the loop has running: an agent in one is running, however long the tool takes. */
  toolsRunning?: number
  /** Tool calls made while the loop was above the tool-budget threshold. */
  heavyCalls: number[]
  /** The user approved heavy work in this loop until then, or until it compacts. */
  heavyLeaseUntil?: number
  /** The user chose to stop this turn: refuse its tool calls until it ends. */
  stopped?: boolean
}

export type LimitReading = {
  at: number
  /** `five_hour`, `seven_day`, a gateway's `spend_limit`, ... */
  kind: string
  percent: number
  resetsAt?: number
}

export type Scope = 'all' | 'agents' | 'context'

export type Denial = { at: number; key: string; agent: boolean; rule: string }

export type SessionState = {
  id: string
  /** A person can answer questions in this session. */
  canAsk: boolean
  loops: Record<LoopId, LoopState>
  agents: Record<string, AgentRecord>
  /** Agents the gate allowed that Claude Code has not reported started yet. */
  pendingStarts: number
  /** Agents that started outside the gate while a gated agent was starting, by id: counted once it has. */
  unclaimed: Record<string, { at: number; kind: AgentKind }>
  /** This session's agent starts and resumes, newest last. */
  starts: number[]
  /** Tokens each subagent request processed, as [time, tokens]. */
  agentTokens: Array<[number, number]>
  /** Latest reading per plan window, and the readings inside the current window. */
  limits: Record<string, LimitReading>
  limitHistory: LimitReading[]
  /** An approved condition stays approved until the time stored under its key. */
  leases: Record<string, number>
  /** A family the user declined is refused without asking until then. */
  refusals: Record<string, number>
  denials: Denial[]
  fuseUntil?: number
  /** Consecutive identical failures per tool-call fingerprint, and the loop that made them. */
  failures: Record<string, { count: number; last: number; loop: LoopId }>
  override?: { until: number; scope: Scope }
  /** The context warning was given and still applies. */
  warned: boolean
  /** Claude was told to wind down, and a plan window is still past the refusal threshold. */
  windDown: boolean
  /** The weekly reset Claude was last told the pace runs out before, so each session hears it once a week. */
  pacedFor?: number
  /** The reset time of the 5-hour window Claude was last told is burning fast, so each session hears it once a window. */
  burnedFor?: number
  /** A Stop hook reopened the current turn, so "end the turn" cannot clear a block. */
  reopened: boolean
  dormantResumes: number[]
  /** Compacting a dormant session failed, so its next prompt asks instead: it must stay possible to send one. */
  compactFailed?: boolean
}

/** What one session publishes for the others: counts, never content. */
export type PeerRecord = {
  v: 2
  /** When the session last made a model request or changed this record. */
  at: number
  running: number
  starts: number[]
  /** Subagent tokens per minute, as [the minute's latest time, tokens], so they age out like starts. */
  agentTokens: Array<[number, number]>
  dormantResumes: number[]
  limit?: LimitReading
}

export function newSession(id: string, canAsk: boolean): SessionState {
  return {
    id,
    canAsk,
    loops: {},
    agents: {},
    pendingStarts: 0,
    unclaimed: {},
    starts: [],
    agentTokens: [],
    limits: {},
    limitHistory: [],
    leases: {},
    refusals: {},
    denials: [],
    failures: {},
    warned: false,
    windDown: false,
    reopened: false,
    dormantResumes: [],
  }
}

export function loopOf(state: SessionState, id: LoopId): LoopState {
  const existing = state.loops[id]
  if (existing) return existing
  const created: LoopState = { heavyCalls: [] }
  state.loops[id] = created
  return created
}

export function within(times: readonly number[], now: number, windowMs: number): number[] {
  return times.filter((t) => now - t < windowMs)
}

/** Tokens of the [time, tokens] pairs inside the window. */
export function tokensWithin(pairs: ReadonlyArray<readonly [number, number]>, now: number, windowMs: number): number {
  return pairs.reduce((sum, [t, n]) => (now - t < windowMs ? sum + n : sum), 0)
}

/** Entries of one rolling list inside the window, in this session and its peers together. */
export function countOnMachine(
  state: SessionState,
  peers: readonly PeerRecord[],
  list: 'starts' | 'dormantResumes',
  now: number,
  windowMs: number,
): number {
  return [state[list], ...peers.map((p) => p[list])].reduce((sum, times) => sum + within(times, now, windowMs).length, 0)
}

/** Running agents, counting those allowed a moment ago that are still starting. */
export function runningAgents(state: SessionState): number {
  return Object.values(state.agents).filter((a) => a.running && !a.cheap).length + state.pendingStarts
}

export function overrideCovers(state: SessionState, now: number, scope: Exclude<Scope, 'all'>): boolean {
  const override = state.override
  if (!override || now >= override.until) return false
  return override.scope === 'all' || override.scope === scope
}

/** Drops what has aged out of every rolling list, so the state stays small. */
export function prune(state: SessionState, now: number, windowMs: number): void {
  state.starts = within(state.starts, now, windowMs)
  state.agentTokens = state.agentTokens.filter(([t]) => now - t < windowMs)
  state.limitHistory = state.limitHistory.filter((r) => now - r.at < windowMs)
  state.denials = state.denials.filter((d) => now - d.at < windowMs)
  state.dormantResumes = within(state.dormantResumes, now, windowMs)
  for (const [key, until] of Object.entries(state.leases)) if (now >= until) delete state.leases[key]
  for (const [key, until] of Object.entries(state.refusals)) if (now >= until) delete state.refusals[key]
  for (const [key, failure] of Object.entries(state.failures)) {
    if (now - failure.last >= windowMs) delete state.failures[key]
  }
  for (const loop of Object.values(state.loops)) loop.heavyCalls = within(loop.heavyCalls, now, windowMs)
  if (state.fuseUntil !== undefined && now >= state.fuseUntil) delete state.fuseUntil
  if (state.override && now >= state.override.until) delete state.override
}

/** The record this session publishes for its peers. */
export function peerRecord(state: SessionState, now: number, windowMs: number): PeerRecord {
  const fiveHour = state.limits.five_hour
  return {
    v: 2,
    at: now,
    running: runningAgents(state),
    starts: within(state.starts, now, windowMs),
    agentTokens: perMinute(state.agentTokens, now, windowMs),
    dormantResumes: within(state.dormantResumes, now, windowMs),
    ...(fiveHour ? { limit: fiveHour } : {}),
  }
}

/** Sums [time, tokens] pairs inside the window per minute, so a record stays small however busy its session. */
function perMinute(pairs: ReadonlyArray<readonly [number, number]>, now: number, windowMs: number): Array<[number, number]> {
  const minutes = new Map<number, [number, number]>()
  for (const [t, n] of pairs) {
    if (now - t >= windowMs) continue
    const key = Math.floor(t / 60_000)
    const minute = minutes.get(key)
    if (minute) {
      minute[0] = Math.max(minute[0], t)
      minute[1] += n
    } else {
      minutes.set(key, [t, n])
    }
  }
  return [...minutes.values()]
}

/**
 * Accepts only records that look like ours and are fresh: a session that has
 * made no model request for `ttlMs` is not spending, so its agents stop
 * counting even if it crashed without clearing its record.
 */
export function livePeers(records: readonly unknown[], now: number, ttlMs: number): PeerRecord[] {
  const peers: PeerRecord[] = []
  for (const record of records) {
    if (!isPeerRecord(record)) continue
    if (now - record.at > ttlMs) continue
    // A reading this version cannot use leaves the record's counts standing.
    const { limit, ...counts } = record
    peers.push(limit === undefined || isLimitReading(limit) ? record : counts)
  }
  return peers
}

/**
 * Another session's counts, checked value by value: a negative count would
 * switch off a limit. Its plan reading is checked apart, by `isLimitReading`.
 */
function isPeerRecord(value: unknown): value is PeerRecord {
  if (typeof value !== 'object' || value === null) return false
  const r = value as Record<string, unknown>
  return (
    r.v === 2 &&
    isFinite(r.at) &&
    Number.isInteger(r.running) &&
    (r.running as number) >= 0 &&
    isTimes(r.starts) &&
    Array.isArray(r.agentTokens) &&
    r.agentTokens.every((p) => Array.isArray(p) && isFinite(p[0]) && isFinite(p[1]) && p[1] >= 0) &&
    isTimes(r.dormantResumes)
  )
}

/** A window kind as Claude Code names it: `five_hour`, `seven_day`, `spend_limit`. */
export const WINDOW_KIND = /^[a-z_]{1,32}$/

/** A plan reading another session shared: its window kind reaches Claude in notes and refusals. */
function isLimitReading(value: unknown): value is LimitReading {
  if (typeof value !== 'object' || value === null) return false
  const r = value as Record<string, unknown>
  return (
    isFinite(r.at) &&
    typeof r.kind === 'string' &&
    WINDOW_KIND.test(r.kind) &&
    isFinite(r.percent) &&
    r.percent >= 0 &&
    r.percent <= 1000 &&
    (r.resetsAt === undefined || isFinite(r.resetsAt))
  )
}

function isTimes(value: unknown): value is number[] {
  return Array.isArray(value) && value.every(isFinite)
}

function isFinite(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value)
}
