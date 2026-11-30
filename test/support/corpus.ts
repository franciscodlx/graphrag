/**
 * Corpus mínimo de tres documentos donde la respuesta exige cruzar fuentes:
 *   Marta Solís —dirige→ Aurora —usa→ TX-40 ←suministra— Sensoria ;  INC-2291 —causado por→ TX-40
 */
export const DOCS = {
  org: {
    title: 'Organigrama',
    content:
      'Marta Solís dirige el Proyecto Aurora desde 2025. El Proyecto Aurora monitoriza la cadena de frío de los medicamentos.',
  },
  contract: {
    title: 'Contrato con Sensoria',
    content:
      'Sensoria Ltda. suministra los sensores TX-40 al Proyecto Aurora. El contrato vence en 2028 y fue firmado en Querétaro.',
  },
  incident: {
    title: 'Post-mortem INC-2291',
    content:
      'El incidente INC-2291 fue causado por el firmware de los sensores TX-40. Hubo 312 falsas alarmas en Monterrey.',
  },
} as const;

export const TRIPLES = [
  {
    source: ['Marta Solís', 'PERSON'],
    type: 'LEADS',
    target: ['Proyecto Aurora', 'PROJECT'],
    quote: 'Marta Solís dirige el Proyecto Aurora',
  },
  {
    source: ['Sensoria Ltda.', 'ORGANIZATION'],
    type: 'SUPPLIES',
    target: ['sensores TX-40', 'PRODUCT'],
    quote: 'Sensoria Ltda. suministra los sensores TX-40',
  },
  {
    source: ['sensores TX-40', 'PRODUCT'],
    type: 'USED_BY',
    target: ['Proyecto Aurora', 'PROJECT'],
    quote: 'suministra los sensores TX-40 al Proyecto Aurora',
  },
  {
    source: ['INC-2291', 'EVENT'],
    type: 'CAUSED_BY',
    target: ['sensores TX-40', 'PRODUCT'],
    quote: 'El incidente INC-2291 fue causado por el firmware de los sensores TX-40',
  },
] as const satisfies readonly {
  source: [string, string];
  type: string;
  target: [string, string];
  quote: string;
}[];
