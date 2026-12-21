---
title: "Avvisi e attività"
summary: "I problemi che richiedono l’intervento di qualcuno e il registro di chi ha fatto cosa."
section: People and security
order: 3
review: ai-reviewed
source: 8c052952756a
---

Entrambe le pagine sono per gli amministratori.

## Avvisi

cf-dam si controlla da solo ogni cinque minuti e genera un **avviso** quando qualcosa richiede l’intervento di qualcuno. Il menu mostra quanti sono aperti accanto ad **Avvisi**.

| Avviso | Cosa significa di solito | Cosa fare |
| --- | --- | --- |
| Un assistente è offline | Un NAS o un computer è spento, in stop o ha perso la connessione di rete. | Controlla che sia acceso. Dopo un cambio di rete, riavvia l’assistente (o il suo container). |
| Un assistente non può leggere una cartella | Il computer o il NAS non gli concede l’accesso: su un Mac gli è stato negato l’accesso a Immagini, a un disco o a un volume di rete. | Su un Mac: **Impostazioni di Sistema → Privacy e sicurezza → File e cartelle** (oppure **Accesso completo al disco**), consenti `node`. Su un NAS: i permessi della cartella. |
| Problemi di archiviazione a lungo termine | Un assistente non è riuscito a copiare gli originali nel bucket di archivio. | L’avviso spiega il motivo: spesso sono i permessi del bucket. |
| Problemi di archiviazione | Gli originali che cf-dam si aspettava non erano dove pensava, oppure un bucket non si può leggere. | Apri **Archiviazione → Controlli**. |
| Backup non riusciti o in ritardo | Il backup giornaliero del catalogo non è stato completato. | Vedi [Backup](/help/backups); controlla il bucket dei backup. |
| Anteprime bloccate | Alcune miniature o anteprime non sono state create. | **Archiviazione → Anteprime → Riprova quelle bloccate**. |
| Foto che non è stato possibile elaborare, o in attesa | Un file non si è potuto leggere (danneggiato, o di un tipo che cf-dam non sa aprire), oppure alcune foto aspettano da più di un giorno perché il lavoro in background non va avanti. | **Vai a** mostra nella libreria quelle non elaborate: caricale di nuovo o rimuovile. Per le foto in attesa, vedi *Lavoro in background* più sotto. |
| La revisione IA ha rinunciato | Il modello di IA ha fallito tre volte su alcune foto; l’avviso riporta il suo ultimo errore. | **Vai a** le mostra nella libreria. Risolta la causa, selezionale e scegli **IA… → Analizza di nuovo**. |
| L’archiviazione si è fermata | Ci sono originali in attesa di essere copiati nell’archivio, e da più di un giorno non ne è stato copiato nessuno. | Controlla la connessione di archiviazione dell’archivio: aprila da **Archiviazione** e premi **Prova**. |
| AWS ha rifiutato il ruolo | Amazon ha rifiutato il ruolo senza chiavi di cf-dam per una connessione di archiviazione: il ruolo o la sua relazione di attendibilità è stato modificato o rimosso. | **Vai a** apre la connessione. Sistema il ruolo in AWS (vedi [Amazon S3](/help/amazon-s3)), poi premi **Prova**. |
| Lavoro in background che non riesce o è fermo | Il lavoro che cf-dam fa ogni minuto (elaborazione, IA, controlli, backup) ha un errore o non è partito. | L’avviso indica quale parte. Se si è fermato del tutto, cerca errori nei log del Worker nella dashboard di Cloudflare, oppure esegui di nuovo il deploy. |

Ogni avviso indica da quando è attivo, e **Vai a** porta alla pagina che lo risolve. Quando il problema è sistemato, l’avviso si chiude da solo e passa in **Risolti nelle ultime due settimane**.

**Ignora** toglie un avviso dal conteggio mentre te ne occupi (o se hai deciso che non importa). Torna nel conteggio se si ripresenta dopo essere stato risolto; **Rimetti nel conteggio** annulla **Ignora**.

### Per email

Quando questo archivio può inviare email (vedi [Email](/help/email)), le persone che vedono gli avvisi ricevono anche un’email quando se ne apre uno nuovo: al massimo una al giorno per ogni tipo di problema, con l’elenco di ciò che è aperto e un link a questa pagina. Non arriva nessuna email quando un assistente desktop smette di farsi sentire (un portatile in stop), né per i problemi con l’email stessa. Disattiva queste email, o riattivale, in **Account → Email sui problemi**.

## Attività

**Attività** è il registro di chi ha effettuato l’accesso e di chi ha cambiato cosa, dal più recente: accessi (anche quelli non riusciti), persone aggiunte o modificate, ruoli, modifiche all’accesso in due passaggi, connessioni di archiviazione, importazioni, eliminazioni, gallerie condivise, revisione IA messa in coda, impostazioni cambiate e lavoro in background come backup e controlli.

Puoi filtrarla per **Tipo** di evento o per **Persona**. È il primo posto dove guardare quando qualcosa è cambiato e non sai come.
