// js/prospecting-data.js
// ───────────────────────────────────────────────────────────
// Capa de datos de Prospección: habla con el edge function
// apollo-proxy (Apollo API), con Supabase (prospect_lists /
// prospect_list_members), con gmail-proxy (hilo de Gmail) y con
// generate-outreach (mensajes IA). Las secuencias de Apollo y la
// bandeja de correos de secuencias se retiraron el 2026-09-03: los
// envíos viven en Campañas (js/campaigns.js + campaign-run).
//
// Contrato consumido por js/prospecting.js y js/campaigns.js
// (window.prospectingData).
// Todas las funciones async lanzan Error con mensaje en español.
// ───────────────────────────────────────────────────────────
(function (global) {
  'use strict';

  const BULK_MATCH_CHUNK = 10; // límite del API de Apollo (people/bulk_match)
  const SENDER_LS_KEY = 'prospecting_sender_v1';

  // ── Pipeline CRM (columna contact_status de prospect_list_members) ──
  // Valores = datos en Supabase (no traducir); labels = UI en español.
  const CONTACT_STATUSES = [
    { value: 'no_contactado',     label: 'No contactado',       pill: 'gray'   },
    { value: 'en_campana',        label: 'En campaña',          pill: 'purple' },
    { value: 'saludo_enviado',    label: 'Saludo enviado',      pill: 'blue'   },
    { value: 'conexion_enviada',  label: 'Conexión enviada',    pill: 'blue'   },
    { value: 'conexion_aceptada', label: 'Conexión aceptada',   pill: 'teal'   },
    { value: 'respondio',         label: 'Respondió',           pill: 'teal'   },
    { value: 'reunion_agendada',  label: 'Reunión conseguida',  pill: 'green'  },
    { value: 'reunion_tomada',    label: 'Reunión tomada',      pill: 'teal'   },
    { value: 'no_interesado',     label: 'No interesado',       pill: 'red'    },
    { value: 'no_show',           label: 'No se presentó',      pill: 'amber'  },
    { value: 'dado_de_baja',      label: 'Dado de baja',        pill: 'red'    },
  ];
  // Estados que cuentan como "reunión conseguida" en el dashboard.
  const MEETING_STATUSES = ['reunion_agendada', 'reunion_tomada'];

  // ── Helpers base ───────────────────────────────────────────

  function sb() {
    if (!global.supabaseClient) throw new Error('Supabase no está inicializado. Recarga la página.');
    return global.supabaseClient;
  }

  async function getUserId() {
    if (global.currentUser?.id) return global.currentUser.id;
    const { data } = await sb().auth.getUser();
    if (!data?.user) throw new Error('Sesión expirada. Vuelve a iniciar sesión.');
    return data.user.id;
  }

  async function getAccessToken() {
    const { data } = await sb().auth.getSession();
    const token = data?.session?.access_token;
    if (!token) throw new Error('Sesión expirada. Vuelve a iniciar sesión.');
    return token;
  }

  // Última cabecera X-Apollo-Auth-Mode / X-Apollo-Account-Email vista (las
  // escribe apollo-proxy).
  let lastApolloAuthMode = null;
  let lastApolloAccountEmail = null;

  // Cómo nombrar, en un mensaje de error, la cuenta de Apollo con la que
  // acabamos de hablar — para no decir "tu cuenta de Apollo" a ciegas cuando
  // en realidad puede ser la key compartida de la plataforma.
  function apolloAccountLabel() {
    if (lastApolloAuthMode === 'oauth' || lastApolloAuthMode === 'user_key') {
      return lastApolloAccountEmail ? ' (' + lastApolloAccountEmail + ')' : ' (tu cuenta conectada)';
    }
    if (lastApolloAuthMode === 'platform') return ' (la cuenta compartida de la plataforma, no la tuya)';
    return '';
  }

  async function edgeFetch(fnName, payload) {
    const token = await getAccessToken();
    const res = await fetch(global.SUPABASE_CONFIG.url + '/functions/v1/' + fnName, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: 'Bearer ' + token,
      },
      body: JSON.stringify(payload),
    });
    // De qué cuenta de Apollo salió la respuesta: 'oauth'/'user_key' = la del
    // usuario, 'platform' = la key compartida de la beta (otra cuenta, con
    // sus propias listas, contactos y créditos). Sin esto la UI no puede
    // distinguir "tu cuenta no tiene listas/créditos" de "estamos mirando una
    // cuenta que no es la tuya".
    if (fnName === 'apollo-proxy') {
      lastApolloAuthMode = res.headers.get('X-Apollo-Auth-Mode') || null;
      lastApolloAccountEmail = res.headers.get('X-Apollo-Account-Email') || null;
    }
    let body = null;
    try { body = await res.json(); } catch (_) { /* respuesta no-JSON */ }
    if (!res.ok) {
      const detail = body?.detail || body?.error || body?.message || ('HTTP ' + res.status);
      // Solo el proxy habla con Apollo: no etiquetar errores de otras
      // functions (p. ej. la IA de generate-outreach) como "Error de Apollo".
      let msg;
      if (fnName === 'apollo-proxy' && body?.error === 'insufficient_credits') {
        // Este 402 lo pone predictable.ai, no Apollo: solo se cobra en modo
        // 'platform' (sin cuenta de Apollo propia conectada), contra el saldo
        // de créditos de predictable, no contra los créditos del Apollo del
        // usuario — mezclarlo con el error de abajo fue justo lo que confundió
        // a un cliente nuevo (sin Apollo conectado, 0 créditos de predictable)
        // con "no tengo créditos en Apollo" cuando su Apollo sí tenía.
        msg = 'Se agotaron tus créditos de predictable.ai para usar la cuenta de Apollo compartida de la plataforma' +
          (body.cost != null && body.balance != null ? ' (necesitas ' + body.cost + ', tienes ' + body.balance + ')' : '') +
          '. Esto no tiene relación con tu cuenta de Apollo — conecta la tuya en Buscar (Base de datos → Conectar Apollo) para dejar de depender de este saldo, o recarga créditos de predictable.ai.';
      } else if (fnName === 'apollo-proxy' && body?.error === 'trial_reveal_limit') {
        // Tope de la prueba gratis con la cuenta compartida (_shared/trial-limits.ts).
        msg = body.message || 'Llegaste al tope de la prueba gratis con la cuenta de Apollo compartida. Conecta tu Apollo o activa Starter.';
      } else {
        msg = fnName === 'apollo-proxy'
          ? apolloErrorMessage(detail, res.status)
          : fnName === 'gmail-proxy'
            ? gmailErrorMessage(detail, res.status)
            : res.status === 401
              ? 'Sesión expirada. Vuelve a iniciar sesión.'
              : 'No se pudo generar el contenido (' + detail + '). Reintenta.';
      }
      const err = new Error(msg);
      err.status = res.status;
      err.detail = detail;
      throw err;
    }
    return body;
  }

  // Todas las llamadas a Apollo van vía el edge function apollo-proxy
  // (la API key vive en secrets de Supabase, nunca en el cliente); el proxy
  // valida el endpoint contra su allowlist.
  function apolloProxy(endpoint, body) {
    return edgeFetch('apollo-proxy', { endpoint, body: body || {} });
  }

  function apolloErrorMessage(detail, status) {
    const d = String(detail || '').toLowerCase();
    // El proxy bloquea los endpoints de correo cuando la credencial es la key
    // compartida de la beta: ese buzón es de otra cuenta, no del usuario.
    if (d === 'apollo_account_required')
      return 'Para enviar con Apollo conecta tu propia cuenta de Apollo en Buscar (Base de datos → Conectar Apollo), o envía desde tu correo laboral (Canales → Email).';
    if (d === 'apollo_unavailable')
      return 'Apollo no está disponible ahora en Predictable, así que la búsqueda y el enriquecimiento no funcionan. Conecta tu propio Apollo en Buscar (Base de datos → Conectar Apollo) o avisa al equipo de Predictable.';
    if (d === 'apollo_key_rejected')
      return 'Apollo rechazó la API key de tu cuenta conectada' + apolloAccountLabel() + '. Vuelve a conectarla en Buscar (Base de datos → Cambiar API key).';
    if (d === 'apollo_account_required_companies')
      return 'Conecta tu cuenta de Apollo en Buscar (Base de datos → Conectar Apollo) para buscar empresas: cada página usa 1 crédito de tu Apollo.';
    if (status === 401) return 'Sesión expirada. Vuelve a iniciar sesión.';
    if (status === 403 || d.includes('master key') || d.includes('api key is not a master'))
      return 'Tu API key de Apollo debe ser una master key para esta operación (403).';
    if (status === 429 || d.includes('rate limit'))
      return 'Apollo limitó las solicitudes (429). Espera un minuto y reintenta.';
    // Este 402 viene de Apollo mismo (no de predictable.ai — ese caso se
    // maneja aparte en edgeFetch): son los créditos de la cuenta de Apollo
    // que respondió la llamada, así que hay que decir cuál es.
    if (status === 402 || d.includes('insufficient') || d.includes('credit'))
      return 'No hay créditos suficientes en la cuenta de Apollo conectada' + apolloAccountLabel() + '.';
    if (d.includes('endpoint not allowed'))
      return 'El proxy de Apollo no reconoce este endpoint — hay que volver a desplegar apollo-proxy (supabase functions deploy apollo-proxy).';
    return 'Error de Apollo: ' + detail;
  }

  // Los dos estados de "hay que (re)conectar Gmail" viajan como 428 con un
  // código estable, para que la UI ofrezca el botón en vez de un error suelto.
  function gmailErrorMessage(detail, status) {
    const d = String(detail || '');
    if (d === 'gmail_not_connected') return 'Conecta tu Gmail para leer y responder los hilos.';
    if (d === 'gmail_reauth_required') return 'Se perdió el acceso a Gmail. Vuelve a conectarlo.';
    if (d === 'thread_not_found') return 'Este hilo ya no existe en el buzón conectado.';
    if (status === 401) return 'Sesión expirada. Vuelve a iniciar sesión.';
    if (status === 503) return 'Gmail no está configurado en el servidor todavía.';
    return d || 'No se pudo hablar con Gmail. Reintenta.';
  }

  function isMaskedEmail(email) {
    return !email || String(email).includes('email_not_unlocked');
  }

  // Elimina valores vacíos antes de mandar filtros a Apollo.
  function cleanFilters(filters) {
    const out = {};
    for (const [k, v] of Object.entries(filters || {})) {
      if (v === null || v === undefined || v === '') continue;
      if (Array.isArray(v)) { if (v.length) out[k] = v; continue; }
      if (typeof v === 'object') {
        const nested = cleanFilters(v);
        if (Object.keys(nested).length) out[k] = nested;
        continue;
      }
      out[k] = v;
    }
    return out;
  }

  // ── Búsqueda (0 créditos — no devuelve emails ni teléfonos) ─

  async function searchPeople(filters) {
    const body = cleanFilters(filters);
    if (!body.page) body.page = 1;
    if (!body.per_page) body.per_page = 25;
    const data = await apolloProxy('/mixed_people/api_search', body);
    // El total llega anidado en `pagination` o plano en la raíz según la
    // respuesta de Apollo. Leyendo solo la primera forma, `total_entries`
    // caía al 0 del fallback y la UI daba "Apollo no reporta el total exacto"
    // (y "Página 1 de 1+") aunque Apollo sí hubiera devuelto el total.
    const num = (v) => {
      const n = Number(v);
      return Number.isFinite(n) && n > 0 ? n : 0;
    };
    const pg = data?.pagination || {};
    return {
      people: data?.people || [],
      contacts: data?.contacts || [],
      pagination: {
        page: num(pg.page) || body.page,
        per_page: num(pg.per_page) || body.per_page,
        total_entries: num(pg.total_entries) || num(data?.total_entries),
        total_pages: num(pg.total_pages) || num(data?.total_pages),
      },
      breadcrumbs: data?.breadcrumbs || [],
      partial_results_only: !!data?.partial_results_only,
    };
  }

  // ── Búsqueda de empresas (Buscar → Empresas) ────────────────
  // /mixed_companies/search: con el Apollo propio usa 1 crédito de esa cuenta
  // por página; con la base integrada cobra 2 de Predictable (2026-11-23).
  // Apollo devuelve las empresas guardadas en la cuenta (`accounts`) aparte de
  // las demás (`organizations`): se juntan, sin repetir, con `saved` marcado.
  async function searchCompanies(filters) {
    const body = cleanFilters(filters);
    if (!body.page) body.page = 1;
    if (!body.per_page) body.per_page = 25;
    const data = await apolloProxy('/mixed_companies/search', body);
    const num = (v) => {
      const n = Number(v);
      return Number.isFinite(n) && n > 0 ? n : 0;
    };
    const seen = new Set();
    const companies = [];
    const push = (o, saved) => {
      if (!o || typeof o !== 'object') return;
      const key = String(o.organization_id || o.id || o.primary_domain || o.name || '');
      if (!key || seen.has(key)) return;
      seen.add(key);
      companies.push(Object.assign({}, o, { _saved: saved }));
    };
    (data?.accounts || []).forEach((o) => push(o, true));
    (data?.organizations || []).forEach((o) => push(o, false));
    const pg = data?.pagination || {};
    return {
      companies,
      pagination: {
        page: num(pg.page) || body.page,
        per_page: num(pg.per_page) || body.per_page,
        total_entries: num(pg.total_entries) || num(data?.total_entries),
        total_pages: num(pg.total_pages) || num(data?.total_pages),
      },
    };
  }

  // ── ICP desde la búsqueda (Supabase: client_icp + intel_hub_intake) ─
  // El ICP ya no se pregunta en el onboarding: se arma con los filtros que el
  // usuario usa en Búsqueda (search people) y se persiste para que el
  // Intelligence Hub (generate-intel-hub) y el brief (generate-client-brief)
  // lo consuman. Best-effort: nunca lanza ni bloquea la búsqueda.

  let lastIcpSignature = null; // evita re-escribir en cada página de resultados
  let declaredIcp = null;      // ¿el usuario ya declaró su ICP en el contexto?

  // Desde el contexto de empresa v2 el ICP se DECLARA en el primer paso
  // (js/company-context.js), no se deduce de la búsqueda. Si ya está declarado,
  // esta sincronización deja de escribir: una búsqueda exploratoria no puede
  // reescribir en silencio el ICP con el que corren el radar y los mensajes.
  async function hasDeclaredIcp() {
    if (declaredIcp !== null) return declaredIcp;
    try {
      const userId = await getUserId();
      const { data } = await sb().from('intel_hub_intake')
        .select('icp_countries, icp_industry_tags, icp_titles, icp_seniorities, context_confirmed_at')
        .eq('user_id', userId).maybeSingle();
      const filled = (a) => Array.isArray(a) && a.length > 0;
      declaredIcp = !!data && (
        !!data.context_confirmed_at || filled(data.icp_countries) ||
        filled(data.icp_industry_tags) || filled(data.icp_titles) || filled(data.icp_seniorities)
      );
    } catch (e) {
      // Ante la duda, no pisar: es más barato no sincronizar que corromper el ICP.
      declaredIcp = true;
    }
    return declaredIcp;
  }

  async function syncIcpFromSearch(filters) {
    try {
      if (await hasDeclaredIcp()) return;
      const f = filters || {};
      const join = (a) => (Array.isArray(a) ? a.filter(Boolean) : []).join(', ');
      const roles = join(f.person_titles) || join(f.person_seniorities);
      const geos = join([...new Set(
        [].concat(f.person_locations || [], f.organization_locations || [])
      )]);
      const sizes = join((f.organization_num_employees_ranges || [])
        .map((r) => String(r).replace(',', '-')));
      const industries = join([...new Set(
        [].concat(f.q_organization_keyword_tags || [], f.market_segments || [])
      )]);

      if (!roles && !geos && !sizes && !industries) return;

      const signature = JSON.stringify([roles, geos, sizes, industries]);
      if (signature === lastIcpSignature) return;

      const userId = await getUserId();

      // Solo columnas con valor: el upsert de PostgREST no toca las que no
      // se envían, así una búsqueda sin (p. ej.) industria no borra la previa.
      const icp = {};
      if (roles) icp.roles = roles;
      if (geos) icp.geographies = geos;
      if (sizes) icp.company_sizes = sizes;
      if (industries) icp.industries = industries;

      const intake = {};
      if (roles) intake.icp_roles = roles;
      if (geos) intake.icp_geographies = geos;
      if (sizes) intake.icp_company_sizes = sizes;
      if (industries) intake.icp_industries = industries;

      const [r1, r2] = await Promise.all([
        sb().from('client_icp').upsert(
          { profile_id: userId, ...icp },
          { onConflict: 'profile_id' }
        ),
        sb().from('intel_hub_intake').upsert(
          { user_id: userId, ...intake },
          { onConflict: 'user_id' }
        ),
      ]);
      if (r1.error || r2.error) {
        console.warn('[icp-sync]', r1.error || r2.error);
        return;
      }
      lastIcpSignature = signature;
    } catch (e) {
      console.warn('[icp-sync]', e);
    }
  }

  // ── Listas (Supabase, RLS por dueño) ───────────────────────

  async function fetchLists() {
    const { data, error } = await sb()
      .from('prospect_lists')
      .select('id, name, created_at, prospect_list_members(count)')
      .order('created_at', { ascending: false });
    if (error) throw new Error('No se pudieron cargar tus listas: ' + error.message);
    return (data || []).map((l) => ({
      id: l.id,
      name: l.name,
      created_at: l.created_at,
      member_count: l.prospect_list_members?.[0]?.count ?? 0,
    }));
  }

  async function createList(name) {
    const clean = String(name || '').trim();
    if (!clean) throw new Error('Escribe un nombre para la lista.');
    const userId = await getUserId();
    const { data, error } = await sb()
      .from('prospect_lists')
      .insert({ user_id: userId, name: clean })
      .select()
      .single();
    if (error) {
      if (String(error.code) === '23505') throw new Error('Ya tienes una lista con ese nombre.');
      throw new Error('No se pudo crear la lista: ' + error.message);
    }
    return data;
  }

  async function deleteList(listId) {
    const { error } = await sb().from('prospect_lists').delete().eq('id', listId);
    if (error) throw new Error('No se pudo eliminar la lista: ' + error.message);
  }

  async function renameList(listId, newName) {
    const clean = String(newName || '').trim();
    if (!clean) throw new Error('Escribe un nombre para la lista.');
    const { error } = await sb().from('prospect_lists').update({ name: clean }).eq('id', listId);
    if (error) throw new Error('No se pudo renombrar la lista: ' + error.message);
  }

  // Apollo person/contact IDs ya guardados en las listas indicadas — se usa
  // para excluir de la búsqueda a personas ya trabajadas antes (no volver a
  // contactar a quien ya está en una lista).
  // listIds = 'all' lee todas las listas del usuario (RLS por dueño): es el
  // filtro por defecto «Todas mis listas» de Buscar.
  async function fetchListMemberIds(listIds) {
    const all = listIds === 'all';
    const ids = all ? [] : (listIds || []).filter(Boolean);
    const empty = { personIds: new Set(), contactIds: new Set(), linkedinUrls: new Set(), total: 0 };
    if (!all && !ids.length) return empty;
    // PostgREST corta en 1.000 filas por consulta: se pagina para no subcontar.
    const PAGE = 1000;
    let data = [];
    for (let from = 0; ; from += PAGE) {
      let q = sb()
        .from('prospect_list_members')
        .select('apollo_person_id, apollo_contact_id, linkedin_url');
      if (!all) q = q.in('list_id', ids);
      const { data: chunk, error } = await q.order('id').range(from, from + PAGE - 1);
      if (error) throw new Error('No se pudieron leer las listas a excluir: ' + error.message);
      data = data.concat(chunk || []);
      if (!chunk || chunk.length < PAGE) break;
    }
    // total = personas distintas guardadas en las listas excluidas (una persona
    // en dos listas cuenta una vez).
    const distinct = new Set();
    data.forEach((r, i) => distinct.add(r.apollo_person_id || r.apollo_contact_id || normLinkedin(r.linkedin_url) || 'row' + i));
    return {
      personIds: new Set(data.map((r) => r.apollo_person_id).filter(Boolean)),
      contactIds: new Set(data.map((r) => r.apollo_contact_id).filter(Boolean)),
      linkedinUrls: new Set(data.map((r) => normLinkedin(r.linkedin_url)).filter(Boolean)),
      total: distinct.size,
    };
  }

  // linkedin.com/in/<slug> sin protocolo, www, parámetros ni barra final.
  function normLinkedin(url) {
    const m = String(url || '').toLowerCase().match(/linkedin\.com\/in\/([^/?#\s]+)/);
    return m ? m[1] : '';
  }

  // ── Listas de Apollo para excluir (solo cuentas habilitadas) ──
  // apollo-proxy solo deja leer /labels y /contacts/search a las cuentas de
  // _shared/apollo-lists.ts y con su propio Apollo conectado; al resto le
  // responde 403 apollo_lists_not_enabled y aquí se devuelve null para que
  // la UI no muestre nada. Los contactos llegan solo como ids: sirven para
  // ocultarlos de Buscar, no se copian a Predictable.
  async function fetchApolloLists() {
    try {
      const res = await apolloProxy('/labels', {});
      return Array.isArray(res && res.labels) ? res.labels : [];
    } catch (e) {
      if (e && e.detail === 'apollo_lists_not_enabled') return null;
      throw e;
    }
  }

  async function fetchApolloListMemberIds(labelIds) {
    const ids = (labelIds || []).filter(Boolean);
    const out = { personIds: new Set(), contactIds: new Set(), total: 0 };
    if (!ids.length) return out;
    const seen = new Set();
    function take(res) {
      ((res && res.contacts) || []).forEach((c) => {
        if (c.person_id) out.personIds.add(c.person_id);
        if (c.id) out.contactIds.add(c.id);
        seen.add(c.person_id || c.id);
      });
    }
    const page = (n) => apolloProxy('/contacts/search', { contact_label_ids: ids, page: n });
    const first = await page(1);
    take(first);
    // Apollo entrega hasta 500 páginas de 100; se piden de a 5 en paralelo.
    const totalPages = Math.min(500, (first && first.pagination && first.pagination.total_pages) || 1);
    for (let n = 2; n <= totalPages; n += 5) {
      const batch = [];
      for (let k = n; k < n + 5 && k <= totalPages; k++) batch.push(page(k));
      (await Promise.all(batch)).forEach(take);
    }
    out.total = seen.size;
    return out;
  }

  // ── Búsquedas guardadas (Supabase, RLS por dueño) ──────────
  // Apollo no expone una API pública para "saved searches" — solo persiste
  // los criterios de filtro en Predictable. Guardar también en Apollo se
  // logra reutilizando addPeopleToList con los resultados ya cargados.

  async function fetchSavedSearches() {
    const { data, error } = await sb()
      .from('prospect_saved_searches')
      .select('id, name, filters, created_at')
      .order('created_at', { ascending: false });
    if (error) throw new Error('No se pudieron cargar tus búsquedas guardadas: ' + error.message);
    return data || [];
  }

  async function createSavedSearch(name, filters) {
    const clean = String(name || '').trim();
    if (!clean) throw new Error('Escribe un nombre para la búsqueda.');
    const userId = await getUserId();
    const { data, error } = await sb()
      .from('prospect_saved_searches')
      .insert({ user_id: userId, name: clean, filters: filters || {} })
      .select()
      .single();
    if (error) {
      if (String(error.code) === '23505') throw new Error('Ya tienes una búsqueda guardada con ese nombre.');
      throw new Error('No se pudo guardar la búsqueda: ' + error.message);
    }
    return data;
  }

  // Sobrescribe los criterios de una búsqueda ya guardada (p. ej. para que
  // recuerde las listas excluidas y no haya que marcarlas otra vez).
  async function updateSavedSearch(id, filters) {
    const { data, error } = await sb()
      .from('prospect_saved_searches')
      .update({ filters: filters || {} })
      .eq('id', id)
      .select()
      .single();
    if (error) throw new Error('No se pudo actualizar la búsqueda: ' + error.message);
    return data;
  }

  async function deleteSavedSearch(id) {
    const { error } = await sb().from('prospect_saved_searches').delete().eq('id', id);
    if (error) throw new Error('No se pudo eliminar la búsqueda guardada: ' + error.message);
  }

  // PostgREST corta cada respuesta en `max-rows` (1000 por defecto) sin
  // avisar: una lista de 1.500 mostraba 1.000, y el CSV y "Enrolar" salían de
  // ese recorte. Se pagina hasta agotar (orden estable: created_at + id).
  const PAGE = 1000;
  async function fetchAllRows(build) {
    const out = [];
    for (let from = 0; ; from += PAGE) {
      const { data, error } = await build().range(from, from + PAGE - 1);
      if (error) throw error;
      const rows = data || [];
      out.push(...rows);
      if (rows.length < PAGE) break;
    }
    return out;
  }

  async function fetchMembers(listId) {
    try {
      return await fetchAllRows(() => sb()
        .from('prospect_list_members')
        .select('*')
        .eq('list_id', listId)
        .order('created_at', { ascending: false })
        .order('id', { ascending: false }));
    } catch (error) {
      throw new Error('No se pudieron cargar los contactos: ' + (error && error.message ? error.message : error));
    }
  }

  async function deleteMembers(memberIds) {
    if (!memberIds?.length) return;
    const { error } = await sb().from('prospect_list_members').delete().in('id', memberIds);
    if (error) throw new Error('No se pudieron eliminar los contactos: ' + error.message);
  }

  async function updateMember(memberId, patch) {
    const allowed = ['email', 'email_status', 'phone', 'phone_status', 'outreach', 'outreach_status', 'apollo_contact_id', 'snapshot', 'enriched_at', 'contact_status', 'is_favorite', 'company', 'company_domain', 'title', 'first_name', 'last_name', 'name', 'linkedin_url', 'country', 'city', 'state', 'research_notes', 'sources'];
    const safe = {};
    for (const k of allowed) if (k in (patch || {})) safe[k] = patch[k];
    if (!Object.keys(safe).length) return;
    const { error } = await sb().from('prospect_list_members').update(safe).eq('id', memberId);
    if (error) throw new Error('No se pudo actualizar el contacto: ' + error.message);
  }

  // ── Calidad de reunión según el cliente (portal → lead_meetings) ─────
  // Solo lectura: el veredicto lo escribe el cliente final desde su portal
  // (edge function client-portal). Sin la tabla (migración sin aplicar) o sin
  // reuniones devuelve {} y la tabla de Listas se ve como siempre.
  async function fetchMeetingQuality(memberIds) {
    const out = {};
    const ids = (memberIds || []).filter(Boolean);
    for (let i = 0; i < ids.length; i += 200) {
      const { data, error } = await sb().from('lead_meetings')
        .select('member_id, booked_at, held_at, client_verdict, client_reason, verdict_at')
        .in('member_id', ids.slice(i, i + 200));
      if (error) { console.warn('[prospecting-data] lead_meetings', error.message); return out; }
      for (const r of data || []) out[r.member_id] = r;
    }
    return out;
  }

  // ── Contactos (CRM): todos los miembros de todas las listas ─────────
  // Una sola consulta con el nombre de la lista embebido (FK list_id) para
  // que la pestaña Contactos muestre a qué lista pertenece cada persona.
  async function fetchAllContacts() {
    let data;
    try {
      data = await fetchAllRows(() => sb()
        .from('prospect_list_members')
        .select('*, prospect_lists(id, name)')
        .order('created_at', { ascending: false })
        .order('id', { ascending: false }));
    } catch (error) {
      throw new Error('No se pudieron cargar tus contactos: ' + (error && error.message ? error.message : error));
    }
    return data.map((m) => {
      m.list_name = (m.prospect_lists && m.prospect_lists.name) || '—';
      return m;
    });
  }

  // Cambia el estado CRM de un contacto (se refleja en Contactos, Inbox y
  // el dashboard porque todos leen la misma fila de Supabase).
  async function setContactStatus(memberId, status) {
    const valid = CONTACT_STATUSES.some((s) => s.value === status);
    if (!valid) throw new Error('Estado de contacto inválido.');
    await updateMember(memberId, { contact_status: status });
  }

  async function setFavorite(memberId, on) {
    await updateMember(memberId, { is_favorite: !!on });
  }

  // ── Agregar personas a una lista ───────────────────────────
  // Igual que en Apollo: guardar en una lista revela el email laboral.
  // Pipeline: people/bulk_match (1 crédito por match) → POST /contacts
  // (0 créditos, label_names = nombre de la lista) → insert en Supabase.

  // Columnas que se completan con la persona que devuelve Apollo al
  // enriquecer: la búsqueda ya no trae LinkedIn, país ni ciudad, así que
  // solo llegan aquí (antes quedaban únicamente en `snapshot`). Solo rellena
  // huecos, nunca pisa lo que ya tiene la fila. Espejo de
  // supabase/functions/_shared/person-fill.ts; se cambian juntos.
  // Apollo omite de `matches` a quien no encontró: emparejar por posición
  // cruzaba email y nombre entre personas. Se empareja por id; la posición
  // solo vale si todos vinieron y ninguno trae id. Espejo de
  // supabase/functions/_shared/person-fill.ts (alignMatches).
  function alignMatches(ids, matches) {
    const list = Array.isArray(matches) ? matches : [];
    const byId = new Map();
    list.forEach((m) => { if (m && m.id) byId.set(m.id, m); });
    const positional = list.length === ids.length && list.every((m) => !m || !m.id);
    return ids.map((id, i) => byId.get(id) || (positional ? list[i] || null : null));
  }

  function isPartialName(current, full) {
    const s = (v) => (typeof v === 'string' && v.trim() ? v.trim() : null);
    const c = s(current); const f = s(full);
    if (!f) return false;
    if (!c) return true;
    if (c.indexOf('*') !== -1) return true;
    const norm = (x) => x.toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '').split(/\s+/).filter(Boolean);
    const cw = norm(c); const fw = norm(f);
    return cw.length < fw.length && cw.every((w, i) => fw[i] === w);
  }

  function profileFillPatch(row, person) {
    const patch = {};
    if (!person || typeof person !== 'object') return patch;
    const str = (v) => (typeof v === 'string' && v.trim() ? v.trim() : null);
    const org = person.organization || person.account || {};
    const fromPerson = {
      linkedin_url: str(person.linkedin_url),
      title: str(person.title),
      first_name: str(person.first_name),
      last_name: str(person.last_name),
      name: str(person.name) || str([person.first_name, person.last_name].filter(Boolean).join(' ')),
      country: str(person.country),
      city: str(person.city),
      state: str(person.state),
      company: str(org.name) || str(person.organization_name),
      company_domain: str(org.primary_domain) || str(org.domain),
    };
    for (const k of Object.keys(fromPerson)) {
      if (fromPerson[k] && !str(row?.[k])) patch[k] = fromPerson[k];
    }
    if (fromPerson.name && !str(person.last_name_obfuscated) && isPartialName(row?.name, fromPerson.name)) {
      patch.name = fromPerson.name;
      if (fromPerson.first_name) patch.first_name = fromPerson.first_name;
      if (fromPerson.last_name) patch.last_name = fromPerson.last_name;
    }
    return patch;
  }

  function personToRow(person, match, userId, listId, contactId) {
    const p = match || person || {};
    // Apollo's Person schema nests the employer under `organization`, but its
    // Contact schema (returned for people already saved as Apollo contacts —
    // Búsqueda's "Guardado" rows) only carries the employer as flat
    // `organization_name`/`account` fields. Check every shape so the company
    // is never lost depending on which schema the row came from.
    const org = p.organization || person?.organization || p.account || person?.account || {};
    const email = isMaskedEmail(p.email) ? null : p.email;
    return {
      list_id: listId,
      user_id: userId,
      apollo_person_id: person?.id || p.id || null,
      apollo_contact_id: contactId || null,
      first_name: p.first_name || null,
      last_name: p.last_name || null,
      name: p.name || [p.first_name, p.last_name].filter(Boolean).join(' ') || null,
      title: p.title || null,
      company: org.name || p.organization_name || person?.organization_name || null,
      company_domain: org.primary_domain || org.domain || p.organization_domain || null,
      linkedin_url: p.linkedin_url || null,
      email,
      email_status: p.email_status || null,
      city: p.city || null,
      state: p.state || null,
      country: p.country || null,
      snapshot: match || person || {},
      enriched_at: email ? new Date().toISOString() : null,
    };
  }

  // Sin Apollo propio (key compartida), apollo-proxy NO lo crea y responde
  // { contact: null }: esa cuenta es la misma para todos los clientes y el
  // lead se vería desde otro. Devolver null no es un error.
  async function createApolloContact(row, listName) {
    const body = {
      first_name: row.first_name || undefined,
      last_name: row.last_name || undefined,
      title: row.title || undefined,
      organization_name: row.company || undefined,
      email: row.email || undefined,
      website_url: row.company_domain ? 'https://' + row.company_domain : undefined,
      label_names: [listName],
    };
    const data = await apolloProxy('/contacts', body);
    return data?.contact?.id || null;
  }

  // Inserta filas de prospect_list_members con `source` (procedencia del lead,
  // migración 20260919000001). Si la columna aún no existe en producción, se
  // reintenta sin ella: guardar contactos nunca depende del bucle de aprendizaje.
  async function insertMembers(rows, opts) {
    const sel = (opts && opts.select) || 'id';
    const single = !!(opts && opts.single);
    const run = () => {
      const q = sb().from('prospect_list_members');
      return single ? q.insert(rows[0]).select(sel).single() : q.upsert(rows, { onConflict: 'list_id,apollo_person_id', ignoreDuplicates: true }).select(sel);
    };
    let res = await run();
    if (res.error && /source/i.test(res.error.message || '')) {
      rows.forEach((r) => { delete r.source; });
      res = await run();
    }
    return res;
  }

  async function addPeopleToList({ list, people, onProgress, source }) {
    if (!list?.id || !list?.name) throw new Error('Selecciona una lista válida.');
    if (!people?.length) throw new Error('Selecciona al menos una persona.');
    const userId = await getUserId();
    const progress = typeof onProgress === 'function' ? onProgress : () => {};

    // Deduplicar contra los miembros existentes de la lista
    const { data: existing, error: exErr } = await sb()
      .from('prospect_list_members')
      .select('apollo_person_id, apollo_contact_id')
      .eq('list_id', list.id);
    if (exErr) throw new Error('No se pudo leer la lista: ' + exErr.message);
    const existingIds = new Set((existing || []).map((r) => r.apollo_person_id).filter(Boolean));
    const existingContactIds = new Set((existing || []).map((r) => r.apollo_contact_id).filter(Boolean));

    // Las filas "Guardado" de la búsqueda son CONTACTOS de Apollo (otro
    // espacio de IDs): su id NO es un person id — no pasan por bulk_match
    // y ya traen el email desbloqueado. El unique de la tabla no cubre
    // apollo_person_id NULL, así que se deduplican aquí por contact id.
    const savedContacts = people.filter((p) => p?._saved && p?.id && !existingContactIds.has(p.id));
    const fresh = people.filter((p) => !p?._saved && p?.id && !existingIds.has(p.id));
    const alreadyInList = people.length - fresh.length - savedContacts.length;

    const rows = [];
    const src = (source && typeof source === 'object') ? source : { kind: 'search' };
    for (const c of savedContacts) {
      const row = personToRow(c, null, userId, list.id, c.id);
      row.source = src;
      row.apollo_person_id = c.person_id || null; // solo si Apollo lo expone
      row.email = isMaskedEmail(c.email) ? null : c.email;
      row.enriched_at = row.email ? new Date().toISOString() : null;
      rows.push(row);
    }
    // Filas "placeholder" para las personas nuevas: se insertan de inmediato,
    // SIN email (email_status = 'pending'), para que aparezcan en la lista al
    // instante en vez de trabar al usuario esperando a que Apollo revele cada
    // email. El reveal (bulk_match + crear contacto) sigue en segundo plano
    // en enrichFreshRows() y actualiza cada fila cuando termina.
    for (const p of fresh) {
      const row = personToRow(p, null, userId, list.id, null);
      row.source = src;
      row.email = null;
      row.email_status = 'pending';
      row.enriched_at = null;
      rows.push(row);
    }

    // Persistir en Supabase (added = filas realmente insertadas)
    let added = 0;
    let insertedRows = [];
    if (rows.length) {
      progress({ phase: 'saving' });
      const { data: inserted, error } = await insertMembers(rows, { select: 'id, apollo_person_id' });
      if (error) throw new Error('No se pudieron guardar los contactos: ' + error.message);
      insertedRows = inserted || [];
      added = inserted ? inserted.length : rows.length;
    }

    // El reveal de email es lo lento (≈1 crédito y una llamada a Apollo por
    // persona): arranca aquí pero NO se espera — el llamador ya tiene sus
    // filas guardadas y puede cerrar el modal. Corre en el servidor
    // (enrich-list) para que siga aunque se cierre la pestaña; si la función
    // o la migración aún no están desplegadas, cae al reveal en el navegador.
    // `enrichment` es la promesa en curso ({ server: true } en el servidor).
    const freshIds = new Set(fresh.map((p) => p.id));
    const freshMemberIds = insertedRows.filter((r) => freshIds.has(r.apollo_person_id)).map((r) => r.id);
    const enrichment = fresh.length
      ? runEnrichment({
          memberIds: freshMemberIds,
          mode: 'email',
          revealPhones: false,
          inBrowser: () => enrichFreshRows(list, fresh, userId, progress),
          onQueued: () => progress({ phase: 'queued', listId: list.id }),
        })
      : Promise.resolve({ updated: 0, failed: [] });
    enrichment.catch((e) => console.warn('[prospecting-data] enriquecimiento en segundo plano falló:', e.message));

    return { added, alreadyInList, enriching: fresh.length, enrichment };
  }

  // Reveal de email en segundo plano para filas ya insertadas como
  // "pending": bulk_match en lotes de 10 + crear contacto en Apollo (label =
  // nombre de la lista), y UPDATE de cada fila por (list_id, apollo_person_id).
  async function enrichFreshRows(list, fresh, userId, onProgress) {
    const progress = typeof onProgress === 'function' ? onProgress : () => {};
    let updated = 0;
    const failed = [];

    for (let i = 0; i < fresh.length; i += BULK_MATCH_CHUNK) {
      const chunk = fresh.slice(i, i + BULK_MATCH_CHUNK);
      progress({ done: i, total: fresh.length, phase: 'enriching' });
      let matches = new Array(chunk.length).fill(null);
      let chunkError = null;
      try {
        const res = await apolloProxy('/people/bulk_match', {
          details: chunk.map((p) => ({ id: p.id })),
          reveal_personal_emails: false,
        });
        matches = alignMatches(chunk.map((p) => p.id), res?.matches);
      } catch (e) {
        // El lote falló completo: las filas se quedan guardadas (sin email),
        // se reporta como advertencia, no se reintenta.
        chunkError = e.message;
      }

      for (let j = 0; j < chunk.length; j++) {
        const person = chunk[j];
        const match = matches[j] || null;
        const email = match && !isMaskedEmail(match.email) ? match.email : null;
        const patch = Object.assign(
          profileFillPatch(personToRow(person, null, userId, list.id, null), match),
          {
            email,
            email_status: email ? (match.email_status || null) : 'unavailable',
            enriched_at: new Date().toISOString(),
            snapshot: match || person || {},
          });
        try {
          patch.apollo_contact_id = await createApolloContact(
            Object.assign(personToRow(person, match, userId, list.id, null), patch), list.name);
        } catch (e) {
          // No bloquea el guardado local (el motor de campañas reintenta al
          // enviar), pero SÍ se reporta: tragarse esto en silencio dejaba la
          // lista perfecta en Predictable y ausente en Apollo, sin ningún aviso.
          console.warn('[prospecting-data] contacto Apollo falló:', e.message);
          failed.push({
            name: person.name || person.id,
            error: 'Guardado aquí, pero no se pudo crear en Apollo — ' + e.message,
          });
        }
        const { error: updErr } = await sb().from('prospect_list_members')
          .update(patch)
          .eq('list_id', list.id)
          .eq('apollo_person_id', person.id);
        if (updErr) {
          console.warn('[prospecting-data] no se pudo guardar el enriquecimiento:', updErr.message);
          failed.push({ name: person.name || person.id, error: 'No se pudo guardar el email — ' + updErr.message });
        } else if (email) {
          updated++;
        } else if (chunkError) {
          failed.push({ name: person.name || person.id, error: 'Guardado sin email — ' + chunkError });
        }
        // Una fila menos pendiente: la UI la muestra ya con su resultado,
        // sin esperar al resto de la lista.
        progress({ done: i + j + 1, total: fresh.length, phase: 'enriching', listId: list.id, personId: person.id });
      }
    }
    progress({ done: fresh.length, total: fresh.length, phase: 'enriching' });
    return { updated, failed };
  }

  // ── Revelar email por lote, sin guardar nada ────────────────
  // Envoltorio delgado sobre /people/bulk_match (10 personas por llamada,
  // límite de Apollo; 1 crédito por match) para quien ya tiene el
  // apollo_person_id de una búsqueda gratuita (/mixed_people/api_search) y
  // solo necesita el email en el momento de guardar — hoy lo usa el Radar
  // (js/radar.js → saveToList) para no revelar nada hasta que el usuario
  // decide guardar el contacto en una lista. No toca Supabase ni crea
  // contactos en Apollo: eso lo hace quien llama, con el resultado.
  async function bulkMatchByPersonId(personIds, onProgress) {
    const progress = typeof onProgress === 'function' ? onProgress : () => {};
    const ids = (personIds || []).filter(Boolean);
    const byId = new Map(); // apollo_person_id -> { email, email_status } | null
    for (let i = 0; i < ids.length; i += BULK_MATCH_CHUNK) {
      const chunk = ids.slice(i, i + BULK_MATCH_CHUNK);
      progress({ done: i, total: ids.length });
      try {
        const res = await apolloProxy('/people/bulk_match', {
          details: chunk.map((id) => ({ id })),
          reveal_personal_emails: false,
        });
        const aligned = alignMatches(chunk, res?.matches);
        chunk.forEach((id, j) => {
          const m = aligned[j];
          byId.set(id, m
            ? {
                email: isMaskedEmail(m.email) ? null : m.email,
                email_status: m.email_status || null,
                first_name: m.first_name || null,
                last_name: m.last_name || null,
                name: m.name || null,
                person: m,
              }
            : null);
        });
      } catch (e) {
        chunk.forEach((id) => byId.set(id, null));
      }
    }
    progress({ done: ids.length, total: ids.length });
    return byId;
  }

  // ── Copiar contactos a otra lista (Listas → «Agregar a otra lista») ──
  // Copia los DATOS del contacto (sin volver a cobrar el enriquecimiento ni
  // pasar por Apollo). No copia el estado del CRM, la cola de enriquecimiento,
  // el mensaje IA ni las columnas que solo escribe el servidor: en la lista
  // nueva el contacto empieza «No contactado». Deduplica contra la lista
  // destino por persona de Apollo, email y LinkedIn.
  const COPY_MEMBER_COLUMNS = [
    'apollo_person_id', 'apollo_contact_id', 'first_name', 'last_name', 'name', 'title',
    'company', 'company_domain', 'linkedin_url', 'email', 'email_status', 'phone', 'phone_status',
    'city', 'state', 'country', 'snapshot', 'enriched_at', 'source', 'source_provider',
    'email_verification', 'phone_type', 'research', 'research_notes', 'sources', 'registry',
  ];

  async function copyMembersToList({ list, members }) {
    if (!list?.id) throw new Error('Selecciona una lista válida.');
    if (!members?.length) throw new Error('Selecciona al menos un contacto.');
    const userId = await getUserId();
    let existing;
    try {
      existing = await fetchAllRows(() => sb()
        .from('prospect_list_members')
        .select('id, apollo_person_id, email, linkedin_url')
        .eq('list_id', list.id)
        .order('id', { ascending: true }));
    } catch (e) {
      throw new Error('No se pudo leer la lista destino: ' + (e && e.message ? e.message : e));
    }
    const norm = (v) => String(v || '').trim().toLowerCase().replace(/\/+$/, '');
    const seenPerson = new Set(), seenEmail = new Set(), seenLi = new Set();
    const mark = (r) => {
      if (r.apollo_person_id) seenPerson.add(String(r.apollo_person_id));
      if (r.email) seenEmail.add(norm(r.email));
      if (r.linkedin_url) seenLi.add(norm(r.linkedin_url));
    };
    const isDup = (r) => (r.apollo_person_id && seenPerson.has(String(r.apollo_person_id))) ||
      (r.email && seenEmail.has(norm(r.email))) ||
      (r.linkedin_url && seenLi.has(norm(r.linkedin_url)));
    (existing || []).forEach(mark);

    const rows = [];
    let alreadyInList = 0;
    for (const m of members) {
      if (String(m.list_id) === String(list.id) || isDup(m)) { alreadyInList++; continue; }
      const row = { list_id: list.id, user_id: userId };
      for (const k of COPY_MEMBER_COLUMNS) if (k in m) row[k] = m[k];
      if (!row.source || typeof row.source !== 'object') row.source = { kind: 'manual' };
      rows.push(row);
      mark(m);
    }
    // Un upsert de varias filas manda la unión de sus columnas y pone NULL
    // (no el default) en las que a una fila le faltan: se agrupan por columnas.
    const groups = new Map();
    for (const r of rows) {
      const key = Object.keys(r).sort().join(',');
      if (!groups.has(key)) groups.set(key, []);
      groups.get(key).push(r);
    }
    let added = 0;
    for (const group of groups.values()) {
      for (let i = 0; i < group.length; i += 200) {
        const { data, error } = await insertMembers(group.slice(i, i + 200), { select: 'id' });
        if (error) throw new Error('No se pudieron copiar los contactos: ' + error.message);
        added += (data || []).length;
      }
    }
    alreadyInList += rows.length - added;
    return { added, alreadyInList };
  }

  // ── Mover contactos a otra lista (Listas → «Mover a otra lista») ─────
  // A diferencia de copiar, la MISMA fila cambia de lista (list_id): conserva
  // su id, estado del CRM, investigación, notas y enrolamientos de campaña, y
  // deja de estar en la lista de origen. Si la persona ya estaba en la lista
  // destino (misma persona de Apollo, email o LinkedIn), la fila de origen se
  // elimina para no duplicarla — salvo que esté enrolada en una campaña: borrarla
  // cortaría esa cadencia (campaign_enrollments se borra en cascada), así que
  // esa se deja donde está y se informa.
  async function moveMembersToList({ list, members }) {
    if (!list?.id) throw new Error('Selecciona una lista válida.');
    if (!members?.length) throw new Error('Selecciona al menos un contacto.');
    let existing;
    try {
      existing = await fetchAllRows(() => sb()
        .from('prospect_list_members')
        .select('id, apollo_person_id, email, linkedin_url')
        .eq('list_id', list.id)
        .order('id', { ascending: true }));
    } catch (e) {
      throw new Error('No se pudo leer la lista destino: ' + (e && e.message ? e.message : e));
    }
    const norm = (v) => String(v || '').trim().toLowerCase().replace(/\/+$/, '');
    const seenPerson = new Set(), seenEmail = new Set(), seenLi = new Set();
    const mark = (r) => {
      if (r.apollo_person_id) seenPerson.add(String(r.apollo_person_id));
      if (r.email) seenEmail.add(norm(r.email));
      if (r.linkedin_url) seenLi.add(norm(r.linkedin_url));
    };
    const isDup = (r) => (r.apollo_person_id && seenPerson.has(String(r.apollo_person_id))) ||
      (r.email && seenEmail.has(norm(r.email))) ||
      (r.linkedin_url && seenLi.has(norm(r.linkedin_url)));
    (existing || []).forEach(mark);

    const toMove = [], dupes = [];
    let alreadyInList = 0;
    for (const m of members) {
      if (String(m.list_id) === String(list.id)) { alreadyInList++; continue; }
      if (isDup(m)) { dupes.push(String(m.id)); continue; }
      toMove.push(String(m.id));
      mark(m);
    }

    let moved = 0;
    for (let i = 0; i < toMove.length; i += 200) {
      const { data, error } = await sb().from('prospect_list_members')
        .update({ list_id: list.id })
        .in('id', toMove.slice(i, i + 200))
        .select('id');
      if (error) throw new Error('No se pudieron mover los contactos: ' + error.message);
      moved += (data || []).length;
    }

    // Duplicados: se quitan del origen salvo que estén en una campaña.
    let merged = 0, keptEnrolled = 0;
    if (dupes.length) {
      const enrolled = new Set();
      for (let i = 0; i < dupes.length; i += 200) {
        const { data, error } = await sb().from('campaign_enrollments')
          .select('member_id').in('member_id', dupes.slice(i, i + 200));
        if (error) throw new Error('No se pudo revisar si están en campañas: ' + error.message);
        (data || []).forEach((r) => enrolled.add(String(r.member_id)));
      }
      const del = dupes.filter((id) => !enrolled.has(id));
      keptEnrolled = dupes.length - del.length;
      for (let i = 0; i < del.length; i += 200) {
        await deleteMembers(del.slice(i, i + 200));
      }
      merged = del.length;
    }
    return { moved, merged, keptEnrolled, alreadyInList };
  }

  // ── ¿Quién ya está en otra lista? (Listas → «Excluir los que están en otra lista»)
  // Índice ligero de TODOS los contactos del usuario (sin datos pesados) para
  // saber, por persona de Apollo, email o LinkedIn, en qué listas aparece.
  async function fetchMembershipIndex() {
    let rows;
    try {
      rows = await fetchAllRows(() => sb()
        .from('prospect_list_members')
        .select('id, list_id, apollo_person_id, email, linkedin_url')
        .order('id', { ascending: true }));
    } catch (e) {
      throw new Error('No se pudo revisar en qué listas están tus contactos: ' + (e && e.message ? e.message : e));
    }
    const norm = (v) => String(v || '').trim().toLowerCase().replace(/\/+$/, '');
    const byKey = new Map();
    const add = (k, listId) => {
      if (!byKey.has(k)) byKey.set(k, new Set());
      byKey.get(k).add(String(listId));
    };
    for (const r of rows) {
      if (r.apollo_person_id) add('p:' + r.apollo_person_id, r.list_id);
      if (r.email) add('e:' + norm(r.email), r.list_id);
      if (r.linkedin_url) add('l:' + norm(r.linkedin_url), r.list_id);
    }
    // Listas (distintas de la suya) en las que también está este contacto.
    return function otherListsOf(m) {
      const out = new Set();
      const keys = [];
      if (m.apollo_person_id) keys.push('p:' + m.apollo_person_id);
      if (m.email) keys.push('e:' + norm(m.email));
      if (m.linkedin_url) keys.push('l:' + norm(m.linkedin_url));
      for (const k of keys) {
        const s = byKey.get(k);
        if (s) s.forEach((id) => { if (id !== String(m.list_id)) out.add(id); });
      }
      return out;
    };
  }

  // ── Agregar contacto manualmente ────────────────────────────
  // Inserta directo en Supabase (sin pasar por Apollo /contacts): estos
  // contactos no tienen apollo_person_id, así que nunca chocan con el
  // UNIQUE(list_id, apollo_person_id) (NULL nunca colisiona en Postgres).

  async function addManualMember({ list, contact, source }) {
    if (!list?.id) throw new Error('Selecciona una lista válida.');
    const c = contact || {};
    const firstName = String(c.first_name || '').trim();
    const lastName = String(c.last_name || '').trim();
    const email = String(c.email || '').trim();
    if (!firstName && !lastName && !email) {
      throw new Error('Escribe al menos un nombre o un correo.');
    }
    const userId = await getUserId();
    const phone = String(c.phone || '').trim();
    let company = String(c.company || '').trim();
    let companyDomain = '';
    let title = String(c.title || '').trim();
    let apolloPersonId = null;
    let snapshot = {};

    // La empresa del contacto se jala automáticamente: si el usuario no la
    // escribió, se busca a la persona en Apollo (email / LinkedIn / nombre)
    // y se completa empresa + dominio + cargo. Best-effort: si Apollo no la
    // encuentra, el contacto se guarda igual con lo que se escribió.
    if (!company && (email || c.linkedin_url || (firstName && lastName))) {
      try {
        const res = await apolloProxy('/people/match', cleanFilters({
          email: email || undefined,
          linkedin_url: String(c.linkedin_url || '').trim() || undefined,
          first_name: firstName || undefined,
          last_name: lastName || undefined,
          reveal_personal_emails: false,
        }));
        const p = res?.person;
        if (p) {
          const org = p.organization || {};
          company = org.name || p.organization_name || '';
          companyDomain = org.primary_domain || org.domain || '';
          if (!title) title = p.title || '';
          apolloPersonId = p.id || null;
          snapshot = p;
        }
      } catch (e) {
        console.warn('[prospecting-data] auto-empresa (Apollo) falló:', e.message);
      }
    } else if (company && !companyDomain) {
      companyDomain = normalizeCompanyDomain(c.company_domain);
    }

    const row = {
      list_id: list.id,
      user_id: userId,
      apollo_person_id: apolloPersonId,
      apollo_contact_id: null,
      first_name: firstName || null,
      last_name: lastName || null,
      name: [firstName, lastName].filter(Boolean).join(' ') || null,
      title: title || null,
      company: company || null,
      company_domain: companyDomain || null,
      linkedin_url: String(c.linkedin_url || '').trim() || null,
      email: email || null,
      email_status: null,
      phone: phone || null,
      phone_status: phone ? 'revealed' : 'none',
      city: null,
      state: null,
      country: String(c.country || '').trim() || null,
      snapshot: snapshot,
      enriched_at: (email || phone) ? new Date().toISOString() : null,
    };
    row.source = (source && typeof source === 'object') ? source : { kind: 'manual' };
    const { data, error } = await insertMembers([row], { select: '*', single: true });
    if (error) throw new Error('No se pudo agregar el contacto: ' + error.message);
    return data;
  }

  function normalizeCompanyDomain(s) {
    let v = String(s || '').trim().toLowerCase();
    v = v.replace(/^https?:\/\//, '').replace(/^www\./, '');
    return v.split(/[/?#]/)[0];
  }

  // Autocompletar datos desde una URL de LinkedIn vía Apollo (1 crédito si
  // encuentra match). Devuelve null si Apollo no encontró a la persona.

  async function matchByLinkedinUrl(url) {
    const clean = String(url || '').trim();
    if (!clean) throw new Error('Pega una URL de LinkedIn.');
    const data = await apolloProxy('/people/match', {
      linkedin_url: clean,
      reveal_personal_emails: true,
    });
    const p = data?.person;
    if (!p) return null;
    const org = p.organization || {};
    const phone = (p.phone_numbers || []).map((n) => n?.sanitized_number || n?.raw_number).find(Boolean) || '';
    return {
      first_name: p.first_name || '',
      last_name: p.last_name || '',
      title: p.title || '',
      email: isMaskedEmail(p.email) ? '' : (p.email || ''),
      phone,
      country: p.country || '',
      company: org.name || '',
      linkedin_url: p.linkedin_url || clean,
    };
  }

  // ── Enriquecimiento (emails personales + teléfonos) ────────
  // El teléfono es asíncrono: Apollo lo envía al edge function
  // apollo-webhook, que actualiza la fila (phone_status pending → revealed).

  async function enrichMembers({ members, revealPhones, onProgress }) {
    if (!members?.length) throw new Error('Selecciona al menos un contacto.');
    const enrichable = members.filter((m) => m.apollo_person_id || m.email || m.linkedin_url || m.name);
    const failed = members.filter((m) => !enrichable.includes(m)).map((m) =>
      ({ name: m.name || m.email || 'contacto', error: 'No hay datos suficientes (nombre, email o LinkedIn) para buscarlo en Apollo.' }));
    if (!enrichable.length) return { updated: 0, phonePending: 0, failed };
    const res = await runEnrichment({
      memberIds: enrichable.map((m) => m.id),
      mode: 'full',
      revealPhones: !!revealPhones,
      inBrowser: () => enrichMembersInBrowser({ members, revealPhones, onProgress }),
      onQueued: () => { if (typeof onProgress === 'function') onProgress({ phase: 'queued' }); },
    });
    if (res && res.server) res.failed = failed.concat(res.failed || []);
    return res;
  }

  // ── Enriquecimiento en el servidor (edge function enrich-list) ─────
  // La cola vive en la fila (migración 20260923000003): encolar = marcar
  // enrich_requested_at. La procesa enrich-list — la dispara este navegador
  // al encolar (para empezar ya) y pg_cron cada minuto (para seguir si se
  // cierra la pestaña). La UI la lee de la base: una fila en cola se ve
  // «Pendiente» y cada una que termina aparece con su resultado por realtime.
  async function queueEnrichment(memberIds, mode, revealPhones) {
    const patch = {
      enrich_requested_at: new Date().toISOString(),
      enrich_mode: mode,
      enrich_reveal_phones: !!revealPhones,
      enrich_claimed_at: null,
      enrich_attempts: 0,
      enrich_error: null,
    };
    for (let i = 0; i < memberIds.length; i += 200) {
      const { error } = await sb().from('prospect_list_members').update(patch).in('id', memberIds.slice(i, i + 200));
      if (error) {
        // Migración aún no aplicada: el llamador cae al flujo del navegador.
        if (/enrich_/i.test(error.message || '')) return false;
        throw new Error('No se pudo encolar el enriquecimiento: ' + error.message);
      }
    }
    return true;
  }

  async function unqueueEnrichment(memberIds) {
    for (let i = 0; i < memberIds.length; i += 200) {
      await sb().from('prospect_list_members')
        .update({ enrich_requested_at: null, enrich_mode: null, enrich_claimed_at: null })
        .in('id', memberIds.slice(i, i + 200));
    }
  }

  // Una cadena de invocaciones por pestaña: cada invocación procesa ~2 min
  // y responde cuánto queda; se vuelve a llamar mientras avance. Si la
  // pestaña se cierra, el cron sigue desde donde quedó.
  let kickChain = null;
  function kickEnrichment() {
    if (kickChain) return kickChain;
    kickChain = (async () => {
      let last = null;
      let apolloDown = null;
      for (let i = 0; i < 30; i++) {
        try {
          last = await edgeFetch('enrich-list', {});
          // Apollo no respondió en alguna vuelta: se avisa aunque la última no lo diga.
          if (last && last.apollo_down) apolloDown = apolloDown || last.apollo_down;
        } catch (e) {
          // Solo el PRIMER fallo dice algo sobre si la función existe; uno
          // posterior (red, timeout) no: la cola sigue y la toma el cron.
          if (i === 0) { e.firstCall = true; throw e; }
          console.warn('[prospecting-data] enrich-list:', e.message);
          break;
        }
        if (!(last && last.batches > 0 && last.remaining > 0)) break;
        if (apolloDown) break;
      }
      return last ? Object.assign({}, last, { apollo_down: apolloDown }) : last;
    })();
    kickChain.then(() => { kickChain = null; }, () => { kickChain = null; });
    return kickChain;
  }

  // La cascada de proveedores vigente (si Apollo no encuentra el dato):
  // { email: ['apollo', 'prospeo', …], phone: […], verifier, labels, costs }.
  // null si enrich-list todavía no la conoce (sin desplegar): la UI habla
  // solo de Apollo, como antes.
  let enrichProvidersCache = null;
  async function fetchEnrichProviders() {
    if (enrichProvidersCache) return enrichProvidersCache;
    try {
      const r = await edgeFetch('enrich-list', { action: 'providers' });
      if (r && Array.isArray(r.email)) enrichProvidersCache = r;
    } catch (_) { /* sin la función: sin cascada visible */ }
    return enrichProvidersCache;
  }

  // Servidor primero; `inBrowser` es el respaldo mientras enrich-list o su
  // migración no estén desplegadas (el frente se despliega al mergear, el
  // backend no).
  async function runEnrichment({ memberIds, mode, revealPhones, inBrowser, onQueued }) {
    let queued = false;
    if (memberIds.length) {
      try { queued = await queueEnrichment(memberIds, mode, revealPhones); } catch (e) {
        console.warn('[prospecting-data] cola de enriquecimiento no disponible:', e.message);
      }
    }
    if (!queued) return inBrowser();
    if (typeof onQueued === 'function') { try { onQueued(); } catch (_) {} }
    try {
      const r = await kickEnrichment();
      return Object.assign({ server: true, updated: 0, failed: [] }, r ? { remaining: r.remaining, apollo_down: r.apollo_down || null } : {});
    } catch (e) {
      // No desplegada: 404, o un fallo de red/CORS del gateway sin status.
      // Solo en la primera invocación (nada se procesó todavía): así el
      // respaldo nunca vuelve a cobrar filas que el servidor ya enriqueció.
      if (e && e.firstCall && (e.status === 404 || !e.status)) {
        await unqueueEnrichment(memberIds);
        return inBrowser();
      }
      // Cualquier otro error: las filas siguen en cola y el cron las toma.
      console.warn('[prospecting-data] enrich-list:', e && e.message);
      return { server: true, updated: 0, failed: [], error: e && e.message };
    }
  }

  // {list_id: n} de filas del usuario en cola, o null si la migración aún no
  // existe (entonces no hay cola que mostrar).
  async function fetchEnrichmentQueue() {
    const { data, error } = await sb().from('prospect_list_members')
      .select('list_id')
      .not('enrich_requested_at', 'is', null)
      .limit(5000);
    if (error) return null;
    const out = {};
    (data || []).forEach((r) => { out[r.list_id] = (out[r.list_id] || 0) + 1; });
    return out;
  }

  // Respaldo: el enriquecimiento tal como corría antes, en el navegador.
  async function enrichMembersInBrowser({ members, revealPhones, onProgress }) {
    const progress = typeof onProgress === 'function' ? onProgress : () => {};
    let updated = 0;
    let phonePending = 0;
    const failed = [];

    const enrichable = members.filter((m) => m.apollo_person_id || m.email || m.linkedin_url || m.name);
    members.filter((m) => !m.apollo_person_id && !m.email && !m.linkedin_url && !m.name).forEach((m) =>
      failed.push({ name: m.name || m.email || 'contacto', error: 'No hay datos suficientes (nombre, email o LinkedIn) para buscarlo en Apollo.' }));

    // El webhook de Apollo solo actualiza filas en 'pending' y Apollo puede
    // llamar ANTES de que termine el loop: marcar pending por adelantado
    // (se revierte para los que fallen).
    if (revealPhones && enrichable.length) {
      const { error } = await sb().from('prospect_list_members')
        .update({ phone_status: 'pending' })
        .in('id', enrichable.map((m) => m.id))
        .in('phone_status', ['none', 'unavailable']);
      if (error) throw new Error('No se pudo preparar el enriquecimiento: ' + error.message);
    }

    // Cada contacto se guarda EN CUANTO Apollo responde (no en lote al
    // final): así la tabla —vía realtime y onProgress— va mostrando los
    // resultados uno a uno mientras el resto sigue enriqueciéndose.
    for (let i = 0; i < enrichable.length; i++) {
      const m = enrichable[i];
      progress({ done: i, total: enrichable.length, phase: 'enriching' });
      let patch = null;
      let matched = false;
      try {
        const query = m.apollo_person_id
          ? { id: m.apollo_person_id }
          : {
              email: m.email || undefined,
              linkedin_url: m.linkedin_url || undefined,
              first_name: m.first_name || undefined,
              last_name: m.last_name || undefined,
              organization_name: m.company || undefined,
            };
        const res = await apolloProxy('/people/match', Object.assign(query, {
          reveal_personal_emails: true,
          reveal_phone_number: !!revealPhones,
        }));
        const person = res?.person || null;
        patch = { enriched_at: new Date().toISOString() };
        matched = true;
        if (person) {
          if (!m.apollo_person_id && person.id) patch.apollo_person_id = person.id;
          Object.assign(patch, profileFillPatch(m, person));
          const work = isMaskedEmail(person.email) ? null : person.email;
          const personal = (person.personal_emails || []).find((e) => !isMaskedEmail(e)) || null;
          if (work || personal) patch.email = m.email || work || personal;
          if (person.email_status) patch.email_status = person.email_status;
          // Algunos planes devuelven el teléfono en la misma respuesta
          const syncPhone = (person.phone_numbers || [])
            .map((n) => n?.sanitized_number || n?.raw_number)
            .find(Boolean);
          if (syncPhone) {
            patch.phone = syncPhone;
            patch.phone_status = 'revealed';
          } else if (revealPhones) {
            phonePending++; // queda en 'pending' (ya marcado arriba)
          }
          patch.snapshot = Object.assign({}, m.snapshot || {}, person);
        } else if (revealPhones) {
          phonePending++;
        }
      } catch (e) {
        failed.push({ name: m.name || m.email || 'contacto', error: e.message });
        // Revertir el 'pending' adelantado al valor original (nunca pisar 'revealed')
        patch = (revealPhones && (m.phone_status === 'none' || m.phone_status === 'unavailable'))
          ? { phone_status: m.phone_status }
          : null;
      }
      if (patch) {
        try {
          await updateMember(m.id, patch);
          if (matched) updated++;
        } catch (e) {
          failed.push({ name: m.name || 'contacto', error: 'No se pudo guardar: ' + e.message });
        }
      }
      progress({ done: i + 1, total: enrichable.length, phase: 'enriching', listId: m.list_id, memberId: m.id });
    }

    return { updated, phonePending, failed };
  }

  // ── Cuenta de email (Apollo) ──────────────────────────────
  // Buzones desde los que se envía: los usa el compositor de respuesta del
  // hilo (js/prospecting.js → openThread) y el constructor de campañas.
  async function fetchEmailAccounts() {
    const data = await apolloProxy('/email_accounts', {});
    return (data?.email_accounts || []).map((a) => ({
      id: a.id,
      email: a.email,
      default: !!a.default,
    }));
  }

  // Cuerpo escrito por el usuario (texto plano) → HTML para Apollo. Se
  // escapa: el usuario escribe texto, no marcado. (Lo usa sendApolloReply.)
  function bodyToHtml(text) {
    const esc = String(text || '')
      .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
    const paras = esc.split(/\n{2,}/).map((p) => p.replace(/\n/g, '<br>'));
    return paras.filter((p) => p.length).map((p) => '<p>' + p + '</p>').join('') || '<p></p>';
  }

  // ── Gmail ──────────────────────────────────────────────────────────

  function gmailFetch(action, payload) {
    return edgeFetch('gmail-proxy', { action, payload: payload || {} });
  }

  /** Buzón conectado del usuario, o null. Nunca expone el refresh token. */
  async function fetchGmailAccount() {
    const userId = await getUserId();
    const { data, error } = await sb()
      .from('gmail_accounts')
      // Columnas explícitas a propósito: el grant de SELECT es por columna y
      // un select('*') fallaría al tocar refresh_token.
      .select('id, email, status, last_error, connected_at')
      .eq('user_id', userId)
      .maybeSingle();
    if (error) throw new Error('No se pudo leer la conexión de Gmail: ' + error.message);
    return data || null;
  }

  async function startGmailConnect() {
    const redirectUri = window.location.origin + window.location.pathname.replace(/[^/]*$/, '') + 'gmail-callback.html';
    // CSRF: el callback compara este valor con el `state` que devuelva Google.
    const state = Array.from(crypto.getRandomValues(new Uint8Array(16)))
      .map((b) => b.toString(16).padStart(2, '0')).join('');
    sessionStorage.setItem('gmail_oauth_state', state);
    const res = await gmailFetch('auth_url', { redirect_uri: redirectUri, state });
    if (!res?.url) throw new Error('No se pudo iniciar la conexión con Google.');
    window.location.assign(res.url);
  }

  async function disconnectGmail() {
    await gmailFetch('disconnect', {});
  }

  // `contactEmail` + `since` dejan que gmail-proxy rellene lo que Gmail no
  // agrupó en el hilo (comprobado con un caso real: un autorespondedor de
  // "cambié de correo" llegó sin References/In-Reply-To y con el asunto
  // reescrito, así que Gmail lo puso en un hilo nuevo). `since` acota esa
  // búsqueda a partir del envío original, para no traer conversaciones viejas
  // sin relación.
  async function fetchGmailThread(threadId, contactEmail, since) {
    if (!threadId) throw new Error('Este correo todavía no tiene un hilo en Gmail.');
    const payload = { thread_id: threadId };
    if (contactEmail) payload.contact_email = contactEmail;
    if (since) payload.since = Math.floor(new Date(since).getTime() / 1000);
    const res = await gmailFetch('thread', payload);
    return {
      mailbox: res?.mailbox || '',
      messages: (res?.messages || []).sort((a, b) => (a.internal_date || 0) - (b.internal_date || 0)),
    };
  }

  /**
   * Responde por Apollo, en dos pasos: crear el borrador y despacharlo.
   *
   * ⚠️ El segundo paso ENVÍA UN CORREO REAL de inmediato. No programa ni
   * valida: se comprobó a la mala que `send_now` con el cuerpo vacío despachó
   * un mensaje a un prospecto un segundo después, y no hay forma de
   * deshacerlo (/cancel, /unschedule y DELETE sobre un emailer_message dan
   * 404). Quien llame a esto debe confirmar con el usuario antes.
   *
   * Apollo IGNORA in_response_to_emailer_message_id (comprobado: el mensaje
   * sale con provider_thread_id null), así que al prospecto le llega como hilo
   * nuevo aunque el asunto lleve "Re:". Por eso no se manda ese parámetro: no
   * hace nada y sugeriría una garantía que no existe.
   */
  async function sendApolloReply({ contactId, subject, body, emailAccountId, emailAccountAddress }) {
    if (!contactId) throw new Error('Este correo no tiene un contacto de Apollo asociado.');
    if (!String(body || '').trim()) throw new Error('Escribe la respuesta antes de enviarla.');
    if (!emailAccountId || !emailAccountAddress) throw new Error('Selecciona el buzón desde el que quieres responder.');

    const clean = String(subject || '').trim();
    const draft = await apolloProxy('/emailer_messages', {
      contact_id: contactId,
      subject: /^re:/i.test(clean) ? clean : ('Re: ' + clean),
      body_html: bodyToHtml(body),
    });
    const messageId = draft?.emailer_message?.id;
    if (!messageId) throw new Error('Apollo no devolvió el borrador. No se envió nada.');

    const sent = await apolloProxy('/emailer_messages/' + encodeURIComponent(messageId) + '/send_now', {
      id: messageId,
      send_from: { email_account_id: emailAccountId, email: emailAccountAddress },
    });
    const result = sent?.emailer_message || {};
    // Apollo responde 200 aunque bloquee el envío: el estado real manda.
    if (result.status === 'failed' || result.not_sent_reason) {
      throw new Error('Apollo no envió el correo: ' + (result.failure_reason || result.not_sent_reason || 'motivo no informado') + '.');
    }
    return { id: messageId, status: result.status || null };
  }

  // ── Importación de listas legadas (localStorage 'apollo_lists') ────
  // La versión anterior guardaba las listas (incl. enrichment pagado) solo
  // en el navegador. Esto las migra una vez a Supabase.

  function readLegacyLists() {
    try {
      const raw = JSON.parse(localStorage.getItem('apollo_lists') || 'null');
      if (!Array.isArray(raw)) return [];
      return raw.filter((l) => l && Array.isArray(l.contacts) && l.contacts.length);
    } catch (_) { return []; }
  }

  async function importLegacyLists({ onProgress } = {}) {
    const legacy = readLegacyLists();
    if (!legacy.length) return { lists: 0, members: 0 };
    const userId = await getUserId();
    const progress = typeof onProgress === 'function' ? onProgress : () => {};
    const isApolloId = (v) => /^[a-f0-9]{24}$/.test(String(v || ''));
    let listsCreated = 0;
    let membersCreated = 0;

    for (let i = 0; i < legacy.length; i++) {
      const old = legacy[i];
      progress({ done: i, total: legacy.length });
      let list;
      try {
        list = await createList(old.name || 'Lista importada ' + (i + 1));
      } catch (e) {
        if (!/ese nombre/.test(e.message)) throw e;
        list = await createList((old.name || 'Lista importada') + ' (importada)');
      }
      listsCreated++;
      const rows = (old.contacts || []).map((c) => ({
        list_id: list.id,
        user_id: userId,
        apollo_person_id: isApolloId(c.apolloId) ? c.apolloId : (isApolloId(c.id) ? c.id : null),
        name: c.name || null,
        title: c.title || null,
        company: c.company || null,
        linkedin_url: c.linkedinUrl || null,
        email: isMaskedEmail(c.email) ? null : (c.email || null),
        phone: c.phone || null,
        phone_status: c.phone ? 'revealed' : 'none',
        country: c.country || null,
        snapshot: c,
        enriched_at: (c.email || c.phone) ? new Date().toISOString() : null,
      }));
      if (rows.length) {
        const { data: inserted, error } = await sb().from('prospect_list_members')
          .upsert(rows, { onConflict: 'list_id,apollo_person_id', ignoreDuplicates: true })
          .select('id');
        if (error) throw new Error('No se pudo importar «' + list.name + '»: ' + error.message);
        membersCreated += inserted ? inserted.length : rows.length;
      }
    }
    try { localStorage.setItem('apollo_lists_imported_v1', '1'); } catch (_) { /* ignore */ }
    return { lists: listsCreated, members: membersCreated };
  }

  function hasLegacyListsPendingImport() {
    try {
      if (localStorage.getItem('apollo_lists_imported_v1')) return 0;
      return readLegacyLists().reduce((n, l) => n + l.contacts.length, 0);
    } catch (_) { return 0; }
  }

  // ── Mensajes personalizados (edge function generate-outreach) ──
  // Personalización en 5 capas (Mercado → Industria → Empresa → Rol → Persona)
  // usando el brief del cliente (client_brief) + insights del Intelligence Hub.

  // ── Mensaje de UN paso de campaña / UNA respuesta (modo step/reply) ──
  // Mismo generate-outreach, distinto modo: aquí el mensaje pertenece a la
  // CAMPAÑA (paso + ángulo + instrucciones) o a la conversación, no al lead
  // guardado en la lista. Cuesta 2 créditos (outreach_step) y los cobra la
  // edge function.

  async function generateStepMessage({ member_id, campaign_id, node_id, channel, angle, instructions, sender, previous, engine }) {
    if (!member_id) throw new Error('Falta el lead.');
    const data = await edgeFetch('generate-outreach', {
      mode: 'step',
      member_id,
      campaign_id: campaign_id || undefined,
      node_id: node_id || undefined,
      channel,
      angle: angle || 'valor',
      instructions: instructions || '',
      sender: sender || getSenderInfo(),
      previous: Array.isArray(previous) ? previous : [],
      engine: engine || (global.AIEngine && global.AIEngine.get('outreach')),
    });
    if (!data?.body) throw new Error('La IA no devolvió el mensaje. Reintenta.');
    return { subject: data.subject || '', body: data.body, angle_note: data.angle_note || null };
  }

  /**
   * Borrador de respuesta a un lead que ya contestó (Bandeja).
   * `conversation` va en orden cronológico: [{ direction: 'in'|'out', channel,
   * body, sent_at }]. Necesita al menos un mensaje entrante — sin lo que
   * escribió el lead no hay nada que responder.
   */
  async function generateReply({ member_id, channel, conversation, instructions, sender, engine }) {
    if (!member_id) throw new Error('Este contacto no está en tus listas: guárdalo en una lista para redactar con IA.');
    const thread = (Array.isArray(conversation) ? conversation : []).filter((m) => m && String(m.body || '').trim());
    if (!thread.some((m) => m.direction === 'in')) throw new Error('Todavía no hay ningún mensaje del lead que responder.');
    const data = await edgeFetch('generate-outreach', {
      mode: 'reply',
      member_id,
      channel,
      conversation: thread.slice(-12).map((m) => ({ direction: m.direction, channel: m.channel, body: String(m.body).slice(0, 2000), sent_at: m.sent_at })),
      instructions: instructions || '',
      sender: sender || getSenderInfo(),
      engine: engine || (global.AIEngine && global.AIEngine.get('outreach')),
    });
    if (!data?.body) throw new Error('La IA no devolvió la respuesta. Reintenta.');
    return { subject: data.subject || '', body: data.body, knowledge: Array.isArray(data.knowledge) ? data.knowledge : [] };
  }

  /**
   * Bandeja, lead que vino del Radar: un mensaje cuyo gancho es la señal (la
   * noticia) que lo trajo, escrito con el entrenamiento IA de la cuenta
   * (estilo, reglas y conocimiento de la empresa). Mismo costo que un
   * borrador de respuesta. No exige mensaje entrante: sirve también para
   * escribirle a quien todavía no contestó.
   */
  async function generateSignalMessage({ member_id, channel, conversation, sender, engine }) {
    if (!member_id) throw new Error('Este contacto no está en tus listas.');
    const thread = (Array.isArray(conversation) ? conversation : []).filter((m) => m && String(m.body || '').trim());
    const data = await edgeFetch('generate-outreach', {
      mode: 'signal',
      member_id,
      channel,
      conversation: thread.slice(-12).map((m) => ({ direction: m.direction, channel: m.channel, body: String(m.body).slice(0, 2000), sent_at: m.sent_at })),
      sender: sender || getSenderInfo(),
      engine: engine || (global.AIEngine && global.AIEngine.get('outreach')),
    });
    if (!data?.body) throw new Error('La IA no devolvió el mensaje. Reintenta.');
    return { subject: data.subject || '', body: data.body, angle_note: data.angle_note || '', knowledge: Array.isArray(data.knowledge) ? data.knowledge : [] };
  }

  // ── Brief del cliente ("MI Cliente") ────────────────────────
  // Contexto del vendedor generado por generate-client-brief: identidad,
  // mecanismo, ICP, social proof y filtros Apollo recomendados. RLS por dueño.

  async function fetchClientBrief() {
    const { data, error } = await sb().from('client_brief').select('*').maybeSingle();
    if (error) throw new Error('No se pudo leer tu brief: ' + error.message);
    return data || null;
  }

  async function generateClientBrief() {
    return edgeFetch('generate-client-brief', {});
  }

  // ── Tendencias de outbound (outreach_playbooks) ─────────────
  // Investigación web periódica (foros tipo r/sales y r/coldemail, academias y
  // reportes de Apollo/Lavender/Gong, operadores) sobre qué está funcionando
  // HOY en frío. La corre generate-outreach-playbook; generate-outreach la
  // aplica al redactar SOLO si la fila está `enabled` y `ready`. Es una capa
  // de recomendación: apagarla no degrada la generación, solo la deja como
  // estaba antes. RLS por dueño.

  async function fetchOutreachPlaybook() {
    const { data, error } = await sb().from('outreach_playbooks').select('*').maybeSingle();
    if (error) {
      // La migración puede no estar aplicada todavía: la pestaña debe seguir
      // funcionando sin tendencias en vez de romperse entera.
      if (/does not exist|schema cache/i.test(error.message || '')) return null;
      throw new Error('No se pudieron leer tus tendencias: ' + error.message);
    }
    return data || null;
  }

  // «Investigar con IA» de Listas: verifica el puesto (Apollo + web),
  // investiga la empresa y propone el ángulo. La edge function guarda el
  // resultado en la fila (research / research_status) aunque se cierre la pestaña.
  // opts.purpose = 'meeting' (desde el AI Sales Coach): el ángulo y las
  // preguntas se orientan a la reunión con el entrenamiento del coach.
  // «Búsqueda desde un brief» (js/brief-search.js): { text } o { url } →
  // filtros de Personas y de Empresas. 3 créditos (brief_search).
  async function briefSearch(payload) {
    return edgeFetch('brief-search', Object.assign({}, payload || {}, {
      engine: global.AIEngine && global.AIEngine.get('onboarding'),
    }));
  }

  async function researchLead(memberId, opts) {
    if (!memberId) throw new Error('Falta el contacto.');
    return edgeFetch('lead-research', {
      member_id: memberId,
      purpose: opts && opts.purpose === 'meeting' ? 'meeting' : undefined,
      engine: global.AIEngine && global.AIEngine.get('outreach'),
    });
  }

  // ── Registros públicos de empresas (company-registry, 2026-10-17) ───────
  // action: 'status' | 'search' | 'lookup' | 'enrich_member'. Ver
  // supabase/functions/company-registry/index.ts.
  async function registry(action, payload) {
    return edgeFetch('company-registry', Object.assign({ action: action }, payload || {}));
  }

  // Enriquecimiento de cuenta de un lead de Listas: busca la ficha de SU
  // empresa (país, razón social, dominio) y, si la coincidencia es
  // inequívoca, la guarda en prospect_list_members.registry.
  async function enrichMemberRegistry(memberId, opts) {
    if (!memberId) throw new Error('Falta el contacto.');
    return registry('enrich_member', Object.assign({ member_id: memberId }, opts || {}));
  }

  // Guarda empresas del registro como contactos de CUENTA: la empresa, el
  // teléfono y el email que dejó en el registro, y su ficha. El nombre de la
  // persona queda vacío: no se inventa un contacto que el registro no trae.
  async function addRegistryCompaniesToList({ list, companies }) {
    if (!list || !list.id) throw new Error('Elige una lista.');
    const userId = await getUserId();
    const rows = (companies || []).map((c) => {
      const ficha = {
        registry: c.registry, country: c.country, tax_id: c.tax_id, registry_id: c.registry_id,
        legal_name: c.legal_name, trade_name: c.trade_name, activity: c.activity, industries: c.industries,
        size: c.size, founded_on: c.founded_on, founded_label: c.founded_label, status: c.status, status_detail: c.status_detail,
        address: c.address, phone: c.phone, email: c.email, website: c.website, domain: c.domain,
        partners: (c.partners || []).slice(0, 12), source_url: c.source_url, fetched_at: new Date().toISOString(),
      };
      const row = {
        user_id: userId, list_id: list.id,
        company: c.trade_name || c.legal_name || null,
        company_domain: c.domain || null,
        country: c.country || null,
        city: (c.address && c.address.city) || null,
        state: (c.address && c.address.region) || null,
        email: c.email || null,
        snapshot: { registry: ficha },
        registry: ficha,
        source: { kind: 'registry', registry: c.registry, registry_id: c.registry_id },
      };
      if (c.phone) { row.phone = c.phone; row.phone_status = 'revealed'; }
      return row;
    });
    // No repetir una empresa que ya está en la lista (por su clave de registro).
    const { data: existing } = await sb().from('prospect_list_members').select('snapshot').eq('list_id', list.id);
    const have = new Set((existing || []).map((m) => {
      const r = m && m.snapshot && m.snapshot.registry;
      return r && r.registry_id ? r.registry + '|' + r.registry_id : null;
    }).filter(Boolean));
    const fresh = rows.filter((r) => !have.has(r.registry.registry + '|' + r.registry.registry_id));
    if (!fresh.length) return { added: 0, already: rows.length };
    let { error } = await sb().from('prospect_list_members').insert(fresh);
    if (error && /registry|source/i.test(error.message)) {
      // Migraciones de registry/source sin aplicar: la ficha igual queda en snapshot.
      fresh.forEach((r) => { delete r.registry; if (/source/i.test(error.message)) delete r.source; });
      ({ error } = await sb().from('prospect_list_members').insert(fresh));
    }
    if (error) throw new Error('No se pudieron guardar las empresas: ' + error.message);
    return { added: fresh.length, already: rows.length - fresh.length };
  }

  async function generateOutreachPlaybook() {
    return edgeFetch('generate-outreach-playbook', {});
  }

  // Guarda solo las preferencias del usuario (cadencia + si se aplican al
  // redactar). El contenido de la investigación lo escribe la edge function.
  async function saveOutreachPlaybookPrefs({ cadence, enabled }) {
    const patch = { user_id: await getUserId() };
    if (cadence !== undefined) patch.cadence = cadence;
    if (enabled !== undefined) patch.enabled = !!enabled;
    const { data, error } = await sb()
      .from('outreach_playbooks')
      .upsert(patch, { onConflict: 'user_id' })
      .select()
      .maybeSingle();
    if (error) throw new Error('No se pudo guardar la preferencia: ' + error.message);
    return data || null;
  }

  // ── Contexto del lead para el AI coach (coach_lead_context) ──
  // Persiste el handoff Prospección → coach en Supabase (una fila por usuario)
  // para que sobreviva recargas y otros dispositivos.

  // Construye el contexto que viaja al AI Sales Coach desde un
  // prospect_list_member. SOLO datos del lead (2026-11-16, pedido del dueño):
  // quién es, las notas del vendedor, el traspaso BANT de la agenda (sale de
  // la conversación real) y si el puesto sigue vigente. Ya NO entran el
  // ángulo de «Preparar con IA» (prospect_list_members.outreach) ni su
  // coach_prep. La investigación con IA del lead (lead-research, la misma de
  // Listas → Investigación) SÍ entra desde el 2026-11-17 (decisión del dueño,
  // revierte la del 2026-11-16): se lanza desde el panel del coach o desde
  // Listas, se guarda en la fila y viaja como `research` con su fecha.
  // Lo usan el selector del coach, el aviso de reunión, el dialer y la agenda.
  // `opp` (opcional, 2026-11-17, pedido del dueño) = la oportunidad del CRM
  // que tiene a este lead como contacto principal (fetchLeadOpportunities):
  // su etapa, monto y NOTAS del vendedor entran para que el coach guíe la
  // reunión. Son datos que el vendedor escribió sobre este deal, no
  // investigación de IA.
  function buildCoachLeadContext(m, opp) {
    const res = (m.research && typeof m.research === 'object') ? m.research : {};
    const emp = res.employment || {};
    const notes = (m.research_notes || '').trim();
    const risks = [];
    if (emp.status === 'outdated') risks.push('Puesto desactualizado: probablemente ya no trabaja en ' + (emp.listed_company || m.company || 'esa empresa') + (emp.current_company ? ' (hoy en ' + emp.current_company + ')' : '') + '.');
    else if (emp.status === 'unconfirmed') risks.push('Su cargo actual está por confirmar: valídalo al inicio de la reunión.');
    // Traspaso al AE (nota BANT al agendar desde la agenda): lo que se sabe y
    // lo que falta preguntar. Lo «No se sabe todavía» se queda así.
    const ho = (m.meeting_handoff && m.meeting_handoff.bant) ? m.meeting_handoff : null;
    const BANT = { budget: 'Presupuesto', authority: 'Autoridad', need: 'Necesidad', timeline: 'Plazo' };
    const bantText = ho ? Object.keys(BANT).map(function (k) {
      const f = ho.bant[k] || {};
      return BANT[k] + ': ' + (f.status === 'unknown' || !f.summary ? 'No se sabe todavía' : f.summary);
    }).join(' · ') : '';
    if (ho && Array.isArray(ho.risks)) ho.risks.slice(0, 3).forEach(function (r) { if (r) risks.push(String(r)); });
    return {
      id: String(m.id),
      name: m.name || '',
      title: m.title || '',
      company: m.company || '',
      brief_who: (m.name || '—') + (m.title ? ' · ' + m.title : '') + (m.company ? ' en ' + m.company : '') + '.',
      notes: notes ? notes.slice(0, 1200) : null,
      handoff_summary: ho ? ((ho.summary ? ho.summary + ' ' : '') + bantText) : null,
      opportunity: opportunityText(opp),
      risks: risks,
      questions: (ho && Array.isArray(ho.next_questions) ? ho.next_questions : []).filter(Boolean).slice(0, 6),
      research: researchText(res),
      research_state: researchState(m),
      research_at: res.generated_at || null,
      // Fuentes que el vendedor agregó en Listas (js/lead-sources.js): enlaces,
      // notas y el texto de sus archivos, acotado.
      sources: global.LeadSources ? global.LeadSources.textFor(m, 1800) : null,
    };
  }

  // Estado de la investigación con IA de un lead: 'running' | 'ready' |
  // 'error' | 'none' (sin investigar).
  function researchState(m) {
    const r = (m.research && typeof m.research === 'object') ? m.research : {};
    if (m.research_status === 'running') return 'running';
    if (r.angle || r.company || r.person) return 'ready';
    if (m.research_status === 'error' || r.error) return 'error';
    return 'none';
  }

  // Texto compacto de la investigación (lead-research) para el coach y el
  // panel «Lo que sabes del lead». Solo lo que devolvió la investigación.
  function researchText(r) {
    if (!r || typeof r !== 'object' || !(r.angle || r.company || r.person)) return null;
    const EMP = { current: 'Verificado en el cargo', outdated: 'Desactualizado: probablemente ya no está en la empresa', unconfirmed: 'Cargo por confirmar', unknown: 'Cargo sin verificar' };
    const t = function (v, n) { return String(v == null ? '' : v).trim().slice(0, n); };
    const out = [];
    const emp = r.employment || {};
    if (EMP[emp.status]) out.push('Puesto: ' + EMP[emp.status] + (emp.current_company && emp.status !== 'current' ? ' (hoy en ' + t(emp.current_company, 80) + ')' : ''));
    if (r.person && r.person.summary) out.push('Persona: ' + t(r.person.summary, 400));
    if (r.company && r.company.summary) out.push('Empresa: ' + t(r.company.summary, 400));
    const sig = r.company && Array.isArray(r.company.signals) ? r.company.signals.map(function (x) { return x && t(x.text, 160); }).filter(Boolean).slice(0, 3) : [];
    if (sig.length) out.push('Señales: ' + sig.join(' · '));
    const a = r.angle || {};
    if (a.headline) out.push('Ángulo: ' + t(a.headline, 160));
    if (a.why_now) out.push('Por qué ahora: ' + t(a.why_now, 250));
    if (a.pain) out.push('Dolor probable: ' + t(a.pain, 220));
    if (a.value) out.push('Qué le resolvemos: ' + t(a.value, 220));
    if (a.proof) out.push('Prueba social a citar: ' + t(a.proof, 180));
    const qs = Array.isArray(a.questions) ? a.questions.map(function (q) { return t(q, 180); }).filter(Boolean).slice(0, 4) : [];
    if (qs.length) out.push('Preguntas: ' + qs.join(' | '));
    if (a.avoid) out.push('Evitar: ' + t(a.avoid, 180));
    return out.length ? out.join('\n') : null;
  }

  // Reunión con varias personas (2026-11-17, pedido del dueño): el coach
  // también puede elegir una LISTA completa. Cada persona aporta solo sus
  // datos (buildCoachLeadContext) y aquí se juntan con su nombre delante para
  // que el coach sepa de quién es cada nota, riesgo o pregunta. `id` = el
  // participante principal (el primero con oportunidad del CRM, si no el
  // primero): así coach_meetings.prospect_id y los triggers que lo leen siguen
  // funcionando; `member_ids` lleva a todos para que sales-coach los pase a
  // «Reunión tomada» al cerrar. Tope COACH_GROUP_MAX personas.
  const COACH_GROUP_MAX = 12;
  function buildCoachGroupContext(list, members, oppByMember) {
    const opps = oppByMember || {};
    const people = (members || []).slice(0, COACH_GROUP_MAX).map(function (m) {
      return buildCoachLeadContext(m, opps[m.id]);
    });
    if (!people.length) return null;
    const primary = people.find(function (c) { return c.opportunity; }) || people[0];
    const ordered = people; // el orden de la lista; el principal solo define `id`
    const names = ordered.map(function (c) { return c.name || '(sin nombre)'; });
    const companies = Array.from(new Set(ordered.map(function (c) { return c.company; }).filter(Boolean)));
    const tag = function (c, text) { return (c.name || '(sin nombre)') + ': ' + text; };
    const notes = [];
    const handoff = [];
    const risks = [];
    const questions = [];
    const oppTexts = [];
    const research = [];
    const sources = [];
    ordered.forEach(function (c) {
      if (c.sources) sources.push('— ' + (c.name || '(sin nombre)') + ' —\n' + c.sources.slice(0, 700));
      if (c.research) research.push('— ' + (c.name || '(sin nombre)') + ' —\n' + c.research.slice(0, 900));
      if (c.notes) notes.push(tag(c, c.notes.slice(0, 400)));
      if (c.handoff_summary) handoff.push(tag(c, c.handoff_summary.slice(0, 400)));
      if (c.opportunity && oppTexts.indexOf(c.opportunity) === -1) oppTexts.push(c.opportunity.slice(0, 600));
      c.risks.forEach(function (r) { risks.push(tag(c, r)); });
      c.questions.slice(0, 3).forEach(function (q) { questions.push(tag(c, q)); });
    });
    const listName = (list && list.name) || 'Lista';
    return {
      id: primary.id,
      group: true,
      list_id: list && list.id != null ? String(list.id) : '',
      list_name: listName,
      name: names.length <= 3 ? names.join(', ') : names.slice(0, 2).join(', ') + ' y ' + (names.length - 2) + ' más',
      title: '',
      company: companies.join(', '),
      brief_who: ordered.map(function (c) {
        return '• ' + (c.name || '(sin nombre)') + (c.title ? ' · ' + c.title : '') + (c.company ? ' en ' + c.company : '');
      }).join('\n'),
      participants: ordered.map(function (c) {
        return { id: c.id, name: c.name, title: c.title, company: c.company, research_state: c.research_state, research_at: c.research_at, research: c.research };
      }),
      research: research.length ? research.join('\n\n').slice(0, 4000) : null,
      sources: sources.length ? sources.join('\n\n').slice(0, 2600) : null,
      member_ids: ordered.map(function (c) { return c.id; }),
      notes: notes.length ? notes.join('\n').slice(0, 2400) : null,
      handoff_summary: handoff.length ? handoff.join('\n').slice(0, 1600) : null,
      opportunity: oppTexts.length ? oppTexts.join('\n\n').slice(0, 1600) : null,
      risks: risks.slice(0, 8),
      questions: questions.slice(0, 8),
    };
  }

  // Texto de la oportunidad para el coach: cabecera (nombre, etapa, monto,
  // cierre) + las notas tal como las escribió el vendedor. Sin oportunidad, null.
  function opportunityText(opp) {
    if (!opp || typeof opp !== 'object') return null;
    const head = [];
    if (opp.name) head.push('Oportunidad: ' + opp.name);
    if (opp.stage && opp.stage.name) head.push('Etapa: ' + opp.stage.name);
    if (opp.amount != null && opp.amount !== '' && Number(opp.amount) > 0) head.push('Monto: ' + (opp.currency || 'USD') + ' ' + Number(opp.amount));
    if (opp.close_date) head.push('Cierre estimado: ' + opp.close_date);
    const notes = String(opp.notes || '').trim();
    if (!head.length && !notes) return null;
    return head.join(' · ') + (notes ? (head.length ? '\n' : '') + 'Notas de la oportunidad: ' + notes.slice(0, 1500) : '');
  }

  // Oportunidades del CRM por lead (contacto principal): { member_id: opp }.
  // Si un lead tiene varias, gana la abierta más reciente. Sin el CRM (o si
  // la consulta falla) devuelve {}: el coach sigue con los datos del lead.
  async function fetchLeadOpportunities(memberIds) {
    try {
      let q = sb().from('crm_opportunities')
        .select('id, name, member_id, amount, currency, close_date, notes, updated_at, stage:crm_stages(name, kind)')
        .not('member_id', 'is', null)
        .order('updated_at', { ascending: false })
        .limit(2000);
      if (Array.isArray(memberIds)) {
        if (!memberIds.length) return {};
        q = q.in('member_id', memberIds);
      }
      const { data, error } = await q;
      if (error) throw error;
      const out = {};
      (data || []).forEach(function (o) {
        const prev = out[o.member_id];
        const open = !o.stage || o.stage.kind === 'open';
        if (!prev || (open && prev.stage && prev.stage.kind !== 'open')) out[o.member_id] = o;
      });
      return out;
    } catch (e) {
      console.warn('[prospecting-data] oportunidades del CRM no disponibles:', e && e.message);
      return {};
    }
  }

  // Un contexto guardado antes del 2026-11-16 (coach_lead_context) puede traer
  // el ángulo y la preparación viejos: se reduce a lo que hoy usa el coach.
  function cleanCoachContext(c) {
    if (!c || typeof c !== 'object') return null;
    const out = {
      id: c.id != null ? String(c.id) : '',
      name: c.name || '',
      title: c.title || '',
      company: c.company || '',
      brief_who: c.brief_who || '',
      notes: typeof c.notes === 'string' ? c.notes : null,
      handoff_summary: typeof c.handoff_summary === 'string' ? c.handoff_summary : null,
      opportunity: typeof c.opportunity === 'string' ? c.opportunity : null,
      risks: Array.isArray(c.risks) ? c.risks.filter(function (x) { return typeof x === 'string'; }) : [],
      questions: Array.isArray(c.questions) ? c.questions.filter(function (x) { return typeof x === 'string'; }) : [],
      research: typeof c.research === 'string' ? c.research : null,
      sources: typeof c.sources === 'string' ? c.sources : null,
      research_state: typeof c.research_state === 'string' ? c.research_state : 'none',
      research_at: typeof c.research_at === 'string' ? c.research_at : null,
    };
    // Reunión con una lista completa: se conserva quiénes participan.
    if (c.group && Array.isArray(c.participants)) {
      out.group = true;
      out.list_id = c.list_id != null ? String(c.list_id) : '';
      out.list_name = typeof c.list_name === 'string' ? c.list_name : '';
      out.participants = c.participants.filter(function (x) { return x && typeof x === 'object'; }).slice(0, COACH_GROUP_MAX).map(function (x) {
        return { id: String(x.id || ''), name: x.name || '', title: x.title || '', company: x.company || '', research_state: typeof x.research_state === 'string' ? x.research_state : 'none', research_at: typeof x.research_at === 'string' ? x.research_at : null };
      });
      out.member_ids = out.participants.map(function (x) { return x.id; }).filter(Boolean);
    }
    return out;
  }

  async function saveCoachContext(memberId, ctx) {
    const userId = await getUserId();
    const { error } = await sb().from('coach_lead_context').upsert(
      { user_id: userId, member_id: memberId || null, lead: ctx || {} },
      { onConflict: 'user_id' }
    );
    if (error) throw new Error('No se pudo guardar el contexto para el coach: ' + error.message);
  }

  async function fetchLatestCoachContext() {
    const { data, error } = await sb()
      .from('coach_lead_context')
      .select('lead, member_id, updated_at')
      .maybeSingle();
    if (error) throw new Error('No se pudo leer el contexto del coach: ' + error.message);
    return cleanCoachContext(data?.lead);
  }

  // ── Remitente (para el saludo de WhatsApp) ─────────────────

  function getSenderInfo() {
    let stored = null;
    try { stored = JSON.parse(localStorage.getItem(SENDER_LS_KEY) || 'null'); } catch (_) { /* ignore */ }
    const profile = global.currentProfile || {};
    const user = global.currentUser || {};
    const fallbackName = profile.name || user.user_metadata?.full_name || (user.email || '').split('@')[0] || '';
    return {
      name: stored?.name || fallbackName,
      // OJO: profiles.role es el rol de PERMISOS ('admin'/'sdr', en inglés) —
      // no es un cargo y no debe colarse en el saludo. El usuario escribe
      // su cargo real en la tarjeta "Tu presentación".
      role: stored?.role || '',
      company: stored?.company || profile.company_name || '',
    };
  }

  function saveSenderInfo(info) {
    try {
      localStorage.setItem(SENDER_LS_KEY, JSON.stringify({
        name: String(info?.name || '').trim(),
        role: String(info?.role || '').trim(),
        company: String(info?.company || '').trim(),
      }));
    } catch (_) { /* storage lleno o bloqueado */ }
  }

  // ── API pública ────────────────────────────────────────────
  /**
   * Solicitud de conexión de LinkedIn (sin nota) desde la cuenta propia del
   * usuario (inbox-send `linkedin_invite`). Devuelve { status: 'sent' |
   * 'already_connected' | 'pending' }; un error trae `code` (p. ej.
   * 'linkedin_account_required' si no conectó su LinkedIn) y el mensaje para
   * mostrar tal cual.
   */
  async function linkedinInvite(memberId) {
    const token = await getAccessToken();
    const res = await fetch(global.SUPABASE_CONFIG.url + '/functions/v1/inbox-send', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + token },
      body: JSON.stringify({ action: 'linkedin_invite', member_id: memberId }),
    });
    let body = null;
    try { body = await res.json(); } catch (_) { /* respuesta no-JSON */ }
    if (!res.ok) {
      const err = new Error((body && body.message) || (res.status === 401 ? 'Sesión expirada. Vuelve a iniciar sesión.' : 'No se pudo enviar la invitación de LinkedIn. Intenta de nuevo.'));
      err.status = res.status;
      err.code = body && body.error;
      throw err;
    }
    return body || {};
  }

  global.prospectingData = {
    linkedinInvite,
    CONTACT_STATUSES,
    MEETING_STATUSES,
    searchPeople,
    searchCompanies,
    syncIcpFromSearch,
    fetchLists,
    fetchAllContacts,
    fetchMeetingQuality,
    setContactStatus,
    setFavorite,
    createList,
    deleteList,
    renameList,
    fetchListMemberIds,
    normLinkedin,
    fetchApolloLists,
    fetchApolloListMemberIds,
    fetchSavedSearches,
    createSavedSearch,
    briefSearch,
    updateSavedSearch,
    deleteSavedSearch,
    fetchMembers,
    deleteMembers,
    addPeopleToList,
    bulkMatchByPersonId,
    createApolloContact,
    addManualMember,
    copyMembersToList,
    moveMembersToList,
    fetchMembershipIndex,
    matchByLinkedinUrl,
    enrichMembers,
    fetchEnrichProviders,
    fetchEnrichmentQueue,
    kickEnrichment,
    updateMember,
    fetchGmailAccount,
    startGmailConnect,
    disconnectGmail,
    fetchGmailThread,
    sendApolloReply,
    fetchEmailAccounts,
    generateStepMessage,
    generateReply,
    generateSignalMessage,
    fetchClientBrief,
    generateClientBrief,
    fetchOutreachPlaybook,
    generateOutreachPlaybook,
    researchLead,
    registry,
    enrichMemberRegistry,
    addRegistryCompaniesToList,
    saveOutreachPlaybookPrefs,
    buildCoachLeadContext,
    buildCoachGroupContext,
    fetchLeadOpportunities,
    saveCoachContext,
    fetchLatestCoachContext,
    importLegacyLists,
    hasLegacyListsPendingImport,
    getSenderInfo,
    saveSenderInfo,
  };
})(window);
