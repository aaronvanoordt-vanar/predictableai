-- ─────────────────────────────────────────────────────────────────────────────
-- Logos en las tarjetas de «Mis clientes» para las empresas vinculadas.
--
-- Orden en js/clients.js: el logo que la agencia subió para esa tarjeta
-- (agency_linked_accounts.logo_path, en su propia carpeta de brand-assets) →
-- el que la empresa subió en «Tu marca» (profiles.brand_logo_path) → el
-- ícono de su sitio web → las iniciales.
--
--   · agency_linked_logos(): vínculos activos o pendientes de quien llama.
--     Devuelve la ruta del logo de la agencia y, solo con el vínculo activo,
--     la del logo de marca y el sitio
--     (Contexto → perfil → dominio del correo si es corporativo y no .edu).
--   · Storage: la agencia puede LEER (firmar) el logo de marca de una empresa
--     vinculada y activa. Solo lectura; un vínculo revocado pierde el acceso.
--   · agency_link_set_logo(): la agencia fija o quita el logo de SU tarjeta;
--     la ruta tiene que estar en su propia carpeta.
-- ─────────────────────────────────────────────────────────────────────────────

ALTER TABLE public.agency_linked_accounts
  ADD COLUMN IF NOT EXISTS logo_path text;

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'agency_linked_logo_path_chk') THEN
    ALTER TABLE public.agency_linked_accounts
      ADD CONSTRAINT agency_linked_logo_path_chk CHECK (logo_path IS NULL OR length(logo_path) <= 300);
  END IF;
END $$;

CREATE OR REPLACE FUNCTION public.agency_linked_logos()
RETURNS TABLE (
  id               uuid,
  brand_logo_path  text,
  agency_logo_path text,
  website          text
)
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = public
AS $$
BEGIN
  IF auth.uid() IS NULL THEN
    RAISE EXCEPTION 'not_authenticated' USING ERRCODE = '28000';
  END IF;
  RETURN QUERY
  SELECT l.id,
         CASE WHEN l.status = 'active' THEN NULLIF(to_jsonb(p)->>'brand_logo_path', '') END,
         l.logo_path,
         COALESCE(
           CASE WHEN l.status = 'active' THEN NULLIF(btrim(to_jsonb(i)->>'company_website'), '') END,
           CASE WHEN l.status = 'active' THEN NULLIF(btrim(to_jsonb(p)->>'company_website'), '') END,
           CASE
             WHEN split_part(l.invited_email, '@', 2) <> ''
              AND NOT public.crm_is_free_mail_domain(split_part(l.invited_email, '@', 2))
              AND split_part(l.invited_email, '@', 2) !~ '(^|\.)edu(\.[a-z]{2})?$'
             THEN split_part(l.invited_email, '@', 2)
           END)
    FROM public.agency_linked_accounts l
    LEFT JOIN public.profiles p ON p.id = l.member_user_id
    LEFT JOIN public.intel_hub_intake i ON i.user_id = l.member_user_id
   WHERE l.agency_user_id = auth.uid()
     AND l.status IN ('pending', 'active');
END;
$$;
REVOKE EXECUTE ON FUNCTION public.agency_linked_logos() FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.agency_linked_logos() TO authenticated;

CREATE OR REPLACE FUNCTION public.agency_link_set_logo(p_id uuid, p_path text)
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
BEGIN
  IF auth.uid() IS NULL THEN
    RAISE EXCEPTION 'not_authenticated' USING ERRCODE = '28000';
  END IF;
  IF p_path IS NOT NULL AND (
       split_part(p_path, '/', 1) <> auth.uid()::text
    OR length(p_path) > 300
    OR p_path LIKE '%..%') THEN
    RAISE EXCEPTION 'invalid_path' USING ERRCODE = '22023';
  END IF;
  UPDATE public.agency_linked_accounts
     SET logo_path = NULLIF(p_path, '')
   WHERE id = p_id
     AND agency_user_id = auth.uid()
     AND status IN ('pending', 'active');
  IF NOT FOUND THEN
    RAISE EXCEPTION 'not_found' USING ERRCODE = 'P0002';
  END IF;
END;
$$;
REVOKE EXECUTE ON FUNCTION public.agency_link_set_logo(uuid, text) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.agency_link_set_logo(uuid, text) TO authenticated;

DROP POLICY IF EXISTS "brand_assets_select_linked_agency" ON storage.objects;
CREATE POLICY "brand_assets_select_linked_agency"
  ON storage.objects FOR SELECT
  TO authenticated
  USING (
    bucket_id = 'brand-assets'
    AND EXISTS (
      SELECT 1 FROM public.agency_linked_accounts l
       WHERE l.agency_user_id = auth.uid()
         AND l.status = 'active'
         AND l.member_user_id::text = (storage.foldername(name))[1]
    )
  );
