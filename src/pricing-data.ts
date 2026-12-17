/**
 * 价格表数据 —— 从供应商公开价格页整理、由提取脚本生成的出厂定价表
 * （`pricing_extract.json` → 本文件）。
 *
 * ★ 不手改本文件：改价格请用「设置 → 用量报表 → 一键同步价格」写入
 *   `$DSH_HOME/szg-token-report/pricing.overrides.json`，或直接编辑该覆盖文件；
 *   覆盖层优先级高于本文件，且改动热加载。本文件只承载「出厂价格表」。
 *
 * 单位：元 / 百万 token（token 计费）或 元 / 次、元 / 张、元 / 秒（per_call / per_unit）。
 * 计费形态由字段决定：`in_hit/in_miss/out` = token 计费；`per_call` = 按次；`per_unit` = 按单元。
 *
 * ★ 数据形态（迁移时实测，2026-09-14）：共 107 条 —— token 计费 94 / 按次 3 / 按单元 10；
 *   其中 59 条定价为 0（订阅套餐内或免费槽，属预期而非漏配）。
 *
 * @module dsh-szg-token-report/pricing-data
 */
import type { PriceTable } from './pricing-types.ts'

/** 现行价格表（DeepSeek 2026-09-10 12:00 起降价后的现行价；空闲价为基准，高峰见 peak_mult）。 */
export const DEFAULT_PRICING: PriceTable = {
  'deepseek-flash': { 'in_hit':0.02,'in_miss':1,'out':4,'currency':'CNY','peak_mult':2 },
  'deepseek-v4-pro': { 'in_hit':0.15,'in_miss':4.5,'out':13.5,'currency':'CNY','peak_mult':2 },
  'glm-5.3-flash': { 'in_hit':0.23,'in_miss':0.8,'out':2.8,'currency':'CNY' },
  'glm-5.3': { 'in_hit':2,'in_miss':8,'out':28,'currency':'CNY' },
  'deepseek/deepseek-v4-flash-0731': { 'in_hit':0.1152,'in_miss':0.468,'out':1.296,'currency':'CNY' },
  'z-ai/glm-5.3-flash': { 'in_hit':0.108,'in_miss':0.54,'out':1.8,'currency':'CNY' },
  'minimax/minimax-m3:free': { 'in_hit':0,'in_miss':0,'out':0,'currency':'CNY' },
  'minimax/minimax-m2.7:free': { 'in_hit':0,'in_miss':0,'out':0,'currency':'CNY' },
  'dots-studio/dots-3-note-preview:free': { 'in_hit':0,'in_miss':0,'out':0,'currency':'CNY' },
  'inclusionai/ling-3.0-flash-fin:free': { 'in_hit':0,'in_miss':0,'out':0,'currency':'CNY' },
  'cohere/north-mini-code:free': { 'in_hit':0,'in_miss':0,'out':0,'currency':'CNY' },
  'openrouter/free': { 'in_hit':0,'in_miss':0,'out':0,'currency':'CNY' },
  'kimi-k3': { 'in_hit':2,'in_miss':20,'out':100,'currency':'CNY' },
  'kimi-k2.6': { 'in_hit':1.15,'in_miss':6.8,'out':28.8,'currency':'CNY' },
  'glm-5.2': { 'in_hit':2,'in_miss':8,'out':28,'currency':'CNY' },
  'glm-5': { 'in_hit':1.3,'in_miss':4,'out':18,'currency':'CNY' },
  'glm-4-plus': { 'in_hit':50,'in_miss':50,'out':50,'currency':'CNY' },
  'glm-4.6v': { 'in_hit':0.2,'in_miss':1,'out':3,'currency':'CNY' },
  'embedding-3': { 'in_hit':0.5,'in_miss':0.5,'out':0.5,'currency':'CNY' },
  'x-ai/grok-4.6': { 'in_hit':1.44,'in_miss':14.4,'out':43.2,'currency':'CNY' },
  'openai/gpt-5.6-luna': { 'in_hit':0.144,'in_miss':1.44,'out':8.64,'currency':'CNY' },
  'openai/gpt-5.6-terra': { 'in_hit':1.44,'in_miss':14.4,'out':86.4,'currency':'CNY' },
  'openai/gpt-5.6-sol': { 'in_hit':1.44,'in_miss':14.4,'out':72,'currency':'CNY' },
  'zhipu-search-std': { 'per_call':0.01,'currency':'CNY' },
  'zhipu-search-pro': { 'per_call':0.03,'currency':'CNY' },
  'zhipu-search-quark': { 'per_call':0.05,'currency':'CNY' },
  'doubao-seedream-5-0-pro-260628': { 'per_unit':0.3,'unit_kind':'张','currency':'CNY' },
  'doubao-seedream-5-0-lite-260128': { 'per_unit':0.15,'unit_kind':'张','currency':'CNY' },
  'doubao-seedream-4-5-251128': { 'per_unit':0.15,'unit_kind':'张','currency':'CNY' },
  'doubao-seedream-4-0-250828': { 'per_unit':0.1,'unit_kind':'张','currency':'CNY' },
  'cogview-4-250304': { 'per_unit':0.1,'unit_kind':'张','currency':'CNY' },
  'doubao-seedance-2-0-260128': { 'per_unit':1,'unit_kind':'秒','currency':'CNY' },
  'doubao-seedance-2-0-fast-260128': { 'per_unit':1,'unit_kind':'秒','currency':'CNY' },
  'doubao-seedance-2-0-mini-260615': { 'per_unit':0.5,'unit_kind':'秒','currency':'CNY' },
  'doubao-seedance-1-5-pro-251215': { 'per_unit':1,'unit_kind':'秒','currency':'CNY' },
  'doubao-seedance-1-0-pro-250528': { 'per_unit':1,'unit_kind':'秒','currency':'CNY' },
  'ark-code-latest': { 'in_hit':0,'in_miss':0,'out':0,'currency':'CNY' },
  'doubao-seed-2.1-turbo': { 'in_hit':0,'in_miss':0,'out':0,'currency':'CNY' },
  'doubao-seed-2.0-pro': { 'in_hit':0,'in_miss':0,'out':0,'currency':'CNY' },
  'doubao-seed-2.0-lite': { 'in_hit':0,'in_miss':0,'out':0,'currency':'CNY' },
  'doubao-seed-2.0-mini': { 'in_hit':0,'in_miss':0,'out':0,'currency':'CNY' },
  'doubao-seed-evolving': { 'in_hit':1.2,'in_miss':6,'out':30,'currency':'CNY' },
  'glm-latest': { 'in_hit':0,'in_miss':0,'out':0,'currency':'CNY' },
  'kimi-latest': { 'in_hit':0,'in_miss':0,'out':0,'currency':'CNY' },
  'minimax-m3': { 'in_hit':0,'in_miss':0,'out':0,'currency':'CNY' },
  'minimax-m2.7': { 'in_hit':0,'in_miss':0,'out':0,'currency':'CNY' },
  'kimi-k2.7-code': { 'in_hit':1.08,'in_miss':5.112,'out':25.2,'currency':'CNY' },
  'doubao-seed-2-1-pro-260628': { 'in_hit':1.2,'in_miss':6,'out':30,'currency':'CNY' },
  'doubao-seed-2-1-turbo-260628': { 'in_hit':0.6,'in_miss':3,'out':15,'currency':'CNY' },
  'doubao-seed-2-0-pro-260215': { 'in_hit':0.64,'in_miss':3.2,'out':16,'currency':'CNY' },
  'doubao-seed-2-0-lite-260215': { 'in_hit':0.12,'in_miss':0.6,'out':3.6,'currency':'CNY' },
  'doubao-seed-2-0-mini-260215': { 'in_hit':0.04,'in_miss':0.2,'out':2,'currency':'CNY' },
  'doubao-seed-2-0-code-preview-260215': { 'in_hit':0.64,'in_miss':3.2,'out':16,'currency':'CNY' },
  'doubao-seed-2-0-lite-260428': { 'in_hit':0.12,'in_miss':0.6,'out':3.6,'currency':'CNY' },
  'doubao-seed-2-0-mini-260428': { 'in_hit':0.04,'in_miss':0.2,'out':2,'currency':'CNY' },
  'doubao-seed-character-251128': { 'in_hit':0.16,'in_miss':0.8,'out':2,'currency':'CNY' },
  'doubao-seed-character-260628': { 'in_hit':0.16,'in_miss':0.8,'out':2,'currency':'CNY' },
  'doubao-seed-translation-250915': { 'in_hit':1.2,'in_miss':1.2,'out':3.6,'currency':'CNY' },
  'deepseek-v4-pro-260425': { 'in_hit':0.3,'in_miss':9,'out':27,'currency':'CNY' },
  'deepseek-v4-pro-ga-260813': { 'in_hit':0.3,'in_miss':9,'out':27,'currency':'CNY' },
  'deepseek-v4-flash-ga-260731': { 'in_hit':0.1,'in_miss':3,'out':9,'currency':'CNY' },
  'glm-5-2-260617': { 'in_hit':2,'in_miss':8,'out':28,'currency':'CNY' },
  'glm-5-3-flash-260828': { 'in_hit':0.23,'in_miss':0.8,'out':2.8,'currency':'CNY' },
  'mimo-v2.5': { 'in_hit':0,'in_miss':0,'out':0,'currency':'CNY' },
  'mimo-v2.5-pro': { 'in_hit':0,'in_miss':0,'out':0,'currency':'CNY' },
  'mimo-v2-pro': { 'in_hit':0,'in_miss':0,'out':0,'currency':'CNY' },
  'mimo-v2-omni': { 'in_hit':0,'in_miss':0,'out':0,'currency':'CNY' },
  'qwen3.8-max': { 'in_hit':0,'in_miss':0,'out':0,'currency':'CNY' },
  'qwen3.8-flash': { 'in_hit':0,'in_miss':0,'out':0,'currency':'CNY' },
  'qwen3.7-max': { 'in_hit':0,'in_miss':0,'out':0,'currency':'CNY' },
  'qwen3.7-plus': { 'in_hit':0,'in_miss':0,'out':0,'currency':'CNY' },
  'qwen3.6-plus': { 'in_hit':0,'in_miss':0,'out':0,'currency':'CNY' },
  'qwen3.5-plus': { 'in_hit':0,'in_miss':0,'out':0,'currency':'CNY' },
  'hy3': { 'in_hit':0,'in_miss':0,'out':0,'currency':'CNY' },
  'hy3-preview': { 'in_hit':0,'in_miss':0,'out':0,'currency':'CNY' },
  'hy4-preview': { 'in_hit':0,'in_miss':0,'out':0,'currency':'CNY' },
  'omen-alpha': { 'in_hit':0,'in_miss':0,'out':0,'currency':'CNY' },
  'longcat-2.0': { 'in_hit':0,'in_miss':0,'out':0,'currency':'CNY' },
  'muse-spark-1.3-contributor': { 'in_hit':0,'in_miss':0,'out':0,'currency':'CNY' },
  'muse-spark-1.2-contributor': { 'in_hit':0,'in_miss':0,'out':0,'currency':'CNY' },
  'ox-alpha-free': { 'in_hit':0,'in_miss':0,'out':0,'currency':'CNY' },
  'grok-4.5': { 'in_hit':0,'in_miss':0,'out':0,'currency':'CNY' },
  'grok-4.6': { 'in_hit':0,'in_miss':0,'out':0,'currency':'CNY' },
  'gpt-5.6-luna': { 'in_hit':0,'in_miss':0,'out':0,'currency':'CNY' },
  'kimi-k2.5': { 'in_hit':0,'in_miss':0,'out':0,'currency':'CNY' },
  'claude-sonnet-5': { 'in_hit':0,'in_miss':0,'out':0,'currency':'CNY' },
  'claude-sonnet-4-6': { 'in_hit':0,'in_miss':0,'out':0,'currency':'CNY' },
  'claude-fable-5': { 'in_hit':0,'in_miss':0,'out':0,'currency':'CNY' },
  'claude-fable-5-1': { 'in_hit':0,'in_miss':0,'out':0,'currency':'CNY' },
  'claude-opus-5': { 'in_hit':0,'in_miss':0,'out':0,'currency':'CNY' },
  'claude-opus-4-8': { 'in_hit':0,'in_miss':0,'out':0,'currency':'CNY' },
  'claude-opus-4-7': { 'in_hit':0,'in_miss':0,'out':0,'currency':'CNY' },
  'claude-haiku-4-5-20251001': { 'in_hit':0,'in_miss':0,'out':0,'currency':'CNY' },
  'deepseek/deepseek-v4-flash-fast': { 'in_hit':0,'in_miss':0,'out':0,'currency':'CNY' },
  'moonshotai/Kimi-K2.7-Code-Highspeed': { 'in_hit':0,'in_miss':0,'out':0,'currency':'CNY' },
  'zai-org/GLM-5.3': { 'in_hit':0,'in_miss':0,'out':0,'currency':'CNY' },
  'zai-org/GLM-5.2': { 'in_hit':0,'in_miss':0,'out':0,'currency':'CNY' },
  'zai-org/GLM-5.2-Fast': { 'in_hit':0,'in_miss':0,'out':0,'currency':'CNY' },
  'zai-org/GLM-5.1': { 'in_hit':0,'in_miss':0,'out':0,'currency':'CNY' },
  'zai-org/GLM-5': { 'in_hit':0,'in_miss':0,'out':0,'currency':'CNY' },
  'MiniMaxAI/MiniMax-M3': { 'in_hit':0,'in_miss':0,'out':0,'currency':'CNY' },
  'MiniMaxAI/MiniMax-M2.7': { 'in_hit':0,'in_miss':0,'out':0,'currency':'CNY' },
  'MiniMaxAI/MiniMax-M2.5': { 'in_hit':0,'in_miss':0,'out':0,'currency':'CNY' },
  'Qwen/Qwen3.8-Max': { 'in_hit':0,'in_miss':0,'out':0,'currency':'CNY' },
  'meituan/LongCat-2.0:free': { 'in_hit':0,'in_miss':0,'out':0,'currency':'CNY' },
  'tencent/hy3-paid': { 'in_hit':0,'in_miss':0,'out':0,'currency':'CNY' },
  'poolside/laguna-s-2.1-free': { 'in_hit':0,'in_miss':0,'out':0,'currency':'CNY' },
}

/** 历史价 V1：DeepSeek 2026-08-17 之前的固定价（无峰谷）。 */
export const _PRICING_V1: PriceTable = {
  'deepseek-flash': { 'in_hit':0.02,'in_miss':1,'out':2 },
  'deepseek-v4-pro': { 'in_hit':1,'in_miss':1,'out':3 },
}

/** 历史价 V2：DeepSeek 2026-08-17 ~ 2026-09-10 12:00 的峰谷价（表内为空闲价）。 */
export const _PRICING_V2: PriceTable = {
  'deepseek-flash': { 'in_hit':0.05,'in_miss':1.5,'out':4.5 },
  'deepseek-v4-pro': { 'in_hit':0.15,'in_miss':4.5,'out':13.5 },
}

/** 计费实体归一：旧名/内测名/别名 → 现行官方名（同一计费实体）。 */
export const _CANON_MODEL: Record<string, string> = {
  'deepseek-v4-flash': 'deepseek-flash',
  'deepseek-v4-flash-vision-exp': 'deepseek-flash',
  'deepseek-v4.1-flash': 'deepseek-flash',
  'deepseek-v4.1-flash-expires-on-0910': 'deepseek-flash',
  'deepseek-flash-exp': 'deepseek-flash',
  'deepseek-flash': 'deepseek-flash',
  'deepseek-v4-pro': 'deepseek-v4-pro',
}

/** V1 → V2 分界（DeepSeek 峰谷调价生效日，本地时间字符串比较）。 */
export const PRICE_CUTOFF_V1_TO_V2 = '2026-08-17'

/** V2 → V3 分界（DeepSeek Flash 降价生效时刻）。 */
export const PRICE_CUTOFF_V2_TO_V3 = '2026-09-10 12:00:00'

/** 官方路由分界：此后 deepseek-v4-pro 请求全部路由到 V4.1 Flash，按 Flash 价计费。 */
export const PRICE_CUTOFF_PRO_ROUTE = '2026-09-14 12:00:00'
