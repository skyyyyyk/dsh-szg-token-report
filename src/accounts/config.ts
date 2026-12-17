/**
 * 账户配置：出厂声明 + 布局自定义卡片 + `$DSH_HOME/szg-token-report/accounts.json` 覆盖。
 *
 * 三层各归其主，越靠后优先级越高：
 *  1. **出厂声明**（`./catalog.ts`）：代码里写死的 `BUILTIN_ACCOUNTS`；
 *  2. **布局自定义卡片**（`account-cards.json` 的 `cards`，报表页里「添加卡片」写的）：
 *     在出厂声明之上定义**新**账户，或覆盖出厂账户的非关键字段；
 *  3. **accounts.json 覆盖**：手工配置与其它插件（多账号订阅会往这份文件登记新账号）写的，
 *     优先级最高；界面上的改名 / 换类型对它无效（`pinned`）。
 *
 * 两份文件都按 mtime 热加载（与价格覆盖表同一手法），因此「新增一个账户 / 换一个凭据引用 /
 * 隐藏某个不关心的账户 / 调顺序」都不需要重启宿主。
 *
 * 非法输入一律**降级 + 记警告**，绝不静默采用：`adapter` 指向不存在的适配器时退回
 * `none`（展示为「暂未接入」而不是查询失败），`baseUrl` 指向非安全协议时忽略。
 *
 * @module dsh-szg-token-report/accounts/config
 */

import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { DATA_DIR_NAME, fileStamp } from '../pricing.ts'
import { ACCOUNTS_FILE, BUILTIN_ACCOUNTS, DEFAULT_PROBE_MIN_INTERVAL_MS, DEFAULT_REFRESH_MS, DEFAULT_THRESHOLDS, DEFAULT_TIMEOUT_MS } from './catalog.ts'
import { emptyLayout, type AccountLayout, type AccountLayoutCard, type AccountLayoutStore } from './layout.ts'
import type { AccountDefinition, AccountOverride, AccountsFile } from './types.ts'

/** 缺失文件时的兜底解析结果。 */
const EMPTY: AccountsFile = {}

/** 单条账户可接受的最小刷新间隔（毫秒）：低于它只会浪费供应商配额。 */
const MIN_REFRESH_MS = 10_000
/** 单条账户可接受的最大刷新间隔（毫秒）。 */
const MAX_REFRESH_MS = 3_600_000
/**
 * 探针间隔的上限（毫秒）：一天。
 *
 * 上限比刷新间隔的 1 小时大得多——探针本来就应该比读数稀疏（它真发推理请求）。
 * 超过一天的值没有意义：那时「额度已用完」早已可能被重置，探测过期太久。
 */
const MAX_PROBE_INTERVAL_MS = 86_400_000

/** 解析后的配置视图。 */
export interface AccountDefinitions {
  /**
   * 生效的账户定义。
   *
   * 三条已应用的规则：布局顺序、隐藏过滤、展示层覆盖（改名 / 换类型）。
   */
  accounts: AccountDefinition[]
  /**
   * 全部声明（含被隐藏与被停用的），顺序与 {@link accounts} 同一口径。
   *
   * 存在的意义是「恢复 / 添加」候选：被删掉的卡片必须还能被列出来，
   * 否则用户点错一次就再也找不回来了。
   */
  declarations: AccountDefinition[]
  /** 当前被隐藏的 id（配置停用 + 布局隐藏），按声明顺序。 */
  hidden: string[]
  /** 布局文件元信息（路径、可写性、诊断）。 */
  layout: {
    /** 布局文件路径。 */
    path: string
    /** 文件是否存在。 */
    exists: boolean
    /** 宿主是否能写这个文件。 */
    writable: boolean
    /** 最近一次写入时间（ISO）。 */
    updatedAt: string | null
    /** 布局里的自定义卡片数。 */
    customCards: number
    /** 布局诊断。 */
    notices: string[]
  }
  /** 配置阶段发现的警告（可直接展示，不含密钥）。 */
  warnings: string[]
  /** 查询缺省（毫秒）。 */
  defaults: { refreshMs: number; timeoutMs: number }
}

/**
 * 判断 `baseUrl` 覆盖是否可接受：只允许 https，或指向本机的 http。
 * @param value - 候选基址。
 * @returns 是否接受。
 */
function acceptableBaseUrl(value: string): boolean {
  try {
    const url = new URL(value)
    if (url.protocol === 'https:') return true
    return url.protocol === 'http:' && (url.hostname === '127.0.0.1' || url.hostname === 'localhost')
  } catch {
    return false
  }
}

/**
 * 读一个可选字符串字段：缺失或非字符串返回 null。
 * @param raw - 原始值。
 * @returns 去空白后的字符串或 null。
 */
function optionalText(raw: unknown): string | null {
  if (typeof raw !== 'string') return null
  const value = raw.trim()
  return value.length > 0 ? value : null
}

/**
 * 读字符串数组：丢弃非字符串与空串，保留顺序并去重。
 * @param raw - 原始值。
 * @returns 字符串数组；非数组返回 null。
 */
function textArray(raw: unknown): string[] | null {
  if (!Array.isArray(raw)) return null
  const seen = new Set<string>()
  for (const item of raw) {
    const value = optionalText(item)
    if (value !== null) seen.add(value)
  }
  return [...seen]
}

/**
 * 夹取数值到区间。
 * @param raw - 原始值。
 * @param min - 下界。
 * @param max - 上界。
 * @param fallback - 兜底值。
 * @returns 夹取后的数。
 */
function clampNumber(raw: unknown, min: number, max: number, fallback: number): number {
  const num = typeof raw === 'number' ? raw : Number.NaN
  if (!Number.isFinite(num)) return fallback
  return Math.min(max, Math.max(min, num))
}

/**
 * 把布局里的一张自定义卡片翻成一层覆盖项。
 *
 * 复用的是同一套字段校验与默认值逻辑（{@link AccountsCatalog.merge}），
 * 因此「界面加的卡片」与「手写 accounts.json 加的卡片」走的是**同一条**合并路径，
 * 不会出现两套行为。
 * @param card - 布局里的自定义卡片。
 * @returns 覆盖项。
 */
function overrideOfLayoutCard(card: AccountLayoutCard): AccountOverride {
  return {
    name: card.name,
    mode: card.mode,
    adapter: card.adapter,
    channels: card.channels,
    credentialRefs: card.credentialRefs,
    secretRefs: card.secretRefs,
    consoleUrl: card.consoleUrl,
    note: card.note,
    unsupportedReason: card.unsupportedReason,
  }
}

/** 账户目录：出厂声明、布局自定义卡片与覆盖文件合并后的视图。 */
export class AccountsCatalog {
  private readonly filePath: string

  private readonly knownAdapters: ReadonlySet<string>

  private readonly lockedBaseUrls: ReadonlySet<string>

  private readonly layout: AccountLayoutStore | null

  private cached: AccountDefinitions | null = null

  private cachedKey = ''

  /**
   * @param dshHome - dsh home 绝对路径。
   * @param knownAdapters - 已注册的适配器 id 集合（配置里未登记的适配器一律退回 `none`）。
   * @param lockedBaseUrls - 不接受 `baseUrl` 覆盖的适配器 id（签名类接口改址即验签失败）。
   * @param layout - 布局仓（顺序 / 隐藏 / 改名 / 自定义卡片）；缺省表示不启用布局层。
   */
  constructor(
    dshHome: string,
    knownAdapters: ReadonlySet<string>,
    lockedBaseUrls: ReadonlySet<string> = new Set(),
    layout: AccountLayoutStore | null = null,
  ) {
    this.filePath = join(dshHome, DATA_DIR_NAME, ACCOUNTS_FILE)
    this.knownAdapters = knownAdapters
    this.lockedBaseUrls = lockedBaseUrls
    this.layout = layout
  }

  /** 覆盖文件路径。 */
  get path(): string {
    return this.filePath
  }

  /**
   * 作废缓存，下一次 {@link definitions} 重新读盘。
   *
   * 为什么必须显式提供：缓存键是两份文件的 mtime，而**写盘方就是本进程**——
   * 同一毫秒内连续两次写入会让时间戳分不出先后，此时若不主动作废，
   * 「刚调完顺序下一次快照还是旧顺序」。宁可多读一次文件，也不要这种自欺。
   */
  invalidate(): void {
    this.cached = null
    this.cachedKey = ''
  }

  /**
   * 当前生效的账户定义（按两份文件的 mtime 热加载）。
   * @returns 账户定义、全部声明、隐藏清单、布局元信息、警告与查询缺省。
   */
  definitions(): AccountDefinitions {
    // 缓存键必须同时包含两份文件的时间戳：只认 accounts.json 会让「改了布局不生效」。
    const key = `${fileStamp(this.filePath).toString()}|${this.layoutStamp().toString()}`
    if (this.cached !== null && key === this.cachedKey) return this.cached

    const warnings: string[] = []
    const file = this.readFile(warnings)
    const layoutView = this.layout?.view() ?? null
    const layout: AccountLayout = layoutView?.layout ?? emptyLayout()
    const disabled = new Set(textArray(file.disabled) ?? [])
    const overrides = file.accounts ?? {}
    const customCards = new Map<string, AccountLayoutCard>()
    for (const card of layout.cards) customCards.set(card.id, card)

    /** 归一化后的声明（声明顺序 = 出厂 → 覆盖新增 → 布局新增）。 */
    const declarations: AccountDefinition[] = []
    const claimed = new Map<string, string>()

    const ids = new Set<string>([
      ...BUILTIN_ACCOUNTS.map(account => account.id),
      ...Object.keys(overrides),
      ...customCards.keys(),
    ])
    for (const id of ids) {
      const base = BUILTIN_ACCOUNTS.find(account => account.id === id)
      const custom = customCards.get(id)
      const override = overrides[id]
      if (base === undefined && custom === undefined && override === undefined) continue
      // 两层折叠：先布局（低），再 accounts.json（高）。缺一层就少折一次，
      // 既少一遍校验告警，也让「谁写的最清楚」在代码里一眼可见。
      // 来源只由**最底层**决定：有出厂声明就是 builtin，否则看是谁把它写出来的。
      const source: AccountDefinition['source'] = base !== undefined
        ? 'builtin'
        : custom !== undefined ? 'custom' : 'file'
      let merged = this.merge(id, base, custom === undefined ? {} : overrideOfLayoutCard(custom), warnings, source)
      if (override !== undefined) merged = this.merge(id, merged, override, warnings, source)
      merged.pinned = override !== undefined
      merged.hiddenBy = disabled.has(id) || !merged.enabled
        ? 'config'
        : layout.hidden.includes(id) ? 'layout' : null

      // 通道声明冲突：先登记者胜。判据与**声明顺序**绑定，与展示顺序无关——
      // 这样「调顺序」绝不会改变「哪张卡负责查哪条通道」。
      const channels: string[] = []
      for (const channel of merged.channels) {
        const owner = claimed.get(channel)
        if (owner !== undefined && owner !== merged.id) {
          warnings.push(`通道 ${channel} 同时被账户 ${owner} 与 ${merged.id} 声明，已保留前者`)
          continue
        }
        claimed.set(channel, merged.id)
        channels.push(channel)
      }
      declarations.push({ ...merged, channels })
    }

    // 顺序：布局的 order 优先（只认已知 id），其余按声明顺序追加。
    const known = new Set(declarations.map(definition => definition.id))
    const ordered = layout.order.filter(id => known.has(id))
    const listed = new Set(ordered)
    for (const definition of declarations) {
      if (!listed.has(definition.id)) {
        ordered.push(definition.id)
        listed.add(definition.id)
      }
    }
    const byId = new Map(declarations.map(definition => [definition.id, definition]))
    const sortedDeclarations = ordered
      .map(id => byId.get(id))
      .filter((item): item is AccountDefinition => item !== undefined)

    // 展示层覆盖：改名 / 换类型。`pinned` 的卡片以 accounts.json 为准，跳过覆盖
    // 并给一条诊断——否则用户会以为「改名没保存」是插件出了 bug。
    // ★覆盖结果写回 `finalById`，`accounts` 与 `declarations` **共用同一份**：
    //   前者是展示，后者是「界面上正好在操作哪张卡」（改名/换类型要拿它比），
    //   两份名字不一致会让「输入同样的名字却被判成有改动」这种怪事发生。
    const finalById = new Map<string, AccountDefinition>()
    for (const definition of sortedDeclarations) {
      const view = layout.overrides[definition.id]
      const next = view === undefined ? definition : { ...definition }
      if (view !== undefined) {
        const changed = (view.name !== undefined && view.name !== definition.name)
          || (view.mode !== undefined && view.mode !== definition.mode)
        if (definition.pinned) {
          if (changed) warnings.push(`卡片 ${definition.id} 由 accounts.json 定名，布局里的显示名/类型覆盖已忽略`)
        } else {
          if (view.name !== undefined) next.name = view.name
          if (view.mode !== undefined) next.mode = view.mode
        }
      }
      finalById.set(definition.id, next)
    }
    const finalDeclarations = sortedDeclarations.map(definition => finalById.get(definition.id) ?? definition)
    const visible = finalDeclarations.filter(definition => definition.hiddenBy === null)

    const defaults = {
      refreshMs: clampNumber(file.defaults?.refreshMs, MIN_REFRESH_MS, MAX_REFRESH_MS, DEFAULT_REFRESH_MS),
      timeoutMs: clampNumber(file.defaults?.timeoutMs, 1_000, 120_000, DEFAULT_TIMEOUT_MS),
    }
    const result: AccountDefinitions = {
      accounts: visible,
      declarations: finalDeclarations,
      hidden: finalDeclarations.filter(definition => definition.hiddenBy !== null).map(definition => definition.id),
      layout: {
        path: layoutView?.path ?? '',
        exists: layoutView?.exists ?? false,
        writable: layoutView?.writable ?? false,
        updatedAt: layout.updatedAt,
        customCards: layout.cards.length,
        notices: layoutView?.notices ?? [],
      },
      warnings,
      defaults,
    }
    this.cached = result
    this.cachedKey = key
    return this.cached
  }

  /**
   * 布局文件的时间戳（未启用布局层时为 NaN）。
   * @returns mtime 毫秒值。
   */
  private layoutStamp(): number {
    return this.layout === null ? Number.NaN : fileStamp(this.layout.path)
  }

  /**
   * 读并解析覆盖文件；缺失或损坏都退化为「无覆盖」并记一条警告。
   * @param warnings - 警告收集器。
   * @returns 解析结果。
   */
  private readFile(warnings: string[]): AccountsFile {
    if (!existsSync(this.filePath)) return EMPTY
    try {
      const parsed: unknown = JSON.parse(readFileSync(this.filePath, 'utf8'))
      if (typeof parsed !== 'object' || parsed === null) {
        warnings.push('accounts.json 顶层不是对象，已忽略')
        return EMPTY
      }
      return parsed
    } catch (error) {
      warnings.push(`accounts.json 解析失败（${error instanceof Error ? error.message : String(error)}），已忽略`)
      return EMPTY
    }
  }

  /**
   * 合并单条账户：上一层为基础，覆盖项逐个替换并校验。
   * @param id - 账户 id。
   * @param base - 上一层定义（可为 undefined，表示纯新增账户）。
   * @param override - 覆盖项。
   * @param warnings - 警告收集器。
   * @param source - 新账户（没有上一层）时的来源标记。
   * @returns 生效定义。
   */
  private merge(
    id: string,
    base: AccountDefinition | undefined,
    override: AccountOverride,
    warnings: string[],
    source: AccountDefinition['source'],
  ): AccountDefinition {
    const modeRaw = optionalText(override.mode)
    const mode = modeRaw === 'subscription' || modeRaw === 'api' || modeRaw === 'mixed' ? modeRaw : base?.mode ?? 'api'
    if (modeRaw !== null && modeRaw !== mode) warnings.push(`账户 ${id} 的计费模式 ${modeRaw} 非法，已用 ${mode}`)

    const adapterRaw = optionalText(override.adapter)
    let adapter = adapterRaw ?? base?.adapter ?? 'none'
    if (adapterRaw !== null && !this.knownAdapters.has(adapterRaw) && adapterRaw !== 'none') {
      warnings.push(`账户 ${id} 指定的查询适配器 ${adapterRaw} 不存在，已按「暂未接入」处理`)
      adapter = 'none'
    }

    const baseUrlRaw = override.baseUrl === null ? null : optionalText(override.baseUrl) ?? base?.baseUrl ?? null
    let baseUrl = baseUrlRaw
    if (baseUrl !== null && this.lockedBaseUrls.has(adapter)) {
      warnings.push(`账户 ${id} 的查询基址不可覆盖（${adapter} 是签名类接口，改址必然验签失败），已忽略`)
      baseUrl = null
    } else if (baseUrl !== null && !acceptableBaseUrl(baseUrl)) {
      warnings.push(`账户 ${id} 的基址被忽略：只接受 https 或本机 http`)
      baseUrl = null
    }

    const thresholds = {
      warn: clampNumber(override.thresholds?.warn, 0, 100, base?.thresholds.warn ?? DEFAULT_THRESHOLDS.warn),
      critical: clampNumber(override.thresholds?.critical, 0, 100, base?.thresholds.critical ?? DEFAULT_THRESHOLDS.critical),
    }
    const normalizedThresholds = thresholds.warn <= thresholds.critical
      ? { warn: Math.max(thresholds.warn, thresholds.critical + 1), critical: thresholds.critical }
      : thresholds

    const consoleUrlOverride = override.consoleUrl === null ? null : optionalText(override.consoleUrl) ?? base?.consoleUrl ?? null
    const noteOverride = override.note === null ? null : optionalText(override.note) ?? base?.note ?? null
    const reasonOverride = override.unsupportedReason === null
      ? null
      : optionalText(override.unsupportedReason) ?? base?.unsupportedReason ?? null

    const recordKey = optionalText(override.recordKey) ?? base?.recordKey ?? null
    const recordField = optionalText(override.recordField) ?? base?.recordField ?? null
    if (recordKey !== null && recordField === null) {
      // 缺字段路径 = 取不到令牌，且症状会伪装成「没登录」。加载时就点出来，别让它拖到查询期。
      warnings.push(`账户 ${id} 声明了凭据记录 ${recordKey} 却没给 recordField，该账户将显示为未配置`)
    }
    // 记录与引用名互斥：两处都配会让「用哪个」取决于代码顺序，此处显式取记录并提示。
    if (recordKey !== null && ((override.credentialRefs ?? base?.credentialRefs ?? []).length > 0)) {
      warnings.push(`账户 ${id} 同时声明了凭据记录与 credentialRefs，已按凭据记录取令牌`)
    }

    return {
      id,
      name: optionalText(override.name) ?? base?.name ?? id,
      mode,
      adapter,
      source: base?.source ?? source,
      pinned: base?.pinned ?? false,
      hiddenBy: null,
      channels: textArray(override.channels) ?? base?.channels ?? [],
      credentialRefs: textArray(override.credentialRefs) ?? base?.credentialRefs ?? [],
      secretRefs: textArray(override.secretRefs) ?? base?.secretRefs ?? [],
      recordKey: optionalText(override.recordKey) ?? base?.recordKey ?? null,
      recordField: optionalText(override.recordField) ?? base?.recordField ?? null,
      consoleUrl: this.safeConsoleUrl(consoleUrlOverride, id, warnings),
      baseUrl,
      note: noteOverride,
      unsupportedReason: reasonOverride,
      thresholds: normalizedThresholds,
      refreshMs: clampNumber(override.refreshMs, MIN_REFRESH_MS, MAX_REFRESH_MS, base?.refreshMs ?? DEFAULT_REFRESH_MS),
      // 探针间隔：`probe: false` 是「显式关掉」的便捷写法（等价于间隔 0）。
      // 0 保留字面值 = 该账户不跑探针；正数则夹到与刷新间隔同一量级的下限之上，
      // 避免被配成「每 5 秒真发一次推理请求」这种自己把自己限流的值。
      probeMinIntervalMs: override.probe === false
        ? 0
        : clampNumber(
            override.probeMinIntervalMs,
            MIN_REFRESH_MS,
            MAX_PROBE_INTERVAL_MS,
            base?.probeMinIntervalMs ?? DEFAULT_PROBE_MIN_INTERVAL_MS,
          ),
      enabled: typeof override.enabled === 'boolean' ? override.enabled : base?.enabled ?? true,
    }
  }

  /**
   * 控制台地址只允许安全协议：非 https 一律丢弃，避免把用户送到明文页面。
   * @param value - 候选地址。
   * @param id - 账户 id（警告用）。
   * @param warnings - 警告收集器。
   * @returns 可用的控制台地址或 null。
   */
  private safeConsoleUrl(value: string | null, id: string, warnings: string[]): string | null {
    if (value === null) return null
    try {
      if (new URL(value).protocol === 'https:') return value
    } catch {
      warnings.push(`账户 ${id} 的控制台地址不是合法 URL，已忽略`)
      return null
    }
    warnings.push(`账户 ${id} 的控制台地址不是 https，已忽略`)
    return null
  }
}
