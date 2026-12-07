import type { JobError, JobRecord, JobState } from "@goptics/varmq"

// Job listing (Go inspect.go, spec 7.2): jobs script rows and Job Records as
// the core JobRecord, payload and result decoded.

export type Json = Record<string, unknown>
export const isObject = (v: unknown): v is Json => typeof v === "object" && v !== null && !Array.isArray(v)

/** s parses as JSON (JSON.parse). */
export function validJSON(s: string): boolean {
  try {
    JSON.parse(s)
    return true
  } catch {
    return false
  }
}
const time = (v: unknown): number => (Number.isSafeInteger(v) && (v as number) > 0 ? (v as number) : 0)

/**
 * Go unwrap: an envelope's data and enqueued_at (an object with status and
 * data, spec 3); anything else is the payload itself.
 */
function unwrap(item: unknown): { payload: unknown; enqueuedAt: number } {
  if (isObject(item) && "status" in item && "data" in item) return { payload: item.data, enqueuedAt: time(item.enqueued_at) }
  return { payload: item, enqueuedAt: 0 }
}

/** unwrap of a stored item: JSON decoded, else the text as a JSON string. */
function unwrapRaw(item: string): { payload: unknown; enqueuedAt: number } {
  try {
    return unwrap(JSON.parse(item))
  } catch {
    return { payload: item, enqueuedAt: 0 }
  }
}

function job(id: string, state: JobState, item: { payload: unknown; enqueuedAt: number }, startedAt: number, finishedAt: number, attempts: number): JobRecord {
  const j: JobRecord = { id, state, payload: item.payload, attempts }
  if (item.enqueuedAt > 0) j.enqueuedAt = item.enqueuedAt
  if (startedAt > 0) j.startedAt = startedAt
  if (finishedAt > 0) j.finishedAt = finishedAt
  return j
}

/** A jobs script row of a pending or processing page: {job ID, item, started ms (0 unknown), attempts}. */
export function rowJob(row: unknown, state: JobState): JobRecord {
  const [id, item, started, attempts] = row as [string, string, number, number]
  return job(id, state, unwrapRaw(item), started, 0, attempts)
}

/** A string field as Go json.Unmarshal reads it: absent or null "", another type undefined (the record fails). */
const str = (v: unknown): string | undefined => (v == null ? "" : typeof v === "string" ? v : undefined)

/**
 * A Job Record (spec 4); null when it doesn't parse (Go skips it): not JSON,
 * not an object, id or state not a string. An id or state absent or null
 * is "", as Go's zero value.
 */
export function recordJob(rec: string): JobRecord | null {
  let r: unknown
  try {
    r = JSON.parse(rec)
  } catch {
    return null
  }
  if (r === null) r = {} // Go: null decodes to the zero record
  if (!isObject(r)) return null
  const id = str(r.id)
  const state = str(r.state)
  if (id === undefined || state === undefined) return null
  const attempts = Number.isSafeInteger(r.attempts) ? (r.attempts as number) : 0
  // state as stored: a reader shows a state it does not know (spec 7)
  const j = job(id, state as JobState, unwrap(r.item === undefined ? "" : r.item), time(r.started_at), time(r.finished_at), attempts) // absent item: Go ""
  if (Array.isArray(r.errors) && r.errors.length > 0) j.errors = r.errors as JobError[]
  if ("result" in r) {
    j.result = r.result
    // ponytail: size of the re-encoded value; the stored bytes are not cut out of the record
    j.resultSize = Buffer.byteLength(JSON.stringify(r.result))
  }
  return j
}
