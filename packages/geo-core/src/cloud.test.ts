import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  CloudReporter,
  cloudCrawlerVisit,
  cloudReferral,
  createCloudReporter,
  sharedCloudReporter,
  validateCloudOptions,
  type CloudEvent,
  type CrawlerHit,
} from './index.js'

const HIT: CrawlerHit = {
  botId: 'gptbot',
  botName: 'GPTBot',
  platform: 'OpenAI',
  purpose: 'training',
  verification: 'verified',
  path: '/blog/a?token=secret#x',
  host: 'Site.test',
  method: 'GET',
  ip: '20.171.206.15',
  userAgent: 'Mozilla/5.0; compatible; GPTBot/1.2',
  referer: 'https://example.com/',
  timestamp: '2026-12-17T10:00:00.000Z',
}

type Reply = { status: number; body?: unknown; headers?: Record<string, string> }

function mockFetch(...replies: Array<Reply | Error>) {
  const queue = [...replies]
  const calls: Array<{ url: string; headers: Record<string, string>; events: CloudEvent[] }> = []
  const fn = vi.fn(async (url: string | URL, init: RequestInit) => {
    calls.push({ url: String(url), headers: init.headers as Record<string, string>, events: JSON.parse(init.body as string).events })
    const next = queue.length > 1 ? queue.shift()! : (queue[0] ?? { status: 200 })
    if (next instanceof Error) throw next
    const events = calls.at(-1)!.events
    const body = next.body ?? { accepted: events.length, duplicates: 0, rejected: [] }
    return new Response(JSON.stringify(body), { status: next.status, headers: next.headers })
  })
  return { fn, calls }
}

function reporter(fetch: ReturnType<typeof mockFetch>['fn'], extra: Partial<ConstructorParameters<typeof CloudReporter>[0]> = {}) {
  const onError = vi.fn()
  const r = new CloudReporter({ key: 'abk_test', fetch: fetch as never, onError, ...extra })
  return { r, onError }
}

describe('event mapping', () => {
  it('maps a crawler hit without its IP, referer or query string', () => {
    const event = cloudCrawlerVisit(HIT)
    expect(event).toEqual({
      type: 'crawler_visit',
      id: expect.stringMatching(/^cv-[0-9a-f]{16}$/),
      at: '2026-12-17T10:00:00.000Z',
      bot: 'GPTBot',
      operator: 'OpenAI',
      path: '/blog/a',
      verified: true,
      userAgent: HIT.userAgent,
    })
    expect(JSON.stringify(event)).not.toContain('20.171.206.15')
    expect(JSON.stringify(event)).not.toContain('secret')
  })

  it('sends verified only when the IP was actually checked', () => {
    expect(cloudCrawlerVisit({ ...HIT, verification: 'spoofed' }).verified).toBe(false)
    expect('verified' in cloudCrawlerVisit({ ...HIT, verification: 'unverifiable' })).toBe(false)
  })

  it('gives the same visit the same id wherever it is built, and different visits different ids', () => {
    const a = cloudCrawlerVisit(HIT)
    // What the frontend knows: no verification, path without query, host as in the URL.
    const b = cloudCrawlerVisit({ botName: 'GPTBot', platform: 'OpenAI', path: '/blog/a', host: 'site.test', timestamp: HIT.timestamp })
    expect(b.id).toBe(a.id)
    expect(cloudCrawlerVisit({ ...HIT, path: '/blog/b' }).id).not.toBe(a.id)
    expect(cloudCrawlerVisit({ ...HIT, timestamp: '2026-12-17T10:00:00.001Z' }).id).not.toBe(a.id)
    expect(cloudCrawlerVisit({ ...HIT, botName: 'ClaudeBot' }).id).not.toBe(a.id)
  })

  it('maps referrals to the assistant name and keeps only the referrer origin', () => {
    const event = cloudReferral({ timestamp: HIT.timestamp, platform: 'OpenAI', source: 'referrer', referrerHost: 'chatgpt.com', path: '/blog/a', host: 'site.test' })
    expect(event).toEqual({ type: 'ai_referral', id: expect.stringMatching(/^ar-/), at: HIT.timestamp, source: 'chatgpt', path: '/blog/a', referrer: 'https://chatgpt.com/' })
    const utm = cloudReferral({ timestamp: HIT.timestamp, platform: 'OpenAI', source: 'utm', referrerHost: 'chatgpt.com', path: '/a', host: null })
    expect(utm).not.toHaveProperty('referrer')
    expect(cloudReferral({ timestamp: HIT.timestamp, platform: 'Custom AI', source: 'referrer', referrerHost: 'ai.example', path: '/a' })?.source).toBe('custom-ai')
  })

  it('never sends unknown referrals', () => {
    expect(cloudReferral({ timestamp: HIT.timestamp, platform: 'unknown', source: 'referrer', referrerHost: 'example.com', path: '/a' })).toBeNull()
  })
})

describe('configuration', () => {
  it('is off without a key', () => {
    expect(createCloudReporter(undefined)).toBeNull()
    expect(createCloudReporter({})).toBeNull()
    expect(createCloudReporter({ key: '  ' })).toBeNull()
    expect(sharedCloudReporter({ key: '' })).toBeNull()
    expect(createCloudReporter({ key: 'abk_x' })).toBeInstanceOf(CloudReporter)
  })

  it('shares one queue per key and endpoint', () => {
    expect(sharedCloudReporter({ key: 'abk_shared' })).toBe(sharedCloudReporter({ key: 'abk_shared' }))
    expect(sharedCloudReporter({ key: 'abk_shared' })).not.toBe(sharedCloudReporter({ key: 'abk_shared', endpoint: 'https://eu.askbeam.test' }))
  })

  it('rejects options that cannot work', () => {
    expect(() => validateCloudOptions({ key: 'sk-123' })).toThrow(/abk_/)
    expect(() => validateCloudOptions({ key: 'abk_x', endpoint: 'http://api.example.com' })).toThrow(/https/)
    expect(() => validateCloudOptions({ key: 'abk_x', endpoint: 'nope' })).toThrow(/absolute/)
    expect(() => validateCloudOptions({ key: 'abk_x', flushInterval: -1 })).toThrow()
    expect(() => validateCloudOptions({ key: 'abk_x', endpoint: 'http://localhost:3000' })).not.toThrow()
    expect(() => validateCloudOptions(undefined)).not.toThrow()
  })
})

describe('CloudReporter', () => {
  beforeEach(() => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date('2026-12-17T12:00:00Z'))
  })
  afterEach(() => {
    vi.useRealTimers()
  })

  it('batches events and sends them after the flush interval, with the key as a bearer token', async () => {
    const { fn, calls } = mockFetch({ status: 200 })
    const { r } = reporter(fn, { endpoint: 'https://api.askbeam.test/', flushInterval: 10 })
    r.crawlerVisit(HIT)
    r.referral({ timestamp: HIT.timestamp, platform: 'Perplexity', source: 'referrer', referrerHost: 'www.perplexity.ai', path: '/b' })
    expect(fn).not.toHaveBeenCalled()
    await vi.advanceTimersByTimeAsync(9_999)
    expect(fn).not.toHaveBeenCalled()
    await vi.advanceTimersByTimeAsync(1)
    expect(fn).toHaveBeenCalledTimes(1)
    expect(calls[0]!.url).toBe('https://api.askbeam.test/api/ingest')
    expect(calls[0]!.headers.authorization).toBe('Bearer abk_test')
    expect(calls[0]!.events.map((e) => e.type)).toEqual(['crawler_visit', 'ai_referral'])
    expect(r.stats).toMatchObject({ accepted: 2, queued: 0, dropped: 0 })
  })

  it('add() returns at once and never throws, even when fetch throws synchronously', async () => {
    const fetch = vi.fn(() => {
      throw new Error('boom')
    })
    const { r, onError } = reporter(fetch as never, { maxAttempts: 1, flushInterval: 0 })
    expect(() => r.crawlerVisit(HIT)).not.toThrow()
    expect(() => r.add(null)).not.toThrow()
    await vi.runAllTimersAsync()
    expect(onError).toHaveBeenCalledOnce()
    expect(r.stats.dropped).toBe(1)
  })

  it('sends a full batch of 500 at once and splits larger queues', async () => {
    const { fn, calls } = mockFetch({ status: 200 })
    const { r } = reporter(fn, { flushInterval: 60 })
    for (let i = 0; i < 1200; i++) r.crawlerVisit({ ...HIT, path: `/p/${i}` })
    await vi.advanceTimersByTimeAsync(10)
    expect(calls.map((c) => c.events.length)).toEqual([500, 500])
    await vi.advanceTimersByTimeAsync(59_000)
    expect(calls).toHaveLength(2)
    await vi.advanceTimersByTimeAsync(1_000)
    expect(calls.map((c) => c.events.length)).toEqual([500, 500, 200])
    expect(new Set(calls.flatMap((c) => c.events.map((e) => e.id))).size).toBe(1200)
  })

  it('keeps each body under 1 MB', async () => {
    const { fn, calls } = mockFetch({ status: 200 })
    const { r } = reporter(fn, { flushInterval: 0 })
    for (let i = 0; i < 500; i++) r.crawlerVisit({ ...HIT, path: `/${'x'.repeat(2000)}/${i}`, userAgent: 'u'.repeat(600) })
    await vi.runAllTimersAsync()
    expect(calls.length).toBeGreaterThan(1)
    for (const c of calls) expect(JSON.stringify({ events: c.events }).length).toBeLessThan(1_000_000)
    expect(calls.reduce((n, c) => n + c.events.length, 0)).toBe(500)
  })

  it('backs off on 5xx and network errors, then retries the same batch with the same ids', async () => {
    const { fn, calls } = mockFetch({ status: 503 }, new Error('ECONNRESET'), { status: 200 })
    const { r, onError } = reporter(fn, { flushInterval: 0 })
    r.crawlerVisit(HIT)
    await vi.advanceTimersByTimeAsync(0)
    expect(fn).toHaveBeenCalledTimes(1)
    await vi.advanceTimersByTimeAsync(1_000)
    expect(fn).toHaveBeenCalledTimes(1) // first backoff is 2 s (+ jitter)
    await vi.advanceTimersByTimeAsync(1_500)
    expect(fn).toHaveBeenCalledTimes(2)
    await vi.advanceTimersByTimeAsync(5_000)
    expect(fn).toHaveBeenCalledTimes(3)
    expect(calls[2]!.events[0]!.id).toBe(calls[0]!.events[0]!.id)
    expect(r.stats).toMatchObject({ accepted: 1, dropped: 0, lastError: null })
    expect(onError).not.toHaveBeenCalled()
  })

  it('honours Retry-After on 429 rate_limited', async () => {
    const { fn } = mockFetch({ status: 429, body: { code: 'rate_limited' }, headers: { 'retry-after': '30' } }, { status: 200 })
    const { r } = reporter(fn, { flushInterval: 0 })
    r.crawlerVisit(HIT)
    await vi.advanceTimersByTimeAsync(0)
    await vi.advanceTimersByTimeAsync(29_000)
    expect(fn).toHaveBeenCalledTimes(1)
    await vi.advanceTimersByTimeAsync(1_000)
    expect(fn).toHaveBeenCalledTimes(2)
    expect(r.stats.accepted).toBe(1)
  })

  it('drops a batch after maxAttempts failures', async () => {
    const { fn } = mockFetch({ status: 500 })
    const { r, onError } = reporter(fn, { flushInterval: 0, maxAttempts: 3 })
    r.crawlerVisit(HIT)
    await vi.runAllTimersAsync()
    expect(fn).toHaveBeenCalledTimes(3)
    expect(r.stats.dropped).toBe(1)
    expect(r.pending).toBe(0)
    expect(onError).toHaveBeenCalledOnce()
    expect(onError.mock.calls[0]![0].message).toMatch(/dropped 1 events after 3 attempts/)
  })

  it('stops for good when the key is refused', async () => {
    const { fn } = mockFetch({ status: 401, body: { message: 'a valid ingest key is required' } })
    const { r, onError } = reporter(fn, { flushInterval: 0 })
    r.crawlerVisit(HIT)
    await vi.runAllTimersAsync()
    r.crawlerVisit(HIT)
    await vi.runAllTimersAsync()
    expect(fn).toHaveBeenCalledTimes(1)
    expect(r.stats.disabled).toBe(true)
    expect(onError.mock.calls[0]![0].message).toMatch(/key was refused/)
  })

  it('pauses until the next UTC day when the daily quota is reached', async () => {
    const { fn } = mockFetch({ status: 429, body: { code: 'quota_ingest' } }, { status: 200 })
    const { r, onError } = reporter(fn, { flushInterval: 0 })
    r.crawlerVisit(HIT)
    await vi.advanceTimersByTimeAsync(0)
    expect(onError.mock.calls[0]![0].message).toMatch(/daily event quota/)
    r.crawlerVisit({ ...HIT, path: '/later-today' })
    await vi.advanceTimersByTimeAsync(11 * 3600_000)
    expect(fn).toHaveBeenCalledTimes(1)
    expect(r.stats.dropped).toBe(2)
    vi.setSystemTime(new Date('2026-12-18T00:00:01Z'))
    r.crawlerVisit({ ...HIT, path: '/tomorrow' })
    await vi.runAllTimersAsync()
    expect(fn).toHaveBeenCalledTimes(2)
  })

  it('drops a batch the API refuses as malformed instead of retrying it', async () => {
    const { fn } = mockFetch({ status: 400, body: { code: 'invalid' } })
    const { r, onError } = reporter(fn, { flushInterval: 0 })
    r.crawlerVisit(HIT)
    await vi.runAllTimersAsync()
    expect(fn).toHaveBeenCalledTimes(1)
    expect(r.stats.dropped).toBe(1)
    expect(onError).toHaveBeenCalledOnce()
  })

  it('reports rejected events without retrying them', async () => {
    const { fn } = mockFetch({ status: 200, body: { accepted: 1, duplicates: 0, rejected: [{ index: 1, error: 'at: too old' }] } })
    const { r, onError } = reporter(fn, { flushInterval: 0 })
    r.crawlerVisit(HIT)
    r.crawlerVisit({ ...HIT, path: '/b' })
    await vi.runAllTimersAsync()
    expect(fn).toHaveBeenCalledTimes(1)
    expect(r.stats).toMatchObject({ accepted: 1, rejected: 1 })
    expect(onError.mock.calls[0]![0].message).toMatch(/1 of 2 events rejected .*too old/)
  })

  it('caps the queue while the API is unreachable, dropping the oldest', async () => {
    const { fn } = mockFetch(new Error('down'))
    const { r } = reporter(fn, { flushInterval: 0, maxQueue: 10, maxAttempts: 100 })
    for (let i = 0; i < 25; i++) r.crawlerVisit({ ...HIT, path: `/p/${i}` })
    expect(r.pending).toBeLessThanOrEqual(10)
    expect(r.stats.dropped).toBe(15)
  })

  it('idle() resolves after the queued events were sent, and at once while backing off', async () => {
    const { fn } = mockFetch({ status: 200 })
    const { r } = reporter(fn, { flushInterval: 2 })
    await expect(r.idle()).resolves.toBeUndefined()
    r.crawlerVisit(HIT)
    let done = false
    void r.idle().then(() => (done = true))
    await vi.advanceTimersByTimeAsync(1_000)
    expect(done).toBe(false)
    await vi.advanceTimersByTimeAsync(1_000)
    expect(done).toBe(true)
    expect(fn).toHaveBeenCalledTimes(1)

    const failing = reporter(mockFetch({ status: 503 }).fn, { flushInterval: 0 }).r
    failing.crawlerVisit(HIT)
    await vi.advanceTimersByTimeAsync(0)
    await expect(failing.idle()).resolves.toBeUndefined()
  })

  it('close() sends what is queued without waiting for the interval', async () => {
    const { fn } = mockFetch({ status: 200 })
    const { r } = reporter(fn, { flushInterval: 600 })
    r.crawlerVisit(HIT)
    await r.close()
    expect(fn).toHaveBeenCalledTimes(1)
  })
})
