// 模型价格配置与 token -> 美元换算。
// 配置价格的单位是 USD / 1,000,000 tokens。

const PRICE_FIELDS = ['input', 'cacheRead', 'cacheWrite', 'output'];

function isRecord(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function rate(value, fallback, label) {
  if (value === undefined) return fallback;
  const number = Number(value);
  if (!Number.isFinite(number) || number < 0) throw new Error(`${label} 必须是大于等于 0 的数字`);
  return number;
}

/** 校验 JSON 中的 pricing，并转换成按模型 ID 索引的 Map。 */
export function normalizePricing(value = {}) {
  if (!isRecord(value)) throw new Error('pricing 必须是对象');
  const pricing = new Map();
  for (const [model, config] of Object.entries(value)) {
    if (!model.trim()) throw new Error('pricing 的模型名不能为空');
    if (!isRecord(config)) throw new Error(`pricing.${model} 必须是对象`);
    const input = rate(config.input, undefined, `pricing.${model}.input`);
    const output = rate(config.output, undefined, `pricing.${model}.output`);
    if (input === undefined || output === undefined) throw new Error(`pricing.${model} 必须配置 input 和 output`);
    pricing.set(model, {
      input,
      cacheRead: rate(config.cacheRead, 0, `pricing.${model}.cacheRead`),
      cacheWrite: rate(config.cacheWrite, 0, `pricing.${model}.cacheWrite`),
      output,
    });
  }
  return pricing;
}

export function pricingObject(pricing) {
  if (pricing instanceof Map) return Object.fromEntries(pricing);
  return isRecord(pricing) ? pricing : {};
}

// OpenAI Standard: https://developers.openai.com/api/docs/pricing/
// Only models with a published 272K tier; never infer rates from a GPT prefix.
const longContextModels = new Set([
  'gpt-5.4', 'gpt-5.4-pro', 'gpt-5.5', 'gpt-5.5-pro',
  'gpt-5.6-luna', 'gpt-5.6-terra', 'gpt-5.6-sol',
  'gpt-6-luna', 'gpt-6-sol', 'gpt-6-astra', 'gpt-6.1-sol', 'gpt-6.1-terra',
  'gpt-6.2-sol', 'gpt-6.2-astra', 'gpt-6.3-astra',
]);

function count(usage, field) {
  return Number(usage[field] ?? usage[`${field}Tokens`]) || 0;
}

export function modelPrice(pricing, model, usage) {
  const value = pricing instanceof Map ? pricing.get(model) : pricing?.[model];
  if (!isRecord(value)) return undefined;
  if (!usage || !longContextModels.has(model)) return value;
  // The adapter already split total input into three non-overlapping buckets.
  const total = count(usage, 'input') + count(usage, 'cacheRead') + count(usage, 'cacheWrite');
  if (total <= 272_000) return value;
  return {
    input: value.input * 2, cacheRead: (value.cacheRead ?? 0) * 2,
    cacheWrite: (value.cacheWrite ?? 0) * 2, output: value.output * 1.5,
  };
}

/**
 * 校验站点倍率：{ "<模型ID>" | "*": { input?, cacheRead?, cacheWrite?, output? } }。
 * 每项默认 1；"*" 为该站点其余模型的默认倍率。
 */
export function normalizeMultipliers(value = {}, label = 'priceMultipliers') {
  if (value === undefined || value === null) return {};
  if (!isRecord(value)) throw new Error(`${label} 必须是对象`);
  const out = {};
  for (const [model, config] of Object.entries(value)) {
    if (!model.trim()) throw new Error(`${label} 的模型名不能为空`);
    if (!isRecord(config)) throw new Error(`${label}.${model} 必须是对象`);
    out[model] = {};
    for (const field of PRICE_FIELDS) {
      const n = rate(config[field], 1, `${label}.${model}.${field}`);
      if (n > 1000) throw new Error(`${label}.${model}.${field} 不能大于 1000`);
      out[model][field] = n;
    }
  }
  return out;
}

/** 取站点对某模型生效的倍率：精确模型优先，其次 "*"；都没有返回 null（即原价） */
export function resolveMultiplier(multipliers, model) {
  const m = multipliers?.[model] ?? multipliers?.['*'];
  return isRecord(m) && PRICE_FIELDS.some((f) => Number(m[f] ?? 1) !== 1) ? { ...m } : null;
}

/** 根据 Anthropic 语义的四类 token，返回美元金额；无法计价时返回 null。multiplier 为逐项倍率 */
export function calculateCostUsd(usage, pricing, model, multiplier) {
  if (!usage || !model) return null;
  const price = modelPrice(pricing, model, usage);
  if (!price) return null;
  return PRICE_FIELDS.reduce((sum, field) => sum + count(usage, field) * Number(price[field] ?? 0) * Number(multiplier?.[field] ?? 1), 0) / 1_000_000;
}
