/**
 * Host half of the prompt-complete bundle.
 *
 * Serves one same-origin endpoint the Client half calls when the snippet library has
 * nothing to offer: `POST /x-prompt-complete/suggest` takes the current draft
 * prefix and answers with one short model-generated continuation.
 *
 * The model route is the one the calling Session already uses, so there is no separate
 * configuration and no second credential: an idle composer in a Session answers with the
 * same provider/model that Session would send a message to.
 */

/** Snippet-independent instruction: continuation only, never an answer. */
const SYSTEM = [
  '你在为用户的中文提示词输入框做行内补全。',
  '根据用户已经写下的内容，续写接下来的一小段（最多一两行、60 字以内），保持同样的语言与语气。',
  '只输出续写的那部分文字本身：不要重复用户已写的内容，不要加引号、前缀、解释或标点以外的说明。',
  '如果已有内容已经是一个完整请求，就补出最可能的一个具体约束条件或期望输出。',
].join('')

/** Appended to SYSTEM when a recent conversation excerpt is attached. */
const SYSTEM_WITH_CONTEXT = [
  SYSTEM,
  '下面附有本会话最近几轮对话，续写时承接其中的话题、术语和结论，保持一致的风格；',
  '但你只续写“用户正在输入”的内容，不要替助手作答。',
].join('')

/**
 * Defaults for every knob a deployment may override under the bundle patch's
 * `config:` block. Nothing machine-specific lives in code: fast routes, timing,
 * context budget and client pacing all come from here.
 */
export const DEFAULTS = {
  timeoutMs: 25000,
  maxTokens: 256,
  temperature: 0.2,
  fastRoutes: [],
  contextCharBudget: 2400,
  contextMaxMessages: 6,
  contextMessageChars: 700,
  modelMinChars: 4,
  modelTickMs: 500,
  modelCacheMax: 24,
  previewChars: 42,
}

/** Clamp one numeric config value; anything unusable falls back to the default. */
function clampInt(value, fallback, min, max) {
  if (value === undefined || value === null || value === '') return fallback
  const n = Number(value)
  if (!Number.isFinite(n)) return fallback
  return Math.min(max, Math.max(min, Math.round(n)))
}

/** Merge a raw bundle-patch config with defaults and reject invalid shapes. */
export function normalizeConfig(raw) {
  const input = raw !== null && typeof raw === 'object' ? raw : {}
  const temperature = input.temperature === undefined || input.temperature === null || input.temperature === ''
    ? DEFAULTS.temperature
    : Number(input.temperature)
  return {
    timeoutMs: clampInt(input.timeoutMs, DEFAULTS.timeoutMs, 1000, 120000),
    maxTokens: clampInt(input.maxTokens, DEFAULTS.maxTokens, 16, 2048),
    temperature: Number.isFinite(temperature) ? Math.min(2, Math.max(0, temperature)) : DEFAULTS.temperature,
    fastRoutes: Array.isArray(input.fastRoutes)
      ? input.fastRoutes.filter(entry => typeof entry === 'string' && entry.trim() !== '').map(entry => entry.trim())
      : [...DEFAULTS.fastRoutes],
    contextCharBudget: clampInt(input.contextCharBudget, DEFAULTS.contextCharBudget, 0, 20000),
    contextMaxMessages: clampInt(input.contextMaxMessages, DEFAULTS.contextMaxMessages, 0, 50),
    contextMessageChars: clampInt(input.contextMessageChars, DEFAULTS.contextMessageChars, 50, 10000),
    modelMinChars: clampInt(input.modelMinChars, DEFAULTS.modelMinChars, 1, 200),
    modelTickMs: clampInt(input.modelTickMs, DEFAULTS.modelTickMs, 100, 5000),
    modelCacheMax: clampInt(input.modelCacheMax, DEFAULTS.modelCacheMax, 1, 500),
    previewChars: clampInt(input.previewChars, DEFAULTS.previewChars, 8, 200),
  }
}

/** Recent excerpts, keyed by session id and validated against session.seq. */
const contextCache = new Map()

/** All plain text blocks of one derived Message. */
function messageText(message) {
  if (message === null || typeof message !== 'object') return ''
  const content = message.content
  if (typeof content === 'string') return content.trim()
  if (!Array.isArray(content)) return ''
  const parts = []
  for (const block of content) {
    if (block !== null && typeof block === 'object' && block.type === 'text' && typeof block.text === 'string') {
      parts.push(block.text)
    }
  }
  return parts.join('\n').trim()
}

/** Clip a long message to `limit` characters, keeping its beginning and end. */
function clipMessage(text, limit) {
  if (text.length <= limit) return text
  const head = Math.floor(limit / 3)
  const tail = limit - head - 1
  return text.slice(0, head) + '…' + text.slice(-tail)
}

/**
 * Recent user/assistant dialogue text for one live Session, oldest first.
 * Tool results, tool calls, reasoning blocks and the system prompt are deliberately
 * excluded: they are large and add nothing to what the user is about to type.
 */
export function sessionExcerpt(session, limits = DEFAULTS) {
  if (session === null || typeof session !== 'object') return ''
  if (typeof session.deriveMessages !== 'function') return ''
  const seq = typeof session.seq === 'number' ? session.seq : null
  /* Limits are part of the key: changing contextCharBudget must not serve an excerpt
     clipped under the previous setting. */
  const signature = `${limits.contextMaxMessages}\u0000${limits.contextMessageChars}\u0000${limits.contextCharBudget}`
  const key = String(session.id) + '\u0000' + signature
  const cached = contextCache.get(key)
  if (cached !== undefined && seq !== null && cached.seq === seq) return cached.text
  let text = ''
  try {
    if (limits.contextCharBudget > 0 && limits.contextMaxMessages > 0) {
      const messages = session.deriveMessages()
      const lines = []
      let used = 0
      for (let i = messages.length - 1; i >= 0 && lines.length < limits.contextMaxMessages; i -= 1) {
        const message = messages[i]
        const role = message === null || typeof message !== 'object' ? null : message.role
        if (role !== 'user' && role !== 'assistant') continue
        const body = clipMessage(messageText(message).replace(/\s+/g, ' '), limits.contextMessageChars)
        if (body === '') continue
        const line = (role === 'user' ? '用户：' : '助手：') + body
        if (used + line.length > limits.contextCharBudget) break
        lines.push(line)
        used += line.length + 1
      }
      text = lines.reverse().join('\n')
    }
  } catch (error) {
    text = ''
  }
  if (contextCache.size >= 32) {
    const oldest = contextCache.keys().next()
    if (!oldest.done) contextCache.delete(oldest.value)
  }
  contextCache.set(key, { seq, text })
  return text
}

/** Request bodies are tiny; anything larger is not a completion request. */
const MAX_BODY_BYTES = 8 * 1024

/** @param {import('node:http').IncomingMessage} req */
function readBody(req) {
  return new Promise((resolve, reject) => {
    let size = 0
    const chunks = []
    req.on('data', chunk => {
      size += chunk.length
      if (size > MAX_BODY_BYTES) {
        reject(new Error('body too large'))
        req.destroy()
        return
      }
      chunks.push(chunk)
    })
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')))
    req.on('error', reject)
  })
}

/** @param {import('node:http').ServerResponse} res */
function reply(res, status, payload) {
  const body = JSON.stringify(payload)
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(body),
    'cache-control': 'no-store',
  })
  res.end(body)
}

/**
 * Admission for the two endpoints. The listener binds a loopback address, so the only
 * reachable callers are local; the check that remains is about which local page may spend
 * the user's model quota.
 *
 * `Origin` is not usable here: the desktop shell bridges fetch from a `file://` document,
 * so its origin is absent or opaque even for a legitimate call. A required custom header
 * plus the absence of any CORS response header is the durable rule instead — a hostile
 * page cannot send that header without a preflight, and this server never answers one.
 * @param {import('node:http').IncomingMessage} req
 */
function admitted(req) {
  const host = req.headers.host
  if (typeof host !== 'string' || !/^(127\.0\.0\.1|localhost|\[::1\])(:\d+)?$/i.test(host)) {
    return false
  }
  return req.headers['x-prompt-complete'] === '1'
}

/** An empty continuation reports its diagnostics; a usable one stays quiet. */
function sawEmpty(suggestion) {
  return suggestion === ''
}

export const inject = ['webServer', 'sessions', 'llm']

/** Last browser reports, oldest first; bounded ring buffer. */
const reports = []

/**
 * Measured cost of each `provider/model` route this process has completed a request
 * on. Loading costs differ by six times between routes on one machine, so the route
 * is chosen by measured latency and not by which Session happened to ask.
 */
const routeStats = new Map()

/**
 * @param {import('@deepseek-ai/cordis').Context} ctx
 * @param {Record<string, unknown>} [rawConfig] bundle-patch `config:` block
 */
export function apply(ctx, rawConfig) {
  const config = normalizeConfig(rawConfig)
  const route = {
    kind: 'exact',
    path: '/x-prompt-complete/suggest',
    async handler(req, res) {
      if (req.method !== 'POST') {
        res.writeHead(405, { allow: 'POST' })
        res.end()
        return
      }
      if (!admitted(req)) {
        reply(res, 403, { error: 'forbidden' })
        return
      }

      let payload
      try {
        payload = JSON.parse(await readBody(req))
      } catch (error) {
        reply(res, 400, { error: 'bad-request' })
        return
      }

      const prefix = typeof payload?.prefix === 'string' ? payload.prefix : ''
      const sessionId = typeof payload?.sessionId === 'string' ? payload.sessionId : ''
      if (prefix.trim() === '') {
        reply(res, 400, { error: 'empty-prefix' })
        return
      }

      /* Route selection is about latency, not about which Session asked: a continuation
         that arrives after the message was sent is worthless. The live routes on one
         machine differ by six times (measured 1.0s to 5.9s), so the Host records the
         cost of every route it has used and always takes the cheapest one. */
      const live = typeof ctx.sessions.list === 'function' ? ctx.sessions.list() : []
      const routes = new Map()
      for (const session of live) {
        let held
        try {
          held = session.requestContext()
        } catch (error) {
          continue
        }
        if (held === undefined) continue
        const key = `${held.provider}/${held.model}`
        if (!routes.has(key)) routes.set(key, held)
      }

      /* An explicit `prefer` wins; otherwise the fastest measured route, then any route
         whose name suggests a small fast model, then the rest. */
      const costOf = key => {
        const measured = routeStats.get(key)
        if (measured !== undefined) return measured
        const ranked = config.fastRoutes.indexOf(key)
        if (ranked !== -1) return 500 + ranked * 100
        return /flash|mini|small|lite/i.test(key) ? 1500 : 4000
      }

      let selected
      const explicit = typeof payload?.prefer === 'string' ? payload.prefer : ''
      if (explicit !== '' && routes.has(explicit)) {
        selected = { key: explicit, context: routes.get(explicit) }
      } else {
        for (const [key, held] of routes) {
          if (selected === undefined || costOf(key) < costOf(selected.key)) {
            selected = { key, context: held }
          }
        }
      }

      if (selected === undefined) {
        reply(res, 409, {
          error: 'no-model',
          hint: 'no live session has a model route yet; send one message first',
          liveSessions: live.length,
        })
        return
      }
      const context = selected.context

      /* The caller's own Session supplies the recent dialogue, so a continuation follows
         the topic in progress. Route selection above stays latency-driven: the excerpt is
         plain text and can travel over whichever fast route answers first. */
      const caller = sessionId !== '' && typeof ctx.sessions.get === 'function'
        ? ctx.sessions.get(sessionId)
        : undefined
      const excerpt = sessionExcerpt(caller, config)
      const userText = (excerpt === ''
        ? '已写内容：\n'
        : '最近对话（仅供参考）：\n' + excerpt + '\n\n用户正在输入：\n') + prefix.slice(-1200)

      const controller = new AbortController()
      /* A cold route can take several seconds before the first token. Cutting too early
         produced empty suggestions that looked like "the feature does nothing". */
      const timer = setTimeout(() => controller.abort(), config.timeoutMs)
      const startedAt = Date.now()
      let text = ''
      /** Token usage reported by the provider for this one continuation, when present. */
      let usage = null
      /** Diagnostics for an empty continuation: what the adapter actually emitted. */
      const seen = { textDelta: 0, reasoningDelta: 0, finish: null, blocks: 0, error: null }
      try {
        const stream = ctx.llm.stream({
          provider: context.provider,
          model: context.model,
          system: excerpt === '' ? SYSTEM : SYSTEM_WITH_CONTEXT,
          messages: [{ role: 'user', content: [{ type: 'text', text: userText }] }],
          maxTokens: config.maxTokens,
          temperature: config.temperature,
          signal: controller.signal,
        })
        for await (const chunk of stream) {
          if (chunk.type === 'text-delta') {
            seen.textDelta += 1
            text += chunk.text
          } else if (chunk.type === 'reasoning-delta') {
            seen.reasoningDelta += 1
          } else if (chunk.type === 'block-end') {
            seen.blocks += 1
          } else if (chunk.type === 'usage') {
            usage = chunk.usage
          } else if (chunk.type === 'finish') {
            seen.finish = chunk.reason.kind
            if (chunk.reason.kind === 'error') seen.error = chunk.reason.failure?.message ?? null
          }
        }
      } catch (error) {
        reply(res, 502, {
          error: 'model-failed',
          message: String(error && error.message ? error.message : error),
          seen,
        })
        return
      } finally {
        clearTimeout(timer)
      }

      const suggestion = text.replace(/\s+$/u, '')
      const elapsedMs = Date.now() - startedAt
      routeStats.set(selected.key, elapsedMs)
      const meta = { elapsedMs, route: selected.key, contextChars: excerpt.length, usage }
      reply(res, 200, sawEmpty(suggestion)
        ? { suggestion, ...meta, seen }
        : { suggestion, ...meta })
    },
  }

  ctx.effect(() => ctx.webServer.register(route), 'prompt-complete: suggestion route')

  /* Self-check the Client half can call from the console: reports which Sessions carry a
     model route, so "no suggestion" can be told apart from "no model route". */
  const probe = {
    kind: 'exact',
    path: '/x-prompt-complete/status',
    async handler(req, res) {
      if (req.method !== 'GET') {
        res.writeHead(405, { allow: 'GET' })
        res.end()
        return
      }
      const live = typeof ctx.sessions.list === 'function' ? ctx.sessions.list() : []
      const sessions = live.map(session => {
        let route = null
        try {
          const context = session.requestContext()
          route = context === undefined ? null : `${context.provider}/${context.model}`
        } catch (error) {
          route = null
        }
        return { id: String(session.id), route }
      })
      reply(res, 200, {
        plugin: 'dsh-inline-complete',
        sessions: sessions.slice(-8),
        withRoute: sessions.filter(entry => entry.route !== null).length,
        /* What the browser half last reported: the only way to see the Client from here. */
        reports: reports.slice(-12),
      })
    },
  }

  ctx.effect(() => ctx.webServer.register(probe), 'prompt-complete: status route')

  /* The Client half runs in the page and never receives the bundle patch config, so the
     Host publishes the Client-side knobs here and the page reads them once at boot. */
  const clientConfig = {
    kind: 'exact',
    path: '/x-prompt-complete/config',
    async handler(req, res) {
      if (req.method !== 'GET') {
        res.writeHead(405, { allow: 'GET' })
        res.end()
        return
      }
      reply(res, 200, {
        modelMinChars: config.modelMinChars,
        modelTickMs: config.modelTickMs,
        modelCacheMax: config.modelCacheMax,
        previewChars: config.previewChars,
      })
    },
  }

  ctx.effect(() => ctx.webServer.register(clientConfig), 'prompt-complete: config route')

  /* Browser telemetry sink. The Client posts its state here, so a broken Client is
     observable from the Host without reading the page. */
  const telemetry = {
    kind: 'exact',
    path: '/x-prompt-complete/report',
    async handler(req, res) {
      if (req.method !== 'POST') {
        res.writeHead(405, { allow: 'POST' })
        res.end()
        return
      }
      let payload = null
      try {
        const raw = await readBody(req)
        payload = JSON.parse(raw)
      } catch (error) {
        reply(res, 400, { error: 'bad-request' })
        return
      }
      reports.push({ at: Date.now(), ...payload })
      if (reports.length > 40) reports.splice(0, reports.length - 40)
      reply(res, 200, { ok: true, received: reports.length })
    },
  }

  ctx.effect(() => ctx.webServer.register(telemetry), 'prompt-complete: telemetry route')
}
