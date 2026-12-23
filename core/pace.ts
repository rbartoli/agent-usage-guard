// The weekly pace: whether the week's usage so far, carried on, empties the
// weekly window days before it resets. The 80% question comes too late for
// that; by then most of the week's spend is behind.

import type { Config } from './config.ts'
import type { LimitReading, SessionState } from './state.ts'

const DAY_MS = 86_400_000
const WEEK_MS = 7 * DAY_MS
/** A week that runs out less than a day early is close enough to its reset to leave alone. */
const MARGIN_MS = DAY_MS

export type WeeklyPace = { percent: number; fullAt: number; resetsAt: number }

/**
 * When the weekly window runs out at its average pace since the last reset,
 * if that is a day or more before the next. It is measured at the reading, not
 * at `now`: an idle session's reading says nothing about the time since.
 */
export function weeklyPace(state: SessionState, config: Config, now: number): WeeklyPace | undefined {
  const reading: LimitReading | undefined = state.limits.seven_day
  if (!reading || reading.resetsAt === undefined || reading.resetsAt <= now) return undefined
  if (reading.percent < config.weeklyPacePercent || reading.percent >= 100) return undefined
  const startedAt = reading.resetsAt - WEEK_MS
  const elapsed = reading.at - startedAt
  if (elapsed <= 0) return undefined
  const fullAt = startedAt + (elapsed * 100) / reading.percent
  if (fullAt > reading.resetsAt - MARGIN_MS || fullAt <= now) return undefined
  return { percent: reading.percent, fullAt, resetsAt: reading.resetsAt }
}
