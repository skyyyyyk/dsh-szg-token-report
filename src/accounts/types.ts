/**
 * 账户查询的宿主内部类型（无运行时代码）。
 *
 * 与 `../protocol.ts` 的分工：协议层只放**跨进程可序列化**的卡片形状；
 * 这里的定义带查询实现、凭据值与控制流，只在宿主进程内使用。
 *
 * @module dsh-szg-token-report/accounts/types
 */

import type { AccountBalance, AccountBillingCycle, AccountExhaustion, AccountMode, AccountWindow } from '../protocol.ts'

/** 查询失败分类：决定卡片状态与文案，不含上游响应体。 */
export type AccountFailureKind =
  /** 凭据缺失或无效（401）。 */
  | 'auth'
  /** 凭据无查询权限（403）。 */
  | 'forbidden'
  /** 上游限流（429）。 */
  | 'throttled'
  /** 账号订阅/权限不足（403 但语义是「没有该套餐」）。 */
  | 'entitlement'
  /** 超时。 */
  | 'timeout'
  /** 网络或 DNS 失败。 */
  | 'network'
  /** 响应不是预期结构。 */
  | 'malformed'
  /** 其他 HTTP 失败。 */
  | 'http'

/**
 * 查询失败。
 *
 * `message` 是**可直接展示**的中文文案，构造时就已脱敏：不带凭据、不带上游原始响应体、
 * 不带请求头，最多带一个 HTTP 状态码。
 */
export class AccountQueryError extends Error {
  override readonly name = 'AccountQueryError'

  readonly kind: AccountFailureKind

  readonly status?: number

  /**
   * @param kind - 失败分类。
   * @param message - 已脱敏的可展示文案。
   */
  constructor(
    kind: AccountFailureKind,
    message: string,
    status?: number,
  ) {
    super(message)
    this.kind = kind
    this.status = status
  }
}

/** 一次查询所需的上下文。 */
export interface AccountQueryContext {
  /** 解析出的凭据值（仅本次查询内使用，不落盘、不进协议）。 */
  credential: string
  /**
   * 解析出的第二凭据（如火山引擎 Secret Access Key）。
   *
   * 只有账户定义了 `secretRefs` 时才有值。它与 `credential` 是**一对**：
   * 签名类接口（火山引擎 OpenAPI）必须两个都在，缺一不可。
   */
  secret?: string
  /** 供应商 API 基址（适配器默认值，或被 accounts.json 覆盖）。 */
  baseUrl: string
  /** 查询超时（毫秒）。 */
  timeoutMs: number
  /** 取数实现（测试注入用；缺省为全局 fetch）。 */
  fetchImpl?: typeof fetch
}

/** 一次成功查询的产出（订阅账户只给周期窗口，API 账户只给余额）。 */
export interface AccountQueryResult {
  /** 订阅周期窗口（API 账户可省略）。 */
  windows?: AccountWindow[]
  /** 余额列表（订阅账户可省略；多币种分行）。 */
  balances?: AccountBalance[]
  /**
   * 套餐计费周期（账单周期），供应商明确下发时才有。
   *
   * 与窗口是**两个不同口径**：窗口是「额度何时重置」，这里是「套餐买到哪天」。
   * 卡片头部「套餐剩 X」只认它，避免把 7 天滚动窗口的剩余当成月度套餐剩余。
   */
  billingCycle?: AccountBillingCycle | null
  /**
   * 「实测是否调不动」的结论（由 {@link AccountAdapter.probe} 单独测出来后再填）。
   *
   * 与 `windows` 严格分开：读数说「还剩 $0.029」，这一位说「但上游已经拒绝调用」——
   * 两个来源都可能与对方矛盾，正因为矛盾才要都展示。
   */
  exhaustion?: AccountExhaustion | null
  /** 该次查询的补充说明（覆盖账户级 `note`）。 */
  note?: string
}

/** 探针的判定结果（适配器内部的中间形态，`checkedAt` 由服务层统一盖时间）。 */
export interface AccountProbeOutcome {
  /**
   * 结论：`true` = 确认调不动，`false` = 确认能调，`null` = 本轮没测出结论。
   */
  exhausted: boolean | null
  /** 探针所用的模型/路径说明（公开信息，可进界面）。 */
  detail: string | null
}

/**
 * 一个查询适配器。
 *
 * 两段能力，**分开调用**：`query` 取读数（每次都跑），`probe` 实测可用性（可选、较慢、有成本）。
 * 分开而不是塞进 `query` 的原因：探针要真发一次推理请求，不能跟着「刷新账户」的脚步
 * 每分钟跑一遍；它有自己的判定与缓存节奏（见 {@link AccountDefinition.probeMinIntervalMs}）。
 */
export interface AccountAdapter {
  /** 适配器 id（accounts.json 用它指定，不按账户名猜）。 */
  id: string
  /** 该适配器的固定查询地址（前端无法指定，只有本地配置可覆盖）。 */
  defaultBaseUrl: string
  /** 是否允许 accounts.json 覆盖 `baseUrl`（指向第三方地址的适配器不允许）。 */
  allowsBaseUrlOverride: boolean
  /**
   * 执行查询。
   * @param ctx - 凭据、基址与超时。
   * @returns 归一化后的周期窗口与余额。
   */
  query(ctx: AccountQueryContext): Promise<AccountQueryResult>
  /**
   * 可选：**实测**这个账户此刻还能不能调用（用于额度接口不给上限的供应商）。
   *
   * 实现约定（违反任一条都会造成假阴性/假阳性）：
   *  1. 只发**最小**请求（如 `max_tokens: 1`），成本可忽略；
   *  2. 必须区分三种结果：上游明确拒绝额度 → `true`；上游正常受理 → `false`；
   *     其它任何情况（超时、429、参数错误、没拿到响应）→ **`null`（没有结论）**，
   *     绝不能因为「没问出结果」就报 `false`（那等于说「额度没问题」）；
   *  3. 失败不抛错：探针失败不该把整张卡变成「查询失败」——读数与探针是两个独立来源。
   * @param ctx - 凭据、基址与超时。
   * @returns 结论与探针说明。
   */
  probe?(ctx: AccountQueryContext): Promise<AccountProbeOutcome>
}

/** 一个账户的定义（出厂声明与 accounts.json 覆盖合并后的结果）。 */
export interface AccountDefinition {
  /** 账户 id。 */
  id: string
  /** 展示名。 */
  name: string
  /** 计费模式。 */
  mode: AccountMode
  /** 适配器 id；`none` = 该账户没有可用查询接口。 */
  adapter: string
  /**
   * 这个定义是谁写的。
   *
   * 决定界面上哪些操作有效：`file`（accounts.json，别的插件也会写）只允许隐藏，
   * 改名 / 换类型一律以那份文件为准；`builtin` / `custom` 才允许在界面上改。
   */
  source: 'builtin' | 'custom' | 'file'
  /** 该 id 是否被 accounts.json 显式声明（此时界面上的改名/换类型会被忽略）。 */
  pinned: boolean
  /**
   * 被隐藏的原因。
   *
   * `config`（accounts.json 的 `disabled` 或 `enabled: false`）优先级高于 `layout`
   * ——配置说「这个账号不该出现」，就不该被界面上的一个恢复按钮推翻。
   */
  hiddenBy: 'config' | 'layout' | null
  /** 关联的 dsh provider 标识（可多条通道指向同一账户）。 */
  channels: string[]
  /** 凭据引用名，按序尝试（第一个解析到值的生效）。 */
  credentialRefs: string[]
  /**
   * 第二凭据引用名，按序尝试（如火山引擎的 Secret Access Key）。
   *
   * 与 `credentialRefs` 的语义差别必须记住：后者是**任一命中即可**的候选链，
   * 这里装的是**与主凭据配对、必须同时解析成功**的那一半。空数组 = 该账户只有一个凭据。
   */
  secretRefs: string[]
  /**
   * 凭据**记录**地址（`<owner>/<id>`），用于没有 `refs` 键可取的 OAuth 类订阅。
   *
   * 为什么不能走 `credentialRefs`：记录地址的语法刻意与引用名不相交
   * （引用名是 POSIX 环境变量名，记录地址含 `/`），`resolve()` 永远解析不到记录。
   * 典型例子是 OpenAI Codex 订阅——令牌由 harness 的授权流程写进
   * `llm-pi-ai/openai-codex` 记录，只在 `records` 里、不在 `refs` 里。
   */
  recordKey: string | null
  /**
   * 从记录 payload 里取哪个字段作为凭据值（支持 `a.b` 逐层下钻）。
   *
   * 只在 {@link recordKey} 非空时有意义，且**必须显式给出**——payload 是记录属主的
   * 私有格式，插件不猜字段名，猜错会把「配置缺失」伪装成「认证失败」。
   */
  recordField: string | null
  /** 供应商控制台地址。 */
  consoleUrl: string | null
  /** 覆盖基址；null = 用适配器默认值。 */
  baseUrl: string | null
  /** 长期口径说明。 */
  note: string | null
  /** `adapter: none` 时的原因（替代「查询失败」文案）。 */
  unsupportedReason: string | null
  /** 低额度预警阈值（剩余百分比）。 */
  thresholds: { warn: number; critical: number }
  /** 该账户的最小刷新间隔（毫秒）。 */
  refreshMs: number
  /**
   * 「实测可用性」探针的最小间隔（毫秒）；0 = 该账户不跑探针。
   *
   * 比 {@link refreshMs} 长得多（默认 10 分钟）：探针会**真发一次推理请求**，
   * 跟着「刷新账户」的节奏每分钟跑一遍既浪费又容易被上游判成滥用。
   * 额度耗尽是分钟级才可能变化的事实，10 分钟粒度足够。
   */
  probeMinIntervalMs: number
  /** 是否参与查询与展示。 */
  enabled: boolean
}

/** accounts.json 的账户覆盖项（所有字段可选，未给的沿用出厂声明）。 */
export interface AccountOverride {
  name?: string
  mode?: AccountMode
  adapter?: string
  channels?: string[]
  credentialRefs?: string[]
  secretRefs?: string[]
  recordKey?: string
  recordField?: string
  consoleUrl?: string | null
  baseUrl?: string | null
  note?: string | null
  unsupportedReason?: string | null
  thresholds?: { warn?: number; critical?: number }
  refreshMs?: number
  /** 关掉实测探针（`false`）或显式打开（`true`）；不给则用出厂声明。 */
  probe?: boolean
  /** 探针最小间隔（毫秒）；0 = 不跑探针。 */
  probeMinIntervalMs?: number
  enabled?: boolean
}

/** accounts.json 的文档结构。 */
export interface AccountsFile {
  /** 全局缺省。 */
  defaults?: { refreshMs?: number; timeoutMs?: number }
  /** 账户覆盖/新增。 */
  accounts?: Record<string, AccountOverride>
  /** 要隐藏的出厂账户 id。 */
  disabled?: string[]
}

/** 一个账户的缓存项（只存在于宿主进程内存）。 */
export interface AccountCacheEntry {
  /** 最近一次成功取数的结果。 */
  result: AccountQueryResult | null
  /** 最近一次成功取数时间。 */
  fetchedAt: number | null
  /** 最近一次尝试时间（无论成败）。 */
  attemptedAt: number | null
  /** 最近一次失败（成功时清空）。 */
  failure: { kind: AccountFailureKind; message: string } | null
  /** 最近一次成功查询耗时。 */
  tookMs: number | null
  /**
   * 上次成功取数所用凭据的指纹（`长度:sha256 前 16 位`）。
   *
   * 只用于判断「凭据是否换了」——凭据一旦变化，旧数据必须立刻丢掉，
   * 否则会把上一个账户的余额展示给当前账户。指纹不可逆且不出宿主进程。
   */
  credentialPrint: string | null
  /**
   * 最近一次「实测可用性」的结论缓存（与读数缓存分开）。
   *
   * 单独存的原因：探针有自己的间隔（10 分钟）与失败语义（没结论 ≠ 有问题）。
   * 混进 `result` 会让每次刷新都把探针当读数的一部分重算，也分不清
   * 「这次测出来的」与「上次测出来还没过期」。
   */
  probe: AccountExhaustion | null
}
