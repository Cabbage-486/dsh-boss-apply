/**
 * 本地存储：一个 JSON 文件 + 原子写入。
 *
 * 为什么不用 SQLite：插件要在任何 DSH 机器上装了就跑，
 * 避免 native 依赖（better-sqlite3 / node:sqlite 的版本差异）。
 * 职位量级 1 万以内，JSON 完全够用。
 */
import { homedir } from 'node:os'
import { join } from 'node:path'
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { createHash } from 'node:crypto'

export const BASE_DIR = join(homedir(), '.dsh', 'boss-apply')
export const PROFILE_DIR = join(BASE_DIR, 'profile')
export const EXPORT_DIR = join(BASE_DIR, 'exports')
const CONFIG_FILE = join(BASE_DIR, 'config.json')
const JOBS_FILE = join(BASE_DIR, 'jobs.json')

export const CITY_CODES = {
  全国: '100010000',
  北京: '101010100',
  上海: '101020100',
  广州: '101280100',
  深圳: '101280600',
  杭州: '101210100',
  宁波: '101210400',
  苏州: '101190400',
  南京: '101190100',
  武汉: '101200100',
  成都: '101270100',
  西安: '101110100',
  长沙: '101250100',
  东莞: '101281600',
}

export const CONFIG_DEFAULTS = {
  targets: {
    cities: ['杭州', '上海', '苏州', '深圳', '广州', '武汉'],
    queries: ['Java 后端 实习', 'Android 开发 实习', 'AI 应用 开发 实习'],
    titleInclude: ['实习', 'intern'],
    titleExclude: ['销售', '客服', '培训', '招生', '外包驻场', '中介'],
    companyBlock: [],
    minSalaryK: 0,
  },
  match: {
    threshold: 60,
    boundaryLow: 45,
    boundaryHigh: 70,
    maxJdChars: 3000,
  },
  pace: {
    dailySend: 60,
    perRun: 20,
    minGapSec: 45,
    maxGapSec: 150,
    pauseEvery: 20,
    pauseSec: 600,
    cooldownDays: 7,
    windows: [['09:30', '11:30'], ['14:00', '17:30']],
    weekdaysOnly: true,
  },
  browser: {
    channel: 'chrome',
    headless: false,
    slowMo: 60,
    loginTimeoutSec: 300,
  },
  greeting: {
    maxChars: 120,
    minChars: 45,
    style: '正式、简洁、不卑不亢，不要感叹号堆砌',
  },
  llm: {
    provider: '',
    model: '',
    temperature: 0,
    maxTokens: 1200,
  },
  selectors: {
    jobCard: ['li.job-card-box'],
    jobTitle: ['a.job-name'],
    jobDetail: ['.job-detail-body', '.job-detail-info'],
    chatButton: [
      ".job-detail-operate a:has-text('立即沟通')",
      "a:has-text('立即沟通')",
      '.op-btn-chat',
      '.btn-startchat',
    ],
    chatInput: [
      '#chat-input',
      "div.chat-input[contenteditable='true']",
      "div[contenteditable='true']",
      'textarea.input-area',
    ],
    sendButton: ["button:has-text('发送')", '.send-message', "[class*='btn-send']"],
    loginCookies: ['wt2', 'zp_at'],
  },
}

export function deepMerge(base, patch) {
  if (Array.isArray(base) || Array.isArray(patch)) return patch === undefined ? base : structuredClone(patch)
  if (typeof base !== 'object' || base === null) return patch === undefined ? base : patch
  if (typeof patch !== 'object' || patch === null) return patch === undefined ? base : patch
  const out = { ...base }
  for (const [k, v] of Object.entries(patch)) out[k] = deepMerge(base[k], v)
  return out
}

export function ensureDir(d) {
  mkdirSync(d, { recursive: true })
  return d
}

function readJson(file, fallback) {
  try {
    return JSON.parse(readFileSync(file, 'utf8'))
  } catch {
    return fallback
  }
}

function writeJsonAtomic(file, value) {
  const tmp = file + '.tmp'
  writeFileSync(tmp, JSON.stringify(value, null, 2), { encoding: 'utf8', mode: 0o600 })
  renameSync(tmp, file)
}

export function loadConfig(overrides = {}) {
  ensureDir(BASE_DIR)
  const user = readJson(CONFIG_FILE, {})
  const cfg = deepMerge(deepMerge(CONFIG_DEFAULTS, user), overrides || {})
  return cfg
}

export function saveConfig(cfg) {
  ensureDir(BASE_DIR)
  writeJsonAtomic(CONFIG_FILE, cfg)
}

export function cityCode(item) {
  if (item && typeof item === 'object') return item.code || CITY_CODES[item.name] || ''
  return CITY_CODES[String(item)] || ''
}

export function cityName(item) {
  if (item && typeof item === 'object') return item.name || ''
  return String(item)
}

/** 简单的稳定 id：平台 id 优先，否则用标题+公司+链接哈希。 */
export function makeId(job) {
  const raw = String(job.extId || job.id || '') || `${job.title || ''}|${job.company || ''}|${job.url || ''}`
  if (job.extId || job.id) return String(job.extId || job.id)
  return 'h_' + createHash('md5').update(raw).digest('hex').slice(0, 16)
}

export class Store {
  constructor() {
    ensureDir(BASE_DIR)
    ensureDir(EXPORT_DIR)
    const data = readJson(JOBS_FILE, { jobs: [] })
    this.jobs = Array.isArray(data.jobs) ? data.jobs : []
  }

  save() {
    writeJsonAtomic(JOBS_FILE, { jobs: this.jobs, updatedAt: Date.now() })
  }

  get count() {
    return this.jobs.length
  }

  find(id) {
    return this.jobs.find((j) => j.id === id)
  }

  upsert(job) {
    const id = makeId(job)
    const idx = this.jobs.findIndex((j) => j.id === id)
    const base = {
      id,
      title: job.title || '',
      company: job.company || '',
      city: job.city || '',
      salary: job.salary || '',
      url: job.url || '',
      jd: job.jd || '',
      source: job.source || 'manual',
      importedAt: Date.now(),
      status: 'new',
      score: null,
      score2: null,
      final: null,
      dims: null,
      reasons: [],
      gaps: [],
      greeting: '',
      sentAt: null,
    }
    if (idx >= 0) {
      const cur = this.jobs[idx]
      // 只补空字段，不覆盖已有的打分/状态
      for (const k of ['title', 'company', 'city', 'salary', 'url', 'jd']) {
        if (!cur[k] && job[k]) cur[k] = job[k]
      }
      this.jobs[idx] = cur
      return { id, isNew: false }
    }
    this.jobs.push(base)
    return { id, isNew: true }
  }

  update(id, patch) {
    const j = this.find(id)
    if (!j) return null
    Object.assign(j, patch)
    return j
  }

  counts() {
    const out = { total: this.jobs.length, new: 0, rejected: 0, queued: 0, sent: 0, failed: 0, skipped: 0 }
    for (const j of this.jobs) if (out[j.status] !== undefined) out[j.status] += 1
    return out
  }

  pendingScore(limit = 0) {
    const list = this.jobs.filter((j) => j.status === 'new' && j.score === null)
    return limit > 0 ? list.slice(0, limit) : list
  }

  queued(limit = 0) {
    const list = this.jobs.filter((j) => j.status === 'queued').sort((a, b) => (b.final || 0) - (a.final || 0))
    return limit > 0 ? list.slice(0, limit) : list
  }

  queuedWithoutGreeting(limit = 0) {
    const list = this.queued().filter((j) => !j.greeting)
    return limit > 0 ? list.slice(0, limit) : list
  }

  sentToday() {
    const d = new Date()
    const key = `${d.getFullYear()}-${d.getMonth() + 1}-${d.getDate()}`
    return this.jobs.filter((j) => {
      if (!j.sentAt) return false
      const s = new Date(j.sentAt)
      return `${s.getFullYear()}-${s.getMonth() + 1}-${s.getDate()}` === key
    }).length
  }

  companiesInCooldown(days) {
    const since = Date.now() - days * 86400000
    const set = new Set()
    for (const j of this.jobs) {
      if (j.status === 'sent' && j.sentAt && j.sentAt >= since && j.company) set.add(j.company)
    }
    return set
  }

  nextBatch(limit, cooldownDays) {
    const blocked = this.companiesInCooldown(cooldownDays)
    return this.queued().filter((j) => !j.company || !blocked.has(j.company)).slice(0, limit)
  }

  top(n = 8) {
    return [...this.jobs].filter((j) => j.final !== null).sort((a, b) => (b.final || 0) - (a.final || 0)).slice(0, n)
  }
}
