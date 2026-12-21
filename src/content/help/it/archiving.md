---
title: "Archiviare e ripristinare gli originali"
summary: "Tenere una copia sicura ed economica di ogni originale in Amazon Glacier, e recuperare una foto quando ti serve."
section: Where photos are kept
order: 3
review: ai-reviewed
source: ecbbe869a871
---

Un **archivio** è una copia dei tuoi originali in un posto sicuro ed economico, per il giorno in cui un disco si guasta o qualcuno ruba un NAS. **Glacier Deep Archive** di Amazon conserva un terabyte per circa un dollaro al mese. Il rovescio della medaglia è che recuperare un file richiede ore: serve per conservare, non per l’uso quotidiano.

cf-dam può archiviare in due modi, a seconda di dove sono i tuoi originali.

## Originali su un NAS o un computer

L’assistente sul tuo NAS o computer può copiare da solo ogni originale in un bucket S3.

1. Per prima cosa collega un bucket nella pagina **Archiviazione** (vedi [Collegare Amazon S3](/help/amazon-s3)).
2. In **Computer e NAS**, trova l’assistente e, sotto **Archivia gli originali**, premi **Configura l’archiviazione**.
3. Scegli il **Bucket** e la **Classe di archiviazione**: **Deep Archive** per la conservazione più economica.
4. Scegli le ore in cui può lavorare (**Dalle** e **Alle**, secondo l’orologio dell’assistente), ad esempio di notte, e un limite di velocità in Mbps così da non saturare la tua connessione internet. La stessa ora in entrambi i campi significa a qualsiasi ora; 0 Mbps significa nessun limite.
5. Salva.

L’assistente copia ogni originale dopo che è rimasto invariato per un giorno (così non archivia un file che stai ancora modificando) e controlla ogni parte appena arriva. **Legge** soltanto i tuoi file: non li modifica né li elimina mai. Il pannello mostra cosa è stato inviato, cosa manca e quanto tempo ci vorrà, all’incirca.

Ogni copia nel bucket è salvata sotto il numero di catalogo della foto ed è etichettata con il posto in cui si trovava il file: il percorso completo, il nome dell’assistente e la data del file, nei metadati della copia stessa (`cf-dam-path`, `cf-dam-helper` e `cf-dam-modified`, con spazi e lettere accentate scritti come codici del tipo `%20`). Così, anche senza cf-dam, il bucket indica la posizione originale di ogni file. I file identici condividono una sola copia, etichettata con il primo trovato. Un percorso troppo lungo per l’etichetta (oltre circa 2.000 caratteri) viene lasciato fuori, e il file viene archiviato lo stesso.

In qualsiasi momento puoi cambiare le impostazioni con **Modifica** o interrompere con **Smetti di archiviare**. Ciò che è già nel bucket resta lì.

### Quando qualcosa non si può archiviare

Il pannello dice «Tutto ciò che è stabile è archiviato» solo quando è vero. Altrimenti ti dice cosa non va:

- **Il bucket rifiuta.** Il bucket ha respinto l’assistente (il suo ruolo o le sue chiavi hanno smesso di funzionare, il bucket è stato rimosso, oppure AWS era occupato). L’assistente aspetta 15 minuti e riprova, aspettando ogni volta di più, fino a due ore. Nessun file viene penalizzato per questo. Un avviso resta aperto finché il bucket non risponde di nuovo.
- **File che non si sono potuti archiviare.** L’archiviazione di un file non è riuscita tre volte per un motivo legato al file stesso. Il pannello indica l’ultimo e il perché. L’assistente li riprova da solo una volta alla settimana, oppure subito quando premi **Riprovali**. Se modifichi un file, i tentativi ripartono da zero.
- **File che non si sono potuti leggere.** L’assistente non è riuscito ad aprirli, quindi cf-dam non ha una foto per loro e non sono archiviati.
- **File archiviati che non si possono più leggere.** Un file già archiviato non si apre più: un disco che si sta guastando, o qualcosa che l’ha cambiato. La sua copia archiviata è conservata. Controlla il file prima che gli succeda altro.
- **File modificati senza che la data cambiasse.** Una parte di un file è risultata diversa da quella già inviata, anche se data e dimensione sono le stesse. È così che si presenta un disco che si sta guastando, o un programma che scrive dentro i file. L’assistente smette di inviare quel file e ti chiede: **Archiviali così come sono ora** oppure **Tieni le copie nel bucket**. Un file che non ha ancora una copia nel bucket (la sua prima archiviazione era in corso) non ha nulla da tenere, quindi resta bloccato finché non scegli di archiviarlo. Entrambe le scelte vengono registrate in **Attività**.

### Copie precedenti

Quando un file che hai modificato viene archiviato di nuovo, la copia fatta prima resta nel bucket e cf-dam ne tiene traccia: la pagina della foto elenca le sue **Copie precedenti** con le loro date, e il bucket non si può rimuovere da cf-dam finché le contiene. Se in un giorno molti file archiviati cambiano o non si possono più leggere (un ransomware, una sincronizzazione andata storta, un disco che si sta guastando), un avviso lo segnala, così puoi controllare prima che i file cambiati vengano archiviati di nuovo.

Un file grande viene inviato in più parti, nel corso di più notti se serve. Se il bucket chiude un caricamento non finito (può farlo una regola «abort incomplete uploads» più breve di una settimana), l’assistente ricomincia quel file; dopo tre tentativi rinuncia al file e lo segnala. Imposta quella regola a 7 giorni o più.

## Originali già in un bucket

Per una foto il cui originale è in S3, la sua pagina mostra dove si trova e con **Sposta** puoi portarlo in un’altra classe di archiviazione, ad esempio da Standard a Deep Archive.

> Amazon fattura una **permanenza minima**: 30 giorni per le classi IA, 90 giorni per Glacier e 180 giorni per Deep Archive. Spostare una foto prima costa comunque l’intero periodo, quindi sposta solo le foto che sei sicuro di lasciare lì.

## Recuperare una foto da Glacier

Un file in Glacier o Deep Archive non si può aprire subito. Prima Amazon deve riportarne indietro una copia:

1. Apri la pagina della foto. Sotto l’archiviazione dell’originale, scegli la velocità:

   | Velocità | Glacier Flexible Retrieval | Deep Archive | Costo |
   | --- | --- | --- | --- |
   | **Accelerato** | minuti | non disponibile | il più alto |
   | **Standard** | da 3 a 5 ore | entro 12 ore | circa 20 $ per TB da Deep Archive |
   | **Bulk** | da 5 a 12 ore | entro 48 ore | il più basso: circa 2,50 $ per TB da Deep Archive |

2. In **Mantieni ripristinato per**, scegli per quanto tempo tenere la copia ripristinata (dopo, la copia sparisce e l’originale resta archiviato).
3. Premi **Richiedi il ripristino**.

cf-dam controlla il ripristino da solo e ti mostra quando è pronto; **Controlla lo stato** lo verifica subito con Amazon. Una volta ripristinata, la foto si può scaricare come al solito finché la copia non scade.

Le tue miniature e anteprime non sono mai in Glacier: puoi sempre vedere, cercare, assegnare parole chiave e condividere ogni foto, anche quando il suo originale è nell’archivio più profondo.
