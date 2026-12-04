-- ════════════════════════════════════════════════════════════════════════
-- Cuentas de Predictable, paginadas (2026-12-04, pedido del dueño).
--
-- Clientes y Agencia se fusionaron en una sola página («Clientes»). Su pestaña
-- «Cuentas de Predictable» lista todas las cuentas registradas con su plan,
-- su saldo, la bolsa del plan que vence, la prueba, el estado de Stripe y el
-- consumo de los últimos 30 días. platform_list_accounts() (20261007000001)
-- devolvía TODAS las filas sin plan ni paginación; se conserva tal cual por
-- compatibilidad y esta función la reemplaza en la UI.
--
-- Solo el equipo @vanarsi.com (is_vanarsi_account): a cualquier otro, 42501.
-- Las cuentas de espacio de clientes (client_workspaces) no se listan.
-- ════════════════════════════════════════════════════════════════════════

CREATE OR REPLACE FUNCTION public.platform_accounts_page(
  p_query   text    DEFAULT NULL,
  p_segment text    DEFAULT 'all',
  p_sort    text    DEFAULT 'created_desc',
  p_limit   integer DEFAULT 25,
  p_offset  integer DEFAULT 0
)
RETURNS jsonb
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = public, auth
AS $$
DECLARE
  v_q      text := NULLIF(lower(btrim(COALESCE(p_query, ''))), '');
  v_seg    text := COALESCE(NULLIF(p_segment, ''), 'all');
  v_sort   text := COALESCE(NULLIF(p_sort, ''), 'created_desc');
  v_limit  integer := LEAST(GREATEST(COALESCE(p_limit, 25), 1), 1000);
  v_offset integer := GREATEST(COALESCE(p_offset, 0), 0);
  v_result jsonb;
BEGIN
  IF auth.uid() IS NULL OR NOT public.is_vanarsi_account(auth.uid()) THEN
    RAISE EXCEPTION 'No autorizado.' USING ERRCODE = '42501';
  END IF;

  IF v_seg NOT IN ('all', 'paying', 'starter', 'growth', 'trial', 'free', 'past_due',
                   'canceling', 'low_credits', 'inactive', 'unconfirmed', 'unlimited', 'agency') THEN
    v_seg := 'all';
  END IF;
  IF v_sort NOT IN ('created_desc', 'created_asc', 'last_sign_in_desc', 'balance_asc',
                    'balance_desc', 'spent_desc', 'renewal_asc') THEN
    v_sort := 'created_desc';
  END IF;

  WITH usage AS (
    SELECT t.user_id,
           GREATEST(0, -SUM(t.delta))::int AS spent_30d
      FROM public.credit_transactions t
     WHERE t.created_at >= now() - interval '30 days'
       AND (t.delta < 0 OR t.reason LIKE '%\_refund' ESCAPE '\')
     GROUP BY t.user_id
  ), last_use AS (
    SELECT t.user_id, MAX(t.created_at) AS last_spend_at
      FROM public.credit_transactions t
     WHERE t.delta < 0
     GROUP BY t.user_id
  ), base AS (
    SELECT u.id                                                         AS user_id,
           u.email::text                                                AS email,
           COALESCE(NULLIF(to_jsonb(p)->>'full_name', ''), u.raw_user_meta_data->>'full_name', u.raw_user_meta_data->>'name') AS full_name,
           COALESCE(NULLIF(to_jsonb(p)->>'brand_name', ''), NULLIF(to_jsonb(p)->>'company_name', '')) AS company,
           COALESCE(u.raw_app_meta_data->>'provider', 'email')         AS provider,
           u.email_confirmed_at IS NOT NULL                             AS email_confirmed,
           u.created_at,
           u.last_sign_in_at,
           COALESCE(c.unlimited, false)                                 AS unlimited,
           CASE WHEN c.unlimited THEN NULL ELSE COALESCE(c.balance, 0) END AS balance,
           CASE WHEN c.unlimited THEN NULL ELSE COALESCE(c.plan_balance, 0) END AS plan_balance,
           s.plan                                                       AS sub_plan,
           s.status                                                     AS sub_status,
           s.provider                                                   AS sub_provider,
           s.billing_interval,
           s.current_period_end,
           COALESCE(s.cancel_at_period_end, false)                      AS cancel_at_period_end,
           s.monthly_credits,
           tg.expires_at                                                AS trial_expires_at,
           (tg.user_id IS NOT NULL AND tg.expired_at IS NULL AND tg.expires_at > now()) AS trial_active,
           (a.status = 'approved')                                      AS is_agency,
           COALESCE((SELECT count(*) FROM public.client_workspaces w WHERE w.created_by = u.id), 0)::int AS workspaces,
           COALESCE(us.spent_30d, 0)                                    AS spent_30d,
           lu.last_spend_at,
           CASE
             WHEN c.unlimited THEN 'unlimited'
             WHEN s.status IN ('active', 'trialing', 'past_due') THEN s.plan
             WHEN tg.user_id IS NOT NULL AND tg.expired_at IS NULL AND tg.expires_at > now() THEN 'trial'
             ELSE 'free'
           END                                                          AS plan
      FROM auth.users u
      LEFT JOIN public.profiles p      ON p.id = u.id
      LEFT JOIN public.user_credits c  ON c.user_id = u.id
      LEFT JOIN public.subscriptions s ON s.user_id = u.id
      LEFT JOIN public.trial_grants tg ON tg.user_id = u.id
      LEFT JOIN public.agencies a      ON a.owner_user_id = u.id
      LEFT JOIN usage us               ON us.user_id = u.id
      LEFT JOIN last_use lu            ON lu.user_id = u.id
     WHERE u.deleted_at IS NULL
       AND NOT EXISTS (SELECT 1 FROM public.client_workspaces w WHERE w.workspace_user_id = u.id)
  ), searched AS (
    SELECT * FROM base b
     WHERE v_q IS NULL
        OR lower(COALESCE(b.email, '')) LIKE '%' || v_q || '%'
        OR lower(COALESCE(b.full_name, '')) LIKE '%' || v_q || '%'
        OR lower(COALESCE(b.company, '')) LIKE '%' || v_q || '%'
  ), filtered AS (
    SELECT * FROM searched b
     WHERE CASE v_seg
             WHEN 'all'         THEN true
             WHEN 'paying'      THEN b.plan IN ('starter', 'growth')
             WHEN 'starter'     THEN b.plan = 'starter'
             WHEN 'growth'      THEN b.plan = 'growth'
             WHEN 'trial'       THEN b.plan = 'trial'
             WHEN 'free'        THEN b.plan = 'free'
             WHEN 'past_due'    THEN b.sub_status = 'past_due'
             WHEN 'canceling'   THEN b.plan IN ('starter', 'growth') AND b.cancel_at_period_end
             WHEN 'low_credits' THEN NOT b.unlimited AND b.balance < 100
             WHEN 'inactive'    THEN b.last_sign_in_at IS NULL OR b.last_sign_in_at < now() - interval '30 days'
             WHEN 'unconfirmed' THEN NOT b.email_confirmed
             WHEN 'unlimited'   THEN b.unlimited
             WHEN 'agency'      THEN COALESCE(b.is_agency, false)
             ELSE true
           END
  ), ordered AS (
    SELECT b.*,
           row_number() OVER (ORDER BY
             CASE WHEN v_sort = 'created_asc'       THEN b.created_at END ASC,
             CASE WHEN v_sort = 'last_sign_in_desc' THEN b.last_sign_in_at END DESC NULLS LAST,
             CASE WHEN v_sort = 'balance_asc'       THEN COALESCE(b.balance, 2147483647) END ASC,
             CASE WHEN v_sort = 'balance_desc'      THEN COALESCE(b.balance, 2147483647) END DESC,
             CASE WHEN v_sort = 'spent_desc'        THEN b.spent_30d END DESC,
             CASE WHEN v_sort = 'renewal_asc'       THEN b.current_period_end END ASC NULLS LAST,
             b.created_at DESC, b.user_id) AS rn
      FROM filtered b
  ), page AS (
    SELECT * FROM ordered o
     WHERE o.rn > v_offset AND o.rn <= v_offset + v_limit
  )
  SELECT jsonb_build_object(
    'total',  (SELECT count(*) FROM filtered),
    'limit',  v_limit,
    'offset', v_offset,
    'rows',   COALESCE((SELECT jsonb_agg(to_jsonb(pg) - 'sub_plan' - 'rn' ORDER BY pg.rn) FROM page pg), '[]'::jsonb),
    -- Resumen de TODA la plataforma (sin búsqueda ni segmento): conteos por
    -- segmento y el MRR de Starter a precio de lista (97 USD/mes, 924 USD/año
    -- = 77/mes). Growth es manual y no tiene precio fijo: se cuenta, no se suma.
    'summary', (SELECT jsonb_build_object(
        'all',         count(*),
        'paying',      count(*) FILTER (WHERE plan IN ('starter', 'growth')),
        'starter',     count(*) FILTER (WHERE plan = 'starter'),
        'growth',      count(*) FILTER (WHERE plan = 'growth'),
        'trial',       count(*) FILTER (WHERE plan = 'trial'),
        'free',        count(*) FILTER (WHERE plan = 'free'),
        'past_due',    count(*) FILTER (WHERE sub_status = 'past_due'),
        'canceling',   count(*) FILTER (WHERE plan IN ('starter', 'growth') AND cancel_at_period_end),
        'low_credits', count(*) FILTER (WHERE NOT unlimited AND balance < 100),
        'inactive',    count(*) FILTER (WHERE last_sign_in_at IS NULL OR last_sign_in_at < now() - interval '30 days'),
        'unconfirmed', count(*) FILTER (WHERE NOT email_confirmed),
        'unlimited',   count(*) FILTER (WHERE unlimited),
        'agency',      count(*) FILTER (WHERE COALESCE(is_agency, false)),
        'new_30d',     count(*) FILTER (WHERE created_at >= now() - interval '30 days'),
        'active_7d',   count(*) FILTER (WHERE last_sign_in_at >= now() - interval '7 days'),
        'mrr_starter_usd', COALESCE(SUM(CASE WHEN plan = 'starter' AND sub_provider = 'stripe'
                                             THEN CASE WHEN billing_interval = 'year' THEN 77 ELSE 97 END END), 0),
        'spent_30d',   COALESCE(SUM(spent_30d), 0)
      ) FROM base)
  ) INTO v_result;

  RETURN v_result;
END;
$$;

REVOKE EXECUTE ON FUNCTION public.platform_accounts_page(text, text, text, integer, integer) FROM PUBLIC, anon;
GRANT  EXECUTE ON FUNCTION public.platform_accounts_page(text, text, text, integer, integer) TO authenticated;

-- Detalle de una cuenta: los últimos movimientos de créditos. Mismo permiso.
CREATE OR REPLACE FUNCTION public.platform_account_activity(p_user_id uuid, p_limit integer DEFAULT 20)
RETURNS TABLE (created_at timestamptz, delta integer, reason text)
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = public, auth
AS $$
BEGIN
  IF auth.uid() IS NULL OR NOT public.is_vanarsi_account(auth.uid()) THEN
    RAISE EXCEPTION 'No autorizado.' USING ERRCODE = '42501';
  END IF;
  RETURN QUERY
  SELECT t.created_at, t.delta, t.reason::text
    FROM public.credit_transactions t
   WHERE t.user_id = p_user_id
   ORDER BY t.created_at DESC
   LIMIT LEAST(GREATEST(COALESCE(p_limit, 20), 1), 100);
END;
$$;

REVOKE EXECUTE ON FUNCTION public.platform_account_activity(uuid, integer) FROM PUBLIC, anon;
GRANT  EXECUTE ON FUNCTION public.platform_account_activity(uuid, integer) TO authenticated;
