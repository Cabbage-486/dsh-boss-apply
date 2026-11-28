/**
 * 浏览器层：真实 Chrome/Edge + 持久化配置目录，保留登录态。
 *
 * 注意 BOSS 会对自动化会话做静默拦截：页面 HTTP 200 但 body 为空。
 * 所以每次导航后都做一次「正文长度」体检，读不到就直接报错，
 * 而不是继续盲目点击——盲目点击才是封号的主要原因。
 */
import { PROFILE_DIR, ensureDir } from './store.js'

/**
 * playwright 用动态导入：没装它的时候插件仍能正常挂载，
 * 只有真正要开浏览器的工具（login/fetch/send）才报错并给出安装命令。
 */
async function loadChromium() {
  try {
    const mod = await import('playwright')
    return mod.chromium
  } catch {
    throw new Error(
      '缺少 playwright。请在插件目录执行 `npm install` 或 `npm i playwright`，' +
        '或在 DSH 里用 `dsh plugin add dsh-boss-apply` 让包管理器自动装依赖。',
    )
  }
}

const HOME = 'https://www.zhipin.com'

export class BlockedError extends Error {}

export class Browser {
  constructor(cfg, log = () => {}) {
    this.cfg = cfg
    this.log = log
    this.ctx = null
    this.page = null
    this.bcfg = cfg.browser || {}
  }

  async open() {
    const chromium = await loadChromium()
    ensureDir(PROFILE_DIR)
    const vp = { width: 1440, height: 900 }
    const args = ['--disable-blink-features=AutomationControlled', '--disable-popup-blocking', '--lang=zh-CN']
    this.ctx = await chromium.launchPersistentContext(PROFILE_DIR, {
      channel: this.bcfg.channel || 'chrome',
      headless: Boolean(this.bcfg.headless),
      slowMo: Number(this.bcfg.slowMo || 0),
      viewport: vp,
      locale: 'zh-CN',
      args,
    })
    this.page = this.ctx.pages()[0] || (await this.ctx.newPage())
    this.page.setDefaultTimeout(45000)
    return this
  }

  async close() {
    try {
      if (this.ctx) await this.ctx.close()
    } catch {
      /* ignore */
    }
  }

  async loggedIn() {
    const cookies = await this.ctx.cookies()
    const names = new Set(cookies.map((c) => c.name))
    return (this.cfg.selectors.loginCookies || []).some((f) => names.has(f))
  }

  async login(timeoutSec = 300, onEvent = () => {}) {
    await this.page.goto('https://www.zhipin.com/web/user/?ka=header-login', { waitUntil: 'domcontentloaded' })
    onEvent('已打开登录页，请用 BOSS 直聘 App 扫码（窗口不要关）')
    const deadline = Date.now() + timeoutSec * 1000
    while (Date.now() < deadline) {
      if (await this.loggedIn()) {
        onEvent('登录成功，会话已保存到 ~/.dsh/boss-apply/profile')
        return true
      }
      await this.sleep(2000)
    }
    return false
  }

  sleep(ms) {
    return new Promise((r) => setTimeout(r, ms))
  }

  async bodyLen() {
    try {
      return await this.page.evaluate(() => (document.body ? document.body.innerText.length : 0))
    } catch {
      return 0
    }
  }

  async waitContent(minLen = 40, timeoutSec = 20) {
    const deadline = Date.now() + timeoutSec * 1000
    while (Date.now() < deadline) {
      if (this.page.url().startsWith('about:')) {
        await this.sleep(600)
        continue
      }
      if ((await this.bodyLen()) >= minLen) return true
      await this.sleep(700)
    }
    return false
  }

  blocked() {
    return new BlockedError(
      '页面是空白的，内容读不到。这通常意味着账号被临时限制（平台对自动化会话的静默拦截）。\n' +
        '处理办法：\n' +
        '  1) 先用自己的浏览器打开 www.zhipin.com，确认能否正常浏览；\n' +
        '  2) 能正常浏览说明只是自动化会话被挡，停 12–24 小时再试；\n' +
        '  3) 不能则先完成平台要求的验证。',
    )
  }

  async firstVisible(selectors, timeoutSec = 8) {
    const deadline = Date.now() + timeoutSec * 1000
    while (Date.now() < deadline) {
      for (const sel of selectors) {
        try {
          const loc = this.page.locator(sel).first()
          if ((await loc.count()) && (await loc.isVisible())) return loc
        } catch {
          /* 选择器语法或页面变化，跳过 */
        }
      }
      await this.sleep(350)
    }
    return null
  }

  async openJob(url) {
    if (!url) throw new Error('职位缺少 URL')
    await this.page.goto(url, { waitUntil: 'domcontentloaded' })
    await this.sleep(1200 + Math.random() * 1400)
    if (!(await this.waitContent(30, 8))) throw this.blocked()
  }

  async clickChat(dryRun = false) {
    const loc = await this.firstVisible(this.cfg.selectors.chatButton, 10)
    if (!loc) return { ok: false, detail: '没找到「立即沟通」按钮：可能已沟通过，或页面结构变了' }
    if (dryRun) return { ok: true, detail: 'dry-run：找到按钮，未点击' }

    const before = new Set(this.ctx.pages())
    await loc.click()

    let target = null
    const deadline = Date.now() + 12000
    while (Date.now() < deadline) {
      await this.sleep(600)
      const fresh = this.ctx.pages().filter((p) => !before.has(p))
      if (fresh.length) {
        target = fresh[fresh.length - 1]
        break
      }
      if ((await this.bodyLen()) > 40 && !this.page.url().startsWith('about:')) break
    }
    if (target) {
      this.page = target
      this.page.setDefaultTimeout(45000)
      try {
        await this.page.waitForLoadState('domcontentloaded', { timeout: 15000 })
      } catch {
        /* ignore */
      }
    }
    if (!(await this.waitContent(30, 12))) {
      return { ok: false, detail: '点击后页面空白：可能被风控，也可能消息已发出但页面没跳转' }
    }
    return { ok: true, detail: `已点击立即沟通 → ${this.page.url()}` }
  }

  async sendMessage(text, dryRun = false) {
    const box = await this.firstVisible(this.cfg.selectors.chatInput, 15)
    if (!box) return { ok: false, detail: `没找到聊天输入框（当前页 ${this.page.url()}）` }
    if (dryRun) return { ok: true, detail: `dry-run：将发送「${text}」` }

    await box.click()
    for (const ch of text) {
      await box.type(ch, { delay: 25 + Math.random() * 65 })
    }
    await this.sleep(600 + Math.random() * 800)

    const btn = await this.firstVisible(this.cfg.selectors.sendButton, 2.5)
    if (btn) await btn.click()
    else await box.press('Enter')

    await this.sleep(1200 + Math.random() * 1000)
    let remaining = ''
    try {
      remaining = (await box.innerText()).trim()
    } catch {
      /* ignore */
    }
    const ok = remaining.length < text.length * 0.5
    return { ok, detail: ok ? '已发送' : `发送后输入框仍有内容（${remaining.slice(0, 30)}…），请人工确认` }
  }

  async status() {
    if (!this.ctx) {
      return {
        loggedIn: false,
        note: '浏览器未启动；运行 boss_login 打开浏览器扫码，或直接运行 boss_send 时会自动拉起',
      }
    }
    return { loggedIn: await this.loggedIn(), url: this.page ? this.page.url() : '' }
  }

  static home() {
    return HOME
  }
}
