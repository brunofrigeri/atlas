import { randomUUID } from 'node:crypto'
import { EMPTY_USAGE, type UsageTotals } from '@shared/types'

/** Row → domain mapping helpers shared by the repositories. */

export const newId = (): string => randomUUID()
export const now = (): string => new Date().toISOString()

export const bool = (value: unknown): boolean => value === 1 || value === true

/** `copied_files` is stored as a JSON array; a row written before that column existed is null. */
export function jsonArray(value: unknown): string[] {
  if (typeof value !== 'string' || !value) return []
  try {
    const parsed: unknown = JSON.parse(value)
    return Array.isArray(parsed) ? parsed.filter((v): v is string => typeof v === 'string') : []
  } catch {
    return []
  }
}

export interface UsageRow {
  input_tokens?: number | null
  output_tokens?: number | null
  cache_write_tokens?: number | null
  cache_read_tokens?: number | null
  total_cost_usd?: number | null
  session_count?: number | null
}

export function usage(row: UsageRow | undefined): UsageTotals {
  if (!row) return { ...EMPTY_USAGE }
  return {
    inputTokens: row.input_tokens ?? 0,
    outputTokens: row.output_tokens ?? 0,
    cacheWriteTokens: row.cache_write_tokens ?? 0,
    cacheReadTokens: row.cache_read_tokens ?? 0,
    totalCostUsd: row.total_cost_usd ?? 0,
    sessionCount: row.session_count ?? 0,
  }
}

/**
 * The usage columns, aggregated over sessions. Used as a sub-select in several places; keeping one
 * copy means the "sum over sessions, never over sub-tickets" rule (SPEC §10) is stated once.
 */
export const USAGE_COLUMNS = `
  COALESCE(SUM(u.input_tokens), 0)       AS input_tokens,
  COALESCE(SUM(u.output_tokens), 0)      AS output_tokens,
  COALESCE(SUM(u.cache_write_tokens), 0) AS cache_write_tokens,
  COALESCE(SUM(u.cache_read_tokens), 0)  AS cache_read_tokens,
  COALESCE(SUM(u.total_cost_usd), 0)     AS total_cost_usd,
  COUNT(DISTINCT s.id)                   AS session_count
`

/** Session states that mean a session is live — removal is refused while one is (SPEC §7.4). */
export const LIVE_SESSION_STATES = "('running','awaiting_permission')"
