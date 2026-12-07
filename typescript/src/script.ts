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

/** SCRIPT LOADs every script in one pipelined write (RedisQueues: at connect and each reconnect). */
export async function loadScripts(client: Client): Promise<void> {
  await Promise.all(Object.values(scripts).map((text) => client.sendCommand(["SCRIPT", "LOAD", text])))
}

/**
 * Runs Go script `name` (scripts.gen.ts): EVALSHA, then EVAL on NOSCRIPT
 * (script cache flushed by a restart, failover or SCRIPT FLUSH).
 * Redis and I/O errors reject.
 * ponytail: loadScripts at connect and on each reconnect keeps NOSCRIPT off
 * the normal path. Ceiling: a flush while calls are in flight, or calls held
 * in the offline queue across a restart (sent before the reload), still get
 * NOSCRIPT; their EVAL resend goes after later calls of the connection, so
 * two calls of one caller can reach Redis out of order.
 */
export async function run(
  client: Client,
  name: ScriptName,
  keys: readonly string[],
  args: readonly Arg[],
  options?: { timeout?: number; rejectInFlight?: boolean; abortSignal?: AbortSignal },
): Promise<unknown> {
  const tail = [String(keys.length), ...keys, ...args.map(String)]
  try {
    return await client.sendCommand(["EVALSHA", sha(name), ...tail], options)
  } catch (error) {
    if (!(error instanceof Error) || !error.message.startsWith("NOSCRIPT")) throw error
    return client.sendCommand(["EVAL", scripts[name], ...tail], options)
  }
}

/** Runs cmds in one MULTI; resolves their replies. signal rejects it while unsent. */
export function multi(client: Client, cmds: readonly string[][], signal?: AbortSignal): Promise<unknown[]> {
  const m = (signal ? client.withAbortSignal(signal) : client).multi()
  for (const c of cmds) m.addCommand(c)
  return m.exec() as Promise<unknown[]>
}

/** An error sink: RedisQueues `onError`. */
export type Report = (error: unknown) => void
