import { createHash, randomBytes, randomUUID } from "node:crypto";
import { execFile as execFileCallback } from "node:child_process";
import { constants as fsConstants, lstatSync } from "node:fs";
import { homedir } from "node:os";
import { chmod, lstat, mkdir, open, readFile, realpath, rm, stat } from "node:fs/promises";
import { promisify } from "node:util";
import { isAbsolute, join, parse, relative, resolve, sep } from "node:path";

const execFile = promisify(execFileCallback);
const DEFAULT_MAX_LINES = 150;
const DEFAULT_MAX_BYTES = 16_384;
const IGNORE_PATTERNS = ["/.pi/state/", "/.pi/logs/"];
const PRIORITY_LINE = /\b(error|errors|warning|warn|exception|stack|traceback|fatal|failed|failure)\b/i;

function makeNonce() {
  try {
    return randomUUID();
  } catch {
    return randomBytes(16).toString("hex");
  }
}

function limitsFrom(environment = process.env) {
  const errors = [];
  const parse = (name, fallback) => {
    const raw = environment[name];
    if (raw === undefined) return fallback;
    if (typeof raw === "string" && /^[1-9]\d*$/.test(raw) && Number.isSafeInteger(Number(raw))) return Number(raw);
    errors.push(`${name} must be a positive safe integer`);
    return fallback;
  };
  return {
    maxLines: parse("CTX_GUARD_MAX_TOOL_LINES", DEFAULT_MAX_LINES),
    maxBytes: parse("CTX_GUARD_MAX_TOOL_BYTES", DEFAULT_MAX_BYTES),
    errors,
  };
}

function notify(ctx, level, message) {
  try {
    ctx?.ui?.notify?.(message, level);
  } catch {
    // Notifications must never replace or lose a tool result.
  }
}

function isWithin(parent, child) {
  const rel = relative(parent, child);
  return rel === "" || (rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel));
}

function pathKey(ctx) {
  if (ctx?.sessionManager && (typeof ctx.sessionManager === "object" || typeof ctx.sessionManager === "function")) return ctx.sessionManager;
  if (ctx && (typeof ctx === "object" || typeof ctx === "function")) return ctx;
  throw new TypeError("session tools require a Pi context object");
}

function sessionMetadata(ctx, existing) {
  try {
    const value = ctx?.sessionManager?.getSessionId?.();
    if (typeof value === "string" && value.length > 0 && value.length <= 1024 && value.trim() === value) return value;
  } catch {
    // An unavailable public metadata getter falls back to a unique in-memory session identity.
  }
  return existing?.metadata ?? `unavailable:${makeNonce()}`;
}

function stateDirectorySetting(value) {
  if (value === undefined) return { configured: false, path: undefined, error: null };
  if (typeof value !== "string" || value.trim() === "" || value.includes("\0")) {
    return { configured: true, path: null, error: "CTX_GUARD_STATE_DIR must be a non-empty absolute path" };
  }
  if (!isAbsolute(value)) return { configured: true, path: null, error: "CTX_GUARD_STATE_DIR must be an absolute path" };
  if (value.split(/[\\/]+/).includes("..")) return { configured: true, path: null, error: "CTX_GUARD_STATE_DIR must not contain traversal components" };
  const path = resolve(value);
  if (path === parse(path).root) return { configured: true, path: null, error: "CTX_GUARD_STATE_DIR must not be a filesystem root" };
  return { configured: true, path, error: null };
}

function setSessionPaths(session) {
  if (!session.stateDirectoryOverride) {
    session.statePath = `.pi/state/sessions/${session.id}.md`;
    session.lockPath = `.pi/state/sessions/${session.id}.lock`;
    session.logDir = `.pi/logs/${session.id}/`;
  } else if (session.stateBase) {
    session.statePath = join(session.stateBase, "state", "sessions", `${session.id}.md`);
    session.lockPath = join(session.stateBase, "state", "sessions", `${session.id}.lock`);
    session.logDir = `${join(session.stateBase, "logs", session.id)}${sep}`;
  } else {
    session.statePath = "unavailable: invalid CTX_GUARD_STATE_DIR";
    session.lockPath = "unavailable: invalid CTX_GUARD_STATE_DIR";
    session.logDir = "unavailable: invalid CTX_GUARD_STATE_DIR";
  }
}

// A symlinked project .pi (e.g. ~/.pi -> elsewhere) is never followed: state goes to a private user directory instead.
function symlinkedPiFallback(cwd) {
  try {
    if (lstatSync(join(cwd, ".pi")).isSymbolicLink()) return join(homedir(), ".local", "state", "ctx-guard");
  } catch {
    // Missing or unreadable .pi keeps the project default and its own checks.
  }
  return undefined;
}

function createSession(ctx, metadata, overrideSetting) {
  const cwd = typeof ctx?.cwd === "string" && ctx.cwd.length > 0 ? resolve(ctx.cwd) : process.cwd();
  const override = stateDirectorySetting(overrideSetting ?? symlinkedPiFallback(cwd));
  const digest = createHash("sha256").update(metadata, "utf8").digest("hex").slice(0, 20);
  const id = `${digest}-${makeNonce()}`;
  const session = {
    id,
    enabled: true,
    capOverride: null,
    stateDirectoryOverride: override.configured,
    stateDirectoryError: override.error,
    stateBase: override.path,
    statePath: undefined,
    lockPath: undefined,
    logDir: undefined,
    stats: {
      outputCap: {
        results: 0,
        oversized: 0,
        spills: 0,
        spillErrors: 0,
        bytesSpilled: 0,
        bytesSaved: 0,
        unhandled: 0,
      },
      rereadStub: {
        completeReads: 0,
        stubs: 0,
        invalidated: 0,
        cacheEntries: 0,
      },
      warnings: 0,
      limitErrors: [],
      gitProtection: override.configured
        ? override.error ? `state dir override rejected (${override.error})` : "state dir override"
        : "not checked",
    },
    cwd,
  };
  setSessionPaths(session);
  Object.defineProperty(session, "_cache", {
    enumerable: false,
    value: { reads: new Map(), reportedLimitErrors: new Set(), reportedProtection: new Set() },
  });
  return session;
}

function getLimitsAndRecord(session) {
  const limits = limitsFrom();
  for (const error of limits.errors) {
    if (!session.stats.limitErrors.includes(error)) session.stats.limitErrors.push(error);
  }
  return limits;
}

function maybeWarnLimits(ctx, session, limits) {
  if (limits.errors.length === 0) return;
  const key = limits.errors.join("; ");
  if (session._cache.reportedLimitErrors.has(key)) return;
  session._cache.reportedLimitErrors.add(key);
  session.stats.warnings++;
  notify(ctx, "warning", `Context session tools: invalid output cap configuration (${key}); defaults ${DEFAULT_MAX_LINES} lines/${DEFAULT_MAX_BYTES} UTF-8 bytes are active.`);
}
async function makePrivate(path, directory) {
  if (process.platform === "win32") {
    const { stdout } = await execFile("whoami", [], { timeout: 2000, maxBuffer: 4096 });
    const principal = stdout.trim();
    if (!principal || /[\r\n]/.test(principal)) throw new Error("cannot identify the current Windows user for a private ACL");
    const grant = directory ? `${principal}:(OI)(CI)F` : `${principal}:F`;
    await execFile("icacls", [path, "/inheritance:r", "/grant:r", grant], { timeout: 5000, maxBuffer: 8192 });
    const { stdout: acl } = await execFile("icacls", [path], { timeout: 5000, maxBuffer: 8192 });
    if (!acl.toLowerCase().includes(principal.toLowerCase()) || /(?:Everyone|Authenticated Users|BUILTIN\\\\Users|\\\\Users):\\([A-Z]+\\)/i.test(acl)) {
      throw new Error(`Windows ACL is not private: ${path}`);
    }
    return;
  }
  await chmod(path, directory ? 0o700 : 0o600);
  if ((await lstat(path)).mode & 0o077) throw new Error(`permissions are not private: ${path}`);
}

async function safeDirectory(root, components, { privateDirectory = false } = {}) {
  let current = root;
  for (const component of components) {
    current = join(current, component);
    try {
      await mkdir(current, { mode: 0o700 });
    } catch (error) {
      if (error?.code !== "EEXIST") throw error;
    }
    const info = await lstat(current);
    if (!info.isDirectory() || info.isSymbolicLink()) throw new Error(`unsafe directory: ${current}`);
    const canonical = await realpath(current);
    if (canonical !== current || !isWithin(root, canonical)) throw new Error(`directory escapes project root: ${current}`);
  }
  if (privateDirectory) await makePrivate(current, true);
  return current;
}

async function ensurePrivateOverrideRoot(path) {
  const absolute = stateDirectorySetting(path);
  if (!absolute.configured || absolute.error) throw new Error(absolute.error ?? "CTX_GUARD_STATE_DIR is not configured");
  const filesystemRoot = parse(absolute.path).root;
  let current = filesystemRoot;
  for (const component of absolute.path.slice(filesystemRoot.length).split(sep).filter(Boolean)) {
    current = join(current, component);
    try {
      await mkdir(current, { mode: 0o700 });
    } catch (error) {
      if (error?.code !== "EEXIST") throw error;
    }
    const info = await lstat(current);
    if (!info.isDirectory() || info.isSymbolicLink()) throw new Error(`unsafe state directory: ${current}`);
    if (await realpath(current) !== current) throw new Error(`state directory escapes through a symlink: ${current}`);
  }
  await makePrivate(current, true);
  return current;
}

export async function ensureSessionStateDirectory(cwd, stateDirectoryOverride) {
  if (stateDirectoryOverride !== undefined) {
    const root = await ensurePrivateOverrideRoot(stateDirectoryOverride);
    return safeDirectory(root, ["state", "sessions"], { privateDirectory: true });
  }
  const root = await realpath(cwd);
  return safeDirectory(root, [".pi", "state", "sessions"], { privateDirectory: true });
}

export async function ensureOverrideStorage(session) {
  if (!session.stateDirectoryOverride) throw new Error("state directory override is not active");
  if (session.stateDirectoryError) throw new Error(session.stateDirectoryError);
  const root = await ensurePrivateOverrideRoot(session.stateBase);
  const stateDirectory = await safeDirectory(root, ["state", "sessions"], { privateDirectory: true });
  await safeDirectory(root, ["logs"], { privateDirectory: true });
  const logDirectory = await safeDirectory(root, ["logs", session.id], { privateDirectory: true });
  session.stateBase = root;
  session.statePath = join(stateDirectory, `${session.id}.md`);
  session.lockPath = join(stateDirectory, `${session.id}.lock`);
  session.logDir = `${logDirectory}${sep}`;
  return { stateDirectory, logDirectory };
}

async function gitIgnoreStatus(cwd, session) {
  if (session?.stateDirectoryOverride) {
    return { repository: false, safeToLog: true, status: "state dir override; project .git/info/exclude was not modified" };
  }
  let root;
  try {
    root = await realpath(cwd);
  } catch (error) {
    return { repository: false, safeToLog: false, status: `cwd cannot be resolved: ${error.message}` };
  }

  let topLevel;
  try {
    ({ stdout: topLevel } = await execFile("git", ["-C", root, "rev-parse", "--show-toplevel"], { timeout: 2000, maxBuffer: 4096 }));
  } catch (error) {
    const gitMarker = await lstat(join(root, ".git")).catch(() => undefined);
    if (!gitMarker && (error?.code === 128 || error?.code === "ENOENT")) {
      return { repository: false, safeToLog: true, status: "cwd is not a Git repository; .pi/state and .pi/logs are not ignored (unprotected)" };
    }
    if (error?.code === 128 && !gitMarker) {
      return { repository: false, safeToLog: true, status: "cwd is not its own Git repository; parent repository exclude was not changed (unprotected)" };
    }
    return { repository: true, safeToLog: false, status: `Git repository verification failed; sensitive logs disabled (${error.message})` };
  }

  let canonicalTop;
  try {
    canonicalTop = await realpath(topLevel.trim());
  } catch (error) {
    return { repository: true, safeToLog: false, status: `Git root cannot be resolved; sensitive logs disabled (${error.message})` };
  }
  if (canonicalTop !== root) {
    return { repository: true, safeToLog: false, status: "cwd is inside another Git repository; parent repository exclude was not changed and sensitive logs are disabled" };
  }

  const gitDir = join(root, ".git");
  const gitInfo = join(gitDir, "info");
  const excludePath = join(gitInfo, "exclude");
  try {
    const gitInfoStat = await lstat(gitDir);
    if (!gitInfoStat.isDirectory() || gitInfoStat.isSymbolicLink() || await realpath(gitDir) !== gitDir) {
      throw new Error(".git is not a real in-project directory");
    }
    const infoStat = await lstat(gitInfo);
    if (!infoStat.isDirectory() || infoStat.isSymbolicLink() || await realpath(gitInfo) !== gitInfo) {
      throw new Error(".git/info is not a real directory");
    }
    const excludeStat = await lstat(excludePath).catch((error) => error?.code === "ENOENT" ? undefined : Promise.reject(error));
    if (excludeStat && (!excludeStat.isFile() || excludeStat.isSymbolicLink() || await realpath(excludePath) !== excludePath)) {
      throw new Error(".git/info/exclude is not a regular in-project file");
    }
    let contents = excludeStat ? await readFile(excludePath, "utf8") : "";
    const missing = IGNORE_PATTERNS.filter((pattern) => !contents.split(/\r?\n/).includes(pattern));
    if (missing.length > 0) {
      const append = `${contents.length > 0 && !contents.endsWith("\n") ? "\n" : ""}${missing.join("\n")}\n`;
      const flags = fsConstants.O_WRONLY | fsConstants.O_APPEND | (fsConstants.O_NOFOLLOW ?? 0);
      if (!excludeStat) throw new Error(".git/info/exclude does not exist");
      const handle = await open(excludePath, flags);
      try {
        if (!(await handle.stat()).isFile()) throw new Error(".git/info/exclude changed to a non-file");
        await handle.writeFile(append, "utf8");
        await handle.sync();
      } finally {
        await handle.close();
      }
      contents += append;
    }
    if (!IGNORE_PATTERNS.every((pattern) => contents.split(/\r?\n/).includes(pattern))) {
      throw new Error("required ignore patterns are not active");
    }
    return { repository: true, safeToLog: true, status: "project .git/info/exclude ignores .pi/state/ and .pi/logs/" };
  } catch (error) {
    return { repository: true, safeToLog: false, status: `.git/info/exclude is not safely writable; sensitive logs disabled (${error.message})` };
  }
}

function reportProtection(ctx, session, result) {
  session.stats.gitProtection = result.status;
  const key = result.status;
  if (!result.safeToLog && !session._cache.reportedProtection.has(key)) {
    session._cache.reportedProtection.add(key);
    session.stats.warnings++;
    notify(ctx, "warning", `Context session tools: ${result.status}.`);
  } else if (result.safeToLog && !result.repository && !session._cache.reportedProtection.has(key)) {
    session._cache.reportedProtection.add(key);
    session.stats.warnings++;
    notify(ctx, "warning", `Context session tools: ${result.status}.`);
  }
}
function textBlocks(event) {
  if (!Array.isArray(event?.content)) return null;
  const indexes = [];
  const texts = [];
  for (let index = 0; index < event.content.length; index++) {
    const block = event.content[index];
    if (block?.type === "text" && typeof block.text === "string") {
      indexes.push(index);
      texts.push(block.text);
    }
  }
  return texts.length > 0 ? { indexes, texts, fullText: texts.join("\n") } : null;
}

function lineCount(text) {
  return text.split("\n").length;
}

function excerptPointer(path, totalLines, totalBytes) {
  return `[Output capped: ${totalLines} lines, ${totalBytes} UTF-8 bytes; full output: ${path}]`;
}

function clipUtf8(text, maxBytes, side = "head") {
  if (maxBytes <= 0) return "";
  if (Buffer.byteLength(text, "utf8") <= maxBytes) return text;
  const chars = Array.from(text);
  const ellipsis = "…";
  const ellipsisBytes = Buffer.byteLength(ellipsis, "utf8");
  if (maxBytes <= ellipsisBytes) {
    let result = "";
    const selected = side === "tail" ? [...chars].reverse() : chars;
    for (const char of selected) {
      if (Buffer.byteLength(result + char, "utf8") > maxBytes) break;
      result = side === "tail" ? char + result : result + char;
    }
    return result;
  }
  if (side === "tail") {
    let prefix = "";
    let suffix = "";
    let left = 0;
    let right = chars.length;
    let remaining = maxBytes - ellipsisBytes;
    let preferPrefix = true;
    let prefixBlocked = false;
    let suffixBlocked = false;
    while (left < right && (!prefixBlocked || !suffixBlocked)) {
      let takePrefix = preferPrefix;
      if (takePrefix ? prefixBlocked : suffixBlocked) takePrefix = !takePrefix;
      if (takePrefix ? prefixBlocked : suffixBlocked) break;
      const character = takePrefix ? chars[left] : chars[right - 1];
      const bytes = Buffer.byteLength(character, "utf8");
      if (bytes > remaining) {
        if (takePrefix) prefixBlocked = true;
        else suffixBlocked = true;
      } else {
        if (takePrefix) prefix += chars[left++];
        else suffix = chars[--right] + suffix;
        remaining -= bytes;
      }
      preferPrefix = !takePrefix;
    }
    return `${prefix}${ellipsis}${suffix}`;
  }
  let result = "";
  for (const char of chars) {
    if (Buffer.byteLength(result + char, "utf8") + ellipsisBytes > maxBytes) break;
    result += char;
  }
  return `${result}${ellipsis}`;
}

function buildExcerpt(text, maxLines, maxBytes, relativeLogPath) {
  const lines = text.split("\n");
  const totalLines = lines.length;
  const totalBytes = Buffer.byteLength(text, "utf8");
  const pointer = excerptPointer(relativeLogPath, totalLines, totalBytes);
  if (lineCount(pointer) > maxLines || Buffer.byteLength(pointer, "utf8") > maxBytes) return null;

  const tail = text.endsWith("\n") && lines.length > 1 ? lines.length - 2 : lines.length - 1;
  const selected = new Set([0, tail]);
  const priorityLines = [];
  for (let index = 0; index < lines.length; index++) {
    if (PRIORITY_LINE.test(lines[index])) priorityLines.push(index);
  }

  function format(snippets = new Map()) {
    const indexes = [...selected].sort((a, b) => a - b);
    const output = [pointer];
    let previous = -1;
    for (const index of indexes) {
      if (previous >= 0 && index > previous + 1) output.push("[" + (index - previous - 1) + " lines omitted]");
      output.push(snippets.get(index) ?? "");
      previous = index;
    }
    if (indexes.length > 0 && indexes.at(-1) < tail) {
      output.push("[" + (tail - indexes.at(-1)) + " lines omitted]");
    }
    return output.join("\n");
  }

  const fits = () => lineCount(format()) <= maxLines && Buffer.byteLength(format(), "utf8") <= maxBytes;
  if (!fits()) return null;
  for (const index of priorityLines) {
    if (selected.has(index)) continue;
    selected.add(index);
    if (!fits()) selected.delete(index);
  }

  for (;;) {
    const indexes = [...selected].sort((a, b) => a - b);
    let remaining = maxBytes - Buffer.byteLength(format(), "utf8");
    const snippets = new Map();
    let missingRequiredText = false;
    for (let index = 0; index < indexes.length; index++) {
      const lineIndex = indexes[index];
      const allowance = Math.floor(remaining / (indexes.length - index));
      const side = lineIndex === tail && lineIndex !== 0 ? "tail" : "head";
      const snippet = clipUtf8(lines[lineIndex], allowance, side);
      snippets.set(lineIndex, snippet);
      remaining -= Buffer.byteLength(snippet, "utf8");
      if ((lineIndex === 0 || lineIndex === tail) && lines[lineIndex].length > 0 && snippet.length === 0) missingRequiredText = true;
    }
    const result = format(snippets);
    if (!missingRequiredText && lineCount(result) <= maxLines && Buffer.byteLength(result, "utf8") <= maxBytes) return result;
    const expendable = indexes.findLast((index) => index !== 0 && index !== tail);
    if (expendable === undefined) return null;
    selected.delete(expendable);
  }
}

function safeToolName(value) {
  const safe = String(value ?? "tool").replace(/[^A-Za-z0-9_-]/g, "_").slice(0, 20);
  return safe || "tool";
}

function hasUnpairedSurrogate(text) {
  for (let index = 0; index < text.length; index++) {
    const code = text.charCodeAt(index);
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = text.charCodeAt(index + 1);
      if (!(next >= 0xdc00 && next <= 0xdfff)) return true;
      index++;
    } else if (code >= 0xdc00 && code <= 0xdfff) {
      return true;
    }
  }
  return false;
}

function spillPayload(texts) {
  if (texts.length === 1) return { text: texts[0], format: "text" };
  return { text: JSON.stringify(texts), format: "json-text-blocks" };
}

async function writeSpill(session, toolName, payload, name) {
  if (hasUnpairedSurrogate(payload.text)) throw new Error("output contains an unpaired UTF-16 surrogate; exact UTF-8 spill is not possible");
  let logDir;
  if (session.stateDirectoryOverride) {
    ({ logDirectory: logDir } = await ensureOverrideStorage(session));
  } else {
    const root = await realpath(session.cwd);
    const piDir = await safeDirectory(root, [".pi"]);
    const logsRoot = await safeDirectory(root, [".pi", "logs"], { privateDirectory: true });
    logDir = await safeDirectory(root, [".pi", "logs", session.id], { privateDirectory: true });
    if (piDir !== join(root, ".pi") || logsRoot !== join(root, ".pi", "logs") || logDir !== join(root, ".pi", "logs", session.id)) {
      throw new Error("log directory does not resolve inside the project");
    }
  }

  const absolutePath = join(logDir, name);
  const relativePath = `${session.logDir}${name}`;
  const flags = fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_EXCL | (fsConstants.O_NOFOLLOW ?? 0);
  const handle = await open(absolutePath, flags, 0o600);
  try {
    await handle.writeFile(payload.text, "utf8");
    await handle.sync();
    if (!(await handle.stat()).isFile()) throw new Error("spill handle is not a regular file");
  } catch (error) {
    await handle.close().catch(() => undefined);
    await rm(absolutePath, { force: true }).catch(() => undefined);
    throw error;
  }
  await handle.close();

  const [canonical, fileInfo] = await Promise.all([realpath(absolutePath), lstat(absolutePath)]);
  if (!isWithin(logDir, canonical) || fileInfo.isSymbolicLink() || !fileInfo.isFile()) {
    await rm(absolutePath, { force: true }).catch(() => undefined);
    throw new Error("spill file is not a regular in-session log file");
  }
  await makePrivate(absolutePath, false);
  return { relativePath, absolutePath };
}

function replacementDetails(details, name, value) {
  const addition = { [name]: value };
  if (details === undefined) return addition;
  if (details && typeof details === "object" && !Array.isArray(details)) return { ...details, ...addition };
  return { previousDetails: details, ...addition };
}

function replacementContent(event, blocks, replacement) {
  const firstTextIndex = blocks.indexes[0];
  const textIndexes = new Set(blocks.indexes);
  const content = [];
  for (let index = 0; index < event.content.length; index++) {
    const block = event.content[index];
    if (!textIndexes.has(index)) {
      content.push(block);
    } else if (index === firstTextIndex) {
      content.push({ ...block, text: replacement });
    } else {
      content.push({ ...block, text: "" });
    }
  }
  return content;
}

function patchForTextReplacement(event, blocks, replacement, details) {
  const patch = {
    content: replacementContent(event, blocks, replacement),
    details,
    isError: event.isError,
  };
  if (event.usage !== undefined) patch.usage = event.usage;
  if (typeof event.structuredContent === "string") patch.structuredContent = replacement;
  else if (event.structuredContent !== undefined) patch.structuredContent = event.structuredContent;
  return patch;
}

function completeReadInput(event) {
  return event.toolName === "read"
    && !event.parentToolCallId
    && !event.isError
    && typeof event.toolCallId === "string"
    && event.toolCallId.length > 0
    && typeof event.input?.path === "string"
    && event.input.offset === undefined
    && event.input.limit === undefined
    && event.details?.truncation === undefined;
}

async function readSnapshot(event, ctx, text) {
  if (!completeReadInput(event) || typeof event.structuredContent === "object" && event.structuredContent !== null) return null;
  try {
    const canonical = await realpath(resolve(ctx.cwd, event.input.path));
    const before = await stat(canonical);
    if (!before.isFile()) return null;
    const diskText = await readFile(canonical, "utf8");
    const after = await stat(canonical);
    if (!after.isFile()
      || before.dev !== after.dev
      || before.ino !== after.ino
      || before.size !== after.size
      || before.mtimeMs !== after.mtimeMs
      || before.ctimeMs !== after.ctimeMs
      || diskText !== text) return { canonical, invalid: true };
    const hash = createHash("sha256").update(diskText, "utf8").digest("hex");
    return {
      canonical,
      invalid: false,
      fingerprint: `${after.dev}:${after.ino}:${after.size}:${after.mtimeMs}:${after.ctimeMs}:${hash}`,
      text,
      inputPath: event.input.path,
      toolCallId: event.toolCallId,
    };
  } catch {
    return null;
  }
}

function visibleReadInBranch(ctx, record) {
  try {
    const branch = ctx?.sessionManager?.getBranch?.();
    if (!Array.isArray(branch)) return false;
    return branch.some((entry) => {
      const message = entry?.type === "message" ? entry.message : undefined;
      if (message?.role !== "toolResult" || message.toolName !== "read" || message.toolCallId !== record.toolCallId || message.isError !== false) return false;
      if (message.details?.truncation !== undefined || !Array.isArray(message.content) || message.content.length !== 1) return false;
      const block = message.content[0];
      return block?.type === "text" && block.text === record.text;
    });
  } catch {
    return false;
  }
}

function makeRereadStub(path) {
  return `[context-session-tools: unchanged complete read already present in session context (${path}); use read with offset/limit or rg for focused inspection.]`;
}

function addReadRecord(session, snapshot) {
  session._cache.reads.set(snapshot.canonical, snapshot);
  session.stats.rereadStub.cacheEntries = session._cache.reads.size;
  session.stats.rereadStub.completeReads++;
}

function deleteReadRecord(session, canonical) {
  if (session._cache.reads.delete(canonical)) {
    session.stats.rereadStub.invalidated++;
    session.stats.rereadStub.cacheEntries = session._cache.reads.size;
  }
}

async function handleToolResult(event, ctx, session) {
  if (!session.enabled) return;
  session.stats.outputCap.results++;
  const limits = getLimitsAndRecord(session);
  maybeWarnLimits(ctx, session, limits);
  const blocks = textBlocks(event);
  if (!blocks) {
    session.stats.outputCap.unhandled++;
    session.stats.warnings++;
    notify(ctx, "warning", "Context session tools did not cap this non-text tool result; the original content and metadata are preserved.");
    return;
  }

  let snapshot;
  if (completeReadInput(event)) {
    snapshot = await readSnapshot(event, ctx, blocks.fullText);
    if (snapshot?.invalid) {
      deleteReadRecord(session, snapshot.canonical);
      snapshot = null;
    }
    if (snapshot) {
      const previous = session._cache.reads.get(snapshot.canonical);
      if (previous && previous.fingerprint !== snapshot.fingerprint) deleteReadRecord(session, snapshot.canonical);
      else if (previous && visibleReadInBranch(ctx, previous)) {
        const stub = makeRereadStub(snapshot.canonical);
        if (lineCount(stub) <= limits.maxLines && Buffer.byteLength(stub, "utf8") <= limits.maxBytes) {
          session.stats.rereadStub.stubs++;
          const detail = replacementDetails(event.details, "contextSessionTools", { rereadStub: snapshot.canonical });
          return patchForTextReplacement(event, blocks, stub, detail);
        }
        session.stats.warnings++;
        notify(ctx, "warning", "Context session tools could not fit the repeated-read pointer under the output cap; original result preserved.");
      }
    } else if (event.input?.path && event.input.offset === undefined && event.input.limit === undefined) {
      try {
        deleteReadRecord(session, await realpath(resolve(ctx.cwd, event.input.path)));
      } catch {
        // A path that cannot be canonicalized is never eligible for a reread stub.
      }
    }
  }

  const totalBytes = Buffer.byteLength(blocks.fullText, "utf8");
  const totalLines = lineCount(blocks.fullText);
  if (totalBytes <= limits.maxBytes && totalLines <= limits.maxLines) {
    if (snapshot && !snapshot.invalid) addReadRecord(session, snapshot);
    return;
  }

  session.stats.outputCap.oversized++;
  const payload = spillPayload(blocks.texts);
  const candidateName = `tool-${safeToolName(event.toolName)}-${new Date().toISOString().replace(/[:.]/g, "-")}-${makeNonce()}.log`;
  const relativeLogPath = `${session.logDir}${candidateName}`;
  const excerpt = buildExcerpt(blocks.fullText, limits.maxLines, limits.maxBytes, relativeLogPath);
  if (excerpt === null) {
    session.stats.outputCap.spillErrors++;
    session.stats.warnings++;
    notify(ctx, "warning", "Context session tools cannot fit a safe spill pointer within both output limits; original tool result preserved and output cap is not guaranteed.");
    return;
  }

  const protection = await gitIgnoreStatus(session.cwd, session);
  reportProtection(ctx, session, protection);
  if (!protection.safeToLog) {
    session.stats.outputCap.spillErrors++;
    notify(ctx, "error", `Context session tools did not spill sensitive output because project ignore protection is unavailable: ${protection.status}. Original result preserved.`);
    return;
  }

  let spill;
  try {
    spill = await writeSpill(session, event.toolName, payload, candidateName);
    if (spill.relativePath !== relativeLogPath) {
      // The path is preselected for the bounded pointer; a mismatch must not expose an unreachable spill.
      await rm(spill.absolutePath, { force: true });
      throw new Error("spill path changed before creation");
    }
  } catch (error) {
    session.stats.outputCap.spillErrors++;
    session.stats.warnings++;
    notify(ctx, "error", `Context session tools could not save the complete output: ${error.message}. Original tool result preserved; output cap is not guaranteed.`);
    return;
  }

  session.stats.outputCap.spills++;
  session.stats.outputCap.bytesSpilled += Buffer.byteLength(payload.text, "utf8");
  session.stats.outputCap.bytesSaved += Math.max(0, totalBytes - Buffer.byteLength(excerpt, "utf8"));
  const metadata = {
    spill: spill.relativePath,
    totalLines,
    totalBytes,
    format: payload.format,
  };
  const detail = replacementDetails(event.details, "contextSessionTools", { outputCap: metadata });
  return patchForTextReplacement(event, blocks, excerpt, detail);
}

export function installSessionTools(pi) {
  const instances = new WeakMap();

  function session(ctx) {
    const key = pathKey(ctx);
    const cwd = typeof ctx?.cwd === "string" && ctx.cwd.length > 0 ? resolve(ctx.cwd) : process.cwd();
    const existing = instances.get(key);
    const metadata = sessionMetadata(ctx, existing);
    if (existing && existing.metadata === metadata && existing.cwd === cwd) return existing.session;
    const created = createSession(ctx, metadata, process.env.CTX_GUARD_STATE_DIR);
    instances.set(key, { metadata, cwd, session: created });
    return created;
  }

  function rotate(ctx) {
    const key = pathKey(ctx);
    instances.delete(key);
    return session(ctx);
  }

  function resetReads(ctx) {
    const current = session(ctx);
    current.stats.rereadStub.invalidated += current._cache.reads.size;
    current._cache.reads.clear();
    current.stats.rereadStub.cacheEntries = 0;
  }

  function setEnabled(ctx, enabled) {
    session(ctx).enabled = enabled;
  }

  function isEnabled(ctx) {
    return session(ctx).enabled;
  }

  function report(ctx) {
    const current = session(ctx);
    const limits = getLimitsAndRecord(current);
    maybeWarnLimits(ctx, current, limits);
    return {
      id: current.id,
      statePath: current.statePath,
      lockPath: current.lockPath,
      logDir: current.logDir,
      outputCap: {
        maxLines: limits.maxLines,
        maxBytes: limits.maxBytes,
        results: current.stats.outputCap.results,
        oversized: current.stats.outputCap.oversized,
        spills: current.stats.outputCap.spills,
        spillErrors: current.stats.outputCap.spillErrors,
        bytesSpilled: current.stats.outputCap.bytesSpilled,
        bytesSaved: current.stats.outputCap.bytesSaved,
        unhandled: current.stats.outputCap.unhandled,
      },
      rereadStub: { ...current.stats.rereadStub },
      counters: { warnings: current.stats.warnings },
      limitErrors: [...current.stats.limitErrors],
      gitProtection: current.stats.gitProtection,
      coverage: "only intercepted tool_result events and captured content; skipped tool failures/unknown results may not be represented",
    };
  }

  pi.on("session_start", async (_event, ctx) => {
    const current = rotate(ctx);
    const protection = current.stateDirectoryOverride
      ? { repository: false, safeToLog: true, status: current.stateDirectoryError ? `state dir override rejected (${current.stateDirectoryError})` : "state dir override; project .git/info/exclude was not modified" }
      : await gitIgnoreStatus(current.cwd);
    reportProtection(ctx, current, protection);
  });

  pi.on("tool_result", async (event, ctx) => {
    const current = session(ctx);
    try {
      return await handleToolResult(event, ctx, current);
    } catch (error) {
      current.stats.outputCap.spillErrors++;
      current.stats.warnings++;
      notify(ctx, "error", `Context session tools could not safely process this result: ${error.message}. Original tool result preserved.`);
      return;
    }
  });

  return { session, report, resetReads, setEnabled, isEnabled };
}
