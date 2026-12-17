/**
 * 账户服务：把「账户定义 + 凭据 + 适配器」组合成可渲染的卡片快照。
 *
 * 几条不变量：
 *  - **账户查询与本机报表完全独立**：报表窗口切换、索引重建都不会触发任何上游请求；
 *    宿主也**不自行轮询**——只有浏览器打开页面并显式刷新才会发请求（页面关掉就没有请求）。
 *  - **同一账户的并发刷新合并**：同一 id 同时只存在一个上游请求，后到的调用等同一个 Promise。
 *  - **最小刷新间隔**：距上次成功取数不足 `refreshMs` 时跳过（`force` 可越过），避免刷爆供应商配额。
 *  - **失败不算新鲜**：上一次查询失败的账户，下一次自动刷新会真的重试（3 秒地板防热循环）——
 *    否则「有旧数据 + 最近失败」的卡会被节流一直跳过去，用户只能手点刷新。
 *  - **失败保留旧值**：查询失败不清空上一次结果，只把状态标成 `stale`；从未成功时才没有数字。
 *  - **凭据变更即作废**：凭据指纹与本条缓存不一致时先丢数据再谈展示，绝不把上一个账户的余额留给当前账户。
 *
 * 缓存只在宿主进程内存里：重启后第一次刷新重新取数，因此不存在「换 Key 后仍读到旧账户缓存」的窗口。
 *
 * @module dsh-szg-token-report/accounts/service
 */

import { groupOf, type AccountCard, type AccountCardDraft, type AccountLayoutOp, type AccountsData, type AccountsLayoutResult, type AccountStatus } from '../protocol.ts'
import { ACCOUNT_ADAPTER_IDS, adapterById } from './adapters/index.ts'
import { adapterOptions, buildCandidates, type ProviderDirectory } from './candidates.ts'
import type { AccountsCatalog } from './config.ts'
import { credentialFingerprint, pickField, readCredentialRecord, resolveFirstCredential, type CredentialsLike } from './credentials.ts'
import { LayoutError, mergeGroupOrder, validatePermutation, type AccountLayout, type AccountLayoutStore } from './layout.ts'
import { AccountQueryError, type AccountAdapter, type AccountCacheEntry, type AccountDefinition, type AccountFailureKind, type AccountProbeOutcome, type AccountQueryContext, type AccountQueryResult } from './types.ts'

/** 一次刷新的可控项。 */
export interface RefreshOptions {
  /** 只刷新这些账户 id；缺省为全部。 */
  ids?: readonly string[]
  /** 越过最小刷新间隔。 */
  force?: boolean
}

/**
 * 失败账户的重试地板（毫秒）。
 *
 * 「失败过的账户不算新鲜」是 2026-12-10 修的：旧判据只看 `fetchedAt`，于是
 * 「有旧数据 + 最近一次失败」的卡（stale）在 `refreshMs` 内被当成新鲜**跳过**，
 * 自动刷新一直不重试，用户只能手点「刷新账户」。但完全去掉节流又会让一个 401
 * 的账户被每次自动刷新都打一遍（桌面窗口一分钟一轮），所以在失败路径上加 3 秒地板。
 */
const RETRY_FLOOR_MS = 3_000

/** 刷新结果（供路由层回报给前端）。 */
export interface RefreshOutcome {
  /** 刷新后的快照。 */
  data: AccountsData
  /** 本次真正发起（或合并进）上游查询的账户 id。 */
  refreshed: string[]
  /** 因不可查询或未到刷新间隔而跳过的账户 id。 */
  skipped: string[]
}

/** 账户服务依赖。 */
export interface AccountServiceOptions {
  /** 账户目录（出厂声明 + accounts.json 覆盖）。 */
  catalog: AccountsCatalog
  /**
   * 取宿主凭据服务。
   *
   * 用 getter 而不是实例：本插件可能在凭据服务挂载之前加载（在加载时刻调 `ctx.get` 会拿到
   * undefined），且凭据缝的契约要求**逐次操作解析**——每次查询重新取服务，轮换后的凭据下一次即生效。
   * @returns 凭据服务；该组合未挂载时为 undefined（此时退回进程环境变量）。
   */
  credentials?: () => CredentialsLike | undefined
  /** 取数实现（测试注入用）。 */
  fetchImpl?: typeof fetch
  /** 当前时间实现（测试注入用）。 */
  now?: () => number
  /**
   * 供应商目录（「从现有供应商添加卡片」的候选来源）。
   *
   * 用 getter 而不是快照：路由会被随时增删（多账号订阅就是加一条路由），
   * 缓存一份会让「刚加完账号却在报表里找不到」变成必然。
   * @returns 供应商目录；缺省实现返回空目录。
   */
  directory?: () => ProviderDirectory
  /**
   * 布局仓（顺序 / 隐藏 / 自定义卡片）。
   *
   * 缺省表示这份组合不支持在界面上编辑布局（快照里 `writable` 为 false），
   * 但读路径完全不受影响——布局是**展示层**，读不到就退回出厂顺序。
   */
  layout?: AccountLayoutStore
}

/**
 * 失败分类 → 卡片状态。
 * @param kind - 失败分类。
 * @returns 卡片状态。
 */
function statusOfFailure(kind: AccountFailureKind): AccountStatus {
  switch (kind) {
    case 'auth': return 'error'
    case 'forbidden': return 'forbidden'
    case 'entitlement': return 'forbidden'
    case 'throttled': return 'throttled'
    case 'timeout': return 'error'
    case 'network': return 'error'
    case 'malformed': return 'error'
    case 'http': return 'error'
  }
}

/** 账户服务。 */
export class AccountService {
  private readonly cache = new Map<string, AccountCacheEntry>()

  private readonly inflight = new Map<string, Promise<void>>()

  private readonly options: AccountServiceOptions

  /**
   * @param options - 目录、凭据服务与取数注入。
   */
  constructor(options: AccountServiceOptions) {
    this.options = options
  }

  /** 覆盖文件路径（前端展示「去哪配置」）。 */
  get configPath(): string {
    return this.options.catalog.path
  }

  /**
   * 当前快照：读缓存 + 校验凭据指纹，**不发任何上游请求**。
   * @returns 账户卡片快照。
   */
  async snapshot(): Promise<AccountsData> {
    const definitions = this.options.catalog.definitions()
    // 只有「有数据可作废」的账户才需要解析凭据；其余状态下解析也不改变结论。
    await Promise.all(definitions.accounts.map(async (definition) => {
      const entry = this.cache.get(definition.id)
      if (entry === undefined || entry.result === null) return
      const print = await this.fingerprintOf(definition)
      if (print !== entry.credentialPrint) {
        this.cache.set(definition.id, emptyEntry())
      }
    }))
    return this.buildSnapshot()
  }

  /**
   * 解析一个账户的全部凭据并合成指纹。
   *
   * 配对账户（AK/SK）必须把两半都算进指纹：只看主凭据会让「换了 Secret」被判成「没换」。
   * @param definition - 账户定义。
   * @returns 合成指纹。
   */
  private async fingerprintOf(definition: AccountDefinition): Promise<string> {
    const primary = await this.resolvePrimary(definition)
    const second = await this.resolveSecond(definition)
    return credentialFingerprint([
      primary.kind === 'value' ? primary.value : null,
      second?.value ?? null,
    ])
  }

  /**
   * 解析主凭据：先看凭据记录（OAuth 类订阅），再走引用名候选链。
   *
   * 两条来源互斥——账户配置写死了走哪一条，避免「记录里登录了、refs 里还有旧 Key」
   * 这种两处都有值时展示的不确定性。
   * @param definition - 账户定义。
   * @returns 值或一句「缺什么」。
   */
  private async resolvePrimary(definition: AccountDefinition): Promise<PrimaryResolution> {
    const credentials = this.options.credentials?.()
    if (definition.recordKey !== null) {
      if (definition.recordField === null) {
        return { kind: 'missing', message: `尚未配置：账户 ${definition.id} 声明了凭据记录却没给字段路径` }
      }
      const record = await readCredentialRecord(definition.recordKey, credentials)
      if (record === null) {
        return { kind: 'missing', message: `尚未配置：凭据记录 ${definition.recordKey} 不存在（未登录或已被清除）` }
      }
      if (record.kind !== 'grant') {
        return { kind: 'missing', message: `尚未配置：${definition.recordKey} 不是授权记录（kind=${record.kind ?? '未知'}），取不到令牌` }
      }
      const value = pickField(record.payload, definition.recordField)
      if (value === null) {
        return { kind: 'missing', message: `尚未配置：${definition.recordKey} 的授权数据里没有 ${definition.recordField} 字段` }
      }
      return { kind: 'value', value }
    }
    const found = await resolveFirstCredential(definition.credentialRefs, credentials)
    if (found === null) {
      return { kind: 'missing', message: `尚未配置查询凭据（引用 ${definition.credentialRefs.join(' / ') || '—'}）` }
    }
    return { kind: 'value', value: found.value }
  }

  /**
   * 解析第二凭据（AK/SK 类配对凭据的后一半）。
   * @param definition - 账户定义。
   * @returns 值；该账户不需要第二凭据时为 null。
   */
  private async resolveSecond(definition: AccountDefinition): Promise<{ value: string } | null> {
    if (definition.secretRefs.length === 0) return null
    const found = await resolveFirstCredential(definition.secretRefs, this.options.credentials?.())
    return found === null ? null : { value: found.value }
  }

  /**
   * 刷新账户额度/余额。
   * @param options - 目标账户与是否越过最小刷新间隔。
   * @returns 刷新后的快照与逐账户结果分类。
   */
  async refresh(options: RefreshOptions = {}): Promise<RefreshOutcome> {
    const definitions = this.options.catalog.definitions()
    const wanted = options.ids === undefined ? null : new Set(options.ids)
    const refreshed: string[] = []
    const skipped: string[] = []
    const tasks: Array<Promise<void>> = []

    for (const definition of definitions.accounts) {
      if (wanted !== null && !wanted.has(definition.id)) continue
      if (definition.adapter === 'none' || adapterById(definition.adapter) === undefined) {
        skipped.push(definition.id)
        continue
      }
      const running = this.inflight.get(definition.id)
      if (running !== undefined) {
        refreshed.push(definition.id)
        tasks.push(running)
        continue
      }
      const entry = this.cache.get(definition.id)
      const now = this.now()
      // 「新鲜」= 有数据 **且** 上次没错。失败过的条目必须让下一次自动刷新真的重试一次；
      // 只加一条 3 秒地板，防止连续失败把上游打成热循环（force 一律越过）。
      const fresh = entry !== undefined
        && entry.result !== null
        && entry.failure === null
        && entry.fetchedAt !== null
        && now - entry.fetchedAt < definition.refreshMs
      const cooling = entry !== undefined
        && entry.failure !== null
        && entry.attemptedAt !== null
        && now - entry.attemptedAt < RETRY_FLOOR_MS
      if (options.force !== true && (fresh || cooling)) {
        skipped.push(definition.id)
        continue
      }
      refreshed.push(definition.id)
      const task = this.run(definition).finally(() => { this.inflight.delete(definition.id) })
      this.inflight.set(definition.id, task)
      tasks.push(task)
    }

    await Promise.all(tasks)
    return { data: this.buildSnapshot(), refreshed, skipped }
  }

  /**
   * 查询单个账户并更新缓存。
   * @param definition - 账户定义。
   */
  private async run(definition: AccountDefinition): Promise<void> {
    const previous = this.cache.get(definition.id) ?? emptyEntry()
    const attemptedAt = this.now()
    const credential = await this.resolvePrimary(definition)
    const second = await this.resolveSecond(definition)
    const needSecond = definition.secretRefs.length > 0
    const missing = credential.kind === 'missing'
      ? credential.message
      : needSecond && second === null
        ? `尚未配置第二凭据（需要 ${definition.secretRefs.join(' / ')}，与主凭据成对使用）`
        : null
    if (missing !== null) {
      this.cache.set(definition.id, {
        ...emptyEntry(),
        attemptedAt,
        failure: { kind: 'auth', message: missing },
      })
      return
    }
    const print = credentialFingerprint([
      credential.kind === 'value' ? credential.value : null,
      second?.value ?? null,
    ])
    // 凭据换了：旧数据属于上一个账户，先作废再取新数据。
    const base = previous.credentialPrint !== null && previous.credentialPrint !== print ? emptyEntry() : previous
    const startedAt = this.now()
    const adapter = adapterById(definition.adapter)
    if (adapter === undefined || credential.kind !== 'value') {
      this.cache.set(definition.id, { ...base, attemptedAt })
      return
    }
    const queryCtx: AccountQueryContext = {
      credential: credential.value,
      ...second === null ? {} : { secret: second.value },
      baseUrl: definition.baseUrl ?? adapter.defaultBaseUrl,
      timeoutMs: this.options.catalog.definitions().defaults.timeoutMs,
      ...this.options.fetchImpl === undefined ? {} : { fetchImpl: this.options.fetchImpl },
    }
    try {
      const result = normalizeResult(await adapter.query(queryCtx))
      const entry: AccountCacheEntry = {
        result,
        fetchedAt: this.now(),
        attemptedAt,
        failure: null,
        tookMs: Math.max(0, this.now() - startedAt),
        credentialPrint: print,
        // 读数成功不代表探针也要重跑：沿用上一轮结论，由 probeOf 决定是否到期。
        probe: base.probe,
      }
      this.cache.set(definition.id, entry)
      // 探针在读数落盘之后再跑：它慢、且失败不该影响读数（两者是独立来源）。
      await this.probeInto(definition, adapter, queryCtx, entry)
    } catch (error) {
      const failure = error instanceof AccountQueryError
        ? { kind: error.kind, message: error.message }
        : { kind: 'http' as AccountFailureKind, message: '查询失败（未知错误）' }
      this.cache.set(definition.id, {
        ...base,
        // 首次查询就失败：连旧数据都没有，fingerprint 必须记下来，
        // 否则下次凭据未变时会把「无数据」误判成「凭据刚换」。
        credentialPrint: base.result === null ? print : base.credentialPrint,
        attemptedAt,
        failure,
      })
    }
  }

  /**
   * 必要时跑一次「实测可用性」探针，并把结论写进缓存。
   *
   * 三条约束：
   *  1. **只有适配器实现了 `probe` 且该账户间隔 > 0 才跑**——没实现的适配器（余额类、
   *     窗口类）本来就能从读数直接判「用完」，不需要真发请求；
   *  2. **结论有保鲜期**：上次结论未过期就沿用，不重复打上游；
   *  3. **探针失败不清结论**：超时/网络失败时保留上一次的结论并只是不再刷新它——
   *     把「这次没问出来」当成「额度没问题」是最危险的假阴性。
   * @param definition - 账户定义。
   * @param adapter - 适配器。
   * @param queryCtx - 查询上下文（含凭据与基址）。
   * @param entry - 刚刚落盘的缓存项（会被就地更新并写回）。
   */
  private async probeInto(
    definition: AccountDefinition,
    adapter: AccountAdapter,
    queryCtx: AccountQueryContext,
    entry: AccountCacheEntry,
  ): Promise<void> {
    if (adapter.probe === undefined) return
    if (definition.probeMinIntervalMs <= 0) return
    const now = this.now()
    const cached = entry.probe
    if (cached !== null && cached.checkedAt !== null && now - cached.checkedAt < definition.probeMinIntervalMs) {
      return
    }
    let outcome: AccountProbeOutcome
    try {
      outcome = await adapter.probe(queryCtx)
    } catch {
      // 探针自己抛错也意味着「没结论」：保留旧结论，不动 checkedAt（下轮还会重试）。
      return
    }
    const current = this.cache.get(definition.id)
    if (current === undefined || current.result === null) return
    // 本轮没测出结论：保留上一次成功的结论（若没有，就记一次「未知」）。
    if (outcome.exhausted === null) {
      if (cached !== null) return
      this.cache.set(definition.id, {
        ...current,
        probe: { exhausted: null, source: 'probe', checkedAt: now, detail: outcome.detail },
      })
      return
    }
    this.cache.set(definition.id, {
      ...current,
      probe: { exhausted: outcome.exhausted, source: 'probe', checkedAt: now, detail: outcome.detail },
    })
  }

  /**
   * 用当前缓存合成卡片快照。
   * @returns 账户卡片快照。
   */
  private buildSnapshot(): AccountsData {
    const definitions = this.options.catalog.definitions()
    const accounts = definitions.accounts.map(definition => this.cardOf(definition))
    const directory = this.directory()
    const notices = [...definitions.layout.notices, ...definitions.warnings]
    if (directory.notice !== null) notices.push(directory.notice)
    return {
      version: 1,
      accounts,
      refreshing: [...this.inflight.keys()],
      configPath: this.configPath,
      generatedAt: this.now(),
      candidates: buildCandidates({ declarations: definitions.declarations, directory }),
      adapters: adapterOptions(),
      notices,
      layout: {
        path: definitions.layout.path,
        exists: definitions.layout.exists,
        updatedAt: definitions.layout.updatedAt,
        writable: definitions.layout.writable && this.options.layout !== undefined,
        customCards: definitions.layout.customCards,
        hiddenCount: definitions.hidden.length,
        notices: definitions.layout.notices,
      },
    }
  }

  /**
   * 读供应商目录（缺省为空目录）。
   * @returns 供应商目录。
   */
  private directory(): ProviderDirectory {
    if (this.options.directory === undefined) {
      return { routes: [], source: 'none', notice: '未接入供应商目录：只能恢复已隐藏的卡片' }
    }
    try {
      return this.options.directory()
    } catch {
      return { routes: [], source: 'none', notice: '读供应商目录失败：只能恢复已隐藏的卡片' }
    }
  }

  /**
   * 改布局（隐藏 / 恢复 / 排序 / 新增 / 改名改类型 / 彻底删除 / 恢复默认）。
   *
   * 每一次操作都走同一条链路：**读最新布局 → 校验并算出新布局 → 备份后原子写 → 回最新快照**。
   * 三条设计取舍：
   *  - 先读盘再改，不信任浏览器送来的整份布局（否则一个旧标签页就能把别的会话的改动覆盖掉）；
   *  - 排序提交的是**该组可见卡片的完整排列**，服务端逐项校验集合一致（不一致直接拒绝），
   *    因此不存在「一次误操作丢卡片」的路径；
   *  - 只写布局文件，**绝不碰 accounts.json**（那份文件别的插件也会写）。
   * @param op - 操作。
   * @returns 操作后的快照、提示与备份路径。
   * @throws LayoutError - 操作非法（用户可读的原因）；其它异常表示写盘失败。
   */
  async mutate(op: AccountLayoutOp): Promise<AccountsLayoutResult> {
    const store = this.options.layout
    if (store === undefined) throw new LayoutError('布局功能未启用：宿主没有挂载布局仓')
    const view = store.view()
    if (!view.writable) throw new LayoutError(`布局文件所在目录不可写：${view.path}`)

    const definitions = this.options.catalog.definitions()
    const byId = new Map(definitions.declarations.map(definition => [definition.id, definition]))
    const layout: AccountLayout = {
      order: [...view.layout.order],
      hidden: [...view.layout.hidden],
      overrides: { ...view.layout.overrides },
      cards: [...view.layout.cards],
      updatedAt: view.layout.updatedAt,
    }
    let notice: string

    switch (op.op) {
      case 'hide': {
        const definition = byId.get(op.id)
        if (definition === undefined) throw new LayoutError(`没有 id 为 ${op.id} 的卡片`)
        if (definition.hiddenBy === 'config') {
          throw new LayoutError(`卡片「${definition.name}」已在 accounts.json 里停用，界面不能隐藏或恢复它`)
        }
        if (definition.hiddenBy === 'layout') {
          notice = `卡片「${definition.name}」已经处于隐藏状态`
          break
        }
        layout.hidden.push(op.id)
        notice = `已删除卡片「${definition.name}」：在「已隐藏」里可以恢复`
        break
      }
      case 'restore': {
        const definition = byId.get(op.id)
        if (definition === undefined) throw new LayoutError(`没有 id 为 ${op.id} 的卡片`)
        if (definition.hiddenBy === 'config') {
          throw new LayoutError(`卡片「${definition.name}」在 accounts.json 里被停用，改那份配置才能恢复`)
        }
        if (definition.hiddenBy === null) {
          notice = `卡片「${definition.name}」当前已经显示`
          break
        }
        layout.hidden = layout.hidden.filter(id => id !== op.id)
        notice = `已恢复卡片「${definition.name}」`
        break
      }
      case 'reorder': {
        const groupIds = definitions.accounts
          .filter(definition => groupOf(definition.mode) === op.group)
          .map(definition => definition.id)
        const check = validatePermutation(groupIds, op.ids)
        if (!check.ok) throw new LayoutError(check.reason)
        // declarations 的顺序就是「全量顺序」（含被隐藏的卡片），
        // 因此组内重排只需逐位替换该组的位置，其余卡片原地不动。
        const fullOrder = definitions.declarations.map(definition => definition.id)
        layout.order = mergeGroupOrder(fullOrder, groupIds, op.ids)
        notice = `已调整顺序（${op.group === 'api' ? 'API 余额' : '订阅额度'}组）`
        break
      }
      case 'add': {
        notice = this.applyAdd(layout, op.card, definitions.declarations, byId)
        break
      }
      case 'update': {
        const definition = byId.get(op.id)
        if (definition === undefined) throw new LayoutError(`没有 id 为 ${op.id} 的卡片`)
        if (definition.pinned) {
          throw new LayoutError(`卡片「${definition.name}」的名称与类型由 accounts.json 定：要改请改那份配置`)
        }
        const next = { ...(layout.overrides[op.id] ?? {}) }
        const changes: string[] = []
        if (op.patch.name !== undefined) {
          const name = op.patch.name.trim()
          if (name.length === 0) {
            delete next.name
            changes.push(`显示名恢复默认（${definition.name}）`)
          } else if (name !== definition.name) {
            next.name = name
            changes.push(`显示名改为「${name}」`)
          }
        }
        if (op.patch.mode !== undefined) {
          const mode = op.patch.mode
          if (mode !== 'subscription' && mode !== 'api' && mode !== 'mixed') {
            throw new LayoutError(`卡片类型 ${String(mode)} 非法`)
          }
          if (mode !== definition.mode) {
            next.mode = mode
            changes.push(`类型改为${mode === 'api' ? 'API 余额卡' : mode === 'mixed' ? '订阅 + API' : '订阅额度卡'}`)
          }
        }
        if (changes.length === 0) {
          notice = `卡片「${definition.name}」没有变化`
          break
        }
        if (next.name === undefined && next.mode === undefined) delete layout.overrides[op.id]
        else layout.overrides[op.id] = next
        notice = `已更新「${definition.name}」：${changes.join('，')}`
        break
      }
      case 'remove': {
        const definition = byId.get(op.id)
        if (definition === undefined) throw new LayoutError(`没有 id 为 ${op.id} 的卡片`)
        if (definition.source !== 'custom') {
          throw new LayoutError(`「${definition.name}」不是本页新增的卡片，只能删除（隐藏），不能从定义里移除`)
        }
        layout.cards = layout.cards.filter(card => card.id !== op.id)
        delete layout.overrides[op.id]
        layout.hidden = layout.hidden.filter(id => id !== op.id)
        notice = `已彻底删除自定义卡片「${definition.name}」`
        break
      }
      case 'reset': {
        const cleared = store.clear()
        this.options.catalog.invalidate()
        return {
          data: this.buildSnapshot(),
          notice: '已恢复默认：卡片顺序、显示与自定义卡片全部回到出厂状态',
          backup: cleared.backup,
        }
      }
    }

    layout.updatedAt = new Date(this.now()).toISOString()
    const written = store.save(layout)
    // 布局刚被本进程改写：目录缓存必须立刻作废，否则这一次的快照还是旧顺序。
    this.options.catalog.invalidate()
    return { data: this.buildSnapshot(), notice, backup: written.backup }
  }

  /**
   * 校验并写入一张新卡片。
   * @param layout - 待写入的布局（就地修改）。
   * @param draft - 前端提交的草稿。
   * @param declarations - 现有全部声明。
   * @param byId - 声明索引。
   * @returns 提示文案。
   * @throws LayoutError - 草稿非法。
   */
  private applyAdd(
    layout: AccountLayout,
    draft: AccountCardDraft,
    declarations: readonly AccountDefinition[],
    byId: Map<string, AccountDefinition>,
  ): string {
    const channels = cleanRefs(draft.channels)
    const id = (draft.id ?? '').trim() || channels[0] || ''
    if (id.length === 0) throw new LayoutError('新增卡片需要给出路由 id 或至少一条通道')
    const existing = byId.get(id)
    if (existing !== undefined) {
      throw new LayoutError(existing.hiddenBy === null
        ? `已经有一张 id 为 ${id} 的卡片（「${existing.name}」），无需重复添加`
        : `id 为 ${id} 的卡片已存在但被删除（「${existing.name}」）：请到「已隐藏」里恢复它，而不是重新添加`)
    }
    for (const channel of channels) {
      const owner = declarations.find(definition => definition.channels.includes(channel))
      if (owner !== undefined) {
        throw new LayoutError(`通道 ${channel} 已经属于卡片「${owner.name}」：同一份额度不建两张卡，避免重复计数`)
      }
    }
    const adapter = (draft.adapter ?? '').trim() || 'none'
    if (adapter !== 'none' && !ACCOUNT_ADAPTER_IDS.has(adapter)) {
      throw new LayoutError(`查询适配器 ${adapter} 不存在：请从下拉里选一个`)
    }
    const modeRaw = draft.mode
    const mode = modeRaw === 'api' || modeRaw === 'subscription' || modeRaw === 'mixed' ? modeRaw : 'subscription'
    const name = (draft.name ?? '').trim() || id
    const consoleUrl = safeConsoleUrl(draft.consoleUrl)
    layout.cards.push({
      id,
      name,
      mode,
      adapter,
      channels: channels.length > 0 ? channels : [id],
      credentialRefs: cleanRefs(draft.credentialRefs),
      secretRefs: cleanRefs(draft.secretRefs),
      consoleUrl,
      note: (draft.note ?? '').trim() || null,
      unsupportedReason: adapter === 'none'
        ? ((draft.unsupportedReason ?? '').trim() || '暂未接入查询：这张卡片只展示名称与控制台入口')
        : null,
    })
    return `已添加卡片「${name}」${adapter === 'none' ? '（暂不查询，只展示名称与入口）' : ''}：点「刷新账户」即可取数`
  }

  /**
   * 把一个账户定义 + 缓存项合成卡片。
   * @param definition - 账户定义。
   * @returns 卡片。
   */
  private cardOf(definition: AccountDefinition): AccountCard {
    const entry = this.cache.get(definition.id) ?? emptyEntry()
    const base: AccountCard = {
      id: definition.id,
      name: definition.name,
      mode: definition.mode,
      adapter: definition.adapter,
      source: definition.source,
      pinned: definition.pinned,
      channels: definition.channels,
      channelLabels: definition.channels.map(channel => channel.length > 0 ? channel : '本机工具'),
      credentialRefs: definition.credentialRefs,
      secretRefs: definition.secretRefs,
      recordKey: definition.recordKey,
      consoleUrl: definition.consoleUrl,
      status: 'pending',
      fetchedAt: entry.fetchedAt,
      attemptedAt: entry.attemptedAt,
      message: null,
      note: definition.note,
      billingCycle: entry.result?.billingCycle ?? null,
      windows: entry.result?.windows ?? [],
      balances: entry.result?.balances ?? [],
      // 实测结论优先取缓存里的探针结果（它有自己的保鲜期），没有就退回读数里带的那一份。
      exhaustion: entry.probe ?? entry.result?.exhaustion ?? null,
      thresholds: definition.thresholds,
      tookMs: entry.tookMs,
    }
    if (definition.adapter === 'none') {
      return { ...base, status: 'unsupported', message: definition.unsupportedReason ?? '暂未接入查询' }
    }
    const result = entry.result
    if (entry.failure !== null) {
      const status: AccountStatus = result === null
        ? (entry.failure.message.startsWith('尚未') ? 'unconfigured' : statusOfFailure(entry.failure.kind))
        : 'stale'
      return { ...base, status, message: entry.failure.message }
    }
    if (result === null) return { ...base, status: 'pending' }
    return {
      ...base,
      status: 'live',
      windows: result.windows ?? [],
      balances: result.balances ?? [],
      ...result.note === undefined ? {} : { note: result.note },
    }
  }

  /** 当前时间（可注入）。 */
  private now(): number {
    return this.options.now?.() ?? Date.now()
  }
}

/**
 * 主凭据的解析结果。
 *
 * 「拿不到」必须是**一句话**而不是一个 null：卡片要显示的是「去配哪个键」，
 * 而 `尚未…` 开头被 {@link AccountService} 用作「未配置」这一状态判据。
 */
type PrimaryResolution =
  | { kind: 'value'; value: string }
  | { kind: 'missing'; message: string }

/**
 * 清洗一组凭据引用名：去空白、丢空串、去重。
 *
 * 为什么要在写盘前清洗：引用名最终会被当成环境变量名/凭据键用（`resolve()` 直接拿它查），
 * 带空格或重复项只会在**查询期**表现为「明明配了却取不到」，那是最难查的一类症状。
 * @param value - 原始列表。
 * @returns 清洗后的列表。
 */
function cleanRefs(value: readonly string[] | undefined): string[] {
  if (value === undefined) return []
  const seen = new Set<string>()
  for (const item of value) {
    if (typeof item !== 'string') continue
    const ref = item.trim()
    if (ref.length > 0) seen.add(ref)
  }
  return [...seen]
}

/**
 * 控制台地址只接受 https（与目录层同一条口径，避免把用户送到明文页面）。
 * @param value - 候选地址。
 * @returns 合法地址或 null。
 */
function safeConsoleUrl(value: string | null | undefined): string | null {
  if (typeof value !== 'string') return null
  const raw = value.trim()
  if (raw.length === 0) return null
  try {
    return new URL(raw).protocol === 'https:' ? raw : null
  } catch {
    return null
  }
}

/**
 * 空缓存项。
 * @returns 一个新的空缓存项。
 */
function emptyEntry(): AccountCacheEntry {
  return { result: null, fetchedAt: null, attemptedAt: null, failure: null, tookMs: null, credentialPrint: null, probe: null }
}

/**
 * 适配器产出的**边界归一**。
 *
 * `AccountWindow` 里的金额字段是 `number | null`，但 TS 是可选的宽结构（适配器可以整体省略
 * 这几个键），一旦某个适配器漏写某个键，运行时就成了 `undefined`——而渲染层判的是 `=== null`，
 * 于是界面上会出现「已用 — / —」这种**看起来像有数据其实是空的**假值。
 *
 * 这类「字段缺失」在类型检查缺席时极难发现（本插件本机就没有可跑的 tsc），
 * 因此把所有适配器的产出统一在这里补齐：缺的补 null，多出来的不删。
 * @param result - 适配器产出的结果。
 * @returns 补齐后的结果。
 */
function normalizeResult(result: AccountQueryResult): AccountQueryResult {
  const windows = (result.windows ?? []).map(window => ({
    ...window,
    percentUsed: window.percentUsed ?? null,
    percentRemaining: window.percentRemaining ?? null,
    usedAmount: window.usedAmount ?? null,
    totalAmount: window.totalAmount ?? null,
    remainingAmount: window.remainingAmount ?? null,
    unit: window.unit ?? null,
    resetsAt: window.resetsAt ?? null,
    resetInSec: window.resetInSec ?? null,
    awaitingUpdate: window.awaitingUpdate ?? false,
  }))
  const balances = (result.balances ?? []).map(balance => ({
    ...balance,
    available: balance.available ?? null,
    toppedUp: balance.toppedUp ?? null,
    granted: balance.granted ?? null,
    usable: balance.usable ?? null,
    keyLimit: balance.keyLimit ?? null,
    keyLimitRemaining: balance.keyLimitRemaining ?? null,
    negative: balance.negative ?? false,
  }))
  // 计费周期：只有供应商明确给了起止才存在；缺标签补 null（渲染层按 null 判空），
  // 「是否到期不续」同样补 null（`true` 是强信息，绝不能被 undefined 吞掉）。
  const billingCycle = result.billingCycle === undefined || result.billingCycle === null
    ? null
    : {
        start: result.billingCycle.start,
        end: result.billingCycle.end,
        label: result.billingCycle.label ?? null,
        cancelAtPeriodEnd: result.billingCycle.cancelAtPeriodEnd ?? null,
      }
  return {
    ...windows.length === 0 ? {} : { windows },
    ...balances.length === 0 ? {} : { balances },
    ...billingCycle === null ? {} : { billingCycle },
    ...result.exhaustion === undefined || result.exhaustion === null ? {} : { exhaustion: result.exhaustion },
    ...result.note === undefined ? {} : { note: result.note },
  }
}
