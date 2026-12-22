import test, { afterEach } from "node:test";
import assert from "node:assert/strict";
import { execFile as execFileCallback } from "node:child_process";
import { constants as fsConstants } from "node:fs";
import { lstat, mkdtemp, mkdir, readFile, realpath, rm, stat, symlink, writeFile } from "node:fs/promises";
import { promisify } from "node:util";
import { join, sep } from "node:path";
import { tmpdir } from "node:os";
import { installSessionTools } from "../.pi/extensions/context-session-tools.mjs";

const execFile = promisify(execFileCallback);
const ENV_NAMES = ["CTX_GUARD_MAX_TOOL_LINES", "CTX_GUARD_MAX_TOOL_BYTES", "CTX_GUARD_STATE_DIR"];
// Tests must not inherit host configuration, e.g. the Pi wrapper's CTX_GUARD_STATE_DIR.
for (const name of ENV_NAMES) delete process.env[name];
const temporaryDirectories = new Set();

afterEach(async () => {
  for (const name of ENV_NAMES) delete process.env[name];
  await Promise.all([...temporaryDirectories].map((path) => rm(path, { recursive: true, force: true })));
  temporaryDirectories.clear();
});

async function temporaryDirectory(prefix = "context-session-tools-") {
  const path = await realpath(await mkdtemp(join(tmpdir(), prefix)));
  temporaryDirectories.add(path);
  return path;
}

function setLimits({ lines, bytes } = {}) {
  if (lines === undefined) delete process.env.CTX_GUARD_MAX_TOOL_LINES;
  else process.env.CTX_GUARD_MAX_TOOL_LINES = String(lines);
  if (bytes === undefined) delete process.env.CTX_GUARD_MAX_TOOL_BYTES;
  else process.env.CTX_GUARD_MAX_TOOL_BYTES = String(bytes);
}

function setStateDirectory(value) {
  if (value === undefined) delete process.env.CTX_GUARD_STATE_DIR;
  else process.env.CTX_GUARD_STATE_DIR = value;
}

function harness(cwd, sessionId = "same-session-id") {
  const handlers = new Map();
  const notifications = [];
  const branch = [];
  const manager = { getSessionId: () => sessionId, getBranch: () => branch };
  const pi = { on: (name, handler) => handlers.set(name, handler) };
  const ctx = {
    cwd,
    sessionManager: manager,
    ui: { notify: (message, level) => notifications.push({ message, level }) },
  };
  const tools = installSessionTools(pi);
  return {
    handlers,
    notifications,
    branch,
    ctx,
    tools,
    setSessionId(value) { sessionId = value; },
    async result(event) {
      const patch = await handlers.get("tool_result")(event, ctx);
      const saved = { ...event, ...patch };
      branch.push({ type: "message", id: `result-${event.toolCallId}`, parentId: null, timestamp: new Date().toISOString(), message: {
        role: "toolResult",
        toolName: event.toolName,
        toolCallId: event.toolCallId,
        content: saved.content,
        details: saved.details,
        isError: saved.isError,
      } });
      return patch;
    },
  };
}

function toolEvent(overrides = {}) {
  return {
    toolName: "bash",
    toolCallId: "call-1",
    input: { command: "echo output" },
    content: [{ type: "text", text: "small output" }],
    details: { source: "test" },
    isError: false,
    ...overrides,
  };
}

function readEvent(path, overrides = {}) {
  return toolEvent({
    toolName: "read",
    toolCallId: "read-1",
    input: { path },
    content: [{ type: "text", text: "first line\nsecond line\n" }],
    details: undefined,
    ...overrides,
  });
}

test("same filesystem session ID in two Pi instances yields isolated session paths and read caches", async () => {
  setLimits({ lines: 20, bytes: 1024 });
  const cwd = await temporaryDirectory();
  const file = join(cwd, "source.txt");
  await writeFile(file, "first line\nsecond line\n", "utf8");
  const first = harness(cwd);
  const second = harness(cwd);
  const firstSession = first.tools.session(first.ctx);
  const sameFirstSession = first.tools.session(first.ctx);
  const secondSession = second.tools.session(second.ctx);

  assert.strictEqual(firstSession, sameFirstSession);
  assert.notEqual(firstSession.id, secondSession.id);
  assert.notEqual(firstSession.statePath, secondSession.statePath);
  assert.notEqual(firstSession.lockPath, secondSession.lockPath);
  assert.notEqual(firstSession.logDir, secondSession.logDir);
  assert.match(firstSession.id, /^[a-f0-9]{20}-[a-f0-9-]+$/);
  assert.equal(firstSession.statePath, `.pi/state/sessions/${firstSession.id}.md`);
  assert.equal(firstSession.lockPath, `.pi/state/sessions/${firstSession.id}.lock`);
  assert.equal(firstSession.logDir, `.pi/logs/${firstSession.id}/`);

  await first.result(readEvent(file));
  const secondPatch = await second.result(readEvent(file));
  assert.equal(secondPatch, undefined, "the second runtime must not inherit the first runtime's read cache");
});

test("state directory override writes spills only to the private base and leaves Git excludes untouched", async () => {
  setLimits({ lines: 6, bytes: 900 });
  const parent = await temporaryDirectory();
  const cwd = join(parent, "project");
  const base = join(parent, "external-state");
  await mkdir(cwd);
  await execFile("git", ["init", "--quiet", cwd]);
  const exclude = join(cwd, ".git", "info", "exclude");
  const originalExclude = "# keep this unchanged\n";
  await writeFile(exclude, originalExclude, "utf8");
  setStateDirectory(base);
  const instance = harness(cwd);
  const text = "override spill\n".repeat(100);
  const patch = await instance.result(toolEvent({ content: [{ type: "text", text }] }));

  assert.ok(patch);
  const report = instance.tools.report(instance.ctx);
  const session = instance.tools.session(instance.ctx);
  const spill = patch.details.contextSessionTools.outputCap.spill;
  assert.equal(await readFile(spill, "utf8"), text);
  assert.equal(await readFile(exclude, "utf8"), originalExclude);
  await assert.rejects(lstat(join(cwd, ".pi")), { code: "ENOENT" });
  assert.match(report.gitProtection, /state dir override/);
  assert.equal(report.statePath, join(base, "state", "sessions", `${session.id}.md`));
  assert.equal(report.lockPath, join(base, "state", "sessions", `${session.id}.lock`));
  assert.equal(report.logDir, `${join(base, "logs", session.id)}${sep}`);
});

test("oversized text spills losslessly with private unique files and bounded head/tail result", async () => {
  setLimits({ lines: 6, bytes: 900 });
  const cwd = await temporaryDirectory();
  const instance = harness(cwd);
  const text = `HEAD ${"alpha ".repeat(150)}\n${Array.from({ length: 60 }, (_, index) => `line ${index} ${index === 30 ? "ERROR key failure" : "body"}`).join("\n")}\nTAIL ${"omega ".repeat(100)}`;
  const event = toolEvent({ content: [{ type: "text", text }], details: { existing: true } });
  const patch = await instance.result(event);

  assert.ok(patch);
  const capped = patch.content[0].text;
  assert.ok(capped.includes("HEAD"));
  assert.ok(capped.includes("TAIL"));
  assert.ok(capped.includes("full output:"));
  assert.ok(capped.includes("ERROR key failure"));
  assert.ok(capped.split("\n").length <= 6);
  assert.ok(Buffer.byteLength(capped, "utf8") <= 900);
  assert.equal(patch.details.existing, true);
  assert.equal(patch.details.contextSessionTools.outputCap.totalBytes, Buffer.byteLength(text, "utf8"));
  assert.equal(patch.details.contextSessionTools.outputCap.totalLines, text.split("\n").length);
  const spillPath = join(cwd, patch.details.contextSessionTools.outputCap.spill);
  assert.equal(await readFile(spillPath, "utf8"), text);
  const info = await stat(spillPath);
  if (process.platform !== "win32") assert.equal(info.mode & 0o077, 0, "spill file must be private");
  assert.equal((await lstat(spillPath)).isSymbolicLink(), false);
  const report = instance.tools.report(instance.ctx);
  assert.equal(report.outputCap.spills, 1);
  assert.equal(report.outputCap.bytesSpilled, Buffer.byteLength(text, "utf8"));
  assert.match(report.gitProtection, /not a Git repository.*unprotected/);
  assert.ok(instance.notifications.some((notification) => /unprotected/.test(notification.message)));
});

test("tight output budgets preserve both ends and include errors when line limits allow", async () => {
  setLimits({ lines: 5, bytes: 360 });
  const cwd = await temporaryDirectory();
  const instance = harness(cwd);
  const text = ["HEAD " + "α".repeat(180), ...Array.from({ length: 40 }, (_, index) => `ERROR ${index} ${"詳細".repeat(30)}`), "TAIL " + "🙂".repeat(180)].join("\n");
  const patch = await instance.result(toolEvent({ content: [{ type: "text", text }] }));

  assert.ok(patch);
  const excerpt = patch.content[0].text;
  assert.ok(excerpt.includes("HEAD"));
  assert.ok(excerpt.includes("TAIL"));
  assert.ok(excerpt.includes("ERROR 0"));
  assert.ok(excerpt.split("\n").length <= 5);
  assert.ok(Buffer.byteLength(excerpt, "utf8") <= 360);
  assert.equal(await readFile(join(cwd, patch.details.contextSessionTools.outputCap.spill), "utf8"), text);
  assert.equal(instance.tools.report(instance.ctx).outputCap.spillErrors, 0);
});

test("incompatible output budgets preserve original result without truncating or spilling", async () => {
  setLimits({ lines: 1, bytes: 1 });
  const cwd = await temporaryDirectory();
  const instance = harness(cwd);
  const event = toolEvent({ content: [{ type: "text", text: "important output\n".repeat(20) }], isError: true });

  const patch = await instance.result(event);

  assert.equal(patch, undefined);
  assert.equal(event.content[0].text, "important output\n".repeat(20));
  assert.equal(event.isError, true);
  assert.equal(instance.tools.report(instance.ctx).outputCap.spillErrors, 1);
  assert.ok(instance.notifications.some((notification) => /cannot fit a safe spill pointer/.test(notification.message)));
  await assert.rejects(lstat(join(cwd, ".pi")), { code: "ENOENT" });
});

test("failed spill leaves original result unchanged and reports the failure", async () => {
  setLimits({ lines: 4, bytes: 500 });
  const cwd = await temporaryDirectory();
  await writeFile(join(cwd, ".pi"), "not a directory", "utf8");
  const instance = harness(cwd);
  const event = toolEvent({
    content: [{ type: "text", text: "0123456789\n".repeat(100) }],
    details: { keep: true },
    isError: true,
  });
  const patch = await instance.result(event);

  assert.equal(patch, undefined);
  assert.equal(event.content[0].text, "0123456789\n".repeat(100));
  assert.deepEqual(event.details, { keep: true });
  assert.equal(event.isError, true);
  assert.ok(instance.notifications.some((notification) => notification.level === "error" && /could not save/.test(notification.message)));
  assert.equal(instance.tools.report(instance.ctx).outputCap.spillErrors, 1);
});

test("Unicode byte cap, image preservation, error flag, usage and metadata survive spill replacement", async () => {
  setLimits({ lines: 4, bytes: 520 });
  const cwd = await temporaryDirectory();
  const instance = harness(cwd);
  const unicode = `前置 ${"界🙂漢字 ".repeat(120)}\n${"中間の行\n".repeat(80)}\n末尾 ${"🙂最後 ".repeat(60)}`;
  const image = { type: "image", data: "aGVsbG8=", mimeType: "image/png", alt: "kept-image" };
  const event = toolEvent({
    content: [{ type: "text", text: unicode, marker: "first-meta" }, image, { type: "text", text: "extra text", marker: "second-meta" }],
    details: { original: "details" },
    isError: true,
    usage: { input: 5, output: 9 },
  });
  const patch = await instance.result(event);

  assert.ok(patch);
  assert.ok(Buffer.byteLength(patch.content[0].text, "utf8") <= 520);
  assert.ok(patch.content[0].text.split("\n").length <= 4);
  assert.deepEqual(patch.content[1], image);
  assert.deepEqual(patch.usage, event.usage);
  assert.equal(patch.isError, true);
  assert.equal(patch.content[0].marker, "first-meta");
  assert.equal(patch.content[2].marker, "second-meta");
  assert.equal(patch.content[2].text, "");
  const payload = JSON.parse(await readFile(join(cwd, patch.details.contextSessionTools.outputCap.spill), "utf8"));
  assert.deepEqual(payload, [unicode, "extra text"]);
  assert.equal(patch.details.contextSessionTools.outputCap.format, "json-text-blocks");
});

test("read cache only stubs unchanged complete successful reads and honors range and reset", async () => {
  setLimits({ lines: 20, bytes: 1024 });
  const cwd = await temporaryDirectory();
  const file = join(cwd, "source.txt");
  await writeFile(file, "first line\nsecond line\n", "utf8");
  const instance = harness(cwd);

  assert.equal(await instance.result(readEvent(file, { toolCallId: "read-one" })), undefined);
  const repeated = await instance.result(readEvent(file, { toolCallId: "read-two" }));
  assert.match(repeated.content[0].text, /unchanged complete read/);
  assert.equal(instance.tools.report(instance.ctx).rereadStub.stubs, 1);

  const range = readEvent(file, { toolCallId: "read-range", input: { path: file, offset: 2 } });
  assert.equal(await instance.result(range), undefined, "a ranged read is not stubbed");

  await writeFile(file, "changed line\nsecond line\n", "utf8");
  const changedText = "changed line\nsecond line\n";
  const changed = await instance.result(readEvent(file, { toolCallId: "read-changed", content: [{ type: "text", text: changedText }] }));
  assert.equal(changed, undefined, "a changed file is read and cached again, not stubbed");
  const repeatedChanged = await instance.result(readEvent(file, { toolCallId: "read-changed-again", content: [{ type: "text", text: changedText }] }));
  assert.match(repeatedChanged.content[0].text, /unchanged complete read/);

  instance.tools.resetReads(instance.ctx);
  assert.equal(instance.tools.report(instance.ctx).rereadStub.cacheEntries, 0);
  const afterReset = await instance.result(readEvent(file, { toolCallId: "read-after-reset", content: [{ type: "text", text: changedText }] }));
  assert.equal(afterReset, undefined, "checkpoint/reset clears the reread cache");

  const errorRead = readEvent(file, { toolCallId: "read-error", isError: true, content: [{ type: "text", text: changedText }] });
  assert.equal(await instance.result(errorRead), undefined, "failed reads are never stubbbed");
  const truncatedRead = readEvent(file, { toolCallId: "read-truncated", details: { truncation: { truncated: true } } });
  assert.equal(await instance.result(truncatedRead), undefined, "Pi-truncated reads are not cached or replaced");
  assert.ok(instance.tools.report(instance.ctx).rereadStub.invalidated >= 1);
});

test("invalid cap environment values report errors and use defaults", async () => {
  const cwd = await temporaryDirectory();
  const instance = harness(cwd);
  setLimits({ lines: "12.5", bytes: "9007199254740992" });
  const report = instance.tools.report(instance.ctx);

  assert.equal(report.outputCap.maxLines, 150);
  assert.equal(report.outputCap.maxBytes, 16_384);
  assert.equal(report.limitErrors.length, 2);
  assert.match(report.limitErrors.join(" "), /CTX_GUARD_MAX_TOOL_LINES/);
  assert.match(report.limitErrors.join(" "), /CTX_GUARD_MAX_TOOL_BYTES/);
  assert.ok(instance.notifications.some((notification) => /invalid output cap configuration/.test(notification.message)));
  assert.ok(report.counters.warnings > 0);
});

test("a real project-local Git repository alone receives ignore entries", async () => {
  setLimits({ lines: 4, bytes: 500 });
  const parent = await temporaryDirectory("context-session-git-");
  const repository = join(parent, "project");
  await mkdir(repository);
  await execFile("git", ["init", "--quiet", repository]);
  const exclude = join(repository, ".git", "info", "exclude");
  await writeFile(exclude, "# existing local excludes\n", "utf8");
  const instance = harness(repository);
  await instance.result(toolEvent({ content: [{ type: "text", text: "many lines\n".repeat(100) }] }));
  const contents = await readFile(exclude, "utf8");
  assert.match(contents, /^# existing local excludes/m);
  assert.ok(contents.split(/\r?\n/).includes("/.pi/state/"));
  assert.ok(contents.split(/\r?\n/).includes("/.pi/logs/"));
  assert.equal(instance.tools.report(instance.ctx).gitProtection, "project .git/info/exclude ignores .pi/state/ and .pi/logs/");
  assert.equal((await lstat(exclude)).isSymbolicLink(), false);

  const nested = join(repository, "nested");
  await mkdir(nested);
  const nestedInstance = harness(nested);
  await nestedInstance.result(toolEvent({ content: [{ type: "text", text: "many lines\n".repeat(100) }] }));
  assert.equal(await readFile(exclude, "utf8"), contents, "nested cwd must not modify another repository's exclude file");
  assert.equal(nestedInstance.tools.report(nestedInstance.ctx).outputCap.spills, 0);
  assert.ok(nestedInstance.notifications.some((notification) => /parent repository exclude was not changed/.test(notification.message)));
});

test("session_start and changed filesystem session metadata rotate identity", async () => {
  const cwd = await temporaryDirectory();
  const instance = harness(cwd, "old-session");
  const old = instance.tools.session(instance.ctx);
  instance.setSessionId("new-session");
  const newByMetadata = instance.tools.session(instance.ctx);
  assert.notEqual(old.id, newByMetadata.id);
  const lifecycle = instance.handlers.get("session_start");
  await lifecycle({ reason: "fork" }, instance.ctx);
  const afterFork = instance.tools.session(instance.ctx);
  assert.notEqual(newByMetadata.id, afterFork.id);
});

test("a symlinked project .pi is not followed and state goes to the user state directory", { skip: process.platform === "win32" }, async () => {
  const cwd = await temporaryDirectory();
  const target = await temporaryDirectory();
  const home = await temporaryDirectory();
  await symlink(target, join(cwd, ".pi"));
  const previousHome = process.env.HOME;
  process.env.HOME = home;
  try {
    setLimits({ lines: 20 });
    const h = harness(cwd);
    await h.result(toolEvent({ content: [{ type: "text", text: "line\n".repeat(100) }] }));
    assert.deepEqual(h.notifications.filter((n) => n.level === "error"), []);
    const report = h.tools.report(h.ctx);
    assert.equal(report.outputCap.spills, 1);
    assert.equal(report.outputCap.spillErrors, 0);
    const base = join(home, ".local", "state", "ctx-guard");
    assert.ok((await lstat(join(base, "logs"))).isDirectory());
    await assert.rejects(lstat(join(target, "logs")), { code: "ENOENT" });
  } finally {
    process.env.HOME = previousHome;
  }
});
