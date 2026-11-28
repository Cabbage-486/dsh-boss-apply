# dsh-boss-apply

**BOSS 直聘实习岗自动投递插件，为 [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness) 而写。**

按你的简历事实卡给岗位打分 → 达标的自动点「立即沟通」→ 发一条按 JD 定制的招呼语。
**只发第一条消息**，后续聊天由你本人接手。

> 它不是"海投机器人"。设计上的每个取舍都在减少你的账号风险：默认演练、每日封顶、同公司冷却、随机间隔、遇风控立刻停手。

```
import → fetch → score → greet → send → report
拿职位    补 JD    打分     写话术   投递     复盘
```

---

## 为什么是一个 DSH 插件

| 常见的独立脚本 | 这个插件 |
|---|---|
| 自己申请、填写、保管 API Key | 复用 DSH 里已登录/已配置的模型（`ctx.llm`），插件不持有任何密钥 |
| 自己写日志、断点、任务面板 | 用 DSH 的会话、工具调用记录、后台任务 |
| 换模型要改代码 | 在 DSH 设置里换，插件自动跟随 |
| 每次都要开一个终端 | 在对话框里说「给这批岗位打分」，agent 直接调工具 |

---

## 特性

- **事实卡驱动**：所有打分和话术只引用 `~/.dsh/boss-apply/profile.md` 里的内容。话术里出现卡外的数字/项目，会被质检拦下重写，两次不合格退回模板 —— 这是防"AI 编造实习经历"的关键。
- **两遍打分**：45–70 分的边界样本自动打第二遍取均值，把 60 分阈值附近的误判压下去，成本只多 18%。
- **默认演练**：`dryRun: true` 时完整走一遍流程但不点发送。想真发要显式 `live=true`。
- **风控感知**：BOSS 对自动化会话会静默返回空白页。插件每次导航后都做「正文长度」体检，读不到就**立刻停手并说明原因**，不会继续盲目点击 —— 盲目点击才是封号主因。
- **断点续跑**：状态存在 `jobs.json`，中断重跑不会重复打扰同一个 HR；同公司 7 天冷却。
- **零 native 依赖**：不需要 SQLite 编译，一个 JSON 文件搞定。

## 不是什么

- ❌ 不帮你聊天、不替你回复 HR、不自动发附件简历
- ❌ 不绕过滑块验证 —— 遇到就停，等你去浏览器里点
- ❌ 不做多账号、不并发、不改设备指纹
- ❌ 不保证不被风控，平台协议本身禁止自动化

---

## 安装

### 从 npm（发布后）

```bash
dsh plugin add dsh-boss-apply
```

### 从源码

```bash
git clone https://github.com/Cabbage-486/dsh-boss-apply.git
cd dsh-boss-apply
npm install                 # 装 playwright
dsh plugin add link:$PWD    # Windows: dsh plugin add link:%cd%
```

`playwright` 是唯一的外部依赖。**不需要**执行 `playwright install` —— 插件驱动你本机已装的 Chrome / Edge。

装完重启 DSH 实例，插件行会出现在 **设置 → 插件** 里。

### 首次配置

```bash
# 1) 改事实卡（最重要的一步）
notepad %USERPROFILE%\.dsh\boss-apply\profile.md

# 2) 改目标城市/关键词/阈值
notepad %USERPROFILE%\.dsh\boss-apply\config.json
```

---

## 使用

在 DSH 对话框里直接说话就行，agent 会挑合适的工具：

| 你说 | 调用的工具 |
|---|---|
| 「登录一下 BOSS」 | `boss_login` |
| 「把职位雷达爬到的岗位导进来」 | `boss_import` |
| 「补一下这些岗位的 JD」 | `boss_fetch` |
| 「给这批岗位打分」 | `boss_score` |
| 「给达标的写招呼语」 | `boss_greet` |
| 「演练一遍投递」 | `boss_send`（默认 dryRun） |
| 「真的投 10 家」 | `boss_send live=true limit=10` |
| 「看看今天投了多少」 | `boss_report` |

### 推荐节奏

```text
夜间   采集职位（dsh-boss-zhipin 的 zhipin_search，或手工 import）
早上   boss_fetch 补 JD → boss_score 打分 → boss_greet 写话术
上午   boss_send limit=20        （09:30–11:30 时间窗）
下午   boss_send limit=20        （14:00–17:30 时间窗）
晚上   boss_report 复盘
```

一天 60 封、分三次发，比一次发完安全得多。

---

## 工具

| 工具 | 作用 | 会开浏览器 |
|---|---|---|
| `boss_status` | 看板：各状态数量、今日已发、事实卡路径 | 否 |
| `boss_login` | 扫码登录，会话持久保存 | 是 |
| `boss_import` | 导入职位（JSON 路径或数组），兼容 `dsh-boss-zhipin` 的 `jobs.json` | 否 |
| `boss_fetch` | 打开职位详情页，抓 JD 正文存库 | 是 |
| `boss_score` | 硬过滤 + 模型打分（边界打两遍） | 否 |
| `boss_greet` | 生成招呼语 + 事实校验 | 否 |
| `boss_send` | 点「立即沟通」并发送，默认演练 | 是 |
| `boss_report` | 统计 + 导出 CSV | 否 |

---

## 配置

`~/.dsh/boss-apply/config.json`，最常改的几项：

```jsonc
{
  "targets": {
    "cities": ["杭州", "上海"],            // 城市名，内置代码表
    "queries": ["Java 后端 实习"],
    "titleInclude": ["实习", "intern"],    // 职位名必须含其一
    "titleExclude": ["销售", "客服"],       // 命中直接丢弃
    "minSalaryK": 0
  },
  "match": {
    "threshold": 60,        // ≥ 该分才投
    "boundaryLow": 45,      // 45–70 分之间打第二遍
    "boundaryHigh": 70
  },
  "pace": {
    "dailySend": 60,        // 每日上限（平台求职者额度通常 40–100）
    "perRun": 20,
    "minGapSec": 45,
    "maxGapSec": 150,
    "cooldownDays": 7,
    "windows": [["09:30","11:30"], ["14:00","17:30"]],
    "weekdaysOnly": true
  },
  "browser": { "channel": "chrome", "headless": false, "slowMo": 60 },
  "selectors": { "chatButton": ["a:has-text('立即沟通')"] }
}
```

**`dailySend` 别调高。** 平台对求职者每日主动开聊有硬额度，设 120 大概率发到一半被挡，还会给账号打标记。

平台改版导致「找不到按钮」时，改 `selectors` 即可，不用改代码。每个位置支持多个候选，按顺序取第一个可见的。

---

## 数据与隐私

全部在本机 `~/.dsh/boss-apply/`：

```
config.json     配置
jobs.json       职位库（含 JD、分数、话术、状态）
profile.md      简历事实卡 ← 会被发进模型上下文
profile/        浏览器登录态（等同于你的登录凭证，别外传）
exports/        导出的 CSV
```

- 插件不上传任何数据；模型调用走你自己在 DSH 里配置的模型。
- `profile/` 目录泄露等于账号泄露，打包/截图时注意。
- `jobs.json` 含 HR 的公司与职位信息，属于个人信息，用完可删。

---

## 风险与合规

**请先读完再决定用不用。**

1. 使用脚本操作 BOSS 直聘违反其用户协议。被发现的处理从「限制沟通功能」到「封禁账号」不等，手机号会被关联。
2. 本插件只应作用于**你本人的账号**，只投真实岗位，不做批量骚扰。
3. 频率是唯一有效的自保手段：间隔别低于 40 秒，一天别超过 60 封，别在深夜跑。
4. 遇到滑块/验证页，去浏览器窗口里手动点，**不要**接入打码平台 —— 那是最容易被判定为机器人的信号。
5. 作者不对封号、限流、数据丢失承担任何责任。

### 已经踩过的坑（写在这里省你时间）

- **空白页**：点击「立即沟通」后，BOSS 可能把页面导航到 `about:blank`，之后所有页面 HTTP 200 但 `body` 为空。这是静默拦截的特征，不是插件 bug。换 Edge、换全新配置目录、关掉 `navigator.webdriver` 都无效 —— 换上真人浏览器（CDP 接管）也一样。**只能等 IP 冷却（几小时到一天）**，期间用自己的浏览器正常浏览以确认恢复。
- **页面结构**：职位卡片是 `li.job-card-box`，详情是右侧抽屉，按钮是 `a:has-text('立即沟通')`。卡片的 `href` 在 DOM 里为空，只有点击时才由 JS 填入 —— 所以**不能靠 href 直接 goto**，必须点卡片。
- **文件名**：项目里千万不要出现叫 `inspect.js` 的工具文件，它会遮蔽 Node 的 `inspect`，把 playwright 的导入链搞崩。

---

## 开发

```bash
npm install
node --check lib/index.js          # 语法检查
dsh plugin add link:$PWD           # 本地安装（改完要重启 DSH 才生效）
```

结构：

```
lib/index.js    cordis 入口：8 个工具 + 系统提示公告
lib/store.js    JSON 存储、配置合并、城市代码
lib/llm.js      ctx.llm 封装（BlockAssembler + JSON 解析）
lib/scoring.js  事实卡、硬过滤、两遍打分、话术生成与校验
lib/browser.js  Playwright：登录、开详情、点沟通、发送、空白页检测
lib/runner.js   投递节奏：时间窗、限额、冷却、随机间隔
```

改完代码必须重启 DSH 实例才生效（ESM 模块缓存）。

## Roadmap

- [ ] 可选 Web 面板（侧栏「投递台」）
- [ ] 从 `dsh-boss-zhipin` 直接读职位库，省掉一次手工 import
- [ ] 回复率回填，用真实反馈校准打分阈值
- [ ] 多城市并行采集（仍然单账号串行投递）

## 相关

- [dsh-boss-zhipin](https://github.com/zhengjy01/dsh-zhipin) — 职位采集（本插件的好搭档）
- [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness)

## License

MIT
