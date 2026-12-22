import test, { afterEach } from "node:test";
import assert from "node:assert/strict";
import { execFile as execFileCallback } from "node:child_process";
import { lstat, mkdir, mkdtemp, readdir, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, relative, isAbsolute, sep } from "node:path";
import { promisify } from "node:util";
import { classifyUsage, getEffectiveLimits } from "../.pi/extensions/context-guard-policy.mjs";
import contextGuard from "../.pi/extensions/context-guard.mjs";

// realpath: Windows may return 8.3 short temp paths, which the extension rejects as possible symlinks.
async function tempDir(prefix) {
  return realpath(await mkdtemp(prefix));
}

function usage(tokens, contextWindow = 272000) {
  return { tokens, contextWindow, percent: tokens === null ? null : tokens / contextWindow * 100 };
}

test("classifyUsage marks exact warning and guard boundaries", () => {
  assert.equal(classifyUsage(usage(255999)).state, "ok");
  assert.equal(classifyUsage(usage(256000)).state, "warning");
  assert.equal(classifyUsage(usage(267904)).state, "guard");
  assert.equal(classifyUsage(usage(267903)).state, "warning");
});

test("classifyUsage handles unavailable usage without guessing", () => {
  assert.equal(classifyUsage(undefined).state, "unavailable");
  assert.equal(classifyUsage(usage(null)).state, "unavailable");
  assert.equal(getEffectiveLimits(usage(1, 0)).guardAtTokens, null);
});

const environmentNames = [
  "CTX_GUARD_PROFILE",
  "CTX_GUARD_RESET_TOKENS",
  "CTX_GUARD_WARN_TOKENS",
  "CTX_GUARD_STOP_TOKENS",
  "CTX_GUARD_STATE_DIR",
  "PI_CONTEXT_GUARD_ALLOW_COMPACTION",
];
let testEnvironment;

afterEach(() => {
  if (!testEnvironment) return;
  for (const [name, value] of Object.entries(testEnvironment)) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
  testEnvironment = undefined;
});

function setTestEnvironment(environment) {
  if (!testEnvironment) {
    testEnvironment = Object.fromEntries(environmentNames.map((name) => [name, process.env[name]]));
  }
  for (const name of environmentNames) delete process.env[name];
  for (const [name, value] of Object.entries(environment)) {
    if (environmentNames.includes(name) && value !== undefined) process.env[name] = value;
  }
}

function harness(contextUsage, cwd, environment = {}) {
  const handlers = new Map();
  const notifications = [];
  const commands = new Map();
  const entries = [];
  let aborted = false;
  setTestEnvironment(environment);
  const pi = {
    on(name, handler) {
      const previous = handlers.get(name);
      handlers.set(name, previous ? async (...args) => (await previous(...args), handler(...args)) : handler);
    },
    registerCommand(name, command) { commands.set(name, command); },
    appendEntry(customType, data) { entries.push({ type: "custom", customType, data }); },
  };
  contextGuard(pi);
  const model = {
    ...(environment.model ?? { provider: "openai", id: "gpt-4o" }),
    contextWindow: environment.model?.contextWindow ?? environment.modelWindow ?? 272000,
  };
  if (environment.modelWindow === null) delete model.contextWindow;
  const ctx = {
    cwd,
    model,
    signal: undefined,
    sessionManager: { getSessionId: () => "test-session", getBranch: () => entries },
    getContextUsage: () => contextUsage,
    abort: () => { aborted = true; },
    ui: { notify: (message, type) => notifications.push({ message, type }) },
  };
  return {
    handlers,
    notifications,
    commands,
    ctx,
    entries,
    setAppendEntry: (next) => { pi.appendEntry = next; },
    setUsage: (next) => { contextUsage = next; },
    wasAborted: () => aborted,
    resetAbort: () => { aborted = false; },
    restoreEnvironment: () => {
      if (!testEnvironment) return;
      for (const [name, value] of Object.entries(testEnvironment)) {
        if (value === undefined) delete process.env[name];
        else process.env[name] = value;
      }
      testEnvironment = undefined;
    },
  };
}

test("auto profile selects providers and unknown models fall back conservatively", async () => {
  const cwd = await tempDir(join(tmpdir(), "context-guard-"));
  for (const [model, expected] of [
    [{ provider: "Anthropic", id: "claude-3" }, "claude"],
    [{ provider: "openai", id: "gpt-4o" }, "openai"],
    [{ provider: "openai", id: "o1-mini" }, "openai"],
    [{ provider: "x", id: "model-o13" }, "claude"],
  ]) {
    const h = harness(usage(150000), cwd, { model });
    await h.commands.get("context-guard").handler([], h.ctx);
    assert.match(h.notifications.at(-1).message, new RegExp(`profile ${expected}`));
  }
  const unknown = harness(usage(150000), cwd, { model: { provider: "x", id: "mystery-model" } });
  await unknown.commands.get("context-guard").handler([], unknown.ctx);
  assert.match(unknown.notifications[0].message, /profile claude/);
  assert.match(unknown.notifications[0].message, /priceCliffCap none/);
});

test("profiles and strict low threshold overrides apply", async () => {
  const cwd = await tempDir(join(tmpdir(), "context-guard-"));
  const h = harness(usage(3), cwd, { CTX_GUARD_PROFILE: "OPENAI", CTX_GUARD_RESET_TOKENS: "1", CTX_GUARD_WARN_TOKENS: "2", CTX_GUARD_STOP_TOKENS: "3", model: { provider: "openai", id: "gpt-4o" } });
  await h.commands.get("context-guard").handler([], h.ctx);
  assert.match(h.notifications.at(-1).message, /softReset 1, warn 2, hardStop 3 \(env-override\)/);
  assert.match(h.notifications.at(-1).message, /detectedContextWindow 272[.,]000, priceCliffCap 272[.,]000, effectiveLimit 272000 \(model-metadata\)/);
  assert.equal(h.notifications.at(-1).type, "error");
  await h.handlers.get("before_provider_request")({ payload: {} }, h.ctx);
  assert.equal(h.wasAborted(), true);
  h.restoreEnvironment();
});

test("profile hooks enforce exact openai and claude boundaries", async () => {
  const cwd = await tempDir(join(tmpdir(), "context-guard-"));
  for (const [model, boundaries] of [
    [{ provider: "openai", id: "gpt-4o", contextWindow: 272000 }, [[203999, "ok", false], [204000, "warning", false], [239359, "warning", false], [239360, "guard", true]]],
    [{ provider: "anthropic", id: "claude-3", contextWindow: 1000000 }, [[149999, "ok", false], [150000, "warning", false], [175999, "warning", false], [176000, "guard", true]]],
  ]) {
    for (const [tokens, expected, abortExpected] of boundaries) {
      const h = harness(usage(tokens, model.contextWindow), cwd, { model });
      await h.commands.get("context-guard").handler([], h.ctx);
      assert.match(h.notifications.at(-1).message, new RegExp(`state ${expected}`));
      await h.handlers.get("turn_start")({}, h.ctx);
      await h.handlers.get("context_with_system")({ messages: [{ role: "system", content: "test" }] }, h.ctx);
      await h.handlers.get("before_provider_request")({}, h.ctx);
      assert.equal(h.wasAborted(), abortExpected, `${model.provider} ${tokens}`);
    }
  }
});

test("model recognition boundaries, fallback, and model changes are reported", async () => {
  const cwd = await tempDir(join(tmpdir(), "context-guard-"));
  for (const [model, profile, label] of [
    [{ provider: "x", id: "claude3" }, "claude", "x/claude3"],
    [{ provider: "x", id: "GPT4" }, "openai", "x/GPT4"],
    [{ provider: "x", id: "AnthropicFoo" }, "claude", "x/AnthropicFoo"],
    [{ provider: "anthropic", id: "gpt-4o" }, "claude", "anthropic/gpt-4o"],
    [{ provider: "x", id: "OpenAIfoo" }, "openai", "x/OpenAIfoo"],
    [{ provider: "x", id: "Codex5" }, "openai", "x/Codex5"],
    [{ provider: "x", id: "o1-mini" }, "openai", "x/o1-mini"],
    [{ provider: "x", id: "o3-mini" }, "openai", "x/o3-mini"],
    [{ provider: "x", id: "o4-mini" }, "openai", "x/o4-mini"],
    [{ provider: "x", id: "o13" }, "claude", "x/o13"],
    [{ provider: "x", id: "o1foo" }, "claude", "x/o1foo"],
    [{ provider: "x", id: "mystery-model" }, "claude", "x/mystery-model"],
  ]) {
    const h = harness(usage(1), cwd, { model });
    await h.commands.get("context-guard").handler([], h.ctx);
    assert.match(h.notifications.at(-1).message, new RegExp(`profile ${profile}`));
    assert.match(h.notifications.at(-1).message, new RegExp(`model ${label}`));
    if (profile === "claude" && label.includes("mystery")) assert.match(h.notifications.at(-1).message, /priceCliffCap none/);
  }
  const h = harness(usage(160000, 1000000), cwd, { model: { provider: "anthropic", id: "claude-3", contextWindow: 1000000 } });
  await h.handlers.get("turn_start")({}, h.ctx);
  h.ctx.model = { provider: "openai", id: "gpt-4o", contextWindow: 128000 };
  h.setUsage(usage(96000, 128000));
  await h.handlers.get("model_select")({ model: h.ctx.model, previousModel: { provider: "anthropic", id: "claude-3" }, source: "set" }, h.ctx);
  await h.handlers.get("turn_start")({}, h.ctx);
  assert.equal(h.notifications.filter((n) => n.type === "warning").length, 2);
  assert.match(h.notifications.at(-1).message, /warn 96[.,]000/);
});

test("invalid override reports error and uses profile defaults", async () => {
  const cwd = await tempDir(join(tmpdir(), "context-guard-"));
  const h = harness(usage(150000), cwd, { CTX_GUARD_PROFILE: "bad", CTX_GUARD_WARN_TOKENS: "0", CTX_GUARD_STOP_TOKENS: "1", model: { provider: "openai", id: "gpt-4o" } });
  await h.commands.get("context-guard").handler([], h.ctx);
  assert.match(h.notifications[0].message, /configuration error/);
  assert.match(h.notifications.at(-1).message, /profile openai/);
  assert.match(h.notifications.at(-1).message, /warn 204[.,]000, hardStop 239[.,]360/);
  h.restoreEnvironment();
});

test("explicit profile and auto source reporting are accurate", async () => {
  const cwd = await tempDir(join(tmpdir(), "context-guard-"));
  const explicit = harness(usage(1, 1000000), cwd, { CTX_GUARD_PROFILE: "openai", model: { provider: "x", id: "mystery-model", contextWindow: 1000000 } });
  await explicit.commands.get("context-guard").handler([], explicit.ctx);
  assert.match(explicit.notifications.at(-1).message, /profile openai;/);
  assert.match(explicit.notifications.at(-1).message, /profileSource override env/);
  assert.match(explicit.notifications.at(-1).message, /detectedContextWindow 1[.,]000[.,]000, priceCliffCap 272[.,]000, effectiveLimit 272000 \(model-metadata\+profile-override-cap\)/);
  assert.doesNotMatch(explicit.notifications.map((n) => n.message).join("\n"), /conservative claude profile fallback/);
  explicit.restoreEnvironment();
  const auto = harness(usage(1), cwd, { CTX_GUARD_PROFILE: "auto", model: { provider: "x", id: "mystery-model" } });
  await auto.commands.get("context-guard").handler([], auto.ctx);
  assert.match(auto.notifications.at(-1).message, /profile claude;/);
  assert.match(auto.notifications.at(-1).message, /profileSource fallback/);
  assert.match(auto.notifications.at(-1).message, /priceCliffCap none/);
  assert.doesNotMatch(auto.notifications.at(-1).message, /source override env/);
  auto.restoreEnvironment();
});

test("invalid threshold env values report errors and use profile defaults", async () => {
  const cwd = await tempDir(join(tmpdir(), "context-guard-"));
  for (const environment of [
    { CTX_GUARD_WARN_TOKENS: "0", CTX_GUARD_STOP_TOKENS: "3" },
    { CTX_GUARD_WARN_TOKENS: "2.5", CTX_GUARD_STOP_TOKENS: "3" },
    { CTX_GUARD_WARN_TOKENS: "2", CTX_GUARD_STOP_TOKENS: "x" },
    { CTX_GUARD_WARN_TOKENS: "2", CTX_GUARD_STOP_TOKENS: "9007199254740992" },
    { CTX_GUARD_WARN_TOKENS: "3", CTX_GUARD_STOP_TOKENS: "3" },
    { CTX_GUARD_WARN_TOKENS: "5", CTX_GUARD_STOP_TOKENS: "4" },
    { CTX_GUARD_WARN_TOKENS: "2", CTX_GUARD_STOP_TOKENS: "272000" },
  ]) {
    const h = harness(usage(1), cwd, { CTX_GUARD_PROFILE: "openai", model: { provider: "openai", id: "gpt-4o", contextWindow: 272000 }, ...environment });
    await h.commands.get("context-guard").handler([], h.ctx);
    assert.match(h.notifications[0].message, /configuration error/);
    assert.match(h.notifications.at(-1).message, /softReset 136[.,]000, warn 204[.,]000, hardStop 239[.,]360/);
    h.restoreEnvironment();
  }
});

test("runtime limits use actual model windows, profile caps, and fallback", async () => {
  const cwd = await tempDir(join(tmpdir(), "context-guard-"));
  const usageWindow = harness(usage(1, 128000), cwd, {
    model: { provider: "openai", id: "gpt-4o", contextWindow: 272000 },
  });
  await usageWindow.commands.get("context-guard").handler([], usageWindow.ctx);
  assert.match(usageWindow.notifications.at(-1).message, /detectedContextWindow 128[.,]000, priceCliffCap 272[.,]000, effectiveLimit 128000 \(model-metadata\+usage-window\)/);
  const cases = [
    [{ provider: "openai", id: "gpt-4o", contextWindow: 128000 }, 112640, /profile openai/, /detectedContextWindow 128[.,]000, priceCliffCap 272[.,]000, effectiveLimit 128000 \(model-metadata\)/, /softReset 64[.,]000, warn 96[.,]000, hardStop 112[.,]640/],
    [{ provider: "anthropic", id: "claude-3", contextWindow: 1000000 }, 176000, /profile claude/, /detectedContextWindow 1[.,]000[.,]000, priceCliffCap 200[.,]000, effectiveLimit 200000 \(model-metadata\+cliff-cap\)/, /softReset 100[.,]000, warn 150[.,]000, hardStop 176[.,]000/],
    [{ provider: "openai", id: "gpt-4o", contextWindow: 1000000 }, 239360, /profile openai/, /detectedContextWindow 1[.,]000[.,]000, priceCliffCap 272[.,]000, effectiveLimit 272000 \(model-metadata\+cliff-cap\)/, /softReset 136[.,]000, warn 204[.,]000, hardStop 239[.,]360/],
    [{ provider: "unknown", id: "mystery", contextWindow: 1000000 }, 880000, /profile claude/, /profileSource fallback, detectedContextWindow 1[.,]000[.,]000, priceCliffCap none, effectiveLimit 1000000 \(model-metadata\)/, /softReset 500[.,]000, warn 750[.,]000, hardStop 880[.,]000/],
    [{ provider: "unknown", id: "mystery", contextWindow: 128000 }, 112640, /profile claude/, /detectedContextWindow 128[.,]000, priceCliffCap none, effectiveLimit 128000 \(model-metadata\)/, /softReset 64[.,]000, warn 96[.,]000, hardStop 112[.,]640/],
    [{ provider: "openai", id: "gpt-4o" }, 176000, /profile openai/, /detectedContextWindow not exposed, priceCliffCap 272[.,]000, effectiveLimit 200000 \(fallback\)/, /softReset 100[.,]000, warn 150[.,]000, hardStop 176[.,]000/],
  ];
  for (const [model, stop, profile, limits, thresholds] of cases) {
    const h = harness(usage(stop, model.contextWindow ?? 0), cwd, {
      ...(model.contextWindow === undefined ? { modelWindow: null } : {}),
      model,
    });
    await h.commands.get("context-guard").handler([], h.ctx);
    const message = h.notifications.at(-1).message;
    assert.match(message, profile);
    assert.match(message, limits);
    assert.match(message, thresholds);
    assert.equal(h.notifications.at(-1).type, "error");
    await h.handlers.get("before_provider_request")({ payload: {} }, h.ctx);
    assert.equal(h.wasAborted(), true, `${model.provider}/${model.id} at ${stop}`);
  }
});

test("tiny limits and unknown usage fail closed without malformed thresholds", async () => {
  const cwd = await tempDir(join(tmpdir(), "context-guard-"));
  const h = harness(usage(null, 3), cwd, { model: { provider: "openai", id: "gpt-4o", contextWindow: 3 } });
  await h.commands.get("context-guard").handler([], h.ctx);
  assert.match(h.notifications.at(-1).message, /usage or thresholds unavailable/);
  assert.match(h.notifications.at(-1).message, /valid thresholds cannot fit; requests are aborted safely/);
  assert.doesNotMatch(h.notifications.at(-1).message, /no guard is active/);
  assert.match(h.notifications.at(-1).message, /softReset unavailable, warn unavailable, hardStop unavailable/);
  assert.ok(h.notifications.some((n) => n.type === "error" && /cannot fit positive ordered/.test(n.message)));
  await h.handlers.get("before_provider_request")({ payload: {} }, h.ctx);
  assert.equal(h.wasAborted(), true);
  assert.ok(h.notifications.some((n) => n.type === "error" && /abort BEST-EFFORT before transport/.test(n.message)));
});

test("session_start resets session warning state", async () => {
  const cwd = await tempDir(join(tmpdir(), "context-guard-"));
  const h = harness(usage(160000), cwd, { model: { provider: "anthropic", id: "claude-3" } });
  await h.handlers.get("session_start")({}, h.ctx);
  await h.handlers.get("turn_start")({}, h.ctx);
  await h.handlers.get("session_start")({}, h.ctx);
  await h.handlers.get("turn_start")({}, h.ctx);
  assert.equal(h.notifications.filter((n) => n.type === "warning" && /Context guard warning:/.test(n.message)).length, 2);
});

test("guard aborts before provider transport and preserves AGENT_STATE.md", async () => {
  const cwd = await tempDir(join(tmpdir(), "context-guard-"));
  const state = join(cwd, "AGENT_STATE.md");
  await writeFile(state, "# Existing handoff\nkeep this\n", "utf8");
  const h = harness(usage(240000), cwd);
  await h.handlers.get("before_provider_request")({ payload: {} }, h.ctx);
  const content = await readFile(state, "utf8");
  assert.equal(h.wasAborted(), true);
  assert.equal(content, "# Existing handoff\nkeep this\n");
});

test("guard fails closed when handoff file is unavailable", async () => {
  const cwd = await tempDir(join(tmpdir(), "context-guard-"));
  const h = harness(usage(240000), cwd);
  await h.handlers.get("before_provider_request")({ payload: {} }, h.ctx);
  assert.equal(h.wasAborted(), true);
  assert.match(h.notifications.at(-1).message, /HARD STOP.*abort BEST-EFFORT before transport/);
});

test("automatic threshold and overflow compaction cancel below guard, unknown usage, and overflow", async () => {
  const cwd = await tempDir(join(tmpdir(), "context-guard-"));
  for (const contextUsage of [usage(1000), usage(null), undefined]) {
    const h = harness(contextUsage, cwd);
    assert.deepEqual(await h.handlers.get("session_before_compact")({ reason: "threshold", signal: new AbortController().signal }, h.ctx), { cancel: true });
    assert.deepEqual(await h.handlers.get("session_before_compact")({ reason: "overflow", signal: new AbortController().signal }, h.ctx), { cancel: true });
  }
});

test("automatic compaction opt-out allows threshold and overflow", async () => {
  const cwd = await tempDir(join(tmpdir(), "context-guard-"));
  const h = harness(usage(1000), cwd, { PI_CONTEXT_GUARD_ALLOW_COMPACTION: "1" });
  assert.equal(await h.handlers.get("session_before_compact")({ reason: "threshold", signal: new AbortController().signal }, h.ctx), undefined);
  assert.equal(await h.handlers.get("session_before_compact")({ reason: "overflow", signal: new AbortController().signal }, h.ctx), undefined);
  h.restoreEnvironment();
});

test("manual compaction remains allowed without opening a later normal request", async () => {
  const cwd = await tempDir(join(tmpdir(), "context-guard-"));
  const h = harness(usage(239360), cwd);
  const signal = new AbortController().signal;
  assert.equal(h.ctx.signal, undefined);
  assert.equal(await h.handlers.get("session_before_compact")({ reason: "manual", signal }, h.ctx), undefined);
  await h.handlers.get("before_provider_request")({ payload: {} }, h.ctx);
  assert.equal(h.wasAborted(), false);
  await h.handlers.get("session_compact_failed")({ reason: "manual" }, h.ctx);
  await h.handlers.get("before_provider_request")({ payload: {} }, h.ctx);
  assert.equal(h.wasAborted(), true);

  h.resetAbort();
  assert.equal(await h.handlers.get("session_before_compact")({ reason: "manual", signal }, h.ctx), undefined);
  await h.handlers.get("before_provider_request")({ payload: {} }, h.ctx);
  assert.equal(h.wasAborted(), false);
  await h.handlers.get("session_compact")({ reason: "manual" }, h.ctx);
  await h.handlers.get("before_provider_request")({ payload: {} }, h.ctx);
  assert.equal(h.wasAborted(), true);
});

test("session replacement resets warning and guard state", async () => {
  const cwd = await tempDir(join(tmpdir(), "context-guard-"));
  const h = harness(usage(160000), cwd, { model: { provider: "anthropic", id: "claude-3" } });
  await h.handlers.get("turn_start")({}, h.ctx);
  await h.handlers.get("session_start")({ reason: "resume" }, h.ctx);
  await h.handlers.get("turn_start")({}, h.ctx);
  assert.equal(h.notifications.filter((n) => n.type === "warning" && /Context guard warning:/.test(n.message)).length, 2);
});

const checkpointText = (task) => `# Checkpoint\n## Task\n${task}\n## Vincoli\nKeep data\n## Stato\nIn progress\n## Verifica\nTests pending\n## Prossimo step\nRun tests\n`;

test("parallel sessions isolate checkpoint paths, read caches, logs and locks", async () => {
  const cwd = await tempDir(join(tmpdir(), "context-guard-isolation-"));
  const file = join(cwd, "source.txt");
  await writeFile(file, "source\n");
  const instances = [harness(usage(1), cwd), harness(usage(1), cwd)];
  const task = "isolated task";
  for (const h of instances) h.ctx.sessionManager.getBranch = () => [{ type: "message", message: { role: "user", content: task } }];
  await Promise.all(instances.map((h) => h.commands.get("checkpoint").handler(checkpointText(task), h.ctx)));
  for (const h of instances) await h.commands.get("context-guard").handler([], h.ctx);
  const paths = instances.map((h) => {
    const message = h.notifications.at(-1).message;
    const match = message.match(/ID ([^;]+); state ([^;]+); lock ([^;]+); logs ([^ ]+)\. FIFO excluded/);
    assert.ok(match, message);
    return match.slice(1);
  });
  for (let i = 0; i < 4; i++) assert.notEqual(paths[0][i], paths[1][i]);
  for (const path of paths) assert.equal(await readFile(join(cwd, path[1]), "utf8"), checkpointText(task));
  const event = { toolName: "read", toolCallId: "read-1", input: { path: file }, content: [{ type: "text", text: "source\n" }], isError: false };
  assert.equal(await instances[0].handlers.get("tool_result")(event, instances[0].ctx), undefined);
  assert.equal(await instances[1].handlers.get("tool_result")(event, instances[1].ctx), undefined);
});

test("state directory override writes checkpoint and lock only under its private base", async () => {
  const parent = await tempDir(join(tmpdir(), "context-guard-state-"));
  const cwd = join(parent, "project");
  const base = join(parent, "external-state");
  await mkdir(cwd);
  const h = harness(usage(1), cwd, { CTX_GUARD_STATE_DIR: base });
  const task = "override checkpoint";
  h.ctx.sessionManager.getBranch = () => [{ type: "message", message: { role: "user", content: task } }];
  await h.commands.get("checkpoint").handler(checkpointText(task), h.ctx);
  assert.ok(h.notifications.at(-1).message.includes(`Checkpoint saved: ${join(base, "state", "sessions")}`));
  const report = h.commands.get("context-guard");
  await report.handler([], h.ctx);
  assert.ok(h.notifications.at(-1).message.includes(`state ${join(base, "state", "sessions")}`));
  assert.match(h.notifications.at(-1).message, /protection state dir override/);
  await assert.rejects(readdir(join(cwd, ".pi")), { code: "ENOENT" });
  await assert.rejects(readFile(join(cwd, ".pi")), { code: "ENOENT" });
  await assert.rejects(readFile(join(cwd, ".pi", "state", "sessions")), { code: "ENOENT" });
  const stateFiles = await readdir(join(base, "state", "sessions"));
  assert.equal(stateFiles.length, 1);
  assert.match(stateFiles[0], /^[a-f0-9]{20}-[a-f0-9-]+\.md$/);
});

test("FIFO boundary survives restart and does not restore old context", async (t) => {
  const cwd = await tempDir(join(tmpdir(), "context-guard-restart-"));
  t.after(() => rm(cwd, { recursive: true, force: true }));
  const previous = harness(usage(240000), cwd);
  const messages = [{ role: "system", content: "system" }, { role: "user", content: "x".repeat(190000) }, { role: "user", content: "Restart task" }];
  const result = await previous.handlers.get("context_with_system")({ messages }, previous.ctx);
  assert.deepEqual(result.messages, [messages[0], messages[2]]);
  assert.equal(previous.entries.length, 1);
  const restarted = harness(usage(100), cwd);
  restarted.entries.push(...previous.entries);
  await restarted.handlers.get("session_start")({ reason: "resume" }, restarted.ctx);
  const afterRestart = await restarted.handlers.get("context_with_system")({ messages }, restarted.ctx);
  assert.deepEqual(afterRestart.messages, result.messages);
  assert.equal(restarted.entries.length, 1);
  await restarted.handlers.get("before_provider_request")({}, restarted.ctx);
  assert.equal(restarted.wasAborted(), false);
});

test("FIFO reports Pi session write errors without advancing its boundary", async (t) => {
  const cwd = await tempDir(join(tmpdir(), "context-guard-session-eacces-"));
  t.after(() => rm(cwd, { recursive: true, force: true }));
  const h = harness(usage(200000), cwd);
  h.ctx.sessionManager.getSessionFile = () => join(cwd, ".pi", "state", "pi-sessions", "session.jsonl");
  h.setAppendEntry(() => { throw Object.assign(new Error("permission denied"), { code: "EACCES" }); });
  const messages = [{ role: "system", content: "system" }, { role: "user", content: "x".repeat(190000) }, { role: "user", content: "Current task" }];
  assert.equal(await h.handlers.get("context_with_system")({ messages }, h.ctx), undefined);
  assert.equal(h.entries.length, 0);
  await h.handlers.get("before_provider_request")({}, h.ctx);
  assert.equal(h.wasAborted(), true);
  assert.match(h.notifications.at(-1).message, /UNKNOWN: FIFO boundary could not be saved to the Pi session \(EACCES\)/);
  await h.commands.get("context-guard").handler("", h.ctx);
  assert.ok(h.notifications.at(-1).message.includes(`Pi session file ${h.ctx.sessionManager.getSessionFile()}`));
});

test("coding aliases use one million window and 200k cliff cap", async () => {
  const cwd = await tempDir(join(tmpdir(), "context-guard-alias-"));
  for (const id of ["coding-200k", "coding-fallback-200k"]) {
    const h = harness(usage(176000, 1000000), cwd, { model: { provider: "example", id, contextWindow: 1000000 } });
    await h.commands.get("context-guard").handler([], h.ctx);
    assert.match(h.notifications.at(-1).message, /priceCliffCap 200[.,]000, effectiveLimit 200000/);
    await h.handlers.get("before_provider_request")({}, h.ctx);
    assert.equal(h.wasAborted(), true);
  }
});

test("FIFO keeps sliding forward as the conversation grows and never splits tool pairs", async (t) => {
  const cwd = await tempDir(join(tmpdir(), "context-guard-slide-"));
  t.after(() => rm(cwd, { recursive: true, force: true }));
  const h = harness(usage(1), cwd);
  const text = (role, label, size = 300000) => ({ role, content: `${label}${"x".repeat(size)}`, timestamp: label.length });
  const call = { role: "assistant", content: [{ type: "toolCall", id: "c1", name: "read", arguments: {} }], timestamp: 1 };
  const result = { role: "toolResult", toolCallId: "c1", content: [{ type: "text", text: "r".repeat(300000) }], timestamp: 2 };
  const system = { role: "system", content: "system", timestamp: 0 };
  const first = [system, text("user", "u1"), call, result, text("assistant", "a1"), text("user", "u2"), text("assistant", "a2"), text("user", "u3", 10)];
  const one = await h.handlers.get("context_with_system")({ messages: first }, h.ctx);
  assert.equal(one.messages[0], system);
  assert.ok(!one.messages.includes(call) && !one.messages.includes(result), "tool pair is removed together");
  assert.equal(one.messages.at(-1), first.at(-1));
  assert.ok(h.entries.length >= 1);
  const second = [...first, text("assistant", "a3"), text("user", "u4", 10)];
  const two = await h.handlers.get("context_with_system")({ messages: second }, h.ctx);
  assert.equal(two.messages[0], system);
  assert.ok(!two.messages.includes(first[1]), "already removed messages stay removed");
  assert.equal(two.messages.at(-1), second.at(-1));
  assert.ok(two.messages.length <= one.messages.length + 1 || !two.messages.includes(first[5]), "oldest remaining messages leave first");
  await h.handlers.get("before_provider_request")({}, h.ctx);
  assert.equal(h.wasAborted(), false);
});

test("FIFO preserves current task and tool pairs without requiring a checkpoint", async (t) => {
  const cwd = await tempDir(join(tmpdir(), "context-guard-projection-"));
  t.after(() => rm(cwd, { recursive: true, force: true }));
  const h = harness(usage(240000), cwd);
  const task = "Implement the exact task";
  h.ctx.sessionManager.getBranch = () => [{ type: "message", message: { role: "user", content: task } }, ...h.entries];
  const messages = [{ role: "system", content: "system" }, { role: "user", content: "x".repeat(190000) }, { role: "user", content: task }, { role: "assistant", content: [{ type: "toolCall", id: "call-1", name: "read", arguments: { path: "a" } }] }, { role: "toolResult", toolCallId: "call-1", content: [{ type: "text", text: "result" }] }];
  await h.commands.get("checkpoint").handler(checkpointText("wrong task"), h.ctx);
  assert.match(h.notifications.at(-1).message, /task anchor cannot be verified/);
  await h.commands.get("checkpoint").handler(checkpointText(task).replace("Keep data", ""), h.ctx);
  assert.match(h.notifications.at(-1).message, /nonempty sections/);
  const result = await h.handlers.get("context_with_system")({ messages }, h.ctx);
  assert.deepEqual(result.messages, [messages[0], ...messages.slice(2)]);
  await h.handlers.get("before_provider_request")({}, h.ctx);
  assert.equal(h.wasAborted(), false);
  await h.commands.get("checkpoint").handler(checkpointText(task), h.ctx);
  assert.match(h.notifications.at(-1).message, /Checkpoint saved/);
});

test("checkpoint cache clear is counted as invalidated in /context-guard", async () => {
  const cwd = await tempDir(join(tmpdir(), "context-guard-invalidated-"));
  const file = join(cwd, "read-me.txt");
  await writeFile(file, "first line\nsecond line\n", "utf8");
  const h = harness(usage(1000), cwd);
  const task = "Count invalidated reads";
  h.ctx.sessionManager.getBranch = () => [{ type: "message", message: { role: "user", content: task } }];
  const cache = () => {
    const message = h.notifications.at(-1).message;
    return { entries: Number(/"cacheEntries":(\d+)/.exec(message)?.[1]), invalidated: Number(/"invalidated":(\d+)/.exec(message)?.[1]) };
  };
  await h.handlers.get("tool_result")({ toolName: "read", toolCallId: "read-1", input: { path: file }, content: [{ type: "text", text: "first line\nsecond line\n" }], isError: false }, h.ctx);
  await h.commands.get("context-guard").handler("", h.ctx);
  assert.deepEqual(cache(), { entries: 1, invalidated: 0 });
  await h.commands.get("checkpoint").handler(checkpointText(task), h.ctx);
  assert.match(h.notifications.at(-1).message, /read cache cleared/);
  await h.commands.get("context-guard").handler("", h.ctx);
  assert.deepEqual(cache(), { entries: 0, invalidated: 1 });
});

test("image and media requests use a flat token estimate and do not abort", async () => {
  const cwd = await tempDir(join(tmpdir(), "context-guard-media-"));
  for (const type of ["image", "audio", "video"]) {
    const h = harness(usage(1), cwd);
    await h.handlers.get("context_with_system")({ messages: [{ role: "system", content: "system" }, { role: "user", content: [{ type, data: "abc" }] }] }, h.ctx);
    await h.handlers.get("before_provider_request")({}, h.ctx);
    assert.equal(h.wasAborted(), false, type);
  }
});

test("unknown canonical usage after /compact does not block a small request", async (t) => {
  const cwd = await tempDir(join(tmpdir(), "context-guard-post-compact-"));
  t.after(() => rm(cwd, { recursive: true, force: true }));
  const h = harness(usage(null), cwd);
  assert.equal(await h.handlers.get("context_with_system")({ messages: [{ role: "system", content: "s" }, { role: "user", content: "hi" }] }, h.ctx), undefined);
  await h.handlers.get("before_provider_request")({}, h.ctx);
  assert.equal(h.wasAborted(), false);
});

test("FIFO removes oldest groups and hard stop protects an oversized current request", async (t) => {
  const cwd = await tempDir(join(tmpdir(), "context-guard-soft-reset-"));
  t.after(() => rm(cwd, { recursive: true, force: true }));
  const h = harness(usage(1), cwd);
  const messages = [{ role: "system", content: "system" }, { role: "user", content: "x".repeat(740000) }, { role: "user", content: "Exact task" }, { role: "assistant", content: [{ type: "toolCall", id: "call", name: "read", arguments: {} }] }, { role: "toolResult", toolCallId: "call", content: [{ type: "text", text: "result" }] }];
  const result = await h.handlers.get("context_with_system")({ messages }, h.ctx);
  assert.deepEqual(result.messages, [messages[0], ...messages.slice(2)]);
  assert.match(h.notifications.at(-1).message, /FIFO excluded 1 old messages/);
  await h.handlers.get("before_provider_request")({}, h.ctx);
  assert.equal(h.wasAborted(), false);

  const big = harness(usage(1), cwd);
  const oversized = [{ role: "system", content: "system" }, { role: "user", content: "x".repeat(958000) }];
  assert.equal(await big.handlers.get("context_with_system")({ messages: oversized }, big.ctx), undefined);
  await big.handlers.get("before_provider_request")({}, big.ctx);
  assert.equal(big.wasAborted(), true);
  assert.match(big.notifications.at(-1).message, /HARD STOP/);
});

test("byte estimate uses token units and checkpoint never projects unattested context", async (t) => {
  const cwd = await tempDir(join(tmpdir(), "context-guard-units-"));
  t.after(() => rm(cwd, { recursive: true, force: true }));
  const h = harness(usage(9051, 32768), cwd, { model: { provider: "unknown", id: "model", contextWindow: 32768 } });
  const task = "Read the file";
  h.ctx.sessionManager.getBranch = () => [{ type: "message", message: { role: "user", content: task } }];
  const messages = [{ role: "system", content: "x".repeat(37000) }, { role: "user", content: task }];
  const original = structuredClone(messages);
  assert.equal(await h.handlers.get("context_with_system")({ messages }, h.ctx), undefined);
  await h.handlers.get("before_provider_request")({}, h.ctx);
  assert.equal(h.wasAborted(), false);
  await h.commands.get("checkpoint").handler(checkpointText(task), h.ctx);
  assert.match(h.notifications.at(-1).message, /Checkpoint saved/);
  assert.equal(await h.handlers.get("context_with_system")({ messages }, h.ctx), undefined);
  assert.deepEqual(messages, original);
  await h.commands.get("context-guard").handler("", h.ctx);
  assert.match(h.notifications.at(-1).message, /FIFO not needed/);
  assert.match(h.notifications.at(-1).message, /Hooks\/projections\/checkpoints\/aborts 2\/0\/1\/0/);
  assert.match(h.notifications.at(-1).message, /"invalidated":0/);
  h.setUsage(usage(28835, 32768));
  await h.handlers.get("before_provider_request")({}, h.ctx);
  assert.equal(h.wasAborted(), true);
});

test("/context-guard off bypasses hooks, on restores them, state is per session", async () => {
  const cwd = await tempDir(join(tmpdir(), "context-guard-"));
  const h = harness(usage(250000), cwd, { model: { provider: "openai", id: "gpt-4o" } });
  const messages = [{ role: "system", content: "s" }];
  await h.handlers.get("context_with_system")({ messages }, h.ctx);
  await h.handlers.get("before_provider_request")({}, h.ctx);
  assert.equal(h.wasAborted(), true);
  h.resetAbort();
  await h.commands.get("context-guard").handler("off", h.ctx);
  assert.match(h.notifications.at(-1).message, /DISABLED/);
  await h.handlers.get("before_provider_request")({}, h.ctx);
  assert.equal(h.wasAborted(), false);
  await h.commands.get("context-guard").handler("", h.ctx);
  assert.match(h.notifications.at(-1).message, /enabled false/);
  await h.commands.get("context-guard").handler("on", h.ctx);
  await h.handlers.get("before_provider_request")({}, h.ctx);
  assert.equal(h.wasAborted(), true);
  await h.commands.get("context-guard").handler("", h.ctx);
  assert.match(h.notifications.at(-1).message, /enabled true/);
});

test("/context-guard cap overrides limit, recalculates thresholds, auto restores", async () => {
  const cwd = await tempDir(join(tmpdir(), "context-guard-"));
  const h = harness(usage(10000), cwd, { model: { provider: "openai", id: "gpt-4o" } });
  const cmd = h.commands.get("context-guard").handler;
  await cmd("cap 100000", h.ctx);
  let msg = h.notifications.at(-1).message;
  assert.match(msg, /capOverride 100000/);
  assert.match(msg, /effectiveLimit 100000 /);
  assert.match(msg, /softReset 50[.,]000, warn 75[.,]000, hardStop 88[.,]000/);
  await cmd("cap auto", h.ctx);
  msg = h.notifications.at(-1).message;
  assert.match(msg, /capOverride auto/);
  assert.match(msg, /effectiveLimit 272000 /);
  const before = h.notifications.length;
  await cmd("cap abc", h.ctx);
  await cmd("cap", h.ctx);
  await cmd("bogus", h.ctx);
  assert.equal(h.notifications.length, before + 3);
  assert.ok(h.notifications.slice(before).every((n) => n.type === "error" && /Usage/.test(n.message)));
  await cmd("cap 100000", h.ctx);
  h.setUsage(usage(90000));
  await h.handlers.get("context_with_system")({ messages: [{ role: "system", content: "s" }] }, h.ctx);
  await h.handlers.get("before_provider_request")({}, h.ctx);
  assert.equal(h.wasAborted(), true);
});


test("cap auto clears a prior hard stop and restores automatic thresholds", async (t) => {
  const cwd = await tempDir(join(tmpdir(), "context-guard-cap-recovery-"));
  t.after(() => rm(cwd, { recursive: true, force: true }));
  const h = harness(usage(90000), cwd);
  const command = h.commands.get("context-guard").handler;
  const event = { messages: [{ role: "system", content: "small request" }] };
  await command("cap 100000", h.ctx);
  assert.match(h.notifications.at(-1).message, /softReset 50[.,]000, warn 75[.,]000, hardStop 88[.,]000/);
  await h.handlers.get("context_with_system")(event, h.ctx);
  await h.handlers.get("before_provider_request")({}, h.ctx);
  assert.equal(h.wasAborted(), true);
  assert.match(h.notifications.at(-1).message, /HARD STOP/);
  h.resetAbort(); // The harness models a fresh request, not cancellation of the previous one.
  await command("cap auto", h.ctx);
  assert.match(h.notifications.at(-1).message, /capOverride auto/);
  assert.match(h.notifications.at(-1).message, /softReset 136[.,]000, warn 204[.,]000, hardStop 239[.,]360/);
  await h.handlers.get("context_with_system")(event, h.ctx);
  await h.handlers.get("before_provider_request")({}, h.ctx);
  assert.equal(h.wasAborted(), false);
});

test("external state isolates checkpoint and spill from a Git cwd", async (t) => {
  const cwd = await tempDir(join(tmpdir(), "context-guard-repo-"));
  t.after(() => rm(cwd, { recursive: true, force: true }));
  await promisify(execFileCallback)("git", ["init", "--quiet", cwd]);
  const base = await tempDir(join(tmpdir(), "context-guard-silasilti-"));
  t.after(() => rm(base, { recursive: true, force: true }));
  const exclude = join(cwd, ".git", "info", "exclude");
  const originalExclude = await readFile(exclude);
  for (const name of ["state", "logs"]) await assert.rejects(lstat(join(cwd, ".pi", name)), { code: "ENOENT" });
  const h = harness(usage(1), cwd, { CTX_GUARD_STATE_DIR: base });
  const task = "Isolated target checkpoint";
  h.ctx.sessionManager.getBranch = () => [{ type: "message", message: { role: "user", content: task } }];
  await h.handlers.get("session_start")({}, h.ctx);
  await h.commands.get("checkpoint").handler(checkpointText(task), h.ctx);
  assert.match(h.notifications.at(-1).message, /Checkpoint saved/);
  const text = "isolated output\n".repeat(200);
  const patch = await h.handlers.get("tool_result")({ toolName: "bash", toolCallId: "spill", input: { command: "example" }, content: [{ type: "text", text }], isError: false }, h.ctx);
  const spill = patch?.details?.contextSessionTools?.outputCap?.spill;
  assert.ok(spill);
  assert.equal(await readFile(spill, "utf8"), text);
  await h.commands.get("context-guard").handler("", h.ctx);
  const report = h.notifications.at(-1).message;
  const paths = /; state ([^;]+); lock ([^;]+); logs (.+?)\. FIFO excluded/.exec(report);
  assert.ok(paths, report);
  for (const path of [...paths.slice(1), spill]) {
    const rel = relative(base, path);
    assert.ok(rel && rel !== ".." && !rel.startsWith(".." + sep) && !isAbsolute(rel), path);
  }
  assert.equal(await readFile(paths[1], "utf8"), checkpointText(task));
  await assert.rejects(lstat(paths[2]), { code: "ENOENT" });
  assert.deepEqual(await readFile(exclude), originalExclude);
  for (const name of ["state", "logs"]) await assert.rejects(lstat(join(cwd, ".pi", name)), { code: "ENOENT" });
});

test("FIFO cuts below softReset so the boundary stays put on following turns", async (t) => {
  const cwd = await mkdtemp(join(tmpdir(), "guard-hysteresis-"));
  const h = harness(usage(1, 32000), cwd, { model: { provider: "unknown", id: "m", contextWindow: 32000 } });
  t.after(async () => { h.restoreEnvironment(); await rm(cwd, { recursive: true, force: true }); });
  const messages = [{ role: "system", content: "s", timestamp: 0 }];
  let id = 0;
  const add = () => messages.push({ role: "user", content: `${++id} ${"x".repeat(4000)}`, timestamp: id });
  const run = () => h.handlers.get("context_with_system")({ messages }, h.ctx);
  while (id < 17) add();
  const first = await run();
  assert.ok(first, "expected a cut above softReset (16000)");
  assert.ok(Buffer.byteLength(JSON.stringify(first.messages)) / 4 < 16000 * 0.7);
  add();
  const second = await run();
  assert.equal(second.messages[1], first.messages[1]);
  assert.equal(h.entries.length, 1);
});
