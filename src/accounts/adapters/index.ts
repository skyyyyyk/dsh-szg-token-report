/**
 * 查询适配器注册表。
 *
 * accounts.json 通过 {@link ACCOUNT_ADAPTER_IDS} 校验适配器名：写错的名字不会静默变成
 * 「查询失败」，而是在配置阶段退回 `none` 并给出警告。
 *
 * @module dsh-szg-token-report/accounts/adapters
 */

import type { AccountAdapter } from '../types.ts'
import { arkAfpUsageAdapter } from './ark-plan.ts'
import { clineCreditsAdapter } from './cline.ts'
import { codexUsageAdapter } from './codex.ts'
import { commandCodeCreditsAdapter } from './commandcode.ts'
import { deepseekBalanceAdapter } from './deepseek.ts'
import { moonshotBalanceAdapter } from './moonshot.ts'
import { ollamaBalanceAdapter } from './ollama.ts'
import { openDesignUsageAdapter } from './opendesign.ts'
import { opencodeGoUsageAdapter } from './opencode-go.ts'
import { openrouterCreditsAdapter } from './openrouter.ts'
import { volcBillingBalanceAdapter } from './volc-billing.ts'
import { xaiUsageAdapter } from './xai.ts'
import { zhipuBalanceAdapter } from './zhipu.ts'

/** 全部内置适配器。 */
export const ACCOUNT_ADAPTERS: readonly AccountAdapter[] = [
  // 订阅额度（周期制）
  opencodeGoUsageAdapter,
  commandCodeCreditsAdapter,
  arkAfpUsageAdapter,
  codexUsageAdapter,
  xaiUsageAdapter,
  // 订阅窗口 + 钱包余额（需控制台身份：设备登录控制密钥或控制台会话 Cookie）
  openDesignUsageAdapter,
  // 订阅 + 余额（ClinePass 订阅无查询接口，只报 Cline Credits 余额与最近活动）
  clineCreditsAdapter,
  // 余额（钱包制）
  deepseekBalanceAdapter,
  moonshotBalanceAdapter,
  openrouterCreditsAdapter,
  ollamaBalanceAdapter,
  volcBillingBalanceAdapter,
  zhipuBalanceAdapter,
]

/** 已注册的适配器 id（配置校验用）。 */
export const ACCOUNT_ADAPTER_IDS: ReadonlySet<string> = new Set(ACCOUNT_ADAPTERS.map(adapter => adapter.id))

/**
 * 不接受 `baseUrl` 覆盖的适配器 id。
 *
 * 这些适配器的请求地址参与了**签名**（host 是 SignedHeaders 的一项），
 * 把它指到别处必然验签失败——与其让用户在 accounts.json 里改出一个恒定失败，
 * 不如在配置阶段就拒绝并给出一条能看懂的告警。
 */
export const ACCOUNT_LOCKED_BASE_URL_IDS: ReadonlySet<string> = new Set(
  ACCOUNT_ADAPTERS.filter(adapter => !adapter.allowsBaseUrlOverride).map(adapter => adapter.id),
)

/**
 * 按 id 取适配器。
 * @param id - 适配器 id。
 * @returns 适配器；未注册时为 undefined。
 */
export function adapterById(id: string): AccountAdapter | undefined {
  return ACCOUNT_ADAPTERS.find(adapter => adapter.id === id)
}
