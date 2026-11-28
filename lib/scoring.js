/**
 * 匹配与话术：硬过滤（不花钱）→ 模型打分（边界样本打两次）→ 招呼语生成 + 事实校验。
 */
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { BASE_DIR, ensureDir } from './store.js'
import { chat, chatJson } from './llm.js'

const PROFILE_FILE = join(BASE_DIR, 'profile.md')

export const PROFILE_TEMPLATE = `# 简历事实卡（只写真实存在的事实）

> 插件只会引用这张卡里的内容。卡里没有的项目、数字、公司，
> 模型一个字都不许写；写了会被质检拦下来。

## 基本信息
- 姓名：张三
- 学历：某某大学 软件工程 本科（2023.09 – 2027.06，2027 届）
- 英语：CET-4

## 求职条件
- 目标岗位：Java 后端开发实习 / Android 开发实习 / AI 应用开发实习
- 目标城市：杭州、上海
- 可实习时间：2027 年 1 月起，连续 6 个月；每周到岗 5 天
- 可接受异地：是

## 技术栈
- 后端：Java、Spring Boot、MySQL、Redis
- 移动端：Kotlin、Jetpack Compose、MVVM、协程、Room
- AI 应用：Ollama、DeepSeek、Function Calling、多轮对话
- 其他：Python、Git、Postman

## 项目一：电商后端（2024.04 – 2024.05）
- Spring Boot + MySQL + Redis，用 Redis 预扣库存配合乐观锁解决超卖
- 订单状态机管理生命周期，支付回调做幂等

## 项目二：智能问答（进行中）
- 基于 Ollama 本地部署 DeepSeek，用 Function Calling 做工具调用

## 禁止编造
- 不要写卡里没有的公司、奖项、数字、论文、开源项目
- 不要写「精通」，最高说「熟悉」
`

export function ensureProfile() {
  ensureDir(BASE_DIR)
  if (!existsSync(PROFILE_FILE)) writeFileSync(PROFILE_FILE, PROFILE_TEMPLATE, 'utf8')
  return PROFILE_FILE
}

export function profilePath() {
  return PROFILE_FILE
}

export function loadFacts(maxChars = 2200) {
  const p = ensureProfile()
  const text = readFileSync(p, 'utf8')
  const lines = []
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trimEnd()
    if (!line.trim()) continue
    lines.push(line.replace(/^#+\s*/, ''))
  }
  return lines.join('\n').slice(0, maxChars)
}

export function factDigits() {
  const text = readFileSync(ensureProfile(), 'utf8')
  return new Set((text.match(/\d+/g) || []))
}

const KNOWN_SKILLS = [
  'java', 'spring boot', 'spring', 'mysql', 'redis', 'restful', 'kotlin',
  'jetpack compose', 'compose', 'mvvm', 'room', '协程', 'ollama', 'deepseek',
  'function calling', 'python', 'node', 'git', 'android', '小程序', '微信',
  '高并发', '乐观锁', '状态机', '幂等', '缓存', '多轮对话', '大模型', 'llm', 'rag',
]

export function skillHits(text) {
  const low = String(text || '').toLowerCase()
  return KNOWN_SKILLS.filter((k) => low.includes(k))
}

// ---------------------------------------------------------------- 硬过滤
export function parseSalaryK(text) {
  const s = String(text || '').replace(/\s/g, '')
  let m = s.match(/(\d+(?:\.\d+)?)\s*-\s*(\d+(?:\.\d+)?)\s*[kK]/)
  if (m) return Number(m[1])
  m = s.match(/(\d+(?:\.\d+)?)\s*[kK]/)
  if (m) return Number(m[1])
  m = s.match(/(\d+)\s*-\s*(\d+)\s*元\/天/)
  if (m) return (Number(m[1]) * 21.75) / 1000
  m = s.match(/(\d+)\s*元\/天/)
  if (m) return (Number(m[1]) * 21.75) / 1000
  m = s.match(/(\d+)\s*-\s*(\d+)/)
  if (m) return Number(m[1])
  return null
}

export function hardFilter(job, cfg) {
  const t = cfg.targets
  const title = String(job.title || '').toLowerCase()
  if (!String(job.jd || '').trim()) return { pass: false, reason: '没有职位描述' }

  const include = (t.titleInclude || []).map((x) => String(x).toLowerCase()).filter(Boolean)
  if (include.length && !include.some((x) => title.includes(x))) {
    return { pass: false, reason: `职位名不含实习关键词：${job.title}` }
  }
  for (const bad of t.titleExclude || []) {
    if (bad && title.includes(String(bad).toLowerCase())) return { pass: false, reason: `命中排除词：${bad}` }
  }
  for (const bad of t.companyBlock || []) {
    if (bad && String(job.company || '').includes(bad)) return { pass: false, reason: `公司在黑名单：${bad}` }
  }
  const cities = (t.cities || []).map((c) => (typeof c === 'object' ? c.name : String(c)))
  if (cities.length && job.city && !cities.some((c) => c && (c.includes(job.city) || job.city.includes(c)))) {
    return { pass: false, reason: `城市不在目标范围：${job.city}` }
  }
  const minK = Number(t.minSalaryK || 0)
  if (minK > 0) {
    const k = parseSalaryK(job.salary)
    if (k !== null && k < minK) return { pass: false, reason: `月薪 ${k.toFixed(1)}K 低于下限 ${minK}K` }
  }
  return { pass: true, reason: '通过' }
}

// ---------------------------------------------------------------- 打分
const SYSTEM = `你是一名资深技术招聘顾问，正在帮一名中国学生评估实习岗位的匹配度。
你只依据用户给出的事实卡和职位描述判断，不臆测、不美化。
严格输出一个 JSON 对象，不要输出任何解释性文字。`

const RUBRIC = `评分口径（总分 100）：
1) 硬性条件 30 分：学历/年级/专业、城市、每周可实习天数、最短实习月数、到岗时间。
   任何一项明确不满足，总分直接压到 40 以下。
2) 技术栈重合 30 分：JD 要求的语言/框架/中间件，在事实卡里能一一对应。
3) 项目相关度 25 分：事实卡里的项目方向与岗位业务是否对口。
4) 加分项 15 分：开源、竞赛、可展示 demo、相关证书、量化成果。

要求：
- 分数要能区分层次，不要都给 60-70。
- reasons 写 2-3 条「为什么匹配」，必须引用事实卡里的具体技术或项目。
- gaps 写 1-3 条「还差什么」，具体到技术点。
- 若岗位其实是销售/客服/外包驻场/培训招生包装成技术岗，score 给 0-20。

输出 JSON：{"score": 0-100, "dims": {"hard":0-30,"stack":0-30,"project":0-25,"bonus":0-15},
"reasons": ["..."], "gaps": ["..."]}`

function prompt(job, facts, cfg, strict = false) {
  const jd = String(job.jd || '').slice(0, Number(cfg.match.maxJdChars || 3000))
  let head = `【简历事实卡】\n${facts}\n\n【岗位信息】\n职位：${job.title}\n公司：${job.company}\n城市：${job.city}\n薪资：${job.salary}\n职位描述：\n${jd}\n\n`
  if (strict) {
    head += '这是第二遍复核。请假设第一遍打高了：逐条找出「不满足」或「存疑」的地方，再给一个更保守的分数。仍然严格按 JSON 输出。\n\n'
  }
  return head + RUBRIC
}

const clamp = (v) => {
  const n = Math.round(Number(v))
  return Number.isFinite(n) ? Math.max(0, Math.min(100, n)) : 0
}

export function offlineScore(job) {
  const hits = skillHits(job.jd)
  let base = 42 + Math.min(40, hits.length * 7)
  if (/(java|后端|android|安卓|ai|算法|大模型)/i.test(job.title || '')) base += 8
  const score = Math.max(0, Math.min(95, Math.round(base)))
  return {
    score,
    score2: null,
    final: score,
    dims: { stack: Math.min(30, hits.length * 4) },
    reasons: [`离线模式：JD 命中 ${hits.length} 个技能关键词（${hits.slice(0, 5).join('、')}）`],
    gaps: [],
    offline: true,
  }
}

export async function scoreJob(ctx, cfg, job, { offline = false } = {}) {
  if (offline) return offlineScore(job)
  const facts = loadFacts()
  // 模型偶发返回非法 JSON / 网络抖动：重试一次再判失败
  let first
  for (let attempt = 0; ; attempt++) {
    try {
      first = await chatJson(ctx, cfg, { system: SYSTEM, user: prompt(job, facts, cfg), maxTokens: 900 })
      break
    } catch (e) {
      if (attempt >= 1) throw e
    }
  }
  const score = clamp(first.score)
  const dims = first.dims || {}
  const reasons = (first.reasons || []).map(String).slice(0, 5)
  const gaps = (first.gaps || []).map(String).slice(0, 5)

  let score2 = null
  const lo = Number(cfg.match.boundaryLow)
  const hi = Number(cfg.match.boundaryHigh)
  if (score > 0 && score >= lo && score <= hi) {
    try {
      const second = await chatJson(ctx, cfg, { system: SYSTEM, user: prompt(job, facts, cfg, true), maxTokens: 900 })
      score2 = clamp(second.score)
    } catch {
      score2 = null
    }
  }
  const final = score2 === null ? score : Math.round((score + score2) / 2)
  return { score, score2, final, dims, reasons, gaps }
}

// ---------------------------------------------------------------- 招呼语
const GREET_SYSTEM = `你是求职者的朋友，帮他写 BOSS 直聘里发给 HR 的第一条消息。
你只能使用【事实卡】里出现过的信息，绝对不能编造项目、数字、公司、奖项。
语言自然、专业、不谄媚。只输出 JSON。`

const DISPLAY = {
  java: 'Java', kotlin: 'Kotlin', 'spring boot': 'Spring Boot', mysql: 'MySQL', redis: 'Redis',
  python: 'Python', ollama: 'Ollama', deepseek: 'DeepSeek', 'jetpack compose': 'Jetpack Compose',
  compose: 'Jetpack Compose', room: 'Room', mvvm: 'MVVM', node: 'Node.js', git: 'Git',
  android: 'Android', 'function calling': 'Function Calling', llm: '大模型',
}

function availability() {
  const text = readFileSync(ensureProfile(), 'utf8')
  const start = text.match(/(20\d{2}\s*年\s*\d{1,2}\s*月起)/)
  const months = text.match(/连续\s*(\d+)\s*个月/)
  const days = text.match(/每周到岗\s*(\d+\s*[–\-~至]\s*\d+\s*天|\d+\s*天)/)
  const parts = []
  if (start) {
    let s = start[1].replace(/\s/g, '')
    if (!s.endsWith('起')) s += '起'
    parts.push(s)
  }
  if (months) parts.push(`可连续实习 ${months[1]} 个月`)
  if (days) parts.push('每周到岗 ' + days[1].replace(/\s/g, '').replace(/天/g, ' 天'))
  return parts.length ? parts.join('、') : '可尽快到岗'
}

export function fallbackGreeting(job) {
  const hits = skillHits(job.jd)
  const kw = DISPLAY[hits[0]] || '相关技术栈'
  const title = String(job.title || '').toLowerCase()
  let project = '一个 Spring Boot + Redis 的商城后端，用预扣库存配合乐观锁解决超卖'
  if (/android|安卓/.test(title)) project = '一个 Kotlin + Jetpack Compose 的电商客户端'
  else if (/ai|大模型|算法/.test(title)) project = '一个用 Ollama 本地部署 DeepSeek、通过 Function Calling 做工具调用的问答系统'
  return `您好，我做过${project}，和岗位要求的${kw}比较对口。我是 2027 届软件工程本科，${availability()}，想投份简历给您看看。`
}

function validateGreeting(text, job, cfg) {
  const g = cfg.greeting
  const t = String(text || '').trim()
  if (!t) return '空文本'
  if (t.length > Number(g.maxChars) * 1.5) return `太长（${t.length} 字）`
  if (t.length < Number(g.minChars) * 0.6) return `太短（${t.length} 字）`
  if (/[【】]/.test(t)) return '残留占位符'
  const allowed = factDigits()
  for (const num of t.match(/\d+/g) || []) if (!allowed.has(num)) return `出现事实卡里没有的数字 ${num}`
  const jd = String(job.jd || '').toLowerCase()
  const hit = skillHits(jd).some((k) => t.toLowerCase().includes(k))
  if (!hit) return '没有点出岗位要求的任何技术关键词'
  return ''
}

export async function generateGreeting(ctx, cfg, job) {
  const facts = loadFacts()
  let lastErr = ''
  for (let i = 0; i < 2; i++) {
    try {
      const data = await chatJson(ctx, cfg, {
        system: GREET_SYSTEM,
        user: `【事实卡】\n${facts}\n\n【目标岗位】\n职位：${job.title}\n公司：${job.company}\n职位描述：${String(job.jd || '').slice(0, 1800)}\n\n【匹配理由】\n${(job.reasons || []).join('；') || '（无）'}\n\n【写作要求】\n- 中文，${cfg.greeting.minChars}–${cfg.greeting.maxChars} 字。\n- 第一句点出 JD 里的一个具体技术关键词，并对应事实卡里的真实项目细节。\n- 提一句可实习时间（用事实卡原话，不要改数字）。\n- 结尾低压力，不要「期待您的回复」这类套话。\n- 风格：${cfg.greeting.style}。\n- 不允许出现事实卡以外的数字、公司名、项目名。${lastErr ? `\n- 上一版被质检拦下：${lastErr}` : ''}\n\n输出 JSON：{"text": "最终话术", "keywords": ["用到的 JD 关键词"]}`,
        maxTokens: 600,
      })
      const text = String(data.text || '').trim()
      const bad = validateGreeting(text, job, cfg)
      if (!bad) return { text, source: 'llm' }
      lastErr = bad
    } catch (e) {
      lastErr = String((e && e.message) || e)
    }
  }
  return { text: fallbackGreeting(job), source: 'template', warning: lastErr }
}
