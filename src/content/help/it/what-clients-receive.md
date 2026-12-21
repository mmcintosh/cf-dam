---
title: "Cosa ricevono i clienti"
summary: "Cosa c’è nei file che i clienti scaricano o acquistano da una galleria, cosa possono leggere nella pagina e cosa controllare prima di inviare un link."
section: Sharing
order: 6
review: ai-reviewed
source: b8678ddf83a1
---

Una galleria mostra le tue foto, ma un file scaricato può contenere più dell’immagine. Questa pagina elenca cosa ricevono i clienti, così con il file non esce nulla che volevi tenere privato.

## Nella pagina della galleria

- **Titoli, didascalie e testi alternativi** sono visibili a chiunque apra il link. Una didascalia come «Lily, 4 anni, con la nonna» nomina delle persone, quindi controlla le didascalie prima di condividere un album.
- **I nomi dei file** si vedono solo con **Mostra i nomi dei file** attivo.
- **Le persone che hai nominato** in cf-dam vengono mostrate solo alla coppia a cui è destinata la galleria, con i nomi che scegli, se imposti la galleria in questo modo (vedi [Persone in una galleria cliente](/help/people-in-galleries)). Parole chiave, valutazioni, luoghi sulla mappa e note non vengono mai mostrati.

## Nomi dei file

Con **Mostra i nomi dei file** disattivato, niente di ciò che riceve un cliente porta il vero nome del file. I download prendono il nome dalla galleria e dalla posizione della foto al suo interno, per esempio `matrimonio-rossi-042.jpg`. Gli ordini e le ricevute di Stripe la indicano come **Foto 42**. Se è attivo, i file mantengono il loro vero nome.

## Dimensioni Piccola e Grande

I download nelle dimensioni Piccola e Grande sono JPEG che cf-dam crea dalla foto, con le tue modifiche (ritagli e rotazioni) e la filigrana se la galleria ne ha una. Non contengono nulla del file originale tranne il tuo **autore** e la tua **nota di copyright**, presi dai campi Diritti della foto in cf-dam. Se li cambi, il download successivo riporta quelli nuovi.

## Originali

Un originale scaricato è il file com’è stato caricato, **ripulito** all’uscita quando è un JPEG o un PNG:

- **Rimossi:** i nomi delle persone (comprese le aree dei volti di Lightroom), didascalie e descrizioni, parole chiave, valutazioni, commenti, la posizione GPS, il nome del proprietario della fotocamera, le note private del produttore (alcune contengono nomi assegnati dal riconoscimento facciale) e le credenziali dei contenuti (C2PA).
- **Mantenuti:** l’immagine stessa, intatta; le impostazioni della fotocamera e la data; il tuo **autore** e la tua **nota di copyright**, dai campi Diritti della foto in cf-dam.
- **Le foto HDR dei telefoni**, che nascondono una seconda immagine nel file, arrivano come immagine standard.
- **Nessuna modifica fatta in cf-dam.** Se qui hai tagliato fuori qualcuno con un ritaglio, nell’originale c’è ancora.

Se un file non si può ripulire con certezza, non viene inviato affatto: al cliente viene chiesto di contattarti e **Attività** indica di quale galleria si tratta.

**Invia gli originali esattamente come archiviati** (nelle impostazioni della galleria, in Download) invia gli originali intatti, con tutto ciò che il tuo programma e la tua fotocamera ci hanno scritto. Usalo solo dopo aver controllato cosa include la tua esportazione. In Lightroom, l’impostazione **Metadati** dell’esportazione può includere solo copyright e recapiti.

Anche i download a pagamento in **Dimensione originale** sono originali, ripuliti allo stesso modo, e venduti solo per foto JPEG e PNG senza modifiche in cf-dam.

Gli originali arrivano sempre da cf-dam stesso. Anche se sono archiviati su Amazon S3, il cliente non riceve mai un link al tuo bucket.

## Altri tipi di file

Le foto RAW, TIFF, HEIC, WebP, AVIF e GIF e i video vengono sempre inviati come sono archiviati, senza pulizia, qualunque sia l’impostazione della galleria. Le foto da telefono (HEIC) e i video contengono spesso la posizione GPS.

## Vedi anche

- [Gallerie clienti](/help/client-galleries)
- [Vendere foto](/help/selling)
- [Persone nelle foto](/help/people-in-photos)
- [Persone in una galleria cliente](/help/people-in-galleries)
