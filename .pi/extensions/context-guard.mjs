import { createHash, randomUUID } from "node:crypto";
import { open, readFile, rename, rm } from "node:fs/promises";
import { join } from "node:path";
import { ensureSessionStateDirectory, installSessionTools } from "./context-session-tools.mjs";

const FALLBACK_LIMIT = 200000;
const PROFILES = Object.freeze({ openai: 272000, claude: 200000 });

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
  if (matches(/(?:claude|anthropic)/i) || /^(?:coding-200k|coding-fallback-200k)$/i.test(rawModel?.id ?? "")) {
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

function thresholdsFor(effectiveLimit, capReduced = false) {
  const automatic = {
    softReset: Math.floor(effectiveLimit * 0.5),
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
  const warnings = capReduced && hasOverrides
    ? ["session cap is active; CTX_GUARD_*_TOKENS retain threshold precedence"]
    : [];
  if (errors.length === 0 && hasOverrides) {
    const requested = { ...automatic, ...overrides };
    if (!validThresholds(requested, effectiveLimit)) {
      errors.push(`thresholds must satisfy 0 < softReset < warn < hardStop < effectiveLimit (${effectiveLimit})`);
      if (capReduced) {
        errors.push("session cap conflicts with CTX_GUARD_*_TOKENS; env thresholds retain precedence and requests are aborted safely");
        return { ...requested, thresholdSource: "env-override", errors, warnings, available: false };
      }
    } else {
      return { ...requested, thresholdSource: "env-override", errors, warnings, available: true };
    }
  }

  if (!validThresholds(automatic, effectiveLimit)) {
    errors.push(`effectiveLimit ${effectiveLimit} cannot fit positive ordered softReset, warn, and hardStop thresholds`);
    return { softReset: null, warn: null, hardStop: null, thresholdSource: "automatic", errors, warnings, available: false };
  }
  return { ...automatic, thresholdSource: "automatic", errors, warnings, available: true };
}

function effectiveLimits(ctx, settings, usage, capOverride = null) {
  const modelWindow = ctx?.model?.contextWindow;
  const usageWindow = usage?.contextWindow;
  const validModelWindow = Number.isSafeInteger(modelWindow) && modelWindow > 0;
  const validUsageWindow = Number.isSafeInteger(usageWindow) && usageWindow > 0;
  const windows = [validModelWindow ? modelWindow : null, validUsageWindow ? usageWindow : null].filter(Number.isSafeInteger);
  const hasWindow = windows.length > 0;
  const contextWindow = hasWindow ? Math.min(...windows) : null;
  const baseLimit = hasWindow
    ? Math.min(contextWindow, settings.priceCliffCap ?? contextWindow)
    : FALLBACK_LIMIT;
  const effectiveLimit = capOverride === null ? baseLimit : Math.min(capOverride, baseLimit);
  const capReduced = effectiveLimit < baseLimit;
  const windowSource = validModelWindow && validUsageWindow && modelWindow !== usageWindow
    ? "model-metadata+usage-window"
    : validUsageWindow && !validModelWindow
      ? "usage-window"
      : "model-metadata";
  const capOrigin = settings.profileSource === "override env" ? "profile-override-cap" : "cliff-cap";
  const baseOrigin = !hasWindow
    ? "fallback"
    : settings.priceCliffCap !== null && contextWindow > settings.priceCliffCap
      ? `${windowSource}+${capOrigin}`
      : windowSource;
  const origin = capReduced ? `${baseOrigin}+session-cap` : baseOrigin;
  const thresholds = thresholdsFor(effectiveLimit, capReduced);
  return {
    contextWindow,
    effectiveLimit,
    capOverride,
    capReduced,
    origin,
    ...thresholds,
    errors: [...settings.errors, ...thresholds.errors],
  };
}

function inspect(ctx, capOverride = null) {
  const model = identifyModel(ctx);
  const settings = profileFromEnvironment(model);
  const usage = ctx.getContextUsage?.();
  const limits = effectiveLimits(ctx, settings, usage, capOverride);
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


const HEADINGS = ["Task", "Vincoli", "Stato", "Verifica", "Prossimo step"];

function limits(ctx, capOverride = null) {
  const status = inspect(ctx, capOverride);
  return { ...status, usage: ctx.getContextUsage?.(), label: modelLabel(status), window: status.contextWindow, cap: status.priceCliffCap, effective: status.effectiveLimit, thresholds: [status.softReset, status.warn, status.hardStop], valid: status.available };
}

function parseState(text) {
  if (typeof text !== "string" || Buffer.byteLength(text) > 16384) return null;
  const lines = text.replace(/\r\n/g, "\n").split("\n");
  if (lines.at(-1) === "") lines.pop();
  if (lines.length >= 50 || lines[0] !== "# Checkpoint") return null;
  const headings = lines.map((line, index) => line.startsWith("## ") ? { index, name: line.slice(3) } : null).filter(Boolean);
  if (headings.length !== HEADINGS.length || headings.some((h, i) => h.name !== HEADINGS[i])) return null;
  if (lines.slice(1, headings[0].index).some((line) => line.trim())) return null;
  const sections = headings.map((h, i) => lines.slice(h.index + 1, headings[i + 1]?.index ?? lines.length).join("\n").trim());
  return sections.every(Boolean) ? { sections, text: `${lines.join("\n")}\n` } : null;
}

function userText(message) {
  if (message?.role !== "user") return null;
  if (typeof message.content === "string") return message.content;
  if (!Array.isArray(message.content) || message.content.some((p) => p?.type !== "text" || typeof p.text !== "string")) return null;
  return message.content.map((p) => p.text).join("\n");
}

function balanced(messages) {
  const pending = new Set();
  for (const message of messages) {
    if (message?.role === "assistant" && Array.isArray(message.content)) {
      for (const part of message.content) if (part?.type === "toolCall") {
        if (typeof part.id !== "string" || pending.has(part.id)) return false;
        pending.add(part.id);
      }
    }
    if (message?.role === "toolResult" && (typeof message.toolCallId !== "string" || !pending.delete(message.toolCallId))) return false;
  }
  return pending.size === 0;
}

function messageHash(message) {
  return createHash("sha256").update(JSON.stringify([message.role, message.timestamp, message.content, message.toolCallId, message.summary])).digest("hex");
}

function estimate(messages) {
  if (!Array.isArray(messages) || messages[0]?.role !== "system") return null;
  try {
    // Media parts: flat 1500 tokens each instead of failing closed.
    let media = 0;
    const replacer = (_key, value) => {
      if (value && typeof value === "object" && /^(?:image|audio|video)$/i.test(value.type ?? "")) { media++; return { type: value.type }; }
      return value;
    };
    // Approximate tokens at four serialized UTF-8 bytes per token, including
    // per-message overhead. This is not a tokenizer or a safety bound.
    const json = JSON.stringify(messages, replacer);
    if (!json) return null;
    const bytes = Buffer.byteLength(json, "utf8") + messages.length * 64;
    return Number.isSafeInteger(bytes) ? Math.ceil(bytes / 4) + media * 1500 : null;
  } catch { return null; }
}

async function atomicCheckpoint(ctx, session, state) {
  const directory = await ensureSessionStateDirectory(ctx.cwd, session.stateDirectoryOverride ? session.stateBase : undefined);
  const target = join(directory, `${session.id}.md`);
  const lock = join(directory, `${session.id}.lock`);
  const temp = join(directory, `${session.id}.${randomUUID()}.tmp`);
  let lockHandle;
  let file;
  try {
    lockHandle = await open(lock, "wx", 0o600);
    file = await open(temp, "wx", 0o600);
    await file.writeFile(state.text, "utf8");
    await file.sync();
    await file.close();
    file = undefined;
    await rename(temp, target);
  } finally {
    await file?.close().catch(() => undefined);
    await rm(temp, { force: true }).catch(() => undefined);
    if (lockHandle) {
      await lockHandle.close().catch(() => undefined);
      await rm(lock, { force: true }).catch(() => undefined);
    }
  }
}

export default function contextGuard(pi) {
  const tools = installSessionTools(pi);
  let lastEstimate = null;
  let lastReason = "no request observed";
  let lastProjected = false;
  let lastRemoved = 0;
  let fifoBaseline = null;
  let manualCompaction = false;
  let warned = false;
  let counts = { hooks: 0, projections: 0, checkpoints: 0, aborts: 0 };
  const notify = (ctx, message, level = "info") => ctx.ui?.notify?.(message, level);
  const capOf = (ctx) => tools.session(ctx).capOverride;

  pi.on("session_start", () => {
    warned = false;
    lastEstimate = null;
    lastReason = "no request observed";
    lastProjected = false;
    lastRemoved = 0;
    fifoBaseline = null;
    manualCompaction = false;
    counts = { hooks: 0, projections: 0, checkpoints: 0, aborts: 0 };
  });

  pi.on("model_select", () => { warned = false; fifoBaseline = null; });
  pi.on("session_tree", () => { fifoBaseline = null; });
  pi.on("turn_start", (_event, ctx) => {
    if (!tools.isEnabled(ctx)) return;
    const status = limits(ctx, capOf(ctx));
    if (status.state === "warning" && !warned) {
      warned = true;
      notify(ctx, `Context guard warning: warn ${formatTokens(status.warn)}.`, "warning");
    }
  });

  pi.on("context_with_system", async (event, ctx) => {
    if (manualCompaction || !tools.isEnabled(ctx)) return;
    counts.hooks++;
    const status = limits(ctx, capOf(ctx));
    const messages = event.messages;
    const original = estimate(messages);
    const canonical = status.usage?.tokens;
    const knownCanonical = Number.isSafeInteger(canonical) && canonical >= 0 ? canonical : null;
    lastEstimate = original;
    lastProjected = false;
    lastRemoved = 0;
    lastReason = original === null ? "cannot estimate complete messages" : "FIFO not needed";
    if (!status.valid || original === null) return;
    const branch = ctx.sessionManager.getBranch();
    const compactIndex = branch.findLastIndex((entry) => entry.type === "compaction");
    const marker = branch.slice(compactIndex + 1).findLast((entry) => entry.type === "custom" && entry.customType === "context-guard-fifo")?.data;
    if (!marker) fifoBaseline = null;
    let boundary = -1;
    if (marker) {
      let occurrence = 0;
      for (let i = 0; i < messages.length; i++) {
        if (messages[i]?.role !== "system" && messageHash(messages[i]) === marker.hash && ++occurrence === marker.occurrence) { boundary = i; break; }
      }
      if (boundary < 0) {
        lastEstimate = null;
        lastReason = "FIFO boundary unavailable; use /compact or /new";
        return;
      }
    }
    if (boundary < 0 && Math.max(original, knownCanonical ?? 0) < status.thresholds[0]) return;
    if (!balanced(messages)) { lastReason = "FIFO skipped: unbalanced tool calls"; return; }

    // Keep every system patch in place, the latest user request, and the final
    // message. Tool calls and their results are removed only as complete groups.
    const groups = [];
    let group = [];
    const pending = new Set();
    let lastUser = -1;
    let lastMessage = -1;
    for (let i = 0; i < messages.length; i++) {
      const message = messages[i];
      if (message.role === "system") continue;
      group.push(i);
      lastMessage = i;
      if (message.role === "user") lastUser = i;
      if (message.role === "assistant" && Array.isArray(message.content)) {
        for (const part of message.content) if (part?.type === "toolCall") pending.add(part.id);
      } else if (message.role === "toolResult") pending.delete(message.toolCallId);
      if (pending.size === 0) { groups.push(group); group = []; }
    }

    let bytes = Buffer.byteLength(JSON.stringify(messages), "utf8") + messages.length * 64;
    const removed = new Set();
    const removeGroup = (indices) => {
      for (const i of indices) {
        removed.add(i);
        bytes -= Buffer.byteLength(JSON.stringify(messages[i]), "utf8") + 65;
      }
    };
    let nextBoundary = boundary;
    for (const indices of groups) {
      if (indices[0] > boundary) break;
      if (indices.at(-1) > boundary || indices.includes(lastUser) || indices.includes(lastMessage)) {
        lastEstimate = null;
        lastReason = "FIFO boundary splits a required group; use /compact or /new";
        return;
      }
      removeGroup(indices);
    }
    const remaining = Math.ceil(bytes / 4);
    const factor = Math.max(1, (boundary < 0 ? knownCanonical : fifoBaseline) / (boundary < 0 ? original : remaining) || 1);
    // Once over softReset, cut well below it so the boundary (and the provider's
    // prompt cache prefix) then stays put for many turns.
    const softReset = status.thresholds[0];
    const target = Math.ceil(bytes / 4 * factor) >= softReset ? softReset * 0.7 : softReset;
    for (const indices of groups) {
      if (indices.at(-1) <= boundary) continue;
      if (Math.ceil(bytes / 4 * factor) < target) break;
      if (indices.includes(lastUser) || indices.includes(lastMessage)) break;
      removeGroup(indices);
      nextBoundary = indices.at(-1);
    }
    if (!removed.size) { lastReason = "FIFO: no older complete messages can be removed"; return; }
    const candidate = messages.filter((_message, i) => !removed.has(i));
    if (nextBoundary > boundary) {
      const hash = messageHash(messages[nextBoundary]);
      const occurrence = messages.slice(0, nextBoundary + 1).filter((message) => message.role !== "system" && messageHash(message) === hash).length;
      try { pi.appendEntry("context-guard-fifo", { hash, occurrence }); }
      catch (error) {
        lastEstimate = null;
        lastReason = `FIFO boundary could not be saved to the Pi session${error?.code ? ` (${error.code})` : ""}; check session file permissions`;
        return;
      }
    }
    const projected = estimate(candidate);
    lastEstimate = projected === null ? null : Math.ceil(projected * factor);
    lastProjected = true;
    lastRemoved = removed.size;
    lastReason = `FIFO excluded ${lastRemoved} old messages from this request; session history unchanged`;
    counts.projections++;
    if (nextBoundary > boundary) notify(ctx, `Context guard ${lastReason}. Older instructions may be forgotten.`, "warning");
    return { messages: candidate };
  });

  pi.on("before_provider_request", (_event, ctx) => {
    if (manualCompaction || !tools.isEnabled(ctx)) return;
    const status = limits(ctx, capOf(ctx));
    const canonical = Number.isSafeInteger(status.usage?.tokens) && status.usage.tokens >= 0 ? status.usage.tokens : null;
    const projected = lastEstimate;
    const unknown = !status.valid || projected === null;
    const hard = projected !== null && projected >= status.thresholds[2] || !lastProjected && canonical !== null && canonical >= status.thresholds[2];
    if (unknown || hard) {
      counts.aborts++;
      notify(ctx, `Context guard ${hard ? "HARD STOP" : "UNKNOWN"}: ${lastReason}; request ~${projected ?? "UNKNOWN"} tokens (canonical ${canonical ?? "UNKNOWN"}), hardStop ${status.thresholds[2]}${hard ? "; consider /compact, /new or adjusting /context-guard cap" : ""}; abort BEST-EFFORT before transport.`, "error");
      ctx.abort?.();
      if (hard && typeof ctx.compact === "function") {
        manualCompaction = true;
        notify(ctx, "Context guard: hard stop, starting automatic compaction.", "warning");
        try { ctx.compact({ onError: () => { manualCompaction = false; } }); }
        catch { manualCompaction = false; }
      }
    } else if (projected >= status.thresholds[1] || !lastProjected && canonical !== null && canonical >= status.thresholds[1]) {
      notify(ctx, "Context guard: warning threshold reached.", "warning");
    } else if (projected >= status.thresholds[0] || !lastProjected && canonical !== null && canonical >= status.thresholds[0]) {
      notify(ctx, "Context guard: FIFO cannot reduce the request below softReset; use /compact or /new before the hard stop.", "warning");
    }
  });

  pi.on("session_before_compact", (event, ctx) => {
    if (event.reason === "manual") { manualCompaction = true; return; }
    if (process.env.PI_CONTEXT_GUARD_ALLOW_COMPACTION === "1") return;
    notify(ctx, `Context guard: automatic ${event.reason} compaction cancelled; /compact remains available.`, "warning");
    return { cancel: true };
  });
  pi.on("turn_end", (event, ctx) => {
    if (!lastProjected || !tools.isEnabled(ctx) || event.message?.role !== "assistant") return;
    const message = event.message;
    if (message.stopReason === "error" || message.stopReason === "aborted") return;
    const usage = message.usage;
    const tokens = usage?.totalTokens || (usage?.input ?? 0) + (usage?.output ?? 0) + (usage?.cacheRead ?? 0) + (usage?.cacheWrite ?? 0);
    if (Number.isSafeInteger(tokens) && tokens > 0) fifoBaseline = tokens;
  });
  pi.on("session_compact", () => { manualCompaction = false; fifoBaseline = null; });
  pi.on("session_compact_failed", () => { manualCompaction = false; });

  pi.registerCommand("checkpoint", {
    description: "Write explicit structured session checkpoint",
    handler: async (args, ctx) => {
      const state = parseState(args);
      if (!state) return notify(ctx, `UNKNOWN: provide <50 lines, beginning # Checkpoint, with nonempty sections ${HEADINGS.join(", ")}; Task must exactly match a user message.`, "error");
      let branch;
      try { branch = ctx.sessionManager.getBranch(); } catch { /* unavailable */ }
      const matching = Array.isArray(branch) && branch.some((entry) => entry?.type === "message" && userText(entry.message) === state.sections[0]);
      if (!matching) return notify(ctx, "UNKNOWN: task anchor cannot be verified; checkpoint not written.", "error");
      const session = tools.session(ctx);
      try {
        await atomicCheckpoint(ctx, session, state);
        tools.resetReads(ctx);
        counts.checkpoints++;
        notify(ctx, `Checkpoint saved: ${session.statePath}; read cache cleared.`);
      } catch (error) { notify(ctx, `UNKNOWN: checkpoint not written: ${error.message}`, "error"); }
    },
  });

  pi.registerCommand("context-guard", {
    description: "Show session context guard status",
    handler: async (args, ctx) => {
      const [sub, value, ...extra] = String(args ?? "").trim().split(/\s+/).filter(Boolean);
      if (sub === "on" || sub === "off") {
        if (value) return notify(ctx, "Usage: /context-guard [on|off|cap <positive integer|auto>]", "error");
        tools.setEnabled(ctx, sub === "on");
        return notify(ctx, `Context guard ${sub === "on" ? "enabled" : "DISABLED"} for this session (enabled=${sub === "on"}).`, sub === "on" ? "info" : "warning");
      }
      if (sub) {
        const cap = value === "auto" ? null : positiveSafeInteger(value);
        if (sub !== "cap" || !value || extra.length || (value !== "auto" && cap === null)) return notify(ctx, "Usage: /context-guard [on|off|cap <positive integer|auto>]", "error");
        tools.session(ctx).capOverride = cap;
      }
      const status = limits(ctx, capOf(ctx));
      const report = tools.report(ctx);
      const sessionFile = ctx.sessionManager.getSessionFile?.() ?? "not persisted or unavailable";
      const fifoState = lastProjected && lastEstimate !== null ? (lastEstimate >= status.thresholds[2] ? "guard" : lastEstimate >= status.thresholds[1] ? "warning" : "ok") : status.state;
      const level = !status.valid || fifoState === "guard" ? "error" : fifoState === "warning" ? "warning" : "info";
      const canonical = status.usage?.tokens ?? "UNKNOWN";
      if (status.errors.length) notify(ctx, `Context guard configuration error: ${status.errors.join("; ")}.`, "error");
      const window = status.window === null ? "not exposed" : formatTokens(status.window);
      const cap = status.cap === null ? "none" : formatTokens(status.cap);
      const unavailable = status.state === "unavailable" ? `usage or thresholds unavailable; ${status.valid ? "context usage cannot be assessed" : "valid thresholds cannot fit; requests are aborted safely"}.` : "";
      notify(ctx, `Context guard: enabled ${tools.isEnabled(ctx)}; capOverride ${status.capOverride ?? "auto"}; state ${fifoState}; profile ${status.profile}; model ${status.label}; profileSource ${status.profileSource}, detectedContextWindow ${window}, priceCliffCap ${cap}, effectiveLimit ${status.effective} (${status.origin}); softReset ${formatTokens(status.softReset)}, warn ${formatTokens(status.warn)}, hardStop ${formatTokens(status.hardStop)} (${status.thresholdSource}); ${unavailable} ID ${report.id}; state ${report.statePath}; lock ${report.lockPath}; logs ${report.logDir}. FIFO excluded ${lastRemoved} messages on last request; projected ${lastEstimate ?? "UNKNOWN"}; canonical ${canonical}; ${lastReason}. Estimate is serialized UTF-8 bytes plus overhead divided by 4, approximate tokens, not a tokenizer or guaranteed provider bound; canonical usage may omit next payload additions; images UNKNOWN. Hooks/projections/checkpoints/aborts ${counts.hooks}/${counts.projections}/${counts.checkpoints}/${counts.aborts}; output cap ${JSON.stringify(report.outputCap)}; read cache ${JSON.stringify(report.rereadStub)}; protection ${report.gitProtection}. Pi session file ${sessionFile}. Automatic compaction ${process.env.PI_CONTEXT_GUARD_ALLOW_COMPACTION === "1" ? "allowed" : "disabled"}; manual /compact allowed; abort BEST-EFFORT.`, level);
    },
  });
}
