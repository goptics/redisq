// Runs a command with REDIS_URL set: as given, else a throwaway redis:7.4
// container (127.0.0.1, random port), removed when the command exits.
import { execFileSync, spawnSync } from "node:child_process"

const [cmd, ...args] = process.argv.slice(2)
let id = ""
if (!process.env.REDIS_URL) {
  id = execFileSync("docker", ["run", "-d", "--rm", "-p", "127.0.0.1::6379", "redis:7.4"], { encoding: "utf8" }).trim()
  const port = execFileSync("docker", ["port", id, "6379"], { encoding: "utf8" }).trim().split("\n")[0].split(":").pop()
  process.env.REDIS_URL = `redis://127.0.0.1:${port}`
  for (let i = 0; i < 50; i++) {
    const ping = spawnSync("docker", ["exec", id, "redis-cli", "ping"], { encoding: "utf8" })
    if (ping.stdout.trim() === "PONG") break
    await new Promise((r) => setTimeout(r, 100))
  }
}
const res = spawnSync(cmd, args, { stdio: "inherit", shell: process.platform === "win32" })
if (id) spawnSync("docker", ["rm", "-f", id], { stdio: "ignore" })
process.exit(res.status ?? 1)
