/**
 * 可添加卡片的候选目录：把「还能加什么卡片」算出来。
 *
 * 三类候选，来源与可操作性各不相同：
 *  1. **被隐藏的卡片**（`hidden`）：一键恢复，位置按 `order` 记着，回到原位；
 *  2. **被 accounts.json 停用的账户**（`locked`）：列出来但不可在界面上恢复——
 *     那份文件不是本插件写的，界面不该越过配置去改它；
 *  3. **现有供应商里尚未建卡的通道**（`provider`）：新增一张卡片。
 *
 * 第三类是重点，也是唯一需要「猜」的地方，因此**每个候选都必须带一句建议理由**：
 * 适配器与凭据引用是按「同族账户」与「路由基址」推导出来的预填值，用户有权全部改掉。
 * 推导只做两件有证据的事：
 *  - 同族（`opencode-go2` → `opencode-go`）：剥掉末尾序号后能对上已声明的账户；
 *  - 同址（路由 `baseURL` 的主机名与某个适配器的接口主机一致）。
 * 两条都对不上就老实给 `none`（卡片只显示名称与控制台入口），**不瞎猜适配器**——
 * 猜错的代价是用户看到一张恒定「查询失败」的卡片，比看到「暂未接入」更糟。
 *
 * @module dsh-szg-token-report/accounts/candidates
 */

import { ACCOUNT_ADAPTER_IDS, ACCOUNT_LOCKED_BASE_URL_IDS } from './adapters/index.ts'
import { BUILTIN_ACCOUNTS } from './catalog.ts'
import type { AdapterOption, AccountCandidate, AccountMode } from '../protocol.ts'
import type { AccountDefinition } from './types.ts'

/** `settings` 服务的最小形状（只要只读投影）。 */
export interface SettingsLike {
  /** 列出各命名空间的当前配置；`redactSecrets: false` 时不打码（本插件只读字段名，不取值）。 */
  describe(options?: { redactSecrets?: boolean }): Array<{ ns: string; value?: unknown; revision?: number }>
}

/** `llm` 服务的最小形状（兜底列路由用）。 */
export interface LlmLike {
  /** 当前已注册的供应商路由。 */
  listProviders(): Array<{ id: string; name?: string }>
}

/** pi-ai 的路由配置命名空间（与多账号订阅插件同一口径）。 */
export const PI_AI_SETTINGS_NS = 'llm-pi-ai'

/** 一条已配置的供应商路由（从 live 配置读出）。 */
export interface ProviderRoute {
  /** 路由 id（= accounts 里的通道 id）。 */
  id: string
  /** 展示名。 */
  name: string
  /** 该路由的凭据引用名（`apiKeyEnv`），没有则为 null。 */
  credentialRef: string | null
  /** 路由基址。 */
  baseURL: string | null
  /** 模型条数（用来判断这条路由是不是「真的在用」）。 */
  models: number
}

/** 供应商目录（含来源与缺口说明）。 */
export interface ProviderDirectory {
  /** 已配置的路由。 */
  routes: ProviderRoute[]
  /** 数据来源：`settings` = live 配置（完整）；`llm` = 只有路由名（降级）；`none` = 都拿不到。 */
  source: 'settings' | 'llm' | 'none'
  /** 降级说明（界面直接展示）。 */
  notice: string | null
}

/**
 * 读一个非空字符串。
 * @param value - 原始值。
 * @returns 去空白后的字符串；非字符串或空串为 null。
 */
function text(value: unknown): string | null {
  if (typeof value !== 'string') return null
  const trimmed = value.trim()
  return trimmed.length > 0 ? trimmed : null
}

/**
 * 收窄成普通对象。
 * @param value - 原始值。
 * @returns 普通对象（非对象时为空对象）。
 */
function asRecord(value: unknown): Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? value as Record<string, unknown>
    : {}
}

/**
 * 读供应商目录：优先 live 配置（能拿到 `apiKeyEnv`），拿不到再退回路由名清单。
 *
 * 为什么要两级：`apiKeyEnv` 决定了新卡片去哪找凭据，是「能不能查到数」的关键；
 * 而 `settings` 服务在某些组合下可能缺席。此时宁可给出**缺凭据建议**的候选
 * （界面会提示手填），也不要凭空编一个引用名。
 * @param services - `settings` / `llm` 服务的取用函数（逐次解析，避免持有过期服务）。
 * @returns 供应商目录。
 */
export function readProviderDirectory(services: {
  settings?: () => SettingsLike | undefined
  llm?: () => LlmLike | undefined
}): ProviderDirectory {
  const settings = services.settings?.()
  if (settings !== undefined && typeof settings.describe === 'function') {
    try {
      const view = settings.describe({ redactSecrets: false }).find(item => item.ns === PI_AI_SETTINGS_NS)
      const providers = asRecord(asRecord(view?.value)['providers'])
      const routes: ProviderRoute[] = Object.keys(providers).sort().map((id) => {
        const entry = asRecord(providers[id])
        const models = Array.isArray(entry['models']) ? entry['models'].length : 0
        return {
          id,
          name: text(entry['displayName']) ?? text(entry['name']) ?? id,
          credentialRef: text(entry['apiKeyEnv']) ?? text(entry['apiKey']),
          baseURL: text(entry['baseURL']) ?? text(entry['baseUrl']),
          models,
        }
      })
      return { routes, source: 'settings', notice: null }
    } catch {
      // 落到下面的 llm 兜底。
    }
  }
  const llm = services.llm?.()
  if (llm !== undefined && typeof llm.listProviders === 'function') {
    try {
      const routes = llm.listProviders()
        .map(row => ({ id: text(row.id) ?? '', name: text(row.name) ?? text(row.id) ?? '' }))
        .filter(row => row.id.length > 0)
        .map(row => ({ id: row.id, name: row.name.length > 0 ? row.name : row.id, credentialRef: null, baseURL: null, models: 0 }))
        .sort((left, right) => left.id.localeCompare(right.id))
      return {
        routes,
        source: 'llm',
        notice: '设置服务未就绪：候选只能给出路由名，凭据引用需要手动填写',
      }
    } catch {
      // 落到 none。
    }
  }
  return { routes: [], source: 'none', notice: '读不到供应商目录（设置与模型服务都不可用），只能恢复已隐藏的卡片' }
}

/** 适配器的展示元信息。 */
interface AdapterMeta {
  /** 展示名。 */
  label: string
  /** 产出类型。 */
  kind: AdapterOption['kind']
  /** 凭据要求。 */
  needs: string
  /** 该适配器打交道的接口主机（用于按路由基址推导）。 */
  hosts: string[]
}

/**
 * 适配器元信息表。
 *
 * 为什么集中放在这里而不是让每个适配器自报：适配器模块是**查询实现**，
 * 加展示字段会强迫每个实现都携带一份文案；而这张表只服务「新增卡片对话框」，
 * 少一条就退化成用 id 当标签（不影响功能）。{@link ADAPTER_OPTIONS} 有断言覆盖。
 */
const ADAPTER_META: Record<string, AdapterMeta> = {
  'opencode-go-usage': {
    label: 'OpenCode Go · 订阅用量',
    kind: 'quota',
    needs: '该账号自己的 API Key（每个账号一把）',
    hosts: ['opencode.ai'],
  },
  'commandcode-credits': {
    label: 'Command Code · 套餐与余额',
    kind: 'mixed',
    needs: 'COMMANDCODE_API_KEY',
    hosts: ['commandcode.ai'],
  },
  'ark-afp-usage': {
    label: '火山方舟 Agent Plan · AFP 积分',
    kind: 'quota',
    needs: 'Access Key ID + Secret Access Key（成对）',
    hosts: ['ark.cn-beijing.volcengineapi.com', 'open.volcengineapi.com'],
  },
  'codex-usage': {
    label: 'OpenAI Codex · 订阅窗口',
    kind: 'quota',
    needs: 'Codex 授权记录（登录后自动写入，无需填 Key）',
    hosts: ['chatgpt.com'],
  },
  'cline-credits': {
    label: 'Cline · ClinePass 与 Credits',
    kind: 'mixed',
    needs: 'CLINE_API_KEY',
    hosts: ['api.cline.bot', 'app.cline.bot'],
  },
  'deepseek-balance': {
    label: 'DeepSeek · 账户余额',
    kind: 'balance',
    needs: 'DEEPSEEK_API_KEY',
    hosts: ['api.deepseek.com'],
  },
  'opendesign-usage': {
    label: 'OpenDesign Cloud · Design Plan 窗口 + 钱包',
    kind: 'mixed',
    needs: '控制台身份：OPENDESIGN_CONTROL_KEY（设备登录控制密钥）或 OPENDESIGN_SESSION_COOKIE（控制台会话 Cookie）；推理用的 sk-amr-… 键会被账单接口拒绝',
    hosts: ['amr-api.open-design.ai'],
  },
  'moonshot-balance': {
    label: 'Kimi（月之暗面）· 账户余额',
    kind: 'balance',
    needs: 'KIMI_API_KEY',
    hosts: ['api.moonshot.cn'],
  },
  'openrouter-credits': {
    label: 'OpenRouter · Credits 余额',
    kind: 'balance',
    needs: 'OPENROUTER_API_KEY',
    hosts: ['openrouter.ai'],
  },
  'ollama-balance': {
    label: 'Ollama 云 · 订阅额度与充值',
    kind: 'mixed',
    needs: 'OLLAMA_API_KEY',
    hosts: ['ollama.com'],
  },
  'volc-billing-balance': {
    label: '火山引擎 · 账号余额（按量）',
    kind: 'balance',
    needs: 'Access Key ID + Secret Access Key（成对）',
    hosts: ['billing.volcengineapi.com'],
  },
  'zhipu-balance': {
    label: '智谱 GLM · 账户余额',
    kind: 'balance',
    needs: 'ZHIPU_API_KEY',
    hosts: ['open.bigmodel.cn'],
  },
}

/**
 * 没有查询适配器、但可以指出正确控制台入口的供应商。
 *
 * 这里只写有证据的地址与已知能力边界，不伪造适配器或余额：
 *  - OpenAI 的 dashboard billing 接口拒绝项目 API key（要求浏览器会话 key），
 *    也没有公开的余额查询 API；因此这张卡只展示归属、凭据引用与控制台入口。
 */
const UNQUERIED_PROVIDER_HINTS: Readonly<Record<string, { consoleUrl: string; reason: string }>> = {
  'api.openai.com': {
    consoleUrl: 'https://platform.openai.com/settings/organization/billing/overview',
    reason: 'OpenAI 不提供用 API key 查询余额的公开接口（账单页需要浏览器会话）；这张卡先作为 API 余额入口，实际额度请到控制台核对',
  },
}

/**
 * 适配器下拉项（含「暂不查询」）。
 *
 * 控制台地址取自出厂声明里用同一适配器的账户，不在这里再抄一遍 URL——
 * 抄一份就会有两份会过期的事实。
 * @returns 适配器选项列表。
 */
export function adapterOptions(): AdapterOption[] {
  const options: AdapterOption[] = [{
    id: 'none',
    label: '暂不查询（只展示名称与入口）',
    kind: 'none',
    needs: '不需要凭据',
    consoleUrl: null,
    allowsBaseUrlOverride: false,
  }]
  for (const id of ACCOUNT_ADAPTER_IDS) {
    const meta = ADAPTER_META[id]
    const builtin = BUILTIN_ACCOUNTS.find(account => account.adapter === id)
    options.push({
      id,
      label: meta?.label ?? id,
      kind: meta?.kind ?? 'balance',
      needs: meta?.needs ?? '按该供应商的控制台要求配置',
      consoleUrl: builtin?.consoleUrl ?? null,
      allowsBaseUrlOverride: !ACCOUNT_LOCKED_BASE_URL_IDS.has(id),
    })
  }
  return options
}

/**
 * 由路由 id 推「同族基名」：剥掉末尾序号。
 * @param id - 路由 id。
 * @returns 基名；没有末尾序号时返回自身。
 */
function baseOf(id: string): string {
  return id.replace(/\d+$/u, '')
}

/**
 * 路由基址的主机名。
 * @param baseURL - 路由基址。
 * @returns 主机名或 null。
 */
function hostOf(baseURL: string | null): string | null {
  if (baseURL === null) return null
  try {
    return new URL(baseURL).hostname
  } catch {
    return null
  }
}

/** 新增候选的建议（推导结果）。 */
interface Suggestion {
  /** 建议的适配器。 */
  adapter: string
  /** 建议的凭据引用。 */
  credentialRefs: string[]
  /** 建议的第二凭据引用。 */
  secretRefs: string[]
  /** 建议的控制台地址。 */
  consoleUrl: string | null
  /** 建议的卡片类型。 */
  mode: AccountMode
  /** 建议理由。 */
  reason: string
  /** 同族账户 id。 */
  relatedId: string | null
  /** 建议的展示名。 */
  name: string
}

/**
 * 为一条未建卡的路由推导建议值。
 * @param route - 路由信息。
 * @param declarations - 全部声明（含被隐藏的）。
 * @returns 建议。
 */
function suggest(route: ProviderRoute, declarations: readonly AccountDefinition[]): Suggestion {
  const base = baseOf(route.id)
  const related = base !== route.id
    ? declarations.find(definition => definition.id === base || definition.channels.includes(base))
    : undefined
  // ★必须包成数组：`credentialRefs` 是「按序取第一个解析到的」候选链，路由只给一个名字；
  //   把字符串直接塞进去，下游的 `join(' / ')` 与 `map` 会全部走样（自检抓到过一次）。
  const credentialRefs = route.credentialRef !== null
    ? [route.credentialRef]
    : related !== undefined ? related.credentialRefs : []

  if (related !== undefined) {
    const adapterUsable = related.adapter !== 'none' && ACCOUNT_ADAPTER_IDS.has(related.adapter)
    return {
      adapter: adapterUsable ? related.adapter : 'none',
      credentialRefs,
      secretRefs: related.secretRefs,
      consoleUrl: related.consoleUrl,
      mode: related.mode,
      name: route.name.length > 0 ? route.name : route.id,
      relatedId: related.id,
      reason: adapterUsable
        ? `与已显示的「${related.name}」同族（路由名去掉末尾序号后一致）：共用同一套查询端点，凭据引用取自本路由的 apiKeyEnv`
        : `与「${related.name}」同族，但那一张也没有可用的查询接口：本卡片同样只能展示名称与控制台入口`,
    }
  }

  const host = hostOf(route.baseURL)
  const matched = host === null
    ? undefined
    : Object.entries(ADAPTER_META).find(([id, meta]) => ACCOUNT_ADAPTER_IDS.has(id) && meta.hosts.includes(host))
  if (matched !== undefined) {
    const [id, meta] = matched
    const builtin = BUILTIN_ACCOUNTS.find(account => account.adapter === id)
    return {
      adapter: id,
      credentialRefs: credentialRefs.length > 0 ? credentialRefs : (builtin?.credentialRefs ?? []),
      secretRefs: builtin?.secretRefs ?? [],
      consoleUrl: builtin?.consoleUrl ?? null,
      mode: meta.kind === 'balance' ? 'api' : meta.kind === 'mixed' ? 'mixed' : 'subscription',
      name: route.name.length > 0 ? route.name : route.id,
      relatedId: builtin?.id ?? null,
      reason: `路由基址指向 ${host}，与「${meta.label}」是同一个接口：预填该适配器，凭据引用取自本路由的 apiKeyEnv`,
    }
  }

  const hint = host === null ? undefined : UNQUERIED_PROVIDER_HINTS[host]
  return {
    adapter: 'none',
    credentialRefs,
    secretRefs: [],
    consoleUrl: hint?.consoleUrl ?? null,
    // 「没有查询接口」不等于「订阅额度」：自带 API key 的路由大多数是按量 API；
    // 默认归到订阅组会把用户要加的 API 余额卡塞进错误的组。
    mode: 'api',
    name: route.name.length > 0 ? route.name : route.id,
    relatedId: null,
    reason: hint?.reason ?? '没有匹配到可用的额度/余额查询接口：卡片只会显示名称与控制台入口（可稍后手动改成别的查询方式）',
  }
}

/**
 * 生成候选列表。
 * @param input - 全部声明与供应商目录。
 * @returns 候选列表（先可恢复的隐藏卡片，再未建卡的路由）。
 */
export function buildCandidates(input: {
  declarations: readonly AccountDefinition[]
  directory: ProviderDirectory
}): AccountCandidate[] {
  const { declarations, directory } = input
  const candidates: AccountCandidate[] = []

  for (const definition of declarations) {
    if (definition.hiddenBy === null) continue
    const locked = definition.hiddenBy === 'config'
    candidates.push({
      id: definition.id,
      name: definition.name,
      mode: definition.mode,
      adapter: definition.adapter,
      channels: definition.channels,
      channelLabels: definition.channels,
      credentialRefs: definition.credentialRefs,
      secretRefs: definition.secretRefs,
      consoleUrl: definition.consoleUrl,
      note: definition.note,
      unsupportedReason: definition.unsupportedReason,
      kind: locked ? 'locked' : 'hidden',
      source: definition.source,
      queryable: definition.adapter !== 'none' && ACCOUNT_ADAPTER_IDS.has(definition.adapter),
      relatedId: null,
      addable: !locked,
      reason: locked
        ? `已在 accounts.json 里停用（disabled 或 enabled: false）：要恢复请改那一份配置，界面不越权改它`
        : '此前在这张报表里删除了这张卡片，可一键恢复到原位置',
    })
  }

  // 已被任何声明占用的通道（含被隐藏的）：**不再重复建卡**。
  // 同一份配额展示两张卡会让人以为有两笔额度，这条判据宁可保守。
  const claimed = new Set<string>()
  for (const definition of declarations) {
    claimed.add(definition.id)
    for (const channel of definition.channels) claimed.add(channel)
  }

  for (const route of directory.routes) {
    if (claimed.has(route.id)) continue
    const suggestion = suggest(route, declarations)
    const queryable = suggestion.adapter !== 'none' && ACCOUNT_ADAPTER_IDS.has(suggestion.adapter)
    candidates.push({
      id: route.id,
      name: suggestion.name,
      mode: suggestion.mode,
      adapter: suggestion.adapter,
      channels: [route.id],
      channelLabels: [route.name.length > 0 ? route.name : route.id],
      credentialRefs: suggestion.credentialRefs,
      secretRefs: suggestion.secretRefs,
      consoleUrl: suggestion.consoleUrl,
      note: route.models > 0 ? `该路由已配置 ${route.models} 个模型` : null,
      unsupportedReason: queryable ? null : '暂未匹配到查询接口：只展示名称与控制台入口',
      kind: 'provider',
      source: 'custom',
      queryable,
      relatedId: suggestion.relatedId,
      addable: true,
      reason: suggestion.reason,
    })
  }

  return candidates
}
