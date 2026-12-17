# Askbeam Cloud connector (optional)

[Askbeam Cloud](https://askbeam.app) is the hosted service that checks whether AI assistants mention your brand. Its
**Reported** page can also show the crawler visits and AI referrals your site records. The connector that sends them
is built into `@askbeam/core` and is **off unless you set a reporting key**: without one nothing is queued and nothing
leaves your site. Everything else in Askbeam works the same with or without it.

## Turn it on

Create a key in Askbeam Cloud under **Settings → Reporting keys** (`abk_…`, shown once). Keep it on the server, like
the shared secret.

```ts
// Payload: payload.config.ts
geoPlugin({
  secret: process.env.GEO_SECRET,
  cloud: { key: process.env.ASKBEAM_CLOUD_KEY },
})

// Strapi: config/plugins.ts
geo: { enabled: true, config: { secret: env('GEO_SECRET'), cloud: { key: env('ASKBEAM_CLOUD_KEY') } } }
```

The CMS sends what it stores, after its own checks: crawler hits after the User-Agent is re-classified and the IP is
verified, AI referrals after the rate limit and duplicate filter (so referrals are sent only when `referrals` is on).
The CMS logs one line at startup when the connector is on.

### From the frontend instead

`@askbeam/next` (`withGeo`, `geoFetchHandler`) takes the same option. Use it when the frontend should report directly:

```ts
export const proxy = withGeo({
  endpoint: process.env.GEO_INGEST_URL!,
  secret: process.env.GEO_SECRET,
  cloud: { key: process.env.ASKBEAM_CLOUD_KEY },
})
```

It sends crawler visits, and AI referrals only when `referrals` is configured and its `consent` check passed. The
batch is sent inside `waitUntil`, never in the response path, and `flushInterval` defaults to 2 seconds there, so a
serverless instance is not kept alive for long. The frontend cannot verify crawler IPs, so its visits carry no
`verified` flag: **prefer the CMS** when you can. If the key is set on both sides, each visit gets the same id on both
and Askbeam Cloud stores it once (whichever arrives first wins).

## Options

| Option | Default | |
| --- | --- | --- |
| `key` | none (off) | Reporting key `abk_…`. Checked at startup. |
| `endpoint` | `https://api.askbeam.app` | API base URL; must be `https` (`http` only for localhost). |
| `flushInterval` | 10 s (2 s in `@askbeam/next`) | Seconds between sends. A full batch of 500 is sent at once. |
| `maxQueue` | 5000 | Events kept in memory while the API is slow or down; the oldest are dropped beyond it. |
| `maxAttempts` | 5 | Tries per batch on 429, 5xx or network errors before the batch is dropped. |
| `timeout` | 10 s | Per request. |
| `onError` | `console.warn` | Called with an `Error` when a batch is dropped or events are rejected. |
| `fetch` | global `fetch` | For tests or a proxy-aware client. |

## What is sent

`POST {endpoint}/api/ingest` with `Authorization: Bearer abk_…` and `{ "events": [...] }`:

| Event | Fields |
| --- | --- |
| `crawler_visit` | `id`, `at`, `bot` (e.g. `GPTBot`), `operator` (e.g. `OpenAI`), `path`, `verified` (only when the IP was checked: `true` verified, `false` spoofed), `userAgent` (the bot's, at most 512 characters) |
| `ai_referral` | `id`, `at`, `source` (e.g. `chatgpt`, `perplexity`, `claude`, `gemini`), `path`, `referrer` (the assistant's origin only, e.g. `https://chatgpt.com/`; left out for `utm_source` matches) |

Never sent: visitor IPs, visitor User-Agents, cookies, query strings or fragments of the path, full referrer URLs,
the crawler's referer, and referrals whose platform is `unknown`. Paths are cut at `?` and `#`.

`id` is a hash of the event itself (type, time, bot or source, site host, path), so a retried batch is stored once.

## Delivery

- Events are queued in memory and `add` returns at once; a request never waits for Askbeam Cloud.
- One request is in flight at a time, with at most 500 events and under 1 MB.
- `429 rate_limited`, `5xx` and network errors: the same batch is retried with exponential backoff (2 s, 4 s, 8 s …,
  at most 5 minutes; `Retry-After` is honoured, 60 s when a 429 has none) and dropped after `maxAttempts`.
- `429 quota_ingest` (the project's daily allowance): the batch and the queue are dropped and nothing is queued until
  the next UTC day, since the API would refuse it again.
- `401` / `403` (key revoked or wrong): reporting stops until the process restarts with a new key.
- Other `4xx`: the batch is dropped. Events the API rejects one by one (in `rejected`) are reported to `onError`.
- If the process exits, queued events are lost. Strapi sends what is queued in its `destroy` hook.
