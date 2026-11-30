# Post-mortem del incidente INC-2291

Resumen: entre el 14 y el 16 de septiembre de 2026, el almacén de Monterrey registró 312 falsas alarmas de temperatura. El incidente INC-2291 afectó al Proyecto Aurora y a Distribuidora Altamar, que recibió avisos erróneos de lotes comprometidos.

Detección: Diego Ramos detectó la anomalía al observar en la plataforma Kepler picos de temperatura imposibles, de más de 60 °C en cámaras refrigeradas.

Causa raíz: la versión 2.3 del firmware de los sensores TX-40 introdujo un error de conversión de unidades. El firmware 2.3 fue publicado por Sensoria Ltda. el 12 de septiembre de 2026 sin superar su propia batería de validación.

Impacto: Distribuidora Altamar retuvo 18 envíos durante 36 horas. Se estiman pérdidas de 1,2 millones de pesos por retrasos y penalizaciones.

Mitigación: el equipo de Datos aplicó un filtro de valores imposibles en Kepler y Sensoria Ltda. retiró el firmware 2.3 y restauró la versión 2.2. La corrección definitiva llegó 96 horas después de la notificación, por encima del plazo contractual.

Acciones: Marta Solís solicitó al comité de riesgos revisar la relación con Sensoria Ltda.
