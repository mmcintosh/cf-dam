---
title: "Archiver et restaurer les originaux"
summary: "Garder une copie sûre et bon marché de chaque original dans Amazon Glacier, et récupérer une photo quand vous en avez besoin."
section: Where photos are kept
order: 3
review: ai-reviewed
source: ecbbe869a871
---

Une **archive** est une copie de vos originaux placée en lieu sûr et à bas prix, pour le jour où un disque lâche ou un NAS est volé. **Glacier Deep Archive** d’Amazon stocke un téraoctet pour environ un dollar par mois. Le revers : récupérer un fichier prend des heures. C’est donc fait pour conserver, pas pour l’usage quotidien.

cf-dam peut archiver de deux façons, selon l’endroit où se trouvent vos originaux.

## Originaux sur un NAS ou un ordinateur

L’assistant de votre NAS ou de votre ordinateur peut copier lui-même chaque original vers un bucket S3.

1. Connectez d’abord un bucket sur la page **Stockage** (voir [Connecter Amazon S3](/help/amazon-s3)).
2. Sur **Ordinateurs et NAS**, trouvez l’assistant et, sous **Archiver les originaux**, appuyez sur **Configurer l’archivage**.
3. Choisissez le **Bucket** et la **Classe de stockage** : **Deep Archive** pour la conservation la moins chère.
4. Choisissez les heures où il peut travailler (**De** et **À**, selon l’horloge de l’assistant), par exemple la nuit, et une limite de débit en Mbit/s pour qu’il ne sature pas votre connexion internet. La même heure dans les deux signifie à tout moment ; 0 Mbit/s signifie sans limite.
5. Enregistrez.

L’assistant copie chaque original une fois qu’il est resté inchangé une journée (pour ne pas archiver un fichier que vous êtes encore en train de retoucher), et vérifie chaque morceau à son arrivée. Il ne fait que **lire** vos fichiers : il ne les modifie ni ne les supprime jamais. Le panneau montre ce qui a été envoyé, ce qui reste et à peu près le temps que cela prendra.

Chaque copie dans le bucket est enregistrée sous le numéro de la photo dans le catalogue, et indique où se trouvait le fichier : son chemin complet, le nom de l’assistant et la date du fichier, dans les métadonnées de la copie elle-même (`cf-dam-path`, `cf-dam-helper` et `cf-dam-modified`, avec les espaces et les accents écrits sous forme de codes du type `%20`). Ainsi, même sans cf-dam, le bucket indique où chaque fichier a sa place. Les fichiers identiques partagent une seule copie, qui porte les informations du premier trouvé. Un chemin trop long pour ces métadonnées (plus d’environ 2 000 caractères) est omis, et le fichier est quand même archivé.

Vous pouvez **Modifier** les réglages ou **Arrêter l’archivage** à tout moment. Ce qui est déjà dans le bucket y reste.

### Quand quelque chose ne peut pas être archivé

Le panneau n’affiche « Tout ce qui est stabilisé est archivé » que lorsque c’est vrai. Sinon, il vous dit ce qui ne va pas :

- **Le bucket refuse.** Le bucket a refusé l’assistant (son rôle ou ses clés ne fonctionnent plus, le bucket a été supprimé, ou AWS était surchargé). L’assistant attend 15 minutes et réessaie, en attendant plus longtemps à chaque fois, jusqu’à deux heures. Cela ne compte comme un échec pour aucun fichier. Une alerte reste ouverte jusqu’à ce que le bucket réponde à nouveau.
- **Des fichiers n’ont pas pu être archivés.** Un fichier a échoué trois fois pour une raison qui lui est propre. Le panneau indique le dernier en date et la raison. L’assistant réessaie automatiquement ces fichiers une fois par semaine, ou tout de suite quand vous appuyez sur **Réessayer**. Un fichier que vous modifiez repart de zéro.
- **Des fichiers n’ont pas pu être lus.** L’assistant n’a pas pu les ouvrir : cf-dam n’a donc pas de photo pour eux, et ils ne sont pas archivés.
- **Des fichiers archivés ne peuvent plus être lus.** Un fichier déjà archivé ne peut plus être ouvert, à cause d’un disque défaillant ou de quelque chose qui l’a modifié. Sa copie archivée est gardée. Vérifiez le fichier avant que quoi que ce soit d’autre ne lui arrive.
- **Des fichiers ont changé sans que leur date soit modifiée.** Une partie d’un fichier, relue, diffère de ce qui a déjà été envoyé, alors que sa date et sa taille sont les mêmes. C’est le signe d’un disque défaillant, ou d’un programme qui écrit dans les fichiers. L’assistant cesse d’envoyer ce fichier et vous demande : **Les archiver tels qu’ils sont maintenant**, ou **Garder les copies du bucket**. Un fichier qui n’a encore aucune copie dans le bucket (son premier archivage était en cours) n’a rien à garder : il reste donc en attente jusqu’à ce que vous choisissiez de l’archiver. Chaque choix est enregistré dans **Activité**.

### Copies précédentes

Quand un fichier que vous avez modifié est archivé à nouveau, la copie faite auparavant reste dans le bucket, et cf-dam en garde la trace : la page de la photo liste ses **Copies précédentes** avec leurs dates, et le bucket ne peut pas être retiré de cf-dam tant qu’il les contient. Si beaucoup de fichiers archivés changent ou ne peuvent plus être lus en une journée (rançongiciel, synchronisation qui a mal tourné, disque défaillant), une alerte le signale, pour que vous puissiez vérifier avant que les fichiers modifiés soient archivés à nouveau.

Un gros fichier est envoyé en plusieurs morceaux sur plusieurs nuits si nécessaire. Si le bucket met fin à un envoi inachevé (une règle « abort incomplete uploads » de moins d’une semaine peut le faire), l’assistant recommence ce fichier ; après trois tentatives, il abandonne le fichier et le signale. Réglez cette règle sur 7 jours ou plus.

## Originaux déjà dans un bucket

Pour une photo dont l’original est dans S3, sa page indique où il se trouve et permet de le **Déplacer** vers une autre classe de stockage, par exemple de Standard vers Deep Archive.

> Amazon facture une **durée minimale** : 30 jours pour les classes IA, 90 jours pour Glacier et 180 jours pour Deep Archive. Sortir une photo plus tôt coûte quand même toute la période : ne déplacez donc que les photos que vous êtes sûr de ne plus toucher.

## Récupérer une photo depuis Glacier

Un fichier dans Glacier ou Deep Archive ne peut pas être ouvert immédiatement. Amazon doit d’abord en rapporter une copie :

1. Ouvrez la page de la photo. Sous le stockage de l’original, choisissez la vitesse :

   | Vitesse | Glacier Flexible Retrieval | Deep Archive | Coût |
   | --- | --- | --- | --- |
   | **Accélérée** | quelques minutes | non proposée | le plus élevé |
   | **Standard** | 3 à 5 heures | sous 12 heures | environ 20 $ par To depuis Deep Archive |
   | **En bloc** | 5 à 12 heures | sous 48 heures | le plus bas : environ 2,50 $ par To depuis Deep Archive |

2. Choisissez la durée dans **Garder restauré pendant** (la copie disparaît ensuite, et l’original reste archivé).
3. Appuyez sur **Demander la restauration**.

cf-dam suit la restauration de lui-même et indique quand elle est prête ; **Vérifier l’état** interroge Amazon immédiatement. Une fois restaurée, la photo peut être téléchargée normalement jusqu’à l’expiration de la copie.

Vos vignettes et aperçus ne sont jamais dans Glacier : vous pouvez toujours voir, rechercher et partager chaque photo et lui ajouter des mots-clés, même quand son original est dans l’archive la plus profonde.
