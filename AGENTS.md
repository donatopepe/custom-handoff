# Regole operative desiderate per futura integrazione

Queste sono regole proposte per l'integrazione futura: non attestano funzioni già attive né il comportamento runtime corrente.

## Delega e resoconti
- Delega esplorazione, ricerche, analisi di log e debug complesso a un `pi-subagent` con modello `Omniroute-MacMini/coding-fallback-200k`.
- Il resoconto della delega deve essere di 15–20 righe, includere riferimenti `file:riga`, causa e fix, esito esplicito `PASS`/`FAIL` e prossimo step.

## Contesto, stato e recupero
- Recupera il contesto in modo chirurgico: leggi intervalli di righe o cerca pattern mirati; amplia solo se le prove lo richiedono. Per build/test filtra l'output agli errori pertinenti e al relativo contesto.
- Mantieni un file per sessione in `.pi/state/sessions/<sessionId>.md`, sotto 50 righe. A ogni `/checkpoint` riscrivilo pulitamente con lo stato corrente, senza appendere duplicati.
- Procedi per micro-step: una modifica verificabile alla volta, poi controlla l'esito.
- Se lo stesso errore ricorre una seconda volta, fermati subito; registra `file:riga`/errore, la strada scartata e il motivo, quindi aggiorna lo stato e invoca `/checkpoint`.

## Compaction desiderata
- Per la futura integrazione, mantieni disattivata di default la compaction automatica `threshold`/`overflow`; `/compact` resta un'azione manuale. Questa è una policy richiesta, non una dichiarazione sulla configurazione attiva.

## Confini del contesto

| Stato | Regola desiderata |
| --- | --- |
| Attivo | Obiettivo, decisioni e prove verificate presenti nel contesto della sessione corrente; distinguili da ipotesi. |
| Fuori contesto | Log completi, file o decisioni non esaminati in questa sessione; non darli per ricordati o verificati, recuperali con intervalli/pattern mirati. |
