/**
 * dsh-boss-apply — BOSS直聘实习岗自动投递插件 for DeepSeek Harness.
 *
 * 流程：import（拿职位列表）→ fetch（补全 JD 正文）→ score（模型打分，边界打两次）
 *      → greet（按 JD 定制招呼语，带事实校验）→ send（点「立即沟通」并发送）
 *
 * 设计边界：
 * - 只发第一条消息，后续聊天由本人接手；
 * - 默认 dryRun，不会误发；
 * - 打分/话术走 DSH 自己的模型路由（ctx.llm），插件不持有任何 API Key；
 * - 每日封顶、同公司冷却、随机间隔，遇风控（空白页）立即停手。
 */
import { defineTool } from '@deepseek-ai/dsh-tools'
import { readFileSync } from 'node:fs'
import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { BASE_DIR, EXPORT_DIR, Store, loadConfig, saveConfig, ensureDir, cityCode } from './store.js'
import { Browser } from './browser.js'
import { runBatch } from './runner.js'
import { ensureProfile, profilePath, loadFacts, hardFilter, scoreJob, generateGreeting } from './scoring.js'

export const name = 'boss-apply'
export const inject = ['tools', 'systemPrompt', 'llm']

const SECTION_ORDER = 165

export const GUIDANCE =
  '本机已安装 dsh-boss-apply 插件（BOSS直聘实习岗自动投递）：按事实卡给岗位打分（≥阈值才投），' +
  '对达标岗位点「立即沟通」并发送定制招呼语，只发第一条消息、后续人工接手。' +
  '工具：boss_status（看板）、boss_login（扫码登录）、boss_import（导入职位列表）、' +
  'boss_fetch（补全 JD 正文）、boss_score（打分）、boss_greet（生成招呼语）、' +
  'boss_send（执行投递，默认演练）、boss_report（统计）。' +
  '数据在 ~/.dsh/boss-apply/：config.json、jobs.json、profile.md（简历事实卡，必须由用户核对）。' +
  '限制：真实浏览器操作，触发平台风控（页面空白）会立刻停止；仅限本人账号低频使用。'

const text = (t) => [{ type: 'text', text: t }]

const OUT = (render) => ({
  schema: {
    type: 'object',
    additionalProperties: false,
    properties: {
      ok: { type: 'boolean', required: true },
      value: { type: 'object', additionalProperties: true, properties: {} },
    },
  },
  render,
})

const fail = (e) => ({ ok: false, value: { error: String((e && e.message) || e) } })

// ---------------------------------------------------------------- tools
function statusTool(store, cfg) {
  return defineTool({
    name: 'boss_status',
    description: '查看 dsh-boss-apply 状态：职位数量、待打分/队列/已发统计、今日已发、简历事实卡路径、数据目录、当前配置要点。不启动浏览器。',
    parameters: {},
    output: OUT((_a, v) => {
      const q = v.value || {}
      if (!v.ok) return text('❌ ' + q.error)
      const c = q.counts || {}
      return text(
        [
          `职位总数：${c.total ?? 0}（待打分 ${c.new ?? 0} / 队列 ${c.queued ?? 0} / 已发 ${c.sent ?? 0} / 淘汰 ${c.rejected ?? 0} / 失败 ${c.failed ?? 0}）`,
          `今日已发：${q.sentToday ?? 0} / 上限 ${q.dailySend}`,
          `事实卡：${q.profilePath}`,
          `数据目录：${q.dataDir}`,
          `目标城市：${(q.cities || []).join('、') || '未配置'}`,
          `匹配阈值：${q.threshold} 分；浏览器：${q.channel}；默认 dryRun：${q.dryRun ? '是' : '否'}`,
        ].join('\n'),
      )
    }),
    async execute() {
      try {
        const counts = store.counts()
        return {
          ok: true,
          value: {
            counts,
            sentToday: store.sentToday(),
            dailySend: cfg.pace.dailySend,
            profilePath: profilePath(),
            dataDir: BASE_DIR,
            cities: (cfg.targets.cities || []).map((c) => (typeof c === 'object' ? c.name : c)),
            threshold: cfg.match.threshold,
            channel: cfg.browser.channel,
            dryRun: cfg.dryRun !== false,
          },
        }
      } catch (e) {
        return fail(e)
      }
    },
  })
}

function loginTool(cfg) {
  return defineTool({
    name: 'boss_login',
    description: '打开真实浏览器让用户用 BOSS 直聘 App 扫码登录。登录态持久保存到 ~/.dsh/boss-apply/profile，之后无需重复扫码。会阻塞等待扫码完成。',
    parameters: {
      timeoutSec: { type: 'number', description: '等待扫码的超时秒数，默认 300' },
      channel: { type: 'string', description: '浏览器内核：chrome（默认）或 msedge' },
    },
    output: OUT((_a, v) => text(v.ok ? '✅ 登录成功，会话已保存' : '❌ 未完成登录：' + (v.value.error || '超时'))),
    async execute(args) {
      const conf = { ...cfg, browser: { ...cfg.browser } }
      if (args.channel) conf.browser.channel = args.channel
      const browser = new Browser(conf)
      try {
        await browser.open()
        const ok = await browser.login(Number(args.timeoutSec) || 300)
        return { ok, value: { loggedIn: ok, error: ok ? undefined : '等待超时或未检测到登录态' } }
      } catch (e) {
        return fail(e)
      } finally {
        await browser.close()
      }
    },
  })
}

function importTool(store) {
  return defineTool({
    name: 'boss_import',
    description: '导入职位列表（不联网）。可传 JSON 文件路径，或直接传 jobs 数组。字段：title/company/city/salary/url/jd（jd 可后补，用 boss_fetch 抓）。兼容 dsh-boss-zhipin 的 jobs.json（jobName/companyName/cityName/salaryDesc/jobUrl）。',
    parameters: {
      path: { type: 'string', description: 'JSON 文件路径，例如 ~/.dsh/dsh-zhipin/jobs.json' },
      jobs: {
        type: 'array',
        description: '职位数组，元素为对象',
        items: { type: 'object', additionalProperties: true, properties: {} },
      },
    },
    output: OUT((_a, v) =>
      text(v.ok ? `✅ 导入 ${v.value.added} 条（新增 ${v.value.isNew}），库内共 ${v.value.total} 条` : '❌ ' + v.value.error),
    ),
    async execute(args) {
      try {
        let list = Array.isArray(args.jobs) ? args.jobs : null
        if (!list) {
          if (!args.path) throw new Error('请给 path 或 jobs')
          const raw = JSON.parse(readFileSync(String(args.path).replace(/^~/, process.env.USERPROFILE || ''), 'utf8'))
          list = Array.isArray(raw) ? raw : raw.jobs || raw.data || raw.list || []
          if (!Array.isArray(list)) throw new Error('文件里没有找到职位数组')
        }
        let added = 0
        let isNew = 0
        for (const j of list) {
          const norm = {
            extId: j.extId || j.id || j.encryptJobId || j.securityId || '',
            title: j.title || j.jobName || j.name || '',
            company: j.company || j.companyName || j.brandName || '',
            city: j.city || j.cityName || '',
            salary: j.salary || j.salaryDesc || '',
            url: j.url || j.jobUrl || j.link || '',
            jd: j.jd || j.desc || j.jobDesc || j.description || '',
            source: 'import',
          }
          const r = store.upsert(norm)
          added++
          if (r.isNew) isNew++
        }
        store.save()
        return { ok: true, value: { added, isNew, total: store.count } }
      } catch (e) {
        return fail(e)
      }
    },
  })
}

function fetchTool(cfg, store) {
  return defineTool({
    name: 'boss_fetch',
    description: '补全职位描述：对库里缺 JD 的职位逐个打开详情页，抓取正文并保存。真实浏览器操作，带随机间隔，遇风控（空白页）立即停止。',
    parameters: {
      limit: { type: 'number', description: '本次最多抓几条，默认 10' },
      channel: { type: 'string', description: '浏览器内核：chrome / msedge' },
    },
    output: OUT((_a, v) => {
      if (!v.ok) return text('❌ ' + (v.value.error || '失败'))
      return text(`✅ 抓取 ${v.value.done}/${v.value.tried} 条，跳过 ${v.value.skipped} 条${v.value.stopped ? '\n⚠ 已停止：' + v.value.stopped : ''}`)
    }),
    async execute(args) {
      const conf = { ...cfg, browser: { ...cfg.browser } }
      if (args.channel) conf.browser.channel = args.channel
      const limit = Number(args.limit) || 10
      const todo = store.jobs.filter((j) => !j.jd && j.url).slice(0, limit)
      if (!todo.length) return { ok: true, value: { done: 0, tried: 0, skipped: 0 } }

      const browser = new Browser(conf)
      const out = { done: 0, tried: 0, skipped: 0, stopped: '' }
      try {
        await browser.open()
        if (!(await browser.loggedIn())) throw new Error('未登录，请先运行 boss_login')
        for (let i = 0; i < todo.length; i++) {
          const job = todo[i]
          out.tried++
          try {
            await browser.openJob(job.url)
            const jd = await browser.page.locator(conf.selectors.jobDetail[0]).first().innerText()
            const title = await browser.page
              .locator('.job-banner .name, h1')
              .first()
              .innerText()
              .catch(() => '')
            store.update(job.id, {
              jd: String(jd || '').trim(),
              title: job.title || String(title || '').trim(),
            })
            store.save()
            out.done++
          } catch (e) {
            const msg = String((e && e.message) || e)
            if (e && e.constructor && e.constructor.name === 'BlockedError') {
              out.stopped = msg
              break
            }
            out.skipped++
          }
          if (i < todo.length - 1) await new Promise((r) => setTimeout(r, 3000 + Math.random() * 4000))
        }
      } catch (e) {
        return fail(e)
      } finally {
        await browser.close()
      }
      return { ok: true, value: out }
    },
  })
}

function scoreTool(ctx, cfg, store) {
  return defineTool({
    name: 'boss_score',
    description: '给未打分的职位打分：先规则硬过滤（城市/职位名/薪资/黑名单），再用 DSH 的模型判定 0-100 匹配度；落在边界区间的自动打第二遍取均值。达阈值的进入投递队列。',
    parameters: {
      limit: { type: 'number', description: '本批最多处理多少条，默认全部' },
      offline: { type: 'boolean', description: '只用关键词粗筛，不调模型（自测/无模型时用）' },
    },
    output: OUT((_a, v) => {
      if (!v.ok) return text('❌ ' + (v.value.error || '失败'))
      const s = v.value
      const lines = [`检查 ${s.checked} 条：硬过滤淘汰 ${s.hardOut}，进队列 ${s.queued}，未达标 ${s.rejected}，失败 ${s.errors}`]
      for (const r of s.samples || []) lines.push(`  ${r.final} 分 · ${r.title} / ${r.company}`)
      if (s.firstError) lines.push(`  最近一次失败原因：${s.firstError}`)
      return text(lines.join('\n'))
    }),
    async execute(args) {
      try {
        const limit = Number(args.limit) || 0
        const pending = store.pendingScore(limit)
        const stats = { checked: 0, hardOut: 0, queued: 0, rejected: 0, errors: 0, samples: [] }
        for (const job of pending) {
          stats.checked++
          const hf = hardFilter(job, cfg)
          if (!hf.pass) {
            store.update(job.id, { status: 'rejected', hardReason: hf.reason })
            stats.hardOut++
            continue
          }
          try {
            const res = await scoreJob(ctx, cfg, job, { offline: Boolean(args.offline) })
            const status = res.final >= Number(cfg.match.threshold) ? 'queued' : 'rejected'
            store.update(job.id, { ...res, status, hardReason: '通过' })
            if (status === 'queued') stats.queued++
            else stats.rejected++
            if (stats.samples.length < 8) stats.samples.push({ ...res, title: job.title, company: job.company })
          } catch (e) {
            stats.errors++
            if (stats.errors === 1) stats.firstError = String((e && e.message) || e)
          }
          store.save()
        }
        if (stats.errors && stats.checked === stats.errors) {
          return { ok: false, value: { ...stats, error: stats.firstError || '全部失败' } }
        }
        return { ok: true, value: stats }
      } catch (e) {
        return fail(e)
      }
    },
  })
}

function greetTool(ctx, cfg, store) {
  return defineTool({
    name: 'boss_greet',
    description: '为队列里的职位生成定制招呼语：只能引用事实卡内容，出现卡外数字会被质检拦下并重写，两次不合格退回模板。生成结果只入库，不发送。',
    parameters: { limit: { type: 'number', description: '本批最多生成几条，默认全部' } },
    output: OUT((_a, v) => {
      if (!v.ok) return text('❌ ' + (v.value.error || '失败'))
      const lines = [`已生成 ${v.value.done} 条（模板兜底 ${v.value.fallback} 条）`]
      for (const s of v.value.samples || []) lines.push(`· ${s.title}：${s.text}`)
      return text(lines.join('\n'))
    }),
    async execute(args) {
      try {
        const todo = store.queuedWithoutGreeting(Number(args.limit) || 0)
        const out = { done: 0, fallback: 0, samples: [] }
        for (const job of todo) {
          const res = await generateGreeting(ctx, cfg, job)
          store.update(job.id, { greeting: res.text })
          store.save()
          out.done++
          if (res.source !== 'llm') out.fallback++
          if (out.samples.length < 5) out.samples.push({ title: job.title, text: res.text })
        }
        return { ok: true, value: out }
      } catch (e) {
        return fail(e)
      }
    },
  })
}

function sendTool(cfg, store, config) {
  return defineTool({
    name: 'boss_send',
    description: '执行投递：逐个打开队列里的职位，点「立即沟通」并发送已生成的招呼语。默认 dryRun（只演练不真发）；真实发送需显式 live=true。受每日上限、时间窗、同公司冷却、随机间隔约束。遇风控立即停止。',
    parameters: {
      limit: { type: 'number', description: '本次最多几封，默认取配置 perRun' },
      live: { type: 'boolean', description: 'true=真实发送；省略时读配置 dryRun（默认演练）' },
      ignoreWindow: { type: 'boolean', description: '不在投递时间窗内也强行运行' },
      channel: { type: 'string', description: '浏览器内核：chrome / msedge' },
    },
    output: OUT((_a, v) => {
      const q = v.value || {}
      if (!v.ok) return text('❌ 未执行：' + (q.reason || q.error || '失败'))
      return text(
        `✅ 完成：成功 ${q.sent ?? 0}，失败 ${q.failed ?? 0}，跳过 ${q.skipped ?? 0}，异常 ${q.errors ?? 0}` +
          (q.reason ? `\n⚠ ${q.reason}` : ''),
      )
    }),
    async execute(args) {
      const conf = { ...cfg, browser: { ...cfg.browser } }
      if (args.channel) conf.browser.channel = args.channel
      const live = args.live === undefined ? config.dryRun === false : Boolean(args.live)
      try {
        const res = await runBatch({
          cfg: conf,
          store,
          limit: Number(args.limit) || 0,
          live,
          ignoreWindow: Boolean(args.ignoreWindow),
          log: (m) => ctxLog.log(m),
        })
        return { ok: res.ok !== false, value: res }
      } catch (e) {
        return fail(e)
      }
    },
  })
}

let ctxLog = { log: () => {} }

function reportTool(store, cfg) {
  return defineTool({
    name: 'boss_report',
    description: '投递看板：各状态数量、今日已发、高分职位 Top 8（含分数与招呼语）。可选导出 CSV 到 ~/.dsh/boss-apply/exports。',
    parameters: { export: { type: 'boolean', description: 'true 时同时导出 CSV' } },
    output: OUT((_a, v) => {
      if (!v.ok) return text('❌ ' + v.value.error)
      const q = v.value
      const lines = [
        `总数 ${q.counts.total}｜待打分 ${q.counts.new}｜队列 ${q.counts.queued}｜已发 ${q.counts.sent}｜淘汰 ${q.counts.rejected}｜今日 ${q.sentToday}/${q.dailySend}`,
      ]
      for (const j of q.top || []) lines.push(`${j.final} 分 · ${j.title} / ${j.company} · ${j.status}`)
      if (q.csv) lines.push('已导出：' + q.csv)
      return text(lines.join('\n'))
    }),
    async execute(args) {
      try {
        const top = store.top(8).map((j) => ({
          final: j.final, title: j.title, company: j.company, status: j.status, greeting: j.greeting,
        }))
        let csv = ''
        if (args.export) {
          ensureDir(EXPORT_DIR)
          const file = join(EXPORT_DIR, `jobs-${new Date().toISOString().slice(0, 10)}.csv`)
          const esc = (s) => '"' + String(s ?? '').replace(/"/g, '""') + '"'
          const rows = [['id', 'title', 'company', 'city', 'salary', 'score', 'status', 'url', 'greeting']]
          for (const j of store.jobs) {
            rows.push([j.id, j.title, j.company, j.city, j.salary, j.final ?? '', j.status, j.url, j.greeting])
          }
          writeFileSync(file, rows.map((r) => r.map(esc).join(',')).join('\n'), 'utf8')
          csv = file
        }
        return { ok: true, value: { counts: store.counts(), sentToday: store.sentToday(), dailySend: cfg.pace.dailySend, top, csv } }
      } catch (e) {
        return fail(e)
      }
    },
  })
}

// ---------------------------------------------------------------- apply
export function apply(ctx, config = {}) {
  ctxLog = { log: (m) => ctx.logger.info('[boss-apply] ' + m) }
  ensureProfile()
  const store = new Store()
  const cfg = loadConfig(config || {})

  // 首次运行把合并后的配置落盘，方便用户直接改文件
  try {
    saveConfig(cfg)
  } catch {
    /* 只读环境忽略 */
  }

  let disposeSection
  ctx.effect(() => {
    if (config.enabled === false) return
    if ((config.announceToAgent ?? true) === false) return
    disposeSection = ctx.systemPrompt.section({
      name: 'plugin:boss-apply',
      order: SECTION_ORDER,
      text: GUIDANCE,
    })
    return () => {
      if (disposeSection) disposeSection()
    }
  }, 'dsh-boss-apply: guidance')

  ctx.effect(() => {
    const tools = [
      statusTool(store, cfg),
      loginTool(cfg),
      importTool(store),
      fetchTool(cfg, store),
      scoreTool(ctx, cfg, store),
      greetTool(ctx, cfg, store),
      sendTool(cfg, store, config),
      reportTool(store, cfg),
    ]
    const disposers = tools.map((t) => ctx.tools.register(t))
    return () => {
      for (const d of disposers) d()
    }
  }, 'dsh-boss-apply: tools')
}
