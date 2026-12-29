# CRM Pro (2026-12-04)

Pedido del dueño: «que la parte de CRM sea mucho más potente: métricas, oportunidades, delegación de responsables, next steps que se reflejan en el dashboard. Tan poderoso que la gente pudiera contratar solo el CRM». Inspiración: Salesforce (ruta de etapas, categorías de pronóstico, cuotas) y HubSpot (registro de actividades, tablero, importación).

## Piezas

| Pieza | Qué hace |
|---|---|
| `supabase/migrations/20261204163000_crm_pro.sql` | Columnas de oportunidad (`next_step`, `next_step_at`, `priority`, `forecast_category`, `deal_type`, `probability`, `last_activity_at`) y de tarea (`assignee_id`, `priority`); `crm_activities`; `crm_quotas`; helpers de equipo; triggers de validación reemplazados; RLS para delegados y directores. |
| `js/crm-metrics.js` | Todos los cálculos (puro, sin DOM). Lo prueba `supabase/functions/_shared/crm-metrics.test.ts` cargando el archivo del navegador. |
| `js/crm.js` | La página: seis vistas, ficha lateral, delegación, filtros, acciones masivas, CSV, sincronización nativa (sin cambios). |
| `js/crm-insights.js` | Pinta Resumen y Pronóstico a partir de `crm-metrics.js`. |
| `js/crm-import.js` | Importa CSV de HubSpot, Salesforce, Pipedrive u hojas propias (encabezados en es/en/pt), con mapeo y vista previa. |
| `js/crm-home.js` | Tarjeta «Tu CRM» del dashboard: pipeline, ponderado, ganado vs cuota, próximos pasos (vencidos primero), tareas de hoy. |

## Reglas

- **Montos por moneda, sin conversión.** La moneda del tablero es la elegida o la de más oportunidades abiertas; nunca se compara 500.000 MXN con 12.000 USD.
- **Nunca un 0 inventado.** Tasa de cierre, ticket, ciclo y velocidad muestran «—» si no hay oportunidades cerradas en el período.
- **Probabilidad** = la propia de la oportunidad o la de su etapa; ganada 100, perdida 0. Ponderado = monto × probabilidad.
- **Pronóstico** por mes de `close_date` (lo ganado por `closed_at`), por categoría commit / best_case / pipeline; `omitted` y lo sin fecha no entran (se avisa cuántas no tienen fecha). Avance = (ganado + compromiso) ÷ cuota de esa moneda.
- **Conversión del embudo** con `crm_opportunity_history` de 12 meses: de las que llegaron a una etapa (o la pasaron o se ganaron), cuántas siguieron.
- **Requiere atención**: próximo paso vencido, cierre vencido, sin movimiento ≥ 14 días (`last_activity_at`, cambio de etapa o creación), sin próximo paso.
- **Delegación**: solo a la nómina de Equipo. El delegado ve la oportunidad, su cuenta, el historial y las etapas del pipeline del creador; no ve los leads del creador (siguen privados). Reasignar: el creador, el responsable actual o el director. Las tareas se delegan igual (`assignee_id`).
- **Perder exige motivo** (trigger), también al mover desde la ficha o el tablero. La importación nunca crea oportunidades perdidas: caen en la primera etapa abierta y la vista previa lo dice.
- **Cuotas** mensuales por persona y moneda, solo por `crm_set_quota` (la propia o, el director, las de su nómina). Monto vacío = quitar.

## Pendiente

- Pipelines compartidos por equipo (hoy cada persona tiene el suyo; la UI mapea por etapa equivalente).
- Campos personalizados y vistas guardadas.
- Recordatorio push del próximo paso (hoy: dashboard, Resumen y contador del menú).

## Permisos de equipo y conteo de reuniones (2026-12-29)

- **Políticas RLS**: el conjunto de personas visibles se resuelve una vez por consulta con `crm_teammate_ids()` / `crm_managed_ids()` (migración `20261229190000`). No llames a `crm_is_teammate(user_id)` ni `crm_manages(user_id)` dentro de una política: corren por cada fila de todas las cuentas y el CRM pasa del límite de tiempo.
- **Reuniones del dashboard**: leads marcados «Reunión agendada / tomada» + cuentas con una actividad `meeting` o `visit`, sin contar dos veces (`CRMMetrics.meetingsWon`).
- **Carga del CRM**: cuentas y conteos por cuenta van en consultas separadas (`loadCounts`); no vuelvas a pedir `(count)` embebido para toda la lista. Si fallan cuentas o tareas, el CRM abre igual con un aviso.
