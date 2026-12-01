# ADR-011 — Ingesta incremental: solo se reextraen los fragmentos que cambian

**Estado:** aceptado

## Contexto
Al reenviar un documento con el mismo origen y otro contenido, se borraba entero y se volvía a
ingerir: una llamada a Claude por cada fragmento, aunque solo hubiera cambiado un párrafo. Además,
las entidades y relaciones cambiaban de id (las comunidades quedaban apuntando a ids muertos) y un
reintento tras un fallo a mitad de documento volvía a pagar los fragmentos ya extraídos.

## Decisión
- **Identidad del fragmento = hash de su texto** (`chunks.text_hash`, SHA-256). El fragmentador
  corta en el mejor límite natural cerca del tamaño objetivo, así que tras una edición los cortes
  vuelven a coincidir enseguida. Medido sobre 1.000 documentos sintéticos de 40 párrafos (~27
  fragmentos), con un párrafo editado: se reextraen de media 2 fragmentos; p90 3, p99 5, máximo 7.
- **Plan en el dominio** (`planIncrementalUpdate`, puro):
  - conservar los fragmentos con el mismo hash, en orden si un texto se repite, aunque cambien de
    posición;
  - insertar los nuevos;
  - borrar los que faltan;
  - reextraer los conservados cuya extracción no terminó o se hizo con otra versión del extractor.
- **Una nueva versión conserva el documento**: `replaceContent` cambia título y contenido y lo deja
  `pending`, con un UPDATE condicional que falla (409) si se está procesando. Antes se borraba el
  documento y se creaba otro. Las entidades y relaciones de lo que no cambió conservan sus ids.
- **Progreso por fragmento**: `extracted_at` y `extraction_version` se marcan al terminar cada
  extracción. Un reintento retoma donde quedó.
- **Versión del extractor**: modelo + esfuerzo + huella del prompt y del esquema JSON. Si cambian,
  el siguiente reproceso de cada documento reextrae sus fragmentos. Los fragmentos anteriores a
  este ADR (versión nula) se aceptan tal cual para no reextraer todo al actualizar.
- **Embeddings**: `embedding_hash` (título + texto). Si solo cambia el título, se recalcula el
  embedding sin volver a extraer.
- **Grafo**: se quitan menciones y evidencias de los fragmentos borrados o por reextraer y se poda
  (pesos recalculados, huérfanos fuera) antes de extraer lo nuevo. Así los pesos siguen siendo
  «número de fragmentos que respaldan la relación».
- **Migración `004`**: rellena los hashes con el `sha256` de Postgres, idéntico al de la app (lo
  comprueba el test de integración), y da por extraídos los fragmentos de los documentos `ready`.

## Alternativa evaluada y descartada: fragmentación definida por contenido
Cortes anclados en párrafos elegidos por el hash de su propio texto (la idea de rsync/FastCDC), con
la última frase del párrafo anterior como solapamiento. Con la misma medición: media 1,9, p90 2,
p99 3, máximo 5. Es mejor en la cola, pero cambia los cortes de **todos** los documentos ya
ingeridos (se reextraerían enteros en su siguiente reproceso) y altera la unidad de recuperación
sin datos de evaluación que respalden el cambio. Se reconsiderará si `pnpm eval` muestra que no
empeora la recuperación y el ahorro en la cola compensa la reextracción única.

## Consecuencias
- El coste de reingerir es proporcional a lo que cambia, no al tamaño del documento.
- El vocabulario que recibe el extractor (`knownEntities`) arranca con las entidades de los
  fragmentos conservados, para que los nombres sigan siendo coherentes.
- El ahorro depende de dónde caiga la edición: si desplaza los cortes de varios fragmentos
  seguidos, se reextraen todos ellos (en documentos cortos, a veces casi todo). Reformatear el
  documento entero lo reextrae entero. Es correcto, solo que no ahorra.
- Las comunidades no se recalculan solas: siguen siendo una reconstrucción manual (ADR-010), pero
  ya no se rompen por cambios de id en lo que no cambió.
