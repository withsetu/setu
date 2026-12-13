import { Hono } from 'hono'
import type { Context } from 'hono'
import { createMiddleware } from 'hono/factory'
import { bodyLimit } from 'hono/body-limit'
import { z } from 'zod'
import {
  createAuthz,
  DEFAULT_ROLES,
  SUBMISSIONS_PAGE_DEFAULT,
  SUBMISSIONS_PAGE_MAX
} from '@setu/core'
import type {
  Action,
  Actor,
  SubmissionService,
  SubmissionPort,
  SubmissionFilter,
  SubmissionInput
} from '@setu/core'
import { authMiddleware } from './auth/middleware'
import { apiOnError } from './errors'
import type { ResolveActor } from './auth/resolve-actor'
import { createWindowLimiter } from './rate-limit'
import {
  resolveClientIp,
  UNRESOLVED_IP_KEY,
  type ProxyTrust
} from './client-ip'

const authz = createAuthz(DEFAULT_ROLES)

/** Max bytes for a public form submission — one submission is small; this is a DoS ceiling on the
 *  unauthenticated, any-origin submit route (also bounds the ReDoS-prone email input, #340). */
const FORM_SUBMIT_MAX_BYTES = 1 * 1024 * 1024

/**
 * #935 — per-VALUE caps on the unauthenticated submit route.
 *
 * `FORM_SUBMIT_MAX_BYTES` bounds the request; it bounds nothing inside it. Two values escape
 * downstream in ways a whole-body cap cannot reach:
 *
 * - `formLabel` (and `formId`, its fallback) is what the shipped `New submission: {{form_label}}`
 *   subject renders, i.e. an anonymous submitter chose the Subject line of a message the
 *   operator's mail client shows as coming from the site's own from-address. Core now caps the
 *   RENDERED subject too (`capSubject` in packages/core/src/email/template-registry.ts) — that is
 *   the floor under every consumer; this is the boundary check that keeps the oversized value out
 *   of the STORED submission in the first place.
 * - each `fields` entry becomes a row in that email, so with only a 1 MiB whole-body cap a single
 *   submission could carry ~100k rows (the minimum viable JSON for one uniquely-keyed field is
 *   about 9-10 bytes).
 * - `source.url` is not rendered into the email, but it IS persisted verbatim, so the same
 *   whole-body cap was also its only storage bound. 2,000 characters is the de-facto browser URL
 *   limit.
 *
 * What is NOT capped here, and why — stated rather than implied, because "every value is bounded"
 * would be false:
 *
 * - `honeypot` and `captchaToken` come from the same body but are neither stored nor rendered: the
 *   honeypot is only tested for emptiness and the token is handed to the captcha adapter. The
 *   whole-body cap is the right and only bound for them.
 * - `source.referrer` and `source.userAgent` ARE persisted, but they come from request HEADERS
 *   (`referer` / `user-agent`), not the body, so this function never sees them. Their bound is the
 *   server's header limit — 16,384 bytes on Node by default (`http.maxHeaderSize`, verified on the
 *   Node 22 this repo pins), and a platform-imposed limit on the edge topology. That is a real
 *   bound, just not one applied here.
 *
 * 200 characters is far past any real form id or label (the admin UI shows them in a column);
 * 10,000 is far past a contact-form message and still well inside the body cap; 100 fields is far
 * past any form a person fills in. Over-cap → 400 `invalid`, the same answer the route already
 * gives every other malformed body, rather than a silent truncation that would store something
 * the visitor did not send. Pinned by apps/api/test/forms.test.ts ("per-value caps on the public
 * submit route (#935)").
 *
 * Deliberately NOT applied to the authenticated admin CRUD route below: the threat is the
 * anonymous actor, and refusing a maintainer's re-import of a long legitimate submission would be
 * a regression bought for nothing. That route keeps its own 1 MiB body cap. That exemption is a
 * fact about the code only because a test drives the SAME oversized bodies at BOTH routes and
 * asserts opposite answers — apps/api/test/forms.test.ts, "the #935 caps bind the public route
 * ONLY (#932 review F1)". It is named here because this sentence was briefly false: #932's first
 * pass shared one capped `fields` schema between the routes, and with every cap test driving the
 * public route only, nothing failed.
 */
export const FORM_VALUE_MAX = 200
export const FORM_FIELD_VALUE_MAX = 10_000
export const FORM_FIELD_MAX_COUNT = 100
export const FORM_SOURCE_URL_MAX = 2_000

/** Max bytes for an authenticated admin CRUD body (#629). These routes were the last unbounded
 *  `c.req.json()` calls in this factory: authentication narrows who can abuse them, it does not
 *  bound what they can send, so one session could still buffer an arbitrary body into memory.
 *  A submission write and an id-list mutation are both small; 1 MiB matches the public cap. */
const FORM_ADMIN_MAX_BYTES = 1 * 1024 * 1024

/** #918: the per-client bound on the unauthenticated submit route. 5 per minute is far above any
 *  human filling in a contact form (including a couple of validation retries) and far below what
 *  makes an open mail relay interesting. Overridable per deployment via
 *  SETU_FORMS_SUBMIT_MAX_PER_WINDOW / SETU_FORMS_SUBMIT_WINDOW_MS (server.ts).
 *
 *  `maxKeys` matters as much as the numbers: the key is a client address, so without a cap the
 *  limiter's own Map would be the DoS — see createWindowLimiter's note. 10k live buckets measures
 *  at ~1.6 MiB retained when every one is full (10k IPv4-shaped keys × 5 timestamps, heap delta
 *  under --expose-gc), and is orders of magnitude more distinct sources than a real site sees in
 *  a minute. An earlier version of this comment guessed "a few hundred KiB" without measuring. */
export const DEFAULT_SUBMIT_RATE = {
  max: 5,
  windowMs: 60_000,
  maxKeys: 10_000
} as const

/** #918 review F2: the operator-facing line for the first refusal in a window.
 *
 *  Deliberately shaped around what this module can actually KNOW. It cannot tell a genuine
 *  single-client flood from the zero-config proxy collapse (both look like one busy address), so
 *  it reports the refusal and — only when no proxy is declared — names the collapse as the thing
 *  to rule out. Never claims which one happened. The client address is included because an
 *  operator debugging their own 429s needs it and it is already in every access log; it is an
 *  address, not form PII. Pinned by apps/api/test/forms.test.ts ("reports the first refusal in a
 *  window"). */
function refusalMessage(
  resolved: string | undefined,
  trust: ProxyTrust,
  rate: { max: number; windowMs: number }
): string {
  const who =
    resolved === undefined
      ? 'a caller whose address this topology does not expose (all such callers share ONE bucket)'
      : `client ${resolved}`
  const bound = `${rate.max} per ${Math.round(rate.windowMs / 1000)}s`
  const hint =
    trust.proxies.length === 0
      ? ' If this server sits behind a reverse proxy or CDN, note that SETU_TRUSTED_PROXIES is ' +
        'unset, so every visitor is being keyed on the proxy address — i.e. the whole internet ' +
        'shares one bucket and legitimate visitors will be refused. Set SETU_TRUSTED_PROXIES to ' +
        'the proxy address to key on real visitors.'
      : ''
  return (
    `submit rate limit refused ${who} (bound: ${bound}). Further refusals in this window are ` +
    `not logged.${hint}`
  )
}

/** Cap an admin JSON body before `c.req.json()` parses it. */
const adminBodyLimit = () =>
  bodyLimit({
    maxSize: FORM_ADMIN_MAX_BYTES,
    onError: (c) => c.json({ error: 'too_large' }, 413)
  })

/**
 * #932 — the boundary schemas. Every body this factory reads is parsed by one of them; nothing
 * downstream sees an unnarrowed `any`.
 *
 * These REPLACE a pair of hand-rolled narrowing helpers (`asRecord` / `isStringArray`) that had
 * stood in for Zod since #267, deferred on the recorded grounds that "apps/api has no zod
 * dependency yet" — which stopped being true when `apps/api/package.json` gained `zod` and
 * `capabilities.ts` started using it, leaving a comment that told the next reader not to bother
 * checking (CLAUDE.md §4 #21). docs/security-standards.md's "new input → Zod" applies here more
 * than anywhere else in the app: `POST /forms/submit` is unauthenticated and any-origin.
 *
 * This is a refactor of the CHECK, not of the POLICY. The four things below are behaviour the
 * previous code got right and the schemas reproduce deliberately, each pinned by
 * apps/api/test/forms.test.ts:
 *
 * - **Non-string field values are coerced to `''`, not refused** ("coerces non-string field values
 *   to empty strings"). A checkbox group that posts a number is a real browser form, not an attack.
 * - **A non-string `formLabel` / `honeypot` / `source` is DROPPED, not refused** ("still keeps a
 *   non-string formLabel/honeypot/source out of the way"). Only its absence is load-bearing.
 * - **The #935 caps still refuse with 400** ("per-value caps on the public submit route"), and they
 *   are still INCLUSIVE at the boundary value.
 * - **The response envelopes are unchanged** — `{ ok: false, error: 'invalid' }` on the public
 *   route, `{ error: 'invalid' }` on admin. Zod's field-level detail would be safe to return per
 *   docs/security-standards.md, but the embed widget parses these bodies, so changing the shape is
 *   its own decision and not part of #932.
 *
 * Three things the narrowing got WRONG, which the schemas fix (all three kill-shot marked in
 * apps/api/test/forms.test.ts, "Zod at the forms boundary (#932)"):
 *
 * 1. `c.req.json()` was awaited OUTSIDE any guard, so a body that is not JSON threw into
 *    `apiOnError` and an anonymous caller got a 500 `internal_error` (plus a correlation-id error
 *    log per request) for their own malformed input. {@link parseBody} answers 400.
 * 2. `typeof [] === 'object'`, so an ARRAY passed as `fields` was accepted and stored with invented
 *    numeric field names. A record schema refuses it.
 * 3. The admin write cast `body['source']` to `SubmissionInput['source']` unchecked, storing
 *    unknown keys and non-string values — a row that contradicts its own type.
 */

/** A body value this route USES only when it is a string, and bounds when it is: a non-string is
 *  dropped (see the docblock above), an over-cap string is a 400. `.catch()` cannot express this —
 *  it would swallow the cap violation into `undefined` too, silently accepting what #935 refuses. */
const optionalCapped = (max: number) =>
  z
    .unknown()
    .transform((v): string | undefined =>
      typeof v === 'string' ? v : undefined
    )
    .refine((v) => v === undefined || v.length <= max, {
      message: 'too_long'
    })
    // zod 4 refuses an absent key whose pipe can output `undefined` unless the schema is marked
    // optional; zod 3 let it through. `.optional()` keeps the old absent-key behaviour.
    .optional()

/** Same drop-rather-than-refuse rule, with no length bound — for values the whole-body cap is the
 *  right and only bound for (`honeypot`; see the #935 docblock above). */
const optionalString = z
  .unknown()
  .transform((v): string | undefined => (typeof v === 'string' ? v : undefined))
  .optional()

/** The SHAPE both routes agree on: a real record, so an array is refused (#932). */
const fieldsRecord = z.record(z.string(), z.unknown())

/** The coercion both routes agree on: a non-string field value becomes `''` rather than an error
 *  (a checkbox group that posts a number is a real browser form, not an attack). */
const coerceFieldValues = (
  f: Record<string, unknown>
): Record<string, string> =>
  Object.fromEntries(
    Object.entries(f).map(([k, v]) => [k, typeof v === 'string' ? v : ''])
  )

/**
 * `fields` for the ANONYMOUS submit route: the shared shape and coercion, PLUS the #935 caps.
 *
 * Kept separate from {@link adminFieldsSchema} on purpose — see the note at the end of the #935
 * docblock above. #932's first pass had both routes share one capped schema, which silently
 * imposed all three caps on the authenticated admin write while the comments here and above went
 * on saying it did not (review F1). The divergence now has a test on BOTH sides:
 * apps/api/test/forms.test.ts, "the #935 caps bind the public route ONLY (#932 review F1)" —
 * which fails if either route starts answering the other's way.
 */
const submitFieldsSchema = fieldsRecord
  .refine((f) => Object.keys(f).length <= FORM_FIELD_MAX_COUNT, {
    message: 'too_many_fields'
  })
  .refine(
    (f) =>
      Object.entries(f).every(
        ([k, v]) =>
          k.length <= FORM_VALUE_MAX &&
          (typeof v !== 'string' || v.length <= FORM_FIELD_VALUE_MAX)
      ),
    { message: 'field_too_long' }
  )
  .transform(coerceFieldValues)

/** `fields` for the AUTHENTICATED admin write: shape and coercion, no caps. Same test as above
 *  pins that this route accepts what the public one refuses. */
const adminFieldsSchema = fieldsRecord.transform(coerceFieldValues)

/** The three declared `source` members, each dropped unless it is a string. Used for the ADMIN
 *  write, where the whole object arrives in the body; the public route derives `referrer` and
 *  `userAgent` from request headers instead and only reads `url` from the body. */
const sourceMembers = z.object({
  url: optionalString,
  referrer: optionalString,
  userAgent: optionalString
})

/** Drop the `undefined` members so the stored object has no keys the submitter did not supply
 *  (`exactOptionalPropertyTypes` also refuses to assign them). */
const compactSource = (
  v: z.infer<typeof sourceMembers>
): SubmissionInput['source'] =>
  Object.fromEntries(Object.entries(v).filter(([, x]) => x !== undefined))

/** The public submit body. `formId` and `captchaToken` are the only REQUIRED strings — the same two
 *  the previous narrowing insisted on. */
const submitBodySchema = z.object({
  formId: z.string().min(1).max(FORM_VALUE_MAX),
  formLabel: optionalCapped(FORM_VALUE_MAX),
  fields: submitFieldsSchema,
  captchaToken: z.string(),
  honeypot: optionalString,
  /** Only `url` is read from the body, and only when it is a non-empty string within its cap; a
   *  `source` that is not an object at all is dropped whole, as before. */
  source: z
    .unknown()
    .transform((v): unknown =>
      typeof v === 'object' && v !== null && !Array.isArray(v)
        ? (v as Record<string, unknown>)['url']
        : undefined
    )
    .transform((v): string | undefined =>
      typeof v === 'string' ? v : undefined
    )
    .refine((v) => v === undefined || v.length <= FORM_SOURCE_URL_MAX, {
      message: 'too_long'
    })
    .transform((v): string | undefined => (v === '' ? undefined : v))
    .optional()
})

/** The admin write body. Deliberately NOT carrying the #935 per-value caps — see the note at the
 *  end of that docblock: the threat is the anonymous actor, and refusing a maintainer's re-import
 *  of a long legitimate submission would be a regression bought for nothing. `formId` is uncapped
 *  here for the same reason, and `fields` goes through {@link adminFieldsSchema} rather than the
 *  submit route's capped one. Both directions of that divergence are pinned by
 *  apps/api/test/forms.test.ts ("the #935 caps bind the public route ONLY (#932 review F1)"). */
const adminSubmissionSchema = z.object({
  formId: z.string().min(1),
  formLabel: optionalString,
  fields: adminFieldsSchema,
  source: z
    .unknown()
    .transform((v): SubmissionInput['source'] | undefined => {
      const parsed = sourceMembers.safeParse(v)
      return parsed.success ? compactSource(parsed.data) : undefined
    })
    .optional()
})

/** The two id-list mutations. `z.array(z.string())` is `isStringArray` exactly. */
const readPatchSchema = z.object({
  ids: z.array(z.string()),
  read: z.boolean()
})
const deleteSchema = z.object({ ids: z.array(z.string()) })

/** Max length of the inbox search term, after trimming (#1166). */
export const SUBMISSIONS_Q_MAX = 200

/**
 * #1166 — the `GET /forms/submissions` query. Out-of-range paging is REJECTED (400 with per-field
 * issues), not clamped — the index-api convention: a caller sending `limit=1000` has a bug worth
 * surfacing. Storage adapters clamp again on their own (core's `normalizeSubmissionPage`), so a
 * direct port caller cannot widen a result either. Pinned by apps/api/test/forms.test.ts
 * ("GET /forms/submissions query validation").
 */
const listQuerySchema = z.object({
  formId: z
    .string()
    .max(FORM_VALUE_MAX)
    .optional()
    .transform((v) => (v ? v : undefined)),
  // Query-string booleans are the literal strings; z.coerce.boolean() would read "false" as true.
  read: z
    .enum(['true', 'false'])
    .optional()
    .transform((v) => (v === undefined ? undefined : v === 'true')),
  q: z
    .string()
    .trim()
    .max(SUBMISSIONS_Q_MAX)
    .optional()
    .transform((v) => (v ? v : undefined)),
  limit: z.coerce
    .number()
    .int()
    .min(1)
    .max(SUBMISSIONS_PAGE_MAX)
    .default(SUBMISSIONS_PAGE_DEFAULT),
  offset: z.coerce.number().int().min(0).default(0)
})

/**
 * Read and validate a JSON body, or report that it is unusable — the ONE place `c.req.json()` is
 * awaited in this factory, so a malformed body can no longer reach `apiOnError` as a 500 (#932).
 *
 * The failure is deliberately opaque to the caller: the route decides its own envelope. Pinned by
 * apps/api/test/forms.test.ts ("answers 400, not 500, when the public submit body is not JSON at
 * all", and the admin equivalent).
 */
async function parseBody<T>(
  c: Context,
  schema: z.ZodType<T, unknown>
): Promise<{ ok: true; data: T } | { ok: false }> {
  let raw: unknown
  try {
    raw = await c.req.json()
  } catch {
    return { ok: false }
  }
  const parsed = schema.safeParse(raw)
  return parsed.success ? { ok: true, data: parsed.data } : { ok: false }
}

/** Capability gate: 403 when the (already-authenticated) actor lacks `action`. Pairs with
 *  `authMiddleware` (which sets the actor / 401s), mirroring media.ts's inline `authz.can` check. */
function requireCan(action: Action) {
  return createMiddleware<{ Variables: { actor: Actor } }>(async (c, next) => {
    if (!authz.can(c.get('actor'), action))
      return c.json({ error: 'forbidden' }, 403)
    await next()
  })
}

/** A Hono app exposing the forms submit pipeline + admin CRUD over HTTP. Pure
 *  factory; the caller supplies the service + port (server.ts).
 *
 *  Authz (#362, OWASP A01): form submissions contain visitor PII, so the admin CRUD routes are
 *  gated — reads require `forms.view`, mutations `forms.manage` (Maintainer+/Admin per epic #359),
 *  via the same `authMiddleware` + `authz.can` pattern media.ts/users.ts use. The server is the
 *  enforcement boundary; the admin's `useCan` is UX only. The two PUBLIC embed routes are exempt by
 *  design: `POST /forms/submit` is a captcha-gated widget reachable from ANY origin (no session
 *  cookies read — it is in auth/cors-policy.ts's `PUBLIC_PATHS`, so `originGuard` skips it and CORS
 *  answers it with a non-credentialed `*`, #1264), and `/forms/captcha-status`
 *  exposes only two booleans, no PII.
 *
 *  CORS/origin policy is owned centrally by server.ts (`apiCors` + `originGuard`)
 *  (see app.ts's comment on createGitApi) — this factory sets none of its own. */
export function createFormsApi(opts: {
  submit: SubmissionService
  submissions: SubmissionPort
  resolveActor: ResolveActor
  captchaStatus?: { provider: string; secretConfigured: boolean }
  /** #918: the raw TCP peer address of the request, injected because reading it is
   *  topology-specific (server.ts passes `@hono/node-server`'s getConnInfo; a Workers entrypoint
   *  would pass its own, or nothing). Omitted → every submission shares one bucket, which is
   *  over-limiting rather than unlimited. */
  socketIp?: (c: Context) => string | undefined
  /** #918: what this deployment has declared about what sits in front of it —
   *  `{ proxies }` from SETU_TRUSTED_PROXIES and the optional `header` from
   *  SETU_TRUSTED_PROXY_HEADER. Empty — the default — means NO forwarded header is believed.
   *  Read the three-level trust model in apps/api/src/client-ip.ts before changing anything
   *  here; in particular, declaring a proxy address does not on its own make a single-valued
   *  header believable, and that separation is load-bearing. */
  proxyTrust?: ProxyTrust
  /** #918: override the submit bound. Defaults to DEFAULT_SUBMIT_RATE; `now` is a test seam. */
  submitRateLimit?: {
    max: number
    windowMs: number
    maxKeys?: number
    now?: () => number
  }
  /** #918 review F2: called with a ready-to-log line the FIRST time the submit bound refuses in
   *  each window (server.ts points it at console.error).
   *
   *  Without it, the accepted zero-config trade in client-ip.ts — a proxied deployment that has
   *  not declared its proxy collapses to one shared bucket — is invisible: 429s are returned to
   *  the caller and nowhere else, so the operator's own visitors would simply start failing
   *  silently. Deduped per window so a sustained flood costs one line, not one per request
   *  (apps/api/test/forms.test.ts, "reports the first refusal in a window"). */
  onSubmitLimited?: (message: string) => void
}) {
  const { submit, submissions, resolveActor } = opts
  const captchaStatus = opts.captchaStatus ?? {
    provider: '',
    secretConfigured: false
  }
  const proxyTrust: ProxyTrust = opts.proxyTrust ?? { proxies: [] }
  const rate: {
    max: number
    windowMs: number
    maxKeys?: number
    now?: () => number
  } = opts.submitRateLimit ?? DEFAULT_SUBMIT_RATE
  // On by DEFAULT, not on request: a factory whose bound only exists when the caller remembers to
  // ask for it is one forgotten argument away from the hole this closes
  // (apps/api/test/forms.test.ts, "is on by DEFAULT").
  const submitLimiter = createWindowLimiter({
    max: rate.max,
    windowMs: rate.windowMs,
    maxKeys: rate.maxKeys ?? DEFAULT_SUBMIT_RATE.maxKeys,
    ...(rate.now ? { now: rate.now } : {})
  })
  /** The one trusted reading of who is calling — the bucket key AND (since the #933 review) the
   *  captcha's `remoteip`. `undefined` means the topology exposed no socket peer. Never a value
   *  the request merely claims: see client-ip.ts. */
  const clientIp = (c: Context): string | undefined =>
    resolveClientIp(
      { header: (n) => c.req.header(n), socketIp: opts.socketIp?.(c) },
      proxyTrust
    )
  // Timestamp of the last "we refused someone" report, so a flood costs one line per window.
  let limitReportedAt: number | null = null
  const app = new Hono<{ Variables: { actor: Actor } }>()

  // --- status (read-only, no secret, no PII) ---
  app.get('/forms/captcha-status', (c) => c.json(captchaStatus))

  // --- public (captcha-gated embeddable widget; no session) ---
  app.post(
    '/forms/submit',
    // Ahead of bodyLimit on purpose: a refused request must be the cheapest thing this route can
    // do, so the burst is stopped before a body is buffered, parsed or captcha-verified
    // (apps/api/test/forms.test.ts, "bounds a limited request BEFORE the body is read"). Every
    // ATTEMPT counts, including ones that go on to fail validation or captcha — a limiter that
    // only counted accepted submissions would bound nothing.
    createMiddleware(async (c, next) => {
      const resolved = clientIp(c)
      const key = resolved ?? UNRESOLVED_IP_KEY
      if (!submitLimiter.check(key)) {
        const t = (rate.now ?? Date.now)()
        if (limitReportedAt === null || t - limitReportedAt >= rate.windowMs) {
          limitReportedAt = t
          opts.onSubmitLimited?.(refusalMessage(resolved, proxyTrust, rate))
        }
        c.header('Retry-After', String(Math.ceil(rate.windowMs / 1000)))
        return c.json(
          { ok: false, error: 'rate_limited', retryAfterMs: rate.windowMs },
          429
        )
      }
      submitLimiter.record(key)
      await next()
    }),
    bodyLimit({
      maxSize: FORM_SUBMIT_MAX_BYTES,
      onError: (c) => c.json({ ok: false, error: 'too_large' }, 413)
    }),
    async (c) => {
      // #932/#935: shape AND per-value caps are both the schema's job, and both are settled before
      // the captcha call, so a refusal stays the cheapest thing this route can do (same reasoning
      // as the rate limiter above).
      const parsed = await parseBody(c, submitBodySchema)
      if (!parsed.ok) return c.json({ ok: false, error: 'invalid' }, 400)
      const body = parsed.data
      const source = {
        ...(body.source === undefined ? {} : { url: body.source }),
        ...(c.req.header('referer')
          ? { referrer: c.req.header('referer') }
          : {}),
        ...(c.req.header('user-agent')
          ? { userAgent: c.req.header('user-agent') }
          : {})
      }
      // #918 — the captcha adapters' optional `remoteip`. It gets the SAME trusted reading the
      // rate limiter keys on (client-ip.ts), never a raw header.
      //
      // The first draft of this sent the raw `cf-connecting-ip` / `x-forwarded-for`, justified by
      // the claim that the verifiers validate remoteip against the address the token was issued
      // to — so a forged value would only break the forger's own submission. That claim was not
      // verified, and it is false. Checked against the current vendor documentation (fetched
      // 2026-07-25):
      //
      //   - Cloudflare Turnstile siteverify documents `remoteip` as optional, described only as
      //     "The visitor's IP address". No matching, no rejection semantics, and no remoteip
      //     error code in its error-codes table.
      //     developers.cloudflare.com/turnstile/get-started/server-side-validation/
      //   - Google reCAPTCHA siteverify documents `remoteip` as "Optional. The user's IP address",
      //     with no validation semantics and no related error code.
      //     developers.google.com/recaptcha/docs/verify
      //   - reCAPTCHA Enterprise's equivalent `Event.userIpAddress` is "Optional. The IP address
      //     in the request from the user's device related to this event" — assessment input.
      //     cloud.google.com/recaptcha/docs/reference/rest/v1/projects.assessments
      //
      // So forging it is not self-harm: at best it is ignored, at worst it feeds risk scoring,
      // in which case an attacker could present a clean address to dodge IP reputation and
      // attribute their solves to a victim's. Passing the trusted reading removes that entirely.
      // The cost is that on a proxied deployment which has not declared its proxy the verifier
      // sees the proxy address — poor risk signal, but no documented rejection, and the same one
      // env var fixes it. Pinned by apps/api/test/forms.test.ts ("hands the captcha the trusted
      // client address, never a forgeable header").
      const captchaIp = clientIp(c)
      const result = await submit.submit({
        formId: body.formId,
        formLabel: body.formLabel,
        fields: body.fields,
        captchaToken: body.captchaToken,
        honeypot: body.honeypot,
        source: Object.keys(source).length ? source : undefined,
        ip: captchaIp
      })
      if (result.ok) return c.json(result, 200)
      const status =
        result.error === 'spam' ? 403 : result.error === 'invalid' ? 400 : 500
      return c.json(result, status)
    }
  )

  // --- admin CRUD — authenticated + capability-gated (visitor PII) ---
  const auth = authMiddleware(resolveActor)
  const canView = requireCan('forms.view')
  const canManage = requireCan('forms.manage')

  app.post(
    '/forms/submissions',
    adminBodyLimit(),
    auth,
    canManage,
    async (c) => {
      const parsed = await parseBody(c, adminSubmissionSchema)
      if (!parsed.ok) return c.json({ error: 'invalid' }, 400)
      const body = parsed.data
      const input: SubmissionInput = {
        formId: body.formId,
        ...(body.formLabel === undefined ? {} : { formLabel: body.formLabel }),
        fields: body.fields,
        ...(body.source === undefined ? {} : { source: body.source })
      }
      return c.json(await submissions.saveSubmission(input), 201)
    }
  )

  app.get('/forms/submissions', auth, canView, async (c) => {
    const parsed = listQuerySchema.safeParse(c.req.query())
    if (!parsed.success)
      return c.json(
        {
          error: 'invalid',
          issues: parsed.error.issues.map((i) => ({
            field: i.path.join('.'),
            message: i.message
          }))
        },
        400
      )
    const p = parsed.data
    const filter: SubmissionFilter = { limit: p.limit, offset: p.offset }
    if (p.formId !== undefined) filter.formId = p.formId
    if (p.read !== undefined) filter.read = p.read
    if (p.q !== undefined) filter.q = p.q
    return c.json(await submissions.listSubmissions(filter))
  })

  app.get('/forms/forms', auth, canView, async (c) =>
    c.json({ forms: await submissions.distinctForms() })
  )

  app.get('/forms/submissions/:id', auth, canView, async (c) => {
    const row = await submissions.getSubmission(c.req.param('id'))
    return row ? c.json(row) : c.json({ error: 'not found' }, 404)
  })

  app.patch(
    '/forms/submissions/read',
    adminBodyLimit(),
    auth,
    canManage,
    async (c) => {
      const parsed = await parseBody(c, readPatchSchema)
      if (!parsed.ok) return c.json({ error: 'invalid' }, 400)
      await submissions.setRead(parsed.data.ids, parsed.data.read)
      return c.json({ ok: true })
    }
  )

  app.delete(
    '/forms/submissions',
    adminBodyLimit(),
    auth,
    canManage,
    async (c) => {
      const parsed = await parseBody(c, deleteSchema)
      if (!parsed.ok) return c.json({ error: 'invalid' }, 400)
      await submissions.deleteSubmissions(parsed.data.ids)
      return c.json({ ok: true })
    }
  )

  app.onError(apiOnError({ scope: 'forms' })) // #291: prod-generic, never err.message
  return app
}
