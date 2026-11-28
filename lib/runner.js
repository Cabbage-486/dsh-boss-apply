/**
 * 投递执行器：控节奏、去重、限额、断点续跑。
 * 安全默认：dryRun 为 true 时只走流程不发消息。
 */
import { Browser } from './browser.js'

export function inWindow(cfg, date = new Date()) {
  const pace = cfg.pace || {}
  if (pace.weekdaysOnly && (date.getDay() === 0 || date.getDay() === 6)) return false
  const cur = date.getHours() * 60 + date.getMinutes()
  for (const [start, end] of pace.windows || []) {
    const [sh, sm] = String(start).split(':').map(Number)
    const [eh, em] = String(end).split(':').map(Number)
    if (cur >= sh * 60 + sm && cur <= eh * 60 + em) return true
  }
  return false
}

function jitter(cfg) {
  const p = cfg.pace || {}
  const lo = Number(p.minGapSec ?? 45)
  const hi = Number(p.maxGapSec ?? 150)
  return (lo + Math.random() * Math.max(0, hi - lo)) * 1000
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

export async function runBatch({ cfg, store, limit = 0, live = false, ignoreWindow = false, log = () => {} }) {
  const pace = cfg.pace || {}
  if (!ignoreWindow && !inWindow(cfg)) {
    return { ok: false, reason: '当前不在投递时间窗内（或周末）。加 ignoreWindow 可强制运行', sent: 0 }
  }

  const cap = Number(pace.dailySend ?? 60)
  const already = store.sentToday()
  const remaining = Math.max(0, cap - already)
  if (remaining === 0) return { ok: false, reason: `今日已达上限 ${cap} 封`, sent: 0 }

  const batchLimit = Math.min(Number(limit) || Number(pace.perRun ?? 20), Number(pace.perRun ?? 20), remaining)
  const batch = store.nextBatch(batchLimit, Number(pace.cooldownDays ?? 7))
  if (!batch.length) {
    return { ok: false, reason: '队列里没有可投递的职位（先跑 boss_score 和 boss_greet）', sent: 0 }
  }

  log(`本次计划 ${batch.length} 封；今日已发 ${already}/${cap}；模式=${live ? '真实发送' : 'DRY-RUN'}`)

  const browser = new Browser(cfg, log)
  const stats = { ok: true, sent: 0, failed: 0, skipped: 0, errors: 0, total: batch.length }
  try {
    await browser.open()
    if (!(await browser.loggedIn())) {
      return { ok: false, reason: '未登录，请先运行 boss_login 扫码', sent: 0 }
    }

    for (let i = 0; i < batch.length; i++) {
      const job = batch[i]
      const text = String(job.greeting || '').trim()
      if (!text) {
        store.update(job.id, { status: 'failed' })
        stats.failed++
        continue
      }
      log(`→ [${i + 1}/${batch.length}] ${job.title} / ${job.company}（${job.final} 分）`)
      try {
        await browser.openJob(job.url)
        const clicked = await browser.clickChat(!live)
        if (!clicked.ok) {
          store.update(job.id, { status: 'skipped' })
          stats.skipped++
          log(`   跳过：${clicked.detail}`)
          continue
        }
        const sent = await browser.sendMessage(text, !live)
        if (sent.ok) {
          store.update(job.id, {
            status: live ? 'sent' : 'queued',
            sentAt: live ? Date.now() : job.sentAt,
          })
          stats.sent++
          log(`   ${live ? '已发' : '演练通过'}：${text.slice(0, 40)}…`)
        } else {
          store.update(job.id, { status: 'failed' })
          stats.failed++
          log(`   失败：${sent.detail}`)
        }
      } catch (e) {
        stats.errors++
        log(`   出错：${String((e && e.message) || e)}`)
        if (e && e.constructor && e.constructor.name === 'BlockedError') {
          store.save()
          return { ...stats, ok: false, reason: String(e.message) }
        }
      }

      if (i < batch.length - 1) {
        const wait = jitter(cfg)
        log(`   …等待 ${Math.round(wait / 1000)} 秒`)
        await sleep(wait)
      }
      const every = Number(pace.pauseEvery ?? 0)
      if (every > 0 && (i + 1) % every === 0 && i < batch.length - 1) {
        log(`   已发 ${i + 1} 封，休息 ${pace.pauseSec} 秒`)
        await sleep(Number(pace.pauseSec ?? 600) * 1000)
      }
    }
  } catch (e) {
    return { ...stats, ok: false, reason: String((e && e.message) || e) }
  } finally {
    store.save()
    await browser.close()
  }

  return stats
}
