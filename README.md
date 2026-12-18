# Pi context guard

Local Pi extension. Load it explicitly from this project:

```sh
pi --extension ./.pi/extensions/context-guard.mjs
```

Use `/context-guard` to inspect estimated usage, model/profile, limits, and compaction policy.

## Limits and configuration

- Recognizes Claude/Anthropic and OpenAI/GPT/Codex model names. Unknown models use the Claude profile for thresholds but have no profile cap.
- Effective limit is the lowest available model/usage context window, bounded by the recognized profile cap (OpenAI `272000`, Claude `200000`). If Pi exposes neither context window, the fallback is `200000`.
- Automatic thresholds are 68% soft-reset, 75% warning, and 88% hard stop. The soft-reset value is reporting only; no automatic reset is implemented.
- `CTX_GUARD_PROFILE=auto|openai|claude` selects a profile. `CTX_GUARD_RESET_TOKENS`, `CTX_GUARD_WARN_TOKENS`, and `CTX_GUARD_STOP_TOKENS` override thresholds when they are positive safe integers in strictly increasing order below the effective limit. Invalid settings report an error and use automatic thresholds where valid.
- Automatic `threshold` and `overflow` compaction is cancelled at every usage level by default. Explicit `/compact` remains allowed. Set `PI_CONTEXT_GUARD_ALLOW_COMPACTION=1` to allow automatic compaction.

At the hard stop, the extension records a handoff marker in an existing `AGENT_STATE.md` and calls Pi's public `ctx.abort()` immediately before provider transport. The abort is best effort, not a guaranteed transport barrier. Lock or state-file failures are reported; the request is still aborted.

## Limitations

Pi's context usage combines provider-reported usage with estimates for projected messages. It is not exact tokenization of the final provider payload and does not include later extension or payload transforms. Custom providers may ignore `ctx.abort()`. The extension does not create `AGENT_STATE.md`; maintaining a fresh-session handoff remains the user's responsibility.

## Verification

```sh
node --check .pi/extensions/context-guard.mjs
npm test
```

The test suite covers profile selection and thresholds, unavailable usage, session reset, handoff persistence/failure, automatic compaction cancellation/opt-out, and manual compaction.
