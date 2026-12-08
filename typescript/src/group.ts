// Go group.go: group commit.

/** Items of one call (Go maxPushBatch, maxFinishBatch: ARGV size, unpack limit). */
export const maxBatch = 256
/** Bytes of one call's values (Go maxGroupBytes); at least one value. */
export const maxGroupBytes = 4 << 20

interface Req<T> {
  v: T
  size: number
  resolve: (ok: boolean) => void
  reject: (error: unknown) => void
}

/**
 * Group commit (Go group): callers queue a value and wait. The caller that
 * finds the group idle runs its value at once, in its own tick (no timer);
 * values that come in while a call is in flight go together in the next,
 * up to maxBatch values and maxGroupBytes. One call in flight per group,
 * values in call order. kind splits a batch: only neighbours of one kind
 * share a call; kind null runs alone. run gives one ok per value; a run that
 * throws rejects every caller of its batch, and the group goes on with the next.
 */
export class Group<T> {
  private readonly run: (batch: T[]) => Promise<boolean[]>
  private readonly kind: (v: T) => string | null
  private readonly pending: Array<Req<T>> = []
  private busy = false

  constructor(run: (batch: T[]) => Promise<boolean[]>, kind: (v: T) => string | null = () => "") {
    this.run = run
    this.kind = kind
  }

  /** Queues v, of size bytes; resolves its ok once a run took it. */
  do(v: T, size: number): Promise<boolean> {
    return new Promise((resolve, reject) => {
      this.pending.push({ v, size, resolve, reject })
      if (this.busy) return
      this.busy = true
      void this.flush()
    })
  }

  private async flush(): Promise<void> {
    while (this.pending.length > 0) {
      const k = this.kind(this.pending[0]!.v)
      const max = k === null ? 1 : Math.min(this.pending.length, maxBatch)
      let n = 0
      let bytes = 0
      while (n < max && (n === 0 || (this.kind(this.pending[n]!.v) === k && bytes + this.pending[n]!.size <= maxGroupBytes))) {
        bytes += this.pending[n++]!.size
      }
      const batch = this.pending.splice(0, n)
      try {
        const ok = await this.run(batch.map((r) => r.v))
        batch.forEach((r, i) => r.resolve(ok[i] === true))
      } catch (error) {
        for (const r of batch) r.reject(error)
      }
    }
    this.busy = false
  }
}
