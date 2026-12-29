-- CRM: permisos de equipo calculados UNA vez por consulta (2026-12-29).
--
-- Las políticas de CRM Pro (20261204163000) llamaban a crm_is_teammate() /
-- crm_manages() por cada fila de la tabla, también las de otras cuentas: con
-- miles de cuentas, abrir el CRM pasaba del límite de tiempo de la base
-- («canceling statement due to statement timeout»). Aquí el conjunto de
-- personas visibles se resuelve una sola vez (InitPlan) y las filas se buscan
-- por índice. Quién ve qué NO cambia: son las mismas reglas.

-- La nómina de mi empresa (mismo criterio que team_is_rostered).
CREATE OR REPLACE FUNCTION public.crm_teammate_ids()
RETURNS UUID[]
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public
AS $$
  SELECT CASE WHEN public.team_can_view() THEN COALESCE((
    SELECT array_agg(t.user_id)
      FROM public.sales_team_members t
      JOIN public.profiles p ON p.id = t.user_id
     WHERE t.company_name = public.team_my_company()
       AND btrim(p.company_name) = t.company_name), '{}'::uuid[])
  ELSE '{}'::uuid[] END;
$$;

CREATE OR REPLACE FUNCTION public.crm_managed_ids()
RETURNS UUID[]
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public
AS $$
  SELECT CASE WHEN public.team_is_manager() THEN public.crm_teammate_ids() ELSE '{}'::uuid[] END;
$$;

REVOKE ALL ON FUNCTION public.crm_teammate_ids() FROM PUBLIC, anon;
REVOKE ALL ON FUNCTION public.crm_managed_ids() FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.crm_teammate_ids() TO authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.crm_managed_ids() TO authenticated, service_role;

-- Lectura del dueño: auth.uid() una vez por consulta.
DO $$
DECLARE t TEXT;
BEGIN
  FOREACH t IN ARRAY ARRAY['crm_companies', 'crm_stages', 'crm_opportunities', 'crm_tasks'] LOOP
    EXECUTE format('ALTER POLICY %I ON public.%I USING (user_id = (SELECT auth.uid()))', 'Owner can select ' || t, t);
  END LOOP;
END $$;

ALTER POLICY "Teammates can select crm_stages" ON public.crm_stages
  USING (user_id = ANY ((SELECT public.crm_teammate_ids())::uuid[]));

ALTER POLICY "Teammates can select crm_companies" ON public.crm_companies
  USING (user_id = ANY ((SELECT public.crm_teammate_ids())::uuid[]));

ALTER POLICY "Owner of record can select crm_opportunities" ON public.crm_opportunities
  USING (owner_id = (SELECT auth.uid())
         OR user_id = ANY ((SELECT public.crm_managed_ids())::uuid[])
         OR owner_id = ANY ((SELECT public.crm_managed_ids())::uuid[]));

ALTER POLICY "Owner of record can update crm_opportunities" ON public.crm_opportunities
  USING (owner_id = (SELECT auth.uid())
         OR user_id = ANY ((SELECT public.crm_managed_ids())::uuid[])
         OR owner_id = ANY ((SELECT public.crm_managed_ids())::uuid[]));

ALTER POLICY "Assignee can select crm_tasks" ON public.crm_tasks
  USING (assignee_id = (SELECT auth.uid())
         OR user_id = ANY ((SELECT public.crm_managed_ids())::uuid[])
         OR assignee_id = ANY ((SELECT public.crm_managed_ids())::uuid[])
         OR (opportunity_id IS NOT NULL AND EXISTS (SELECT 1 FROM public.crm_opportunities o WHERE o.id = opportunity_id)));

ALTER POLICY "Assignee can update crm_tasks" ON public.crm_tasks
  USING (assignee_id = (SELECT auth.uid())
         OR user_id = ANY ((SELECT public.crm_managed_ids())::uuid[]));

ALTER POLICY "Own or managed quotas" ON public.crm_quotas
  USING (user_id = (SELECT auth.uid()) OR user_id = ANY ((SELECT public.crm_managed_ids())::uuid[]));
