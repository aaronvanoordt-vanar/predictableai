-- ═══════════════════════════════════════════════════════════════════════════
-- CRM Pro — 2026-12-04 (pedido del dueño: «un CRM tan potente que se pueda
-- contratar solo»). Construye sobre 20261017100001 sin tocar lo que ya funciona:
--
--   • Próximo paso por oportunidad (next_step + next_step_at) — se ve en el
--     dashboard y en «Mi día» del CRM. Además prioridad, categoría de pronóstico
--     (pipeline / best_case / commit / omitted, como Salesforce), tipo de
--     negocio y probabilidad propia (NULL = la de la etapa).
--   • Delegación: owner_id de una oportunidad y assignee_id de una tarea pueden
--     ser una persona de la NÓMINA del equipo (sales_team_members, misma regla
--     que Equipo: team_is_rostered). Quien recibe la delegación la ve y la
--     trabaja; el director/admin ve el pipeline de su nómina. Nadie más.
--     Los leads (prospect_list_members) y coach_meetings NO se abren a nadie:
--     el responsable ve la cuenta y la oportunidad, no la ficha del lead.
--   • crm_activities — registro de actividades a mano (nota, llamada, reunión,
--     email, WhatsApp, LinkedIn, visita) por oportunidad / cuenta / contacto;
--     mueve last_activity_at de la oportunidad (deals estancados).
--   • crm_quotas — cuota mensual de ingresos por persona (pronóstico vs cuota).
--     La pone la propia persona o su director (RPC crm_set_quota).
--   • crm_assignable_users() — a quién se puede delegar (tú + tu nómina).
--
-- Default-deny: toda función nueva se revoca de anon/PUBLIC. Idempotente.
-- ═══════════════════════════════════════════════════════════════════════════

-- ── 1. Columnas nuevas ──────────────────────────────────────────────────────

ALTER TABLE public.crm_opportunities
  ADD COLUMN IF NOT EXISTS next_step         TEXT        CHECK (next_step IS NULL OR char_length(next_step) <= 500),
  ADD COLUMN IF NOT EXISTS next_step_at      DATE,
  ADD COLUMN IF NOT EXISTS priority          TEXT        NOT NULL DEFAULT 'medium' CHECK (priority IN ('low', 'medium', 'high')),
  ADD COLUMN IF NOT EXISTS forecast_category TEXT        NOT NULL DEFAULT 'pipeline' CHECK (forecast_category IN ('pipeline', 'best_case', 'commit', 'omitted')),
  ADD COLUMN IF NOT EXISTS deal_type         TEXT        NOT NULL DEFAULT 'new' CHECK (deal_type IN ('new', 'upsell', 'renewal', 'other')),
  ADD COLUMN IF NOT EXISTS probability       INTEGER     CHECK (probability IS NULL OR probability BETWEEN 0 AND 100),
  ADD COLUMN IF NOT EXISTS last_activity_at  TIMESTAMPTZ;

CREATE INDEX IF NOT EXISTS crm_opportunities_owner_idx ON public.crm_opportunities (owner_id) WHERE owner_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS crm_opportunities_next_step_idx ON public.crm_opportunities (user_id, next_step_at) WHERE next_step_at IS NOT NULL;

ALTER TABLE public.crm_tasks
  ADD COLUMN IF NOT EXISTS assignee_id UUID REFERENCES auth.users(id) ON DELETE SET NULL,
  ADD COLUMN IF NOT EXISTS priority    TEXT NOT NULL DEFAULT 'medium' CHECK (priority IN ('low', 'medium', 'high'));
CREATE INDEX IF NOT EXISTS crm_tasks_assignee_idx ON public.crm_tasks (assignee_id) WHERE assignee_id IS NOT NULL;

COMMENT ON COLUMN public.crm_opportunities.next_step IS 'Próximo paso acordado (Salesforce «Next Step»). Se muestra en el dashboard.';
COMMENT ON COLUMN public.crm_opportunities.owner_id IS 'Responsable: el creador o una persona de su nómina de Equipo (crm_can_assign). NULL = el creador.';
COMMENT ON COLUMN public.crm_tasks.assignee_id IS 'A quién se delegó la tarea (crm_can_assign). NULL = el creador.';

-- ── 2. ¿A quién puede delegar el que llama? ─────────────────────────────────

CREATE OR REPLACE FUNCTION public.crm_can_assign(p_user UUID)
RETURNS BOOLEAN
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public
AS $$
  SELECT p_user IS NOT NULL AND auth.uid() IS NOT NULL AND (
    p_user = auth.uid()
    OR (public.team_can_view() AND public.team_is_rostered(p_user)));
$$;

-- ¿El que llama dirige a `p_user`? (director/admin/cuenta principal con p_user en su nómina)
CREATE OR REPLACE FUNCTION public.crm_manages(p_user UUID)
RETURNS BOOLEAN
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public
AS $$
  SELECT p_user IS NOT NULL AND public.team_is_manager() AND public.team_is_rostered(p_user);
$$;

-- ¿`p_user` es compañero de nómina del que llama? (para leer etapas y cuentas de oportunidades compartidas)
CREATE OR REPLACE FUNCTION public.crm_is_teammate(p_user UUID)
RETURNS BOOLEAN
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public
AS $$
  SELECT p_user IS NOT NULL AND public.team_can_view() AND public.team_is_rostered(p_user);
$$;

REVOKE ALL ON FUNCTION public.crm_can_assign(UUID)  FROM PUBLIC, anon;
REVOKE ALL ON FUNCTION public.crm_manages(UUID)     FROM PUBLIC, anon;
REVOKE ALL ON FUNCTION public.crm_is_teammate(UUID) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.crm_can_assign(UUID)  TO authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.crm_manages(UUID)     TO authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.crm_is_teammate(UUID) TO authenticated, service_role;

-- Tú + tu nómina, con el nombre para mostrar (sin emails de los demás).
CREATE OR REPLACE FUNCTION public.crm_assignable_users()
RETURNS TABLE (user_id UUID, full_name TEXT, role TEXT, is_me BOOLEAN)
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = public
AS $$
BEGIN
  IF auth.uid() IS NULL THEN RAISE EXCEPTION 'not_authenticated' USING ERRCODE = '28000'; END IF;
  RETURN QUERY
    SELECT p.id, COALESCE(NULLIF(btrim(p.full_name), ''), split_part(COALESCE(p.email, ''), '@', 1)), lower(COALESCE(p.role, 'sdr')), TRUE
      FROM public.profiles p WHERE p.id = auth.uid()
    UNION ALL
    SELECT p.id, COALESCE(NULLIF(btrim(p.full_name), ''), split_part(COALESCE(p.email, ''), '@', 1)), lower(COALESCE(p.role, 'sdr')), FALSE
      FROM public.sales_team_members t
      JOIN public.profiles p ON p.id = t.user_id AND btrim(p.company_name) = t.company_name
     WHERE public.team_can_view()
       AND t.company_name = public.team_my_company()
       AND t.user_id <> auth.uid();
END;
$$;
REVOKE ALL ON FUNCTION public.crm_assignable_users() FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.crm_assignable_users() TO authenticated;

-- Nombre visible de una persona (para owner_name al delegar).
CREATE OR REPLACE FUNCTION public.crm_display_name(p_user UUID)
RETURNS TEXT
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public
AS $$
  SELECT left(COALESCE(NULLIF(btrim(full_name), ''), split_part(COALESCE(email, ''), '@', 1)), 120) FROM public.profiles WHERE id = p_user;
$$;
REVOKE ALL ON FUNCTION public.crm_display_name(UUID) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.crm_display_name(UUID) TO service_role;

-- ── 3. Validación de oportunidades (reemplaza la de 20261017100001) ─────────
-- Igual que antes + user_id inmutable + delegación a la nómina.

CREATE OR REPLACE FUNCTION public.crm_opportunities_validate()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_stage   public.crm_stages;
  v_actor   TEXT := NULLIF(current_setting('crm.actor', true), '');
  v_changed BOOLEAN;
  v_uid     UUID := auth.uid();
BEGIN
  IF TG_OP = 'UPDATE' THEN NEW.user_id := OLD.user_id; END IF;
  v_changed := TG_OP = 'INSERT' OR NEW.stage_id IS DISTINCT FROM OLD.stage_id;

  SELECT * INTO v_stage FROM public.crm_stages WHERE id = NEW.stage_id AND user_id = NEW.user_id;
  IF v_stage.id IS NULL THEN
    RAISE EXCEPTION 'invalid_stage' USING ERRCODE = '23503', HINT = 'La etapa no existe o no es de tu pipeline.';
  END IF;
  IF NEW.company_id IS NOT NULL AND (TG_OP = 'INSERT' OR NEW.company_id IS DISTINCT FROM OLD.company_id)
     AND NOT EXISTS (SELECT 1 FROM public.crm_companies c WHERE c.id = NEW.company_id AND c.user_id = NEW.user_id) THEN
    RAISE EXCEPTION 'invalid_company' USING ERRCODE = '23503';
  END IF;
  IF NEW.member_id IS NOT NULL AND (TG_OP = 'INSERT' OR NEW.member_id IS DISTINCT FROM OLD.member_id) THEN
    IF NOT EXISTS (SELECT 1 FROM public.prospect_list_members m WHERE m.id = NEW.member_id AND m.user_id = NEW.user_id) THEN
      RAISE EXCEPTION 'invalid_contact' USING ERRCODE = '23503';
    END IF;
    IF NEW.company_id IS NULL THEN
      SELECT m.company_id INTO NEW.company_id FROM public.prospect_list_members m WHERE m.id = NEW.member_id;
    END IF;
  END IF;

  -- Responsable: el creador o alguien de la nómina del que escribe.
  IF TG_OP = 'INSERT' AND NEW.owner_id IS NULL THEN NEW.owner_id := NEW.user_id; END IF;
  IF TG_OP = 'INSERT' OR NEW.owner_id IS DISTINCT FROM OLD.owner_id THEN
    IF NEW.owner_id IS NULL THEN
      NEW.owner_id := NEW.user_id;
    ELSIF NEW.owner_id <> NEW.user_id THEN
      IF v_uid IS NULL THEN
        NEW.owner_id := CASE WHEN TG_OP = 'INSERT' THEN NEW.user_id ELSE OLD.owner_id END;
      ELSIF NOT public.crm_can_assign(NEW.owner_id) THEN
        RAISE EXCEPTION 'invalid_owner' USING ERRCODE = '42501', HINT = 'Solo puedes delegar a personas de tu equipo.';
      END IF;
    END IF;
    IF TG_OP = 'UPDATE' AND v_uid IS NOT NULL AND v_uid <> NEW.user_id
       AND v_uid IS DISTINCT FROM OLD.owner_id AND NOT public.crm_manages(NEW.user_id) THEN
      RAISE EXCEPTION 'owner_change_forbidden' USING ERRCODE = '42501';
    END IF;
    IF NEW.owner_id IS NOT NULL AND (TG_OP = 'UPDATE' OR NEW.owner_name IS NULL) THEN
      NEW.owner_name := COALESCE(public.crm_display_name(NEW.owner_id), NEW.owner_name);
    END IF;
  END IF;

  NEW.name := btrim(NEW.name);
  NEW.currency := upper(btrim(NEW.currency));
  NEW.next_step := NULLIF(btrim(COALESCE(NEW.next_step, '')), '');

  IF v_stage.kind = 'lost' THEN
    IF NEW.lost_reason IS NULL THEN
      RAISE EXCEPTION 'lost_reason_required' USING ERRCODE = '23514', HINT = 'Una oportunidad perdida necesita su motivo.';
    END IF;
    IF NEW.lost_reason = 'otro' AND char_length(btrim(COALESCE(NEW.lost_note, ''))) < 3 THEN
      RAISE EXCEPTION 'lost_note_required' USING ERRCODE = '23514', HINT = 'Con el motivo «Otro», escribe cuál fue.';
    END IF;
  ELSE
    NEW.lost_reason := NULL;
    NEW.lost_note := NULL;
    NEW.lost_competitor := NULL;
  END IF;

  IF v_stage.kind IN ('won', 'lost') THEN
    IF TG_OP = 'INSERT' THEN
      NEW.closed_at := COALESCE(NEW.closed_at, NOW());
    ELSIF v_changed AND NEW.closed_at IS NOT DISTINCT FROM OLD.closed_at THEN
      NEW.closed_at := NOW();
    ELSE
      NEW.closed_at := COALESCE(NEW.closed_at, NOW());
    END IF;
  ELSE
    NEW.closed_at := NULL;
  END IF;

  IF v_changed THEN
    NEW.stage_changed_at := NOW();
    NEW.stage_changed_by := CASE
      WHEN v_actor IN ('user', 'coach', 'api', 'integration') THEN v_actor
      WHEN COALESCE(auth.role(), '') = 'service_role' THEN 'api'
      ELSE 'user' END;
  ELSE
    NEW.stage_changed_at := OLD.stage_changed_at;
    NEW.stage_changed_by := OLD.stage_changed_by;
  END IF;
  RETURN NEW;
END;
$$;

REVOKE ALL ON FUNCTION public.crm_opportunities_validate() FROM PUBLIC, anon, authenticated;

-- ── 4. Validación de tareas (reemplaza la de 20261017100001) ────────────────
-- Una tarea puede colgar de una oportunidad que el autor creó O que le
-- delegaron; la cuenta y el contacto entonces vienen de la oportunidad.

CREATE OR REPLACE FUNCTION public.crm_tasks_validate()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_opp public.crm_opportunities;
BEGIN
  IF TG_OP = 'UPDATE' THEN NEW.user_id := OLD.user_id; END IF;
  IF NEW.opportunity_id IS NOT NULL AND (TG_OP = 'INSERT' OR NEW.opportunity_id IS DISTINCT FROM OLD.opportunity_id) THEN
    SELECT * INTO v_opp FROM public.crm_opportunities o
     WHERE o.id = NEW.opportunity_id
       AND (o.user_id = NEW.user_id OR o.owner_id = NEW.user_id OR public.crm_manages(o.user_id));
    IF v_opp.id IS NULL THEN
      RAISE EXCEPTION 'invalid_opportunity' USING ERRCODE = '23503';
    END IF;
    NEW.company_id := COALESCE(v_opp.company_id, CASE WHEN v_opp.user_id = NEW.user_id THEN NEW.company_id END);
    NEW.member_id := COALESCE(v_opp.member_id, CASE WHEN v_opp.user_id = NEW.user_id THEN NEW.member_id END);
  ELSIF TG_OP = 'INSERT' OR NEW.member_id IS DISTINCT FROM OLD.member_id OR NEW.company_id IS DISTINCT FROM OLD.company_id THEN
    IF NEW.member_id IS NOT NULL THEN
      IF NOT EXISTS (SELECT 1 FROM public.prospect_list_members m WHERE m.id = NEW.member_id AND m.user_id = NEW.user_id) THEN
        RAISE EXCEPTION 'invalid_contact' USING ERRCODE = '23503';
      END IF;
      IF NEW.company_id IS NULL THEN
        SELECT m.company_id INTO NEW.company_id FROM public.prospect_list_members m WHERE m.id = NEW.member_id;
      END IF;
    END IF;
    IF NEW.company_id IS NOT NULL AND NEW.opportunity_id IS NULL
       AND NOT EXISTS (SELECT 1 FROM public.crm_companies c WHERE c.id = NEW.company_id AND c.user_id = NEW.user_id) THEN
      RAISE EXCEPTION 'invalid_company' USING ERRCODE = '23503';
    END IF;
  END IF;

  IF TG_OP = 'INSERT' AND NEW.assignee_id IS NULL THEN NEW.assignee_id := NEW.user_id; END IF;
  IF (TG_OP = 'INSERT' OR NEW.assignee_id IS DISTINCT FROM OLD.assignee_id) THEN
    IF NEW.assignee_id IS NULL THEN NEW.assignee_id := NEW.user_id; END IF;
    IF NEW.assignee_id <> NEW.user_id AND auth.uid() IS NOT NULL AND NOT public.crm_can_assign(NEW.assignee_id) THEN
      RAISE EXCEPTION 'invalid_owner' USING ERRCODE = '42501', HINT = 'Solo puedes delegar a personas de tu equipo.';
    END IF;
    IF NEW.assignee_id <> NEW.user_id AND auth.uid() IS NULL THEN
      NEW.assignee_id := CASE WHEN TG_OP = 'INSERT' THEN NEW.user_id ELSE OLD.assignee_id END;
    END IF;
    NEW.owner_name := COALESCE(public.crm_display_name(NEW.assignee_id), NEW.owner_name);
  END IF;
  NEW.title := btrim(NEW.title);
  RETURN NEW;
END;
$$;

REVOKE ALL ON FUNCTION public.crm_tasks_validate() FROM PUBLIC, anon, authenticated;

DROP TRIGGER IF EXISTS crm_tasks_validate ON public.crm_tasks;
CREATE TRIGGER crm_tasks_validate
  BEFORE INSERT OR UPDATE OF opportunity_id, member_id, company_id, title, assignee_id, user_id ON public.crm_tasks
  FOR EACH ROW EXECUTE FUNCTION public.crm_tasks_validate();

-- ── 5. RLS: delegación y vista del director ─────────────────────────────────
-- Las políticas de dueño de 20261017100001 siguen; estas se SUMAN (permissive).

DROP POLICY IF EXISTS "Owner of record can select crm_opportunities" ON public.crm_opportunities;
CREATE POLICY "Owner of record can select crm_opportunities" ON public.crm_opportunities
  FOR SELECT TO authenticated
  USING (owner_id = auth.uid() OR public.crm_manages(user_id) OR public.crm_manages(owner_id));

DROP POLICY IF EXISTS "Owner of record can update crm_opportunities" ON public.crm_opportunities;
CREATE POLICY "Owner of record can update crm_opportunities" ON public.crm_opportunities
  FOR UPDATE TO authenticated
  USING (owner_id = auth.uid() OR public.crm_manages(user_id) OR public.crm_manages(owner_id))
  WITH CHECK (owner_id = auth.uid() OR public.crm_can_assign(owner_id) OR public.crm_manages(user_id));

-- Etapas y cuentas de un compañero de nómina: solo lectura (para pintar sus
-- oportunidades delegadas y la vista del equipo; firmografía, no leads).
DROP POLICY IF EXISTS "Teammates can select crm_stages" ON public.crm_stages;
CREATE POLICY "Teammates can select crm_stages" ON public.crm_stages
  FOR SELECT TO authenticated USING (public.crm_is_teammate(user_id));

DROP POLICY IF EXISTS "Teammates can select crm_companies" ON public.crm_companies;
CREATE POLICY "Teammates can select crm_companies" ON public.crm_companies
  FOR SELECT TO authenticated USING (public.crm_is_teammate(user_id));

DROP POLICY IF EXISTS "Visible opportunity history" ON public.crm_opportunity_history;
CREATE POLICY "Visible opportunity history" ON public.crm_opportunity_history
  FOR SELECT TO authenticated
  USING (EXISTS (SELECT 1 FROM public.crm_opportunities o WHERE o.id = opportunity_id));

DROP POLICY IF EXISTS "Assignee can select crm_tasks" ON public.crm_tasks;
CREATE POLICY "Assignee can select crm_tasks" ON public.crm_tasks
  FOR SELECT TO authenticated
  USING (assignee_id = auth.uid() OR public.crm_manages(user_id) OR public.crm_manages(assignee_id)
         OR (opportunity_id IS NOT NULL AND EXISTS (SELECT 1 FROM public.crm_opportunities o WHERE o.id = opportunity_id)));

DROP POLICY IF EXISTS "Assignee can update crm_tasks" ON public.crm_tasks;
CREATE POLICY "Assignee can update crm_tasks" ON public.crm_tasks
  FOR UPDATE TO authenticated
  USING (assignee_id = auth.uid() OR public.crm_manages(user_id))
  WITH CHECK (assignee_id = auth.uid() OR public.crm_can_assign(assignee_id) OR public.crm_manages(user_id));

-- ── 6. Actividades ──────────────────────────────────────────────────────────

CREATE TABLE IF NOT EXISTS public.crm_activities (
  id             UUID        PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id        UUID        NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
  kind           TEXT        NOT NULL DEFAULT 'note' CHECK (kind IN ('note', 'call', 'meeting', 'email', 'whatsapp', 'linkedin', 'visit', 'other')),
  subject        TEXT        CHECK (subject IS NULL OR char_length(subject) <= 200),
  body           TEXT        CHECK (body IS NULL OR char_length(body) <= 8000),
  outcome        TEXT        CHECK (outcome IS NULL OR outcome IN ('positive', 'neutral', 'negative', 'no_answer')),
  duration_min   INTEGER     CHECK (duration_min IS NULL OR duration_min BETWEEN 0 AND 1440),
  occurred_at    TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  opportunity_id UUID        REFERENCES public.crm_opportunities(id) ON DELETE CASCADE,
  company_id     UUID        REFERENCES public.crm_companies(id) ON DELETE CASCADE,
  member_id      UUID        REFERENCES public.prospect_list_members(id) ON DELETE SET NULL,
  author_name    TEXT        CHECK (author_name IS NULL OR char_length(author_name) <= 120),
  created_at     TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at     TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT crm_activities_has_text CHECK (char_length(btrim(COALESCE(subject, '') || COALESCE(body, ''))) > 0)
);

CREATE INDEX IF NOT EXISTS crm_activities_opp_idx ON public.crm_activities (opportunity_id, occurred_at DESC) WHERE opportunity_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS crm_activities_company_idx ON public.crm_activities (company_id, occurred_at DESC) WHERE company_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS crm_activities_user_idx ON public.crm_activities (user_id, occurred_at DESC);

DROP TRIGGER IF EXISTS crm_activities_updated_at ON public.crm_activities;
CREATE TRIGGER crm_activities_updated_at
  BEFORE UPDATE ON public.crm_activities
  FOR EACH ROW EXECUTE FUNCTION public.set_updated_at();

CREATE OR REPLACE FUNCTION public.crm_activities_validate()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_opp public.crm_opportunities;
BEGIN
  IF TG_OP = 'UPDATE' THEN
    NEW.user_id := OLD.user_id;
    NEW.opportunity_id := OLD.opportunity_id;
    NEW.company_id := OLD.company_id;
    NEW.member_id := OLD.member_id;
    RETURN NEW;
  END IF;
  IF NEW.opportunity_id IS NOT NULL THEN
    SELECT * INTO v_opp FROM public.crm_opportunities o
     WHERE o.id = NEW.opportunity_id
       AND (o.user_id = NEW.user_id OR o.owner_id = NEW.user_id OR public.crm_manages(o.user_id));
    IF v_opp.id IS NULL THEN RAISE EXCEPTION 'invalid_opportunity' USING ERRCODE = '23503'; END IF;
    NEW.company_id := v_opp.company_id;
    NEW.member_id := v_opp.member_id;
  ELSE
    IF NEW.member_id IS NOT NULL THEN
      IF NOT EXISTS (SELECT 1 FROM public.prospect_list_members m WHERE m.id = NEW.member_id AND m.user_id = NEW.user_id) THEN
        RAISE EXCEPTION 'invalid_contact' USING ERRCODE = '23503';
      END IF;
      IF NEW.company_id IS NULL THEN
        SELECT m.company_id INTO NEW.company_id FROM public.prospect_list_members m WHERE m.id = NEW.member_id;
      END IF;
    END IF;
    IF NEW.company_id IS NOT NULL
       AND NOT EXISTS (SELECT 1 FROM public.crm_companies c WHERE c.id = NEW.company_id AND (c.user_id = NEW.user_id OR public.crm_is_teammate(c.user_id))) THEN
      RAISE EXCEPTION 'invalid_company' USING ERRCODE = '23503';
    END IF;
    IF NEW.company_id IS NULL AND NEW.member_id IS NULL THEN
      RAISE EXCEPTION 'activity_needs_subject' USING ERRCODE = '23514', HINT = 'Una actividad va en una oportunidad, una cuenta o un contacto.';
    END IF;
  END IF;
  NEW.author_name := COALESCE(public.crm_display_name(NEW.user_id), NEW.author_name);
  RETURN NEW;
END;
$$;
REVOKE ALL ON FUNCTION public.crm_activities_validate() FROM PUBLIC, anon, authenticated;

DROP TRIGGER IF EXISTS crm_activities_validate ON public.crm_activities;
CREATE TRIGGER crm_activities_validate
  BEFORE INSERT OR UPDATE ON public.crm_activities
  FOR EACH ROW EXECUTE FUNCTION public.crm_activities_validate();

-- La actividad más reciente marca la oportunidad (deals estancados).
CREATE OR REPLACE FUNCTION public.crm_activities_after()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
BEGIN
  IF NEW.opportunity_id IS NOT NULL THEN
    UPDATE public.crm_opportunities
       SET last_activity_at = GREATEST(COALESCE(last_activity_at, NEW.occurred_at), NEW.occurred_at)
     WHERE id = NEW.opportunity_id
       AND (last_activity_at IS NULL OR last_activity_at < NEW.occurred_at);
  END IF;
  RETURN NULL;
EXCEPTION WHEN OTHERS THEN
  RAISE WARNING 'crm_activities_after: %', SQLERRM;
  RETURN NULL;
END;
$$;
REVOKE ALL ON FUNCTION public.crm_activities_after() FROM PUBLIC, anon, authenticated;

DROP TRIGGER IF EXISTS crm_activities_after ON public.crm_activities;
CREATE TRIGGER crm_activities_after
  AFTER INSERT ON public.crm_activities
  FOR EACH ROW EXECUTE FUNCTION public.crm_activities_after();

ALTER TABLE public.crm_activities ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.crm_activities FROM anon, PUBLIC;
GRANT SELECT, INSERT, UPDATE, DELETE ON public.crm_activities TO authenticated;

DROP POLICY IF EXISTS "Visible crm_activities" ON public.crm_activities;
CREATE POLICY "Visible crm_activities" ON public.crm_activities
  FOR SELECT TO authenticated
  USING (user_id = auth.uid()
         OR (opportunity_id IS NOT NULL AND EXISTS (SELECT 1 FROM public.crm_opportunities o WHERE o.id = opportunity_id))
         OR (company_id IS NOT NULL AND EXISTS (SELECT 1 FROM public.crm_companies c WHERE c.id = company_id AND c.user_id = auth.uid())));
DROP POLICY IF EXISTS "Author can insert crm_activities" ON public.crm_activities;
CREATE POLICY "Author can insert crm_activities" ON public.crm_activities
  FOR INSERT TO authenticated WITH CHECK (user_id = auth.uid());
DROP POLICY IF EXISTS "Author can update crm_activities" ON public.crm_activities;
CREATE POLICY "Author can update crm_activities" ON public.crm_activities
  FOR UPDATE TO authenticated USING (user_id = auth.uid()) WITH CHECK (user_id = auth.uid());
DROP POLICY IF EXISTS "Author can delete crm_activities" ON public.crm_activities;
CREATE POLICY "Author can delete crm_activities" ON public.crm_activities
  FOR DELETE TO authenticated USING (user_id = auth.uid());

-- ── 7. Cuotas ───────────────────────────────────────────────────────────────

CREATE TABLE IF NOT EXISTS public.crm_quotas (
  user_id    UUID          NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
  month      DATE          NOT NULL CHECK (EXTRACT(DAY FROM month) = 1),
  currency   TEXT          NOT NULL DEFAULT 'USD' CHECK (currency ~ '^[A-Z]{3}$'),
  amount     NUMERIC(16,2) NOT NULL CHECK (amount > 0),
  set_by     UUID          REFERENCES auth.users(id) ON DELETE SET NULL,
  created_at TIMESTAMPTZ   NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ   NOT NULL DEFAULT NOW(),
  PRIMARY KEY (user_id, month)
);

DROP TRIGGER IF EXISTS crm_quotas_updated_at ON public.crm_quotas;
CREATE TRIGGER crm_quotas_updated_at
  BEFORE UPDATE ON public.crm_quotas
  FOR EACH ROW EXECUTE FUNCTION public.set_updated_at();

ALTER TABLE public.crm_quotas ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.crm_quotas FROM anon, PUBLIC, authenticated;
GRANT SELECT ON public.crm_quotas TO authenticated;
DROP POLICY IF EXISTS "Own or managed quotas" ON public.crm_quotas;
CREATE POLICY "Own or managed quotas" ON public.crm_quotas
  FOR SELECT TO authenticated USING (user_id = auth.uid() OR public.crm_manages(user_id));

-- amount NULL o 0 = quitar la cuota de ese mes.
CREATE OR REPLACE FUNCTION public.crm_set_quota(p_user UUID, p_month DATE, p_amount NUMERIC, p_currency TEXT DEFAULT 'USD')
RETURNS JSONB
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public
AS $$
DECLARE
  v_user  UUID := COALESCE(p_user, auth.uid());
  v_month DATE := date_trunc('month', COALESCE(p_month, CURRENT_DATE))::DATE;
  v_cur   TEXT := upper(btrim(COALESCE(p_currency, 'USD')));
BEGIN
  IF auth.uid() IS NULL THEN RAISE EXCEPTION 'not_authenticated' USING ERRCODE = '28000'; END IF;
  IF v_user <> auth.uid() AND NOT public.crm_manages(v_user) THEN
    RAISE EXCEPTION 'forbidden' USING ERRCODE = '42501', HINT = 'Solo tu director puede fijar la cuota de otra persona.';
  END IF;
  IF v_cur !~ '^[A-Z]{3}$' THEN RAISE EXCEPTION 'invalid_currency' USING ERRCODE = '22023'; END IF;
  IF p_amount IS NULL OR p_amount <= 0 THEN
    DELETE FROM public.crm_quotas WHERE user_id = v_user AND month = v_month;
    RETURN jsonb_build_object('user_id', v_user, 'month', v_month, 'amount', NULL);
  END IF;
  IF p_amount > 99999999999999 THEN RAISE EXCEPTION 'invalid_amount' USING ERRCODE = '22023'; END IF;
  INSERT INTO public.crm_quotas (user_id, month, currency, amount, set_by)
  VALUES (v_user, v_month, v_cur, round(p_amount, 2), auth.uid())
  ON CONFLICT (user_id, month) DO UPDATE SET currency = EXCLUDED.currency, amount = EXCLUDED.amount, set_by = EXCLUDED.set_by;
  RETURN jsonb_build_object('user_id', v_user, 'month', v_month, 'amount', round(p_amount, 2), 'currency', v_cur);
END;
$$;
REVOKE ALL ON FUNCTION public.crm_set_quota(UUID, DATE, NUMERIC, TEXT) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.crm_set_quota(UUID, DATE, NUMERIC, TEXT) TO authenticated;
