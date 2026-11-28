/**
 * 模型调用：走 DSH 自己的模型路由（ctx.llm），插件不持有任何 API Key。
 * 用户在 DSH 里登录/配置的模型，插件直接复用；换模型只改 DSH 设置。
 */
import { BlockAssembler } from '@deepseek-ai/dsh-llm'

const AUTH_RE = /MISSING_CREDENTIAL|no API key|not signed in|unauthorized|invalid_api_key|登录|401|403/i

export function pickProvider(ctx, cfg) {
  const ids = (ctx.llm.listProviders() || []).map((p) => p && p.id).filter(Boolean)
  const wanted = cfg?.llm?.provider
  if (wanted && ids.includes(wanted)) return wanted
  if (ids.includes('deepseek-account')) return 'deepseek-account'
  if (ids.length) return ids[0]
  throw new Error('DSH 里没有可用的模型路由，请先在 DSH 中登录或配置模型')
}

async function pickModel(ctx, provider, cfg) {
  if (cfg?.llm?.model) return cfg.llm.model
  try {
    const list = await ctx.llm.listModels(provider)
    const first = (list || [])[0]
    if (first) return first.id || first.name || String(first)
  } catch {
    /* 忽略：下面给个保守默认值 */
  }
  return 'deepseek-chat'
}

function stripJson(text) {
  const m = text.match(/```(?:json)?\s*([\s\S]*?)```/i)
  const body = m ? m[1] : text
  const start = body.indexOf('{')
  const end = body.lastIndexOf('}')
  if (start >= 0 && end > start) return body.slice(start, end + 1)
  return body.trim()
}

export function parseJsonLoose(text) {
  const s = stripJson(text)
  try {
    return JSON.parse(s)
  } catch (e0) {
    const fixed = s.replace(/,\s*([}\]])/g, '$1')
    try {
      return JSON.parse(fixed)
    } catch {
      throw e0
    }
  }
}

/** 调一次模型，返回纯文本。 */
export async function chat(ctx, cfg, { system, user, maxTokens }) {
  const provider = pickProvider(ctx, cfg)
  const model = await pickModel(ctx, provider, cfg)
  const messages = []
  if (system) messages.push({ role: 'system', content: [{ type: 'text', text: system }] })
  messages.push({ role: 'user', content: [{ type: 'text', text: user }] })

  const assembler = new BlockAssembler()
  const ac = new AbortController()
  const timer = setTimeout(() => ac.abort(new Error('模型调用超时')), 180000)
  try {
    const stream = ctx.llm.stream({
      provider,
      model,
      messages,
      maxTokens: Math.max(512, Number(maxTokens) || (cfg?.llm?.maxTokens ?? 1200)),
      temperature: cfg?.llm?.temperature ?? 0,
      signal: ac.signal,
    })
    for await (const chunk of stream) assembler.push(chunk)
  } catch (e) {
    const msg = String((e && e.message) || e)
    if (AUTH_RE.test(msg)) {
      throw new Error(`模型路由 ${provider} 不可用（${msg.slice(0, 160)}）。请先在 DSH 中登录或配置模型。`)
    }
    throw e
  } finally {
    clearTimeout(timer)
  }

  const finish = assembler.finish
  const text = assembler
    .blocks()
    .filter((b) => b.type === 'text')
    .map((b) => b.text)
    .join('')

  if (finish && finish.kind === 'error') {
    throw new Error('模型调用失败：' + String(finish.failure?.message || finish.kind))
  }
  if (!text.trim()) throw new Error('模型返回了空内容')
  return text
}

/** 调一次模型并解析 JSON 结果。 */
export async function chatJson(ctx, cfg, opts) {
  const raw = await chat(ctx, cfg, opts)
  return parseJsonLoose(raw)
}
