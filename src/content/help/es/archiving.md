---
title: "Archivar y restaurar los originales"
summary: "Cómo guardar una copia segura y barata de cada original en Amazon Glacier, y recuperar una foto cuando la necesites."
section: Where photos are kept
order: 3
review: ai-reviewed
source: ecbbe869a871
---

Un **archivo** es una copia de tus originales en un sitio seguro y barato, para el día en que falle un disco o te roben el NAS. **Glacier Deep Archive** de Amazon guarda un terabyte por más o menos un dólar al mes. La pega es que recuperar un archivo tarda horas, así que sirve para guardar, no para el uso diario.

cf-dam puede archivar de dos formas, según dónde estén tus originales.

## Originales en un NAS u ordenador

El asistente de tu NAS u ordenador puede copiar cada original a un bucket S3 por su cuenta.

1. Primero conecta un bucket en la página **Almacenamiento** (consulta [Conectar Amazon S3](/help/amazon-s3)).
2. En **Ordenadores y NAS**, busca el asistente y, en **Archivar los originales**, pulsa **Configurar el archivado**.
3. Elige el **Bucket** y la **Clase de almacenamiento**: **Deep Archive** para guardar lo más barato posible.
4. Elige las horas en que puede trabajar (**Desde** y **Hasta**, según el reloj del propio asistente), por ejemplo por la noche, y un límite de velocidad en Mbps para que no sature tu conexión a internet. La misma hora en los dos significa a cualquier hora; 0 Mbps significa sin límite.
5. Guarda.

El asistente copia cada original cuando lleva un día sin tocarse (para no archivar un archivo que todavía estás editando) y comprueba cada parte al llegar. Solo **lee** tus archivos: nunca los cambia ni los elimina. El panel muestra lo que se ha enviado, lo que queda y más o menos cuánto tardará.

Cada copia del bucket se guarda con el número de catálogo de la foto y lleva anotado dónde estaba el archivo: su ruta completa, el nombre del asistente y la fecha del archivo, en los metadatos de la propia copia (`cf-dam-path`, `cf-dam-helper` y `cf-dam-modified`, con los espacios y los acentos escritos como códigos del tipo `%20`). Así, incluso sin cf-dam, el bucket indica dónde va cada archivo. Los archivos idénticos comparten una sola copia, anotada con el primero que se encontró. Una ruta demasiado larga para la anotación (más de unos 2000 caracteres) se omite, y el archivo se archiva igualmente.

Puedes **Cambiar** los ajustes o **Dejar de archivar** en cualquier momento. Lo que ya está en el bucket se queda ahí.

### Cuando algo no se puede archivar

El panel dice «Todo lo que está asentado ya está archivado» solo cuando es verdad. Si no, te dice qué pasa:

- **El bucket está rechazando.** El bucket rechazó al asistente (su rol o sus claves dejaron de funcionar, se eliminó el bucket o AWS estaba saturado). El asistente espera 15 minutos y vuelve a intentarlo, esperando cada vez más, hasta dos horas. Esto no cuenta como fallo de ningún archivo. Un aviso sigue abierto hasta que el bucket vuelve a responder.
- **Archivos que no se pudieron archivar.** Un archivo falló tres veces por un motivo propio. El panel indica el último y el motivo. El asistente los vuelve a intentar por sí solo una vez por semana, o en el momento si pulsas **Volver a intentarlos**. Si editas un archivo, vuelve a empezar de cero.
- **Archivos que no se pudieron leer.** El asistente no pudo abrirlos, así que no hay ninguna foto suya en cf-dam y no están archivados.
- **Archivos archivados que ya no se pueden leer.** Un archivo que ya estaba archivado ya no se puede abrir: un disco que falla, o algo que lo cambió. Su copia archivada se conserva. Revisa el archivo antes de que le pase nada más.
- **Archivos que cambiaron sin que cambiara su fecha.** Una parte de un archivo resultó distinta de lo que ya se había enviado, aunque su fecha y su tamaño son los mismos. Es lo que se ve cuando un disco falla o un programa escribe dentro de los archivos. El asistente deja de enviar ese archivo y te pregunta: **Archivarlos tal como están ahora** o **Conservar las copias del bucket**. Un archivo que aún no tiene copia en el bucket (su primer archivado estaba en curso) no tiene nada que conservar, así que sigue retenido hasta que decidas archivarlo. Cualquiera de las dos decisiones queda registrada en **Actividad**.

### Copias anteriores

Cuando un archivo que has editado se vuelve a archivar, la copia hecha antes se queda en el bucket, y cf-dam lleva la cuenta de ella: la página de la foto muestra sus **Copias anteriores** con sus fechas, y el bucket no se puede quitar de cf-dam mientras las guarde. Si en un mismo día cambian o dejan de poder leerse muchos archivos archivados (por ransomware, una sincronización que salió mal o un disco que falla), un aviso lo dice, para que puedas revisarlos antes de que los archivos cambiados se vuelvan a archivar.

Un archivo grande se envía por partes a lo largo de varias noches si hace falta. Si el bucket cancela una subida sin terminar (puede hacerlo una regla de «abortar las subidas incompletas» de menos de una semana), el asistente vuelve a empezar ese archivo; tras tres intentos, renuncia a ese archivo y lo indica. Pon esa regla en 7 días o más.

## Originales que ya están en un bucket

Si el original de una foto está en S3, su página muestra dónde está y te deja **Mover** el original a otra clase de almacenamiento, por ejemplo de Standard a Deep Archive.

> Amazon cobra una **estancia mínima**: 30 días para las clases IA, 90 días para Glacier y 180 días para Deep Archive. Si sacas una foto antes, pagas igualmente el periodo entero, así que mueve solo las fotos que sepas seguro que no vas a tocar.

## Recuperar una foto de Glacier

Un archivo en Glacier o Deep Archive no se puede abrir al momento. Primero Amazon tiene que traer una copia:

1. Abre la página de la foto. En el almacenamiento del original, elige la velocidad:

   | Velocidad | Glacier Flexible Retrieval | Deep Archive | Coste |
   | --- | --- | --- | --- |
   | **Urgente** | minutos | no disponible | el más alto |
   | **Estándar** | de 3 a 5 horas | en 12 horas como máximo | unos 20 $ por TB desde Deep Archive |
   | **Masiva** | de 5 a 12 horas | en 48 horas como máximo | el más bajo: unos 2,50 $ por TB desde Deep Archive |

2. En **Mantener restaurado durante**, elige cuánto tiempo (después la copia desaparece y el original sigue archivado).
3. Pulsa **Solicitar la restauración**.

cf-dam vigila la restauración por su cuenta y muestra cuándo está lista; **Comprobar el estado** se lo pregunta a Amazon al momento. Una vez restaurada, puedes descargar la foto como siempre hasta que caduque la copia.

Tus miniaturas y vistas previas nunca están en Glacier: siempre puedes ver, buscar, poner palabras clave y compartir cada foto, aunque su original esté en el archivo más profundo.
