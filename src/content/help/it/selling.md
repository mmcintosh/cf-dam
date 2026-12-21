---
title: "Vendere foto"
summary: "Permettere ai clienti di acquistare file digitali dalla loro galleria: collegare Stripe, listini prezzi, ordini, rimborsi e di cosa sei responsabile."
section: Sharing
order: 5
review: ai-reviewed
source: 43b5d0e7ac24
---

I clienti possono acquistare file digitali dalla loro galleria e pagare con Stripe, sul tuo account Stripe. I soldi vanno a te; cf-dam non prende commissioni. Le stampe arriveranno più avanti.

## Cosa ti serve

- Un account **Stripe** (stripe.com). Prova prima tutto con la **modalità test** di Stripe: non si muovono soldi veri, e cf-dam mostra **Modalità test** mentre è attiva.
- Essere pronto ad agire come venditore: IVA o imposte sulle vendite, rimborsi e ricevute spettano a te. Stripe può calcolare e riscuotere le imposte per te, ma registrazione e dichiarazioni le fai tu.

## Collegare Stripe

In **Lavoro per i clienti → Ordini**, la sezione **Vendita** ti guida passo per passo (solo amministratori):

1. In Stripe, in **Developers → API keys**, crea una **chiave limitata** che possa scrivere Checkout Sessions e leggere Charges e Payment Intents. Incollala in **Chiave limitata Stripe**.
2. In Stripe, in **Developers → Webhooks**, aggiungi un endpoint all’indirizzo mostrato, con gli eventi elencati accanto.
3. Copia il **signing secret** di quell’endpoint (inizia con `whsec_`) in **Signing secret del webhook**, premi **Salva** e poi **Verifica**.

La chiave e il secret vengono conservati cifrati, non vengono mai più mostrati e restano fuori dai backup del catalogo (inseriscili di nuovo dopo un ripristino in una nuova installazione). In **Tu, il venditore**, scegli la **Valuta** (non si può cambiare una volta che prezzi o ordini la usano), il **Nome dell’attività** e le **Condizioni e rimborsi** mostrati nella pagina di pagamento di Stripe.

## Listini prezzi

Un listino indica quanto costano **Piccola**, **Grande** e **Dimensione originale**, e quanto costa acquistare insieme **Tutte le foto** di una galleria. Lascia vuoto un prezzo per non vendere quella dimensione. Crea quanti listini vuoi (per i matrimoni, per i ritratti…), poi scegline uno per una galleria, sotto il suo link, in **Vende con**.

- Una dimensione che la galleria offre già gratis non è in vendita in quella galleria.
- **Piccola** e **Grande** sono ricavate dalla foto così come la vedono i clienti (con la tua rotazione e il tuo ritaglio), senza filigrana.
- **Dimensione originale** è il file originale, quindi viene offerta solo per originali JPEG e PNG che non hai ruotato né ritagliato in cf-dam, e solo se l’originale è leggibile subito (non su un NAS, non nell’archivio a freddo).

## Cosa vedono i clienti

Nella galleria, la vista grande di una foto ha **Acquista…** con ogni dimensione e il suo prezzo, e in cima alla galleria c’è **Acquista tutte le foto** quando l’opzione ha un prezzo. Pagano sulla pagina di pagamento di Stripe (carta, Apple Pay, Google Pay, Link) e tornano alla loro **pagina dell’ordine**: il suo indirizzo è il loro link ai file, su qualsiasi dispositivo. La galleria mostra anche cosa hanno acquistato, nel browser con cui l’hanno acquistato.

## Ordini

**Lavoro per i clienti → Ordini** elenca cosa è stato acquistato: quando, da chi, da quale galleria, il totale e il suo stato.

- **Pagato**: i download funzionano.
- **Da controllare**: per Stripe risulta pagato, ma l’importo non corrisponde a quanto ordinato. Non si può scaricare nulla finché non hai controllato; risolvi in Stripe (rimborso, o contatta il cliente).
- **Rimborsato** e **Contestato**: i download si fermano. Fai i rimborsi nella tua dashboard di Stripe; l’ordine qui si aggiorna da solo.
- **In pagamento** e **Non pagato**: un cliente ha lasciato la pagina di pagamento; non è stato addebitato nulla.

Se il messaggio di Stripe su un pagamento va perso, cf-dam verifica direttamente con Stripe qualche minuto dopo, così un ordine pagato non resta mai bloccato.
