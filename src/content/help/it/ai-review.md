---
title: "Revisione IA"
summary: "Far descrivere le tue foto a un modello di IA, quanto costa e come resti tu a decidere cosa scrive."
section: Your photos
order: 5
review: ai-reviewed
source: a55d24fd2733
---

La revisione IA guarda ogni foto e scrive dei suggerimenti: **testo alternativo**, una **didascalia**, una descrizione più lunga di **ciò che ha visto**, l’eventuale **testo nell’immagine** (cartelli, documenti), **parole chiave** suggerite e una nota sulla qualità. Rende ricercabile un grande archivio come nessuno avrebbe il tempo di fare a mano, ed è ciò che legge la [ricerca per significato](/help/search).

Funziona con **Workers AI nel tuo account Cloudflare**. Le tue foto non vengono inviate a nessun’altra azienda e il modello non viene addestrato con esse.

## Decidi tu

Niente di ciò che scrive l’IA sostituisce le tue parole, a meno che tu non lo voglia. Nella [pagina di una foto](/help/photo-page), sotto **Suggerimenti IA**:

- **Usa questo** copia un suggerimento in un campo vuoto; **Sostituisci il mio testo** sovrascrive ciò che c’è.
- Le parole chiave suggerite sono subito ricercabili, contrassegnate come suggerite dall’IA. **✓** ne mantiene una come tua, **×** la scarta, **Mantieni tutte** le mantiene tutte.
- **Analizza** rilancia l’analisi (per esempio dopo che hai cambiato il contesto qui sotto).

Per accettare i suggerimenti di molte foto insieme, selezionale nella libreria e usa **IA…**: **Usa le didascalie IA dove sono vuote**, **Usa il testo alternativo IA dove è vuoto**, **Mantieni le parole chiave IA** oppure **Analizza di nuovo**.

## La pagina Revisione IA

**Revisione IA** (sotto **Configurazione** nel menu) mostra quante foto sono **analizzate**, **in coda**, **mai analizzate** e **non riuscite**, e quanto costa ogni 1.000 foto nel tuo archivio.

### Impostazioni (amministratori)

- **Revisione IA:** attiva o disattiva. Se è disattivata, ogni analisi si ferma; i suggerimenti già fatti restano.
- **Analizza i nuovi caricamenti:** ogni nuova foto viene messa in coda appena ha un’anteprima. Le foto che arrivano da un assistente vanno in coda dopo la prima scansione di una cartella.
- **Modello:** il modello di IA da usare. La pagina indica i punti di forza di ciascuno.
- **Sul tuo lavoro:** una frase su di te, fornita al modello insieme a ogni foto, così le sue parole chiave si adattano al tuo archivio, per esempio *«Fotografo di matrimoni e paesaggi nella Norvegia occidentale»* oppure *«Fotografia di uccelli, soprattutto nelle zone umide della Florida»*.

### Analizzare tutto in una volta

Se alcune foto non sono mai state analizzate, **Analizza l’archivio esistente** indica quante sono e quanto costerà, all’incirca. Premi **Metti in coda** per iniziare. Le foto vengono elaborate in background, alcune alla volta; tu puoi continuare a lavorare. Se l’analisi di una foto non riesce, viene ritentata un paio di volte, poi la foto viene segnata come **non riuscita** con il motivo.

## Persone nelle foto

Accanto alla revisione IA, **Jev** di TypeSafe cerca le persone in ogni nuova foto, e quante sono, per il filtro **Persone** della libreria. È più veloce ed economico della revisione IA (circa 9 centesimi ogni 1.000 foto) e in una prova su 805 foto ha trovato persone in 87, contro le 47 della revisione IA, per lo più piccole figure sullo sfondo. Non scrive testo.

- **Cosa viene inviato:** una copia di 1.024 px di ogni foto, senza nome del file, dati della fotocamera né luogo, va a TypeSafe (api.typesafe.ai). TypeSafe dichiara di non usarla per l’addestramento.
- **Foto precedenti:** il riquadro **Persone nelle foto** di questa pagina conta ciò che è stato trovato (ogni numero apre quelle foto nella libreria) e **Guardare N foto non ancora guardate** si occupa del resto.
- **Interruttori:** con **Cercare persone** disattivato non si invia più nulla a TypeSafe (le risposte già ottenute restano e il filtro continua a funzionare); con **Nelle foto nuove appena arrivano** disattivato, le foto nuove restano in attesa finché non premi il pulsante.
- **Risposte sbagliate:** correggine una nella pagina della foto, o molte insieme nella libreria (selezionale, poi **Persone…**). Jev non cambia mai una risposta impostata a mano, e **Torna alla risposta di Jev** la annulla.
- **Le foto che non è stato possibile guardare** sono elencate con il motivo: troppo piccole, rifiutate da TypeSafe o non riuscite tre volte (con **Riprova**).
- I video non vengono esaminati, né le foto sotto i 280 pixel per lato.

## Quanto costa

Workers AI si paga in **neuroni**. Cloudflare offre gratis 10.000 neuroni al giorno, poi addebita 0,011 $ ogni 1.000.

Un esempio reale: la revisione di 662 foto di uccelli ha consumato circa 30.000 neuroni, circa **33 centesimi**, oppure circa 22 centesimi tolta la quota gratuita giornaliera. Sono più o meno 50 centesimi ogni 1.000 foto. La pagina Revisione IA mostra la cifra per il tuo archivio.

## Quanto funziona bene?

Riconosce bene cosa c’è in un’immagine (*un airone cenerino in piedi in acqua bassa tra le canne*) e legge bene il testo. Non sa chi sono le persone, il nome dei luoghi che non riesce a leggere, né la storia dietro una foto. Quelle cose le aggiungi tu. Considera le sue parole chiave come una prima bozza, e il suo testo alternativo come una traccia da rivedere.
