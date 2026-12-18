# Installazione di Pi context guard

Estensione locale per Pi Agent. Verificata su commit `4e7c151` (37 test `node --test` passati).

## 1. Prerequisiti

- Node `>=22.19.0` (requisito di Pi Agent 1.10.0; `package.json` di questo repo non dichiara `engines`). Verifica: `node -v`.
- Pi Agent installato (`pi` nel PATH).
- Agent dir con modelli/auth già configurati: default `~/.pi/agent`, cambiabile con `PI_CODING_AGENT_DIR` o `--agent-dir <dir>`. Non usare una dir vuota (vedi Troubleshooting).
- Nessuna dipendenza npm: `npm install` non serve.

## 2. Installazione e caricamento

File necessari (importati a catena da `context-guard.mjs`):

- `.pi/extensions/context-guard.mjs` (entry point)
- `.pi/extensions/context-session-tools.mjs`

`context-guard-policy.mjs` non viene caricato dall'estensione: è usato solo dai test.

Installazione pulita:

```sh
git clone https://github.com/donatopepe/custom-handoff.git
cd custom-handoff
git checkout 4e7c151
pi --extension ./.pi/extensions/context-guard.mjs
```

Aggiornamento a un nuovo commit:

```sh
cd custom-handoff
git fetch origin
git checkout main && git pull --ff-only origin main
# oppure: git checkout <hash>
```

Poi riavvia `pi` (o `/reload` se l'estensione è in una posizione auto-scoperta).

Caricamento permanente: aggiungi il percorso assoluto di `context-guard.mjs` all'array `extensions` di `<agent-dir>/settings.json`. Per l'auto-discovery da `.pi/extensions/` Pi richiede che il progetto sia trusted; la doc di Pi cita solo `*.ts`/`*.js`, quindi per questo `.mjs` il metodo verificato è `-e` (come nel README) o `settings.json`.

Successo atteso: il comando `/context-guard` esiste e risponde.

## 3. Variabili d'ambiente

Tutte lette dal codice; valori numerici = interi positivi (`^[1-9]\d*$`), altrimenti errore segnalato e default usato.

| Variabile | Default | Effetto |
| --- | --- | --- |
| `CTX_GUARD_STATE_DIR` | non impostata: `.pi/state/sessions/` e `.pi/logs/<id>/` nel cwd | Percorso **assoluto** (no `..`, no root del filesystem) per stato, lock, log e spill. Se impostata, `.git/info/exclude` non viene modificato. |
| `PI_CONTEXT_GUARD_ALLOW_COMPACTION` | disattivata | `1` riattiva la compaction automatica `threshold`/`overflow`. Qualsiasi altro valore = disattivata. |
| `CTX_GUARD_MAX_TOOL_LINES` | `150` | Righe massime per output di tool prima del troncamento (output completo salvato in spill). |
| `CTX_GUARD_MAX_TOOL_BYTES` | `16384` | Byte massimi per output di tool. |
| `CTX_GUARD_PROFILE` | `auto` | `auto`, `openai` (cap 272000) o `claude` (cap 200000). |
| `CTX_GUARD_RESET_TOKENS`, `CTX_GUARD_WARN_TOKENS`, `CTX_GUARD_STOP_TOKENS` | 68% / 75% / 88% del limite effettivo | Soglie in token; devono essere strettamente crescenti e sotto il limite effettivo. |

Esempio: repo read-only, stato fuori dal repo.

```sh
# bash
export CTX_GUARD_STATE_DIR="$HOME/.cache/ctx-guard"
pi --extension ./.pi/extensions/context-guard.mjs
```

```powershell
# PowerShell
$env:CTX_GUARD_STATE_DIR = "$env:LOCALAPPDATA\ctx-guard"
pi --extension .\.pi\extensions\context-guard.mjs
```

Esempio: compaction automatica riattivata e cap output più stretto.

```sh
PI_CONTEXT_GUARD_ALLOW_COMPACTION=1 CTX_GUARD_MAX_TOOL_LINES=100 CTX_GUARD_MAX_TOOL_BYTES=8192 pi --extension ./.pi/extensions/context-guard.mjs
```

Le variabili sono lette a runtime ma non esiste un comando per cambiarle: riavvia `pi` dopo averle modificate (`CTX_GUARD_STATE_DIR` è letta alla creazione della sessione).

## 4. Comandi disponibili

Registrati dall'estensione:

- `/context-guard`: mostra `enabled <bool>; capOverride <n|auto>;` seguiti da stato, profilo, modello, limite effettivo, soglie, stima proiettata vs conteggio canonico, ID sessione, percorsi di stato/lock/log, contatori, protezione git, stato compaction automatica.
- `/checkpoint <testo>`: scrive lo stato della sessione in `<id>.md` (nella dir di stato) e svuota la cache di rilettura. Il testo deve avere meno di 50 righe, max 16384 byte, iniziare con `# Checkpoint` e contenere esattamente le 5 sezioni non vuote, in quest'ordine: `## Task`, `## Vincoli`, `## Stato`, `## Verifica`, `## Prossimo step`. Il contenuto di `## Task` deve coincidere **esattamente** con un messaggio utente del branch corrente, altrimenti: `UNKNOWN: task anchor cannot be verified; checkpoint not written.`

Non registrato dall'estensione:

- `/compact`: comando integrato di Pi; l'estensione lo lascia sempre passare (solo la compaction automatica viene annullata).

Sottocomandi di `/context-guard` (stato isolato per sessione, non persistente al riavvio):

- `/context-guard off`: disattiva il guard per la sessione corrente; vengono saltati `tool_result`, `context_with_system`, `turn_start` e `before_provider_request` (quindi anche `ctx.abort()`). Notifica: `Context guard DISABLED for this session (enabled=false).`
- `/context-guard on`: lo riattiva. Notifica: `Context guard enabled for this session (enabled=true).`
- `/context-guard cap <intero positivo>`: fissa il cap della sessione (mai sopra il limite base del modello/profilo) e ricalcola subito le soglie `reset`/`warn`/`stop`. Esempio: `/context-guard cap 100000`.
- `/context-guard cap auto`: torna alla policy automatica.
- Argomenti non validi (es. `cap abc`, `cap` senza valore, sottocomando sconosciuto): errore `Usage: /context-guard [on|off|cap <positive integer|auto>]`.

Nota: se sono impostate `CTX_GUARD_*_TOKENS`, hanno precedenza sulle soglie; con un cap sessione incompatibile le richieste vengono abortite per sicurezza.

Non esiste un comando per cambiare le variabili d'ambiente a caldo né per disattivare l'estensione in modo permanente: per quello avvia `pi` senza `--extension` / rimuovila da `settings.json`.

## 5. Verifica funzionamento

Dalla root del repo:

```sh
node --check .pi/extensions/context-guard.mjs
node --check .pi/extensions/context-session-tools.mjs
```
Atteso: nessun output, exit code 0.

```sh
git diff --check
```
Atteso: nessun output (può comparire un warning LF/CRLF su Windows, non è un errore).

```sh
npm test
# equivale a: node --test test/context-guard.test.mjs test/context-session-tools.test.mjs
```
Atteso: `tests 42`, `pass 42`, `fail 0`.

In Pi: avvia con `--extension ./.pi/extensions/context-guard.mjs`, esegui `/context-guard`. Atteso: notifica `Context guard: enabled true; capOverride auto; state ok|warning|...` con `Automatic compaction disabled; manual /compact allowed; abort BEST-EFFORT.` Se imposti `CTX_GUARD_STATE_DIR`, `state` punta lì e `protection` dice `state dir override`.

## 6. Limiti noti e troubleshooting

- **Hard stop**: oltre la soglia `hardStop` (88% di default) l'estensione chiama `ctx.abort()` prima della richiesta al provider. È `BEST-EFFORT`: provider custom possono ignorarlo.
- **Stima token euristica**: byte UTF-8 del JSON dei messaggi + 64 per messaggio, divisi per 4 e arrotondati per eccesso. Non è un tokenizer né un limite garantito: può sottostimare o sovrastimare il payload. Anche `getContextUsage()` usa dati e stime della sessione e non garantisce il conteggio completo del prossimo payload. Immagini/audio/video: `UNKNOWN`.
- **Media `UNKNOWN`**: se la stima o l'uso canonico non sono verificabili, `/context-guard` mostra `UNKNOWN` e le richieste sono interrotte per sicurezza.
- **Nessuna proiezione automatica**: il checkpoint non attesta copertura semantica; la proiezione/reset automatico non è implementato (la soglia softReset è solo di reporting e, se superata senza proiezione, blocca la richiesta). Soglie non valide = richieste abortite.
- **`400 context_length_exceeded` / `HTTP 502` da auto-compaction** su sessioni già oltre il cap: la summarization riceve l'intera sessione e fallisce. Non insistere: apri una sessione pulita (`/new`), usa `/checkpoint` prima di saturare, lascia disattivata la compaction automatica (default) o devia la summarization su un modello con finestra più grande.
- **`No models available`**: stai usando una agent dir vuota (`PI_CODING_AGENT_DIR` o `--agent-dir` sbagliati). Usa quella configurata (`~/.pi/agent` con `models.json`/`auth.json`).
- **`CTX_GUARD_STATE_DIR must be an absolute path`**: usa un percorso assoluto senza `..`.
- Repo non scrivibile senza `CTX_GUARD_STATE_DIR`: l'estensione non può creare `.pi/state`, `.pi/logs` né aggiornare `.git/info/exclude`; imposta la variabile.
