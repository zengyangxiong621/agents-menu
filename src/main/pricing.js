// 定价表与成本估算。
// 单价单位：USD / 1M tokens。均为估算值，用于相对参考，不作账单依据。
// 可在设置里覆盖 / 后续接远程更新。
'use strict';

const PRICING = {
  // Anthropic (Claude Code)
  'claude-opus-4-8': { in: 15.0, out: 75.0, cacheW: 18.75, cacheR: 1.5 },
  'claude-opus-4': { in: 15.0, out: 75.0, cacheW: 18.75, cacheR: 1.5 },
  'claude-sonnet-5': { in: 3.0, out: 15.0, cacheW: 3.75, cacheR: 0.3 },
  'claude-sonnet-4': { in: 3.0, out: 15.0, cacheW: 3.75, cacheR: 0.3 },
  'claude-haiku-4-5': { in: 0.8, out: 4.0, cacheW: 1.0, cacheR: 0.08 },
  // OpenAI (Codex) — 估算
  'gpt-5': { in: 1.25, out: 10.0, cacheW: 1.25, cacheR: 0.125 },
  'gpt-5-codex': { in: 1.25, out: 10.0, cacheW: 1.25, cacheR: 0.125 },
  'o4-mini': { in: 1.1, out: 4.4, cacheW: 1.1, cacheR: 0.275 },
};

const DEFAULT_PRICE = { in: 3.0, out: 15.0, cacheW: 3.75, cacheR: 0.3 };

function priceFor(model) {
  if (!model) return DEFAULT_PRICE;
  if (PRICING[model]) return PRICING[model];
  // 前缀匹配：模型名常带日期后缀
  const key = Object.keys(PRICING).find((k) => model.startsWith(k) || k.startsWith(model));
  return key ? PRICING[key] : DEFAULT_PRICE;
}

// usage: { in, out, cacheW, cacheR } (tokens)
function estimateCost(usage, model) {
  if (!usage) return 0;
  const p = priceFor(model);
  return (
    ((usage.in || 0) * p.in +
      (usage.out || 0) * p.out +
      (usage.cacheW || 0) * p.cacheW +
      (usage.cacheR || 0) * p.cacheR) /
    1_000_000
  );
}

module.exports = { PRICING, DEFAULT_PRICE, priceFor, estimateCost };
