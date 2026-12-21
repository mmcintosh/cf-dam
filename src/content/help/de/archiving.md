---
title: "Originale archivieren und wiederherstellen"
summary: "Eine sichere, günstige Kopie jedes Originals in Amazon Glacier aufbewahren und ein Foto zurückholen, wenn du es brauchst."
section: Where photos are kept
order: 3
review: ai-reviewed
source: ecbbe869a871
---

Ein **Archiv** ist eine Kopie deiner Originale an einem sicheren, günstigen Ort, für den Tag, an dem eine Festplatte ausfällt oder ein NAS gestohlen wird. Amazons **Glacier Deep Archive** bewahrt ein Terabyte für etwa einen Dollar im Monat auf. Der Haken: Eine Datei zurückzuholen dauert Stunden. Es ist also zum Aufbewahren gedacht, nicht für den Alltag.

cf-dam kann auf zwei Arten archivieren, je nachdem, wo deine Originale liegen.

## Originale auf einem NAS oder Computer

Der Helfer auf deinem NAS oder Computer kann jedes Original selbst in einen S3-Bucket kopieren.

1. Verbinde zuerst auf der Seite **Speicher** einen Bucket (siehe [Amazon S3 verbinden](/help/amazon-s3)).
2. Such auf **Computer und NAS** den Helfer und drück unter **Originale archivieren** auf **Archivierung einrichten**.
3. Wähle den **Bucket** und die **Speicherklasse**: **Deep Archive** für die günstigste Aufbewahrung.
4. Wähle die Stunden, in denen er arbeiten darf (**Von** und **Bis**, nach der Uhr des Helfers), zum Beispiel nachts, und ein Geschwindigkeitslimit in Mbit/s, damit er deine Internetverbindung nicht auslastet. Steht in beiden dieselbe Uhrzeit, darf er jederzeit arbeiten; 0 Mbit/s heißt ohne Limit.
5. Speichere.

Der Helfer kopiert jedes Original, sobald es einen Tag lang unverändert ist (damit er keine Datei archiviert, die du noch bearbeitest), und prüft jeden Teil beim Eintreffen. Er **liest** deine Dateien nur: Er ändert oder löscht sie nie. Der Bereich zeigt, was schon gesendet ist, was noch fehlt und ungefähr wie lange es dauert.

Jede Kopie im Bucket wird unter der Katalognummer des Fotos gespeichert und trägt in ihren eigenen Metadaten, wo die Datei lag: ihren vollständigen Pfad, den Namen des Helfers und das Datum der Datei (`cf-dam-path`, `cf-dam-helper` und `cf-dam-modified`, wobei Leerzeichen und Akzente als Codes im Stil von `%20` geschrieben werden). So sagt der Bucket auch ohne cf-dam, wohin jede Datei gehört. Identische Dateien teilen sich eine Kopie, die mit den Angaben der zuerst gefundenen beschriftet ist. Ein Pfad, der zu lang für die Beschriftung ist (über etwa 2.000 Zeichen), wird weggelassen, und die Datei wird trotzdem archiviert.

Mit **Ändern** passt du die Einstellungen jederzeit an, mit **Archivierung beenden** hörst du auf. Was schon im Bucket liegt, bleibt dort.

### Wenn sich etwas nicht archivieren lässt

Der Bereich sagt „Alles Ruhende ist archiviert“ nur, wenn das auch stimmt. Sonst sagt er dir, was nicht stimmt:

- **Der Bucket lehnt ab.** Der Bucket hat den Helfer abgewiesen (seine Rolle oder Schlüssel funktionieren nicht mehr, der Bucket wurde entfernt, oder AWS war ausgelastet). Der Helfer wartet 15 Minuten und versucht es erneut; die Wartezeit wird jedes Mal länger, bis zu zwei Stunden. Keiner Datei wird das angelastet. Eine Warnung bleibt offen, bis der Bucket wieder antwortet.
- **Dateien konnten nicht archiviert werden.** Eine Datei ist dreimal gescheitert, aus einem Grund, der bei ihr selbst liegt. Der Bereich nennt die letzte und den Grund. Der Helfer versucht diese Dateien einmal pro Woche von selbst erneut, oder sofort, wenn du **Erneut versuchen** drückst. Bearbeitest du eine Datei, beginnen ihre Versuche wieder von vorn.
- **Dateien konnten nicht gelesen werden.** Der Helfer konnte sie nicht öffnen, also hat cf-dam kein Foto für sie, und sie sind nicht archiviert.
- **Archivierte Dateien lassen sich nicht mehr lesen.** Eine archivierte Datei lässt sich nicht mehr öffnen, etwa wegen einer ausfallenden Festplatte oder weil etwas sie verändert hat. Ihre archivierte Kopie bleibt erhalten. Prüf die Datei, bevor ihr noch etwas anderes passiert.
- **Dateien wurden verändert, ihr Datum aber nicht.** Ein Teil einer Datei weicht von dem ab, was schon gesendet wurde, obwohl Datum und Größe gleich sind. So sieht eine ausfallende Festplatte aus oder ein Programm, das in Dateien schreibt. Der Helfer sendet diese Datei nicht weiter und fragt dich: **So archivieren, wie sie jetzt sind** oder **Die Kopien im Bucket behalten**. Eine Datei, die noch keine Kopie im Bucket hat (ihre erste Archivierung lief gerade), hat nichts zu behalten; sie bleibt also zurückgehalten, bis du sie archivieren lässt. Beide Entscheidungen werden unter **Aktivität** festgehalten.

### Frühere Kopien

Wird eine Datei, die du bearbeitet hast, erneut archiviert, bleibt die vorher erstellte Kopie im Bucket, und cf-dam merkt sie sich: Die Seite des Fotos führt sie mit Datum unter **Frühere Kopien** auf, und der Bucket lässt sich nicht aus cf-dam entfernen, solange er sie enthält. Ändern sich an einem Tag viele archivierte Dateien oder lassen sie sich nicht mehr lesen (Ransomware, eine schiefgelaufene Synchronisierung, eine ausfallende Festplatte), sagt dir eine Warnung Bescheid, damit du nachsehen kannst, bevor die geänderten Dateien erneut archiviert werden.

Eine große Datei wird bei Bedarf in Teilen über mehrere Nächte gesendet. Beendet der Bucket einen unfertigen Upload (eine Regel „Unvollständige Uploads abbrechen“ mit weniger als einer Woche kann das), fängt der Helfer diese Datei neu an; nach dem dritten Mal gibt er die Datei auf und meldet das. Stell diese Regel auf 7 Tage oder mehr.

## Originale, die schon in einem Bucket liegen

Bei einem Foto, dessen Original in S3 liegt, zeigt seine Seite, wo es ist, und mit **Verschieben** bringst du es in eine andere Speicherklasse, zum Beispiel von Standard nach Deep Archive.

> Amazon berechnet eine **Mindestdauer**: 30 Tage für die IA-Klassen, 90 Tage für Glacier und 180 Tage für Deep Archive. Verschiebst du ein Foto früher wieder heraus, kostet es trotzdem den ganzen Zeitraum. Verschieb also nur Fotos, bei denen du sicher bist, dass du sie in Ruhe lässt.

## Ein Foto aus Glacier zurückholen

Eine Datei in Glacier oder Deep Archive lässt sich nicht sofort öffnen. Amazon muss erst eine Kopie zurückholen:

1. Öffne die Seite des Fotos. Wähle beim Speicher des Originals, wie schnell es gehen soll:

   | Geschwindigkeit | Glacier Flexible Retrieval | Deep Archive | Kosten |
   | --- | --- | --- | --- |
   | **Expedited** | Minuten | nicht verfügbar | am höchsten |
   | **Standard** | 3 bis 5 Stunden | innerhalb von 12 Stunden | etwa 20 $ pro TB aus Deep Archive |
   | **Bulk** | 5 bis 12 Stunden | innerhalb von 48 Stunden | am niedrigsten: etwa 2,50 $ pro TB aus Deep Archive |

2. Wähle unter **Verfügbar halten für**, wie lange die Kopie bleiben soll (danach verschwindet die Kopie, und das Original bleibt archiviert).
3. Drück **Wiederherstellung anfordern**.

cf-dam verfolgt die Wiederherstellung selbst und zeigt, wann sie fertig ist; **Status prüfen** fragt sofort bei Amazon nach. Nach der Wiederherstellung lässt sich das Foto wie gewohnt herunterladen, bis die Kopie abläuft.

Deine Vorschaubilder und Vorschauen liegen nie in Glacier: Du kannst jedes Foto immer sehen, durchsuchen, verschlagworten und teilen, auch wenn sein Original im tiefsten Archiv liegt.
