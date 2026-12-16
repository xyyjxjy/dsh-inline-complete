# DSH 输入框内联补全

DeepSeek Harness 的输入框补全插件：在对话输入框里打字时，光标后面直接出现灰色续写预览，`Tab` 接受，`Esc` 忽略。

- **AI 续写**：结合当前会话最近几轮对话，由会话可用的模型生成一小段续写。文本停稳后自动请求。
- **提示词片段**：内置 40+ 个常用片段；输入触发词如 `rev`，或打 `;` / `Ctrl+Space` 展开候选列表。
- **不写入草稿**：预览只是只读覆盖层；接受时才通过编辑器插入通道写入，`Ctrl+Z` 可撤销。

## 安装

在 DSH 里从插件市场安装，或者直接把下面这个配置加到插件市场的索引地址：

```
https://raw.githubusercontent.com/xyyjxjy/dsh-inline-complete/main/market/index.json
```

也可以直接按源码安装：

```
plugin_manager install_bundle git+https://github.com/xyyjxjy/dsh-inline-complete.git#f91f275f74da120c5a399eb8832b99d6c39c1159
```

需要 DSH >= 0.2.0。插件使用当前会话已有的模型路线与凭据，不需要额外配置 API key。安装或更新后需要重启 DSH 才会加载新的 Host 模块。

## 使用

| 操作 | 效果 |
|---|---|
| 输入若干字符后停顿 | 光标后出现 AI 续写预览，`Tab` 接受 |
| 输入片段触发词（如 `rev`） | 出现片段预览，`Tab` 插入 |
| `;` 或 `；` | 展开全部片段列表 |
| `Ctrl+Space` | 在光标处调出片段列表 |
| 预览显示时按 `↓` | 展开候选列表 |
| `Esc` | 收起 |

## 配置

所有配置都在 `cordis.patch.yml` 的 `config:` 块中，改后重启 DSH 生效。

| 键 | 默认 | 说明 |
|---|---|---|
| `timeoutMs` | 25000 | 单次补全请求超时（毫秒） |
| `maxTokens` | 256 | 续写输出上限 |
| `temperature` | 0.2 | 采样温度，0–2 |
| `fastRoutes` | `[]` | 优先使用的 `provider/model` 路线列表，越靠前越优先；留空按实测延迟自动选择 |
| `contextCharBudget` | 2400 | 附带的历史对话总字符数，0 关闭上下文 |
| `contextMaxMessages` | 6 | 最多取最近几条消息 |
| `contextMessageChars` | 700 | 单条消息截断长度 |
| `modelMinChars` | 4 | 至少多少个已确定字符才请求 AI 续写 |
| `modelTickMs` | 500 | 草稿稳定性轮询间隔（毫秒） |
| `modelCacheMax` | 24 | 页面端缓存条数 |
| `previewChars` | 42 | 片段预览长度 |

## 已知限制

- 灰色预览只在行尾显示（光标后没有字符时）；光标在句中间时不显示预览，但仍可按 `↓` / `;` 调出列表。
- 预览是绝对定位覆盖层，页面缩放或滚动后需下一次按键才会重新定位。
- AI 续写需要当前会话已有可用的模型路线；新建且尚未发过消息的会话不会出续写。
- 补全每次会消耗模型额度，响应中的 `usage` 字段报告本次实际 token 数。
- 片段目前只能在浏览器控制台用 `localStorage` 覆盖，没有插件内管理界面。

## 开发

- `index.js` — Host 半：`/x-prompt-complete/suggest` 生成续写，`/config` 下发前端配置，`/status`、`/report` 用于诊断。
- `client.js` — Client 半：监听输入框、渲染预览与候选列表。
- 无构建步骤，无第三方依赖；`--check` 即可做语法校验。

## 许可

MIT
