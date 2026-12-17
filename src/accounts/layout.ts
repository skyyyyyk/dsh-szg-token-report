/**
 * 卡片布局：**展示层**的单一事实源（`$DSH_HOME/szg-token-report/account-cards.json`）。
 *
 * 为什么要与 `accounts.json` 分成两份文件，而不是把顺序/隐藏也塞进那一份：
 *  - `accounts.json` 是**别人的写入面**——多账号订阅插件会往里登记新账号（它把该文件当契约）。
 *    两个写者抢同一份 JSON，任何一方做整表写入都可能把对方那一笔抹掉；分成两份文件后，
 *    布局只归本插件写，账号定义仍然谁声明归谁；
 *  - 两者的**语义**也不同：`accounts.json` 说「这个账号是什么」（适配器、凭据、基址），
 *    布局文件说「我看到什么」（顺序、隐藏、显示名、卡片类型）。前者是配置，后者是偏好——
 *    偏好不能反过来定义配置，否则删掉一张卡片就等于删掉一个账号。
 *
 * 三条不变量：
 *  1. **非法输入降级 + 记诊断**，绝不静默采用，也绝不因为一个坏字段丢掉整份布局；
 *  2. **每次写入先备份再原子替换**（临时文件 + rename），半截文件永远不会被读到；
 *  3. `order` 记的是**全部已知 id 的排列**（含被隐藏的），因此「删掉再恢复」能回到原位置。
 *
 * @module dsh-szg-token-report/accounts/layout
 */

import { copyFileSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, unlinkSync, writeFileSync } from 'node:fs'
import { accessSync, constants } from 'node:fs'
import { dirname, join } from 'node:path'
import { DATA_DIR_NAME, fileStamp } from '../pricing.ts'
import type { AccountMode } from '../protocol.ts'

/** 布局文件名（位于 `$DSH_HOME/szg-token-report/`）。 */
export const ACCOUNT_LAYOUT_FILE = 'account-cards.json'

/** 备份文件后缀（每次写入前覆盖式留一份，数量有界）。 */
export const ACCOUNT_LAYOUT_BACKUP_SUFFIX = '.bak'

/** 布局文件版本（未来结构变化时用它判定）。 */
export const ACCOUNT_LAYOUT_VERSION = 1

/**
 * 布局操作被拒绝（用户可读的原因）。
 *
 * 与「写盘失败」严格区分：前者是**输入不合法**（路由层回 400，界面直接展示这句话），
 * 后者是环境问题（回 500，界面提示检查磁盘权限）。把两者混成一个 500 会让
 * 「名字重复」这种小事看起来像插件崩了。
 */
export class LayoutError extends Error {
  override readonly name = 'LayoutError'
}

/** 布局里的一条自定义卡片（在报表页里「添加卡片」时写入）。 */
export interface AccountLayoutCard {
  /** 卡片 id（= 通道 id，除非用户改过）。 */
  id: string
  /** 展示名。 */
  name: string
  /** 卡片类型。 */
  mode: AccountMode
  /** 查询适配器；`none` = 只展示名称与控制台入口。 */
  adapter: string
  /** 关联的 dsh provider 通道。 */
  channels: string[]
  /** 凭据引用名。 */
  credentialRefs: string[]
  /** 第二凭据引用名。 */
  secretRefs: string[]
  /** 控制台地址（只接受 https）。 */
  consoleUrl: string | null
  /** 口径说明。 */
  note: string | null
  /** 不可查询时的原因。 */
  unsupportedReason: string | null
}

/** 展示层覆盖（不改配置，只改渲染）。 */
export interface AccountLayoutOverride {
  /** 自定义展示名（空串 = 不覆盖）。 */
  name?: string
  /** 自定义卡片类型。 */
  mode?: AccountMode
}

/** 布局文档（磁盘结构即此形状，字段全可选）。 */
export interface AccountLayout {
  /** 顺序：全部已知 id 的排列；被隐藏的 id 也保留在这里，恢复时回到原位。 */
  order: string[]
  /** 被隐藏（删除）的卡片 id。 */
  hidden: string[]
  /** 展示名 / 卡片类型的覆盖。 */
  overrides: Record<string, AccountLayoutOverride>
  /** 在报表页里新增的卡片定义。 */
  cards: AccountLayoutCard[]
  /** 最近一次写入时间（ISO）；未知为 null。 */
  updatedAt: string | null
}

/** 读盘后的布局视图（含路径、可写性与诊断）。 */
export interface AccountLayoutView {
  /** 归一化后的布局。 */
  layout: AccountLayout
  /** 布局文件路径。 */
  path: string
  /** 文件当前是否存在。 */
  exists: boolean
  /** 宿主是否能写该文件（false = 界面禁用编辑）。 */
  writable: boolean
  /** 诊断信息（解析失败、被丢弃的条目等，可直接展示）。 */
  notices: string[]
}

/** 一次写入的结果。 */
export interface AccountLayoutWrite {
  /** 备份文件路径；未产生备份时为 null。 */
  backup: string | null
  /** 写入后的文件路径。 */
  path: string
}

/** 空布局。 */
export function emptyLayout(): AccountLayout {
  return { order: [], hidden: [], overrides: {}, cards: [], updatedAt: null }
}

/**
 * 合法的卡片类型。
 * @param value - 候选值。
 * @returns 是否是合法模式。
 */
function isMode(value: unknown): value is AccountMode {
  return value === 'subscription' || value === 'api' || value === 'mixed'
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
 * 读字符串数组：丢弃非字符串与空串，保留顺序并去重。
 * @param value - 原始值。
 * @returns 字符串数组。
 */
function textList(value: unknown): string[] {
  if (!Array.isArray(value)) return []
  const seen = new Set<string>()
  for (const item of value) {
    const one = text(item)
    if (one !== null) seen.add(one)
  }
  return [...seen]
}

/**
 * 控制台地址只接受 https（与 `config.ts` 同一条口径）。
 * @param value - 原始值。
 * @returns 合法地址或 null。
 */
function safeUrl(value: unknown): string | null {
  const raw = text(value)
  if (raw === null) return null
  try {
    return new URL(raw).protocol === 'https:' ? raw : null
  } catch {
    return null
  }
}

/**
 * 解析一份布局文档（**绝不抛**：坏字段降级 + 记诊断）。
 * @param raw - 解析后的 JSON 值。
 * @param notices - 诊断收集器。
 * @returns 归一化布局。
 */
export function parseLayout(raw: unknown, notices: string[]): AccountLayout {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
    if (raw !== undefined) notices.push('布局文件顶层不是对象，已按空布局处理')
    return emptyLayout()
  }
  const record = raw as Record<string, unknown>
  const version = record['version']
  if (typeof version === 'number' && version > ACCOUNT_LAYOUT_VERSION) {
    notices.push(`布局文件版本 ${version} 高于本插件支持的 ${ACCOUNT_LAYOUT_VERSION}，已按当前结构尽力解析`)
  }

  const order = textList(record['order'])
  const hidden = textList(record['hidden'])

  const overrides: Record<string, AccountLayoutOverride> = {}
  const rawOverrides = record['overrides']
  if (typeof rawOverrides === 'object' && rawOverrides !== null && !Array.isArray(rawOverrides)) {
    for (const [id, value] of Object.entries(rawOverrides as Record<string, unknown>)) {
      const key = text(id)
      if (key === null) continue
      if (typeof value !== 'object' || value === null || Array.isArray(value)) {
        notices.push(`布局里 ${key} 的覆盖项不是对象，已忽略`)
        continue
      }
      const item = value as Record<string, unknown>
      const next: AccountLayoutOverride = {}
      const name = text(item['name'])
      if (name !== null) next.name = name
      const mode = item['mode']
      if (mode !== undefined) {
        if (isMode(mode)) next.mode = mode
        else notices.push(`布局里 ${key} 的卡片类型 ${String(mode)} 非法，已忽略`)
      }
      if (next.name === undefined && next.mode === undefined) {
        notices.push(`布局里 ${key} 的覆盖项没有任何可用字段，已忽略`)
        continue
      }
      overrides[key] = next
    }
  } else if (rawOverrides !== undefined) {
    notices.push('布局里的 overrides 不是对象，已忽略')
  }

  const cards: AccountLayoutCard[] = []
  const rawCards = record['cards']
  if (Array.isArray(rawCards)) {
    const seen = new Set<string>()
    for (const entry of rawCards) {
      if (typeof entry !== 'object' || entry === null || Array.isArray(entry)) {
        notices.push('布局里的自定义卡片不是对象，已忽略一条')
        continue
      }
      const item = entry as Record<string, unknown>
      const id = text(item['id'])
      if (id === null) {
        notices.push('布局里有一条自定义卡片没有 id，已忽略')
        continue
      }
      if (seen.has(id)) {
        notices.push(`布局里的自定义卡片 ${id} 重复，只保留第一条`)
        continue
      }
      const modeRaw = item['mode']
      const mode: AccountMode = isMode(modeRaw) ? modeRaw : 'subscription'
      if (modeRaw !== undefined && !isMode(modeRaw)) notices.push(`自定义卡片 ${id} 的类型 ${String(modeRaw)} 非法，已按订阅处理`)
      seen.add(id)
      cards.push({
        id,
        name: text(item['name']) ?? id,
        mode,
        adapter: text(item['adapter']) ?? 'none',
        channels: textList(item['channels']),
        credentialRefs: textList(item['credentialRefs']),
        secretRefs: textList(item['secretRefs']),
        consoleUrl: safeUrl(item['consoleUrl']),
        note: text(item['note']),
        unsupportedReason: text(item['unsupportedReason']),
      })
    }
  } else if (rawCards !== undefined) {
    notices.push('布局里的 cards 不是数组，已忽略')
  }

  return {
    order,
    hidden,
    overrides,
    cards,
    updatedAt: text(record['updatedAt']),
  }
}

/**
 * 布局仓：按 mtime 热加载，写入走「备份 → 临时文件 → 原子替换」。
 *
 * 热加载与 `PriceBook` / `AccountsCatalog` 同一手法：手工改布局文件同样即时生效，
 * 不需要重启宿主。
 */
export class AccountLayoutStore {
  private readonly filePath: string

  private cached: AccountLayoutView | null = null

  private cachedStamp = Number.NaN

  /**
   * @param dshHome - dsh home 绝对路径。
   */
  constructor(dshHome: string) {
    this.filePath = join(dshHome, DATA_DIR_NAME, ACCOUNT_LAYOUT_FILE)
  }

  /** 布局文件路径。 */
  get path(): string {
    return this.filePath
  }

  /** 备份文件路径。 */
  get backupPath(): string {
    return `${this.filePath}${ACCOUNT_LAYOUT_BACKUP_SUFFIX}`
  }

  /**
   * 当前布局（按 mtime 热加载）。
   * @returns 布局视图（含诊断与可写性）。
   */
  view(): AccountLayoutView {
    const stamp = fileStamp(this.filePath)
    if (this.cached !== null && stamp === this.cachedStamp) return this.cached
    const notices: string[] = []
    const exists = existsSync(this.filePath)
    let layout = emptyLayout()
    if (exists) {
      try {
        layout = parseLayout(JSON.parse(readFileSync(this.filePath, 'utf8')), notices)
      } catch (error) {
        notices.push(`布局文件解析失败（${error instanceof Error ? error.message : String(error)}），已按空布局处理`)
        layout = emptyLayout()
      }
    }
    this.cached = { layout, path: this.filePath, exists, writable: this.writable(), notices }
    this.cachedStamp = stamp
    return this.cached
  }

  /**
   * 写盘前先备份，再用「临时文件 + rename」原子替换。
   *
   * 为什么必须原子：布局是**每次点击都写**的文件，而读取方（本插件、以及未来任何读它的工具）
   * 可能在任意时刻读；直接 `writeFileSync` 会存在一个「文件被截断成半截」的窗口，
   * 那一瞬间读到的布局会被判成损坏并按空布局处理——表现就是「卡片突然全部回位」。
   * @param next - 目标布局。
   * @returns 备份路径与写入路径。
   */
  save(next: AccountLayout): AccountLayoutWrite {
    const dir = dirname(this.filePath)
    mkdirSync(dir, { recursive: true })
    let backup: string | null = null
    if (existsSync(this.filePath)) {
      try {
        copyFileSync(this.filePath, this.backupPath)
        backup = this.backupPath
      } catch {
        // 备份失败不阻断写入：宁可少一份备份，也不能让用户的编辑白点。
        backup = null
      }
    }
    const payload: AccountLayout & { version: number } = { version: ACCOUNT_LAYOUT_VERSION, ...next }
    const temp = `${this.filePath}.tmp-${process.pid.toString()}`
    writeFileSync(temp, `${JSON.stringify(payload, null, 2)}\n`, 'utf8')
    try {
      renameSync(temp, this.filePath)
    } catch (error) {
      try { unlinkSync(temp) } catch { /* 临时文件清理失败不影响结论 */ }
      throw error
    }
    this.cached = null
    this.cachedStamp = Number.NaN
    return { backup, path: this.filePath }
  }

  /**
   * 清空布局（恢复出厂顺序与可见性，并删除所有自定义卡片）。
   * @returns 备份路径；文件本就不存在时为 null。
   */
  clear(): { backup: string | null } {
    let backup: string | null = null
    if (existsSync(this.filePath)) {
      try {
        copyFileSync(this.filePath, this.backupPath)
        backup = this.backupPath
      } catch {
        backup = null
      }
      rmSync(this.filePath, { force: true })
    }
    this.cached = null
    this.cachedStamp = Number.NaN
    return { backup }
  }

  /**
   * 目录是否可写（界面据此禁用编辑按钮，而不是让用户点了才失败）。
   * @returns 可写为 true。
   */
  private writable(): boolean {
    try {
      const dir = dirname(this.filePath)
      mkdirSync(dir, { recursive: true })
      accessSync(dir, constants.W_OK)
      return true
    } catch {
      return false
    }
  }
}

/**
 * 把「一组的新排列」合回全量顺序。
 *
 * 为什么需要它：`order` 是**全量**排列（跨订阅组与余额组，且含被隐藏的 id），
 * 而界面上一次只移动一组内的一张卡。因此不能拿组内列表直接覆盖 `order`，
 * 必须逐位替换：走一遍全量顺序，遇到「属于该组且当前可见」的位置就依次填入新排列，
 * 其余位置（另一组的卡、被隐藏的卡）原地不动。
 * @param currentOrder - 当前全量顺序（已知 id 的排列）。
 * @param groupIds - 该组**当前可见**的 id，按当前顺序。
 * @param nextGroupIds - 该组的新排列（必须是 groupIds 的一个排列）。
 * @returns 新的全量顺序。
 */
export function mergeGroupOrder(
  currentOrder: readonly string[],
  groupIds: readonly string[],
  nextGroupIds: readonly string[],
): string[] {
  const inGroup = new Set(groupIds)
  const queue = [...nextGroupIds]
  const result: string[] = []
  for (const id of currentOrder) {
    if (inGroup.has(id)) {
      const next = queue.shift()
      result.push(next ?? id)
      continue
    }
    result.push(id)
  }
  // 兜底：新排列里多出来的 id（理论上已被校验拦住）追加到末尾，绝不丢卡片。
  result.push(...queue)
  return result
}

/**
 * 校验「新排列」确实是「当前可见集合」的一个排列。
 *
 * 这是整个排序功能的安全阀：只提交「把哪张卡上移一位」在并发下会错位，
 * 而整表排列可以被逐项校验——集合不一致就直接拒绝，不可能靠一次误操作丢卡片。
 * @param groupIds - 当前该组可见 id。
 * @param nextIds - 前端提交的排列。
 * @returns 结论与说明。
 */
export function validatePermutation(
  groupIds: readonly string[],
  nextIds: readonly string[],
): { ok: true } | { ok: false; reason: string } {
  if (new Set(nextIds).size !== nextIds.length) return { ok: false, reason: '提交的顺序里有重复的卡片' }
  const current = new Set(groupIds)
  const next = new Set(nextIds)
  if (next.size !== current.size) return { ok: false, reason: '提交的卡片数量与该组当前数量不一致，请刷新后重试' }
  for (const id of next) {
    if (!current.has(id)) return { ok: false, reason: `提交的顺序里出现了不属于该组的卡片：${id}` }
  }
  return { ok: true }
}
