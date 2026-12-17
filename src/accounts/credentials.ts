/**
 * 凭据解析：账户查询只引用凭据名，不保存明文。
 *
 * 解析顺序与 dsh 的凭据缝一致：先用宿主 `credentials` 服务（环境变量 / `.credentials.yaml` / `.env`
 * 分层，轮换后下次解析即生效），服务缺席时退回进程环境变量。
 *
 * 缓存里只留**指纹**（长度 + SHA-256 前 16 位）用于判断「凭据是否换了」：换 Key 或删 Key 后，
 * 上一次查询的数据必须立刻作废，否则会把上一个账户的余额展示给当前账户。
 *
 * @module dsh-szg-token-report/accounts/credentials
 */

import { createHash } from 'node:crypto'

/** 凭据引用名的合法形状（与 `@deepseek-ai/dsh-credentials` 的 ref 语法一致）。 */
const REF_PATTERN = /^[A-Za-z_][A-Za-z0-9_]*$/

/** 宿主凭据服务的结构型约束（避免跨包类型依赖）。 */
export interface CredentialsLike {
  /**
   * 解析一个引用。
   * @param ref - 引用名。
   * @returns 值与其来源层；未配置时为 undefined。
   */
  resolve(ref: never): Promise<unknown>
  /**
   * 读一条凭据**记录**（`<owner>/<id>`）。
   * @param key - 记录地址。
   * @returns 记录本身（含属主私有格式的 payload）；不存在时为 undefined。
   */
  readRecord(key: never): Promise<unknown>
}

/** 凭据记录的读取结果（只取本插件要用的两件事）。 */
export interface CredentialRecordView {
  /** 记录类型：`grant` 才带 payload。 */
  kind: string | null
  /** 属主私有格式的 payload。 */
  payload: unknown
}

/** 一次成功解析的结果。 */
export interface ResolvedCredential {
  /** 命中的引用名。 */
  ref: string
  /** 凭据值（只在本进程内传递，不落盘、不进协议）。 */
  value: string
  /** 来源层标签（`env` / `file` / `process`）。 */
  source: string
}

/**
 * 从一个不透明的解析结果里取出值。
 * @param raw - 凭据服务或环境变量给出的值。
 * @returns 非空字符串或 null。
 */
function valueOf(raw: unknown): string | null {
  if (typeof raw === 'string') return raw.length > 0 ? raw : null
  if (typeof raw !== 'object' || raw === null) return null
  const record = raw as Record<string, unknown>
  const value = record['value']
  if (typeof value !== 'string' || value.length === 0) return null
  return value
}

/**
 * 解析一个引用名。
 * @param ref - 引用名。
 * @param credentials - 宿主凭据服务；缺席时只读进程环境。
 * @returns 命中的凭据；未配置时为 null。
 */
export async function resolveCredential(ref: string, credentials: CredentialsLike | undefined): Promise<ResolvedCredential | null> {
  if (!REF_PATTERN.test(ref)) return null
  if (credentials !== undefined) {
    try {
      const raw = await credentials.resolve(ref as never)
      const value = valueOf(raw)
      if (value !== null) {
        const source = typeof (raw as Record<string, unknown>)['source'] === 'string'
          ? String((raw as Record<string, unknown>)['source'])
          : 'credentials'
        return { ref, value, source }
      }
    } catch {
      // 凭据服务自身失败时退回环境变量：查询能不能做由调用方按「未配置」处理。
    }
  }
  const fromEnv = process.env[ref]
  if (fromEnv !== undefined && fromEnv.length > 0) return { ref, value: fromEnv, source: 'process' }
  return null
}

/**
 * 依次解析多个引用，返回第一个命中的。
 * @param refs - 候选引用名（顺序即优先级）。
 * @param credentials - 宿主凭据服务。
 * @returns 命中的凭据；全部未配置时为 null。
 */
export async function resolveFirstCredential(
  refs: readonly string[],
  credentials: CredentialsLike | undefined,
): Promise<ResolvedCredential | null> {
  for (const ref of refs) {
    const resolved = await resolveCredential(ref, credentials)
    if (resolved !== null) return resolved
  }
  return null
}

/**
 * 凭据指纹：长度 + SHA-256 前 16 位。
 *
 * 用于判断「同一条引用解析出的值是否变了」。指纹不可逆、不出宿主进程、不进协议与日志。
 * @param value - 凭据值。
 * @returns 指纹文本。
 */
export function credentialPrint(value: string): string {
  return `${value.length}:${createHash('sha256').update(value).digest('hex').slice(0, 16)}`
}

/**
 * 多凭据的合成指纹。
 *
 * 用于「主凭据 + 第二凭据」这类配对账户（如火山引擎 AK/SK）：只要**任一半**变了，
 * 合成指纹就必须变，否则换了 Secret 还会继续展示上一个账号的余额。
 * 缺失的一半用固定占位符表示，因此「从有到无」同样会改变指纹。
 * @param values - 各凭据值（null = 未解析到）。
 * @returns 合成指纹文本。
 */
export function credentialFingerprint(values: readonly (string | null)[]): string {
  return values.map(value => value === null ? '∅' : credentialPrint(value)).join('+')
}

/**
 * 从一个不透明的值里按 `a.b` 逐层下钻取字符串。
 * @param root - 根值。
 * @param path - 字段路径（`access` 或 `oauth.access`）。
 * @returns 非空字符串或 null。
 */
export function pickField(root: unknown, path: string): string | null {
  let current: unknown = root
  for (const segment of path.split('.')) {
    if (typeof current !== 'object' || current === null) return null
    current = (current as Record<string, unknown>)[segment]
  }
  return typeof current === 'string' && current.length > 0 ? current : null
}

/**
 * 读一条凭据记录（OAuth 类订阅的令牌来源）。
 *
 * payload 是**记录属主的私有格式**，本插件不猜字段名——字段路径由账户配置显式给出；
 * 只有 `grant` 记录带 payload，别的类型一律当作「尚未配置」而不是「认证失败」。
 * @param key - 记录地址（`<owner>/<id>`）。
 * @param credentials - 宿主凭据服务。
 * @returns 记录视图；服务缺席或记录不存在时为 null。
 */
export async function readCredentialRecord(
  key: string,
  credentials: CredentialsLike | undefined,
): Promise<CredentialRecordView | null> {
  if (credentials === undefined) return null
  try {
    const raw = await credentials.readRecord(key as never)
    if (typeof raw !== 'object' || raw === null) return null
    const kind = (raw as Record<string, unknown>)['kind']
    return {
      kind: typeof kind === 'string' ? kind : null,
      payload: (raw as Record<string, unknown>)['payload'],
    }
  } catch {
    // 凭据服务不可用与「记录不存在」在展示上是同一件事：这个账户没配好。
    return null
  }
}
