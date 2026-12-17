/**
 * Optional connector to Askbeam Cloud (`POST {endpoint}/api/ingest`).
 *
 * Off unless a reporting key (`abk_…`) is configured: without one nothing is queued and nothing leaves the site.
 * When on, it sends what the plugin already records, minus anything personal: for a crawler visit the bot, its
 * operator, the path (no query string), whether the IP was verified and the bot's User-Agent; for an AI referral the
 * assistant, the path and the referrer's origin. Never a visitor's IP, User-Agent, cookies or query string.
 *
 * Events are batched in memory and sent in the background, so the request that produced them never waits for
 * Askbeam Cloud. If the process exits before a flush, the queued events are lost; that is the price of never
 * touching the request path.
 */
import type { CrawlerHit } from './ingest.js'
import { UNKNOWN_PLATFORM, type ReferralEvent } from './referrals.js'
import { normalizePath } from './stats.js'

export const DEFAULT_CLOUD_ENDPOINT = 'https://api.askbeam.app'
/** The ingest API takes at most this many events per request. */
export const CLOUD_MAX_BATCH = 500
/** And at most 1 MB per body; stay under it with room for the envelope. */
const MAX_BODY_BYTES = 900_000

export interface CloudOptions {
  /** Reporting key from Askbeam Cloud (Settings → Reporting keys), `abk_…`. Nothing is sent unless it is set. */
  key?: string | null
  /** API base URL. Default `https://api.askbeam.app`. */
  endpoint?: string
  /** Seconds between flushes. Default 10. A full batch (500 events) is sent at once. */
  flushInterval?: number
  /** Events kept in memory while Askbeam Cloud is slow or down; the oldest are dropped beyond it. Default 5000. */
  maxQueue?: number
  /** Attempts per batch on 429, 5xx or network errors before it is dropped. Default 5. */
  maxAttempts?: number
  /** Request timeout in seconds. Default 10. */
  timeout?: number
  /** Called when a batch fails, is dropped or has rejected events. Default `console.warn`. Never throws into the app. */
  onError?: (error: Error) => void
  fetch?: typeof fetch
}

export interface CloudCrawlerVisit {
  type: 'crawler_visit'
  id: string
  at: string
  bot: string
  operator?: string
  path: string
  status?: number
  verified?: boolean
  userAgent?: string
}

export interface CloudReferral {
  type: 'ai_referral'
  id: string
  at: string
  source: string
  path: string
  referrer?: string
}

export type CloudEvent = CloudCrawlerVisit | CloudReferral

/** Two FNV-1a passes with different seeds: a 64-bit id that is the same for the same event wherever it is built. */
function stableHash(value: string): string {
  const pass = (seed: number) => {
    let h = seed
    for (let i = 0; i < value.length; i++) {
      h ^= value.charCodeAt(i)
      h = Math.imul(h, 0x01000193)
    }
    return (h >>> 0).toString(16).padStart(8, '0')
  }
  return pass(0x811c9dc5) + pass(0x050c5d1f)
}

function isoTime(value: string | Date | undefined): string {
  const t = value === undefined ? Date.now() : new Date(value).getTime()
  return new Date(Number.isNaN(t) ? Date.now() : t).toISOString()
}

/** Path without query string or fragment, so tokens in URLs never leave the site. */
function cloudPath(path: string): string {
  const p = normalizePath(path)
  return (p.startsWith('/') ? p : `/${p}`).slice(0, 2048)
}

const label = (value: string) => value.trim().slice(0, 64)

/**
 * A crawler visit as the ingest API expects it. The `id` is derived from the visit itself (time, bot, host, path), so a
 * retried batch, or the same visit reported by both the frontend and the CMS, is stored once.
 */
export function cloudCrawlerVisit(
  hit: Pick<CrawlerHit, 'botName' | 'platform' | 'path' | 'timestamp'> & Partial<Pick<CrawlerHit, 'host' | 'verification' | 'userAgent'>> & { status?: number },
): CloudCrawlerVisit {
  const at = isoTime(hit.timestamp)
  const path = cloudPath(hit.path)
  const event: CloudCrawlerVisit = {
    type: 'crawler_visit',
    id: `cv-${stableHash(['crawler_visit', at, hit.botName, (hit.host ?? '').toLowerCase(), path].join('|'))}`,
    at,
    bot: label(hit.botName) || 'unknown',
    path,
  }
  if (hit.platform?.trim()) event.operator = label(hit.platform)
  // Only a checked IP says anything; `unverifiable` means there was nothing to check against.
  if (hit.verification === 'verified') event.verified = true
  else if (hit.verification === 'spoofed') event.verified = false
  if (hit.userAgent) event.userAgent = hit.userAgent.slice(0, 512)
  if (hit.status !== undefined && Number.isInteger(hit.status) && hit.status >= 100 && hit.status <= 599) event.status = hit.status
  return event
}

/** Referrer platform (as in `AI_REFERRERS`) to the assistant name Askbeam Cloud groups by. */
const REFERRAL_SOURCES: Record<string, string> = {
  OpenAI: 'chatgpt',
  Perplexity: 'perplexity',
  Anthropic: 'claude',
  Google: 'gemini',
  Microsoft: 'copilot',
  DeepSeek: 'deepseek',
  ByteDance: 'doubao',
  Moonshot: 'kimi',
  Mistral: 'mistral',
  xAI: 'grok',
  Meta: 'meta-ai',
  'You.com': 'you',
  Poe: 'poe',
  Phind: 'phind',
  Yandex: 'alice',
  Sber: 'gigachat',
}

export function cloudReferralSource(platform: string): string {
  return REFERRAL_SOURCES[platform] ?? (label(platform.toLowerCase().replace(/[^a-z0-9.]+/g, '-').replace(/^-+|-+$/g, '')) || 'other')
}

/**
 * An AI referral as the ingest API expects it, or null for one that is not an AI visit (`unknown` platform). Only the
 * referrer's origin is sent, never its path or query.
 */
export function cloudReferral(event: Pick<ReferralEvent, 'timestamp' | 'platform' | 'source' | 'referrerHost' | 'path'> & { host?: string | null }): CloudReferral | null {
  if (!event.platform || event.platform === UNKNOWN_PLATFORM) return null
  const at = isoTime(event.timestamp)
  const path = cloudPath(event.path)
  const source = cloudReferralSource(event.platform)
  const out: CloudReferral = {
    type: 'ai_referral',
    id: `ar-${stableHash(['ai_referral', at, source, (event.host ?? '').toLowerCase(), path].join('|'))}`,
    at,
    source,
    path,
  }
  if (event.source === 'referrer' && /^[a-z0-9.-]+$/i.test(event.referrerHost ?? '')) out.referrer = `https://${event.referrerHost.toLowerCase()}/`
  return out
}

interface Pending {
  events: CloudEvent[]
  attempts: number
}

type Timer = ReturnType<typeof setTimeout>

function unref(timer: Timer): Timer {
  ;(timer as { unref?: () => void }).unref?.()
  return timer
}

function nextUtcMidnight(now: number): number {
  const d = new Date(now)
  return Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate() + 1)
}

export interface CloudReporterStats {
  queued: number
  sent: number
  accepted: number
  duplicates: number
  rejected: number
  dropped: number
  lastError: string | null
  /** Set when the key was refused (401/403): nothing more is sent until the process restarts with a new key. */
  disabled: boolean
}

/**
 * In-memory queue that sends events to Askbeam Cloud in batches. `add` is synchronous, never throws and never waits for
 * the network. One request is in flight at a time; 429 and 5xx are retried with exponential backoff (honouring
 * `Retry-After`), a batch is dropped after `maxAttempts`, a refused key stops the reporter, and the daily quota pauses it
 * until the next UTC day.
 */
export class CloudReporter {
  private queue: CloudEvent[] = []
  private retry: Pending | null = null
  private timer: Timer | null = null
  private timerAt = 0
  private inFlight: Promise<void> | null = null
  private notBefore = 0
  private pausedUntil = 0
  private idleWaiters: Array<{ after: number; resolve: () => void }> = []
  private completedRuns = 0
  private readonly url: string
  private readonly interval: number
  private readonly maxQueue: number
  private readonly maxAttempts: number
  private readonly timeout: number
  readonly stats: CloudReporterStats = { queued: 0, sent: 0, accepted: 0, duplicates: 0, rejected: 0, dropped: 0, lastError: null, disabled: false }

  constructor(private readonly options: CloudOptions & { key: string }) {
    this.url = `${(options.endpoint || DEFAULT_CLOUD_ENDPOINT).replace(/\/+$/, '')}/api/ingest`
    this.interval = Math.max(0, (options.flushInterval ?? 10) * 1000)
    this.maxQueue = Math.max(1, options.maxQueue ?? 5000)
    this.maxAttempts = Math.max(1, options.maxAttempts ?? 5)
    this.timeout = Math.max(1, options.timeout ?? 10) * 1000
  }

  /** Queues one event. Never blocks, never throws. */
  add(event: CloudEvent | null | undefined): void {
    if (!event || this.stats.disabled) return
    if (this.pausedUntil > Date.now()) {
      this.stats.dropped++
      return
    }
    this.queue.push(event)
    if (this.queue.length > this.maxQueue) {
      this.stats.dropped += this.queue.splice(0, this.queue.length - this.maxQueue).length
    }
    this.stats.queued = this.queue.length
    this.schedule(this.queue.length >= CLOUD_MAX_BATCH ? 0 : this.interval)
  }

  crawlerVisit(hit: Parameters<typeof cloudCrawlerVisit>[0]): void {
    try {
      this.add(cloudCrawlerVisit(hit))
    } catch {}
  }

  referral(event: Parameters<typeof cloudReferral>[0]): void {
    try {
      this.add(cloudReferral(event))
    } catch {}
  }

  /** Events waiting to be sent, including a batch waiting for its retry. */
  get pending(): number {
    return this.queue.length + (this.retry?.events.length ?? 0)
  }

  /**
   * Resolves once the events queued so far have had a send attempt (or nothing is queued, or the reporter is waiting
   * out a backoff). Never rejects. For serverless runtimes: pass it to `waitUntil` so the batch goes out before the
   * instance freezes; it waits at most one flush interval plus one request.
   */
  idle(): Promise<void> {
    if (this.isIdle()) return Promise.resolve()
    // A send already in flight does not carry events queued after it started: wait for the one after.
    const after = this.completedRuns + (this.inFlight ? 2 : 1)
    return new Promise((resolve) => this.idleWaiters.push({ after, resolve }))
  }

  /** Sends what is queued now, ignoring the flush interval (but not a backoff). */
  async flush(): Promise<void> {
    if (this.timer) {
      clearTimeout(this.timer)
      this.timer = null
    }
    await this.run()
  }

  /** Stops the timer and makes one last attempt to send what is queued. */
  async close(): Promise<void> {
    this.notBefore = 0
    await this.flush()
    if (this.timer) clearTimeout(this.timer)
    this.timer = null
    this.notifyIdle()
  }

  private isIdle(): boolean {
    if (this.inFlight) return false
    if (!this.pending) return true
    // Waiting out a backoff or the daily quota: nothing will happen soon, so do not hold a serverless instance.
    return this.notBefore > Date.now() || this.stats.disabled
  }

  private notifyIdle() {
    const idle = this.isIdle()
    const keep: typeof this.idleWaiters = []
    for (const w of this.idleWaiters) {
      if (idle || w.after <= this.completedRuns) w.resolve()
      else keep.push(w)
    }
    this.idleWaiters = keep
  }

  private schedule(delay: number) {
    if (this.stats.disabled || !this.pending) return
    const at = Math.max(Date.now() + delay, this.notBefore)
    if (this.timer && this.timerAt <= at) return
    if (this.timer) clearTimeout(this.timer)
    this.timerAt = at
    this.timer = unref(setTimeout(() => {
      this.timer = null
      void this.run()
    }, Math.max(0, at - Date.now())))
  }

  private run(): Promise<void> {
    if (this.inFlight) return this.inFlight
    if (this.stats.disabled || !this.pending || this.notBefore > Date.now()) {
      this.notifyIdle()
      return Promise.resolve()
    }
    this.inFlight = this.sendOne()
      .catch(() => {})
      .finally(() => {
        this.inFlight = null
        this.completedRuns++
        this.stats.queued = this.pending
        if (this.pending) this.schedule(this.queue.length >= CLOUD_MAX_BATCH || this.retry ? 0 : this.interval)
        this.notifyIdle()
      })
    return this.inFlight
  }

  private takeBatch(): Pending {
    if (this.retry) {
      const batch = this.retry
      this.retry = null
      return batch
    }
    const events: CloudEvent[] = []
    let bytes = 16
    while (events.length < CLOUD_MAX_BATCH && this.queue.length) {
      const size = JSON.stringify(this.queue[0]).length + 1
      if (events.length && bytes + size > MAX_BODY_BYTES) break
      events.push(this.queue.shift()!)
      bytes += size
    }
    return { events, attempts: 0 }
  }

  private report(message: string) {
    this.stats.lastError = message
    try {
      ;(this.options.onError ?? ((e: Error) => console.warn(e.message)))(new Error(`[askbeam] Askbeam Cloud: ${message}`))
    } catch {}
  }

  private backoff(batch: Pending, why: string, retryAfter: number | null) {
    batch.attempts++
    if (batch.attempts >= this.maxAttempts) {
      this.stats.dropped += batch.events.length
      this.report(`${why}; dropped ${batch.events.length} events after ${batch.attempts} attempts`)
      return
    }
    this.retry = batch
    const base = Math.min(1000 * 2 ** batch.attempts, 5 * 60_000)
    const wait = retryAfter !== null ? Math.min(retryAfter, 15 * 60_000) : base + Math.floor(Math.random() * base * 0.2)
    this.notBefore = Date.now() + wait
    this.stats.lastError = why
  }

  private async sendOne(): Promise<void> {
    const batch = this.takeBatch()
    if (!batch.events.length) return
    const doFetch = this.options.fetch ?? globalThis.fetch
    const controller = typeof AbortController === 'function' ? new AbortController() : null
    const timer = controller ? unref(setTimeout(() => controller.abort(), this.timeout)) : null
    let res: Response
    try {
      res = await doFetch(this.url, {
        method: 'POST',
        headers: { authorization: `Bearer ${this.options.key}`, 'content-type': 'application/json' },
        body: JSON.stringify({ events: batch.events }),
        signal: controller?.signal,
      })
    } catch (error) {
      this.backoff(batch, `network error (${error instanceof Error ? error.message : String(error)})`, null)
      return
    } finally {
      if (timer) clearTimeout(timer)
    }
    this.stats.sent++
    const body = (await res.json().catch(() => null)) as Record<string, unknown> | null

    if (res.ok) {
      this.notBefore = 0
      this.stats.lastError = null
      const accepted = Number(body?.accepted ?? 0)
      const duplicates = Number(body?.duplicates ?? 0)
      const rejected = Array.isArray(body?.rejected) ? (body!.rejected as Array<{ index?: number; error?: string }>) : []
      this.stats.accepted += accepted
      this.stats.duplicates += duplicates
      this.stats.rejected += rejected.length
      if (rejected.length) {
        const first = rejected[0]
        this.report(`${rejected.length} of ${batch.events.length} events rejected (first: #${first?.index} ${first?.error ?? ''})`.trim())
      }
      return
    }
    const code = typeof body?.code === 'string' ? body.code : ''
    if (res.status === 401 || res.status === 403) {
      this.stats.disabled = true
      this.stats.dropped += batch.events.length + this.queue.length
      this.queue = []
      this.report(`the reporting key was refused (${res.status}); reporting stopped. Check the key in Askbeam Cloud settings`)
      return
    }
    if (res.status === 429 && code === 'quota_ingest') {
      // The batch is refused whole and would be refused again today: drop it and pause until the next UTC day.
      this.stats.dropped += batch.events.length + this.queue.length
      this.queue = []
      this.pausedUntil = this.notBefore = nextUtcMidnight(Date.now())
      this.report(`daily event quota reached; dropped ${batch.events.length} events, paused until ${new Date(this.pausedUntil).toISOString()}`)
      return
    }
    if (res.status === 429 || res.status >= 500 || res.status === 408) {
      const header = res.headers.get('retry-after')
      const seconds = header !== null && /^\d+$/.test(header.trim()) ? Number(header) * 1000 : null
      this.backoff(batch, `HTTP ${res.status}${code ? ` ${code}` : ''}`, res.status === 429 ? (seconds ?? 60_000) : seconds)
      return
    }
    // Another 4xx (malformed batch, too large): retrying would not help.
    this.stats.dropped += batch.events.length
    this.report(`HTTP ${res.status}${code ? ` ${code}` : ''}; dropped ${batch.events.length} events`)
  }
}

/** A reporter for these options, or null when no key is set (the connector is off). */
export function createCloudReporter(options: CloudOptions | null | undefined): CloudReporter | null {
  const key = options?.key?.trim()
  if (!options || !key) return null
  return new CloudReporter({ ...options, key })
}

const shared = new Map<string, CloudReporter>()

/**
 * Like `createCloudReporter`, but one reporter per key and endpoint for the whole process, so adapters that read their
 * config on every request still share one queue.
 */
export function sharedCloudReporter(options: CloudOptions | null | undefined): CloudReporter | null {
  const key = options?.key?.trim()
  if (!options || !key) return null
  const id = `${key}|${options.endpoint || DEFAULT_CLOUD_ENDPOINT}`
  let reporter = shared.get(id)
  if (!reporter) {
    reporter = new CloudReporter({ ...options, key })
    shared.set(id, reporter)
  }
  return reporter
}

/** Throws on options that can never work, so a typo shows at startup rather than as silent data loss. */
export function validateCloudOptions(options: CloudOptions | null | undefined): void {
  if (!options) return
  if (options.key != null && typeof options.key !== 'string') throw new Error('[geo] `cloud.key` must be a string')
  if (options.key?.trim() && !options.key.trim().startsWith('abk_')) throw new Error('[geo] `cloud.key` must be an Askbeam Cloud reporting key (abk_…)')
  if (options.endpoint !== undefined) {
    let url: URL
    try {
      url = new URL(options.endpoint)
    } catch {
      throw new Error('[geo] `cloud.endpoint` must be an absolute URL')
    }
    if (url.protocol !== 'https:' && !/^(localhost|127\.0\.0\.1|\[::1\])$/.test(url.hostname)) {
      throw new Error('[geo] `cloud.endpoint` must use https (http only for localhost)')
    }
  }
  for (const k of ['flushInterval', 'maxQueue', 'maxAttempts', 'timeout'] as const) {
    const v = options[k]
    if (v !== undefined && !(typeof v === 'number' && Number.isFinite(v) && v >= 0)) throw new Error(`[geo] \`cloud.${k}\` must be a non-negative number`)
  }
}
