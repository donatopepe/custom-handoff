const DEFAULT_CONFIG = Object.freeze({
  maxContextTokens: 272000,
  warnAtTokens: 256000,
  headroomTokens: 4096,
  preventAutomaticCompaction: true,
});

function positiveInteger(value, fallback) {
  return Number.isSafeInteger(value) && value > 0 ? value : fallback;
}

export function normalizeConfig(input = {}) {
  const maxContextTokens = positiveInteger(input.maxContextTokens, DEFAULT_CONFIG.maxContextTokens);
  const headroomTokens = Number.isSafeInteger(input.headroomTokens) && input.headroomTokens >= 0
    ? input.headroomTokens
    : DEFAULT_CONFIG.headroomTokens;
  const warnAtTokens = positiveInteger(input.warnAtTokens, DEFAULT_CONFIG.warnAtTokens);
  return {
    maxContextTokens,
    warnAtTokens: Math.min(warnAtTokens, maxContextTokens),
    headroomTokens,
    preventAutomaticCompaction: input.preventAutomaticCompaction !== false,
  };
}

export function getEffectiveLimits(usage, input = {}) {
  const config = normalizeConfig(input);
  const contextWindow = usage?.contextWindow;
  if (!Number.isSafeInteger(contextWindow) || contextWindow <= 0) {
    return { ...config, contextWindow: null, guardAtTokens: null, warningAtTokens: null };
  }
  const availableCeiling = Math.min(config.maxContextTokens, contextWindow);
  const guardAtTokens = Math.max(1, availableCeiling - config.headroomTokens);
  return {
    ...config,
    contextWindow,
    guardAtTokens,
    warningAtTokens: Math.min(config.warnAtTokens, guardAtTokens),
  };
}

export function classifyUsage(usage, input = {}) {
  const tokens = usage?.tokens;
  const limits = getEffectiveLimits(usage, input);
  if (!Number.isSafeInteger(tokens) || tokens < 0 || limits.guardAtTokens === null) {
    return { state: "unavailable", tokens: null, ...limits };
  }
  if (tokens >= limits.guardAtTokens) {
    return { state: "guard", tokens, ...limits };
  }
  if (tokens >= limits.warningAtTokens) {
    return { state: "warning", tokens, ...limits };
  }
  return { state: "ok", tokens, ...limits };
}

export { DEFAULT_CONFIG };
