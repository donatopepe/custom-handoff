# Installazione di Pi context guard

Estensione locale per Pi Agent. Su Windows l'installazione isolata qui sotto mantiene stato e spill fuori dai repository.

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

### Sessioni Pi nel progetto

Pi salva la cronologia in file `.jsonl` e sceglie la directory prima di caricare l'estensione. Il guard salva nel file Pi anche il confine FIFO: non può spostare da solo la sessione selezionata. Per usare una nuova sessione nella cartella da cui avvii Pi:

```sh
pi --session-dir .pi/state/pi-sessions
```

In alternativa, unisci questa impostazione a `~/.pi/agent/settings.json`, senza sovrascrivere le altre impostazioni. Il percorso relativo vale per ogni directory da cui avvii Pi:

```json
{
  "sessionDir": ".pi/state/pi-sessions"
}
```

Puoi invece impostarla in `.pi/settings.json` per un singolo progetto: quel file prevale sulle impostazioni globali. Questo repository la contiene già; un pacchetto installato globalmente non modifica le impostazioni degli altri progetti. `--session-dir` e `PI_CODING_AGENT_SESSION_DIR` hanno precedenza. La directory deve essere scrivibile: il fatto che sia il progetto corrente non garantisce i permessi. Aggiungi `.pi/state/` e `.pi/logs/` al `.gitignore` di ogni progetto: sessioni e output possono contenere dati sensibili. Su macOS/Linux avvia Pi dopo `umask 077` per limitare i permessi dei nuovi file e delle nuove directory; controlla separatamente quelli già esistenti. Lo stato e i log del guard sono già nel progetto per default, salvo `CTX_GUARD_STATE_DIR`.

Le sessioni esistenti non vengono spostate automaticamente. Un `--session <vecchio-percorso>` continua ad aprire quel file e richiede i relativi permessi. `/context-guard` mostra `Pi session file` separatamente da `state`, `lock` e `logs` del guard. Se un file preesistente restituisce `EACCES`, verifica proprietà, permessi e ACL sulla macchina interessata prima di recuperarne la cronologia; non cancellarlo.

### Windows: installazione globale isolata

Dalla root del repository, in PowerShell, copia i due moduli in una cartella dedicata e configura una directory privata fuori dai repository. Controlla prima eventuali registrazioni o copie precedenti: usa una sola istanza dell'estensione, altrimenti gli hook possono essere eseguiti più volte.

```powershell
$agent = Join-Path $HOME '.pi\agent'
$ext = Join-Path $agent 'extensions\context-guard-isolated'
$state = Join-Path $agent 'context-guard-private'
New-Item -ItemType Directory -Force $ext, $state | Out-Null
$sid = [System.Security.Principal.WindowsIdentity]::GetCurrent().User.Value
& icacls.exe $state /inheritance:r /grant:r "*${sid}:(OI)(CI)F" '*S-1-5-18:(OI)(CI)F'
if ($LASTEXITCODE -ne 0) { throw 'Impossibile impostare ACL private' }
& icacls.exe $state
Copy-Item .pi\extensions\context-guard.mjs, .pi\extensions\context-session-tools.mjs $ext
```

Verifica che l'ACL mostrata contenga solo l'utente corrente e `SYSTEM`. Se contiene altre voci esplicite, rimuovile con `icacls` prima di continuare. I file di spill possono contenere dati sensibili. Non applicare questi comandi a directory condivise o di progetto.

Crea `<agent-dir>\extensions\context-guard-isolated\index.mjs` con questo contenuto. Imposta `CTX_GUARD_STATE_DIR` nel processo Pi, senza dipendere dalla shell di avvio:

```js
import { join } from "node:path";
import { homedir } from "node:os";
import contextGuard from "./context-guard.mjs";

export default function (pi) {
  process.env.CTX_GUARD_STATE_DIR = join(homedir(), ".pi", "agent", "context-guard-private");
  return contextGuard(pi);
}
```

Aggiungi `./extensions/context-guard-isolated/index.mjs` all'array `extensions` di `<agent-dir>\settings.json`, conservando le altre voci e rimuovendo eventuali registrazioni precedenti di context guard. Se usi un agent dir diverso da `$HOME\.pi\agent`, modifica anche il percorso nel wrapper. Non registrare contemporaneamente `index.mjs` e `context-guard.mjs`.

```powershell
node --check "$ext\index.mjs"
node --check "$ext\context-guard.mjs"
node --check "$ext\context-session-tools.mjs"
```

Riavvia Pi, esegui `/context-guard` e verifica che `state` e `logs` siano sotto `context-guard-private` e che `protection` riporti `state dir override`. Per aggiornare, copia nuovamente entrambi i moduli e riavvia Pi. Lo stato già creato non viene cancellato.

### Da GitHub (qualsiasi PC)

```sh
pi install git:github.com/donatopepe/custom-handoff
```

`package.json` dichiara `pi.extensions`, quindi Pi carica `.pi/extensions/context-guard.mjs` dal clone. Senza `CTX_GUARD_STATE_DIR`, stato e log vanno nel progetto aperto e `.git/info/exclude` può essere aggiornato. Imposta la variabile (percorso assoluto) per tenerli fuori. Riavvia Pi e verifica con `/context-guard`.

### Caricamento temporaneo

```sh
pi --extension ./.pi/extensions/context-guard.mjs
```

Senza `CTX_GUARD_STATE_DIR`, stato e log vengono creati nel progetto e può essere aggiornato `.git/info/exclude`. Imposta la variabile prima di avviare Pi per evitarlo. Se `<cwd>/.pi` è un symlink, non viene seguito: senza variabile, stato e log vanno in `~/.local/state/ctx-guard`.

## 3. Variabili d'ambiente

Tutte lette dal codice; valori numerici = interi positivi (`^[1-9]\d*$`), altrimenti errore segnalato e default usato.

| Variabile | Default | Effetto |
| --- | --- | --- |
| `CTX_GUARD_STATE_DIR` | non impostata: `.pi/state/sessions/` e `.pi/logs/<id>/` nel cwd | Percorso **assoluto** (no `..`, no root del filesystem) per stato, lock, log e spill. Se impostata, `.git/info/exclude` non viene modificato. |
| `PI_CONTEXT_GUARD_ALLOW_COMPACTION` | disattivata | `1` riattiva la compaction automatica `threshold`/`overflow`. Qualsiasi altro valore = disattivata. |
| `CTX_GUARD_MAX_TOOL_LINES` | `150` | Righe massime per output di tool prima del troncamento (output completo salvato in spill). |
| `CTX_GUARD_MAX_TOOL_BYTES` | `16384` | Byte massimi per output di tool. |
| `CTX_GUARD_PROFILE` | `auto` | `auto`, `openai` (cap 272000) o `claude` (cap 200000). |
| `CTX_GUARD_RESET_TOKENS`, `CTX_GUARD_WARN_TOKENS`, `CTX_GUARD_STOP_TOKENS` | 50% / 75% / 88% del limite effettivo | Soglie in token; devono essere strettamente crescenti e sotto il limite effettivo. |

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
- `/checkpoint <testo>`: salva lo stato della sessione in `<id>.md` e svuota la cache di rilettura. È facoltativo: non riduce il contesto, non sblocca un hard stop e non è necessario per continuare dopo `softReset`. Il testo deve avere meno di 50 righe, max 16384 byte, iniziare con `# Checkpoint` e contenere esattamente le 5 sezioni non vuote, in quest'ordine: `## Task`, `## Vincoli`, `## Stato`, `## Verifica`, `## Prossimo step`. Il contenuto di `## Task` deve coincidere **esattamente** con un messaggio utente del branch corrente, altrimenti: `UNKNOWN: task anchor cannot be verified; checkpoint not written.`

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
Atteso: tutti i test passano, `fail 0`.

In Pi: avvia con `--extension ./.pi/extensions/context-guard.mjs`, esegui `/context-guard`. Atteso: notifica `Context guard: enabled true; capOverride auto; state ok|warning|...` con `Automatic compaction disabled; manual /compact allowed; abort BEST-EFFORT.` Se imposti `CTX_GUARD_STATE_DIR`, `state` punta lì e `protection` dice `state dir override`.

## 6. Limiti noti e troubleshooting

- **Hard stop**: oltre la soglia `hardStop` (88% di default) l'estensione chiama `ctx.abort()` prima della richiesta al provider. È `BEST-EFFORT`: provider custom possono ignorarlo.
- **Stima token euristica**: byte UTF-8 del JSON dei messaggi + 64 per messaggio, divisi per 4 e arrotondati per eccesso. Non è un tokenizer né un limite garantito: può sottostimare o sovrastimare il payload. Anche `getContextUsage()` usa dati e stime della sessione e non garantisce il conteggio completo del prossimo payload. Immagini/audio/video: `UNKNOWN`.
- **Media `UNKNOWN`**: se la stima del payload non è calcolabile (es. immagini/audio/video) o le soglie non sono valide, le richieste sono interrotte. Un uso canonico assente (es. subito dopo `/compact`) non blocca: conta la stima del payload.
- **FIFO sopra `softReset`**: l'hook `context_with_system` invia al modello una copia del transcript senza i gruppi di messaggi completi più vecchi, fino a scendere sotto il 70% di `softReset` così il taglio resta fermo per più turni (le coppie toolCall/toolResult restano unite; system e ultimo compito utente restano sempre). La cronologia della sessione non viene modificata. Il confine è salvato come entry `context-guard-fifo`: i messaggi esclusi non rientrano dopo restart/resume. Le istruzioni vecchie possono essere dimenticate; la cache del prompt del provider viene invalidata. Se la FIFO non scende sotto `softReset` l'estensione avvisa soltanto: usa `/compact` o `/new` prima dell'hard stop. `/checkpoint` non è richiesto e non riduce il contesto. Soglie non valide = richieste abortite.
- **`400 context_length_exceeded` / `HTTP 502` da auto-compaction** su sessioni già oltre il cap: la summarization riceve l'intera sessione e fallisce. Non insistere: apri una sessione pulita (`/new`), usa `/checkpoint` prima di saturare, lascia disattivata la compaction automatica (default) o devia la summarization su un modello con finestra più grande.
- **`No models available`**: stai usando una agent dir vuota (`PI_CODING_AGENT_DIR` o `--agent-dir` sbagliati). Usa quella configurata (`~/.pi/agent` con `models.json`/`auth.json`).
- **`CTX_GUARD_STATE_DIR must be an absolute path`**: usa un percorso assoluto senza `..`.
- **`Windows ACL is not private`**: verifica ACL e identità con `icacls` e `whoami`; aggiorna entrambi i moduli installati. Il confronto dei nomi Windows non distingue maiuscole e minuscole.
- Repo non scrivibile senza `CTX_GUARD_STATE_DIR`: l'estensione non può creare `.pi/state`, `.pi/logs` né aggiornare `.git/info/exclude`; imposta la variabile.
