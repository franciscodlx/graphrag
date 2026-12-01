# ADR-008 — Importación de PDF, DOCX y URLs con defensa SSRF

**Estado:** aceptado

## Contexto
Solo se ingería texto pegado o ficheros `.md/.txt`. Los documentos reales llegan como PDF, Word o
páginas web. Importar por URL hace que el servidor descargue lo que un usuario le indique, y eso es
SSRF: con una URL a `169.254.169.254`, `localhost` o una IP interna, el servidor serviría de puente
hacia los metadatos de la nube o a servicios internos.

## Decisión
- **Un caso de uso, `ImportDocument`**, convierte cualquier formato en texto y lo entrega a
  `SubmitDocument`. Desde ahí todo es igual: idempotencia por hash, reemplazo por origen y
  grounding contra el texto extraído (las citas apuntan al texto, no al PDF).
- **Detección por bytes** (`domain/documents/formats.ts`): `%PDF-`, ZIP con `word/document.xml`;
  el content-type y la extensión solo deciden entre HTML, Markdown y texto. `.doc` antiguo, otros
  ZIP y binarios → 415.
- **Extracción en proceso, sin servicios externos** (`infrastructure/importing`): `unpdf` (pdf.js)
  para PDF, `mammoth` para DOCX (vía HTML para conservar encabezados) y Readability + linkedom para
  páginas web (solo el contenido principal). El HTML se convierte a Markdown ligero.
  PDF escaneado (sin capa de texto) → 400 explicando que haría falta OCR (fuera de alcance).
- **Defensa SSRF** (`SafeHttpFetcher`):
  - solo `http`/`https`, sin credenciales en la URL;
  - la IP se valida **al conectar**, en el `lookup` del socket, contra loopback, redes privadas,
    link-local, CGNAT, multicast, reservadas e IPv4 embebida en IPv6. Así se cierra también el
    DNS rebinding (comprobar antes y conectar después permitiría que el DNS cambie entre medias);
  - las IPs literales se validan antes (Node no llama a `lookup` con ellas);
  - redirecciones seguidas a mano (máx. 5), cada salto revalidado;
  - tamaño máximo (`IMPORT_MAX_MB`, por cabecera y contando bytes) y tiempo total (`IMPORT_TIMEOUT_MS`).
  - `IMPORT_ALLOW_PRIVATE_NETWORKS=true` lo desactiva: solo para desarrollo.
- **Origen**: la URL pedida (sin fragmento) o `upload://<nombre>`. Reimportar la misma URL o el
  mismo nombre con contenido nuevo reemplaza la versión anterior.

## Consecuencias
- Errores tipados: 415 formato, 413 tamaño, 400 URL no permitida, 502 origen caído o lento.
- La subida es el fichero en bruto en el cuerpo (`POST /api/documents/import?filename=`), sin
  multipart: sin dependencias extra y con el mismo límite de tamaño.
- No se ejecuta JavaScript de las páginas: las SPA que pintan el contenido en el cliente llegan
  vacías o incompletas.
- Pendiente si hiciera falta: OCR para PDF escaneados, y una lista de dominios permitidos para
  restringir aún más la importación por URL.
