"""Genera los ejemplos binarios de samples/formats/ (PDF y DOCX) solo con la biblioteca estándar.

Uso: python3 scripts/generate-format-samples.py
Los ficheros resultantes se versionan; el script queda para poder regenerarlos o modificarlos.
"""
import textwrap
import zipfile
from pathlib import Path
from xml.sax.saxutils import escape

OUT = Path(__file__).resolve().parent.parent / "samples" / "formats"

AUDIT_TITLE = "Informe de auditoría de calidad a Sensoria Ltda."
AUDIT = [
    ("h", AUDIT_TITLE),
    ("p", "Fecha: 1 de diciembre de 2026. Coordinación: Elena Vidal, directora de Compras de Nébula Biotech."),
    ("p", "La auditoría fue realizada por Calidad Norte S.C., firma auditora externa dirigida por Raúl Medina, "
          "por encargo del comité de riesgos de Nébula Biotech."),
    ("h2", "Hallazgos"),
    ("p", "Hallazgo 1: Sensoria Ltda. no dispone de un proceso documentado de validación de firmware para los "
          "sensores TX-40, lo que incumple la política de calidad de proveedores de hardware."),
    ("p", "Hallazgo 2: la actualización de firmware que provocó el incidente INC-2291 se publicó sin pruebas de "
          "regresión en cámaras frigoríficas."),
    ("h2", "Conclusión"),
    ("p", "Calidad Norte S.C. recomienda que Sensoria Ltda. pase a estado de vigilancia. Sensoria Ltda. debe "
          "presentar un plan de acción correctivo antes del 31 de marzo de 2027."),
]

TERMIKA_TITLE = "Evaluación técnica de Termika S.A."
TERMIKA = [
    ("h", TERMIKA_TITLE),
    ("p", "Documento interno de la dirección de tecnología. Responsable de la evaluación: Sofía Rentería, "
          "ingeniera de hardware del Proyecto Aurora, que reporta a Marta Solís."),
    ("h2", "Piloto"),
    ("p", "Termika S.A. suministró 200 sensores TK-9 para un piloto de ocho semanas en el almacén de Guadalajara."),
    ("li", "Precisión medida: ±0,2 °C frente a ±0,5 °C de los sensores TX-40."),
    ("li", "Cero alarmas falsas durante el piloto."),
    ("li", "Validación de firmware documentada y certificación ISO 13485 vigente."),
    ("h2", "Recomendación"),
    ("p", "Sofía Rentería recomienda firmar con Termika S.A. un contrato marco de 2.400 sensores TK-9, sujeto a la "
          "aprobación de Tomás Ibarra como responsable del plan de diversificación de proveedores."),
]


def pdf_escape(text: str) -> str:
    return text.replace("\\", "\\\\").replace("(", "\\(").replace(")", "\\)")


def write_pdf(path: Path, title: str, blocks) -> None:
    """PDF de una página, Helvetica con WinAnsiEncoding (admite acentos del español)."""
    lines = []  # (tamaño, texto)
    for kind, text in blocks:
        if kind == "h":
            lines += [(16, text), (11, "")]
        elif kind == "h2":
            lines += [(11, ""), (13, text)]
        else:
            lines += [(11, l) for l in textwrap.wrap(text, 88)] + [(11, "")]
    ops = ["BT", "50 790 Td"]
    for size, text in lines:
        ops += [f"/F1 {size} Tf", f"0 -{size + 5} Td", f"({pdf_escape(text)}) Tj"]
    ops.append("ET")
    stream = "\n".join(ops).encode("cp1252")
    objects = [
        b"<< /Type /Catalog /Pages 2 0 R >>",
        b"<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
        b"<< /Type /Page /Parent 2 0 R /MediaBox [0 0 595 842] /Contents 4 0 R "
        b"/Resources << /Font << /F1 5 0 R >> >> >>",
        b"<< /Length " + str(len(stream)).encode() + b" >>\nstream\n" + stream + b"\nendstream",
        b"<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>",
        b"<< /Title (" + pdf_escape(title).encode("cp1252") + b") /Producer (graphrag samples) >>",
    ]
    out = bytearray(b"%PDF-1.4\n%\xe2\xe3\xcf\xd3\n")
    offsets = []
    for i, body in enumerate(objects, start=1):
        offsets.append(len(out))
        out += f"{i} 0 obj\n".encode() + body + b"\nendobj\n"
    xref = len(out)
    out += f"xref\n0 {len(objects) + 1}\n0000000000 65535 f \n".encode()
    out += b"".join(f"{o:010d} 00000 n \n".encode() for o in offsets)
    out += f"trailer\n<< /Size {len(objects) + 1} /Root 1 0 R /Info 6 0 R >>\nstartxref\n{xref}\n%%EOF\n".encode()
    path.write_bytes(bytes(out))


def write_docx(path: Path, blocks) -> None:
    """DOCX mínimo válido: estilos Heading1/Heading2 y lista con viñetas como párrafos ListParagraph."""
    def para(style, text):
        ppr = f'<w:pPr><w:pStyle w:val="{style}"/></w:pPr>' if style else ""
        return f'<w:p>{ppr}<w:r><w:t xml:space="preserve">{escape(text)}</w:t></w:r></w:p>'

    style_of = {"h": "Heading1", "h2": "Heading2", "li": "ListBullet", "p": None}
    body = "".join(para(style_of[k], t) for k, t in blocks)
    w = 'xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"'
    styles = "".join(
        f'<w:style w:type="paragraph" w:styleId="{sid}"><w:name w:val="{name}"/></w:style>'
        for sid, name in [("Heading1", "heading 1"), ("Heading2", "heading 2"), ("ListBullet", "List Bullet")]
    )
    files = {
        "[Content_Types].xml": '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
        '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">'
        '<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>'
        '<Default Extension="xml" ContentType="application/xml"/>'
        '<Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/>'
        '<Override PartName="/word/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.styles+xml"/>'
        "</Types>",
        "_rels/.rels": '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
        '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">'
        '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/>'
        "</Relationships>",
        "word/_rels/document.xml.rels": '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
        '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">'
        '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/>'
        "</Relationships>",
        "word/styles.xml": f'<?xml version="1.0" encoding="UTF-8" standalone="yes"?><w:styles {w}>{styles}</w:styles>',
        "word/document.xml": f'<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
        f"<w:document {w}><w:body>{body}</w:body></w:document>",
    }
    with zipfile.ZipFile(path, "w", zipfile.ZIP_DEFLATED) as z:
        for name, content in files.items():
            # Fecha fija: el fichero es reproducible byte a byte.
            info = zipfile.ZipInfo(name, date_time=(2026, 12, 1, 0, 0, 0))
            info.compress_type = zipfile.ZIP_DEFLATED
            z.writestr(info, content)


if __name__ == "__main__":
    OUT.mkdir(parents=True, exist_ok=True)
    write_pdf(OUT / "07-auditoria-sensoria.pdf", AUDIT_TITLE, AUDIT)
    write_docx(OUT / "08-evaluacion-termika.docx", TERMIKA)
    print("Generados en", OUT)
