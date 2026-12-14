-- ════════════════════════════════════════════════════════════════════════
-- Sumar créditos a una cuenta desde la app (2026-12-14, pedido del dueño).
--
-- Hasta hoy el dueño regalaba créditos con una migración por cuenta. Ahora el
-- equipo @vanarsi.com (is_vanarsi_account) los suma desde Clientes →
-- «Cuentas de Predictable» y desde la tarjeta de cada empresa vinculada en
-- «Mis clientes», viendo el saldo de cada una.
--
--   · platform_grant_credits(user_id, amount, note): solo el equipo. Suma a
--     `balance` (créditos que NO vencen; no toca plan_balance), deja el
--     movimiento `platform_grant` en credit_transactions y quién lo dio en
--     platform_credit_grants (auditoría; nadie la lee desde el cliente).
--     Rechaza cuentas ilimitadas, montos <= 0 y montos > 1,000,000.
--   · agency_linked_balances(): el saldo de las empresas vinculadas ACTIVAS
--     de quien llama (la empresa aceptó que esa cuenta entre a la suya, así
--     que ya podía ver su saldo adentro).
-- Default-deny: se revoca de PUBLIC/anon y solo se da a authenticated; el
-- permiso real se revisa dentro.
-- ════════════════════════════════════════════════════════════════════════

CREATE TABLE IF NOT EXISTS public.platform_credit_grants (
  id          uuid        PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id     uuid        NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
  granted_by  uuid        REFERENCES auth.users(id) ON DELETE SET NULL,
  amount      integer     NOT NULL CHECK (amount > 0),
  note        text,
  created_at  timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS platform_credit_grants_user_idx ON public.platform_credit_grants (user_id, created_at DESC);
ALTER TABLE public.platform_credit_grants ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.platform_credit_grants FROM PUBLIC, anon, authenticated;

CREATE OR REPLACE FUNCTION public.platform_grant_credits(
  p_user_id uuid,
  p_amount  integer,
  p_note    text DEFAULT NULL
)
RETURNS jsonb
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = public, auth
AS $$
DECLARE
  v_amt  integer := COALESCE(p_amount, 0);
  v_note text := NULLIF(left(btrim(COALESCE(p_note, '')), 300), '');
  v_row  record;
BEGIN
  IF auth.uid() IS NULL OR NOT public.is_vanarsi_account(auth.uid()) THEN
    RAISE EXCEPTION 'No autorizado.' USING ERRCODE = '42501';
  END IF;
  IF v_amt <= 0 OR v_amt > 1000000 THEN
    RAISE EXCEPTION 'invalid_amount' USING ERRCODE = '22023';
  END IF;
  IF p_user_id IS NULL OR NOT EXISTS (SELECT 1 FROM auth.users WHERE id = p_user_id) THEN
    RAISE EXCEPTION 'not_found' USING ERRCODE = 'P0002';
  END IF;

  INSERT INTO public.user_credits (user_id, balance, plan_balance)
  VALUES (p_user_id, 0, 0)
  ON CONFLICT (user_id) DO NOTHING;

  SELECT balance, unlimited INTO v_row FROM public.user_credits WHERE user_id = p_user_id FOR UPDATE;
  IF COALESCE(v_row.unlimited, false) THEN
    RAISE EXCEPTION 'unlimited' USING ERRCODE = '22023';
  END IF;

  UPDATE public.user_credits SET balance = balance + v_amt WHERE user_id = p_user_id
  RETURNING balance INTO v_row;

  INSERT INTO public.credit_transactions (user_id, delta, reason)
  VALUES (p_user_id, v_amt, 'platform_grant');
  INSERT INTO public.platform_credit_grants (user_id, granted_by, amount, note)
  VALUES (p_user_id, auth.uid(), v_amt, v_note);

  RETURN jsonb_build_object('user_id', p_user_id, 'granted', v_amt, 'balance', v_row.balance);
END;
$$;

REVOKE EXECUTE ON FUNCTION public.platform_grant_credits(uuid, integer, text) FROM PUBLIC, anon;
GRANT  EXECUTE ON FUNCTION public.platform_grant_credits(uuid, integer, text) TO authenticated;

CREATE OR REPLACE FUNCTION public.agency_linked_balances()
RETURNS TABLE (link_id uuid, member_user_id uuid, balance integer, plan_balance integer, unlimited boolean)
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = public, auth
AS $$
BEGIN
  IF auth.uid() IS NULL THEN
    RAISE EXCEPTION 'not_authenticated' USING ERRCODE = '28000';
  END IF;
  RETURN QUERY
  SELECT l.id, l.member_user_id,
         CASE WHEN COALESCE(c.unlimited, false) THEN NULL ELSE COALESCE(c.balance, 0) END,
         CASE WHEN COALESCE(c.unlimited, false) THEN NULL ELSE COALESCE(c.plan_balance, 0) END,
         COALESCE(c.unlimited, false)
    FROM public.agency_linked_accounts l
    LEFT JOIN public.user_credits c ON c.user_id = l.member_user_id
   WHERE l.agency_user_id = auth.uid()
     AND l.status = 'active'
     AND l.member_user_id IS NOT NULL;
END;
$$;

REVOKE EXECUTE ON FUNCTION public.agency_linked_balances() FROM PUBLIC, anon;
GRANT  EXECUTE ON FUNCTION public.agency_linked_balances() TO authenticated;
