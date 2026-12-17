# dsh-szg-token-report

DeepSeek Harness 的 Token 用量与账户额度报表：从 DSH 会话日志抽取 token 用量做多维聚合，
并查询各供应商的订阅额度 / API 余额。提供「设置 → 用量报表」页面、CSV 导出与
`token_report` 工具。

- 适用宿主：`dsh` >= 0.2.0-rc.2（已在 0.3.0-rc.2 上运行验证）
- 插件版本：0.1.0
- 许可：MIT

## 两个数据面

| 数据面 | 权威来源 | 回答的问题 |
|---|---|---|
| 本机用量分析 | 会话日志的 `assistant/message.usage` | 这台机器上 token 用到哪里：按天、通道、模型、来源、会话聚合，调用次数、估算费用、缓存节省 |
| 账户与用量 | 供应商的额度 / 余额接口 | 账户上还剩多少：订阅周期剩余、API 可用余额、充值 / 赠送分项 |

两面的数字不可互相推导：本机 token 统计不是全账户额度，估算费用也推不出余额。
订阅卡的「剩余价值」只是规模参考，不是账单。

## 使用入口

- **设置 → 用量报表**：今日 / 近 7 天 / 近 30 天 / 全部；CSV 导出；账户卡片与卡片管理；
  一键同步价格。
- **`token_report(range?, models?, accounts?)` 工具**：返回 Markdown（用量段 + 账户额度段 +
  模型明细 + 未计价预警 + 索引元信息）。读的是已有报表数据与最近一次账户查询缓存，
  不会因为被调用而发起上游请求。

## 配置

| 字段 | 默认 | 说明 |
|---|---|---|
| `enabled` | `true` | 关掉即不注册路由、工具与事件订阅 |
| `dshHome` | `''` | 留空取 `DSH_HOME`，再退回 `~/.dsh` |
| `ttlMs` | `20000` | 索引新鲜度：该窗口内复用上次扫描 |
| `days` | `30` | 日趋势天数 |
| `weeks` | `12` | 周趋势周数 |
| `sessionTop` | `20` | 会话榜条数 |
| `toolUsageDb` | `''` | 可选：工具桥（python）的辅助调用用量 SQLite 路径；空 = 不读旁路来源 |
| `usdToCny` | `7.2` | USD→CNY 折算汇率 |
| `warmupMs` | `8000` | 启动后预热索引延迟；`0` = 不预热 |

账户侧的刷新间隔、超时与阈值在账户目录文件 `$DSH_HOME/szg-token-report/accounts.json`
的 `defaults` 里配置（mtime 热加载）。

## 数据文件

全部位于 `$DSH_HOME/szg-token-report/`：

| 文件 | 性质 |
|---|---|
| `usage-cache.json` | 派生加速件（按日志文件 `size+mtime` 命中）；删掉只会全量重扫，不丢事实 |
| `pricing.overrides.json` | 补价 / 人工覆盖，优先级高于出厂价格表，mtime 热加载 |
| `openrouter-models.json` | 抓价缓存（网络不可用时仍可补价） |
| `accounts.json` | 账户目录覆盖（账户 / 别名 / 凭据引用 / 阈值 / 间隔） |
| `account-cards.json` | 卡片布局（顺序 / 隐藏 / 显示名 / 卡片类型 / 页内新增的卡片） |
| `account-cards.json.bak` | 布局写入前的回滚点 |

账户查询结果**只在宿主进程内存里**，不落盘；重启后第一次刷新重新取数。

## 数据面

| 端点 | 方法 | 用途 |
|---|---|---|
| `/szg-token-report/report?range=today\|7d\|30d\|all&refresh=1` | GET | 报表 JSON（`refresh=1` 强制重建索引） |
| `/szg-token-report/report.csv?range=…` | GET | CSV 导出（九段：累计/今日/昨日/本月/按天/按通道/按模型/按来源/按会话） |
| `/szg-token-report/refresh` | POST | 重建索引并返回报表 |
| `/szg-token-report/accounts` | GET | 账户快照（读缓存，不触发上游请求） |
| `/szg-token-report/accounts/refresh` | POST | 刷新账户额度 / 余额（`{ ids?, force? }`） |
| `/szg-token-report/accounts/layout` | POST | 卡片布局操作（hide / restore / reorder / add / update / remove / reset） |
| `/szg-token-report/pricing` | GET | 价格表状态（路径 / 更新时间 / 条目数） |
| `/szg-token-report/pricing/sync` | POST | 一键补价：给使用中但未登记的模型抓公开价 |

写操作都走宿主命名路由鉴权并做同源校验。

## 账户：供应商 → 账户 → 通道

计费方式挂在**账户**上，通道只是它的引用。同一供应商可能同时有订阅账户与按量账户；
多条通道路由也可能指向同一个付费账户。出厂账户目录覆盖了下列查询适配器：

| 账户 | 类型 | 适配器 / 接口 |
|---|---|---|
| OpenCode Go | 订阅额度 | `GET https://opencode.ai/zen/go/v1/usage` |
| Command Code | 订阅额度 | `GET https://api.commandcode.ai/alpha/billing/credits` + `/subscriptions` |
| OpenAI Codex（ChatGPT 订阅） | 订阅额度 | `GET https://chatgpt.com/backend-api/wham/usage`（按 `limit_window_seconds` 判周期） |
| Grok（X 订阅） | 订阅额度 | `cli-chat-proxy.grok.com` REST + grok.com gRPC-web 复核 |
| 火山方舟 Agent Plan | 订阅额度（AFP 积分） | `POST ark.cn-beijing.volcengineapi.com/?Action=GetAFPUsage`（AK/SK 签名） |
| Ollama Cloud | 订阅 + 充值 | `GET https://ollama.com/api/balance` |
| DeepSeek 官方 | API 余额 | `GET https://api.deepseek.com/user/balance` |
| Kimi（月之暗面·国内站） | API 余额 | `GET https://api.moonshot.cn/v1/users/me/balance` |
| OpenRouter | API 余额 | `GET https://openrouter.ai/api/v1/credits`（辅以 `/api/v1/key`） |
| 智谱 GLM | API 余额 | `GET https://open.bigmodel.cn/api/biz/account/query-customer-account-report` |
| 火山方舟（API 按量） | API 余额 | `POST billing.volcengineapi.com/?Action=QueryBalanceAcct`（火山引擎账号余额，AK/SK 签名） |
| OpenDesign Cloud | 订阅窗口 + 钱包 | 控制台 `workspaces/current` → `billing/preflight` → `billing/summary`；需控制密钥或控制台会话 Cookie，推理 key 不用于账单 |

说明：

- **合并判据**：能证明「共用同一个付费账户」才合并（同 Key 或实测 `account_id` 一致）；
  否则不按名字猜。合并避免把同一份额度算两遍。
- **凭据**：账户只声明凭据引用名（如 `OPENCODE_GO_API_KEY`）；值由宿主凭据服务 / 环境变量解析，
  浏览器只收到引用名，不收到值。AK/SK 型账户另声明 `secretRefs`。
- **OAuth 账户**（Codex、Grok 等）读取授权记录里的 `access` 字段（`recordKey` + `recordField`）。
- **查询失败不伪造 0**：未配置凭据 → `unconfigured`；暂不支持 → `unsupported`；403/429/超时
  各有状态；失败但有旧数据 → `stale` 并保留旧值。响应结构不符报 `malformed`。
- 没有查询上限字段的供应商，只有显式 `probe`（最小请求）才能判定「已用完」；`exhausted`
  是 true / false / null 三态，与窗口百分比分开展示。

账户目录支持 `accounts.json` 覆盖（新增 / 禁用 / 改密码引用 / 阈值）。管理页可新增卡片；
**一个通道只建一张卡**；同族与同址只作为候选建议，不瞎猜适配器。

## 价格

- 出厂价格表（`src/pricing-data.ts`）为常用模型提供输入 / 输出 / 缓存写入 / 缓存读取 / 推理价。
- 补价 / 人工覆盖写 `pricing.overrides.json`，优先级最高，mtime 热加载。
- 一键同步价格：给使用中但未登记的模型抓公开价（OpenRouter 目录），缓存到 `openrouter-models.json`。
- 未登记价格的模型会明确出现在「未计价预警」里，不会静默按 0 算。
- 订阅账号的调用不按 token 记成支出；其「价值参考」单列，不混入按量估算。

## 安装

```bash
dsh plugin --profile web add github:skyyyyyk/dsh-szg-token-report
```

安装后重启 DSH。改客户端后执行 `pnpm run bundle` 重建 `lib/client.js`，刷新页面即可。

## 开发

```bash
pnpm install
pnpm test          # vitest：aggregate / pricing / scan / accounts（80 个用例）
pnpm run test:xai  # node:test：Grok 额度适配器（5 个用例）
pnpm run bundle    # esbuild 构建 lib/client.js（带 sourcemap）
```

测试是纯离线：适配器解析使用 `tests/fixtures/real-payloads.json` 的结构样本，
所有 fetch 与时钟都可注入。

## 已知边界

- **统计范围是本机会话日志**：只覆盖 DSH 自己记录的模型调用；旁路工具调用要配置
  `toolUsageDb` 才会并入，未配置时不会声称覆盖。
- **账户依赖供应商接口**：接口改版、限流或反爬都会如实显示失败状态，不退回到估算值。
- **账户查询结果不跨进程缓存**：重启后第一次刷新需要重新取数。
- **不自动刷新 token**：OAuth 授权过期显示为需要重新登录；本插件只读凭据、不写凭据。
- **部分供应商没有额度上限接口**：只能由显式 probe 判断是否耗尽；没有探针的保持 unknown。

## License

MIT. 见 [LICENSE](LICENSE)。
