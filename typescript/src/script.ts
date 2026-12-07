import { createHash } from "node:crypto"
import type { RedisClientType } from "@redis/client"
import { scripts, type ScriptName } from "./scripts.gen.ts"

/** Any node-redis client: modules, functions, scripts, RESP and type mapping are not used here. */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export type Client = RedisClientType<any, any, any, any, any>

/** A script argument: numbers go as their shortest decimal text, as go-redis writes them. */
export type Arg = string | number

const shas = new Map<ScriptName, string>()

function sha(name: ScriptName): string {
  let s = shas.get(name)
  if (s === undefined) {
    s = createHash("sha1").update(scripts[name]).digest("hex")
    shas.set(name, s)
  }
  return s
}

/**
 * Runs Go script `name` (scripts.gen.ts): EVALSHA, then EVAL on NOSCRIPT
 * (script cache flushed by a restart, failover or SCRIPT FLUSH).
 * Redis and I/O errors reject.
 */
export async function run(
  client: Client,
  name: ScriptName,
  keys: readonly string[],
  args: readonly Arg[],
  options?: { timeout?: number; rejectInFlight?: boolean },
): Promise<unknown> {
  const tail = [String(keys.length), ...keys, ...args.map(String)]
  try {
    return await client.sendCommand(["EVALSHA", sha(name), ...tail], options)
  } catch (error) {
    if (!(error instanceof Error) || !error.message.startsWith("NOSCRIPT")) throw error
    return client.sendCommand(["EVAL", scripts[name], ...tail], options)
  }
}

/** The one error sink of background work (sweep, nudge, wake, subscribe). */
export function report(error: unknown): void {
  // ponytail: console only; an error stream option on RedisQueues when someone needs it
  console.error("redisq:", error)
}
