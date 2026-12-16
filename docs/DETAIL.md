# 输入框内联补全

在对话输入框里一边打字，光标后面直接出现灰色续写预览。`Tab` 接受，`Esc` 忽略。除了 AI 续写，还内置一组提示词片段。

## 两种来源

| 来源 | 什么时候出现 | 怎么接受 |
|---|---|---|
| AI 续写 | 输入框中已有 ≥ `modelMinChars`（默认 4）个已确定的字符，且没有在输入拼音中间态 | `Tab` |
| 提示词片段 | 光标处是片段触发词（如 `rev`、`code-review`），或显式打 `;` | `Tab`；`;` 列表里用 `↑↓` + `Tab`/回车 |

- 打 `;` 或 `；`：展开全部片段列表。
- `Ctrl+Space`：在光标处调出列表。
- 预览显示时按 `↓`：展开当前候选列表。
- 输入框工具行左侧还有一个 `;` 按钮，点它等于打一个分号。

回车在内联补全时不接受候选（仍是发送消息）；只有显式列表里回车才是选中。

## AI 续写怎么工作

1. 页面检测到草稿有变化后开始轮询（默认每 `modelTickMs` 毫秒一次），当草稿停稳或累计新增足够文字时发请求。
2. Host 端通过 `ctx.llm.stream` 用当前会话可用的模型路线请求一段补全，最多 `maxTokens` 个 token。
3. 若当前会话有历史对话，Host 会附上最近几轮 `user`/`assistant` 文本（不含系统提示词、工具调用与工具输出），总量受 `contextCharBudget` 限制。
4. 返回的续写显示为光标后的灰色覆盖层，不写进草稿；按 `Tab` 才通过编辑器的插入通道写入，可 `Ctrl+Z` 撤销。

**灰色预览的位置**：DSH 没有把编辑器的装饰通道开放给插件，所以预览是一个绝对定位的只读覆盖层，位置由当前选区计算。它不参与排版，因此只在行尾（光标后没有字符）显示；光标在句中间时不出预览，但仍可按 `↓` 或 `;` 调出列表。光标距右边界过近时也不出预览，避免被裁成半个字。

## 配置

所有旋钮都在插件的 `cordis.patch.yml` 的 `config:` 里，改完重启 DSH 生效。Host 侧直接读取；前端的四项由 Host 通过 `GET /x-prompt-complete/config` 下发，页面启动时取一次。

| 键 | 默认 | 说明 |
|---|---|---|
| `timeoutMs` | 25000 | 单次补全请求的超时（毫秒） |
| `maxTokens` | 256 | 续写输出上限 |
| `temperature` | 0.2 | 采样温度，0–2 |
| `fastRoutes` | `[]` | 优先尝试的 `provider/model` 路线列表，越靠前越优先；留空则按实测延迟自动选择 |
| `contextCharBudget` | 2400 | 附带的历史对话总字符数，0 关闭上下文 |
| `contextMaxMessages` | 6 | 最多取最近几条消息 |
| `contextMessageChars` | 700 | 单条消息截断长度（保留开头和结尾） |
| `modelMinChars` | 4 | 至少多少个已确定字符才请求 AI 续写 |
| `modelTickMs` | 500 | 草稿稳定性轮询间隔（毫秒） |
| `modelCacheMax` | 24 | 页面端缓存的续写条数 |
| `previewChars` | 42 | 片段预览显示的字符数 |

## 内置片段

开发：`review` `debug` `refactor` `test` `explain` `commit` `plan` `rca` `sql` `perf` `log` `regex` `shell` `api` `repro` `crcheck` `doc` `readme` `prdesc` `changelog`

运维与协作：`deploy` `rollback` `monitor` `incident` `minutes` `email` `okr` `decision`

写作与思考：`prd` `polish` `translate` `summary` `outline` `teach` `quiz` `paper`

决策与数据：`research` `compare` `estimate` `risk` `data` `chart` `slide`

### 换成自己的片段

在浏览器控制台写入同构数组，刷新后生效：

```js
localStorage.setItem('dsh.prompt-complete.snippets', JSON.stringify([
  { key: 'mine', title: '我的模板', text: '这里是要展开的整段提示词\n' }
]))
```

数组元素需要 `key`（触发词，`A-Z` `a-z` `0-9` `_` `-`）和 `text`（展开正文），`title` 可选。写坏的数组会被忽略，回落到内置片段。

## 已知边界

- 预览只在行尾显示；页面缩放或滚动后需下一次按键才会重新定位。
- 只在草稿空闲状态（未提交、未在执行命令）时工作。
- 触发键是 `;`，`/` 和 `@` 归 DSH 自己的命令与引用菜单。
- AI 补全依赖当前会话已有一个可用的模型路线；新建的空会话还没发过消息时不会出续写。
- 补全请求会消耗模型额度：每次包含系统指令、附带的历史摘要和当前草稿。响应里的 `usage` 字段报告本次实际 token 数。
- 不支持在插件界面里管理片段（走上面的 localStorage 写法）。
