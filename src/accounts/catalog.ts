/**
 * 账户出厂声明：**供应商 → 账户 → 关联通道**。
 *
 * 为什么要有这一层，而不是按通道名判断计费方式：同一家供应商可以同时存在
 * 订阅账户与按量账户（火山方舟 Agent Plan 与 API 模式）、多条通道指向同一个付费账户
 * （Command Code 的 chat 与 messages 路由、OpenCode Go 的两条路由、Codex 与本地网关）、
 * 以及「网关身份 ≠ 上游账户」（CLIProxyAPI）。因此计费方式挂在**账户**上，通道只是它的引用；
 * 查询接口也由账户显式指定，不按名字猜。
 *
 * 本清单覆盖 desktop profile 里的**每一条**模型路由，四种支持状态各有对应：
 *  - **可查**：`adapter` 指向真实查询实现（订阅额度或账户余额）；
 *  - **暂未接入**：`adapter: none` + `unsupportedReason`（供应商确实没有可用端点时）。
 *
 * 合并判据只有一条：**能证明两条通道共用同一个付费账户**。已建立证据的合并：
 *  - `ark` / `ark-auto` 共用同一份 Agent Plan（同一 `ARK_PLAN_API_KEY`）；
 *  - `commandcode` / `commandcode-claude` 共用同一把 Key 与同一个计费账户；
 *  - `openai-codex` / `cliproxy` 共用同一个 ChatGPT 账户——网关的 `account_id` 与
 *    harness 授权记录里的 `accountId` 一致（实测已确认），故合并为一个账户、
 *    共用一次查询，绝不把同一份配额算两遍。
 *
 * 本文件的声明可被 `$DSH_HOME/szg-token-report/accounts.json` 覆盖（见 {@link ./config.ts}）。
 *
 * @module dsh-szg-token-report/accounts/catalog
 */

import type { AccountDefinition } from './types.ts'

/** accounts.json 覆盖文件名（位于 `$DSH_HOME/szg-token-report/`）。 */
export const ACCOUNTS_FILE = 'accounts.json'

/** 默认最小刷新间隔（毫秒）：账户查询打的是供应商接口，比本机报表要克制。 */
export const DEFAULT_REFRESH_MS = 60_000

/** 默认查询超时（毫秒）。 */
export const DEFAULT_TIMEOUT_MS = 10_000

/**
 * 实测可用性（探针）的默认最小间隔（毫秒）。
 *
 * 10 分钟：探针会真发一次最小推理请求，「刷新账户」默认 60 秒一轮——跟同样节奏跑
 * 既浪费额度又容易被上游当滥用；而「额度用光」这种事实是小时级才可能变化的，
 * 10 分钟粒度足以在用户下次打开报表前给出正确结论。
 */
export const DEFAULT_PROBE_MIN_INTERVAL_MS = 600_000

/** 默认低额度预警阈值（剩余百分比）。 */
export const DEFAULT_THRESHOLDS = { warn: 20, critical: 10 }

/** 火山引擎 AK/SK 的凭据引用名（两个账户共用同一对）。 */
const VOLC_ACCESS_KEY_REF = 'ARK_ACCESS_KEY_ID'
/** 火山引擎 Secret Access Key 的凭据引用名。 */
const VOLC_SECRET_KEY_REF = 'ARK_SECRET_ACCESS_KEY'

/** Codex 授权记录的地址（由 dsh 的 Codex 登录流程写入）。 */
const CODEX_RECORD_KEY = 'llm-pi-ai/openai-codex'
/** Grok（X 订阅）授权记录的地址（由 dsh 的 Grok 登录流程写入）。 */
const XAI_RECORD_KEY = 'llm-pi-ai/xai'

/**
 * 一条账户声明的最小必填项，其余字段由 {@link account} 补默认值。
 *
 * 存在的意义是让「这个账户查什么、归谁」一眼可见：14 条声明里大部分字段是空数组或 null，
 * 逐条重复写只会把真正的信息（适配器与通道归属）淹没。
 */
type AccountSeed = Pick<AccountDefinition, 'id' | 'name' | 'mode' | 'adapter' | 'channels'>
  & Partial<Omit<AccountDefinition, 'id' | 'name' | 'mode' | 'adapter' | 'channels'>>

/**
 * 用默认值补全一条账户声明。
 * @param seed - 必填字段 + 需要覆盖的默认值。
 * @returns 完整的账户定义。
 */
function account(seed: AccountSeed): AccountDefinition {
  return {
    credentialRefs: [],
    secretRefs: [],
    recordKey: null,
    recordField: null,
    baseUrl: null,
    consoleUrl: null,
    note: null,
    unsupportedReason: null,
    thresholds: { ...DEFAULT_THRESHOLDS },
    refreshMs: DEFAULT_REFRESH_MS,
    probeMinIntervalMs: DEFAULT_PROBE_MIN_INTERVAL_MS,
    enabled: true,
    ...seed,
  }
}

/** 出厂账户声明（顺序即卡片展示顺序：订阅在前，API 在后）。 */
export const BUILTIN_ACCOUNTS: AccountDefinition[] = [
  account({
    id: 'opencode-go',
    name: 'OpenCode Go',
    mode: 'subscription',
    adapter: 'opencode-go-usage',
    // union-alpha 是同一把 Key、同一个付费账户的另一条路由（anthropic-messages 协议），故合并。
    channels: ['opencode-go', 'opencode-go-union-alpha'],
    credentialRefs: ['OPENCODE_GO_API_KEY', 'OPENCODE_API_KEY'],
    consoleUrl: 'https://opencode.ai/auth',
    note: '滚动 / 每周 / 每月三个周期分别约束同一批请求，不能相加；chat 与 union-alpha 两条路由共用一个账户，只查一次。',
  }),
  account({
    id: 'commandcode',
    name: 'Command Code（GOAT 套餐）',
    mode: 'subscription',
    adapter: 'commandcode-credits',
    // chat 与 messages 两条路由同 Key 同账户，合并后额度只展示一份。
    channels: ['commandcode', 'commandcode-claude'],
    credentialRefs: ['COMMANDCODE_API_KEY'],
    consoleUrl: 'https://commandcode.ai/',
    note: '滚动（5 小时）与每周上限是两把独立的锁；余额按美元计，已拆出套餐额度与充值额度两项。月额度接口不给上限，卡片上的「额度已用完」标签来自实测调用（真发一次最小请求）。',
  }),
  account({
    id: 'openai-codex',
    name: 'OpenAI Codex（ChatGPT 订阅）',
    mode: 'subscription',
    adapter: 'codex-usage',
    // 网关实测指向同一个 ChatGPT 账户（account_id 一致），故与 Codex 路由合并。
    channels: ['openai-codex', 'cliproxy'],
    recordKey: CODEX_RECORD_KEY,
    recordField: 'access',
    consoleUrl: 'https://chatgpt.com/codex/settings/usage',
    note: '令牌来自 dsh 的 Codex 授权记录（未登录时本卡片显示「尚未配置」，用插件面板的 Codex 登录发起）。'
      + '限流窗口按时长判定周期，不按槽位名——本账号返回的是「每周」窗口而非 5 小时。',
  }),
  account({
    id: 'xai-subscription',
    name: 'Grok（X 订阅）',
    mode: 'subscription',
    adapter: 'xai-usage',
    channels: ['xai'],
    recordKey: XAI_RECORD_KEY,
    recordField: 'access',
    consoleUrl: 'https://grok.com/dashboard',
    note: 'X 订阅共享周额度与 Grok / Grok Build 共用（不折算 token）。令牌来自 dsh 的 Grok 登录记录（未登录时本卡片显示「尚未配置」，用 设置 → Grok 登录 发起）。xAI 公开 API（API key）另行按量计费，不扣此额度。',
  }),
  account({
    id: 'ark-plan',
    name: '火山方舟 Agent Plan',
    mode: 'subscription',
    adapter: 'ark-afp-usage',
    channels: ['ark', 'ark-auto'],
    credentialRefs: [VOLC_ACCESS_KEY_REF],
    secretRefs: [VOLC_SECRET_KEY_REF],
    consoleUrl: 'https://console.volcengine.com/ark',
    note: 'chat 与 auto 两条路由共用同一份订阅。四个周期（5 小时 / 每日 / 每周 / 每月）由同一批请求共同消耗，'
      + '逐条展示、绝不相加；AFP 是套餐积分单位，不是金额。',
  }),
  account({
    id: 'ollama-cloud',
    name: 'Ollama 云（Pro 订阅）',
    mode: 'mixed',
    adapter: 'ollama-balance',
    channels: ['ollama-cloud'],
    credentialRefs: ['OLLAMA_API_KEY'],
    consoleUrl: 'https://ollama.com/settings/billing',
    note: '订阅自带额度按周期重置（落成「每月额度」），充值额度不随周期失效；两者都是美元，'
      + '「可用余额」是两者之和，分项在下，不做汇率折算。',
  }),
  account({
    id: 'cline',
    name: 'Cline（ClinePass 订阅 + Credits）',
    mode: 'mixed',
    adapter: 'cline-credits',
    channels: ['cline'],
    credentialRefs: ['CLINE_API_KEY'],
    consoleUrl: 'https://app.cline.bot/dashboard',
    note: 'ClinePass 覆盖 `cline-pass/*` 系列模型，这类调用在服务端记为 `creditsUsed: 0`；'
      + '上游按量模型（如 `anthropic/claude-*`、`z-ai/glm-*`）扣的才是 Cline Credits 余额。'
      + '★判断扣费只看 `creditsUsed`：`costUsd` 是参考价值、`gatewayCost` 是上游网关成本，两者都不是对用户的扣费'
      + '（实测一次 238K token 的订阅内调用 `costUsd` 记 3,645,300 微美元而 `creditsUsed` 为 0）。'
      + '周期额度走 `GET /api/v1/users/me/plan/usage-limits`（滚动 5 小时 / 每周 / 每月三把独立的锁，不能相加），'
      + '套餐与取消状态走 `GET /api/v1/users/me/plan`。',
  }),
  account({
    id: 'opendesign',
    name: 'OpenDesign Cloud',
    // 既有订阅窗口（Design Plan），又有钱包余额（套餐用尽后按量扣）——两套口径分列展示。
    mode: 'mixed',
    adapter: 'opendesign-usage',
    channels: ['opendesign'],
    // ★按序尝试：先控制密钥（稳），再控制台会话 Cookie（能立刻用，但会过期）。
    //   runtime key（OPENDESIGN_API_KEY）**不能**放进这条链——官方要求账单接口拒绝它，
    //   放进来只会让用户看到「无查询权限」而不知为什么。
    credentialRefs: ['OPENDESIGN_CONTROL_KEY', 'OPENDESIGN_SESSION_COOKIE'],
    consoleUrl: 'https://open-design.ai/cloud/dashboard',
    note: '订阅制聚合网关（Claude / GPT / Gemini / Grok / Kimi）。额度取自**控制台自己用的接口**'
      + '（workspaces/current → billing/coding-plan-usage → billing/summary），因此需要控制台身份：'
      + '设备登录控制密钥（Bearer）或控制台会话 Cookie，二选一；推理用的 sk-amr-… 密钥按官方要求被账单接口拒绝。'
      + 'Design Plan 窗口按 durationSeconds 认周期（Plus 只有 7 天窗口、Go 才有 5 小时），窗口额度与钱包余额是两个口径、不相加。',
  }),
  account({
    id: 'deepseek-official',
    name: 'DeepSeek 官方',
    mode: 'api',
    adapter: 'deepseek-balance',
    channels: ['deepseek-official'],
    credentialRefs: ['DEEPSEEK_API_KEY'],
    consoleUrl: 'https://platform.deepseek.com/usage',
    note: '余额含充值余额与赠送余额两部分，两者有效期不同故分开展示。',
  }),
  account({
    id: 'openrouter',
    name: 'OpenRouter',
    mode: 'api',
    adapter: 'openrouter-credits',
    channels: ['openrouter'],
    credentialRefs: ['OPENROUTER_API_KEY'],
    consoleUrl: 'https://openrouter.ai/settings/credits',
    note: '账户余额 = 总充值 − 累计消耗；同一响应里若带 Key 级限额，单独标注为「Key 限额」，它与账户余额不是一回事。',
  }),
  account({
    id: 'moonshotai-cn',
    name: 'Kimi（月之暗面·国内站）',
    mode: 'api',
    adapter: 'moonshot-balance',
    channels: ['moonshotai-cn'],
    credentialRefs: ['KIMI_API_KEY'],
    consoleUrl: 'https://platform.moonshot.cn/console/info',
    note: '可用余额 = 现金余额 + 代金券余额；现金余额为负表示欠费（此时可用余额等于代金券余额）。国内站与国际站的 Key 互不通用。',
  }),
  account({
    id: 'zhipu',
    name: '智谱 GLM',
    mode: 'api',
    adapter: 'zhipu-balance',
    channels: ['zhipu'],
    credentialRefs: ['ZHIPU_API_KEY'],
    consoleUrl: 'https://bigmodel.cn/usercenter/proj-mgmt/apikeys',
    note: '余额取自控制台内部接口，HTTP 200 不代表成功（网关把「接口不存在」也包成 200），'
      + '故这里会校验响应体里的业务码，读不到就报错、绝不显示成 0。',
  }),
  account({
    id: 'ark-api',
    name: '火山方舟（API 按量）',
    mode: 'api',
    adapter: 'volc-billing-balance',
    channels: ['ark-api'],
    credentialRefs: [VOLC_ACCESS_KEY_REF],
    secretRefs: [VOLC_SECRET_KEY_REF],
    consoleUrl: 'https://console.volcengine.com/finance/bill',
    note: '方舟按量调用扣的是「火山引擎账号」余额，与 Agent Plan 套餐（AFP）是两个口径、不能相加；'
      + '同账号下其它火山产品也共用这笔余额，故数字偏大时属正常。',
  }),
]
