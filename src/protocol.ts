/**
 * 用量报表的 host ↔ client JSON 协议。
 *
 * 这里只放**可序列化的数据形状**与常量：host 半边按它生产，浏览器半边按它渲染。
 * 两侧都 import 本文件，因此它必须自包含（不 import 任何运行时模块），
 * 也不能引用宿主内部对象——协议里出现的每个值都是普通 JSON。
 *
 * @module dsh-szg-token-report/protocol
 */

/** 报表路由前缀（host 注册、client 请求共用一处定义）。 */
export const REPORT_ROUTE_PREFIX = '/szg-token-report'
/** 报表数据端点。 */
export const REPORT_ROUTE = `${REPORT_ROUTE_PREFIX}/report`
/** 强制重建索引并返回报表。 */
export const REFRESH_ROUTE = `${REPORT_ROUTE_PREFIX}/refresh`
/** 价格表状态与一键同步。 */
export const PRICING_ROUTE = `${REPORT_ROUTE_PREFIX}/pricing`
/** 一键补价端点。 */
export const PRICING_SYNC_ROUTE = `${PRICING_ROUTE}/sync`
/** CSV 导出端点。 */
export const REPORT_CSV_ROUTE = `${REPORT_ROUTE}.csv`
/** 账户额度/余额端点（读缓存快照，不触发上游查询）。 */
export const ACCOUNTS_ROUTE = `${REPORT_ROUTE_PREFIX}/accounts`
/** 刷新账户端点（POST，触发上游查询；与报表刷新相互独立）。 */
export const ACCOUNTS_REFRESH_ROUTE = `${ACCOUNTS_ROUTE}/refresh`
/** 卡片布局端点（POST，改顺序/隐藏/新增/改名；只写布局文件，不触发上游查询）。 */
export const ACCOUNTS_LAYOUT_ROUTE = `${ACCOUNTS_ROUTE}/layout`
/** 明细跳转用的会话日志根（前端只展示，不做请求）。 */
export const DATA_DIR = 'szg-token-report'

/** 计费方式。 */
export type ReportBillingMode = 'metered' | 'subscription' | 'unpriced'

/** 一组的用量与金额（模型 / 通道 / 天 / 会话共用同一张量）。 */
export interface UsageBucket {
  /** 调用次数。 */
  calls: number
  /** 未缓存输入 token。 */
  input: number
  /** 输出 token。 */
  output: number
  /** 缓存命中读取 token。 */
  cacheHit: number
  /** 缓存未命中 token（含缓存写入）。 */
  cacheMiss: number
  /** token 合计。 */
  total: number
  /** 缓存命中率（0~100，无输入时为 null）。 */
  hitRate: number | null
  /** 实际支出（元）。 */
  cost: number
  /** 标价价值（元）；订阅通道也有值，未登记时与该组 cost 一致为 0。 */
  listCost: number
  /** 缓存节省（元）：命中 token 按未命中价的差额。 */
  saved: number
  /** 峰值时段 token（工作时间 9-12 / 14-18）。 */
  peakTokens: number
}

/** 按模型（含通道）的明细行。 */
export interface ModelBucket extends UsageBucket {
  /** 通道 id。 */
  provider: string
  /** 通道展示名。 */
  providerLabel: string
  /** 模型名。 */
  model: string
  /** 计费方式。 */
  billingMode: ReportBillingMode
  /** 命中价格显示（元/百万 token 或 /次、/张、/秒）。 */
  priceText: string
  /** 补充说明（版本迁移 / 路由 / 估算口径）。 */
  note?: string
}

/** 按通道的汇总行。 */
export interface ProviderBucket extends UsageBucket {
  /** 通道 id。 */
  provider: string
  /** 通道展示名。 */
  providerLabel: string
  /** 通道计费方式（该通道下若混有未登记模型，仍按通道口径展示）。 */
  billingMode: ReportBillingMode
  /** 该通道下未登记价格的调用次数。 */
  unpricedCalls: number
}

/** 按天的汇总行。 */
export interface DayBucket extends UsageBucket {
  /** 本地日期 `YYYY-MM-DD`。 */
  date: string
}

/** 按小时的汇总行。 */
export interface HourBucket extends UsageBucket {
  /** 0~23。 */
  hour: number
}

/** 按周的汇总行。 */
export interface WeekBucket extends UsageBucket {
  /** 该周周一的本地日期 `YYYY-MM-DD`。 */
  week: string
}

/** 按会话的汇总行。 */
export interface SessionBucket extends UsageBucket {
  /** 会话 id。 */
  sessionId: string
  /** 首个事件时间（epoch 毫秒）。 */
  firstTs: number
  /** 末个事件时间（epoch 毫秒）。 */
  lastTs: number
  /** 该会话用到的通道（去重）。 */
  providers: string[]
}

/** 未登记价格的组合（预警用）。 */
export interface UnpricedRow {
  /** 通道 id。 */
  provider: string
  /** 通道展示名。 */
  providerLabel: string
  /** 模型名。 */
  model: string
  /** 调用次数。 */
  calls: number
  /** token 合计。 */
  tokens: number
  /** 补价建议（可直接粘进覆盖文件的片段）。 */
  suggestion: string
}

/** 来源分类汇总（工具类用量：视觉 / 搜索 / 生图 / 生视频）。 */
export interface SourceBucket {
  /** 来源标签。 */
  source: string
  /** 展示名。 */
  label: string
  /** 调用次数。 */
  calls: number
  /** 单元用量合计（张 / 秒）。 */
  units: number
  /** 单元名。 */
  unitKind: string
  /** 实际支出。 */
  cost: number
  /** 标价价值。 */
  listCost: number
}

/** 价格表元信息。 */
export interface PricingMeta {
  /** 覆盖文件路径。 */
  path: string
  /** 覆盖文件自报的写入时间。 */
  updatedAt: string | null
  /** 覆盖条目数。 */
  entries: number
  /** 出厂表条目数。 */
  builtinEntries: number
}

/** 索引元信息（扫描口径与健康度）。 */
export interface IndexMeta {
  /** 会话日志根目录。 */
  sessionsRoot: string
  /** 扫描到的日志文件数。 */
  logs: number
  /** 解析的事件行数。 */
  events: number
  /** 抽出的用量行数。 */
  rows: number
  /** 跳过的坏行数。 */
  badLines: number
  /** 本次扫描耗时（毫秒）。 */
  tookMs: number
  /** 本次扫描时间（epoch 毫秒）。 */
  scannedAt: number
  /** 报告生成时间（epoch 毫秒）。 */
  generatedAt: number
  /** 是否命中缓存（true = 复用上次扫描，无需重读日志）。 */
  cached: boolean
  /** 读取失败的会话（诊断）。 */
  failed: Array<{ sessionId: string; error: string }>
}

/** 报表前端渲染需要的筛选窗口。 */
export type ReportRange = 'today' | '7d' | '30d' | 'all'

/** 完整报表数据（`GET /szg-token-report/report` 的响应体）。 */
export interface ReportData {
  /** 协议版本，前端据此拒绝不兼容的响应。 */
  version: 1
  /** 窗口口径回显。 */
  range: ReportRange
  /** 全部时间累计。 */
  totals: UsageBucket
  /** 今日。 */
  today: UsageBucket
  /** 昨日（用于环比）。 */
  yesterday: UsageBucket
  /** 本月。 */
  month: UsageBucket
  /** 本窗口内累计（随 range 变化）。 */
  window: UsageBucket
  /** 按模型明细（按支出降序）。 */
  models: ModelBucket[]
  /** 按通道汇总（按支出降序）。 */
  providers: ProviderBucket[]
  /** 按天（升序，末位最新）。 */
  days: DayBucket[]
  /** 24 小时分布（固定 24 项，按 range 内的数据填充）。 */
  hours: HourBucket[]
  /** 近若干周（升序）。 */
  weeks: WeekBucket[]
  /** 会话榜（按 token 降序，截断）。 */
  sessions: SessionBucket[]
  /** 工具类来源汇总。 */
  sources: SourceBucket[]
  /** 未登记价格的组合。 */
  unpriced: UnpricedRow[]
  /** 价格表元信息。 */
  pricing: PricingMeta
  /** 索引元信息。 */
  index: IndexMeta
}

/** 端点统一响应外壳。 */
export type ApiEnvelope<T> = { ok: true; data: T } | { ok: false; error: string }

/** 价格同步端点响应。 */
export interface PricingSyncResult {
  /** 同步是否执行（无 python 通道时为 false）。 */
  applied: boolean
  /** 新增/更新的条目数。 */
  changed: number
  /** 逐条说明。 */
  messages: string[]
  /** 同步后的价格表状态。 */
  pricing: PricingMeta
}

/** 报表请求参数。 */
export interface ReportQuery {
  /** 时间窗口（缺省 today）。 */
  range?: ReportRange
  /** 是否强制重建索引（缺省 false）。 */
  refresh?: boolean
}

/**
 * 账户计费模式。
 *
 * `mixed` 表示同一账户既有套餐额度又有额外付费余额：两者的有效期与扣费规则不同，
 * 卡片分两段展示，绝不合并成一个数字。
 */
export type AccountMode = 'subscription' | 'api' | 'mixed'

/**
 * 账户查询状态（前端据此选渲染形态，不自行推断）。
 *
 * `pending` 与 `stale` 的区别是**有没有旧数据**：前者画骨架卡片，后者保留旧值并标「上次数据」。
 */
export type AccountStatus =
  /** 尚未取到过数据：首次加载或首轮刷新进行中。 */
  | 'pending'
  /** 最近一次查询成功。 */
  | 'live'
  /** 有旧数据，最近一次查询失败或未执行：展示旧值并醒目标记。 */
  | 'stale'
  /** 未配置查询凭据。 */
  | 'unconfigured'
  /** 该账户没有可用的查询接口（原因见 `message`），不是失败。 */
  | 'unsupported'
  /** 凭据存在但没有查询权限。 */
  | 'forbidden'
  /** 被上游限流（429）。 */
  | 'throttled'
  /** 其他查询失败（`message` 已脱敏）。 */
  | 'error'

/** 订阅周期名。 */
export type AccountWindowKind = 'rolling' | 'daily' | 'weekly' | 'monthly'

/**
 * 一个订阅周期窗口。
 *
 * 周期之间**不可相加**：同一批请求可能同时受滚动、每周、每月窗口约束，
 * 因此每个周期独立展示百分比、重置时间与状态。
 */
export interface AccountWindow {
  /** 周期身份。 */
  kind: AccountWindowKind
  /** 周期展示名（5 小时 / 每日 / 每周 / 每月）。 */
  label: string
  /** 供应商给出的已用百分比（0~100）；供应商只给剩余量时为 null。 */
  percentUsed: number | null
  /** 剩余百分比 = 100 - 已用；供应商不提供百分比时为 null（不推算）。 */
  percentRemaining: number | null
  /**
   * 本周期已用量（配额制账户，如方舟 AFP 积分、Ollama 美元额度）。
   *
   * 只有供应商**直接给了用量与总额**时才有值——不会由百分比反推，
   * 也不会把未知总额的剩余量折算成用量。
   */
  usedAmount: number | null
  /** 本周期总额度（与 {@link usedAmount} 同单位）；供应商未给总额时为 null。 */
  totalAmount: number | null
  /** 剩余量（供应商只给剩余单位数时的剩余量；给百分比时为 null）。 */
  remainingAmount: number | null
  /** 金额/积分单位（AFP / USD / credits / 分钟）；无则为 null。 */
  unit: string | null
  /** 下次重置时间（epoch 毫秒）；供应商未给时为 null。 */
  resetsAt: number | null
  /** 距离重置的秒数（供应商直接给秒数时用它，否则由 `resetsAt` 推导）。 */
  resetInSec: number | null
  /**
   * 本周期开始时间（epoch 毫秒）。
   *
   * 三个来源，按可靠性排序：供应商直接下发（Codex 的窗口时长、Cline 的账单周期、OpenDesign 的
   * `windowStart`）> 按**固定窗口长**倒推（滚动 5 小时 / 每日 / 每周，窗口定义就是「重置时刻往前一个窗口长」）
   * > 按**月度周期**倒推（重置时刻往前一个月，标记在 {@link startsAtApproximate}）。
   * 没有任何可推依据时为 null——不编造。
   */
  startsAt: number | null
  /**
   * `startsAt` 是否为**近似值**：仅「月度周期按重置时刻往前一个月倒推」时为 true。
   *
   * 月度账单周期长度不固定（28~31 天），供应商又不给起点，因此这是推算而不是事实，
   * 界面与工具输出都必须标「约」。
   */
  startsAtApproximate: boolean
  /** 该周期的可用状态。 */
  status: 'ok' | 'rate-limited'
  /** 重置时间已过但仍未取到新数据：展示「等待供应商更新」，不得自行恢复成 100%。 */
  awaitingUpdate: boolean
}

/**
 * 一条余额。
 *
 * 两种口径分列：`available`/`toppedUp`/`granted` 是**账户余额**，
 * `keyLimit*` 是 **API Key 自身的消费限额**——后者不等于账户余额，必须分开展示。
 */
export interface AccountBalance {
  /** 币种（CNY / USD / credits）。 */
  currency: string
  /** 可用余额；供应商未提供时 null。 */
  available: number | null
  /** 充值余额；供应商未提供时 null。 */
  toppedUp: number | null
  /** 赠送/代金券余额；供应商未提供时 null。 */
  granted: number | null
  /** 供应商声明的账户可用状态（如 DeepSeek `is_available`）；未提供时 null。 */
  usable: boolean | null
  /** 该 Key 的限额（金额，同币种）；未设置限额时为 null。 */
  keyLimit: number | null
  /** 该 Key 的剩余限额；未设置限额时为 null。 */
  keyLimitRemaining: number | null
  /** 余额为负（欠费）。 */
  negative: boolean
}

/**
 * 供应商下发的**套餐计费周期**（账单周期）。
 *
 * 与 {@link AccountWindow} 的区别：窗口回答「多少额度、何时重置」，计费周期回答「这份套餐买到哪天」。
 * 两者长度可能不同，也**不能互相替代**：OpenDesign 的 PLUS 套餐按月计费（10-20 → 11-20），
 * 但 Design Plan 额度窗口是 7 天滚动（10-27 → 11-03）——把窗口剩余当成套餐剩余就会
 * 显示成「套餐只剩 3 天」（2026-10-31 用户实测踩到）。只有供应商明确给了起止才填，不推算。
 */
export interface AccountBillingCycle {
  /** 周期开始（epoch 毫秒）。 */
  start: number
  /** 周期结束（epoch 毫秒）。 */
  end: number
  /** 口径标签（如 `PLUS 套餐` / `Cline Pass (Monthly)`）；无则为 null。 */
  label: string | null
  /**
   * 是否**到期不续**（供应商的 `cancelAtPeriodEnd` 语义，已取消的订阅为 true）。
   *
   * 这是「到期之后还能不能用」的唯一判据，**不能靠周期长度推测**：
   *  - `true`：已排定取消/不续——到期后这条通道彻底不能调用（与「每周额度下周重置」是两回事）；
   *  - `false`：到期自动续费；
   *  - `null`：供应商未说明（不给默认值，界面不显示续费状态）。
   *
   * 可选是为兼容早期只给起止的适配器；宿主在归一化时补 null。
   */
  cancelAtPeriodEnd?: boolean | null
}

/**
 * 「账户实际已调不动」的证据（与周期剩余量是两个来源）。
 *
 * 为什么需要它：有些供应商的额度接口**不给上限**——Command Code 的 `credits` 只返回
 * `monthlyCredits`（本期剩余金额），连月额度的 cap 都没有；月额度耗光时它照样返回一个
 * 很小的正数（实测 $0.029），光看数字永远判不出「已经用完」。唯一可靠的判据是
 * **真发一次最小请求，看上游是否拒绝**：实测三个模型全部返回
 * `400 insufficient credits`，即账号级耗尽。
 *
 * 因此这一位不是「算出来的」，而是**测出来的**，与 `windows[].percentRemaining` 严格分开：
 * 前者是事实（上游不让你调了），后者是读数（供应商说还剩多少）。两者可能矛盾
 * ——正因为可能矛盾，才必须都展示。
 */
export interface AccountExhaustion {
  /**
   * 结论：`true` = 实测确认调不动（额度耗尽）；`false` = 实测确认能调；
   * `null` = **本轮没测出结论**（探针失败/超时/供应商没给可判定的响应）。
   *
   * 三态而不是布尔：把「问不到」说成「没问题」是最典型的假阴性，界面必须能表达「未知」。
   */
  exhausted: boolean | null
  /**
   * 判据来源，供界面如实交代「这个结论是怎么来的」。
   *
   * - `probe`：真发了一次最小请求，按上游响应判定（目前唯一实现）；
   * - `reported`：供应商在额度接口里自己声明不可用（如余额 `usable: false`）。
   */
  source: 'probe' | 'reported'
  /** 探测时间（epoch 毫秒）：结论有时效性，必须能看出来是什么时候测的。 */
  checkedAt: number | null
  /**
   * 探针用的模型/路径说明（如 `deepseek/deepseek-v4.1-flash`）。
   *
   * 只写模型 id 这类**公开信息**，绝不写响应体或凭据。
   */
  detail: string | null
}

/** 一张账户卡片。 */
export interface AccountCard {
  /** 账户 id（稳定标识，配置可覆盖）。 */
  id: string
  /** 展示名。 */
  name: string
  /** 计费模式。 */
  mode: AccountMode
  /** 查询适配器 id；`none` = 无可用接口。 */
  adapter: string
  /** 卡片来源（决定界面上哪些操作可用：改名只对 builtin/custom 生效）。 */
  source: AccountSource
  /**
   * 该卡片的定义是否由 `accounts.json` 写定。
   *
   * 为 true 时改名 / 换类型一律以那份配置为准（界面上会说明），
   * 因为那是**别的插件也会写**的文件，两边抢着定义同一个 id 必然出分歧。
   */
  pinned: boolean
  /** 关联的 dsh provider 标识。 */
  channels: string[]
  /** 关联通道的展示名。 */
  channelLabels: string[]
  /** 该账户使用的凭据引用名（只给名字，便于提示「去哪里配置」；值永不出宿主）。 */
  credentialRefs: string[]
  /**
   * 该账户需要的**第二凭据**引用名（如火山引擎的 Secret Access Key）。
   *
   * 与 {@link credentialRefs} 的区别：后者是「按序取第一个解析到的」的**候选链**，
   * 这里装的是「与主凭据配对、必须同时具备」的那一半。为空表示该账户只需要一个凭据。
   */
  secretRefs: string[]
  /**
   * 该账户的凭据**记录**地址（`<owner>/<id>`），OAuth 类订阅才有。
   *
   * 与 `credentialRefs` 互斥：这类账户的令牌由授权流程写进记录，
   * 界面上要提示的是「去哪个记录/哪次登录」，而不是「去设哪个环境变量」。
   */
  recordKey: string | null
  /** 供应商控制台地址（仅 https；无法查询时仍可一键跳转）。 */
  consoleUrl: string | null
  /** 当前状态。 */
  status: AccountStatus
  /** 最近一次成功取数时间（epoch 毫秒）；从未成功为 null。 */
  fetchedAt: number | null
  /** 最近一次查询尝试时间（epoch 毫秒）。 */
  attemptedAt: number | null
  /** 状态说明（已脱敏，可直接展示）。 */
  message: string | null
  /** 口径说明（周期不可相加、需 AK/SK、Alpha 接口等）。 */
  note: string | null
  /**
   * 套餐计费周期（账单周期）；供应商未下发时为 null。
   *
   * 卡片头部的「套餐剩 X」取自它，与额度窗口的「剩 X」是两件事。
   */
  billingCycle: AccountBillingCycle | null
  /** 订阅周期窗口。 */
  windows: AccountWindow[]
  /** 余额列表（多币种分行）。 */
  balances: AccountBalance[]
  /**
   * 「实测是否调不动」的证据；没有探针结论时为 null。
   *
   * 与 {@link windows} 的剩余百分比是**两个来源**：读数来自额度接口，这一位来自真实调用。
   * 供应商不给月额度上限时（Command Code / OpenDesign 这类），只有这一位能判出「已经用完」。
   */
  exhaustion: AccountExhaustion | null
  /** 低额度预警阈值（百分比）。 */
  thresholds: { warn: number; critical: number }
  /** 最近一次成功查询耗时（毫秒）。 */
  tookMs: number | null
}

/**
 * 一张卡片的来源。
 *
 * 三者的**可编辑性不同**，因此必须区分，而不是都叫「账户」：
 *  - `builtin`：出厂声明（写在本插件代码里），只能隐藏 / 改名 / 换类型，删不掉；
 *  - `custom`：在用量报表页里加的（落在布局文件 `account-cards.json` 的 `cards` 里），可改名 / 换类型 / 彻底删除；
 *  - `file`：`accounts.json` 声明的（多账号订阅插件也会写这份文件来登记新账号），
 *    字段以那份配置为准——界面上只允许隐藏，改名 / 换类型会被忽略（配置与展示分层，谁写谁说了算）。
 */
export type AccountSource = 'builtin' | 'custom' | 'file'

/**
 * 卡片分组。
 *
 * 与 {@link AccountMode} 的关系：`mixed` 归入订阅组（它确实带订阅额度），
 * 只有 `api` 进余额组——这条映射只写一次，宿主与浏览器半边共用同一份判据。
 */
export type AccountGroup = 'subscription' | 'api'

/**
 * 卡片落在哪个分组。
 * @param mode - 计费模式。
 * @returns 分组 id。
 */
export function groupOf(mode: AccountMode): AccountGroup {
  return mode === 'api' ? 'api' : 'subscription'
}

/** 可添加候选的来源分类（决定界面上的文案与按钮语义）。 */
export type AccountCandidateKind =
  /** 已被隐藏（删除）的卡片：可一键恢复。 */
  | 'hidden'
  /** `accounts.json` 里被停用的账户：界面上不能恢复，只能去改那份文件。 */
  | 'locked'
  /** 现有供应商里尚未建卡的通道：新增一张卡片。 */
  | 'provider'

/**
 * 一个可添加的卡片候选。
 *
 * 它是**建议**而不是事实：`adapter` / `credentialRefs` / `mode` 都是按同族账户与
 * 路由配置推导出来的预填值，用户可以全部改掉再提交。`reason` 必须写清「为什么这么建议」，
 * 否则用户看到的是一堆没法判断的默认值。
 */
export interface AccountCandidate {
  /** 卡片 id（新增时用，通常等于路由 id）。 */
  id: string
  /** 建议的展示名。 */
  name: string
  /** 建议的卡片类型。 */
  mode: AccountMode
  /** 建议的查询适配器；`none` = 只展示名称与控制台入口，不查询。 */
  adapter: string
  /** 关联的 dsh provider 通道。 */
  channels: string[]
  /** 通道展示名。 */
  channelLabels: string[]
  /** 建议的凭据引用名（取自路由的 `apiKeyEnv` 或同族账户）。 */
  credentialRefs: string[]
  /** 建议的第二凭据引用名（AK/SK 类）。 */
  secretRefs: string[]
  /** 控制台地址。 */
  consoleUrl: string | null
  /** 口径说明。 */
  note: string | null
  /** `adapter: none` 时的原因。 */
  unsupportedReason: string | null
  /** 候选分类。 */
  kind: AccountCandidateKind
  /** 该候选对应的卡片来源。 */
  source: AccountSource
  /** 建议理由（一句话，直接展示）。 */
  reason: string
  /** 该候选是否真的能查到数（适配器已注册）。 */
  queryable: boolean
  /** 与哪张已显示的卡片同族（共用查询端点 / 同一家供应商）；无则为 null。 */
  relatedId: string | null
  /** 界面是否允许直接添加/恢复（`locked` 为 false）。 */
  addable: boolean
}

/** 可选的查询适配器（新增卡片对话框的下拉项）。 */
export interface AdapterOption {
  /** 适配器 id；`none` = 暂不查询。 */
  id: string
  /** 展示名。 */
  label: string
  /** 该适配器产出什么：订阅周期额度 / 余额 / 两者都有。 */
  kind: 'quota' | 'balance' | 'mixed' | 'none'
  /** 凭据要求（一句话）。 */
  needs: string
  /** 该供应商控制台地址（预填用）。 */
  consoleUrl: string | null
  /** 是否允许自定义基址。 */
  allowsBaseUrlOverride: boolean
}

/** 布局文件元信息与控制面（浏览器半边据此决定哪些按钮可用）。 */
export interface AccountLayoutInfo {
  /** 布局文件路径（`$DSH_HOME/szg-token-report/account-cards.json`）。 */
  path: string
  /** 布局文件当前是否存在。 */
  exists: boolean
  /** 最近一次写入时间（ISO 字符串）；从未写过时为 null。 */
  updatedAt: string | null
  /** 宿主是否能写这个文件（false = 只读，界面禁用编辑并说明）。 */
  writable: boolean
  /** 布局里的自定义卡片数。 */
  customCards: number
  /** 当前被隐藏的卡片数。 */
  hiddenCount: number
  /** 布局诊断（解析失败、被忽略的条目等，可直接展示）。 */
  notices: string[]
}

/** 布局写操作的载荷（整表语义的操作集，服务端逐条校验）。 */
export type AccountLayoutOp =
  /** 隐藏一张卡片（= 删除，可恢复）。 */
  | { op: 'hide'; id: string }
  /** 恢复一张被隐藏的卡片。 */
  | { op: 'restore'; id: string }
  /**
   * 组内重排。
   *
   * `ids` 必须是该组**当前可见卡片的完整排列**：只提交「移动了哪两张」在并发下会错位，
   * 而整表排列能被服务端逐项校验（集合不一致就拒绝），因此不可能靠一次误操作丢掉卡片。
   */
  | { op: 'reorder'; group: AccountGroup; ids: string[] }
  /** 新增一张卡片（从现有供应商或模板）。 */
  | { op: 'add'; card: AccountCardDraft }
  /** 改展示名 / 改卡片类型（`file` 来源的卡片会被拒绝，见 {@link AccountSource}）。 */
  | { op: 'update'; id: string; patch: { name?: string; mode?: AccountMode } }
  /** 彻底删除一张自定义卡片（仅 `custom` 来源）。 */
  | { op: 'remove'; id: string }
  /** 清空布局：恢复出厂顺序与可见性，并删掉所有自定义卡片。 */
  | { op: 'reset' }

/** 新增卡片时提交的草稿（服务端只采信白名单字段）。 */
export interface AccountCardDraft {
  /** 卡片 id（留空时由服务端取 `channels[0]`）。 */
  id?: string
  /** 展示名。 */
  name?: string
  /** 卡片类型。 */
  mode?: AccountMode
  /** 查询适配器。 */
  adapter?: string
  /** 关联通道。 */
  channels?: string[]
  /** 凭据引用名。 */
  credentialRefs?: string[]
  /** 第二凭据引用名。 */
  secretRefs?: string[]
  /** 控制台地址。 */
  consoleUrl?: string | null
  /** 口径说明。 */
  note?: string | null
  /** 不可查询时的原因。 */
  unsupportedReason?: string | null
}

/** 布局端点响应。 */
export interface AccountsLayoutResult {
  /** 操作后的最新快照（前端直接换上，不必再拉一次）。 */
  data: AccountsData
  /** 本次操作的说明（已脱敏，可直接展示）。 */
  notice: string
  /** 本次写入留下的备份文件路径；未写盘时为 null。 */
  backup: string | null
}

/** 账户端点响应。 */
export interface AccountsData {
  /** 协议版本，前端据此拒绝不兼容响应。 */
  version: 1
  /** 账户卡片（已按布局顺序排好、已去掉被隐藏的）。 */
  accounts: AccountCard[]
  /** 正在刷新中的账户 id。 */
  refreshing: string[]
  /** accounts.json 覆盖文件路径（不存在时仍给出预期路径）。 */
  configPath: string
  /** 本次快照生成时间（epoch 毫秒）。 */
  generatedAt: number
  /** 可添加的卡片候选（含已隐藏的卡片与未建卡的供应商通道）。 */
  candidates: AccountCandidate[]
  /** 可选的查询适配器（新增卡片对话框用）。 */
  adapters: AdapterOption[]
  /**
   * 账户配置与目录的诊断（适配器名写错、通道冲突、供应商目录降级等）。
   *
   * 必须能展示出来：这些是「卡片为什么是空的/查不到数」的真正原因，
   * 只写进宿主日志等于没告诉用户。
   */
  notices: string[]
  /** 布局元信息（路径、可写性、诊断）。 */
  layout: AccountLayoutInfo
}

/** 账户刷新端点响应。 */
export interface AccountsRefreshResult {
  /** 刷新后的快照。 */
  data: AccountsData
  /** 本次真正发起上游查询的账户 id。 */
  refreshed: string[]
  /** 因最小刷新间隔或不可查询而跳过的账户 id。 */
  skipped: string[]
}

/** 把 range 归一成合法值。 */
export function normalizeRange(value: string | null | undefined): ReportRange {
  switch (value) {
    case 'today': return 'today'
    case '7d': return '7d'
    case '30d': return '30d'
    case 'all': return 'all'
    default: return 'today'
  }
}
