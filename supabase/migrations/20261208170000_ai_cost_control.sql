-- ─────────────────────────────────────────────────────────────────────────────
-- Control de costos de IA (2026-12-08, pedido del dueño)
--
-- 1. llm_usage: una fila por llamada a Claude / OpenAI / Perplexity que hace
--    _shared/llm.ts (callLLM), con los tokens, las búsquedas web y el costo en
--    USD calculado con la tabla de precios de _shared/llm-pricing.ts. Así se
--    sabe cuánto cuesta de verdad cada botón y cada cuenta (antes solo se veía
--    el total en la Console de Anthropic, sin saber de dónde salía).
--    Solo la service role escribe; nadie la lee directo: el equipo la ve con
--    la RPC llm_usage_report (pestaña «Costos de IA» de Clientes).
--
-- 2. Radar solo a pedido: radar_detectors.next_run_at pasa a admitir NULL
--    (= no corre hasta que el usuario pulse «Buscar empresas nuevas»). Antes
--    el motor reprogramaba cada detector solo (cada 48 h, 72 h…) y corría
--    búsquedas web con IA sin que nadie lo pidiera. Todo lo que hoy está en
--    espera queda sin programar.
-- ─────────────────────────────────────────────────────────────────────────────

CREATE TABLE IF NOT EXISTS public.llm_usage (
  id                 BIGINT       GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  created_at         TIMESTAMPTZ  NOT NULL DEFAULT NOW(),
  user_id            UUID         REFERENCES auth.users(id) ON DELETE SET NULL,
  function_name      TEXT         NOT NULL DEFAULT 'unknown',
  feature            TEXT,
  label              TEXT,
  engine             TEXT         NOT NULL,
  model              TEXT         NOT NULL,
  input_tokens       INTEGER      NOT NULL DEFAULT 0,
  output_tokens      INTEGER      NOT NULL DEFAULT 0,
  cache_read_tokens  INTEGER      NOT NULL DEFAULT 0,
  cache_write_tokens INTEGER      NOT NULL DEFAULT 0,
  web_searches       INTEGER      NOT NULL DEFAULT 0,
  cost_usd           NUMERIC(12,6) NOT NULL DEFAULT 0,
  duration_ms        INTEGER
);

CREATE INDEX IF NOT EXISTS llm_usage_created_idx ON public.llm_usage (created_at DESC);
CREATE INDEX IF NOT EXISTS llm_usage_user_created_idx ON public.llm_usage (user_id, created_at DESC);

ALTER TABLE public.llm_usage ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.llm_usage FROM PUBLIC, anon, authenticated;
GRANT ALL ON public.llm_usage TO service_role;

-- ── Reporte para el equipo ───────────────────────────────────────────────────
-- Costo real (USD) por función y por cuenta en un período, junto a los
-- créditos que esa cuenta gastó en el mismo período (mismo criterio que
-- «Consumo por cliente»: se excluyen asignaciones, vencimientos y recargas).
CREATE OR REPLACE FUNCTION public.llm_usage_report(p_since timestamptz, p_until timestamptz DEFAULT now())
RETURNS jsonb
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = public, auth
AS $$
DECLARE
  v_out jsonb;
BEGIN
  IF auth.uid() IS NULL OR NOT public.is_vanarsi_account(auth.uid()) THEN
    RAISE EXCEPTION 'forbidden' USING ERRCODE = '42501';
  END IF;

  WITH u AS (
    SELECT * FROM public.llm_usage
     WHERE created_at >= p_since AND created_at < p_until
  ),
  totals AS (
    SELECT count(*)::int AS calls,
           coalesce(sum(cost_usd), 0)::numeric AS cost_usd,
           coalesce(sum(input_tokens), 0)::bigint AS input_tokens,
           coalesce(sum(output_tokens), 0)::bigint AS output_tokens,
           coalesce(sum(web_searches), 0)::bigint AS web_searches
      FROM u
  ),
  by_fn AS (
    SELECT function_name, coalesce(label, '') AS label, engine, model,
           count(*)::int AS calls,
           sum(cost_usd)::numeric AS cost_usd,
           sum(input_tokens)::bigint AS input_tokens,
           sum(output_tokens)::bigint AS output_tokens,
           sum(web_searches)::bigint AS web_searches,
           count(DISTINCT user_id)::int AS accounts
      FROM u
     GROUP BY 1, 2, 3, 4
  ),
  by_day AS (
    SELECT to_char(date_trunc('day', created_at), 'YYYY-MM-DD') AS day,
           count(*)::int AS calls, sum(cost_usd)::numeric AS cost_usd
      FROM u GROUP BY 1
  ),
  spend AS (
    SELECT user_id, sum(-delta)::int AS credits_used
      FROM public.credit_transactions
     WHERE created_at >= p_since AND created_at < p_until
       AND reason NOT IN ('agency_assign_in', 'agency_assign_out', 'agency_withdraw_in', 'agency_withdraw_out',
                          'workspace_trial_void', 'plan_expire', 'plan_grant', 'launch_reset', 'trial_grant', 'topup')
       AND reason NOT LIKE 'billing_%'
     GROUP BY user_id
  ),
  by_acct AS (
    SELECT u.user_id, max(au.email) AS email,
           count(*)::int AS calls,
           sum(u.cost_usd)::numeric AS cost_usd,
           max(coalesce(s.credits_used, 0))::int AS credits_used,
           bool_or(coalesce(c.unlimited, false)) AS unlimited,
           public.current_plan(u.user_id) AS plan
      FROM u
      LEFT JOIN auth.users au ON au.id = u.user_id
      LEFT JOIN spend s ON s.user_id = u.user_id
      LEFT JOIN public.user_credits c ON c.user_id = u.user_id
     GROUP BY u.user_id
  )
  SELECT jsonb_build_object(
    'since', p_since, 'until', p_until,
    'totals', (SELECT to_jsonb(t) FROM totals t),
    'by_function', coalesce((SELECT jsonb_agg(to_jsonb(f) ORDER BY f.cost_usd DESC) FROM by_fn f), '[]'::jsonb),
    'by_day', coalesce((SELECT jsonb_agg(to_jsonb(d) ORDER BY d.day) FROM by_day d), '[]'::jsonb),
    'by_account', coalesce((SELECT jsonb_agg(to_jsonb(a) ORDER BY a.cost_usd DESC) FROM (SELECT * FROM by_acct ORDER BY cost_usd DESC LIMIT 200) a), '[]'::jsonb)
  ) INTO v_out;
  RETURN v_out;
END;
$$;

REVOKE EXECUTE ON FUNCTION public.llm_usage_report(timestamptz, timestamptz) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.llm_usage_report(timestamptz, timestamptz) TO authenticated;

-- ── Radar solo a pedido ─────────────────────────────────────────────────────
ALTER TABLE public.radar_detectors ALTER COLUMN next_run_at DROP NOT NULL;
ALTER TABLE public.radar_detectors ALTER COLUMN next_run_at DROP DEFAULT;

-- Todo lo programado a futuro (o en cola) deja de correr solo. Un detector
-- que está corriendo ahora termina su tick y queda sin programar.
UPDATE public.radar_detectors
   SET next_run_at = NULL,
       cursor = '{}'::jsonb,
       status = CASE WHEN status IN ('no_credits', 'error') THEN 'idle' ELSE status END,
       last_error = CASE WHEN status IN ('no_credits', 'error') THEN NULL ELSE last_error END
 WHERE status <> 'running';
