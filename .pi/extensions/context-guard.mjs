import { appendFile, mkdir, readFile, rm } from "node:fs/promises";
import { access } from "node:fs/promises";
import { join } from "node:path";

const STATE_FILE = "AGENT_STATE.md";
const FALLBACK_LIMIT = 200000;
const PROFILES = Object.freeze({ openai: 272000, claude: 200000 });

function statePath(cwd) {
  return join(cwd, STATE_FILE);
}

async function stateExists(path) {
  try {
    await access(path);
    return true;
  } catch {
    return false;
  }
}

async function appendHandoff(cwd, text) {
  const path = statePath(cwd);
  if (!(await stateExists(path))) return false;
  const marker = `<!-- context-guard:${text} -->`;
  const lock = `${path}.context-guard.lock`;
  const deadline = Date.now() + 2000;
  let acquired = false;
  try {
    while (true) {
      try {
        await mkdir(lock);
        acquired = true;
        break;
      } catch (error) {
        if (error?.code !== "EEXIST" || Date.now() >= deadline) return false;
        await new Promise((resolve) => setTimeout(resolve, 25));
      }
    }
    const current = await readFile(path, "utf8");
    if (!current.includes(marker)) await appendFile(path, `\n${marker}\n`, { encoding: "utf8" });
    return true;
  } catch {
    return false;
  } finally {
    if (acquired) await rm(lock, { recursive: true, force: true }).catch(() => undefined);
  }
}

function positiveSafeInteger(value) {
  return typeof value === "string" && /^[1-9]\d*$/.test(value) && Number.isSafeInteger(Number(value))
    ? Number(value)
    : null;
}

function modelParts(ctx) {
  const model = ctx?.model;
  return [model?.provider, model?.id, model?.name]
    .filter((value) => value !== undefined && value !== null && value !== "")
    .map(String);
}

function identifyModel(ctx) {
  const rawModel = ctx?.model;
  const text = modelParts(ctx).join(" ");
  const details = {
    provider: rawModel?.provider,
    id: rawModel?.id,
    name: rawModel?.name,
  };
  const matches = (pattern) => pattern.test(text);
  if (matches(/(?:claude|anthropic)/i)) {
    return { ...details, profile: "claude", recognized: true };
  }
  if (matches(/(?:openai|gpt|codex)/i)
    || matches(/(?:^|[^a-z0-9])o[134](?:$|[^a-z0-9])/i)) {
    return { ...details, profile: "openai", recognized: true };
  }
  return { ...details, profile: "claude", recognized: false };
}

function profileFromEnvironment(model) {
  const requested = process.env.CTX_GUARD_PROFILE;
  const errors = [];
  const normalized = requested?.toLowerCase();
  const profileOverride = normalized !== undefined && normalized !== "auto" && Object.hasOwn(PROFILES, normalized);
  const profile = profileOverride ? normalized : model.profile;
  if (normalized !== undefined && normalized !== "auto" && !profileOverride) {
    errors.push(`invalid CTX_GUARD_PROFILE=${JSON.stringify(requested)}; expected auto, openai, or claude`);
  }
  const priceCliffCap = profileOverride || model.recognized ? PROFILES[profile] : null;
  const profileSource = profileOverride ? "override env" : model.recognized ? "model recognition" : "fallback";
  return { model, profile, profileSource, priceCliffCap, errors };
}

function validThresholds(thresholds, effectiveLimit) {
  return [thresholds.softReset, thresholds.warn, thresholds.hardStop]
    .every((value) => Number.isSafeInteger(value) && value > 0)
    && thresholds.softReset < thresholds.warn
    && thresholds.warn < thresholds.hardStop
    && thresholds.hardStop < effectiveLimit;
}

function thresholdsFor(effectiveLimit) {
  const automatic = {
    softReset: Math.floor(effectiveLimit * 0.68),
    warn: Math.floor(effectiveLimit * 0.75),
    hardStop: Math.floor(effectiveLimit * 0.88),
  };
  const raw = {
    softReset: process.env.CTX_GUARD_RESET_TOKENS,
    warn: process.env.CTX_GUARD_WARN_TOKENS,
    hardStop: process.env.CTX_GUARD_STOP_TOKENS,
  };
  const errors = [];
  const overrides = {};
  for (const [name, envName] of [
    ["softReset", "CTX_GUARD_RESET_TOKENS"],
    ["warn", "CTX_GUARD_WARN_TOKENS"],
    ["hardStop", "CTX_GUARD_STOP_TOKENS"],
  ]) {
    if (raw[name] === undefined) continue;
    overrides[name] = positiveSafeInteger(raw[name]);
    if (overrides[name] === null) errors.push(`${envName} must be a positive safe integer`);
  }

  const hasOverrides = Object.values(raw).some((value) => value !== undefined);
  if (errors.length === 0 && hasOverrides) {
    const requested = { ...automatic, ...overrides };
    if (!validThresholds(requested, effectiveLimit)) {
      errors.push(`thresholds must satisfy 0 < softReset < warn < hardStop < effectiveLimit (${effectiveLimit})`);
    } else {
      return { ...requested, thresholdSource: "env-override", errors, available: true };
    }
  }

  if (!validThresholds(automatic, effectiveLimit)) {
    errors.push(`effectiveLimit ${effectiveLimit} cannot fit positive ordered softReset, warn, and hardStop thresholds`);
    return { softReset: null, warn: null, hardStop: null, thresholdSource: "automatic", errors, available: false };
  }
  return { ...automatic, thresholdSource: "automatic", errors, available: true };
}

function effectiveLimits(ctx, settings, usage) {
  const modelWindow = ctx?.model?.contextWindow;
  const usageWindow = usage?.contextWindow;
  const validModelWindow = Number.isSafeInteger(modelWindow) && modelWindow > 0;
  const validUsageWindow = Number.isSafeInteger(usageWindow) && usageWindow > 0;
  const windows = [validModelWindow ? modelWindow : null, validUsageWindow ? usageWindow : null].filter(Number.isSafeInteger);
  const hasWindow = windows.length > 0;
  const contextWindow = hasWindow ? Math.min(...windows) : null;
  const effectiveLimit = hasWindow
    ? Math.min(contextWindow, settings.priceCliffCap ?? contextWindow)
    : FALLBACK_LIMIT;
  const windowSource = validModelWindow && validUsageWindow && modelWindow !== usageWindow
    ? "model-metadata+usage-window"
    : validUsageWindow && !validModelWindow
      ? "usage-window"
      : "model-metadata";
  const capOrigin = settings.profileSource === "override env" ? "profile-override-cap" : "cliff-cap";
  const origin = !hasWindow
    ? "fallback"
    : settings.priceCliffCap !== null && contextWindow > settings.priceCliffCap
      ? `${windowSource}+${capOrigin}`
      : windowSource;
  const thresholds = thresholdsFor(effectiveLimit);
  return {
    contextWindow,
    effectiveLimit,
    origin,
    ...thresholds,
    errors: [...settings.errors, ...thresholds.errors],
  };
}

function inspect(ctx) {
  const model = identifyModel(ctx);
  const settings = profileFromEnvironment(model);
  const usage = ctx.getContextUsage?.();
  const limits = effectiveLimits(ctx, settings, usage);
  const tokens = usage?.tokens;
  let state = "unavailable";
  if (limits.available && Number.isSafeInteger(tokens) && tokens >= 0) {
    state = tokens >= limits.hardStop ? "guard" : tokens >= limits.warn ? "warning" : "ok";
  }
  return {
    ...settings,
    ...limits,
    fallback: limits.contextWindow === null,
    tokens: Number.isSafeInteger(tokens) && tokens >= 0 ? tokens : null,
    state,
  };
}

function formatTokens(value) {
  return value === null ? "unavailable" : value.toLocaleString();
}

function modelLabel(settings) {
  const provider = settings.model.provider ?? "unknown-provider";
  const id = settings.model.id ?? settings.model.name ?? "unknown-model";
  const name = settings.model.name && settings.model.name !== settings.model.id ? ` (${settings.model.name})` : "";
  return settings.model.provider || settings.model.id || settings.model.name
    ? `${provider}/${id}${name}`
    : "unknown";
}

export default function contextGuard(pi) {
  let warned = false;
  let guardNotified = false;
  let manualCompactionInProgress = false;
  let configurationNoticeKey = null;

  function notify(ctx, level, message) {
    ctx.ui.notify(message, level);
  }

  function notifyConfiguration(ctx, status) {
    const key = `${status.model.provider}|${status.model.id}|${status.origin}|${status.errors.join("|")}|${status.fallback}`;
    if (key === configurationNoticeKey) return;
    configurationNoticeKey = key;
    if (status.errors.length > 0) {
      notify(ctx, "error", `Context guard configuration error: ${status.errors.join("; ")}. Using automatic thresholds where valid.`);
    }
    if (status.fallback) {
      notify(ctx, "warning", `Context guard: model context window not exposed; using ${FALLBACK_LIMIT} token fallback.`);
    }
  }
  function currentStatus(ctx) {
    const status = inspect(ctx);
    notifyConfiguration(ctx, status);
    return status;
  }

  pi.on("session_start", async () => {
    warned = false;
    guardNotified = false;
    manualCompactionInProgress = false;
    configurationNoticeKey = null;
  });

  pi.on("model_select", async (_event, ctx) => {
    warned = false;
    guardNotified = false;
    configurationNoticeKey = null;
    if (ctx) currentStatus(ctx);
  });

  pi.on("before_provider_request", async (_event, ctx) => {
    // Pi's manual-compaction event signal is separate from ctx.signal on its
    // summary provider request. Exempt that request for the compaction lifetime.
    if (manualCompactionInProgress) return;
    const status = currentStatus(ctx);
    if (!status.available) {
      notify(ctx, "error", "Context guard cannot fit valid thresholds under effectiveLimit; aborting request safely.");
      ctx.abort();
      return;
    }
    if (status.state !== "guard") return;
    if (!guardNotified) {
      guardNotified = true;
      notify(ctx, "error", `Context guard stop: estimated context is at/above ${formatTokens(status.hardStop)} tokens (profile ${status.profile}, effectiveLimit ${formatTokens(status.effectiveLimit)}). Aborting this run before provider transport; write/update AGENT_STATE.md and start a fresh session manually.`);
    }
    if (!(await appendHandoff(ctx.cwd, "guard reached: manual handoff required before continuing"))) {
      notify(ctx, "error", "Context guard could not record AGENT_STATE.md; request still aborted.");
    }
    // Best-effort public abort immediately before transport; not an exact tokenizer guarantee.
    ctx.abort();
  });

  pi.on("turn_start", async (_event, ctx) => {
    const status = currentStatus(ctx);
    if (status.state === "warning" && !warned) {
      warned = true;
      notify(ctx, "warning", `Context guard warning: estimated context ${formatTokens(status.tokens)} tokens; hand off before ${formatTokens(status.hardStop)} (profile ${status.profile}, warn ${formatTokens(status.warn)}, effectiveLimit ${formatTokens(status.effectiveLimit)}).`);
    }
    if (status.state === "guard" && !guardNotified) {
      guardNotified = true;
      notify(ctx, "error", `Context guard stop: estimated context is at/above ${formatTokens(status.hardStop)} tokens. The pre-transport public abort gate will stop this run; write/update AGENT_STATE.md and start a fresh session manually.`);
      if (!(await appendHandoff(ctx.cwd, "guard reached: manual handoff required before continuing"))) {
        notify(ctx, "error", "Context guard could not record AGENT_STATE.md; request will still be aborted.");
      }
    }
  });

  pi.on("session_before_compact", async (event, ctx) => {
    currentStatus(ctx);
    if (event.reason === "manual") {
      manualCompactionInProgress = true;
      return;
    }
    if (process.env.PI_CONTEXT_GUARD_ALLOW_COMPACTION === "1") return;
    notify(ctx, "warning", `Context guard: automatic ${event.reason} compaction cancelled. This policy blocks threshold/overflow compaction at every usage level, including unknown usage; use explicit /compact or a fresh session.`);
    if (!(await appendHandoff(ctx.cwd, `automatic compaction cancelled (${event.reason})`))) {
      notify(ctx, "error", "Context guard could not record AGENT_STATE.md; automatic compaction was still cancelled.");
    }
    return { cancel: true };
  });

  pi.on("session_compact", () => {
    manualCompactionInProgress = false;
  });

  pi.on("session_compact_failed", () => {
    manualCompactionInProgress = false;
  });

  pi.registerCommand("context-guard", {
    description: "Show estimated context limits and handoff status",
    handler: async (_args, ctx) => {
      const status = currentStatus(ctx);
      const automaticPolicy = process.env.PI_CONTEXT_GUARD_ALLOW_COMPACTION === "1"
        ? "automatic threshold/overflow compaction allowed by PI_CONTEXT_GUARD_ALLOW_COMPACTION=1"
        : "automatic threshold/overflow compaction cancelled; manual /compact remains allowed";
      const window = status.contextWindow === null ? "not exposed" : status.contextWindow.toLocaleString();
      const cap = status.priceCliffCap === null ? "none" : status.priceCliffCap.toLocaleString();
      const thresholds = `softReset ${formatTokens(status.softReset)}, warn ${formatTokens(status.warn)}, hardStop ${formatTokens(status.hardStop)} (${status.thresholdSource});`;
      const details = `provider ${status.model.provider ?? "unknown"}, model ${modelLabel(status)}; profileSource ${status.profileSource}, detectedContextWindow ${window}, priceCliffCap ${cap}, effectiveLimit ${status.effectiveLimit} (${status.origin}); ${thresholds} softReset is reporting only; no automatic reset is implemented.`;
      const message = status.state === "unavailable"
        ? `Context guard: state unavailable; usage or thresholds unavailable; ${status.available ? "context usage cannot be assessed." : "valid thresholds cannot fit; requests are aborted safely."} ${details} ${automaticPolicy}.`
        : `Context guard: ${formatTokens(status.tokens)} estimated tokens, state ${status.state}; profile ${status.profile}; ${details} ${automaticPolicy}.`;
      notify(ctx, status.state === "guard" ? "error" : status.state === "warning" ? "warning" : "info", message);
    },
  });
}
