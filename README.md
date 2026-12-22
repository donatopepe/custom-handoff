# Pi context guard

Local Pi extension. For a permanent Windows installation with private state outside repositories, see [INSTALL.md](INSTALL.md). To load it temporarily from this project:

```sh
pi --extension ./.pi/extensions/context-guard.mjs
```

Use `/context-guard` to inspect estimated usage, model/profile, limits, and compaction policy.

## Project-local session files

Pi owns the session JSONL files, including the guard's persistent FIFO markers. Pi selects their directory before extensions load; installing this package cannot change it globally. To store new sessions under the current project instead of `~/.pi/agent/sessions`, start Pi from a writable project directory with:

```sh
pi --session-dir .pi/state/pi-sessions
```

Alternatively, add `"sessionDir": ".pi/state/pi-sessions"` to `~/.pi/agent/settings.json` to select this path relative to the working directory for every project. A project's `.pi/settings.json` can override it; this repository already includes that setting. `--session-dir` and `PI_CODING_AGENT_SESSION_DIR` take precedence. Existing sessions are not moved; resuming an old path still requires access to it. `/context-guard` reports the Pi session file separately from its own state and log paths. Ignore `.pi/state/` and `.pi/logs/` in every Git project: transcripts and tool output can contain sensitive data. On macOS/Linux, `umask 077` before starting Pi restricts permissions on newly created session files and directories; check permissions on existing ones separately. Guard checkpoints and logs use the project by default unless `CTX_GUARD_STATE_DIR` is set. A working directory is not necessarily writable, so access errors still need resolving.

## Limits and configuration

- Recognizes Claude/Anthropic and OpenAI/GPT/Codex model names. Unknown models use the Claude profile for thresholds but have no profile cap.
- Effective limit is the lowest available model/usage context window, bounded by the recognized profile cap (OpenAI `272000`, Claude `200000`). If Pi exposes neither context window, the fallback is `200000`.
- Automatic thresholds are 50% soft-reset, 75% warning, and 88% hard stop. Above soft-reset the guard acts as a FIFO queue: it sends the model a copy of the transcript without the oldest complete message groups (tool calls stay paired with their results; system messages and the current user task are kept) until the estimate drops below 70% of soft-reset, so the cut point (and the prompt cache) then stays stable until soft-reset is reached again. The session history is not modified. The boundary is saved as a `context-guard-fifo` entry, so excluded messages do not come back after a restart or resume, and older instructions may be forgotten. If FIFO cannot get below soft-reset the guard only warns; use `/compact` or `/new` before the hard stop. Dropping the prompt prefix invalidates provider prompt caches for that request.
- `CTX_GUARD_PROFILE=auto|openai|claude` selects a profile. `CTX_GUARD_RESET_TOKENS`, `CTX_GUARD_WARN_TOKENS`, and `CTX_GUARD_STOP_TOKENS` override thresholds when they are positive safe integers in strictly increasing order below the effective limit. Invalid settings report an error and use automatic thresholds where valid.
- Automatic `threshold` and `overflow` compaction is cancelled at every usage level by default. Explicit `/compact` remains allowed. Set `PI_CONTEXT_GUARD_ALLOW_COMPACTION=1` to allow automatic compaction.

At the hard stop, the extension calls Pi's public `ctx.abort()` immediately before provider transport. The abort is best effort, not a guaranteed transport barrier. `/checkpoint` is optional: it writes a structured session checkpoint when its task anchor can be verified, but does not reduce context or bypass the hard stop.

## Limitations

Pi's context usage combines provider-reported usage with estimates for projected messages. It is not exact tokenization of the final provider payload and does not include later extension or payload transforms. Custom providers may ignore `ctx.abort()`. Checkpoints do not attest semantic coverage, and automatic context projection is not implemented.

## Verification

```sh
node --check .pi/extensions/context-guard.mjs
npm test
```

The test suite covers context guard and session tools, including output spill and checkpoint behavior.
