---
title: "Backup e ripristino del catalogo"
summary: "Copie giornaliere del catalogo, come ripristinarlo in una nuova installazione e il controllo delle anteprime."
section: Where photos are kept
order: 4
review: ai-reviewed
source: d5ae7159d314
---

Gli **originali** delle tue foto sono protetti dal luogo in cui li conservi (vedi [Archiviare e ripristinare gli originali](/help/archiving)). Il **catalogo** (dettagli di ogni foto, parole chiave, didascalie, valutazioni, album, gallerie e persone) è protetto dai **backup del catalogo**.

## Attivare i backup

In **Archiviazione**, sotto **Backup del catalogo**:

1. **Esegui il backup su:** scegli un bucket. Va bene qualsiasi bucket collegato; quello integrato c’è già.
2. **Ogni giorno alle:** l’ora (in UTC; cf-dam mostra accanto la tua ora locale).
3. **Conserva per:** quanti giorni di backup tenere. Quelli più vecchi vengono eliminati, ma mai il più recente.
4. Premi **Salva**. Il primo backup parte entro un minuto; **Esegui ora il backup** ne avvia uno in qualsiasi momento.

> **Se puoi, usa un bucket fuori da Cloudflare.** Il bucket integrato è nello stesso account Cloudflare del catalogo: protegge dagli errori, ma non dalla perdita dell’account. Un bucket in Amazon S3 (o Backblaze B2, Wasabi…) protegge da entrambi.

### Cosa c’è in un backup, e cosa no

| C’è | Non c’è |
| --- | --- |
| Dettagli di ogni foto, parole chiave, didascalie, valutazioni, etichette | I file originali (sono dove li conservi tu) |
| Album, gallerie clienti, i loro visitatori e le loro scelte | Password, passkey, codici dell’accesso in due passaggi, accessi |
| Utenti e relativi ruoli | Chiavi API |
| Parole chiave, preimpostazioni, impostazioni, connessioni degli assistenti | Miniature e anteprime (vengono ricreate) |

Siccome le password non sono nel backup, dopo un ripristino tutti ricevono una nuova password.

## Ripristinare il catalogo

Un ripristino va in un cf-dam **nuovo e vuoto** (ad esempio se ricominci da capo in un nuovo account Cloudflare):

1. Installa cf-dam come al solito. Nella prima pagina, scegli **Ripristina da un backup** invece di **Inizia un nuovo archivio**.
2. Indica **Dove sono i backup**: l’archiviazione integrata di questa installazione, se li ha ancora, oppure un bucket S3. Bastano chiavi di sola lettura; vengono conservate solo fino alla fine del ripristino.
3. **Scegli un backup** dall’elenco e crea il primo amministratore.

Il ripristino avviene in background e puoi seguirlo nella pagina. Se si ferma (per un problema di rete, ad esempio), premi **Riprova**: riprende da dove si era fermato.

Dopo un ripristino:

- Gli **assistenti** sul tuo NAS e sui tuoi computer si abbinano di nuovo e ritrovano le loro voci, così non inviano tutto due volte. Le foto che un assistente ha inviato dopo il backup vengono inviate di nuovo dall’assistente stesso, come foto nuove. Vedi [Computer e NAS](/help/computers-and-nas).
- **Miniature e anteprime** vengono ricreate: dagli originali dove cf-dam può leggerli, e dagli assistenti per gli originali su un NAS.

### Ciò che un ripristino non può riportare

Un backup copia una tabella dopo l’altra, per ore se il catalogo è grande, mentre si continua a lavorare. Quindi non fotografa un singolo istante: può contenere alcune righe senza ciò a cui appartengono, come una parola chiave suggerita dalla revisione IA dopo che le parole chiave erano già state copiate, o una foto trovata da un assistente nel frattempo. Un ripristino lascia fuori queste righe, o svuota un collegamento a qualcosa di più recente del backup, e alla fine indica quante sono:

- **Righe lasciate fuori**, tabella per tabella.
- **Collegamenti svuotati**: per esempio, un album il cui lavoro è più recente del backup torna senza il suo lavoro.
- **Foto senza originale**: le loro posizioni erano più recenti del backup. Un assistente configurato mentre si faceva il backup aggiunge di nuovo i suoi file come foto nuove; puoi poi trovare le vecchie copie con il filtro **Originale assente ovunque** della libreria ed eliminarle.
- **Un backup incompleto**: un backup che contiene meno righe di quante ne indichi potrebbe essere danneggiato. Se manca qualcosa, ripristinane uno precedente.

## Il controllo delle anteprime

In **Archiviazione**, sotto **Anteprime**, **Controlla ogni anteprima** verifica nell’archiviazione integrata ogni miniatura e anteprima, e ricrea quelle che mancano. Con un milione di foto ci vogliono alcune ore e costa ben meno di un dollaro. **Riprova quelle bloccate** ritenta quelle che non è stato possibile creare.

Di solito non ti serve: cf-dam si accorge di un’anteprima mancante la prima volta che qualcuno la apre. Serve dopo un ripristino, o per stare tranquilli.

**Ricrea ogni anteprima** ricrea la miniatura e l’anteprima di ogni foto, come cf-dam le crea ora: da novembre 2026 sono un po’ più nitide. Le foto di cui cf-dam può leggere l’originale vengono ricreate qui, poche alla volta; ognuna costa due trasformazioni di Cloudflare Images. Le foto su un NAS o un computer le ricrea il loro assistente, senza costi. Le foto che ora non si possono ricreare bene (un originale solo in archivio, un file RAW caricato dal sito) mantengono quelle attuali. Finché non arriva una nuova anteprima, si vede quella vecchia. Dopo, i volti vengono cercati di nuovo nelle foto, e i nomi che hai assegnato vengono mantenuti.
