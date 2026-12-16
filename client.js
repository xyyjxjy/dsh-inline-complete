/**
 * Client half of the prompt-complete bundle.
 *
 * Three surfaces over one snippet library:
 *  - ghost: while typing, the best match is previewed as grey text right after the
 *    caret (a fixed-position layer measured from the live selection, since the
 *    editor exposes no decoration channel to plugins).
 *  - list: `;`, `Ctrl+Space`, or `ArrowDown` while the ghost is showing expands the
 *    full candidate list above the composer.
 *  - trigger button in the composer tool row: `;` for people who never type it.
 *
 * Text is only ever replaced through InputActions (insertText over a captured span),
 * so an inserted snippet keeps the text after the caret and every reference chip.
 * Copy comes from ctx.locale; colors come from --dsw-alias-* tokens.
 */

window.__ModuleLoader__.load({
  id: 'dsh-inline-complete',
  factory(require) {
    const React = require('react')
    const h = React.createElement

    const NS = 'prompt-complete'
    const STORAGE_KEY = 'dsh.prompt-complete.snippets'
    /** Leading-semicolon trigger, anchored at the caret. */
    const TRIGGER = /(?:^|\s)[;；]([A-Za-z0-9_-]*)$/
    /** Word under the caret: a latin token, or the tail of a CJK run. */
    const WORD = /(?:[A-Za-z][A-Za-z0-9_-]{1,}|[\u4e00-\u9fa5]{2,})$/
    /**
     * Client-side pacing knobs. Defaults match the Host defaults; the Host publishes
     * the actual values on /x-prompt-complete/config so a bundle patch `config:` block
     * can change them without editing this module.
     */
    const SETTINGS = {
      previewChars: 42,
      modelMinChars: 4,
      modelTickMs: 500,
      modelCacheMax: 24,
    }
    /** Pull the live values once at boot; a failure keeps the defaults above. */
    async function loadSettings() {
      try {
        const response = await fetch('/x-prompt-complete/config', {
          headers: { 'x-prompt-complete': '1' },
        })
        if (!response.ok) return
        const next = await response.json()
        if (next && typeof next === 'object') {
          for (const key of Object.keys(SETTINGS)) {
            const value = Number(next[key])
            if (Number.isFinite(value) && value > 0) SETTINGS[key] = Math.round(value)
          }
        }
      } catch (error) {
        /* defaults are good enough when the config route is unavailable */
      }
    }

    const DICT = {
      en: {
        title: 'Snippets',
        hintBrowse: 'Up/Down choose · Tab or Enter insert · Esc close',
        hintGhost: 'Tab insert · Down for the list · Esc ignore',
        hintModel: 'Tab accept · Esc dismiss',
      },
      zh: {
        title: '提示词片段',
        hintBrowse: '↑↓ 选择 · Tab 或回车插入 · Esc 关闭',
        hintGhost: 'Tab 插入 · ↓ 展开列表 · Esc 忽略',
        hintModel: 'Tab 接受 · Esc 忽略',
      },
    }

    /** Same-origin endpoint served by this bundle's Host half. */
    const ENDPOINT = '/x-prompt-complete/suggest'
    /** Continuations already received, keyed by draft prefix. */
    const modelCache = new Map()

    /** Verbose pipeline tracing, enabled by `localStorage['dsh.prompt-complete.debug']='1'`. */
    function trace(...args) {
      try {
        if (window.localStorage.getItem('dsh.prompt-complete.debug') === '1') {
          console.info('[prompt-complete]', ...args)
        }
      } catch (error) {
        /* tracing must never break the composer */
      }
    }

    /**
     * Report one observation to the Host half. This is how a broken Client becomes
     * visible from outside the page: the Host keeps the last reports and serves them
     * on /x-prompt-complete/status. Failures are swallowed by design.
     */
    let reportSeq = 0
    let lastReportAt = 0
    function report(kind, data) {
      try {
        const now = Date.now()
        /* Boot and crash reports always go out; render reports are throttled. */
        if (kind === 'render' && now - lastReportAt < 600) return
        lastReportAt = now
        reportSeq += 1
        fetch('/x-prompt-complete/report', {
          method: 'POST',
          headers: { 'content-type': 'application/json', 'x-prompt-complete': '1' },
          body: JSON.stringify({ kind, seq: reportSeq, ...data }),
          keepalive: true,
        }).catch(() => {})
      } catch (error) {
        /* telemetry must never break the composer */
      }
    }

    /**
     * The settled part of a draft: an unfinished IME or word at the very end is dropped
     * when it follows Chinese text or carries a separator, so `问题是bug` asks about
     * `问题是`. A plain English tail is left alone.
     */
    function settledPrefix(draft) {
      const text = draft.trimEnd()
      const tail = /[A-Za-z'`]+$/.exec(text)
      if (tail === null) return text
      const before = text.slice(0, tail.index)
      if (/[\u4e00-\u9fa5]$/.test(before) || /['`]/.test(tail[0])) {
        return before.trimEnd()
      }
      return text
    }

    /**
     * A snippet only outranks the model on a strong hit: the draft must end in the
     * snippet's own key (a latin word) or sit inside an explicit `;` query. A title
     * substring such as 「测试」 is far too common in ordinary prose to suppress a
     * model continuation.
     */
    function strongHit(items, before) {
      const tail = /([A-Za-z][A-Za-z0-9_-]*)$/.exec(before)
      const latin = tail === null ? '' : tail[1].toLowerCase()
      const semi = /[;；]([A-Za-z0-9_-]*)$/.exec(before)
      const explicit = semi === null ? null : semi[1].toLowerCase()
      return items.some(item => {
        const key = item.key.toLowerCase()
        if (explicit !== null) return key.startsWith(explicit)
        return latin !== '' && key.startsWith(latin)
      })
    }

    /** Built-in snippets; a localStorage array under STORAGE_KEY overrides them. */
    const DEFAULT_SNIPPETS = [
      {
        key: 'review',
        title: '代码审查',
        text: '请审查下面的代码，按严重程度从高到低列出问题：\n'
          + '1. 正确性与边界条件（空值、越界、异常路径）\n'
          + '2. 并发与资源释放（锁粒度、句柄泄漏）\n'
          + '3. 可读性与命名\n'
          + '4. 可以保留的地方\n\n'
          + '代码：\n```\n<粘贴代码>\n```\n',
      },
      {
        key: 'debug',
        title: '定位 bug',
        text: '我在定位一个 bug，先不要改代码。\n现象：<贴日志/报错>\n复现步骤：<步骤>\n预期：<预期行为>\n\n请先给出 3 个最可能的根因假设，按可能性排序，并说明每个假设要用什么最小验证手段确认。\n',
      },
      {
        key: 'refactor',
        title: '重构方案',
        text: '请为下面的模块设计重构方案：\n- 现状与痛点：<描述>\n- 不能破坏的行为：<约束>\n\n输出：目标结构、分步迁移计划（每步可独立提交、可回滚）、每步的验证方式。不要给一次性大改的补丁。\n',
      },
      {
        key: 'test',
        title: '补测试',
        text: '为下面的实现补单元测试，覆盖：正常路径、边界值、错误路径、并发或重入（如适用）。\n要求：用现成的测试框架，命名说明被测行为，不要 mock 被测对象本身。\n\n实现：\n```\n<粘贴实现>\n```\n',
      },
      {
        key: 'explain',
        title: '解释代码',
        text: '解释下面这段代码，分三层：\n1. 它做了什么（对外行为）\n2. 它怎么做的（关键机制、数据结构）\n3. 它哪里容易出错（坑与不变量）\n\n代码：\n```\n<粘贴代码>\n```\n',
      },
      {
        key: 'commit',
        title: '提交信息',
        text: '根据下面的 diff 写一条提交信息：标题一行（不超过 50 字符，动词开头，说明为什么改），空行后是正文（说明影响面与迁移注意点）。不要罗列改动文件。\n\n```\n<粘贴 diff>\n```\n',
      },
      {
        key: 'plan',
        title: '拆任务',
        text: '把目标拆成可执行任务清单：\n目标：<一句话>\n\n要求：每项任务包含改动位置、完成判据、依赖关系；标出可以并行和必须先做的；总步数控制在 8 项以内。\n',
      },
      {
        key: 'rca',
        title: '故障复盘',
        text: '写一份故障复盘，结构：时间线、直接影响、根因（技术 + 流程）、为什么没被更早发现、已做的修复、待做的改进（带负责人和截止）。语气克制，不要归因到个人。\n\n材料：<贴日志与时间点>\n',
      },
      {
        key: 'sql',
        title: 'SQL 优化',
        text: '优化下面这条查询：\n1. 指出耗时来源（扫描行数、回表、排序、函数下推）\n2. 给出改写后的 SQL\n3. 给出需要的索引（含列顺序理由）\n4. 说明改写会带来的语义风险\n\n```sql\n<粘贴 SQL>\n```\n',
      },
      {
        key: 'prd',
        title: '需求细化',
        text: '把下面这句需求细化成可开发的需求说明：\n需求：<一句话>\n\n包含：用户场景、主流程与分支、边界与异常、数据结构变化、验收标准（可测）、明确不做的范围。\n',
      },
      {
        key: 'repro',
        title: '复现步骤',
        text: '把这个问题整理成可复现的工单：\n- 环境（版本、系统、配置）\n- 最短复现步骤（编号，每步一个动作）\n- 实际结果 / 期望结果\n- 频率与影响面\n- 已排除的可能\n\n材料：<贴现象>\n',
      },
      {
        key: 'api',
        title: '接口设计',
        text: '设计这个接口：\n用途：<一句话>\n调用方：<谁调>\n\n输出：请求/响应结构（字段、类型、可空性）、错误码与语义、幂等与重试约定、分页与限流、向后兼容与版本策略。指出你认为我会忽略的两种边界情况。\n',
      },
      {
        key: 'perf',
        title: '性能分析',
        text: '分析下面的性能问题，不要先给结论：\n现象：<比如 P99 从 80ms 涨到 900ms>\n数据：<贴 profile / 火焰图 / 监控截图>\n\n按这条线索走：先定位瓶颈在哪一层（CPU / IO / 锁 / GC / 网络），再给出可验证的假设和最小复现手段，最后才谈优化方案。\n',
      },
      {
        key: 'log',
        title: '日志排查',
        text: '从下面的日志里找异常，先不要猜：\n```\n<贴日志>\n```\n\n输出：异常发生的时间线、第一条可疑日志、它与后续错误的因果关系、需要补采的字段、以及下一步该看哪个指标或哪段代码。\n',
      },
      {
        key: 'regex',
        title: '正则解释',
        text: '解释这个正则，逐段拆开：\n```\n<粘贴正则>\n```\n\n1. 每个分组的含义\n2. 它能匹配什么、明确不能匹配什么\n3. 三个容易误匹配的输入\n4. 如果要做同样的校验，有没有更可读的写法\n',
      },
      {
        key: 'shell',
        title: '命令解释',
        text: '解释这条命令，并说明风险：\n```\n<粘贴命令>\n```\n\n1. 逐参数含义\n2. 它会改动什么（文件、网络、进程）\n3. 在什么情况下会造成不可逆后果\n4. 一个更安全的等价写法\n',
      },
      {
        key: 'deploy',
        title: '发布清单',
        text: '为这次发布列一份上线清单：\n改动：<概述>\n影响面：<服务/用户>\n\n包含：上线前检查、灰度顺序与观察指标、回滚触发条件与回滚步骤、需要提前通知的人、上线后 30 分钟内要看的数据。\n',
      },
      {
        key: 'rollback',
        title: '回滚方案',
        text: '为这次变更设计回滚方案，要求：\n- 明确回滚的判定条件（什么指标出现就回滚）\n- 分步骤、每步可验证\n- 说明数据与状态是否可回滚（不可回滚的部分要提前隔离）\n- 给出回滚后如何确认系统真的恢复\n\n变更：<描述>\n',
      },
      {
        key: 'monitor',
        title: '监控指标',
        text: '为这个功能设计监控：\n功能：<一句话>\n\n给出：3 个必须有的业务指标、每个指标的采集点与告警阈值、2 个提前暴露问题的先行指标、以及一条能一眼看出"是不是这个功能挂了"的看板布局建议。\n',
      },
      {
        key: 'incident',
        title: '故障通告',
        text: '写一条对外故障通告：\n影响：<谁受影响、什么功能>\n现状：<已恢复/处理中>\n\n要求：先说影响和现状，再说原因（不确定就写"正在定位"），给出下次更新时间，不承诺未确定的修复时间，不用技术黑话。\n',
      },
      {
        key: 'prdesc',
        title: 'PR 描述',
        text: '为这个改动写 PR 描述：\n动机（为什么改）、改动要点（3 条以内）、影响面与风险、验证方式（怎么证明它有效）、reviewer 需要重点看的地方。\n\n不要复述 diff。材料：<贴 diff 或改动说明>\n',
      },
      {
        key: 'changelog',
        title: '更新日志',
        text: '把这些改动整理成更新日志：\n<贴 commit 列表>\n\n分组：新增 / 改进 / 修复 / 破坏性变更。每条一句话，面向使用者说清"我能得到什么"，破坏性变更要写迁移动作。\n',
      },
      {
        key: 'readme',
        title: '写 README',
        text: '为这个项目写 README：\n项目：<一句话>\n\n结构：一句话说明它解决什么问题、安装、最小可用示例（可直接复制运行）、核心概念、常见问题、许可证。示例要真实可跑，不要占位符。\n',
      },
      {
        key: 'doc',
        title: '写文档',
        text: '为下面的代码/模块写文档：\n```\n<粘贴代码>\n```\n\n包含：它解决什么问题、公开接口与参数语义、使用示例、不变量与调用约束、常见误用。只写代码里能验证的事实，不要编造行为。\n',
      },
      {
        key: 'polish',
        title: '中文润色',
        text: '润色下面这段文字，保持原意与信息量：\n\n<粘贴文字>\n\n要求：去掉套话与重复、把长句拆短、动词优先于名词化、该用术语的地方不口语化。改完给出改动说明（不超过 3 条）。\n',
      },
      {
        key: 'translate',
        title: '翻译',
        text: '把下面的内容翻译成<目标语言>：\n\n<粘贴内容>\n\n要求：术语保留原文并首次出现时加括号注释、代码与命令不翻译、保持原文的信息密度，不要增加解释。译完列出 3 个你不确定的术语选择。\n',
      },
      {
        key: 'summary',
        title: '长文摘要',
        text: '总结下面的长文：\n\n<粘贴内容>\n\n输出三层：一句话结论、5 条要点（可独立阅读）、作者的关键论证链与它的薄弱环节。不要复述原文句子。\n',
      },
      {
        key: 'outline',
        title: '文章大纲',
        text: '为这个主题写一份文章大纲：\n主题：<一句话>\n读者：<谁看>\n篇幅：<大约多少字>\n\n要求：先给一句话主旨，再给分节（每节一句论点 + 支撑材料类型），标出读者最可能卡住的地方并说明在哪一节解决它。\n',
      },
      {
        key: 'email',
        title: '写邮件',
        text: '写一封邮件：\n收件人：<谁>\n目的：<要对方做什么>\n\n要求：第一段说清请求与截止时间，第二段给背景（不超过 3 句），最后给一个明确的下一步。语气专业但不客套，不要"您好，见信好"这类开场。\n',
      },
      {
        key: 'minutes',
        title: '会议纪要',
        text: '把这场会议整理成纪要：\n<贴录音转写或笔记>\n\n输出：结论（先写）、决议事项（带负责人与时间）、待确认问题、下次会议前要完成的动作。没形成结论的地方明确写"未决"，不要替人补结论。\n',
      },
      {
        key: 'research',
        title: '技术选型',
        text: '帮我做技术选型：\n场景：<描述>\n候选：<A / B / C>\n\n输出：对比维度表（性能、生态、学习成本、运维成本、锁定风险）、每个维度给权重和评分理由、明确推荐一个并说明它在什么条件下会变成错误选择。\n',
      },
      {
        key: 'compare',
        title: '方案对比',
        text: '对比这两个方案，不要只列优缺点：\nA：<描述>\nB：<描述>\n\n输出：它们在什么前提下各自最优、切换成本、可逆性、以及"先做 A 再迁到 B"是否可行。最后给一个明确的建议。\n',
      },
      {
        key: 'estimate',
        title: '估时',
        text: '为这件事估时：\n任务：<描述>\n\n输出：拆到半天粒度的子任务、每项的最可能/最坏估计、最不确定的那一项以及它为什么会超、需要提前确认的外部依赖。区间比单点更有用。\n',
      },
      {
        key: 'risk',
        title: '风险评估',
        text: '评估这个方案的风险：\n方案：<描述>\n\n输出：按"发生概率 × 影响"排序的风险表、每条的前兆信号（怎么提前知道它发生了）、缓解动作、以及哪一条是即使概率低也必须提前处理的。\n',
      },
      {
        key: 'data',
        title: '数据分析',
        text: '分析这份数据：\n<贴数据或描述字段>\n问题：<想搞清楚什么>\n\n要求：先说明你会怎么验证数据的可信度，再给分析路径，结论必须区分"相关"和"因果"，指出样本里可能存在的偏差。\n',
      },
      {
        key: 'chart',
        title: '图表建议',
        text: '这批数据该用什么图：\n数据：<字段与量级>\n要说明的结论：<一句话>\n\n给出：首选图表类型与理由、被否掉的类型及原因、需要强调的视觉层级、以及一个容易误导读者的画法提醒。\n',
      },
      {
        key: 'slide',
        title: 'PPT 大纲',
        text: '为这次汇报做 PPT 大纲：\n主题：<一句话>\n听众：<谁>\n时长：<多少分钟>\n\n要求：每页一句标题即结论、给每页的核心图表或论据、标出必须留白的页、最后一页是明确的决策请求而不是"谢谢"。\n',
      },
      {
        key: 'teach',
        title: '讲解概念',
        text: '给我讲清这个概念：<概念>\n我的背景：<已知什么>\n\n要求：先用一个类比建立直觉，再给精确定义，然后指出类比在哪里失效，最后给一个能自己动手验证的小实验。不要从历史讲起。\n',
      },
      {
        key: 'quiz',
        title: '出题自测',
        text: '围绕这个主题出 8 道题考我：\n主题：<范围>\n难度：<入门/中级/进阶>\n\n要求：4 道概念题、3 道需要推理的应用题、1 道容易踩坑的陷阱题。先只给题目，等我答完再逐题批改并指出我的错误属于哪类误解。\n',
      },
      {
        key: 'paper',
        title: '论文精读',
        text: '精读这篇论文：\n<贴摘要或全文>\n\n输出：它要解决什么问题、核心方法一句话、实验设计的强项与漏洞、结论的适用边界、以及如果让我复现，最可能失败的一步。\n',
      },
      {
        key: 'crcheck',
        title: '评审清单',
        text: '为这个仓库定一份 code review 清单：\n技术栈：<语言/框架>\n\n要求：按"必须先过"到"建议改"分层，每条给判定标准（能一眼判断对错），包含并发、错误处理、边界、日志、测试、可观测性。不要写"代码要清晰"这种无法检查的条目。\n',
      },
      {
        key: 'okr',
        title: 'OKR 拆解',
        text: '把目标拆成 OKR：\n目标：<一句话>\n周期：<一季度/半年>\n\n要求：1 个 O，3 个 KR（每个 KR 必须是可量化的结果而非动作），给每个 KR 的基线值、目标值与测量方式，指出哪个 KR 最可能被"刷"而失真。\n',
      },
      {
        key: 'decision',
        title: '决策记录',
        text: '把这次决策写成 ADR：\n决策：<做了什么选择>\n\n结构：背景与约束、考虑过的选项（含被否的及原因）、最终决定、预期后果（好的与坏的）、什么情况下需要重新审视这个决定。\n',
      },
    ]

    let localeId = 'zh'
    const watchers = new Set()

    function t(key) {
      const active = DICT[localeId] || DICT.en
      return active[key] !== undefined ? active[key] : DICT.en[key] !== undefined ? DICT.en[key] : key
    }

    /** Read user snippets from localStorage, falling back to the built-ins. */
    function snippets() {
      try {
        const raw = window.localStorage.getItem(STORAGE_KEY)
        if (raw) {
          const parsed = JSON.parse(raw)
          if (Array.isArray(parsed)) {
            const clean = parsed
              .filter(item => item && typeof item.text === 'string' && typeof item.key === 'string')
              .map(item => ({
                key: String(item.key),
                title: typeof item.title === 'string' ? item.title : String(item.key),
                text: item.text,
              }))
            if (clean.length > 0) return clean
          }
        }
      } catch (error) {
        /* A malformed local override must never break the composer. */
      }
      return DEFAULT_SNIPPETS
    }

    /**
     * Rank snippets for one query. The key is tried first (exact, prefix, containment),
     * then the title. A CJK query is a word tail, so its last two or three characters are
     * probed against titles as well: `请审查` should still find `代码审查`.
     */
    function rank(items, query, allowTitle) {
      const q = query.toLowerCase()
      if (q === '') return items
      const probes = [q]
      if (/[\u4e00-\u9fa5]/.test(query)) {
        if (query.length > 2) probes.push(query.slice(-2).toLowerCase())
        if (query.length > 3) probes.push(query.slice(-3).toLowerCase())
      }
      const matchesTitle = title => allowTitle && probes.some(probe => title.includes(probe))
      const scored = []
      for (const item of items) {
        const key = item.key.toLowerCase()
        const title = item.title.toLowerCase()
        let score = -1
        if (key === q) score = 0
        else if (key.startsWith(q)) score = 1
        else if (key.includes(q)) score = 2
        else if (matchesTitle(title)) score = 3
        if (score >= 0) scored.push({ item, score })
      }
      scored.sort((a, b) => a.score - b.score)
      return scored.map(entry => entry.item)
    }

    /** First line of a snippet, clipped for the ghost preview. */
    function preview(item) {
      const firstLine = item.text.split('\n').find(line => line.trim() !== '') || item.text
      const trimmed = firstLine.trim()
      return trimmed.length > SETTINGS.previewChars ? trimmed.slice(0, SETTINGS.previewChars) + '…' : trimmed
    }

    const rowStyle = {
      display: 'flex',
      alignItems: 'baseline',
      gap: 8,
      padding: '6px 8px',
      borderRadius: 6,
      cursor: 'pointer',
    }

    const keyStyle = {
      fontFamily: 'ui-monospace, SFMono-Regular, Menlo, Consolas, monospace',
      fontSize: 12,
      color: 'var(--dsw-alias-brand-primary)',
      flex: '0 0 auto',
    }

    const titleStyle = {
      fontSize: 12,
      color: 'var(--dsw-alias-label-secondary)',
      overflow: 'hidden',
      textOverflow: 'ellipsis',
      whiteSpace: 'nowrap',
    }

    function PromptComplete(props) {
      /* A slot contract that lost its input channel must degrade to an inert entry,
         never to a crashed slot entry that blanks the composer surface. */
      const useInput = typeof props.useInput === 'function'
        ? props.useInput
        : selector => selector({ draft: '', phase: 'plain', draftRev: 0 })
      const inputActions = props.inputActions
      const sessionId = props.sessionId

      const selectDraft = React.useCallback(state => state.draft, [])
      const selectRev = React.useCallback(state => state.draftRev, [])
      const selectPhase = React.useCallback(state => state.phase, [])
      const draft = useInput(selectDraft) || ''
      const draftRev = useInput(selectRev)
      const phase = useInput(selectPhase)

      const [caret, setCaret] = React.useState(null)
      const [index, setIndex] = React.useState(0)
      const [dismissed, setDismissed] = React.useState(false)
      const [composing, setComposing] = React.useState(false)
      const [forced, setForced] = React.useState(false)
      const [expanded, setExpanded] = React.useState(false)
      /** Model continuation together with the exact prefix it was generated for. */
      const [model, setModel] = React.useState(null)

      const [, forceRender] = React.useState(0)
      React.useEffect(() => {
        const watcher = () => forceRender(n => n + 1)
        watchers.add(watcher)
        return () => { watchers.delete(watcher) }
      }, [])

      /* One measurement pass per keystroke: the captured span from InputActions plus the
         live caret rectangle for the ghost layer. The editor exposes no decoration API,
         so the preview is a fixed layer positioned from selection geometry. */
      React.useEffect(() => {
        const measure = () => {
          try {
            const card = window.document.querySelector('[data-composer-card]')
            if (card === null || !card.contains(window.document.activeElement)) {
              setCaret(null)
              return
            }
            const span = inputActions && typeof inputActions.captureInsertion === 'function'
              ? inputActions.captureInsertion()
              : null
            const root = card.querySelector('[data-composer-input]')
              || card.querySelector('[contenteditable="true"]')
              || card.querySelector('[contenteditable]')
            const selection = window.getSelection()
            let rect = null
            let font = null
            if (root !== null) {
              /* The composer card establishes a containing block, so a fixed layer would be
                 trapped inside it: every coordinate is translated into card space and the
                 preview renders absolute against the overlay anchor. */
              const cardBox = card.getBoundingClientRect()
              const box = root.getBoundingClientRect()
              const computed = window.getComputedStyle(root)
              font = computed.fontSize
              let point = null
              if (selection !== null && selection.rangeCount > 0 && root.contains(selection.anchorNode)) {
                const range = selection.getRangeAt(0).cloneRange()
                range.collapse(true)
                point = range.getBoundingClientRect()
              }
              /* A collapsed range reports 0x0 at the start of an empty line, so the preview
                 falls back to the content box corner instead of disappearing. */
              const measured = point !== null && (point.height > 0 || point.width > 0)
              rect = {
                left: (measured ? point.left : box.left + (parseFloat(computed.paddingLeft) || 0)) - cardBox.left,
                top: (measured ? point.top : box.top + (parseFloat(computed.paddingTop) || 0)) - cardBox.top,
                height: measured && point.height > 0
                  ? point.height
                  : parseFloat(computed.lineHeight) || 20,
                width: cardBox.width,
              }
              trace('measure', {
                hasSpan: span !== null,
                spanStart: span === null ? null : span.start,
                spanRev: span === null ? null : span.draftRev,
                measured,
                rect,
              })
            } else {
              trace('measure: no editable root under [data-composer-card]')
            }
            setCaret({
              span: span && typeof span.start === 'number' ? span : null,
              rect,
              font,
            })
          } catch (error) {
            setCaret(null)
          }
        }
        const onCompositionStart = () => { setComposing(true) }
        const onCompositionEnd = () => { setComposing(false); measure() }
        window.addEventListener('keyup', measure, true)
        window.addEventListener('mouseup', measure, true)
        window.addEventListener('focusin', measure, true)
        window.addEventListener('compositionstart', onCompositionStart, true)
        window.addEventListener('compositionend', onCompositionEnd, true)
        return () => {
          window.removeEventListener('keyup', measure, true)
          window.removeEventListener('mouseup', measure, true)
          window.removeEventListener('focusin', measure, true)
          window.removeEventListener('compositionstart', onCompositionStart, true)
          window.removeEventListener('compositionend', onCompositionEnd, true)
        }
      }, [inputActions])

      /* Any draft edit re-opens suggestions and resets both the highlight and the list.
         The model text is kept: it is validated against the prefix that asked for it, so
         clearing it here would drop the answer that arrives right after typing stops. */
      React.useEffect(() => {
        setIndex(0)
        setDismissed(false)
        setForced(false)
        setExpanded(false)
      }, [draft])

      /* Model continuation: the snippet library only knows the keys it was given, so a
         draft that is ordinary prose still gets a continuation.
         
         This is a poll, not a per-edit debounce. A debounce restarted by every keystroke
         never fires while the user is actually typing — at 200ms per key an 700ms timer
         is postponed forever, which is exactly why nothing was ever requested. The poll
         asks once the settled text stops changing, and is immune to keystroke rate. */
      const prefixRef = React.useRef('')
      const phaseRef = React.useRef('plain')
      prefixRef.current = settledPrefix(draft)
      phaseRef.current = phase

      React.useEffect(() => {
        if (typeof sessionId !== 'string' || sessionId === '') return undefined
        let lastSeen = null
        let firedFor = ''
        let inFlight = false
        let controller = null
        let disposed = false

        const ask = prefix => {
          inFlight = true
          firedFor = prefix
          controller = new AbortController()
          const sentAt = Date.now()
          report('model-sent', { base: prefix.slice(-16) })
          fetch(ENDPOINT, {
            method: 'POST',
            headers: { 'content-type': 'application/json', 'x-prompt-complete': '1' },
            body: JSON.stringify({ prefix: prefix.slice(-1200), sessionId }),
            signal: controller.signal,
          })
            .then(response => {
              report('model-status', { status: response.status, ok: response.ok })
              return response.ok ? response.json() : null
            })
            .then(payload => {
              if (disposed) return
              const text = payload && typeof payload.suggestion === 'string' ? payload.suggestion.trim() : ''
              report('model-answer', {
                empty: text === '',
                text: text.slice(0, 30),
                ms: Date.now() - sentAt,
                hostMs: payload === null ? null : payload.elapsedMs,
                seen: payload === null ? null : payload.seen,
              })
              if (modelCache.size >= SETTINGS.modelCacheMax) {
                const oldest = modelCache.keys().next()
                if (!oldest.done) modelCache.delete(oldest.value)
              }
              modelCache.set(sessionId + '\u0000' + prefix.slice(-200), text)
              /* An empty answer must not wipe a suggestion that is already good. */
              if (text !== '') setModel({ text, base: prefix })
            })
            .catch(error => {
              if (disposed) return
              report('model-error', { message: String(error && error.message ? error.message : error) })
            })
            .finally(() => { inFlight = false })
        }

        const tick = () => {
          if (inFlight) return
          const prefix = prefixRef.current
          if (phaseRef.current !== 'plain') return
          if (prefix.length < SETTINGS.modelMinChars) return
          if (TRIGGER.test(prefix)) return
          if (prefix === firedFor) return

          const cached = modelCache.get(sessionId + '\u0000' + prefix.slice(-200))
          if (cached !== undefined) {
            firedFor = prefix
            if (cached !== '') setModel({ text: cached, base: prefix })
            return
          }

          /* Fire on either signal: the typing stopped (two identical ticks), or enough
             new text accumulated that an early answer is worth fetching. Waiting only
             for silence meant nothing was ever asked while the user typed quickly, and
             the answer then arrived after the message was already sent. */
          const quiet = lastSeen === prefix
          const grew = firedFor === ''
            ? prefix.length >= SETTINGS.modelMinChars + 2
            : prefix.length >= firedFor.length + 6
          lastSeen = prefix
          if (!quiet && !grew) return
          ask(prefix)
        }

        /* A self-rescheduling timeout instead of an interval: the tick length comes from
           SETTINGS, which may arrive from the Host after this effect has already run. */
        let timerId = 0
        const loop = () => {
          tick()
          timerId = window.setTimeout(loop, SETTINGS.modelTickMs)
        }
        timerId = window.setTimeout(loop, SETTINGS.modelTickMs)
        return () => {
          disposed = true
          window.clearTimeout(timerId)
          if (controller !== null) controller.abort()
        }
      }, [sessionId])

      const span = caret === null ? null : caret.span
      const caretTrusted = span !== null && span.draftRev === draftRev
      const pos = caretTrusted ? span.start : draft.length
      const before = draft.slice(0, pos)

      const semi = TRIGGER.exec(before)
      const word = semi === null && !forced ? WORD.exec(before) : null

      let mode = null
      let query = ''
      let start = pos
      if (semi !== null) {
        mode = 'browse'
        query = semi[1]
        start = pos - query.length - 1
      } else if (word !== null) {
        mode = 'inline'
        query = word[0]
        start = pos - query.length
      } else if (forced) {
        mode = 'browse'
        query = ''
        start = pos
      }

      const editable = phase === 'plain'
      const candidates = mode === null ? [] : rank(snippets(), query, true)
      const listOpen = mode !== null && candidates.length > 0 && editable && !dismissed && !composing
        && (mode === 'browse' || expanded)

      const ghostRect = caret === null ? null : caret.rect
      /* The preview never covers existing text: it only appears where the caret sits at
         the end of a line, judged from the text projection rather than from geometry. */
      const atLineEnd = pos >= draft.length || draft.charAt(pos) === '\n'
      const ghostFits = ghostRect !== null && atLineEnd && ghostRect.width - ghostRect.left > 40
      /* Measurement is best-effort: an unmeasurable caret (a fresh line, a rebuild mid-typing)
         must not swallow the suggestion, so the same text falls back to the list position. */
      const ghostFallback = ghostRect === null && atLineEnd

      /* Inside an explicit `;` query, or with a strong key hit, the library owns the slot.
         Everywhere else the model speaks first and the library is the fallback, so one
         side being empty can never leave the slot blank. */
      const libraryWins = mode === 'browse' || strongHit(snippets(), before)
      const ghostVisible = editable && !dismissed && !composing && !expanded && (ghostFits || ghostFallback)

      /* A continuation stays valid while the settled text it was generated for is still
         how the draft starts: typing the rest of a pinyin word must not hide it. */
      const liveModel = model !== null && draft.trimEnd().startsWith(model.base) ? model.text : null

      const modelGhost = liveModel !== null && ghostVisible && !libraryWins && mode !== 'browse'

      const snippetGhost = !modelGhost && ghostVisible && mode === 'inline' && candidates.length > 0

      const ghostOpen = snippetGhost || modelGhost

      const renderState = {
        draft: draft.slice(-24),
        draftRev,
        caretRev: span === null ? null : span.draftRev,
        caretTrusted,
        pos,
        mode,
        query,
        candidateCount: candidates.length,
        libraryWins,
        liveModel: liveModel === null ? null : liveModel.slice(0, 24),
        ghostRect: ghostRect === null ? null : 'set',
        atLineEnd,
        ghostFits,
        ghostFallback,
        editable,
        phase,
        snippetGhost,
        modelGhost,
        ghostOpen,
        composing,
        sessionId: typeof sessionId === 'string' ? sessionId.slice(-8) : null,
      }
      trace('render', renderState)
      /* Only while the user is actually typing in this composer: silent otherwise. */
      if (editable && draft !== '') report('render', renderState)

      const active = candidates.length === 0 ? 0 : Math.min(index, candidates.length - 1)

      /* The keyboard handler reads the slot the user can actually see: a visible model
         continuation, or a visible snippet ghost, never both. */
      const shown = modelGhost ? 'model' : snippetGhost ? 'snippet' : null
      const latest = React.useRef({
        candidates, active, draft, start, pos, draftRev, mode, model: liveModel, shown,
      })
      latest.current = {
        candidates, active, draft, start, pos, draftRev, mode, model: liveModel, shown,
      }

      const insert = React.useCallback(item => {
        if (!item || !inputActions) return
        const now = latest.current
        const target = { start: now.start, end: now.pos, draftRev: now.draftRev }
        let inserted = false
        try {
          /* insertText replaces the captured range and keeps text after the caret and
             every inline reference chip intact. */
          inserted = typeof inputActions.insertText === 'function'
            && inputActions.insertText(item.text, target) === true
        } catch (error) {
          inserted = false
        }
        if (!inserted) {
          try {
            inputActions.setDraft(now.draft.slice(0, now.start) + item.text + now.draft.slice(now.pos))
          } catch (error) {
            setDismissed(true)
            return
          }
        }
        setDismissed(true)
        setForced(false)
        setExpanded(false)
      }, [inputActions])

      /* Ctrl+Space: manual invocation at the caret. */
      React.useEffect(() => {
        const onInvoke = event => {
          if (!(event.ctrlKey || event.metaKey) || event.code !== 'Space') return
          const card = window.document.querySelector('[data-composer-card]')
          if (card === null || !card.contains(window.document.activeElement)) return
          event.preventDefault()
          event.stopPropagation()
          setDismissed(false)
          setForced(true)
          setExpanded(false)
          setIndex(0)
        }
        window.addEventListener('keydown', onInvoke, true)
        return () => { window.removeEventListener('keydown', onInvoke, true) }
      }, [])

      const visible = listOpen || ghostOpen
      React.useEffect(() => {
        if (!visible) return undefined
        const onKeyDown = event => {
          if (event.isComposing) return
          /* Keys typed outside the composer stay untouched. */
          const card = window.document.querySelector('[data-composer-card]')
          if (card === null || !card.contains(window.document.activeElement)) return
          const key = event.key

          if (key === 'ArrowDown' || key === 'ArrowUp') {
            const total = latest.current.candidates.length
            if (total === 0) return
            event.preventDefault()
            event.stopPropagation()
            if (!listOpen) {
              /* Ghost preview upgrades to the full list, VS-style. */
              setExpanded(true)
              setIndex(0)
              return
            }
            setIndex(current => {
              const base = Math.min(current, total - 1)
              return key === 'ArrowDown' ? (base + 1) % total : (base - 1 + total) % total
            })
            return
          }
          if (key === 'Tab') {
            event.preventDefault()
            event.stopPropagation()
            /* Accept exactly what is on screen. */
            if (latest.current.shown === 'snippet') {
              const pick = latest.current.candidates[latest.current.active]
              if (pick !== undefined) insert(pick)
              return
            }
            const tail = latest.current.shown === 'model' ? latest.current.model : null
            if (tail === null) return
            const span = latest.current
            const target = { start: span.pos, end: span.pos, draftRev: span.draftRev }
            try {
              if (!(typeof inputActions?.insertText === 'function'
                && inputActions.insertText(tail, target) === true)) {
                inputActions.setDraft(span.draft.slice(0, span.pos) + tail + span.draft.slice(span.pos))
              }
            } catch (error) {
              /* Silent: a refused insertion leaves the draft untouched. */
            }
            setModel(null)
            setDismissed(true)
            return
          }
          /* Enter stays the composer's send gesture unless the list was asked for. */
          if (key === 'Enter' && latest.current.mode === 'browse') {
            event.preventDefault()
            event.stopPropagation()
            insert(latest.current.candidates[latest.current.active])
            return
          }
          if (key === 'Escape') {
            event.preventDefault()
            event.stopPropagation()
            setDismissed(true)
            setForced(false)
            setExpanded(false)
          }
        }
        window.addEventListener('keydown', onKeyDown, true)
        return () => { window.removeEventListener('keydown', onKeyDown, true) }
      }, [visible, listOpen, insert, inputActions])

      if (!visible) return null

      const current = candidates[active]

      if (ghostOpen) {
        const ghostText = modelGhost ? liveModel : '↹ ' + preview(current)
        /* Anchored at the caret when it measured; otherwise the same content floats above
           the card, so a suggestion is never lost to an unmeasurable caret. */
        const geometry = ghostFits
          ? {
            left: ghostRect.left,
            top: ghostRect.top,
            height: ghostRect.height,
            maxWidth: Math.max(120, ghostRect.width - ghostRect.left - 16),
            lineHeight: ghostRect.height + 'px',
          }
          : {
            left: 8,
            top: 0,
            maxWidth: 'calc(100% - 16px)',
            transform: 'translateY(calc(-100% - 8px))',
            padding: '5px 9px',
            background: 'var(--dsw-alias-bg-overlay)',
            border: '1px solid var(--dsw-alias-border-l1)',
            borderRadius: 8,
            lineHeight: '18px',
          }
        return h('div', {
          'data-prompt-complete': modelGhost ? 'model' : 'ghost',
          style: {
            position: 'absolute',
            ...geometry,
            overflow: 'hidden',
            whiteSpace: 'nowrap',
            pointerEvents: 'none',
            display: 'flex',
            alignItems: 'center',
            fontFamily: 'inherit',
            fontSize: caret === null || caret.font === null ? 13 : caret.font,
            color: 'var(--dsw-alias-label-secondary)',
            opacity: 0.8,
            zIndex: 5,
          },
        }, ghostText, modelGhost
          ? h('span', {
            key: 'tag',
            style: {
              marginLeft: 6,
              fontSize: 10,
              opacity: 0.75,
              border: '1px solid var(--dsw-alias-border-l1)',
              borderRadius: 4,
              padding: '0 4px',
            },
          }, t('hintModel'))
          : null)
      }

      /* The explicit list (`;`, Ctrl+Space) shows the whole library and scrolls; an
         inline list expanded with ArrowDown stays short. */
      const display = mode === 'browse' ? candidates : candidates.slice(0, 8)
      const rows = display.map((item, rowIndex) => h('div', {
        key: item.key,
        role: 'option',
        'aria-selected': rowIndex === active,
        style: rowIndex === active
          ? { ...rowStyle, background: 'var(--dsw-alias-bg-layer-2)' }
          : rowStyle,
        onMouseDown: event => { event.preventDefault() },
        onMouseEnter: () => { setIndex(rowIndex) },
        onClick: () => { insert(item) },
      },
        h('span', { key: 'key', style: keyStyle }, item.key),
        h('span', { key: 'title', style: titleStyle }, item.title),
      ))

      return h('div', {
        'data-prompt-complete': 'list',
        style: {
          position: 'absolute',
          left: 0,
          right: 0,
          top: 0,
          transform: 'translateY(calc(-100% - 8px))',
          background: 'var(--dsw-alias-bg-overlay)',
          border: '1px solid var(--dsw-alias-border-l1)',
          borderRadius: 10,
          padding: 6,
          maxHeight: 264,
          overflowY: 'auto',
          boxSizing: 'border-box',
          fontSize: 13,
          color: 'var(--dsw-alias-label-primary)',
        },
        onMouseDown: event => { event.preventDefault() },
      },
        h('div', { key: 'list', role: 'listbox', 'aria-label': t('title') }, rows),
        h('div', {
          key: 'hint',
          style: {
            padding: '4px 8px 2px',
            fontSize: 11,
            color: 'var(--dsw-alias-label-secondary)',
          },
        }, t('hintBrowse')),
      )

    }

    const TRIGGER_CSS = [
      '.dsh-pc-trigger{background:transparent;border:0;padding:2px 7px;border-radius:6px;',
      'font-family:ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;font-size:13px;',
      'line-height:18px;color:var(--dsw-alias-label-secondary);cursor:pointer}',
      '.dsh-pc-trigger:hover{background:var(--dsw-alias-bg-layer-2);color:var(--dsw-alias-label-primary)}',
      '.dsh-pc-trigger:focus-visible{outline:2px solid var(--dsw-alias-brand-primary);outline-offset:1px}',
    ].join('')

    /** Composer tool-row affordance for people who never type `;` or Ctrl+Space. */
    function TriggerButton(props) {
      const useInput = typeof props.useInput === 'function'
        ? props.useInput
        : selector => selector({ draft: '', phase: 'plain' })
      const inputActions = props.inputActions
      const selectDraft = React.useCallback(state => state.draft, [])
      const draft = useInput(selectDraft) || ''

      const onClick = () => {
        if (!inputActions || typeof inputActions.setDraft !== 'function') return
        const needsSpace = draft !== '' && !/\s$/.test(draft)
        inputActions.setDraft(draft + (needsSpace ? ' ;' : ';'))
      }

      return h(React.Fragment, null,
        h('style', { key: 'dsh-pc-css' }, TRIGGER_CSS),
        h('button', {
          key: 'dsh-pc-trigger',
          type: 'button',
          className: 'dsh-pc-trigger',
          title: t('title'),
          'aria-label': t('title'),
          onClick,
        }, ';'),
      )
    }

    return {
      inject: ['slots', 'locale'],
      apply(ctx) {
        /* One line so a user can confirm from the browser console which generation of this
           module is loaded, and that both slot registrations came up. */
        try {
          console.info('[prompt-complete] v0.7.0 loaded · ghost + list + model · snippets:', snippets().length)
        } catch (error) {
          /* console may be unavailable in a restricted context. */
        }
        /* Boot report: proves this generation reached the page, whatever renders later. */
        report('boot', {
          version: '0.7.0',
          snippets: snippets().length,
          locale: localeId,
        })
        /* Pull the knobs the bundle patch config set on the Host; defaults stand if the
           request fails, so the composer never depends on the Host being reachable. */
        loadSettings()
        const pick = snapshot => {
          const active = snapshot && snapshot.active
          return typeof active === 'string' && DICT[active] ? active : 'zh'
        }
        ctx.effect(() => {
          localeId = pick(ctx.locale.getLocale())
          return ctx.on('locale/change', next => {
            localeId = pick(next)
            for (const watcher of watchers) watcher()
          })
        }, 'prompt-complete: locale')

        ctx.effect(() => ctx.slots.inject('conversation.input.overlay', () => ctx.slots.register({
          name: 'conversation.input.overlay',
          id: 'prompt-complete',
          order: 20,
          label: () => t('title'),
        }, PromptComplete)), 'prompt-complete: overlay')

        ctx.effect(() => ctx.slots.inject('conversation.input.left', () => ctx.slots.register({
          name: 'conversation.input.left',
          id: 'prompt-complete-trigger',
          order: 60,
          label: () => t('title'),
        }, TriggerButton)), 'prompt-complete: trigger button')
      },
    }
  },
})
