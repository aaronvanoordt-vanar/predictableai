/**
 * js/crm.js — «CRM» de Predictable (2026-10-17; redefinido el 2026-12-04,
 * pedido del dueño: «tan potente que la gente podría contratar solo el CRM»).
 *
 * Página `crm` (shell `#crm-shell`, primer ítem de «Ventas»). Seis vistas:
 *
 *   Resumen       el tablero del CRM (js/crm-insights.js sobre js/crm-metrics.js):
 *                 pipeline abierto y ponderado, ganado, tasa de cierre, ticket,
 *                 ciclo, velocidad, «Requiere atención» (próximos pasos vencidos,
 *                 estancadas, cierres vencidos, sin próximo paso), embudo con
 *                 conversión, tendencia, motivos de pérdida y ranking por responsable.
 *   Oportunidades tablero (arrastrar y soltar + «Mover a…») o tabla con orden,
 *                 filtros, selección múltiple (delegar, mover, prioridad, borrar)
 *                 y CSV. Cada oportunidad abre su FICHA (panel lateral): ruta de
 *                 etapas, próximo paso, registro de actividades, línea de tiempo
 *                 (actividades + Bandeja + AI Sales Coach + etapas + tareas) y tareas.
 *   Cuentas       una por dominio; detalle con personas, oportunidades, tareas,
 *                 actividades y la línea de tiempo de siempre (no copia datos).
 *   Contactos     los leads enlazados a una cuenta; alta a mano en la lista
 *                 «Contactos del CRM» (para quien usa solo el CRM).
 *   Tareas        mías / delegadas por mí / todas; el contador del sidebar
 *                 (#nav-crm-badge) = mis vencidas + hoy.
 *   Pronóstico    por mes de cierre y categoría (commit / mejor caso / pipeline)
 *                 contra la cuota mensual de cada persona (crm_quotas).
 *
 * Delegación (migración 20261204163000): el responsable de una oportunidad
 * (owner_id) y de una tarea (assignee_id) puede ser alguien de la nómina de
 * Equipo. Quien la recibe la ve y la trabaja; el director ve las de su nómina.
 * Una oportunidad delegada sigue en el pipeline de quien la creó: el tablero la
 * pinta en la columna equivalente (misma clave, tipo o nombre) y al moverla se
 * usa la etapa equivalente de SU pipeline.
 *
 * Reglas en la base (no solo aquí): perder exige motivo; el cierre de una
 * reunión del AI Sales Coach mueve a «Reunión tomada»; solo se delega a la
 * nómina. Sin la migración nueva, el CRM funciona como antes (state.pro = false).
 *
 * Espejos: LOST_REASONS y CURRENCIES (crm.test.ts); FORECAST_CATS, DEAL_TYPES,
 * PRIORITIES y ACTIVITY_KINDS (crm-metrics.test.ts) con _shared/crm.ts.
 * API: window.crm.show(), .createOpportunityFor(memberId, opts), .openCompany(id),
 * .openOpportunity(id), .refreshBadge(), .reload().
 */
(function (global) {
  'use strict';

  var esc = global.escHtml || function (v) {
    return String(v == null ? '' : v).replace(/[&<>"']/g, function (c) { return ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]; });
  };
  var safeUrl = global.safeUrl || function (u) { return /^https:\/\//i.test(String(u || '')) ? String(u) : '#'; };

  // Espejo de LOST_REASONS (supabase/functions/_shared/crm.ts).
  var LOST_REASONS = [
    { key: 'precio', label: 'Precio' },
    { key: 'presupuesto', label: 'Sin presupuesto' },
    { key: 'competencia', label: 'Eligió a la competencia' },
    { key: 'timing', label: 'No es el momento' },
    { key: 'prioridad', label: 'No es prioridad' },
    { key: 'decisor', label: 'Sin acceso al decisor' },
    { key: 'sin_respuesta', label: 'Dejó de responder' },
    { key: 'no_encaja', label: 'La solución no encaja' },
    { key: 'interno', label: 'Lo resolvió internamente' },
    { key: 'otro', label: 'Otro' },
  ];
  // Espejo de CURRENCIES (supabase/functions/_shared/crm.ts). Sin conversión.
  var CURRENCIES = [
    'USD', 'MXN', 'COP', 'CLP', 'PEN', 'ARS', 'BRL', 'UYU', 'PYG', 'BOB',
    'GTQ', 'CRC', 'DOP', 'HNL', 'NIO', 'PAB', 'EUR',
  ];
  // Espejos de _shared/crm.ts (CRM Pro, crm-metrics.test.ts).
  var FORECAST_CATS = [
    { key: 'pipeline', label: 'Pipeline' },
    { key: 'best_case', label: 'Mejor caso' },
    { key: 'commit', label: 'Compromiso' },
    { key: 'omitted', label: 'Fuera del pronóstico' },
  ];
  var DEAL_TYPES = [
    { key: 'new', label: 'Cliente nuevo' },
    { key: 'upsell', label: 'Venta adicional' },
    { key: 'renewal', label: 'Renovación' },
    { key: 'other', label: 'Otro' },
  ];
  var PRIORITIES = [
    { key: 'low', label: 'Baja' },
    { key: 'medium', label: 'Normal' },
    { key: 'high', label: 'Alta' },
  ];
  var ACTIVITY_KINDS = [
    { key: 'note', label: 'Nota', icon: '✎' },
    { key: 'call', label: 'Llamada', icon: '☎' },
    { key: 'meeting', label: 'Reunión', icon: '●' },
    { key: 'email', label: 'Email', icon: '✉' },
    { key: 'whatsapp', label: 'WhatsApp', icon: '◐' },
    { key: 'linkedin', label: 'LinkedIn', icon: 'in' },
    { key: 'visit', label: 'Visita', icon: '⌂' },
    { key: 'other', label: 'Otra', icon: '•' },
  ];
  var OUTCOMES = { positive: 'Positivo', neutral: 'Neutral', negative: 'Negativo', no_answer: 'No contestó' };
  var SOURCE_LABEL = { manual: 'A mano', reply: 'Respuesta', meeting: 'Reunión', radar: 'Radar', api: 'API', integration: 'Integración' };
  var CHANGED_BY = { user: 'A mano', coach: 'AI Sales Coach', api: 'API', integration: 'Integración' };
  var SUGGEST_STATUS = {
    reunion_tomada: { label: 'Reunión tomada', tone: 'jade', stage: 'meeting_held', source: 'meeting' },
    reunion_agendada: { label: 'Reunión agendada', tone: 'teal', stage: 'meeting_scheduled', source: 'reply' },
    respondio: { label: 'Respondió', tone: 'gold', stage: null, source: 'reply' },
  };
  var CONTACT_STATUS_LABEL = {
    no_contactado: 'No contactado', en_campana: 'En campaña', saludo_enviado: 'Saludo enviado',
    conexion_enviada: 'Conexión enviada', conexion_aceptada: 'Conexión aceptada', respondio: 'Respondió',
    reunion_agendada: 'Reunión agendada', reunion_tomada: 'Reunión tomada', no_interesado: 'No interesado',
    no_show: 'No asistió', dado_de_baja: 'Dado de baja',
  };
  var CHANNEL_LABEL = { whatsapp: 'WhatsApp', email: 'Email', linkedin: 'LinkedIn' };
  var PREF_KEY = 'predictable_crm_prefs';
  var MAX_ROWS = 1000;
  var CRM_LIST_NAME = 'Contactos del CRM';
  var TABS = ['home', 'opps', 'accounts', 'contacts', 'tasks', 'forecast'];

  var state = {
    loaded: false, loading: false, error: '', missing: false, pro: true,
    tab: 'home', oppView: 'kanban', oppFilter: 'open', q: '', accQ: '', conQ: '',
    owner: '', period: 'month', currency: '', taskScope: 'mine',
    fStage: '', fPriority: '', fClosing: '', sort: { key: 'updated_at', dir: -1 },
    stages: [], allStages: [], opps: [], companies: [], tasks: [], suggestions: [], suggestOpen: false,
    people: [], isManager: false, quotas: [], history: null, contacts: null, contactsLoading: false,
    me: { id: null, name: '' }, backfilled: false, companiesCapped: false, oppsCapped: false,
    native: { providers: [], settings: null, provider: null, busy: false, error: '' },
    company: null, detail: null, modal: null, record: null, busy: false, dragId: null, lastCurrency: 'USD',
    selected: {}, animate: true,
  };

  function sb() { return global.supabaseClient; }
  function shell() { return document.getElementById('crm-shell'); }
  /** Modales y ficha viven en <body>: la entrada animada de la página dejaría un transform que confina position:fixed. */
  function modalRoot() {
    var el = document.getElementById('crm-modal-root');
    if (!el) {
      el = document.createElement('div');
      el.id = 'crm-modal-root';
      document.body.appendChild(el);
      bindTo(el);
    }
    return el;
  }
  function toast(m, t) { if (global.uiHelpers && global.uiHelpers.toast) global.uiHelpers.toast(m, t || 'info'); }
  function M() { return global.CRMMetrics; }

  function loadPrefs() {
    try {
      var p = JSON.parse(localStorage.getItem(PREF_KEY) || '{}');
      if (TABS.indexOf(p.tab) >= 0) state.tab = p.tab;
      if (p.oppView === 'kanban' || p.oppView === 'table') state.oppView = p.oppView;
      if (/^[A-Z]{3}$/.test(p.currency || '')) state.lastCurrency = p.currency;
      if (['month', 'quarter', 'year', 'last_month', '90d'].indexOf(p.period) >= 0) state.period = p.period;
      if (typeof p.owner === 'string') state.owner = p.owner;
    } catch (e) { /* sin almacenamiento */ }
  }
  function savePrefs() {
    try { localStorage.setItem(PREF_KEY, JSON.stringify({ tab: state.tab, oppView: state.oppView, currency: state.lastCurrency, period: state.period, owner: state.owner })); } catch (e) { /* nada */ }
  }

  // ─── Formato ─────────────────────────────────────────────────────────────
  function loc() { return global.i18n ? global.i18n.locale() : 'es-MX'; }
  function money(amount, currency, compact) {
    if (amount == null || amount === '') return '';
    var n = Number(amount);
    if (!isFinite(n)) return '';
    try {
      return new Intl.NumberFormat(loc(), compact && Math.abs(n) >= 10000
        ? { style: 'currency', currency: currency || 'USD', notation: 'compact', maximumFractionDigits: 1 }
        : { style: 'currency', currency: currency || 'USD', maximumFractionDigits: n % 1 ? 2 : 0 }).format(n);
    } catch (e) { return (currency || '') + ' ' + n.toLocaleString(loc()); }
  }
  /** Suma por moneda: nunca se mezclan monedas ni se convierten. */
  function totals(list) {
    var by = {};
    list.forEach(function (o) { if (o.amount != null && o.amount !== '') by[o.currency || 'USD'] = (by[o.currency || 'USD'] || 0) + Number(o.amount); });
    return Object.keys(by).sort().map(function (c) { return money(by[c], c, true); });
  }
  function fmtDate(d) {
    if (!d) return '';
    var t = new Date(String(d).length === 10 ? d + 'T12:00:00' : d);
    if (isNaN(t.getTime())) return '';
    return t.toLocaleDateString(loc(), { day: 'numeric', month: 'short', year: t.getFullYear() === new Date().getFullYear() ? undefined : 'numeric' });
  }
  function fmtDateTime(d) {
    var t = new Date(d);
    if (isNaN(t.getTime())) return '';
    return t.toLocaleString(loc(), { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' });
  }
  function relTime(d) {
    var t = new Date(d).getTime();
    if (!isFinite(t)) return '';
    var s = Math.round((Date.now() - t) / 1000);
    if (s < 60) return 'hace un momento';
    if (s < 3600) return 'hace ' + Math.round(s / 60) + ' min';
    if (s < 86400) return 'hace ' + Math.round(s / 3600) + ' h';
    if (s < 86400 * 30) return 'hace ' + Math.round(s / 86400) + ' d';
    return fmtDate(d);
  }
  function todayStr(offsetDays) {
    var d = new Date();
    if (offsetDays) d.setDate(d.getDate() + offsetDays);
    return d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0') + '-' + String(d.getDate()).padStart(2, '0');
  }
  function personName(m) {
    if (!m) return '';
    return (m.name || [m.first_name, m.last_name].filter(Boolean).join(' ') || m.email || '').trim();
  }
  function initials(name) {
    var p = String(name || '?').trim().split(/\s+/);
    return ((p[0] || '?').charAt(0) + (p.length > 1 ? p[p.length - 1].charAt(0) : '')).toUpperCase();
  }
  function labelOf(list, k) { for (var i = 0; i < list.length; i++) if (list[i].key === k) return list[i].label; return k || ''; }
  function lostLabel(k) { return labelOf(LOST_REASONS, k); }
  function pill(text, tone) { return '<span class="pill pill-' + (tone || 'gray') + '">' + esc(text) + '</span>'; }
  function prioPill(p) { return p === 'high' ? pill('Alta', 'red') : p === 'low' ? pill('Baja', 'gray') : ''; }
  function errMsg(e) {
    var m = String((e && (e.message || e.hint)) || e || '');
    if (/lost_reason_required/.test(m)) return 'Una oportunidad perdida necesita su motivo.';
    if (/lost_note_required/.test(m)) return 'Con el motivo «Otro», escribe cuál fue.';
    if (/invalid_stage/.test(m)) return 'Esa etapa no es del pipeline de esta oportunidad.';
    if (/invalid_owner/.test(m)) return 'Solo puedes delegar a personas de tu equipo.';
    if (/owner_change_forbidden/.test(m)) return 'Solo quien creó la oportunidad, su responsable o el director pueden reasignarla.';
    if (/crm_companies_user_domain_key|duplicate key/.test(m)) return 'Ya tienes una cuenta con ese dominio.';
    if (/violates foreign key|crm_opportunities_stage_id_fkey/.test(m)) return 'La etapa tiene oportunidades: muévelas antes de borrarla.';
    if (/row-level security|permission denied/i.test(m)) return 'No tienes permiso para cambiar esto.';
    return m || 'Error desconocido';
  }
  function isMissingSchema(err) {
    var code = err && err.code;
    var m = String((err && err.message) || '');
    return code === '42P01' || code === '42883' || code === 'PGRST202' || code === 'PGRST205' || /crm_ensure_pipeline|relation .*crm_/i.test(m);
  }
  function isMissingColumn(err) { return /column|next_step|assignee_id|forecast_category|schema cache/i.test(String((err && err.message) || '')); }

  // ─── Pipelines (el mío y los de mi equipo) ───────────────────────────────
  function stageById(id) { for (var i = 0; i < state.allStages.length; i++) if (state.allStages[i].id === id) return state.allStages[i]; return null; }
  function stagesFor(userId) {
    if (!userId || userId === state.me.id) return state.stages;
    var l = state.allStages.filter(function (s) { return s.user_id === userId; });
    return l.length ? l.sort(function (a, b) { return a.position - b.position; }) : state.stages;
  }
  function oppStages(o) { return stagesFor(o && o.user_id); }
  function stageByKey(k) { for (var i = 0; i < state.stages.length; i++) if (state.stages[i].auto_key === k) return state.stages[i]; return null; }
  function firstOpenStage(list) { list = list || state.stages; for (var i = 0; i < list.length; i++) if (list[i].kind === 'open') return list[i]; return list[0] || null; }
  function normName(s) { return String(s || '').toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g, '').replace(/[^a-z0-9]/g, ''); }
  /** Etapa de `list` equivalente a `st`: misma clave automática, mismo tipo cerrado, mismo nombre o probabilidad más cercana. */
  function equivIn(st, list) {
    if (!st || !list || !list.length) return null;
    var i;
    for (i = 0; i < list.length; i++) if (list[i].id === st.id) return list[i];
    if (st.auto_key) for (i = 0; i < list.length; i++) if (list[i].auto_key === st.auto_key) return list[i];
    if (st.kind !== 'open') for (i = 0; i < list.length; i++) if (list[i].kind === st.kind) return list[i];
    var n = normName(st.name);
    for (i = 0; i < list.length; i++) if (list[i].kind === 'open' && normName(list[i].name) === n) return list[i];
    var best = null;
    list.forEach(function (s) { if (s.kind === 'open' && (!best || Math.abs(s.probability - st.probability) < Math.abs(best.probability - st.probability))) best = s; });
    return best;
  }
  function stageKind(o) { var s = stageById(o.stage_id); return s ? s.kind : 'open'; }
  function companyById(id) { for (var i = 0; i < state.companies.length; i++) if (state.companies[i].id === id) return state.companies[i]; return null; }
  function oppById(id) { for (var i = 0; i < state.opps.length; i++) if (state.opps[i].id === id) return state.opps[i]; return null; }
  function stagePill(st) { return st ? pill(st.name, st.kind === 'won' ? 'jade' : st.kind === 'lost' ? 'red' : 'gray') : ''; }

  // ─── Personas (delegación) ───────────────────────────────────────────────
  function ownerId(o) { return o.owner_id || o.user_id || null; }
  function personById(id) { for (var i = 0; i < state.people.length; i++) if (state.people[i].user_id === id) return state.people[i]; return null; }
  function ownerLabel(o) {
    var id = ownerId(o);
    if (id === state.me.id) return 'Yo';
    var p = personById(id);
    return (p && p.full_name) || o.owner_name || '';
  }
  function hasTeam() { return state.people.length > 1; }
  function canWrite(o) { return !!o && (o.user_id === state.me.id || ownerId(o) === state.me.id || state.isManager); }
  function avatar(name, title) { return '<span class="crm-av" title="' + esc(title || name) + '" aria-hidden="true">' + esc(initials(name)) + '</span>'; }
  function peopleOptions(sel, allowEmpty) {
    var list = state.people.length ? state.people : [{ user_id: state.me.id, full_name: state.me.name || 'Yo', is_me: true }];
    return (allowEmpty ? '<option value="">—</option>' : '') + list.map(function (p) {
      return '<option value="' + esc(p.user_id) + '"' + (p.user_id === sel ? ' selected' : '') + '>' + esc(p.is_me ? (p.full_name ? p.full_name + ' (tú)' : 'Yo') : p.full_name) + '</option>';
    }).join('');
  }
  function ownerFilterOk(o) {
    if (!state.owner) return true;
    if (state.owner === 'me') return ownerId(o) === state.me.id;
    return ownerId(o) === state.owner;
  }

  // ─── Datos ───────────────────────────────────────────────────────────────
  var OPP_BASE = 'id, user_id, owner_id, name, company_id, member_id, stage_id, amount, currency, close_date, owner_name, lost_reason, lost_note, lost_competitor, closed_at, notes, source, stage_changed_at, stage_changed_by, external_source, external_id, created_at, updated_at, ' +
    'company:crm_companies(id, name, domain), contact:prospect_list_members(id, name, first_name, last_name, title, email, phone, company, contact_status)';
  var OPP_PRO = ', next_step, next_step_at, priority, forecast_category, deal_type, probability, last_activity_at';
  var COMPANY_SELECT = 'id, user_id, name, domain, website, industry, employee_count, annual_revenue, founded_year, country, state, city, phone, linkedin_url, logo_url, description, owner_name, notes, source, external_source, created_at, updated_at';
  // Solo para UNA cuenta. En la carga general los conteos van aparte (loadCounts):
  // contarlos dentro de la consulta de cuentas agotaba el tiempo de la base.
  var COMPANY_COUNTS = ', people:prospect_list_members(count), deals:crm_opportunities(count), signals:radar_signals(count)';
  var TASK_BASE = 'id, user_id, title, notes, due_at, done_at, company_id, member_id, opportunity_id, owner_name, created_at, ' +
    'company:crm_companies(id, name), contact:prospect_list_members(id, name, first_name, last_name), opportunity:crm_opportunities(id, name)';
  var TASK_PRO = ', assignee_id, priority';
  function oppSelect() { return OPP_BASE + (state.pro ? OPP_PRO : ''); }
  function taskSelect() { return TASK_BASE + (state.pro ? TASK_PRO : ''); }

  async function load() {
    if (state.loading) return;
    var client = sb();
    if (!client) { state.error = 'Supabase no está inicializado. Recarga la página.'; render(); return; }
    state.loading = true;
    state.error = '';
    state.partial = [];
    var step = '';
    render();
    try {
      var u = await client.auth.getUser();
      var user = u && u.data && u.data.user;
      if (!user) throw new Error('Tu sesión expiró. Vuelve a iniciar sesión.');
      state.me.id = user.id;
      var st = await client.rpc('crm_ensure_pipeline');
      if (st.error) {
        step = 'etapas';
        if (isMissingSchema(st.error)) { state.missing = true; return; }
        throw st.error;
      }
      state.missing = false;
      state.stages = (st.data || []).slice().sort(function (a, b) { return a.position - b.position; });
      var oppsRes = await selectOpps(client);
      if (oppsRes.error) { step = 'oportunidades'; throw oppsRes.error; }
      var since = new Date(Date.now() - 30 * 86400000).toISOString();
      var q0 = new Date(); q0.setMonth(q0.getMonth() - 6);
      var res = await Promise.all([
        client.from('crm_stages').select('id, user_id, name, position, kind, probability, auto_key').limit(2000),
        client.from('crm_companies').select(COMPANY_SELECT).order('updated_at', { ascending: false }).limit(MAX_ROWS),
        client.from('crm_tasks').select(taskSelect()).or('done_at.is.null,done_at.gt."' + since + '"').order('due_at', { ascending: true, nullsFirst: false }).limit(MAX_ROWS),
        client.from('profiles').select('full_name').eq('id', user.id).maybeSingle(),
        state.pro ? client.rpc('crm_assignable_users') : Promise.resolve({ data: [] }),
        client.rpc('team_is_manager'),
        state.pro ? client.from('crm_quotas').select('user_id, month, currency, amount').gte('month', q0.toISOString().slice(0, 10)).limit(2000) : Promise.resolve({ data: [] }),
      ]);
      // Las oportunidades ya están: si cuentas o tareas fallan, el CRM abre igual y lo dice.
      if (res[1].error) { state.partial.push('cuentas'); console.warn('[crm] cuentas:', res[1].error.message); }
      if (res[2].error) { state.partial.push('tareas'); console.warn('[crm] tareas:', res[2].error.message); }
      state.opps = oppsRes.data || [];
      state.oppsCapped = state.opps.length >= MAX_ROWS;
      var mine = {};
      state.stages.forEach(function (s) { mine[s.id] = 1; });
      state.allStages = state.stages.map(function (s) { return Object.assign({ user_id: user.id }, s); })
        .concat(((res[0] && res[0].data) || []).filter(function (s) { return !mine[s.id]; }));
      state.companies = (res[1].data || []).map(noCounts);
      state.companiesCapped = state.companies.length >= MAX_ROWS;
      state.tasks = res[2].data || [];
      state.me.name = (res[3] && res[3].data && res[3].data.full_name) || '';
      state.people = (res[4] && !res[4].error && res[4].data) || [];
      state.isManager = !!(res[5] && !res[5].error && res[5].data);
      state.quotas = (res[6] && !res[6].error && res[6].data) || [];
      if (state.owner && state.owner !== 'me' && !personById(state.owner)) state.owner = '';
      state.history = null;
      state.loaded = true;
      state.animate = true;
      paintBadge();
      loadCounts();
      loadSuggestions();
      loadNativeStatus();
      if (state.tab === 'home') loadHistory();
      if (!state.backfilled) backfill();
    } catch (e) {
      state.error = 'No pudimos cargar el CRM' + (step ? ' (' + step + ')' : '') + ': ' + errMsg(e);
    } finally {
      state.loading = false;
      render();
    }
  }

  /** Oportunidades con las columnas de CRM Pro; sin la migración 20261204163000, las de siempre. */
  async function selectOpps(client) {
    state.pro = true;
    var r = await client.from('crm_opportunities').select(oppSelect() + ', external_data').order('updated_at', { ascending: false }).limit(MAX_ROWS);
    if (r.error && /external_data/.test(r.error.message || '')) r = await client.from('crm_opportunities').select(oppSelect()).order('updated_at', { ascending: false }).limit(MAX_ROWS);
    if (r.error && isMissingColumn(r.error)) {
      state.pro = false;
      r = await client.from('crm_opportunities').select(oppSelect()).order('updated_at', { ascending: false }).limit(MAX_ROWS);
    }
    return r;
  }

  /** Historial de etapas (12 meses) para la conversión del embudo. */
  async function loadHistory() {
    if (state.history) return;
    state.history = [];
    try {
      var since = new Date(Date.now() - 365 * 86400000).toISOString();
      var r = await sb().from('crm_opportunity_history').select('opportunity_id, to_stage_id, created_at').gte('created_at', since).order('created_at', { ascending: false }).limit(5000);
      state.history = (r && r.data) || [];
    } catch (e) { state.history = []; }
    render();
  }

  // ─── CRM externos (HubSpot / Pipedrive) ─────────────────────────────────
  async function integrationsFn(action, payload) {
    var client = sb();
    var s0 = await client.auth.getSession();
    var token = s0 && s0.data && s0.data.session && s0.data.session.access_token;
    if (!token || !global.SUPABASE_CONFIG) throw new Error('Tu sesión expiró. Vuelve a iniciar sesión.');
    var res = await fetch(global.SUPABASE_CONFIG.url.replace(/\/$/, '') + '/functions/v1/integrations', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + token },
      body: JSON.stringify({ action: action, payload: payload || {} }),
    });
    var body = null;
    try { body = await res.json(); } catch (e) { /* sin JSON */ }
    if (!res.ok) throw new Error((body && body.error) || ('Error ' + res.status));
    return body || {};
  }
  async function loadNativeStatus() {
    try { var r = await integrationsFn('native_status'); state.native.providers = r.providers || []; }
    catch (e) { state.native.providers = []; }
    render();
  }
  function pushNativeSoon() {
    if (!state.native.providers.some(function (p) { return p.push; })) return;
    integrationsFn('native_push').catch(function (e) { console.warn('[crm] envío al CRM externo:', e && e.message); });
  }
  var EXT_LABEL = { hubspot: 'HubSpot', pipedrive: 'Pipedrive', kommo: 'Kommo', zoho: 'Zoho CRM', bitrix24: 'Bitrix24', rdstation: 'RD Station CRM' };
  function extBadge(o) {
    var label = o && o.external_id && EXT_LABEL[o.external_source];
    if (!label) return '';
    var url = o.external_data && o.external_data.url;
    var title = 'Sincronizada con ' + label + (o.external_data && o.external_data.stage_label ? ' · ' + o.external_data.stage_label : '');
    return /^https:\/\//i.test(url || '')
      ? '<a class="crm-ext" href="' + esc(safeUrl(url)) + '" target="_blank" rel="noopener" title="' + esc(title) + '">' + esc(label) + '</a>'
      : '<span class="crm-ext" title="' + esc(title) + '">' + esc(label) + '</span>';
  }
  async function openNative(provider) {
    var p = provider || (state.native.providers[0] && state.native.providers[0].provider);
    if (!p) return;
    state.native.provider = p; state.native.settings = null; state.native.error = '';
    state.modal = { type: 'native' };
    render();
    try { state.native.settings = await integrationsFn('native_settings', { provider: p }); } catch (e) { state.native.error = e.message || String(e); }
    if (state.modal && state.modal.type === 'native') render();
  }
  async function saveNative(form) {
    var n = state.native;
    var map = {};
    Array.prototype.forEach.call(form.querySelectorAll('select[data-map]'), function (sel) { if (sel.value) map[sel.getAttribute('data-map')] = sel.value; });
    var pull = !!(form.querySelector('[name="pull"]') || {}).checked;
    var push = !!(form.querySelector('[name="push"]') || {}).checked;
    n.busy = true; render();
    try {
      n.settings = await integrationsFn('native_settings', { provider: n.provider, save: true, pull: pull, push: push, map: map });
      n.providers.forEach(function (x) { if (x.provider === n.provider) { x.pull = pull; x.push = push; } });
      toast('Sincronización guardada', 'success');
    } catch (e) { toast('No se pudo guardar: ' + (e.message || e), 'error'); }
    n.busy = false; render();
  }
  async function syncNativeNow() {
    var n = state.native;
    n.busy = true; render();
    try {
      var r = await integrationsFn('native_sync_now', { provider: n.provider });
      var c = r.native || {};
      toast((EXT_LABEL[n.provider] || n.provider) + ': ' + (c.created || 0) + ' nuevas, ' + (c.updated || 0) + ' actualizadas, ' + (c.pushed || 0) + ' cambios enviados.', 'success');
      n.busy = false;
      await load();
      await openNative(n.provider);
    } catch (e) { n.busy = false; render(); toast('No se pudo sincronizar: ' + (e.message || e), 'error'); }
  }
  function nativeFormHtml() {
    var n = state.native;
    var label = EXT_LABEL[n.provider] || n.provider;
    var tabs = n.providers.length > 1 ? '<div class="crm-seg crm-native-tabs" role="group">' + n.providers.map(function (p) {
      return '<button type="button" class="' + (p.provider === n.provider ? 'on' : '') + '" data-act="native-tab" data-provider="' + esc(p.provider) + '">' + esc(EXT_LABEL[p.provider] || p.provider) + '</button>';
    }).join('') + '</div>' : '';
    var h = '<form data-form="native"><h2 id="crm-modal-t">Sincronización con ' + esc(label) + '</h2>' + tabs;
    if (n.error) return h + '<div class="crm-error">' + esc(n.error) + '</div>' + modalFoot() + '</form>';
    if (!n.settings) return h + '<p class="crm-muted">Cargando las etapas de ' + esc(label) + '…</p></form>';
    var cfg = n.settings.config || {};
    var ext = (n.settings.external_stages || []).filter(function (s) { return s.kind === 'open'; });
    var pipes = {};
    ext.forEach(function (s) { (pipes[s.pipeline_id] = pipes[s.pipeline_id] || { label: s.pipeline_label, stages: [] }).stages.push(s); });
    h += '<p class="crm-muted">Los deals de ' + esc(label) + ' de tus contactos aparecen como oportunidades de tu pipeline, con su monto y su moneda. Ganada y perdida se reconocen solas; las demás etapas se emparejan por probabilidad o por orden, salvo que elijas otra abajo.</p>' +
      '<label class="crm-toggle"><input type="checkbox" name="pull"' + (cfg.pull ? ' checked' : '') + '> Traer los deals de ' + esc(label) + ' a mi CRM</label>' +
      '<label class="crm-toggle"><input type="checkbox" name="push"' + (cfg.push ? ' checked' : '') + '> Enviar a ' + esc(label) + ' los cambios de etapa que haga en Predictable</label>';
    if (cfg.push_scope_missing) h += '<p class="crm-error">Tu conexión con HubSpot no tiene permiso para modificar deals: reconéctala en Integraciones (o agrega el alcance crm.objects.deals.write a tu app privada).</p>';
    h += '<h3>Etapas</h3><table class="crm-table crm-map"><thead><tr><th>En Predictable</th><th>En ' + esc(label) + '</th></tr></thead><tbody>';
    (n.settings.native_stages || []).forEach(function (st) {
      var cell;
      if (st.kind !== 'open') cell = '<span class="crm-muted">' + (st.kind === 'won' ? 'Ganada (automático)' : 'Perdida (automático, con su motivo)') + '</span>';
      else {
        cell = '<select class="crm-input crm-select-sm" data-map="' + esc(st.id) + '"><option value="">Automático</option>' + Object.keys(pipes).map(function (pid) {
          return '<optgroup label="' + esc(pipes[pid].label || 'Pipeline') + '">' + pipes[pid].stages.map(function (x) {
            return '<option value="' + esc(x.id) + '"' + ((cfg.map || {})[st.id] === x.id ? ' selected' : '') + '>' + esc(x.label) + (x.probability != null ? ' (' + esc(x.probability) + ' %)' : '') + '</option>';
          }).join('') + '</optgroup>';
        }).join('') + '</select>';
      }
      h += '<tr><td>' + esc(st.name) + '</td><td>' + cell + '</td></tr>';
    });
    h += '</tbody></table>';
    if (cfg.last_run_at) {
      var lc = cfg.last_counts || {};
      h += '<p class="crm-muted">Última sincronización ' + esc(relTime(cfg.last_run_at)) + (cfg.last_status === 'error' ? ' — error: ' + esc(cfg.last_error || '') : ' — ' + esc(lc.created || 0) + ' nuevas, ' + esc(lc.updated || 0) + ' actualizadas, ' + esc(lc.pushed || 0) + ' cambios enviados') + '.</p>';
    }
    return h + modalFoot('<button type="button" class="btn btn-ghost btn-sm" data-act="native-sync"' + (n.busy ? ' disabled' : '') + '>Sincronizar ahora</button>') + '</form>';
  }

  function flattenCounts(c) {
    var n = function (x) { return Array.isArray(x) && x[0] ? Number(x[0].count) || 0 : 0; };
    c.people_count = n(c.people); c.deal_count = n(c.deals); c.signal_count = n(c.signals);
    delete c.people; delete c.deals; delete c.signals;
    return c;
  }

  /** Cuenta recién cargada: sus conteos llegan después (null = todavía no se sabe). */
  function noCounts(c) { c.people_count = c.deal_count = c.signal_count = null; return c; }

  /** Contactos, oportunidades y señales por cuenta, en segundo plano: solo se leen los ids de cuenta. */
  async function loadCounts() {
    var list = state.companies;
    await Promise.all([['prospect_list_members', 'people_count'], ['crm_opportunities', 'deal_count'], ['radar_signals', 'signal_count']].map(async function (x) {
      try {
        var by = {}, page = 1000, last = null;
        for (;;) {
          var q = sb().from(x[0]).select('id, company_id').not('company_id', 'is', null).order('id', { ascending: true }).limit(page);
          if (last) q = q.gt('id', last);
          var r = await q;
          if (r.error) throw r.error;
          r.data.forEach(function (m) { by[m.company_id] = (by[m.company_id] || 0) + 1; });
          if (r.data.length < page) break;
          last = r.data[r.data.length - 1].id;
        }
        list.forEach(function (c) { c[x[1]] = by[c.id] || 0; });
      } catch (e) { console.warn('[crm] conteo de ' + x[0] + ':', e && e.message); }
    }));
    if (state.companies === list && state.tab === 'accounts') render();
  }

  /** Enlaza a sus cuentas los leads y señales anteriores al CRM (una vez por sesión). */
  async function backfill() {
    state.backfilled = true;
    try {
      var r = await sb().rpc('crm_backfill_companies');
      var d = r && r.data;
      if (d && (d.companies_created || d.contacts_linked || d.signals_linked)) {
        var c = await sb().from('crm_companies').select(COMPANY_SELECT).order('updated_at', { ascending: false }).limit(MAX_ROWS);
        if (!c.error) { state.companies = (c.data || []).map(noCounts); state.companiesCapped = state.companies.length >= MAX_ROWS; render(); loadCounts(); }
      }
    } catch (e) { /* se reintenta en la próxima sesión */ }
  }

  /** Contactos que respondieron o agendaron reunión y aún no tienen oportunidad. */
  async function loadSuggestions() {
    try {
      var res = await Promise.all([
        sb().from('prospect_list_members').select('id, name, first_name, last_name, title, company, company_id, email, linkedin_url, contact_status, status_changed_at')
          .eq('user_id', state.me.id).in('contact_status', Object.keys(SUGGEST_STATUS)).order('status_changed_at', { ascending: false, nullsFirst: false }).limit(300),
        sb().from('crm_dismissed_suggestions').select('member_id').limit(5000),
      ]);
      if (res[0].error) return;
      var taken = {};
      state.opps.forEach(function (o) { if (o.member_id) taken[o.member_id] = 1; });
      (res[1].data || []).forEach(function (d) { taken[d.member_id] = 1; });
      var seen = {};
      state.suggestions = (res[0].data || []).filter(function (m) {
        if (taken[m.id]) return false;
        var k = (m.email || '').toLowerCase() || (m.linkedin_url || '').toLowerCase() || (personName(m) + '|' + (m.company || '')).toLowerCase();
        if (seen[k]) return false;
        seen[k] = 1;
        return true;
      });
      render();
    } catch (e) { state.suggestions = []; }
  }

  // ─── Contador del sidebar: mis tareas vencidas + hoy y mis próximos pasos vencidos ─
  function taskAssignee(t) { return t.assignee_id || t.user_id; }
  function myOpenTasks() { return state.tasks.filter(function (t) { return !t.done_at && taskAssignee(t) === state.me.id; }); }
  async function refreshBadge() {
    var badge = document.getElementById('nav-crm-badge');
    if (!badge || !sb()) return;
    if (state.loaded) { paintBadge(); return; }
    try {
      var s = await sb().auth.getSession();
      var uid = s && s.data && s.data.session && s.data.session.user && s.data.session.user.id;
      if (!uid) return;
      var end = new Date(); end.setHours(23, 59, 59, 999);
      var q = sb().from('crm_tasks').select('id', { count: 'exact', head: true }).is('done_at', null).lte('due_at', end.toISOString());
      var r = await q.or('assignee_id.eq.' + uid + ',and(assignee_id.is.null,user_id.eq.' + uid + ')');
      if (r.error) r = await sb().from('crm_tasks').select('id', { count: 'exact', head: true }).is('done_at', null).lte('due_at', end.toISOString()).eq('user_id', uid);
      if (r.error) return;
      setBadge(r.count || 0);
    } catch (e) { /* sin CRM todavía */ }
  }
  function dueTodayOrLate() {
    var end = new Date(); end.setHours(23, 59, 59, 999);
    return myOpenTasks().filter(function (t) { return t.due_at && new Date(t.due_at) <= end; }).length;
  }
  function overdueSteps() {
    var today = todayStr();
    return state.opps.filter(function (o) { return stageKind(o) === 'open' && ownerId(o) === state.me.id && o.next_step_at && o.next_step_at <= today; }).length;
  }
  function paintBadge() { setBadge(dueTodayOrLate() + overdueSteps()); }
  function setBadge(n) {
    var badge = document.getElementById('nav-crm-badge');
    if (!badge) return;
    badge.textContent = n > 99 ? '99+' : String(n);
    badge.style.display = n > 0 ? '' : 'none';
    badge.title = n === 1 ? '1 pendiente para hoy (tareas y próximos pasos)' : n + ' pendientes para hoy (tareas y próximos pasos)';
  }

  // ─── Escrituras ──────────────────────────────────────────────────────────
  function applyRow(o, row) { Object.assign(o, row); if (state.record && state.record.id === o.id) state.record.v = (state.record.v || 0) + 1; }

  async function updateOpp(id, patch, okMsg) {
    var o = oppById(id);
    if (!o) return false;
    var prev = {};
    Object.keys(patch).forEach(function (k) { prev[k] = o[k]; });
    applyRow(o, patch);
    render();
    var r = await sb().from('crm_opportunities').update(patch).eq('id', id).select(oppSelect()).single();
    if (r.error) { applyRow(o, prev); render(); toast('No se pudo guardar: ' + errMsg(r.error), 'error'); return false; }
    applyRow(o, r.data);
    if (okMsg) toast(okMsg, 'success');
    paintBadge();
    render();
    return true;
  }

  async function moveOpp(id, stageId, extra) {
    var o = oppById(id);
    var st = stageById(stageId);
    if (!o || !st || (o.stage_id === stageId && !extra)) return;
    if (st.user_id && o.user_id && st.user_id !== o.user_id) {
      st = equivIn(st, oppStages(o));
      if (!st) return;
      stageId = st.id;
      if (o.stage_id === stageId && !extra) return;
    }
    if (!canWrite(o)) { toast('Esta oportunidad es de otra persona: pídele que la mueva o que te la delegue.', 'error'); render(); return; }
    if (st.kind === 'lost' && !(extra && extra.lost_reason)) { openLostModal(id, stageId); return; }
    var ok = await updateOpp(id, Object.assign({ stage_id: stageId }, extra || {}));
    if (!ok) return;
    if (o.external_id) pushNativeSoon();
    if (st.kind === 'won') toast('¡Oportunidad ganada!', 'success');
    else if (st.kind === 'lost') toast('Marcada como perdida. El motivo alimenta el aprendizaje de la plataforma.', 'info');
    if (state.detail) loadDetail(state.company);
  }

  async function saveOpp(form) {
    var f = formData(form);
    var editing = f.id ? oppById(f.id) : null;
    var name = (f.name || '').trim();
    if (!name) { toast('Ponle nombre a la oportunidad.', 'error'); return; }
    var companyId = await resolveCompanyField(f, editing);
    if (companyId === false) return;
    var st = stageById(f.stage_id);
    if (!st) { toast('Elige una etapa.', 'error'); return; }
    var patch = {
      name: name,
      stage_id: st.id,
      company_id: companyId,
      member_id: f.member_id || null,
      amount: f.amount === '' || f.amount == null ? null : Math.max(0, Number(f.amount) || 0),
      currency: /^[A-Z]{3}$/.test(f.currency || '') ? f.currency : 'USD',
      close_date: f.close_date || null,
      notes: (f.notes || '').trim() || null,
    };
    if (state.pro) {
      patch.owner_id = f.owner_id || state.me.id;
      patch.priority = f.priority || 'medium';
      patch.forecast_category = f.forecast_category || 'pipeline';
      patch.deal_type = f.deal_type || 'new';
      patch.probability = f.probability === '' || f.probability == null ? null : Math.max(0, Math.min(100, Math.round(Number(f.probability) || 0)));
      patch.next_step = (f.next_step || '').trim() || null;
      patch.next_step_at = f.next_step_at || null;
    } else {
      patch.owner_name = (f.owner_name || '').trim() || null;
    }
    if (editing && editing.user_id && editing.user_id !== state.me.id) {
      // Oportunidad de otra persona: la cuenta y el contacto son de su dueño.
      delete patch.company_id; delete patch.member_id;
    }
    if (st.kind === 'lost') {
      if (!f.lost_reason) { toast('Elige el motivo de pérdida.', 'error'); return; }
      if (f.lost_reason === 'otro' && (f.lost_note || '').trim().length < 3) { toast('Con «Otro», escribe cuál fue el motivo.', 'error'); return; }
      patch.lost_reason = f.lost_reason;
      patch.lost_note = (f.lost_note || '').trim() || null;
      patch.lost_competitor = (f.lost_competitor || '').trim() || null;
    }
    state.lastCurrency = patch.currency;
    savePrefs();
    state.busy = true; render();
    var r;
    if (editing) r = await sb().from('crm_opportunities').update(patch).eq('id', editing.id).select(oppSelect()).single();
    else r = await sb().from('crm_opportunities').insert(Object.assign({ user_id: state.me.id, source: f.source || 'manual' }, state.pro ? {} : { owner_id: state.me.id }, patch)).select(oppSelect()).single();
    state.busy = false;
    if (r.error) { render(); toast('No se pudo guardar: ' + errMsg(r.error), 'error'); return; }
    if (editing) applyRow(editing, r.data); else state.opps.unshift(r.data);
    if (!editing && f.member_id) state.suggestions = state.suggestions.filter(function (s) { return s.id !== f.member_id; });
    state.modal = null;
    toast(editing ? 'Oportunidad actualizada' : (patch.owner_id && patch.owner_id !== state.me.id ? 'Oportunidad creada y delegada' : 'Oportunidad creada'), 'success');
    paintBadge();
    render();
    if (!editing && state.pro) openRecord(r.data.id);
    if (state.detail) loadDetail(state.company);
  }

  /** Cuenta escrita en el formulario: existente por nombre/dominio, o nueva. false = cancelar. */
  async function resolveCompanyField(f, editing) {
    var raw = (f.company_name || '').trim();
    if (!raw) return null;
    if (f.company_id) {
      var c0 = companyById(f.company_id);
      if ((c0 && c0.name === raw) || (state.modal && state.modal.companyName === raw)) return f.company_id;
    }
    if (editing && editing.user_id && editing.user_id !== state.me.id) return editing.company_id;
    var low = raw.toLowerCase();
    var hit = state.companies.find(function (c) { return c.user_id !== undefined && c.user_id !== state.me.id ? false : (c.name.toLowerCase() === low || (c.domain && c.domain === low)); });
    if (hit) return hit.id;
    var r = await sb().from('crm_companies').insert({ user_id: state.me.id, name: raw, source: 'manual' }).select(COMPANY_SELECT).single();
    if (r.error) { toast('No se pudo crear la cuenta: ' + errMsg(r.error), 'error'); return false; }
    var c = flattenCounts(Object.assign(r.data, {}));
    state.companies.unshift(c);
    return c.id;
  }

  async function saveCompany(form) {
    var f = formData(form);
    var editing = f.id ? companyById(f.id) : null;
    var patch = {};
    ['name', 'domain', 'website', 'industry', 'employee_count', 'annual_revenue', 'country', 'state', 'city', 'phone', 'linkedin_url', 'owner_name', 'notes', 'description'].forEach(function (k) {
      if (f[k] !== undefined) patch[k] = (f[k] || '').trim() || null;
    });
    if (!patch.name) { toast('La cuenta necesita un nombre.', 'error'); return; }
    if (f.founded_year !== undefined) patch.founded_year = /^\d{4}$/.test(f.founded_year || '') ? Number(f.founded_year) : null;
    if (patch.linkedin_url && !/^https?:\/\//i.test(patch.linkedin_url)) patch.linkedin_url = 'https://' + patch.linkedin_url;
    if (editing) patch.firmographics_source = 'manual';
    state.busy = true; render();
    var r = editing
      ? await sb().from('crm_companies').update(patch).eq('id', editing.id).select(COMPANY_SELECT).single()
      : await sb().from('crm_companies').insert(Object.assign({ user_id: state.me.id, source: 'manual', firmographics_source: 'manual' }, patch)).select(COMPANY_SELECT).single();
    state.busy = false;
    if (r.error) { render(); toast('No se pudo guardar la cuenta: ' + errMsg(r.error), 'error'); return; }
    if (editing) Object.assign(editing, r.data); else state.companies.unshift(flattenCounts(r.data));
    state.modal = null;
    toast(editing ? 'Cuenta actualizada' : 'Cuenta creada: los contactos y señales con ese dominio se enlazan solos.', 'success');
    render();
    if (!editing) {
      var c = await sb().from('crm_companies').select(COMPANY_SELECT + COMPANY_COUNTS).eq('id', r.data.id).maybeSingle();
      if (c.data) { var row = companyById(r.data.id); if (row) Object.assign(row, flattenCounts(c.data)); render(); }
    }
    if (state.detail && editing && editing.id === state.company) loadDetail(state.company);
  }

  async function saveTask(form) {
    var f = formData(form);
    var title = (f.title || '').trim();
    if (!title) { toast('Escribe la tarea.', 'error'); return; }
    var due = null;
    if (f.due_date) {
      var t = new Date(f.due_date + 'T' + (f.due_time || '09:00'));
      if (!isNaN(t.getTime())) due = t.toISOString();
    }
    var row = {
      user_id: state.me.id, title: title, due_at: due, notes: (f.notes || '').trim() || null,
      company_id: f.company_id || null, member_id: f.member_id || null, opportunity_id: f.opportunity_id || null,
    };
    if (state.pro) { row.assignee_id = f.assignee_id || state.me.id; row.priority = f.priority || 'medium'; }
    else row.owner_name = (f.owner_name || '').trim() || state.me.name || null;
    state.busy = true; render();
    var r = await sb().from('crm_tasks').insert(row).select(taskSelect()).single();
    state.busy = false;
    if (r.error) { render(); toast('No se pudo crear la tarea: ' + errMsg(r.error), 'error'); return; }
    state.tasks.push(r.data);
    state.modal = null;
    paintBadge();
    toast(row.assignee_id && row.assignee_id !== state.me.id ? 'Tarea delegada' : 'Tarea creada', 'success');
    if (state.record) state.record.tasks = null, loadRecord(state.record.id);
    render();
    if (state.detail) loadDetail(state.company);
  }

  async function toggleTask(id, done) {
    var at = done ? new Date().toISOString() : null;
    var r = await sb().from('crm_tasks').update({ done_at: at }).eq('id', id).select('id, done_at').single();
    if (r.error) { toast('No se pudo actualizar la tarea: ' + errMsg(r.error), 'error'); render(); return; }
    var lists = [state.tasks, state.detail ? state.detail.tasks : [], state.record && state.record.tasks ? state.record.tasks : []];
    var found = false;
    lists.forEach(function (list) { list.forEach(function (x) { if (x.id === id) { x.done_at = r.data.done_at; found = true; } }); });
    if (!found) await load();
    if (state.record) state.record.v = (state.record.v || 0) + 1;
    paintBadge();
    render();
  }

  async function deleteRow(table, id, label) {
    if (!global.confirm('¿Eliminar ' + label + '? No se puede deshacer.')) return;
    var r = await sb().from(table).delete().eq('id', id);
    if (r.error) { toast('No se pudo eliminar: ' + errMsg(r.error), 'error'); return; }
    if (table === 'crm_tasks') { state.tasks = state.tasks.filter(function (x) { return x.id !== id; }); if (state.record && state.record.tasks) state.record.tasks = state.record.tasks.filter(function (x) { return x.id !== id; }); }
    if (table === 'crm_opportunities') { state.opps = state.opps.filter(function (x) { return x.id !== id; }); if (state.record && state.record.id === id) state.record = null; loadSuggestions(); }
    if (table === 'crm_companies') { state.companies = state.companies.filter(function (x) { return x.id !== id; }); state.company = null; state.detail = null; }
    if (table === 'crm_activities' && state.record && state.record.activities) state.record.activities = state.record.activities.filter(function (x) { return x.id !== id; });
    state.modal = null;
    paintBadge();
    toast('Eliminado', 'success');
    render();
    if (state.detail) loadDetail(state.company);
  }

  async function dismissSuggestion(memberId) {
    state.suggestions = state.suggestions.filter(function (s) { return s.id !== memberId; });
    render();
    var r = await sb().from('crm_dismissed_suggestions').upsert({ user_id: state.me.id, member_id: memberId }, { onConflict: 'user_id,member_id', ignoreDuplicates: true });
    if (r.error) toast('No se pudo descartar: ' + errMsg(r.error), 'error');
  }

  // ─── Acciones masivas (tabla) ────────────────────────────────────────────
  function selectedIds() { return Object.keys(state.selected).filter(function (k) { return state.selected[k] && oppById(k); }); }
  async function bulk(kind, value) {
    var ids = selectedIds();
    if (!ids.length) return;
    if (kind === 'delete') {
      var own = ids.filter(function (id) { var o = oppById(id); return o && o.user_id === state.me.id; });
      if (!own.length) { toast('Solo puedes eliminar oportunidades que creaste tú.', 'error'); return; }
      if (!global.confirm(own.length === 1 ? '¿Eliminar 1 oportunidad? No se puede deshacer.' : '¿Eliminar ' + own.length + ' oportunidades? No se puede deshacer.')) return;
      var d = await sb().from('crm_opportunities').delete().in('id', own);
      if (d.error) { toast('No se pudieron eliminar: ' + errMsg(d.error), 'error'); return; }
      state.opps = state.opps.filter(function (o) { return own.indexOf(o.id) < 0; });
      state.selected = {};
      toast(own.length === 1 ? '1 oportunidad eliminada' : own.length + ' oportunidades eliminadas', 'success');
      render();
      return;
    }
    if (!value) return;
    var done = 0, failed = 0, skipped = 0;
    state.busy = true; render();
    for (var i = 0; i < ids.length; i++) {
      var o = oppById(ids[i]);
      if (!o || !canWrite(o)) { skipped++; continue; }
      var patch = {};
      if (kind === 'owner') patch.owner_id = value;
      else if (kind === 'priority') patch.priority = value;
      else if (kind === 'stage') {
        var target = equivIn(stageById(value), oppStages(o));
        if (!target || target.kind === 'lost') { skipped++; continue; }
        patch.stage_id = target.id;
      }
      var r = await sb().from('crm_opportunities').update(patch).eq('id', o.id).select(oppSelect()).single();
      if (r.error) failed++; else { applyRow(o, r.data); done++; }
    }
    state.busy = false;
    state.selected = {};
    toast(done + ' actualizadas' + (failed ? ' · ' + failed + ' con error' : '') + (skipped ? ' · ' + skipped + ' omitidas' : ''), failed ? 'error' : 'success');
    paintBadge();
    render();
  }

  // ─── Pipeline: configurar etapas ─────────────────────────────────────────
  async function saveStages(form) {
    var rows = Array.prototype.slice.call(form.querySelectorAll('[data-stage-row]'));
    var updates = [], inserts = [], pos = 1;
    for (var i = 0; i < rows.length; i++) {
      var r = rows[i];
      var name = (r.querySelector('[name="stage_name"]').value || '').trim();
      var prob = Math.max(0, Math.min(100, Number(r.querySelector('[name="stage_prob"]').value) || 0));
      if (!name) { toast('Cada etapa necesita un nombre.', 'error'); return; }
      var id = r.getAttribute('data-stage-row');
      if (id === 'new') inserts.push({ user_id: state.me.id, name: name, probability: prob, kind: 'open', position: pos });
      else updates.push({ id: id, name: name, probability: prob, position: pos });
      pos++;
    }
    state.busy = true; render();
    try {
      for (var u = 0; u < updates.length; u++) {
        var up = updates[u];
        var res = await sb().from('crm_stages').update({ name: up.name, probability: up.probability, position: up.position }).eq('id', up.id);
        if (res.error) throw res.error;
      }
      if (inserts.length) { var ins = await sb().from('crm_stages').insert(inserts); if (ins.error) throw ins.error; }
      state.modal = null;
      toast('Pipeline guardado', 'success');
      state.busy = false;
      await load();
    } catch (e) {
      state.busy = false;
      toast('No se pudo guardar el pipeline: ' + errMsg(e), 'error');
      render();
    }
  }
  async function deleteStage(id) {
    var st = stageById(id);
    if (!st || st.kind !== 'open') return;
    var used = state.opps.filter(function (o) { return o.stage_id === id; }).length;
    if (used) { toast(used === 1 ? '«' + st.name + '» tiene 1 oportunidad: muévela antes de borrar la etapa.' : '«' + st.name + '» tiene ' + used + ' oportunidades: muévelas antes de borrar la etapa.', 'error'); return; }
    if (state.stages.filter(function (s) { return s.kind === 'open'; }).length <= 1) { toast('El pipeline necesita al menos una etapa abierta.', 'error'); return; }
    if (!global.confirm('¿Borrar la etapa «' + st.name + '»?')) return;
    var r = await sb().from('crm_stages').delete().eq('id', id);
    if (r.error) { toast('No se pudo borrar: ' + errMsg(r.error), 'error'); return; }
    state.stages = state.stages.filter(function (s) { return s.id !== id; });
    state.allStages = state.allStages.filter(function (s) { return s.id !== id; });
    render();
  }

  // ─── Cuotas ──────────────────────────────────────────────────────────────
  function quotaFor(userId, monthKey) {
    for (var i = 0; i < state.quotas.length; i++) {
      var q = state.quotas[i];
      if (q.user_id === userId && String(q.month).slice(0, 7) === monthKey) return q;
    }
    return null;
  }
  async function saveQuota(form) {
    var f = formData(form);
    var month = (f.month || '').slice(0, 7);
    if (!/^\d{4}-\d{2}$/.test(month)) { toast('Elige el mes.', 'error'); return; }
    var amount = f.amount === '' ? null : Number(f.amount);
    state.busy = true; render();
    var r = await sb().rpc('crm_set_quota', { p_user: f.user_id || state.me.id, p_month: month + '-01', p_amount: amount, p_currency: f.currency || 'USD' });
    state.busy = false;
    if (r.error) { render(); toast('No se pudo guardar la cuota: ' + errMsg(r.error), 'error'); return; }
    state.quotas = state.quotas.filter(function (q) { return !(q.user_id === (f.user_id || state.me.id) && String(q.month).slice(0, 7) === month); });
    if (amount) state.quotas.push({ user_id: f.user_id || state.me.id, month: month + '-01', currency: f.currency || 'USD', amount: amount });
    state.modal = null;
    toast(amount ? 'Cuota guardada' : 'Cuota quitada', 'success');
    render();
  }

  // ─── Contactos (para quien usa solo el CRM) ──────────────────────────────
  var conSeq = 0;
  async function loadContacts() {
    var seq = ++conSeq;
    state.contactsLoading = true;
    render();
    var term = String(state.conQ || '').replace(/[,()%*\\"]/g, ' ').replace(/\s+/g, ' ').trim();
    var q = sb().from('prospect_list_members').select('id, list_id, company_id, name, first_name, last_name, title, company, email, phone, linkedin_url, contact_status, status_changed_at, updated_at')
      .eq('user_id', state.me.id).order('updated_at', { ascending: false }).limit(500);
    if (term.length >= 2) {
      var like = '"%' + term + '%"';
      q = q.or(['name', 'first_name', 'last_name', 'company', 'email', 'title'].map(function (c) { return c + '.ilike.' + like; }).join(','));
    } else q = q.not('company_id', 'is', null);
    var r = await q;
    if (seq !== conSeq) return;
    state.contactsLoading = false;
    if (r.error) { state.contacts = []; toast('No se pudieron cargar los contactos: ' + errMsg(r.error), 'error'); }
    else {
      var seen = {};
      state.contacts = (r.data || []).filter(function (x) {
        var k = String(x.email || x.linkedin_url || (personName(x) + '|' + (x.company || ''))).toLowerCase();
        if (seen[k]) return false;
        seen[k] = 1; return true;
      });
    }
    render();
  }
  async function crmListId() {
    var r = await sb().from('prospect_lists').select('id').eq('user_id', state.me.id).eq('name', CRM_LIST_NAME).maybeSingle();
    if (r.data && r.data.id) return r.data.id;
    var ins = await sb().from('prospect_lists').insert({ user_id: state.me.id, name: CRM_LIST_NAME }).select('id').single();
    if (ins.error) throw ins.error;
    return ins.data.id;
  }
  async function saveContact(form) {
    var f = formData(form);
    var first = (f.first_name || '').trim(), last = (f.last_name || '').trim();
    if (!first && !last && !(f.email || '').trim()) { toast('Escribe al menos el nombre o el email.', 'error'); return; }
    var email = (f.email || '').trim().toLowerCase();
    var company = (f.company || '').trim();
    var domain = (f.company_domain || '').trim() || (email && email.indexOf('@') > 0 ? email.split('@')[1] : '');
    state.busy = true; render();
    try {
      var listId = await crmListId();
      var row = {
        list_id: listId, user_id: state.me.id, first_name: first || null, last_name: last || null,
        name: [first, last].filter(Boolean).join(' ') || null, title: (f.title || '').trim() || null,
        company: company || null, company_domain: domain || null, email: email || null,
        phone: (f.phone || '').trim() || null, linkedin_url: (f.linkedin_url || '').trim() || null,
        country: (f.country || '').trim() || null, source: { kind: 'manual', via: 'crm' },
      };
      var r = await sb().from('prospect_list_members').insert(row).select('id, company_id').single();
      if (r.error && /source/.test(r.error.message || '')) { delete row.source; r = await sb().from('prospect_list_members').insert(row).select('id, company_id').single(); }
      if (r.error) throw r.error;
      state.busy = false;
      state.modal = null;
      toast('Contacto guardado en la lista «' + CRM_LIST_NAME + '»', 'success');
      state.contacts = null;
      if (state.tab === 'contacts') loadContacts();
      if (f.then_opp === '1') createOpportunityFor(r.data.id);
      else render();
    } catch (e) {
      state.busy = false; render();
      toast('No se pudo guardar el contacto: ' + errMsg(e), 'error');
    }
  }

  // ─── CSV ─────────────────────────────────────────────────────────────────
  function csvCell(v) { var s = v == null ? '' : String(v); return /[",\n;]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s; }
  function download(name, rows) {
    var csv = '﻿' + rows.map(function (r) { return r.map(csvCell).join(','); }).join('\n');
    var a = document.createElement('a');
    a.href = URL.createObjectURL(new Blob([csv], { type: 'text/csv;charset=utf-8' }));
    a.download = name;
    document.body.appendChild(a); a.click();
    setTimeout(function () { URL.revokeObjectURL(a.href); a.remove(); }, 500);
  }
  function exportOpps() {
    var list = filteredOpps(true);
    var rows = [['Oportunidad', 'Cuenta', 'Contacto', 'Etapa', 'Estado', 'Monto', 'Moneda', 'Probabilidad', 'Ponderado', 'Cierre', 'Responsable', 'Prioridad', 'Pronóstico', 'Tipo', 'Próximo paso', 'Fecha del próximo paso', 'Motivo de pérdida', 'Origen', 'Creada', 'Actualizada']];
    list.forEach(function (o) {
      var st = stageById(o.stage_id) || {};
      var p = M() ? M().probability(o, state.allStages) : st.probability;
      rows.push([o.name, o.company && o.company.name, personName(o.contact), st.name, st.kind === 'won' ? 'Ganada' : st.kind === 'lost' ? 'Perdida' : 'En curso',
        o.amount, o.currency, p, o.amount != null ? Math.round(o.amount * p) / 100 : '', o.close_date, ownerLabel(o), labelOf(PRIORITIES, o.priority), labelOf(FORECAST_CATS, o.forecast_category),
        labelOf(DEAL_TYPES, o.deal_type), o.next_step, o.next_step_at, o.lost_reason ? lostLabel(o.lost_reason) : '', SOURCE_LABEL[o.source] || o.source, (o.created_at || '').slice(0, 10), (o.updated_at || '').slice(0, 10)]);
    });
    download('oportunidades-' + todayStr() + '.csv', rows);
  }
  function exportCompanies() {
    var rows = [['Cuenta', 'Dominio', 'Industria', 'Empleados', 'Facturación', 'País', 'Ciudad', 'Teléfono', 'LinkedIn', 'Responsable', 'Contactos', 'Oportunidades', 'Señales']];
    state.companies.forEach(function (c) { rows.push([c.name, c.domain, c.industry, c.employee_count, c.annual_revenue, c.country, c.city, c.phone, c.linkedin_url, c.owner_name, c.people_count, c.deal_count, c.signal_count]); });
    download('cuentas-' + todayStr() + '.csv', rows);
  }

  // ─── Ficha de la oportunidad (panel lateral) ─────────────────────────────
  async function openRecord(id) {
    var o = oppById(id);
    if (!o) {
      var r = await sb().from('crm_opportunities').select(oppSelect()).eq('id', id).maybeSingle();
      if (r.error || !r.data) { toast('No encontramos esa oportunidad.', 'error'); return; }
      o = r.data; state.opps.unshift(o);
    }
    state.record = { id: id, loading: true, activities: null, history: null, tasks: null, timeline: [], v: 0, kind: 'note' };
    state.modal = null;
    render();
    loadRecord(id);
  }

  async function loadRecord(id) {
    var o = oppById(id);
    var rec = state.record;
    if (!o || !rec || rec.id !== id) return;
    var client = sb();
    var mem = o.member_id && o.contact ? o.member_id : null;
    var res = await Promise.all([
      state.pro ? client.from('crm_activities').select('id, user_id, kind, subject, body, outcome, duration_min, occurred_at, author_name').eq('opportunity_id', id).order('occurred_at', { ascending: false }).limit(200) : Promise.resolve({ data: [] }),
      client.from('crm_opportunity_history').select('id, from_stage_name, to_stage_name, to_stage_kind, changed_by, lost_reason, note, created_at').eq('opportunity_id', id).order('created_at', { ascending: false }).limit(100),
      client.from('crm_tasks').select(taskSelect()).eq('opportunity_id', id).order('due_at', { ascending: true, nullsFirst: false }).limit(100),
      mem ? client.from('inbox_messages').select('id, member_id, channel, direction, body, sent_at').eq('member_id', mem).order('sent_at', { ascending: false }).limit(40) : Promise.resolve({ data: [] }),
      mem ? client.from('coach_meetings').select('id, status, started_at, ended_at, score_total, resumen:final_report->resumen_corto, siguiente:final_report->siguiente_paso').eq('prospect_id', mem).order('started_at', { ascending: false }).limit(20) : Promise.resolve({ data: [] }),
    ]);
    if (!state.record || state.record.id !== id) return;
    rec.loading = false;
    rec.activities = (res[0] && res[0].data) || [];
    rec.history = (res[1] && res[1].data) || [];
    rec.tasks = (res[2] && res[2].data) || [];
    rec.messages = (res[3] && res[3].data) || [];
    rec.meetings = (res[4] && res[4].data) || [];
    rec.v++;
    render();
  }

  function recordTimeline(rec, o) {
    var items = [];
    (rec.activities || []).forEach(function (a) {
      var k = ACTIVITY_KINDS.find(function (x) { return x.key === a.kind; }) || ACTIVITY_KINDS[0];
      items.push({ at: a.occurred_at, kind: 'act', icon: k.icon, id: a.id, mine: a.user_id === state.me.id,
        title: k.label + (a.subject ? ': ' + a.subject : '') + (a.outcome ? ' · ' + (OUTCOMES[a.outcome] || a.outcome) : '') + (a.duration_min ? ' · ' + a.duration_min + ' min' : ''),
        body: a.body || '', by: a.author_name || '' });
    });
    (rec.history || []).forEach(function (h) {
      items.push({ at: h.created_at, kind: h.to_stage_kind === 'won' ? 'won' : h.to_stage_kind === 'lost' ? 'lost' : 'deal', icon: '▲',
        title: h.from_stage_name ? h.from_stage_name + ' → ' + h.to_stage_name : 'Creada en ' + (h.to_stage_name || ''),
        body: [h.lost_reason ? 'Motivo: ' + lostLabel(h.lost_reason) : '', h.note || ''].filter(Boolean).join(' · '), by: CHANGED_BY[h.changed_by] || h.changed_by });
    });
    (rec.messages || []).forEach(function (m) {
      items.push({ at: m.sent_at, kind: m.direction === 'in' ? 'in' : 'out', icon: m.direction === 'in' ? '↘' : '↗',
        title: (m.direction === 'in' ? 'Respuesta por ' : 'Mensaje por ') + (CHANNEL_LABEL[m.channel] || m.channel), body: m.body || '', conv: 'm:' + m.member_id, notr: true });
    });
    (rec.meetings || []).forEach(function (m) {
      var sum = Array.isArray(m.resumen) ? m.resumen.join(' ') : (typeof m.resumen === 'string' ? m.resumen : '');
      var next = m.siguiente && typeof m.siguiente === 'object' ? m.siguiente.accion : '';
      items.push({ at: m.ended_at || m.started_at, kind: 'meeting', icon: '●', title: 'Reunión en el AI Sales Coach' + (m.score_total != null && m.status === 'closed' ? ' · puntaje ' + m.score_total : ''),
        body: [sum, next ? 'Siguiente paso: ' + next : ''].filter(Boolean).join('\n'), notr: true });
    });
    (rec.tasks || []).forEach(function (t) {
      if (t.done_at) items.push({ at: t.done_at, kind: 'task', icon: '☑', title: 'Tarea hecha: ' + t.title, body: '' });
    });
    items.sort(function (a, b) { return String(b.at || '').localeCompare(String(a.at || '')); });
    return items;
  }

  async function logActivity(form) {
    var rec = state.record;
    if (!rec) return;
    var f = formData(form);
    var body = (f.body || '').trim(), subject = (f.subject || '').trim();
    if (!body && !subject) { toast('Escribe qué pasó.', 'error'); return; }
    var at = f.occurred_at ? new Date(f.occurred_at) : new Date();
    var row = { user_id: state.me.id, opportunity_id: rec.id, kind: f.kind || 'note', subject: subject || null, body: body || null,
      outcome: f.outcome || null, duration_min: f.duration_min ? Math.max(0, Math.min(1440, Math.round(Number(f.duration_min) || 0))) : null,
      occurred_at: isNaN(at.getTime()) ? new Date().toISOString() : at.toISOString() };
    state.busy = true;
    var r = await sb().from('crm_activities').insert(row).select('id, user_id, kind, subject, body, outcome, duration_min, occurred_at, author_name').single();
    state.busy = false;
    if (r.error) { toast('No se pudo registrar: ' + errMsg(r.error), 'error'); render(); return; }
    rec.activities = [r.data].concat(rec.activities || []);
    var o = oppById(rec.id);
    if (o && (!o.last_activity_at || o.last_activity_at < r.data.occurred_at)) o.last_activity_at = r.data.occurred_at;
    rec.v++;
    rec.clear = true;
    toast('Actividad registrada', 'success');
    render();
  }

  async function saveNextStep(form, done) {
    var rec = state.record;
    var o = rec && oppById(rec.id);
    if (!o) return;
    var f = formData(form);
    if (done) {
      var prev = o.next_step;
      var ok = await updateOpp(o.id, { next_step: (f.next_step_new || '').trim() || null, next_step_at: f.next_step_at_new || null }, 'Próximo paso completado');
      if (ok && prev && state.pro) {
        var a = await sb().from('crm_activities').insert({ user_id: state.me.id, opportunity_id: o.id, kind: 'other', subject: 'Próximo paso completado', body: prev }).select('id, user_id, kind, subject, body, outcome, duration_min, occurred_at, author_name').single();
        if (!a.error && state.record) { state.record.activities = [a.data].concat(state.record.activities || []); state.record.v++; render(); }
      }
      return;
    }
    await updateOpp(o.id, { next_step: (f.next_step || '').trim() || null, next_step_at: f.next_step_at || null }, 'Próximo paso guardado');
  }

  // ─── Detalle de cuenta ───────────────────────────────────────────────────
  async function loadDetail(companyId) {
    state.company = companyId;
    var company = companyById(companyId);
    state.detail = { loading: true, company: company, people: [], opps: [], tasks: [], signals: [], timeline: [], more: false };
    render();
    var client = sb();
    try {
      if (!company) {
        var c = await client.from('crm_companies').select(COMPANY_SELECT).eq('id', companyId).maybeSingle();
        if (c.error || !c.data) throw c.error || new Error('La cuenta no existe o no tienes acceso.');
        company = c.data;
        state.detail.company = company;
      }
      var base = await Promise.all([
        client.from('prospect_list_members').select('id, list_id, name, first_name, last_name, title, email, phone, linkedin_url, contact_status, status_changed_at, created_at').eq('company_id', companyId).order('created_at', { ascending: false }).limit(200),
        client.from('crm_opportunities').select(oppSelect()).eq('company_id', companyId).order('created_at', { ascending: false }).limit(100),
        client.from('crm_tasks').select(taskSelect()).eq('company_id', companyId).order('due_at', { ascending: true, nullsFirst: false }).limit(200),
        client.from('radar_signals').select('id, headline, why_fit, detector_name, detector_kind, score, strength, signal_date, evidence, status, created_at, surfaced_at').eq('company_id', companyId).order('created_at', { ascending: false }).limit(30),
        state.pro ? client.from('crm_activities').select('id, kind, subject, body, outcome, occurred_at, author_name, opportunity_id').eq('company_id', companyId).order('occurred_at', { ascending: false }).limit(150) : Promise.resolve({ data: [] }),
      ]);
      var people = base[0].data || [];
      var opps = base[1].data || [];
      var tasks = base[2].data || [];
      var signals = (base[3].data || []).filter(function (s) { return s.surfaced_at || s.status !== 'new'; });
      var acts = (base[4] && base[4].data) || [];
      var ids = people.slice(0, 100).map(function (p) { return p.id; });
      var oppIds = opps.map(function (o) { return o.id; });
      var tl = await Promise.all([
        ids.length ? client.from('inbox_messages').select('id, member_id, channel, direction, body, status, sent_at').in('member_id', ids).order('sent_at', { ascending: false }).limit(150) : Promise.resolve({ data: [] }),
        ids.length ? client.from('campaign_enrollments').select('id, member_id, campaign_id, status, created_at, replied_at, replied_channel, campaign:campaigns(name)').in('member_id', ids).order('created_at', { ascending: false }).limit(100) : Promise.resolve({ data: [] }),
        ids.length ? client.from('campaign_events').select('id, member_id, campaign_id, channel, type, created_at').in('member_id', ids).in('type', ['connection_sent', 'connection_accepted', 'opted_out']).order('created_at', { ascending: false }).limit(100) : Promise.resolve({ data: [] }),
        ids.length ? client.from('coach_meetings').select('id, prospect_id, prospect_name, status, started_at, ended_at, score_total, outcome, resumen:final_report->resumen_corto, siguiente:final_report->siguiente_paso').in('prospect_id', ids).order('started_at', { ascending: false }).limit(50) : Promise.resolve({ data: [] }),
        oppIds.length ? client.from('crm_opportunity_history').select('id, opportunity_id, from_stage_name, to_stage_name, to_stage_kind, changed_by, lost_reason, note, created_at').in('opportunity_id', oppIds).order('created_at', { ascending: false }).limit(200) : Promise.resolve({ data: [] }),
      ]);
      if (state.company !== companyId) return;
      var byId = {};
      people.forEach(function (p) { byId[p.id] = p; });
      var oppName = {};
      opps.forEach(function (o) { oppName[o.id] = o.name; });
      var items = [];
      acts.forEach(function (a) {
        var k = ACTIVITY_KINDS.find(function (x) { return x.key === a.kind; }) || ACTIVITY_KINDS[0];
        items.push({ at: a.occurred_at, kind: 'act', icon: k.icon, title: k.label + (a.subject ? ': ' + a.subject : '') + (a.opportunity_id && oppName[a.opportunity_id] ? ' — «' + oppName[a.opportunity_id] + '»' : ''), body: [a.body, a.author_name ? 'Por: ' + a.author_name : ''].filter(Boolean).join('\n') });
      });
      (tl[0].data || []).forEach(function (m) {
        items.push({ at: m.sent_at, kind: m.direction === 'in' ? 'in' : 'out', icon: m.direction === 'in' ? '↘' : '↗',
          title: (m.direction === 'in' ? 'Respuesta de ' : 'Mensaje a ') + (personName(byId[m.member_id]) || 'contacto') + ' por ' + (CHANNEL_LABEL[m.channel] || m.channel),
          body: m.body || '', conv: m.member_id ? 'm:' + m.member_id : null, notr: true });
      });
      (tl[1].data || []).forEach(function (e) {
        var cname = e.campaign && e.campaign.name ? '«' + e.campaign.name + '»' : 'una campaña';
        items.push({ at: e.created_at, kind: 'campaign', icon: '◆', title: (personName(byId[e.member_id]) || 'Contacto') + ' entró a ' + cname, body: '' });
      });
      var EV = { connection_sent: 'Solicitud de conexión enviada en LinkedIn', connection_accepted: 'Aceptó la conexión en LinkedIn', opted_out: 'Pidió la baja' };
      (tl[2].data || []).forEach(function (e) {
        items.push({ at: e.created_at, kind: e.type === 'opted_out' ? 'warn' : 'campaign', icon: e.type === 'opted_out' ? '⦸' : '◆', title: (EV[e.type] || e.type) + ' — ' + (personName(byId[e.member_id]) || 'contacto'), body: '' });
      });
      (tl[3].data || []).forEach(function (m) {
        var sum = Array.isArray(m.resumen) ? m.resumen.join(' ') : (typeof m.resumen === 'string' ? m.resumen : '');
        var next = m.siguiente && typeof m.siguiente === 'object' ? m.siguiente.accion : '';
        items.push({ at: m.ended_at || m.started_at, kind: 'meeting', icon: '●', title: 'Reunión en el AI Sales Coach con ' + (m.prospect_name || personName(byId[m.prospect_id]) || 'el contacto') + (m.score_total != null && m.status === 'closed' ? ' · puntaje ' + m.score_total : ''),
          body: [sum, next ? 'Siguiente paso: ' + next : ''].filter(Boolean).join('\n'), notr: true });
      });
      signals.forEach(function (s) { items.push({ at: s.surfaced_at || s.created_at, kind: 'signal', icon: '◎', title: 'Señal del Radar: ' + (s.headline || ''), body: s.why_fit || '' }); });
      (tl[4].data || []).forEach(function (h) {
        var t = h.from_stage_name ? 'Oportunidad «' + (oppName[h.opportunity_id] || '') + '»: ' + h.from_stage_name + ' → ' + h.to_stage_name : 'Oportunidad creada: «' + (oppName[h.opportunity_id] || '') + '» en ' + (h.to_stage_name || '');
        items.push({ at: h.created_at, kind: h.to_stage_kind === 'won' ? 'won' : h.to_stage_kind === 'lost' ? 'lost' : 'deal', icon: '▲',
          title: t, body: [h.lost_reason ? 'Motivo: ' + lostLabel(h.lost_reason) : '', h.note || '', 'Por: ' + (CHANGED_BY[h.changed_by] || h.changed_by)].filter(Boolean).join(' · ') });
      });
      tasks.forEach(function (t) {
        items.push({ at: t.created_at, kind: 'task', icon: '☐', title: 'Tarea creada: ' + t.title, body: '' });
        if (t.done_at) items.push({ at: t.done_at, kind: 'task', icon: '☑', title: 'Tarea hecha: ' + t.title, body: '' });
      });
      items.sort(function (a, b) { return String(b.at || '').localeCompare(String(a.at || '')); });
      state.detail = { loading: false, company: company, people: people, opps: opps, tasks: tasks, signals: signals, timeline: items, limit: 60 };
      state.animate = true;
    } catch (e) {
      if (state.company !== companyId) return;
      state.detail = { loading: false, error: 'No pudimos cargar la cuenta: ' + errMsg(e), company: company, people: [], opps: [], tasks: [], signals: [], timeline: [] };
    }
    render();
  }

  async function logCompanyNote(form) {
    var f = formData(form);
    var body = (f.body || '').trim();
    if (!body || !state.company) { toast('Escribe la nota.', 'error'); return; }
    var r = await sb().from('crm_activities').insert({ user_id: state.me.id, company_id: state.company, kind: f.kind || 'note', body: body });
    if (r.error) { toast('No se pudo registrar: ' + errMsg(r.error), 'error'); return; }
    toast('Actividad registrada', 'success');
    loadDetail(state.company);
  }

  // ─── Render ──────────────────────────────────────────────────────────────
  var lastOverlay = '';
  function render() {
    var el = shell();
    if (!el) return;
    ensureStyle();
    if (state.missing) {
      el.innerHTML = '<div class="crm-wrap"><div class="empty"><div class="empty-title">El CRM todavía no está activado en el servidor</div>' +
        '<div class="empty-sub">Falta aplicar la migración <code>20261017100001_crm_accounts_opportunities</code>. Cuando esté aplicada, recarga esta página.</div></div></div>';
      return;
    }
    var anim = state.animate;
    state.animate = false;
    var html = '<div class="crm-wrap' + (anim ? ' crm-anim' : '') + '">' + headerHtml();
    if (state.error) html += '<div class="crm-error">' + esc(state.error) + ' <button type="button" class="btn btn-ghost btn-sm" data-act="reload">Reintentar</button></div>';
    if (state.partial && state.partial.length) html += '<div class="crm-warn">' + (state.partial.length > 1 ? 'No pudimos cargar tus cuentas ni tus tareas.' : state.partial[0] === 'cuentas' ? 'No pudimos cargar tus cuentas.' : 'No pudimos cargar tus tareas.') + ' <button type="button" class="btn btn-ghost btn-sm" data-act="reload">Reintentar</button></div>';
    if (state.loaded && !state.pro) html += '<div class="crm-warn">Las funciones nuevas del CRM (delegación, próximos pasos, actividades, cuotas) se activan cuando se aplique la migración <code>20261204163000_crm_pro</code>.</div>';
    if (!state.loaded && state.loading) html += '<div class="crm-loading">Cargando el CRM…</div>';
    else if (state.loaded) {
      if (state.tab === 'home') html += insights('home');
      else if (state.tab === 'opps') html += oppsHtml();
      else if (state.tab === 'accounts') html += state.company ? companyDetailHtml() : accountsHtml();
      else if (state.tab === 'contacts') html += contactsHtml();
      else if (state.tab === 'forecast') html += insights('forecast');
      else html += tasksHtml();
    }
    html += '</div>';
    el.innerHTML = html;
    paintOverlay();
  }

  /** Repinta la ficha y los modales solo si cambiaron, y conserva lo escrito (data-keep). */
  function paintOverlay() {
    var root = modalRoot();
    var next = (state.record ? recordHtml() : '') + modalHtml();
    if (next === lastOverlay) return;
    var kept = {};
    if (!(state.record && state.record.clear)) {
      Array.prototype.forEach.call(root.querySelectorAll('[data-keep]'), function (x) { if (x.name) kept[x.getAttribute('data-keep') + ':' + x.name] = x.value; });
    }
    if (state.record) state.record.clear = false;
    var scroller = root.querySelector('.crm-drawer-body');
    var top = scroller ? scroller.scrollTop : 0;
    root.innerHTML = next;
    lastOverlay = next;
    Array.prototype.forEach.call(root.querySelectorAll('[data-keep]'), function (x) {
      var k = x.getAttribute('data-keep') + ':' + x.name;
      if (x.name && kept[k] != null && kept[k] !== '') x.value = kept[k];
    });
    var sc2 = root.querySelector('.crm-drawer-body');
    if (sc2 && top) sc2.scrollTop = top;
    if (state.modal && !state.modal.focused) {
      state.modal.focused = true;
      var focus = root.querySelector('.crm-modal [data-autofocus]') || root.querySelector('.crm-modal select, .crm-modal input');
      if (focus) { try { focus.focus(); } catch (e) { /* nada */ } }
    } else if (state.record && !state.record.focused) {
      state.record.focused = true;
      var d = root.querySelector('.crm-drawer');
      if (d) { try { d.focus(); } catch (e) { /* nada */ } }
    }
  }

  function insights(view) {
    if (!global.CRMInsights || !M()) return '<div class="crm-loading">Cargando el tablero…</div>';
    return view === 'home' ? global.CRMInsights.home(ctx()) : global.CRMInsights.forecast(ctx());
  }
  /** Lo que js/crm-insights.js necesita para pintar (sin tocar el estado). */
  function ctx() {
    return {
      state: state, esc: esc, money: money, fmtDate: fmtDate, relTime: relTime, todayStr: todayStr, pill: pill, prioPill: prioPill,
      stageById: stageById, ownerId: ownerId, ownerLabel: ownerLabel, personById: personById, hasTeam: hasTeam, avatar: avatar,
      lostLabel: lostLabel, labelOf: labelOf, FORECAST_CATS: FORECAST_CATS, quotaFor: quotaFor, scopedOpps: scopedOpps,
      myOpenTasks: myOpenTasks, personName: personName, peopleOptions: peopleOptions, CURRENCIES: CURRENCIES,
      mapToMine: mapToMine, canWrite: canWrite,
    };
  }
  /** Copias de las oportunidades con la etapa equivalente de MI pipeline (para embudo y conversión). */
  function mapToMine(list) {
    return list.map(function (o) {
      var own = stageById(o.stage_id);
      if (!own || own.user_id === state.me.id || !o.user_id || o.user_id === state.me.id) return o;
      var eq = equivIn(own, state.stages);
      return eq ? Object.assign({}, o, { stage_id: eq.id }) : o;
    });
  }
  /** Oportunidades dentro del filtro de responsable (para el Resumen y el Pronóstico). */
  function scopedOpps() { return state.opps.filter(ownerFilterOk); }

  function headerHtml() {
    var openN = state.opps.filter(function (o) { return stageKind(o) === 'open' && ownerFilterOk(o); }).length;
    var tabs = [['home', 'Resumen', 0], ['opps', 'Oportunidades', openN], ['accounts', 'Cuentas', state.companies.length],
      ['contacts', 'Contactos', 0], ['tasks', 'Tareas', dueTodayOrLate()], ['forecast', 'Pronóstico', 0]];
    var h = '<div class="crm-head"><div class="crm-tabs" role="tablist" aria-label="Vistas del CRM">';
    tabs.forEach(function (t) {
      var on = state.tab === t[0];
      h += '<button type="button" role="tab" aria-selected="' + on + '" class="crm-tab' + (on ? ' on' : '') + '" data-tab="' + t[0] + '">' + esc(t[1]) +
        (state.loaded && t[2] ? ' <span class="crm-tab-n">' + esc(t[2]) + '</span>' : '') + '</button>';
    });
    h += '</div><div class="crm-actions">';
    if ((hasTeam() || state.isManager) && ['home', 'opps', 'forecast'].indexOf(state.tab) >= 0) {
      h += '<select class="crm-input crm-select crm-select-sm" data-field="owner" aria-label="Responsable"><option value="">Todo el equipo</option><option value="me"' + (state.owner === 'me' ? ' selected' : '') + '>Mis oportunidades</option>' +
        state.people.filter(function (p) { return !p.is_me; }).map(function (p) { return '<option value="' + esc(p.user_id) + '"' + (state.owner === p.user_id ? ' selected' : '') + '>' + esc(p.full_name) + '</option>'; }).join('') + '</select>';
    }
    if (state.tab === 'opps') {
      h += '<div class="crm-seg" role="group" aria-label="Vista"><button type="button" class="' + (state.oppView === 'kanban' ? 'on' : '') + '" data-oppview="kanban" aria-pressed="' + (state.oppView === 'kanban') + '">Tablero</button>' +
        '<button type="button" class="' + (state.oppView === 'table' ? 'on' : '') + '" data-oppview="table" aria-pressed="' + (state.oppView === 'table') + '">Tabla</button></div>' +
        (state.native.providers.length ? '<button type="button" class="btn btn-ghost btn-sm" data-act="native">Sincronización</button>' : '') +
        '<button type="button" class="btn btn-ghost btn-sm" data-act="import">Importar</button>' +
        '<button type="button" class="btn btn-ghost btn-sm" data-act="export-opps">Exportar CSV</button>' +
        '<button type="button" class="btn btn-ghost btn-sm" data-act="stages">Configurar etapas</button>' +
        '<button type="button" class="btn btn-primary btn-sm" data-act="new-opp">Nueva oportunidad</button>';
    } else if (state.tab === 'accounts') {
      h += '<button type="button" class="btn btn-ghost btn-sm" data-act="import">Importar</button><button type="button" class="btn btn-ghost btn-sm" data-act="export-companies">Exportar CSV</button><button type="button" class="btn btn-primary btn-sm" data-act="new-company">Nueva cuenta</button>';
    } else if (state.tab === 'contacts') {
      h += '<button type="button" class="btn btn-ghost btn-sm" data-act="import">Importar</button><button type="button" class="btn btn-primary btn-sm" data-act="new-contact">Nuevo contacto</button>';
    } else if (state.tab === 'tasks') {
      h += '<button type="button" class="btn btn-primary btn-sm" data-act="new-task">Nueva tarea</button>';
    } else if (state.tab === 'forecast') {
      h += state.pro ? '<button type="button" class="btn btn-ghost btn-sm" data-act="quota">Fijar cuota</button>' : '';
    } else {
      h += '<button type="button" class="btn btn-primary btn-sm" data-act="new-opp">Nueva oportunidad</button>';
    }
    return h + '</div></div>';
  }

  // ── Oportunidades ──
  function suggestionsHtml() {
    if (!state.suggestions.length) return '';
    var n = state.suggestions.length;
    var h = '<section class="crm-suggest"><button type="button" class="crm-suggest-h" data-act="toggle-suggest" aria-expanded="' + state.suggestOpen + '">' +
      '<span class="crm-suggest-dot" aria-hidden="true"></span><span><b>' + (n === 1 ? '1 contacto respondió o agendó reunión' : n + ' contactos respondieron o agendaron reunión') + '</b> ' + (n === 1 ? 'y no tiene oportunidad.' : 'y no tienen oportunidad.') + '</span>' +
      '<span class="crm-suggest-cta">' + (state.suggestOpen ? 'Ocultar' : 'Revisar') + '</span></button>';
    if (state.suggestOpen) {
      h += '<p class="crm-muted crm-suggest-note">Tú decides cuáles son interés real: Predictable no adivina si una respuesta es positiva.</p><ul class="crm-suggest-list">';
      state.suggestions.slice(0, 50).forEach(function (m) {
        var meta = SUGGEST_STATUS[m.contact_status] || SUGGEST_STATUS.respondio;
        h += '<li><div class="crm-suggest-who"><b class="notranslate">' + esc(personName(m) || 'Contacto sin nombre') + '</b><span class="crm-muted notranslate">' + esc([m.title, m.company].filter(Boolean).join(' · ')) + '</span></div>' +
          pill(meta.label, meta.tone) + (m.status_changed_at ? '<span class="crm-muted crm-nowrap">' + esc(relTime(m.status_changed_at)) + '</span>' : '') +
          '<div class="crm-row-actions"><button type="button" class="btn btn-ghost btn-sm" data-act="conv" data-member="' + esc(m.id) + '">Ver conversación</button>' +
          '<button type="button" class="btn btn-primary btn-sm" data-act="suggest-create" data-member="' + esc(m.id) + '">Crear oportunidad</button>' +
          '<button type="button" class="btn btn-ghost btn-sm" data-act="suggest-dismiss" data-member="' + esc(m.id) + '" aria-label="Descartar sugerencia">Descartar</button></div></li>';
      });
      h += '</ul>';
      if (state.suggestions.length > 50) h += '<p class="crm-muted">Mostrando 50 de ' + state.suggestions.length + '.</p>';
    }
    return h + '</section>';
  }

  function filteredOpps(forTable) {
    var q = state.q.trim().toLowerCase();
    var today = todayStr();
    var monthEnd = (function () { var d = new Date(); return new Date(d.getFullYear(), d.getMonth() + 1, 0); })();
    var me = monthEnd.getFullYear() + '-' + String(monthEnd.getMonth() + 1).padStart(2, '0') + '-' + String(monthEnd.getDate()).padStart(2, '0');
    var nm = (function () { var d = new Date(); var e = new Date(d.getFullYear(), d.getMonth() + 2, 0); return e.getFullYear() + '-' + String(e.getMonth() + 1).padStart(2, '0') + '-' + String(e.getDate()).padStart(2, '0'); })();
    var list = state.opps.filter(function (o) {
      var st = stageById(o.stage_id);
      if (!ownerFilterOk(o)) return false;
      if ((forTable || state.oppView === 'table') && state.oppFilter !== 'all' && (!st || st.kind !== state.oppFilter)) return false;
      if (state.fPriority && (o.priority || 'medium') !== state.fPriority) return false;
      if (state.fStage && st && (forTable || state.oppView === 'table')) {
        var eq = equivIn(stageById(state.fStage), oppStages(o));
        if (!eq || eq.id !== o.stage_id) return false;
      }
      if (state.fClosing) {
        var cd = o.close_date || '';
        if (state.fClosing === 'overdue' && !(cd && cd < today && (!st || st.kind === 'open'))) return false;
        if (state.fClosing === 'this_month' && !(cd && cd >= today.slice(0, 8) + '01' && cd <= me)) return false;
        if (state.fClosing === 'next_month' && !(cd && cd > me && cd <= nm)) return false;
        if (state.fClosing === 'no_date' && cd) return false;
        if (state.fClosing === 'step_overdue' && !(o.next_step_at && o.next_step_at < today && (!st || st.kind === 'open'))) return false;
        if (state.fClosing === 'no_step' && (o.next_step || o.next_step_at || (st && st.kind !== 'open'))) return false;
      }
      if (!q) return true;
      return [o.name, o.company && o.company.name, o.company && o.company.domain, personName(o.contact), ownerLabel(o), o.next_step].some(function (v) { return v && String(v).toLowerCase().indexOf(q) !== -1; });
    });
    if (forTable || state.oppView === 'table') {
      var k = state.sort.key, dir = state.sort.dir;
      list.sort(function (a, b) {
        var va, vb;
        if (k === 'amount') { va = Number(a.amount) || 0; vb = Number(b.amount) || 0; }
        else if (k === 'stage') { va = (stageById(a.stage_id) || {}).position || 0; vb = (stageById(b.stage_id) || {}).position || 0; }
        else if (k === 'owner') { va = ownerLabel(a); vb = ownerLabel(b); }
        else if (k === 'company') { va = a.company ? a.company.name : ''; vb = b.company ? b.company.name : ''; }
        else { va = a[k] || ''; vb = b[k] || ''; }
        return (va > vb ? 1 : va < vb ? -1 : 0) * dir;
      });
    }
    return list;
  }

  function oppsHtml() {
    var h = suggestionsHtml();
    h += '<div class="crm-toolbar"><input type="search" class="crm-input crm-search" data-field="q" placeholder="Buscar oportunidad, cuenta, contacto, responsable o próximo paso" value="' + esc(state.q) + '" aria-label="Buscar oportunidades">';
    if (state.oppView === 'table') {
      h += '<select class="crm-input crm-select" data-field="oppFilter" aria-label="Estado">' +
        [['open', 'En curso'], ['won', 'Ganadas'], ['lost', 'Perdidas'], ['all', 'Todas']].map(function (o) { return '<option value="' + o[0] + '"' + (state.oppFilter === o[0] ? ' selected' : '') + '>' + o[1] + '</option>'; }).join('') + '</select>' +
        '<select class="crm-input crm-select" data-field="fStage" aria-label="Etapa"><option value="">Todas las etapas</option>' + state.stages.map(function (s) { return '<option value="' + esc(s.id) + '"' + (state.fStage === s.id ? ' selected' : '') + '>' + esc(s.name) + '</option>'; }).join('') + '</select>';
    }
    h += '<select class="crm-input crm-select" data-field="fClosing" aria-label="Fechas"><option value="">Cualquier fecha</option>' +
      [['this_month', 'Cierran este mes'], ['next_month', 'Cierran el mes que viene'], ['overdue', 'Cierre vencido'], ['no_date', 'Sin fecha de cierre'], ['step_overdue', 'Próximo paso vencido'], ['no_step', 'Sin próximo paso']]
        .map(function (o) { return '<option value="' + o[0] + '"' + (state.fClosing === o[0] ? ' selected' : '') + '>' + o[1] + '</option>'; }).join('') + '</select>';
    if (state.pro) h += '<select class="crm-input crm-select" data-field="fPriority" aria-label="Prioridad"><option value="">Cualquier prioridad</option>' + PRIORITIES.slice().reverse().map(function (p) { return '<option value="' + p.key + '"' + (state.fPriority === p.key ? ' selected' : '') + '>Prioridad ' + esc(p.label.toLowerCase()) + '</option>'; }).join('') + '</select>';
    h += '</div>';
    if (state.oppsCapped) h += '<p class="crm-muted">Mostrando las ' + MAX_ROWS + ' oportunidades modificadas más recientemente.</p>';
    if (!state.opps.length) {
      return h + '<div class="empty"><div class="empty-title">Todavía no tienes oportunidades</div>' +
        '<div class="empty-sub">Crea una cuando un contacto muestre interés real, o trae tu pipeline actual desde un CSV (HubSpot, Salesforce, Pipedrive o una hoja de cálculo).</div>' +
        '<div class="crm-row-actions" style="justify-content:center;margin:8px 0 0"><button type="button" class="btn btn-ghost btn-sm" data-act="import">Importar CSV</button><button type="button" class="btn btn-primary btn-sm" data-act="new-opp">Nueva oportunidad</button></div></div>';
    }
    return h + (state.oppView === 'kanban' ? kanbanHtml() : oppTableHtml());
  }

  function kanbanHtml() {
    var list = filteredOpps();
    var cols = state.stages.map(function (st) { return { st: st, cards: [] }; });
    list.forEach(function (o) {
      var own = stageById(o.stage_id);
      var eq = own && own.user_id === state.me.id ? own : equivIn(own, state.stages);
      for (var i = 0; i < cols.length; i++) if (eq && cols[i].st.id === eq.id) { cols[i].cards.push(o); return; }
    });
    var h = '<div class="crm-board" role="list" aria-label="Pipeline de oportunidades">';
    cols.forEach(function (c) {
      var st = c.st, cards = c.cards;
      var tot = totals(cards);
      var weighted = '';
      if (st.kind === 'open' && M()) {
        var by = {};
        cards.forEach(function (o) { if (o.amount != null) by[o.currency || 'USD'] = (by[o.currency || 'USD'] || 0) + Number(o.amount) * M().probability(o, state.allStages) / 100; });
        var w = Object.keys(by).sort().map(function (k) { return money(by[k], k, true); });
        if (w.length) weighted = '<div class="crm-col-w">Ponderado ' + esc(w.join(' · ')) + '</div>';
      }
      h += '<section class="crm-col crm-col-' + esc(st.kind) + '" role="listitem" data-drop="' + esc(st.id) + '" aria-label="' + esc(st.name) + '">' +
        '<header class="crm-col-h"><div class="crm-col-t"><span>' + esc(st.name) + '</span><span class="crm-col-n">' + cards.length + '</span></div>' +
        '<div class="crm-col-sub">' + (tot.length ? esc(tot.join(' · ')) : '<span class="crm-muted">Sin montos</span>') + (st.kind === 'open' ? ' <span class="crm-muted">· ' + esc(st.probability) + ' %</span>' : '') + '</div>' + weighted + '</header>' +
        '<div class="crm-col-body">';
      cards.slice(0, 200).forEach(function (o) { h += cardHtml(o); });
      if (cards.length > 200) h += '<p class="crm-muted">+' + (cards.length - 200) + ' más: usa la tabla o la búsqueda.</p>';
      if (!cards.length) h += '<div class="crm-col-empty">Arrastra aquí</div>';
      h += '</div></section>';
    });
    return h + '</div>';
  }

  function cardHtml(o) {
    var st = stageById(o.stage_id) || {};
    var today = todayStr();
    var overdue = st.kind === 'open' && o.close_date && o.close_date < today;
    var stepLate = st.kind === 'open' && o.next_step_at && o.next_step_at < today;
    var idle = M() && st.kind === 'open' ? M().idleDays(o) : null;
    var opts = oppStages(o).map(function (s) { return '<option value="' + esc(s.id) + '"' + (s.id === o.stage_id ? ' selected' : '') + '>' + esc(s.name) + '</option>'; }).join('');
    var owner = ownerLabel(o);
    return '<article class="crm-card' + (o.priority === 'high' ? ' crm-card-hot' : '') + '" draggable="' + (canWrite(o) ? 'true' : 'false') + '" data-drag="' + esc(o.id) + '">' +
      '<button type="button" class="crm-card-main" data-act="open-opp" data-id="' + esc(o.id) + '">' +
        '<span class="crm-card-top"><span class="crm-card-t">' + esc(o.name) + '</span>' + (owner && hasTeam() ? avatar(owner === 'Yo' ? (state.me.name || 'Yo') : owner, owner) : '') + '</span>' +
        (o.company ? '<span class="crm-card-co">' + esc(o.company.name) + '</span>' : '') +
        (o.amount != null ? '<span class="crm-card-amt">' + esc(money(o.amount, o.currency)) + '</span>' : '') +
        (o.next_step ? '<span class="crm-card-step' + (stepLate ? ' crm-late' : '') + '">→ ' + esc(o.next_step) + (o.next_step_at ? ' · ' + esc(fmtDate(o.next_step_at)) : '') + '</span>' :
          (st.kind === 'open' && state.pro ? '<span class="crm-card-step crm-card-nostep">Sin próximo paso</span>' : '')) +
        '<span class="crm-card-meta">' +
          (o.close_date ? '<span class="' + (overdue ? 'crm-late' : '') + '">' + (overdue ? 'Venció ' : 'Cierre ') + esc(fmtDate(o.close_date)) + '</span>' : '') +
          (o.priority === 'high' ? '<span class="crm-hot">Prioridad alta</span>' : '') +
          (idle != null && idle >= 14 ? '<span class="crm-idle">' + idle + ' días sin movimiento</span>' : '') +
          (st.kind === 'lost' && o.lost_reason ? '<span>' + esc(lostLabel(o.lost_reason)) + '</span>' : '') +
        '</span>' +
      '</button>' +
      (o.external_id && EXT_LABEL[o.external_source] ? '<div class="crm-card-ext">' + extBadge(o) + '</div>' : '') +
      (canWrite(o) ? '<label class="crm-move"><span class="crm-sr">Mover «' + esc(o.name) + '» a</span><select class="crm-move-sel" data-move="' + esc(o.id) + '" aria-label="Mover a otra etapa">' + opts + '</select></label>' : '') +
    '</article>';
  }

  function sortTh(key, label, cls) {
    var on = state.sort.key === key;
    return '<th' + (cls ? ' class="' + cls + '"' : '') + ' aria-sort="' + (on ? (state.sort.dir > 0 ? 'ascending' : 'descending') : 'none') + '"><button type="button" class="crm-sort" data-sort="' + key + '">' + esc(label) + (on ? (state.sort.dir > 0 ? ' ↑' : ' ↓') : '') + '</button></th>';
  }

  function oppTableHtml() {
    var list = filteredOpps();
    if (!list.length) return '<div class="empty"><div class="empty-title">Nada con ese filtro</div><div class="empty-sub">Cambia el estado, las fechas o la búsqueda.</div></div>';
    var tot = totals(list);
    var sel = selectedIds();
    var h = '';
    if (sel.length) {
      h += '<div class="crm-bulk" role="region" aria-label="Acciones con la selección"><b>' + (sel.length === 1 ? '1 seleccionada' : sel.length + ' seleccionadas') + '</b>' +
        (state.pro ? '<label>Delegar a <select class="crm-input crm-select-sm" data-bulk="owner"><option value="">Elige…</option>' + peopleOptions(null) + '</select></label>' : '') +
        '<label>Mover a <select class="crm-input crm-select-sm" data-bulk="stage"><option value="">Elige…</option>' + state.stages.filter(function (s) { return s.kind !== 'lost'; }).map(function (s) { return '<option value="' + esc(s.id) + '">' + esc(s.name) + '</option>'; }).join('') + '</select></label>' +
        (state.pro ? '<label>Prioridad <select class="crm-input crm-select-sm" data-bulk="priority"><option value="">Elige…</option>' + PRIORITIES.map(function (p) { return '<option value="' + p.key + '">' + esc(p.label) + '</option>'; }).join('') + '</select></label>' : '') +
        '<button type="button" class="btn btn-ghost btn-sm crm-danger" data-act="bulk-delete">Eliminar</button><button type="button" class="btn btn-ghost btn-sm" data-act="bulk-clear">Quitar selección</button></div>';
    }
    var all = list.length && list.every(function (o) { return state.selected[o.id]; });
    h += '<div class="table-card crm-table-wrap"><table class="crm-table"><thead><tr><th class="crm-chk"><input type="checkbox" data-selall aria-label="Seleccionar todas"' + (all ? ' checked' : '') + '></th>' +
      sortTh('name', 'Oportunidad') + sortTh('company', 'Cuenta') + sortTh('stage', 'Etapa') + sortTh('amount', 'Monto', 'num') + '<th class="num">Prob.</th>' + sortTh('close_date', 'Cierre') +
      (state.pro ? sortTh('next_step_at', 'Próximo paso') : '') + sortTh('owner', 'Responsable') + sortTh('updated_at', 'Actualizada') + '</tr></thead><tbody>';
    var today = todayStr();
    list.forEach(function (o) {
      var st = stageById(o.stage_id) || {};
      var opts = oppStages(o).map(function (s) { return '<option value="' + esc(s.id) + '"' + (s.id === o.stage_id ? ' selected' : '') + '>' + esc(s.name) + '</option>'; }).join('');
      var prob = M() ? M().probability(o, state.allStages) : st.probability;
      h += '<tr' + (state.selected[o.id] ? ' class="crm-sel"' : '') + '><td class="crm-chk"><input type="checkbox" data-sel="' + esc(o.id) + '" aria-label="Seleccionar ' + esc(o.name) + '"' + (state.selected[o.id] ? ' checked' : '') + '></td>' +
        '<td><button type="button" class="crm-link" data-act="open-opp" data-id="' + esc(o.id) + '">' + esc(o.name) + '</button> ' + prioPill(o.priority) + (o.external_id ? ' ' + extBadge(o) : '') +
        (o.contact ? '<div class="crm-muted notranslate">' + esc(personName(o.contact)) + '</div>' : '') + '</td>' +
        '<td>' + (o.company ? '<button type="button" class="crm-link" data-act="open-company" data-id="' + esc(o.company.id) + '">' + esc(o.company.name) + '</button>' : '<span class="crm-muted">—</span>') + '</td>' +
        '<td>' + (canWrite(o) ? '<select class="crm-input crm-select crm-select-sm" data-move="' + esc(o.id) + '" aria-label="Etapa de ' + esc(o.name) + '">' + opts + '</select>' : stagePill(st)) +
        (st.kind === 'lost' && o.lost_reason ? '<div class="crm-muted">' + esc(lostLabel(o.lost_reason)) + '</div>' : '') + '</td>' +
        '<td class="num">' + esc(money(o.amount, o.currency)) + '</td><td class="num">' + esc(prob) + ' %</td>' +
        '<td' + (st.kind === 'open' && o.close_date && o.close_date < today ? ' class="crm-late"' : '') + '>' + esc(fmtDate(o.close_date)) + '</td>' +
        (state.pro ? '<td class="crm-step-cell' + (st.kind === 'open' && o.next_step_at && o.next_step_at < today ? ' crm-late' : '') + '">' + (o.next_step ? esc(o.next_step) : '') + (o.next_step_at ? '<div class="crm-muted">' + esc(fmtDate(o.next_step_at)) + '</div>' : '') + '</td>' : '') +
        '<td>' + esc(ownerLabel(o)) + '</td><td class="crm-muted">' + esc(relTime(o.updated_at)) + '</td></tr>';
    });
    h += '</tbody></table></div>';
    if (tot.length) h += '<p class="crm-muted crm-totals">Total: ' + esc(tot.join(' · ')) + ' <span>(cada moneda por separado, sin conversión)</span></p>';
    return h;
  }

  // ── Cuentas ──
  function accountsHtml() {
    var q = state.accQ.trim().toLowerCase();
    var list = state.companies.filter(function (c) {
      return !q || [c.name, c.domain, c.industry, c.country, c.owner_name].some(function (v) { return v && String(v).toLowerCase().indexOf(q) !== -1; });
    });
    var h = '<div class="crm-toolbar"><input type="search" class="crm-input crm-search" data-field="accQ" placeholder="Buscar por nombre, dominio, industria, país o responsable" value="' + esc(state.accQ) + '" aria-label="Buscar cuentas"></div>';
    if (state.companiesCapped) h += '<p class="crm-muted">Mostrando las ' + MAX_ROWS + ' cuentas modificadas más recientemente.</p>';
    if (!state.companies.length) {
      return h + '<div class="empty"><div class="empty-title">Todavía no hay cuentas</div>' +
        '<div class="empty-sub">Cada contacto que guardes en Listas con el dominio de su empresa crea su cuenta solo, y las señales del Radar que guardes también. Puedes crear una a mano o importar un CSV.</div>' +
        '<div class="crm-row-actions" style="justify-content:center;margin:8px 0 0"><button type="button" class="btn btn-ghost btn-sm" data-act="import">Importar CSV</button><button type="button" class="btn btn-primary btn-sm" data-act="new-company">Nueva cuenta</button></div></div>';
    }
    if (!list.length) return h + '<div class="empty"><div class="empty-title">Ninguna cuenta coincide</div></div>';
    var openByCo = {};
    state.opps.forEach(function (o) {
      if (!o.company_id || stageKind(o) !== 'open') return;
      var x = openByCo[o.company_id] || (openByCo[o.company_id] = { n: 0, list: [] });
      x.n++; x.list.push(o);
    });
    h += '<div class="table-card crm-table-wrap"><table class="crm-table"><thead><tr><th>Cuenta</th><th>Industria</th><th>Empleados</th><th>País</th><th class="num">Contactos</th><th class="num">Oport. abiertas</th><th class="num">Pipeline abierto</th><th class="num">Señales</th></tr></thead><tbody>';
    list.slice(0, 500).forEach(function (c) {
      var x = openByCo[c.id];
      h += '<tr><td><button type="button" class="crm-link crm-co" data-act="open-company" data-id="' + esc(c.id) + '">' + logoHtml(c) + '<span><b>' + esc(c.name) + '</b>' +
        (c.domain ? '<span class="crm-muted crm-block">' + esc(c.domain) + '</span>' : '') + '</span></button></td>' +
        '<td>' + esc(c.industry || '') + '</td><td>' + esc(c.employee_count || '') + '</td><td>' + esc(c.country || '') + '</td>' +
        '<td class="num">' + esc(c.people_count == null ? '—' : c.people_count) + '</td><td class="num">' + esc(x ? x.n : 0) + '</td><td class="num">' + esc(x ? totals(x.list).join(' · ') : '') + '</td><td class="num">' + esc(c.signal_count == null ? '—' : c.signal_count) + '</td></tr>';
    });
    h += '</tbody></table></div>';
    if (list.length > 500) h += '<p class="crm-muted">Mostrando 500 de ' + list.length + ': afina la búsqueda.</p>';
    return h;
  }

  function logoHtml(c) {
    var initial = esc((c.name || '?').trim().charAt(0).toUpperCase());
    if (c.logo_url && /^https:\/\//i.test(c.logo_url)) {
      return '<span class="crm-logo"><img src="' + esc(safeUrl(c.logo_url)) + '" alt="" loading="lazy" referrerpolicy="no-referrer" data-fallback="' + initial + '"></span>';
    }
    return '<span class="crm-logo" aria-hidden="true">' + initial + '</span>';
  }

  function timelineHtml(items, limit) {
    return '<ol class="crm-timeline">' + items.slice(0, limit || 60).map(function (it) {
      return '<li class="crm-tl-' + esc(it.kind) + '"><span class="crm-tl-ic" aria-hidden="true">' + esc(it.icon) + '</span><div class="crm-tl-body"><div class="crm-tl-t">' + esc(it.title) + '</div>' +
        (it.body ? '<div class="crm-tl-b' + (it.notr ? ' notranslate' : '') + '">' + esc(String(it.body).slice(0, 800)) + '</div>' : '') +
        '<div class="crm-muted">' + esc(fmtDateTime(it.at)) + (it.by ? ' · ' + esc(it.by) : '') +
        (it.conv ? ' · <button type="button" class="crm-link" data-act="conv-key" data-key="' + esc(it.conv) + '">Abrir en la Bandeja</button>' : '') +
        (it.kind === 'act' && it.mine ? ' · <button type="button" class="crm-link crm-danger" data-act="del-activity" data-id="' + esc(it.id) + '">Eliminar</button>' : '') + '</div></div></li>';
    }).join('') + '</ol>';
  }

  function companyDetailHtml() {
    var d = state.detail || {};
    var c = d.company || companyById(state.company) || { name: '' };
    var mineCo = !c.user_id || c.user_id === state.me.id;
    var h = '<div class="crm-detail"><button type="button" class="btn btn-ghost btn-sm crm-back" data-act="back">← Cuentas</button>';
    h += '<header class="crm-detail-h">' + logoHtml(c) + '<div class="crm-detail-ttl"><h2>' + esc(c.name) + '</h2>' +
      '<div class="crm-chips">' +
      (c.domain ? '<a href="https://' + esc(c.domain) + '" target="_blank" rel="noopener">' + esc(c.domain) + '</a>' : '') +
      (c.industry ? '<span>' + esc(c.industry) + '</span>' : '') +
      (c.employee_count ? '<span>' + esc(c.employee_count) + ' empleados</span>' : '') +
      ([c.city, c.country].filter(Boolean).length ? '<span>' + esc([c.city, c.country].filter(Boolean).join(', ')) + '</span>' : '') +
      (c.owner_name ? '<span>Responsable: ' + esc(c.owner_name) + '</span>' : '') +
      '</div></div><div class="crm-detail-actions">' +
      (mineCo ? '<button type="button" class="btn btn-ghost btn-sm" data-act="edit-company" data-id="' + esc(c.id) + '">Editar</button>' : '') +
      (mineCo ? '<button type="button" class="btn btn-ghost btn-sm" data-act="new-task" data-company="' + esc(c.id) + '">Nueva tarea</button>' : '') +
      (mineCo ? '<button type="button" class="btn btn-primary btn-sm" data-act="new-opp" data-company="' + esc(c.id) + '">Nueva oportunidad</button>' : '') + '</div></header>';
    if (d.error) return h + '<div class="crm-error">' + esc(d.error) + '</div></div>';
    if (d.loading) return h + '<div class="crm-loading">Cargando la cuenta…</div></div>';

    var open = d.opps.filter(function (o) { return stageKind(o) === 'open'; });
    var won = d.opps.filter(function (o) { return stageKind(o) === 'won'; });
    h += '<div class="crm-kpis crm-kpis-sm">' +
      kpiMini('Oportunidades abiertas', String(open.length), totals(open).join(' · ')) +
      kpiMini('Ganado', String(won.length), totals(won).join(' · ')) +
      kpiMini('Personas', String(d.people.length), '') +
      kpiMini('Última actividad', d.timeline[0] ? relTime(d.timeline[0].at) : '—', '') + '</div>';

    h += '<div class="crm-detail-grid"><div class="crm-detail-main">';
    h += '<section class="crm-panel"><h3>Oportunidades <span class="crm-muted">' + d.opps.length + '</span></h3>';
    if (!d.opps.length) h += '<p class="crm-muted">Sin oportunidades todavía.</p>';
    else {
      h += '<ul class="crm-mini">';
      d.opps.forEach(function (o) {
        h += '<li><button type="button" class="crm-link" data-act="open-opp" data-id="' + esc(o.id) + '">' + esc(o.name) + '</button>' + stagePill(stageById(o.stage_id)) +
          (o.amount != null ? '<span class="crm-nowrap">' + esc(money(o.amount, o.currency)) + '</span>' : '') +
          (o.next_step ? '<span class="crm-muted">→ ' + esc(o.next_step) + '</span>' : '') + '</li>';
      });
      h += '</ul>';
    }
    h += '</section>';
    h += '<section class="crm-panel"><h3>Personas <span class="crm-muted">' + d.people.length + '</span></h3>';
    if (!d.people.length) h += '<p class="crm-muted">Ningún contacto de tus listas está enlazado a esta cuenta. Se enlazan solos por el dominio de su empresa.</p>';
    else {
      h += '<ul class="crm-mini">';
      d.people.forEach(function (p) {
        h += '<li><div class="crm-grow"><b class="notranslate">' + esc(personName(p) || 'Sin nombre') + '</b><span class="crm-muted crm-block notranslate">' + esc(p.title || '') + '</span></div>' +
          pill(CONTACT_STATUS_LABEL[p.contact_status] || p.contact_status || 'No contactado', p.contact_status === 'respondio' || p.contact_status === 'reunion_agendada' || p.contact_status === 'reunion_tomada' ? 'jade' : 'gray') +
          '<button type="button" class="btn btn-ghost btn-sm" data-act="conv" data-member="' + esc(p.id) + '">Conversación</button>' +
          '<button type="button" class="btn btn-ghost btn-sm" data-act="new-opp" data-company="' + esc(c.id) + '" data-member="' + esc(p.id) + '">Oportunidad</button></li>';
      });
      h += '</ul>';
    }
    h += '</section>';
    h += '<section class="crm-panel"><h3>Actividad</h3>';
    if (state.pro) {
      h += '<form class="crm-quicklog" data-form="company-note"><select class="crm-input crm-select-sm" name="kind" data-keep="co" aria-label="Tipo">' + ACTIVITY_KINDS.map(function (k) { return '<option value="' + k.key + '">' + esc(k.label) + '</option>'; }).join('') + '</select>' +
        '<input class="crm-input" name="body" data-keep="co" maxlength="8000" placeholder="Registra una nota, llamada o reunión con esta cuenta"><button type="submit" class="btn btn-ghost btn-sm">Registrar</button></form>';
    }
    if (!d.timeline.length) h += '<p class="crm-muted">Sin actividad todavía. Aquí aparecen tus notas, los mensajes de la Bandeja, las campañas, las reuniones del AI Sales Coach, las señales del Radar, los cambios de etapa y las tareas de esta cuenta.</p>';
    else {
      h += timelineHtml(d.timeline, d.limit);
      if (d.timeline.length > (d.limit || 60)) h += '<button type="button" class="btn btn-ghost btn-sm" data-act="more-tl">Ver más actividad</button>';
    }
    h += '</section></div><aside class="crm-detail-side">';
    var openT = d.tasks.filter(function (t) { return !t.done_at; });
    h += '<section class="crm-panel"><h3>Tareas abiertas <span class="crm-muted">' + openT.length + '</span></h3>';
    h += openT.length ? '<ul class="crm-tasks">' + openT.map(taskLi).join('') + '</ul>' : '<p class="crm-muted">Sin tareas pendientes.</p>';
    h += '</section>';
    var rows = [['Sitio web', c.website], ['Industria', c.industry], ['Empleados', c.employee_count], ['Facturación', c.annual_revenue], ['Fundada', c.founded_year],
      ['Ubicación', [c.city, c.state, c.country].filter(Boolean).join(', ')], ['Teléfono', c.phone], ['LinkedIn', c.linkedin_url]].filter(function (r) { return r[1]; });
    h += '<section class="crm-panel"><h3>Firmografía</h3>';
    if (!rows.length) h += '<p class="crm-muted">Sin datos de la empresa. Se completan con Apollo al enriquecer a sus contactos, o edítalos a mano.</p>';
    else {
      h += '<dl class="crm-dl">' + rows.map(function (r) {
        var v = String(r[1]);
        var val = /^https?:\/\//i.test(v) ? '<a href="' + esc(safeUrl(v.replace(/^http:/i, 'https:'))) + '" target="_blank" rel="noopener">' + esc(v.replace(/^https?:\/\/(www\.)?/i, '')) + '</a>' : esc(v);
        return '<dt>' + esc(r[0]) + '</dt><dd>' + val + '</dd>';
      }).join('') + '</dl>';
    }
    if (c.description) h += '<p class="crm-desc">' + esc(c.description) + '</p>';
    h += '</section>';
    h += '<section class="crm-panel"><h3>Señales del Radar <span class="crm-muted">' + d.signals.length + '</span></h3>';
    if (!d.signals.length) h += '<p class="crm-muted">El Radar no ha detectado señales de esta empresa.</p>';
    else {
      h += '<ul class="crm-signals">';
      d.signals.forEach(function (s) {
        var ev = Array.isArray(s.evidence) && s.evidence[0] && s.evidence[0].url ? s.evidence[0].url : '';
        h += '<li><div class="crm-tl-t">' + esc(s.headline) + '</div><div class="crm-muted">' + esc([s.detector_name, s.signal_date ? fmtDate(s.signal_date) : '', 'puntaje ' + s.score].filter(Boolean).join(' · ')) +
          (ev && /^https:\/\//i.test(ev) ? ' · <a href="' + esc(safeUrl(ev)) + '" target="_blank" rel="noopener">Fuente</a>' : '') + '</div></li>';
      });
      h += '</ul>';
    }
    h += '</section>';
    if (c.notes) h += '<section class="crm-panel"><h3>Notas</h3><p class="crm-desc">' + esc(c.notes) + '</p></section>';
    return h + '</aside></div></div>';
  }
  function kpiMini(label, value, sub) {
    return '<div class="crm-kpi"><span class="crm-kpi-l">' + esc(label) + '</span><span class="crm-kpi-v">' + esc(value) + '</span>' + (sub ? '<span class="crm-kpi-s">' + esc(sub) + '</span>' : '') + '</div>';
  }

  // ── Contactos ──
  function contactsHtml() {
    if (state.contacts == null && !state.contactsLoading) { setTimeout(loadContacts, 0); }
    var h = '<div class="crm-toolbar"><input type="search" class="crm-input crm-search" data-field="conQ" placeholder="Buscar en todos tus contactos por nombre, empresa, cargo o email" value="' + esc(state.conQ) + '" aria-label="Buscar contactos"></div>';
    if (!state.conQ.trim()) h += '<p class="crm-muted">Se muestran los contactos enlazados a una cuenta del CRM. Escribe para buscar en todas tus listas.</p>';
    if (state.contacts == null) return h + '<div class="crm-loading">Cargando contactos…</div>';
    if (!state.contacts.length) {
      return h + '<div class="empty"><div class="empty-title">' + (state.conQ.trim() ? 'Ningún contacto coincide' : 'Todavía no hay contactos en el CRM') + '</div>' +
        '<div class="empty-sub">Guarda contactos desde Buscar, agrégalos a mano o importa un CSV: los que tengan el dominio de su empresa se enlazan solos a su cuenta.</div>' +
        '<div class="crm-row-actions" style="justify-content:center;margin:8px 0 0"><button type="button" class="btn btn-ghost btn-sm" data-act="import">Importar CSV</button><button type="button" class="btn btn-primary btn-sm" data-act="new-contact">Nuevo contacto</button></div></div>';
    }
    var oppByMember = {};
    state.opps.forEach(function (o) { if (o.member_id && stageKind(o) === 'open') oppByMember[o.member_id] = o; });
    h += '<div class="table-card crm-table-wrap"><table class="crm-table"><thead><tr><th>Contacto</th><th>Cuenta</th><th>Estado</th><th>Email</th><th>Teléfono</th><th>Oportunidad</th><th></th></tr></thead><tbody>';
    state.contacts.forEach(function (p) {
      var co = p.company_id ? companyById(p.company_id) : null;
      var op = oppByMember[p.id];
      h += '<tr><td><b class="notranslate">' + esc(personName(p) || 'Sin nombre') + '</b><div class="crm-muted notranslate">' + esc(p.title || '') + '</div></td>' +
        '<td>' + (co ? '<button type="button" class="crm-link" data-act="open-company" data-id="' + esc(co.id) + '">' + esc(co.name) + '</button>' : '<span class="notranslate">' + esc(p.company || '') + '</span>') + '</td>' +
        '<td>' + pill(CONTACT_STATUS_LABEL[p.contact_status] || 'No contactado', p.contact_status === 'respondio' || p.contact_status === 'reunion_agendada' || p.contact_status === 'reunion_tomada' ? 'jade' : 'gray') + '</td>' +
        '<td class="notranslate">' + (p.email ? '<a href="mailto:' + esc(p.email) + '">' + esc(p.email) + '</a>' : '') + '</td><td class="notranslate">' + esc(p.phone || '') + '</td>' +
        '<td>' + (op ? '<button type="button" class="crm-link" data-act="open-opp" data-id="' + esc(op.id) + '">' + esc(op.name) + '</button>' : '') + '</td>' +
        '<td class="crm-nowrap"><button type="button" class="btn btn-ghost btn-sm" data-act="conv" data-member="' + esc(p.id) + '">Conversación</button>' +
        (op ? '' : '<button type="button" class="btn btn-ghost btn-sm" data-act="new-opp" data-member="' + esc(p.id) + '">Oportunidad</button>') +
        '<button type="button" class="btn btn-ghost btn-sm" data-act="new-task" data-member="' + esc(p.id) + '" data-company="' + esc(p.company_id || '') + '">Tarea</button></td></tr>';
    });
    h += '</tbody></table></div>';
    if (state.contacts.length >= 500) h += '<p class="crm-muted">Mostrando 500: afina la búsqueda.</p>';
    return h;
  }

  // ── Tareas ──
  function taskLi(t) {
    var late = !t.done_at && t.due_at && new Date(t.due_at) < new Date();
    var links = [];
    if (t.opportunity && t.opportunity.name) links.push('<button type="button" class="crm-link" data-act="open-opp" data-id="' + esc(t.opportunity.id) + '">' + esc(t.opportunity.name) + '</button>');
    if (t.company && t.company.name) links.push('<button type="button" class="crm-link" data-act="open-company" data-id="' + esc(t.company.id) + '">' + esc(t.company.name) + '</button>');
    if (t.contact) links.push('<span class="notranslate">' + esc(personName(t.contact)) + '</span>');
    var who = taskAssignee(t);
    var whoLabel = who === state.me.id ? (t.user_id !== state.me.id ? 'Te la delegó ' + ((personById(t.user_id) || {}).full_name || 'tu equipo') : '') : 'Delegada a ' + (((personById(who) || {}).full_name) || t.owner_name || 'otra persona');
    var canDel = t.user_id === state.me.id;
    return '<li class="crm-task' + (t.done_at ? ' done' : '') + '"><label class="crm-check"><input type="checkbox" data-task="' + esc(t.id) + '"' + (t.done_at ? ' checked' : '') + '>' +
      '<span class="crm-sr">' + (t.done_at ? 'Marcar como pendiente' : 'Marcar como hecha') + '</span></label>' +
      '<div class="crm-grow"><div class="crm-task-t">' + esc(t.title) + ' ' + prioPill(t.priority) + '</div>' +
      '<div class="crm-muted">' + (t.due_at ? '<span class="' + (late ? 'crm-late' : '') + '">' + (late ? 'Venció ' : 'Vence ') + esc(fmtDateTime(t.due_at)) + '</span>' : 'Sin fecha') +
      (links.length ? ' · ' + links.join(' · ') : '') + (whoLabel ? ' · ' + esc(whoLabel) : (!state.pro && t.owner_name ? ' · ' + esc(t.owner_name) : '')) + '</div>' +
      (t.notes ? '<div class="crm-tl-b">' + esc(t.notes) + '</div>' : '') + '</div>' +
      (canDel ? '<button type="button" class="btn btn-ghost btn-sm" data-act="del-task" data-id="' + esc(t.id) + '" aria-label="Eliminar tarea">Eliminar</button>' : '') + '</li>';
  }

  function tasksHtml() {
    var scope = state.taskScope;
    var list = state.tasks.filter(function (t) {
      if (scope === 'mine') return taskAssignee(t) === state.me.id;
      if (scope === 'delegated') return t.user_id === state.me.id && taskAssignee(t) !== state.me.id;
      return true;
    });
    var h = '';
    if (state.pro && (hasTeam() || state.tasks.some(function (t) { return taskAssignee(t) !== state.me.id; }))) {
      h += '<div class="crm-toolbar"><div class="crm-seg" role="group" aria-label="Qué tareas">' +
        [['mine', 'Mías'], ['delegated', 'Delegadas por mí'], ['all', 'Todas']].map(function (x) { return '<button type="button" class="' + (scope === x[0] ? 'on' : '') + '" data-taskscope="' + x[0] + '" aria-pressed="' + (scope === x[0]) + '">' + esc(x[1]) + '</button>'; }).join('') + '</div></div>';
    }
    if (!list.length) {
      return h + '<div class="empty"><div class="empty-title">Sin tareas</div><div class="empty-sub">Crea tareas para tus leads, cuentas u oportunidades: llamar, enviar la propuesta, hacer seguimiento. Puedes delegarlas a tu equipo; las que vencen hoy se cuentan en el menú.</div>' +
        '<button type="button" class="btn btn-primary btn-sm" data-act="new-task">Nueva tarea</button></div>';
    }
    var now = new Date();
    var end = new Date(); end.setHours(23, 59, 59, 999);
    var groups = [['Vencidas', []], ['Hoy', []], ['Próximas', []], ['Sin fecha', []], ['Hechas (últimos 30 días)', []]];
    list.forEach(function (t) {
      if (t.done_at) groups[4][1].push(t);
      else if (!t.due_at) groups[3][1].push(t);
      else if (new Date(t.due_at) < now && new Date(t.due_at).toDateString() !== now.toDateString()) groups[0][1].push(t);
      else if (new Date(t.due_at) <= end) groups[1][1].push(t);
      else groups[2][1].push(t);
    });
    groups[4][1].sort(function (a, b) { return String(b.done_at).localeCompare(String(a.done_at)); });
    groups.forEach(function (g) {
      if (!g[1].length) return;
      h += '<section class="crm-panel"><h3>' + esc(g[0]) + ' <span class="crm-muted">' + g[1].length + '</span></h3><ul class="crm-tasks">' + g[1].map(taskLi).join('') + '</ul></section>';
    });
    return h;
  }

  // ── Ficha de la oportunidad ──
  function recordHtml() {
    var rec = state.record;
    var o = rec && oppById(rec.id);
    if (!o) return '';
    var st = stageById(o.stage_id) || {};
    var stages = oppStages(o);
    var writable = canWrite(o);
    var prob = M() ? M().probability(o, state.allStages) : st.probability;
    var today = todayStr();
    var h = '<div class="crm-drawer-overlay" data-act="close-record"></div><aside class="crm-drawer" role="dialog" aria-modal="true" aria-labelledby="crm-rec-t" tabindex="-1" data-stop>' +
      '<header class="crm-drawer-h"><div class="crm-grow"><div class="crm-muted">Oportunidad' + (o.company ? ' · ' + esc(o.company.name) : '') + '</div><h2 id="crm-rec-t">' + esc(o.name) + ' ' + prioPill(o.priority) + '</h2>' +
      '<div class="crm-rec-facts"><span class="crm-rec-amt">' + (o.amount != null ? esc(money(o.amount, o.currency)) : '<span class="crm-muted">Sin monto</span>') + '</span>' +
      '<span>' + esc(prob) + ' %' + (o.amount != null ? ' · ponderado ' + esc(money(o.amount * prob / 100, o.currency)) : '') + '</span>' +
      (o.close_date ? '<span class="' + (st.kind === 'open' && o.close_date < today ? 'crm-late' : '') + '">Cierre ' + esc(fmtDate(o.close_date)) + '</span>' : '') +
      '<span>Responsable: ' + esc(ownerLabel(o) || '—') + '</span></div></div>' +
      '<button type="button" class="btn btn-ghost btn-sm" data-act="close-record" aria-label="Cerrar">✕</button></header>';
    // Ruta de etapas (Salesforce Path)
    h += '<nav class="crm-path" aria-label="Etapas">';
    var curPos = st.position || 0;
    stages.forEach(function (s) {
      var cls = s.id === o.stage_id ? ' on' : (s.kind === 'open' && st.kind !== 'lost' && s.position < curPos) || (st.kind === 'won' && s.kind === 'open') ? ' done' : '';
      h += '<button type="button" class="crm-path-step crm-path-' + esc(s.kind) + cls + '" data-act="path" data-stage="' + esc(s.id) + '"' + (writable ? '' : ' disabled') + ' aria-current="' + (s.id === o.stage_id ? 'step' : 'false') + '">' + esc(s.name) + '</button>';
    });
    h += '</nav><div class="crm-drawer-body">';
    if (rec.loading) h += '<div class="crm-loading">Cargando la ficha…</div>';
    h += '<div class="crm-rec-grid"><div class="crm-rec-main">';
    // Próximo paso
    if (state.pro) {
      var late = st.kind === 'open' && o.next_step_at && o.next_step_at < today;
      h += '<section class="crm-panel crm-next' + (late ? ' crm-next-late' : !o.next_step && st.kind === 'open' ? ' crm-next-none' : '') + '"><h3>Próximo paso' + (late ? ' <span class="crm-late">· vencido</span>' : '') + '</h3>';
      if (writable) {
        h += '<form data-form="next-step" class="crm-next-form"><input class="crm-input" name="next_step" maxlength="500" value="' + esc(o.next_step || '') + '" placeholder="Ej.: Enviar la propuesta revisada al gerente de compras">' +
          '<input class="crm-input crm-date" type="date" name="next_step_at" value="' + esc(o.next_step_at || '') + '" aria-label="Fecha del próximo paso">' +
          '<button type="submit" class="btn btn-ghost btn-sm">Guardar</button>' +
          (o.next_step ? '<button type="button" class="btn btn-primary btn-sm" data-act="step-done">Hecho</button>' : '') + '</form>';
        if (rec.stepDone) {
          h += '<form data-form="next-step-done" class="crm-next-form crm-next-new"><span class="crm-muted">¿Cuál es el siguiente?</span><input class="crm-input" name="next_step_new" maxlength="500" data-autofocus placeholder="El paso que sigue (opcional)">' +
            '<input class="crm-input crm-date" type="date" name="next_step_at_new" value="' + todayStr(3) + '" aria-label="Fecha"><button type="submit" class="btn btn-primary btn-sm">Confirmar</button><button type="button" class="btn btn-ghost btn-sm" data-act="step-cancel">Cancelar</button></form>';
        }
        h += '<p class="crm-muted">Los próximos pasos aparecen en tu dashboard y en el Resumen del CRM; los vencidos se cuentan en el menú.</p>';
      } else h += '<p>' + esc(o.next_step || 'Sin próximo paso') + (o.next_step_at ? ' · ' + esc(fmtDate(o.next_step_at)) : '') + '</p>';
      h += '</section>';
      // Registrar actividad
      h += '<section class="crm-panel"><h3>Registrar actividad</h3><form data-form="activity" class="crm-composer"><div class="crm-kinds" role="radiogroup" aria-label="Tipo de actividad">' +
        ACTIVITY_KINDS.filter(function (k) { return k.key !== 'other'; }).map(function (k) {
          return '<label class="crm-kind' + (rec.kind === k.key ? ' on' : '') + '"><input type="radio" name="kind" value="' + k.key + '"' + (rec.kind === k.key ? ' checked' : '') + ' data-kind-pick><span aria-hidden="true">' + esc(k.icon) + '</span> ' + esc(k.label) + '</label>';
        }).join('') + '</div>' +
        '<input class="crm-input" name="subject" data-keep="act" maxlength="200" placeholder="Asunto (opcional)">' +
        '<textarea class="crm-input" name="body" data-keep="act" rows="3" maxlength="8000" placeholder="¿Qué pasó? Acuerdos, objeciones, quién participó…"></textarea>' +
        '<div class="crm-composer-row"><select class="crm-input crm-select-sm" name="outcome" data-keep="act" aria-label="Resultado"><option value="">Resultado</option>' + Object.keys(OUTCOMES).map(function (k) { return '<option value="' + k + '">' + esc(OUTCOMES[k]) + '</option>'; }).join('') + '</select>' +
        (rec.kind === 'call' || rec.kind === 'meeting' || rec.kind === 'visit' ? '<input class="crm-input crm-select-sm crm-dur" name="duration_min" data-keep="act" type="number" min="0" max="1440" placeholder="Minutos" aria-label="Duración en minutos">' : '') +
        '<input class="crm-input crm-select-sm" type="datetime-local" name="occurred_at" data-keep="act" aria-label="Cuándo fue">' +
        '<span class="crm-grow"></span><button type="submit" class="btn btn-primary btn-sm">Registrar</button></div></form></section>';
    }
    // Línea de tiempo
    var items = recordTimeline(rec, o);
    h += '<section class="crm-panel"><h3>Actividad <span class="crm-muted">' + items.length + '</span></h3>';
    h += items.length ? timelineHtml(items, 120) : (rec.loading ? '' : '<p class="crm-muted">Sin actividad todavía. Registra notas, llamadas y reuniones; aquí también aparecen los mensajes de la Bandeja, las reuniones del AI Sales Coach y los cambios de etapa.</p>');
    h += '</section></div><aside class="crm-rec-side">';
    // Tareas
    var tasks = rec.tasks || [];
    var openT = tasks.filter(function (t) { return !t.done_at; });
    h += '<section class="crm-panel"><h3>Tareas <span class="crm-muted">' + openT.length + '</span><span class="crm-grow"></span><button type="button" class="crm-link crm-add" data-act="new-task" data-opp="' + esc(o.id) + '">+ Tarea</button></h3>';
    h += openT.length ? '<ul class="crm-tasks">' + openT.map(taskLi).join('') + '</ul>' : '<p class="crm-muted">Sin tareas pendientes.</p>';
    h += '</section>';
    // Detalles
    var idle = M() ? M().idleDays(o) : null;
    var daysStage = o.stage_changed_at ? Math.floor((Date.now() - new Date(o.stage_changed_at).getTime()) / 86400000) : null;
    var rows = [
      ['Etapa', st.name || ''], ['Tipo', state.pro ? labelOf(DEAL_TYPES, o.deal_type) : ''], ['Pronóstico', state.pro ? labelOf(FORECAST_CATS, o.forecast_category) : ''],
      ['Probabilidad', prob + ' %' + (o.probability != null ? ' (propia)' : ' (de la etapa)')], ['Origen', SOURCE_LABEL[o.source] || o.source],
      ['Días en la etapa', daysStage != null ? String(daysStage) : ''], ['Sin movimiento', idle != null ? (idle === 1 ? '1 día' : idle + ' días') : ''],
      ['Creada', fmtDate(o.created_at)], ['Última actividad', o.last_activity_at ? relTime(o.last_activity_at) : ''],
    ].filter(function (r) { return r[1]; });
    h += '<section class="crm-panel"><h3>Detalles</h3><dl class="crm-dl">' + rows.map(function (r) { return '<dt>' + esc(r[0]) + '</dt><dd>' + esc(r[1]) + '</dd>'; }).join('') + '</dl>';
    if (st.kind === 'lost' && o.lost_reason) h += '<p class="crm-desc">Perdida: ' + esc(lostLabel(o.lost_reason)) + (o.lost_competitor ? ' · ' + esc(o.lost_competitor) : '') + (o.lost_note ? '\n' + esc(o.lost_note) : '') + '</p>';
    if (o.notes) h += '<p class="crm-desc">' + esc(o.notes) + '</p>';
    h += '</section>';
    // Contacto y cuenta
    if (o.contact || o.company) {
      h += '<section class="crm-panel"><h3>Contacto y cuenta</h3>';
      if (o.contact) {
        h += '<div class="crm-person"><b class="notranslate">' + esc(personName(o.contact)) + '</b><span class="crm-muted notranslate">' + esc([o.contact.title, o.contact.email, o.contact.phone].filter(Boolean).join(' · ')) + '</span>' +
          '<div class="crm-row-actions"><button type="button" class="btn btn-ghost btn-sm" data-act="conv" data-member="' + esc(o.member_id) + '">Conversación</button>' +
          (o.user_id === state.me.id ? '<button type="button" class="btn btn-ghost btn-sm" data-act="coach-contact" data-id="' + esc(o.id) + '">AI Sales Coach</button>' : '') +
          (global.Dialer && o.contact.phone ? '<button type="button" class="btn btn-ghost btn-sm" data-act="dial" data-member="' + esc(o.member_id) + '">Llamar</button>' : '') + '</div></div>';
      }
      if (o.company) h += '<p><button type="button" class="crm-link" data-act="open-company" data-id="' + esc(o.company.id) + '">' + esc(o.company.name) + '</button>' + (o.company.domain ? ' <span class="crm-muted">' + esc(o.company.domain) + '</span>' : '') + '</p>';
      h += '</section>';
    }
    h += '</aside></div></div><footer class="crm-drawer-f">' +
      (o.user_id === state.me.id ? '<button type="button" class="btn btn-ghost btn-sm crm-danger" data-act="del-opp" data-id="' + esc(o.id) + '">Eliminar</button>' : '') +
      (o.external_id ? extBadge(o) : '') + '<span class="crm-grow"></span>' +
      (writable ? '<button type="button" class="btn btn-ghost btn-sm" data-act="edit-opp" data-id="' + esc(o.id) + '">Editar</button>' : '') +
      (writable && st.kind === 'open' ? '<button type="button" class="btn btn-ghost btn-sm crm-danger" data-act="mark" data-kind="lost">Perdida</button><button type="button" class="btn btn-primary btn-sm" data-act="mark" data-kind="won">Ganada</button>' : '') +
      '</footer></aside>';
    return h;
  }

  // ── Modales ──
  function modalHtml() {
    var m = state.modal;
    if (!m) return '';
    var body = '';
    if (m.type === 'opp') body = oppFormHtml(m);
    else if (m.type === 'lost') body = lostFormHtml(m);
    else if (m.type === 'company') body = companyFormHtml(m);
    else if (m.type === 'task') body = taskFormHtml(m);
    else if (m.type === 'stages') body = stagesFormHtml();
    else if (m.type === 'native') body = nativeFormHtml();
    else if (m.type === 'quota') body = quotaFormHtml(m);
    else if (m.type === 'contact') body = contactFormHtml(m);
    else if (m.type === 'import' && global.CRMImport) body = global.CRMImport.html(importCtx());
    return '<div class="crm-overlay' + (m.focused ? '' : ' crm-pop') + '" data-act="close-modal"><div class="crm-modal' + (m.type === 'import' ? ' crm-modal-wide' : '') + '" role="dialog" aria-modal="true" aria-labelledby="crm-modal-t" data-stop>' + body + '</div></div>';
  }
  function field(label, inner, full) { return '<label class="crm-field' + (full ? ' full' : '') + '"><span>' + esc(label) + '</span>' + inner + '</label>'; }
  function input(name, value, attrs) { return '<input class="crm-input" name="' + name + '" value="' + esc(value == null ? '' : value) + '"' + (attrs || '') + '>'; }
  function optList(list, sel) { return list.map(function (x) { return '<option value="' + x.key + '"' + (x.key === sel ? ' selected' : '') + '>' + esc(x.label) + '</option>'; }).join(''); }
  function stageOptions(sel, list) { return (list || state.stages).map(function (s) { return '<option value="' + esc(s.id) + '"' + (s.id === sel ? ' selected' : '') + '>' + esc(s.name) + (s.kind === 'open' ? ' (' + s.probability + ' %)' : '') + '</option>'; }).join(''); }
  function companyDatalist() {
    return '<datalist id="crm-co-list">' + state.companies.filter(function (c) { return !c.user_id || c.user_id === state.me.id; }).slice(0, 1000).map(function (c) { return '<option value="' + esc(c.name) + '">' + esc(c.domain || '') + '</option>'; }).join('') + '</datalist>';
  }
  function modalFoot(extra) {
    return '<div class="crm-modal-f">' + (extra || '') + '<span class="crm-grow"></span><button type="button" class="btn btn-ghost btn-sm" data-act="close-modal">Cancelar</button>' +
      '<button type="submit" class="btn btn-primary btn-sm"' + (state.busy ? ' disabled' : '') + '>' + (state.busy ? 'Guardando…' : 'Guardar') + '</button></div>';
  }

  function oppFormHtml(m) {
    var o = m.opp || {};
    var list = o.user_id && o.user_id !== state.me.id ? stagesFor(o.user_id) : state.stages;
    var co = o.company_id ? companyById(o.company_id) : null;
    var st = stageById(o.stage_id) || firstOpenStage(list);
    var lost = st && st.kind === 'lost';
    var foreign = o.user_id && o.user_id !== state.me.id;
    var h = '<form data-form="opp"><h2 id="crm-modal-t">' + (o.id ? 'Editar oportunidad' : 'Nueva oportunidad') + '</h2>' +
      '<input type="hidden" name="id" value="' + esc(o.id || '') + '"><input type="hidden" name="company_id" value="' + esc(o.company_id || '') + '">' +
      '<input type="hidden" name="member_id" value="' + esc(o.member_id || '') + '"><input type="hidden" name="source" value="' + esc(o.source || 'manual') + '">' +
      '<div class="crm-form">' +
      field('Nombre', input('name', o.name, ' required maxlength="200" data-autofocus placeholder="Ej.: Acme — piloto 2027"'), true) +
      field('Cuenta', foreign ? '<input class="crm-input" value="' + esc(co ? co.name : (o.company ? o.company.name : '')) + '" disabled><input type="hidden" name="company_name" value="' + esc(m.companyName || '') + '">' :
        input('company_name', m.companyName || (co ? co.name : ''), ' list="crm-co-list" maxlength="240" placeholder="Escribe o elige una cuenta"') + companyDatalist()) +
      field('Etapa', '<select class="crm-input" name="stage_id" data-stage-pick>' + stageOptions(st && st.id, list) + '</select>') +
      field('Monto', input('amount', o.amount, ' type="number" min="0" step="0.01" inputmode="decimal"')) +
      field('Moneda', '<select class="crm-input" name="currency">' + CURRENCIES.map(function (c) { return '<option' + (c === (o.currency || state.lastCurrency) ? ' selected' : '') + '>' + c + '</option>'; }).join('') + '</select>') +
      field('Fecha de cierre', input('close_date', o.close_date, ' type="date"'));
    if (state.pro) {
      h += field('Responsable', '<select class="crm-input" name="owner_id">' + peopleOptions(o.owner_id || o.user_id || state.me.id) + '</select>') +
        field('Prioridad', '<select class="crm-input" name="priority">' + optList(PRIORITIES, o.priority || 'medium') + '</select>') +
        field('Categoría de pronóstico', '<select class="crm-input" name="forecast_category">' + optList(FORECAST_CATS, o.forecast_category || 'pipeline') + '</select>') +
        field('Tipo de negocio', '<select class="crm-input" name="deal_type">' + optList(DEAL_TYPES, o.deal_type || 'new') + '</select>') +
        field('Probabilidad propia (%)', input('probability', o.probability, ' type="number" min="0" max="100" placeholder="Vacío = la de la etapa"')) +
        field('Próximo paso', input('next_step', o.next_step, ' maxlength="500" placeholder="Ej.: Demo con el equipo técnico"'), true) +
        field('Fecha del próximo paso', input('next_step_at', o.next_step_at || (o.id ? '' : todayStr(2)), ' type="date"'));
    } else {
      h += field('Responsable', input('owner_name', o.id ? o.owner_name : (o.owner_name || state.me.name), ' maxlength="120"'));
    }
    if (!foreign) h += contactBoxHtml(m);
    h += '<div class="crm-lost-box full"' + (lost ? '' : ' hidden') + ' data-lost-box>' + lostFieldsHtml(o) + '</div>';
    h += field('Notas', '<textarea class="crm-input" name="notes" rows="3" maxlength="20000">' + esc(o.notes || '') + '</textarea>', true) + '</div>';
    return h + modalFoot(o.id && o.user_id === state.me.id ? '<button type="button" class="btn btn-ghost btn-sm crm-danger" data-act="del-opp" data-id="' + esc(o.id) + '">Eliminar</button>' : '') + '</form>';
  }

  // Contacto principal (un lead de Listas). Con el lead ligado, el AI Sales
  // Coach recibe la etapa, el monto y las notas de la oportunidad
  // (buildCoachLeadContext). Se repinta solo esta caja.
  function contactBoxHtml(m) {
    var o = m.opp || {};
    var h = '<div class="crm-field full" data-contact-box><span>Contacto principal</span>';
    if (m.contact) {
      var saved = o.id ? oppById(o.id) : null;
      var linked = !!(saved && saved.member_id && saved.member_id === m.contact.id);
      h += '<div class="crm-contact-chip"><b class="notranslate">' + esc(personName(m.contact)) + '</b> <span class="crm-muted notranslate">' + esc([m.contact.title, m.contact.company].filter(Boolean).join(' · ')) + '</span>' +
        ' <button type="button" class="crm-link" data-act="drop-contact">Quitar</button>' +
        (linked ? ' <button type="button" class="crm-link crm-coach-link" data-act="coach-contact" data-id="' + esc(o.id) + '">Abrir en AI Sales Coach</button>' : '') + '</div>' +
        '<small class="crm-muted">' + (linked ? 'El AI Sales Coach usa la etapa y las notas de esta oportunidad cuando eliges a este lead para una reunión.' :
          'Guarda la oportunidad para que el AI Sales Coach use su etapa y sus notas en la reunión con este lead.') + '</small>';
    } else {
      h += '<input class="crm-input" type="search" data-contact-q autocomplete="off" maxlength="120" aria-label="Buscar un lead de tus listas" placeholder="Busca un lead de tus listas por nombre, empresa o email">' +
        '<div class="crm-contact-results" data-contact-results></div>' +
        '<small class="crm-muted">Con un lead ligado, el AI Sales Coach usa la etapa y las notas de esta oportunidad para guiar la reunión.</small>';
    }
    return h + '</div>';
  }
  function repaintContactBox() {
    var box = modalRoot().querySelector('[data-contact-box]');
    if (!box || !state.modal) return;
    var tmp = document.createElement('div');
    tmp.innerHTML = contactBoxHtml(state.modal);
    box.replaceWith(tmp.firstChild);
    var hidden = modalRoot().querySelector('[name="member_id"]');
    if (hidden) hidden.value = (state.modal.opp && state.modal.opp.member_id) || '';
    lastOverlay = '';
  }

  var contactTimer = null, contactSeq = 0;
  async function searchContacts(q) {
    var m = state.modal;
    if (!m || m.type !== 'opp' || m.contact) return;
    var term = String(q || '').replace(/[,()%*\\"]/g, ' ').replace(/\s+/g, ' ').trim();
    var coId = m.opp && m.opp.company_id;
    var seq = ++contactSeq;
    var paint = function (html) { var box = modalRoot().querySelector('[data-contact-results]'); if (box && seq === contactSeq) box.innerHTML = html; };
    if (term.length < 2 && !coId) { paint(''); return; }
    var query = sb().from('prospect_list_members').select('id, name, first_name, last_name, title, email, company, contact_status')
      .eq('user_id', state.me.id).order('created_at', { ascending: false }).limit(24);
    if (term.length >= 2) {
      var like = '"%' + term + '%"';
      query = query.or(['name', 'first_name', 'last_name', 'company', 'email'].map(function (c) { return c + '.ilike.' + like; }).join(','));
    } else query = query.eq('company_id', coId);
    var r = await query;
    if (seq !== contactSeq || state.modal !== m) return;
    if (r.error) { paint('<p class="crm-muted">No se pudieron buscar tus leads: ' + esc(errMsg(r.error)) + '</p>'); return; }
    var seen = {}, rows = [];
    (r.data || []).forEach(function (x) {
      var k = String(x.email || (personName(x) + '|' + (x.company || ''))).toLowerCase();
      if (seen[k] || rows.length >= 8) return;
      seen[k] = 1; rows.push(x);
    });
    m.contactResults = rows;
    if (!rows.length) { paint('<p class="crm-muted">' + (term.length >= 2 ? 'Ningún lead de tus listas coincide. Agrégalo en Contactos o guárdalo desde Buscar.' : 'Esta cuenta todavía no tiene leads en tus listas. Escribe para buscar en todas.') + '</p>'); return; }
    paint(rows.map(function (x) {
      return '<button type="button" class="crm-contact-opt" data-act="pick-contact" data-id="' + esc(x.id) + '"><b class="notranslate">' + esc(personName(x) || x.email || 'Sin nombre') + '</b>' +
        '<span class="crm-muted notranslate">' + esc([x.title, x.company, x.email].filter(Boolean).join(' · ')) + '</span></button>';
    }).join(''));
  }
  function pickContact(id) {
    var m = state.modal;
    if (!m || m.type !== 'opp') return;
    var row = (m.contactResults || []).find(function (x) { return x.id === id; });
    if (!row) return;
    m.contact = row; m.opp.member_id = row.id; m.contactResults = null;
    repaintContactBox();
    var co = modalRoot().querySelector('[name="company_name"]');
    if (co && !co.value.trim() && row.company) co.value = row.company;
  }

  /** Deja el lead de la oportunidad elegido en el AI Sales Coach, con las notas de ESTA oportunidad. */
  async function openInCoach(oppId) {
    var o = oppById(oppId);
    var pd = global.prospectingData;
    if (!o || !o.member_id) return;
    if (!pd || !pd.buildCoachLeadContext) { toast('El AI Sales Coach no cargó. Recarga la página e intenta de nuevo.', 'error'); return; }
    var r = await sb().from('prospect_list_members').select('*').eq('id', o.member_id).maybeSingle();
    if (r.error || !r.data) { toast('Ese contacto ya no está en tus listas.', 'error'); return; }
    var ctxLead = pd.buildCoachLeadContext(r.data, Object.assign({}, o, { stage: stageById(o.stage_id) }));
    try { if (pd.saveCoachContext) await pd.saveCoachContext(r.data.id, ctxLead); } catch (e) { console.warn('[crm] contexto del coach:', e && e.message); }
    global.predictable = global.predictable || {};
    global.predictable.currentProspect = ctxLead;
    state.modal = null; state.record = null; render();
    var item = document.querySelector('.nav-item[data-page="ventas-coach"]');
    if (item && typeof global.nav === 'function') global.nav(item, 'ventas-coach');
    toast('Lead listo en el AI Sales Coach, con las notas de esta oportunidad.', 'success');
  }

  function lostFieldsHtml(o) {
    return '<p class="crm-lost-note">El motivo es obligatorio: así la plataforma aprende por qué se pierden tus oportunidades y lo tiene en cuenta en tus campañas y mensajes.</p>' +
      '<div class="crm-form">' +
      field('Motivo de pérdida', '<select class="crm-input" name="lost_reason" data-lost-reason><option value="">Elige un motivo</option>' + LOST_REASONS.map(function (r) { return '<option value="' + r.key + '"' + (o.lost_reason === r.key ? ' selected' : '') + '>' + esc(r.label) + '</option>'; }).join('') + '</select>') +
      field('Competidor (si aplica)', input('lost_competitor', o.lost_competitor, ' maxlength="120" placeholder="¿Con quién la perdiste?"')) +
      field('Detalle', '<textarea class="crm-input" name="lost_note" rows="2" maxlength="1000" placeholder="Obligatorio con «Otro»">' + esc(o.lost_note || '') + '</textarea>', true) +
      '</div>';
  }
  function lostFormHtml(m) {
    var o = oppById(m.oppId) || {};
    return '<form data-form="lost"><h2 id="crm-modal-t">¿Por qué se perdió «' + esc(o.name || '') + '»?</h2>' +
      '<input type="hidden" name="id" value="' + esc(m.oppId) + '"><input type="hidden" name="stage_id" value="' + esc(m.stageId) + '">' +
      lostFieldsHtml({}) + modalFoot() + '</form>';
  }

  function companyFormHtml(m) {
    var c = m.company || {};
    return '<form data-form="company"><h2 id="crm-modal-t">' + (c.id ? 'Editar cuenta' : 'Nueva cuenta') + '</h2><input type="hidden" name="id" value="' + esc(c.id || '') + '"><div class="crm-form">' +
      field('Nombre', input('name', c.name, ' required maxlength="240" data-autofocus'), true) +
      field('Dominio', input('domain', c.domain, ' maxlength="253" placeholder="acme.com — evita duplicados y enlaza contactos"')) +
      field('Sitio web', input('website', c.website, ' maxlength="500"')) +
      field('Industria', input('industry', c.industry, ' maxlength="200"')) +
      field('Empleados', input('employee_count', c.employee_count, ' maxlength="60"')) +
      field('Facturación anual', input('annual_revenue', c.annual_revenue, ' maxlength="80"')) +
      field('Año de fundación', input('founded_year', c.founded_year, ' inputmode="numeric" maxlength="4" pattern="\\d{4}"')) +
      field('País', input('country', c.country, ' maxlength="120"')) +
      field('Ciudad', input('city', c.city, ' maxlength="120"')) +
      field('Teléfono', input('phone', c.phone, ' maxlength="60"')) +
      field('LinkedIn', input('linkedin_url', c.linkedin_url, ' maxlength="500"')) +
      field('Responsable', input('owner_name', c.id ? c.owner_name : (c.owner_name || state.me.name), ' maxlength="120"')) +
      field('Notas', '<textarea class="crm-input" name="notes" rows="3" maxlength="20000">' + esc(c.notes || '') + '</textarea>', true) +
      '</div>' + modalFoot(c.id ? '<button type="button" class="btn btn-ghost btn-sm crm-danger" data-act="del-company" data-id="' + esc(c.id) + '">Eliminar</button>' : '') + '</form>';
  }

  function taskFormHtml(m) {
    var oppOpts = '<option value="">Ninguna</option>' + state.opps.filter(function (o) { return (stageKind(o) === 'open' && canWrite(o)) || o.id === m.oppId; })
      .map(function (o) { return '<option value="' + esc(o.id) + '"' + (o.id === m.oppId ? ' selected' : '') + '>' + esc(o.name) + '</option>'; }).join('');
    var coOpts = '<option value="">Ninguna</option>' + state.companies.filter(function (c) { return !c.user_id || c.user_id === state.me.id; }).slice(0, 1000).map(function (c) { return '<option value="' + esc(c.id) + '"' + (c.id === m.companyId ? ' selected' : '') + '>' + esc(c.name) + '</option>'; }).join('');
    return '<form data-form="task"><h2 id="crm-modal-t">Nueva tarea</h2><input type="hidden" name="member_id" value="' + esc(m.memberId || '') + '"><div class="crm-form">' +
      field('Tarea', input('title', '', ' required maxlength="240" data-autofocus placeholder="Ej.: Enviar la propuesta"'), true) +
      field('Vence el', input('due_date', m.dueDate || todayStr(), ' type="date"')) +
      field('Hora', input('due_time', '09:00', ' type="time"')) +
      field('Oportunidad', '<select class="crm-input" name="opportunity_id">' + oppOpts + '</select>') +
      field('Cuenta', '<select class="crm-input" name="company_id">' + coOpts + '</select>') +
      (state.pro ? field('Asignar a', '<select class="crm-input" name="assignee_id">' + peopleOptions(state.me.id) + '</select>') + field('Prioridad', '<select class="crm-input" name="priority">' + optList(PRIORITIES, 'medium') + '</select>')
        : field('Responsable', input('owner_name', state.me.name, ' maxlength="120"'))) +
      field('Notas', '<textarea class="crm-input" name="notes" rows="2" maxlength="4000"></textarea>', true) +
      '</div>' + modalFoot() + '</form>';
  }

  function quotaFormHtml(m) {
    var month = m.month || todayStr().slice(0, 7);
    var who = m.userId || state.me.id;
    var q = quotaFor(who, month);
    var canOthers = state.isManager && hasTeam();
    return '<form data-form="quota"><h2 id="crm-modal-t">Cuota de ingresos</h2><p class="crm-muted">La cuota mensual se compara con lo ganado y lo comprometido en el Pronóstico. ' + (canOthers ? 'Como director, puedes fijar la de tu equipo.' : 'Puedes fijar la tuya; tu director también puede hacerlo.') + '</p><div class="crm-form">' +
      field('Persona', canOthers ? '<select class="crm-input" name="user_id">' + peopleOptions(who) + '</select>' : '<input class="crm-input" value="' + esc(state.me.name || 'Yo') + '" disabled><input type="hidden" name="user_id" value="' + esc(state.me.id) + '">') +
      field('Mes', input('month', month, ' type="month" required')) +
      field('Monto', input('amount', q ? q.amount : '', ' type="number" min="0" step="0.01" placeholder="Vacío = quitar la cuota"')) +
      field('Moneda', '<select class="crm-input" name="currency">' + CURRENCIES.map(function (c) { return '<option' + (c === ((q && q.currency) || state.currency || state.lastCurrency) ? ' selected' : '') + '>' + c + '</option>'; }).join('') + '</select>') +
      '</div>' + modalFoot() + '</form>';
  }

  function contactFormHtml() {
    return '<form data-form="contact"><h2 id="crm-modal-t">Nuevo contacto</h2><p class="crm-muted">Se guarda en tu lista «' + esc(CRM_LIST_NAME) + '»: puedes enrolarlo en campañas, abrir su conversación y crearle oportunidades. Con el dominio de su empresa se enlaza solo a su cuenta.</p><div class="crm-form">' +
      field('Nombre', input('first_name', '', ' maxlength="120" data-autofocus')) + field('Apellido', input('last_name', '', ' maxlength="120"')) +
      field('Email', input('email', '', ' type="email" maxlength="200"')) + field('Teléfono', input('phone', '', ' maxlength="60" placeholder="+52 55 1234 5678"')) +
      field('Cargo', input('title', '', ' maxlength="200"')) + field('Empresa', input('company', '', ' maxlength="240" list="crm-co-list"') + companyDatalist()) +
      field('Dominio de la empresa', input('company_domain', '', ' maxlength="253" placeholder="acme.com"')) + field('País', input('country', '', ' maxlength="120"')) +
      field('LinkedIn', input('linkedin_url', '', ' maxlength="500"'), true) +
      '<label class="crm-toggle full"><input type="checkbox" data-then-opp> Crear una oportunidad con este contacto al guardar</label><input type="hidden" name="then_opp" value="">' +
      '</div>' + modalFoot() + '</form>';
  }

  function stagesFormHtml() {
    var rows = (state.modal.rows || state.stages).map(function (s) {
      var fixed = s.kind !== 'open';
      return '<li class="crm-stage-row" data-stage-row="' + esc(s.id || 'new') + '">' +
        '<input class="crm-input" name="stage_name" value="' + esc(s.name) + '" maxlength="60" aria-label="Nombre de la etapa">' +
        '<label class="crm-prob"><input class="crm-input" name="stage_prob" type="number" min="0" max="100" value="' + esc(s.probability) + '" aria-label="Probabilidad"' + (fixed ? ' readonly' : '') + '><span>%</span></label>' +
        (fixed ? pill(s.kind === 'won' ? 'Ganada' : 'Perdida', s.kind === 'won' ? 'jade' : 'red')
          : '<span class="crm-stage-btns"><button type="button" class="btn btn-ghost btn-sm" data-act="stage-up" aria-label="Subir etapa">↑</button><button type="button" class="btn btn-ghost btn-sm" data-act="stage-down" aria-label="Bajar etapa">↓</button>' +
            (s.id ? '<button type="button" class="btn btn-ghost btn-sm crm-danger" data-act="stage-del" data-id="' + esc(s.id) + '" aria-label="Borrar etapa">Borrar</button>' : '') + '</span>') +
        (s.auto_key ? '<span class="crm-muted crm-block crm-stage-note">' + (s.auto_key === 'meeting_held' ? 'El AI Sales Coach mueve aquí las oportunidades al cerrar una reunión.' : 'Las sugerencias de reunión agendada empiezan aquí.') + '</span>' : '') +
        '</li>';
    }).join('');
    return '<form data-form="stages"><h2 id="crm-modal-t">Configurar etapas</h2><p class="crm-muted">Renombra, reordena o agrega etapas en curso. La probabilidad de cada etapa calcula el pipeline ponderado. «Ganada» y «Perdida» cierran la oportunidad; perder siempre pide el motivo.</p>' +
      '<ol class="crm-stage-list">' + rows + '</ol><button type="button" class="btn btn-ghost btn-sm" data-act="stage-add">+ Agregar etapa</button>' + modalFoot() + '</form>';
  }

  function openLostModal(oppId, stageId) { state.modal = { type: 'lost', oppId: oppId, stageId: stageId }; render(); }

  function openOppForm(id) {
    var o = oppById(id);
    if (!o) return;
    state.modal = { type: 'opp', opp: Object.assign({}, o), contact: o.contact || null, companyName: o.company ? o.company.name : '' };
    render();
  }

  /** Abre «Nueva oportunidad» con el lead prellenado (desde una sugerencia, la Bandeja, una cuenta o Contactos). */
  async function createOpportunityFor(memberId, opts) {
    opts = opts || {};
    if (!state.loaded) await load();
    if (state.missing) { toast('El CRM todavía no está activado en el servidor.', 'error'); return; }
    var m = state.suggestions.find(function (s) { return s.id === memberId; });
    if (!m) {
      var r = await sb().from('prospect_list_members').select('id, name, first_name, last_name, title, company, company_id, email, contact_status').eq('id', memberId).maybeSingle();
      if (r.error || !r.data) { toast('No encontramos ese contacto.', 'error'); return; }
      m = r.data;
    }
    var meta = SUGGEST_STATUS[m.contact_status] || null;
    var st = (meta && meta.stage && stageByKey(meta.stage)) || firstOpenStage();
    var co = opts.companyId || m.company_id || null;
    var coRow = co ? companyById(co) : null;
    state.modal = {
      type: 'opp', contact: m, companyName: coRow ? coRow.name : (m.company || ''),
      opp: { name: (coRow && coRow.name) || m.company || personName(m), company_id: co, member_id: m.id, stage_id: st && st.id, source: opts.source || (meta && meta.source) || 'manual', currency: state.lastCurrency },
    };
    render();
  }

  // ─── Importar (js/crm-import.js) ─────────────────────────────────────────
  function importCtx() {
    return {
      supabase: sb(), me: state.me, stages: state.stages, companies: state.companies, people: state.people, pro: state.pro,
      esc: esc, toast: toast, crmListId: crmListId, CURRENCIES: CURRENCIES, defaultCurrency: state.lastCurrency, busy: state.busy,
      modal: state.modal, rerender: function () { lastOverlay = ''; render(); }, done: function () { state.modal = null; state.contacts = null; load(); },
    };
  }

  // ─── Eventos ─────────────────────────────────────────────────────────────
  function formData(form) {
    var out = {};
    Array.prototype.forEach.call(form.elements, function (el) {
      if (!el.name) return;
      if (el.type === 'radio') { if (el.checked) out[el.name] = el.value; return; }
      if (el.type === 'checkbox') { out[el.name] = el.checked ? (el.value || '1') : ''; return; }
      out[el.name] = el.value;
    });
    return out;
  }

  function goTo(tab) {
    state.tab = tab;
    state.animate = true;
    state.selected = {};
    if (tab !== 'accounts') { state.company = null; state.detail = null; }
    if (tab === 'home') loadHistory();
    if (tab === 'contacts' && state.contacts == null) loadContacts();
    savePrefs();
    render();
  }

  function openConversation(key) {
    var item = document.querySelector('.nav-item[data-page="pro-main"][data-pros-view="inbox"]');
    state.record = null; state.modal = null; render();
    if (global.campaigns && global.campaigns.openConversation) global.campaigns.openConversation(key);
    if (item && typeof global.nav === 'function') global.nav(item, 'pro-main');
    if (global.prospecting && global.prospecting.show) global.prospecting.show('campanas');
  }

  function onClick(e) {
    var t = e.target;
    if (t.closest('[data-stop]') && !t.closest('[data-act]') && !t.closest('[data-sort]') && !t.closest('[data-taskscope]') && !t.closest('[data-imp]')) return;
    var tab = t.closest('[data-tab]');
    if (tab) { goTo(tab.getAttribute('data-tab')); return; }
    var view = t.closest('[data-oppview]');
    if (view) { state.oppView = view.getAttribute('data-oppview'); state.animate = true; state.selected = {}; savePrefs(); render(); return; }
    var srt = t.closest('[data-sort]');
    if (srt) { var k = srt.getAttribute('data-sort'); state.sort = { key: k, dir: state.sort.key === k ? -state.sort.dir : (k === 'name' || k === 'company' || k === 'owner' ? 1 : -1) }; render(); return; }
    var ts = t.closest('[data-taskscope]');
    if (ts) { state.taskScope = ts.getAttribute('data-taskscope'); render(); return; }
    var imp = t.closest('[data-imp]');
    if (imp && global.CRMImport) { global.CRMImport.onAction(importCtx(), imp.getAttribute('data-imp'), imp); return; }
    var a = t.closest('[data-act]');
    if (!a) return;
    var act = a.getAttribute('data-act');
    if (act === 'close-modal') {
      if (a.classList.contains('crm-overlay') && t !== a) return;
      state.modal = null; render(); return;
    }
    if (act === 'close-record') { state.record = null; render(); return; }
    var id = a.getAttribute('data-id');
    switch (act) {
      case 'reload': load(); break;
      case 'new-opp': {
        var mem = a.getAttribute('data-member');
        if (mem) { createOpportunityFor(mem, { companyId: a.getAttribute('data-company') }); break; }
        var coId = a.getAttribute('data-company');
        var co = coId ? companyById(coId) : null;
        state.modal = { type: 'opp', companyName: co ? co.name : '', opp: { company_id: coId || null, stage_id: (firstOpenStage() || {}).id, currency: state.lastCurrency } };
        render(); break;
      }
      case 'open-opp': state.modal = null; if (state.pro) openRecord(id); else openOppForm(id); break;
      case 'edit-opp': openOppForm(id); break;
      case 'del-opp': deleteRow('crm_opportunities', id, 'esta oportunidad'); break;
      case 'del-activity': deleteRow('crm_activities', id, 'esta actividad'); break;
      case 'drop-contact':
        if (state.modal) { state.modal.contact = null; state.modal.opp.member_id = null; state.modal.contactResults = null; repaintContactBox(); }
        break;
      case 'pick-contact': pickContact(id); break;
      case 'coach-contact': openInCoach(id); break;
      case 'dial': if (global.Dialer && global.Dialer.callMember) { state.record = null; render(); global.Dialer.callMember(a.getAttribute('data-member')); } break;
      case 'new-company': state.modal = { type: 'company', company: {} }; render(); break;
      case 'new-contact': state.modal = { type: 'contact' }; render(); break;
      case 'edit-company': state.modal = { type: 'company', company: Object.assign({}, companyById(id) || (state.detail && state.detail.company) || {}) }; render(); break;
      case 'del-company': deleteRow('crm_companies', id, 'esta cuenta (sus contactos siguen en tus listas)'); break;
      case 'open-company': state.modal = null; state.record = null; state.tab = 'accounts'; savePrefs(); loadDetail(id); break;
      case 'back': state.company = null; state.detail = null; render(); break;
      case 'more-tl': if (state.detail) { state.detail.limit = (state.detail.limit || 60) + 60; render(); } break;
      case 'new-task':
        state.modal = { type: 'task', oppId: a.getAttribute('data-opp') || null, memberId: a.getAttribute('data-member') || null, companyId: a.getAttribute('data-company') || (state.detail && state.company) || null };
        render(); break;
      case 'del-task': deleteRow('crm_tasks', id, 'esta tarea'); break;
      case 'native': openNative(); break;
      case 'native-tab': openNative(a.getAttribute('data-provider')); break;
      case 'native-sync': syncNativeNow(); break;
      case 'stages': state.modal = { type: 'stages', rows: state.stages.map(function (s) { return Object.assign({}, s); }) }; render(); break;
      case 'stage-add': syncStageRows(); state.modal.rows.splice(lastOpenIndex(state.modal.rows) + 1, 0, { id: null, name: 'Nueva etapa', probability: 50, kind: 'open' }); render(); break;
      case 'stage-up': case 'stage-down': moveStageRow(a.closest('[data-stage-row]'), act === 'stage-up' ? -1 : 1); break;
      case 'stage-del': deleteStage(id).then(function () { if (state.modal && state.modal.type === 'stages') { state.modal.rows = state.stages.map(function (s) { return Object.assign({}, s); }); render(); } }); break;
      case 'toggle-suggest': state.suggestOpen = !state.suggestOpen; render(); break;
      case 'suggest-create': createOpportunityFor(a.getAttribute('data-member')); break;
      case 'suggest-dismiss': dismissSuggestion(a.getAttribute('data-member')); break;
      case 'conv': openConversation('m:' + a.getAttribute('data-member')); break;
      case 'conv-key': openConversation(a.getAttribute('data-key')); break;
      case 'export-opps': exportOpps(); break;
      case 'export-companies': exportCompanies(); break;
      case 'import':
        if (!global.CRMImport) { toast('El importador no cargó. Recarga la página.', 'error'); break; }
        state.modal = { type: 'import', step: 'pick', kind: state.tab === 'accounts' ? 'companies' : state.tab === 'contacts' ? 'contacts' : 'opps' };
        render(); break;
      case 'quota': state.modal = { type: 'quota', userId: a.getAttribute('data-user') || null, month: a.getAttribute('data-month') || null }; render(); break;
      case 'bulk-delete': bulk('delete'); break;
      case 'bulk-clear': state.selected = {}; render(); break;
      case 'path': if (state.record) moveOpp(state.record.id, a.getAttribute('data-stage')); break;
      case 'mark': {
        var ro = state.record && oppById(state.record.id);
        if (!ro) break;
        var target = oppStages(ro).find(function (s) { return s.kind === a.getAttribute('data-kind'); });
        if (target) moveOpp(ro.id, target.id);
        break;
      }
      case 'step-done': if (state.record) { state.record.stepDone = true; render(); } break;
      case 'step-cancel': if (state.record) { state.record.stepDone = false; render(); } break;
      case 'goto-tab': goTo(a.getAttribute('data-tab-target')); break;
      case 'filter-opps': {
        state.fClosing = a.getAttribute('data-closing') || '';
        state.oppView = 'table'; state.oppFilter = 'open';
        goTo('opps'); break;
      }
      case 'set-period': state.period = a.getAttribute('data-period'); savePrefs(); render(); break;
    }
  }

  function lastOpenIndex(rows) { var idx = -1; rows.forEach(function (r, i) { if (r.kind === 'open') idx = i; }); return idx; }
  function syncStageRows() {
    var el = modalRoot();
    if (!state.modal || state.modal.type !== 'stages') return;
    var rows = Array.prototype.slice.call(el.querySelectorAll('[data-stage-row]'));
    rows.forEach(function (r, i) {
      var row = state.modal.rows[i];
      if (!row) return;
      row.name = r.querySelector('[name="stage_name"]').value;
      row.probability = Number(r.querySelector('[name="stage_prob"]').value) || 0;
    });
  }
  function moveStageRow(li, dir) {
    if (!li) return;
    syncStageRows();
    var rows = state.modal.rows;
    var lis = Array.prototype.slice.call(modalRoot().querySelectorAll('[data-stage-row]'));
    var i = lis.indexOf(li);
    var j = i + dir;
    if (j < 0 || j >= rows.length || rows[j].kind !== 'open') return;
    var tmp = rows[i]; rows[i] = rows[j]; rows[j] = tmp;
    render();
  }

  function onChange(e) {
    var t = e.target;
    if (t.matches('[data-move]')) { moveOpp(t.getAttribute('data-move'), t.value); return; }
    if (t.matches('[data-task]')) { toggleTask(t.getAttribute('data-task'), t.checked); return; }
    if (t.matches('[data-sel]')) { state.selected[t.getAttribute('data-sel')] = t.checked; render(); return; }
    if (t.matches('[data-selall]')) { var on = t.checked; state.selected = {}; if (on) filteredOpps().forEach(function (o) { state.selected[o.id] = true; }); render(); return; }
    if (t.matches('[data-bulk]')) { bulk(t.getAttribute('data-bulk'), t.value); return; }
    if (t.matches('[data-then-opp]')) { var h = t.form && t.form.querySelector('[name="then_opp"]'); if (h) h.value = t.checked ? '1' : ''; return; }
    if (t.matches('[data-kind-pick]')) { if (state.record) { state.record.kind = t.value; render(); } return; }
    if (t.matches('[data-imp-change]') && global.CRMImport) { global.CRMImport.onChange(importCtx(), t); return; }
    if (t.matches('[data-stage-pick]')) {
      var st = stageById(t.value);
      var box = t.form && t.form.querySelector('[data-lost-box]');
      if (box) box.hidden = !(st && st.kind === 'lost');
      return;
    }
    var f = t.getAttribute('data-field');
    if (f === 'oppFilter' || f === 'fStage' || f === 'fClosing' || f === 'fPriority') { state[f] = t.value; state.selected = {}; render(); return; }
    if (f === 'owner') { state.owner = t.value; state.selected = {}; savePrefs(); render(); return; }
    if (f === 'period') { state.period = t.value; savePrefs(); render(); return; }
    if (f === 'currency') { state.currency = t.value; render(); }
  }

  var searchTimer = null;
  function onInput(e) {
    var t = e.target;
    if (t.matches('[data-contact-q]')) {
      clearTimeout(contactTimer);
      contactTimer = setTimeout(function () { searchContacts(t.value); }, 220);
      return;
    }
    var f = t.getAttribute('data-field');
    if (f !== 'q' && f !== 'accQ' && f !== 'conQ') return;
    state[f] = t.value;
    clearTimeout(searchTimer);
    searchTimer = setTimeout(function () {
      var pos = t.selectionStart;
      if (f === 'conQ') loadContacts(); else render();
      var again = shell().querySelector('[data-field="' + f + '"]');
      if (again) { again.focus(); try { again.setSelectionRange(pos, pos); } catch (err) { /* nada */ } }
    }, f === 'conQ' ? 300 : 160);
  }
  function onFocusIn(e) {
    var t = e.target;
    if (t && t.matches && t.matches('[data-contact-q]') && !t.value.trim()) searchContacts('');
  }

  function onSubmit(e) {
    var form = e.target.closest('form[data-form]');
    if (!form) return;
    e.preventDefault();
    if (state.busy) return;
    var kind = form.getAttribute('data-form');
    if (kind === 'opp') saveOpp(form);
    else if (kind === 'company') saveCompany(form);
    else if (kind === 'task') saveTask(form);
    else if (kind === 'stages') saveStages(form);
    else if (kind === 'native') saveNative(form);
    else if (kind === 'quota') saveQuota(form);
    else if (kind === 'contact') saveContact(form);
    else if (kind === 'activity') logActivity(form);
    else if (kind === 'company-note') logCompanyNote(form);
    else if (kind === 'next-step') saveNextStep(form, false);
    else if (kind === 'next-step-done') { if (state.record) state.record.stepDone = false; saveNextStep(form, true); }
    else if (kind === 'import' && global.CRMImport) global.CRMImport.onSubmit(importCtx(), form);
    else if (kind === 'lost') {
      var f = formData(form);
      if (!f.lost_reason) { toast('Elige el motivo de pérdida.', 'error'); return; }
      if (f.lost_reason === 'otro' && (f.lost_note || '').trim().length < 3) { toast('Con «Otro», escribe cuál fue el motivo.', 'error'); return; }
      state.modal = null;
      moveOpp(f.id, f.stage_id, { lost_reason: f.lost_reason, lost_note: (f.lost_note || '').trim() || null, lost_competitor: (f.lost_competitor || '').trim() || null });
    }
  }

  function onKey(e) {
    if (e.key !== 'Escape') return;
    if (state.modal) { state.modal = null; render(); }
    else if (state.record) { state.record = null; render(); }
  }

  // Arrastrar y soltar (el <select> «Mover a…» de cada tarjeta es la alternativa con teclado).
  function onDragStart(e) {
    var card = e.target.closest && e.target.closest('[data-drag]');
    if (!card || card.getAttribute('draggable') !== 'true') return;
    state.dragId = card.getAttribute('data-drag');
    card.classList.add('dragging');
    try { e.dataTransfer.effectAllowed = 'move'; e.dataTransfer.setData('text/plain', state.dragId); } catch (err) { /* nada */ }
  }
  function onDragOver(e) {
    var col = e.target.closest && e.target.closest('[data-drop]');
    if (!col || !state.dragId) return;
    e.preventDefault();
    Array.prototype.forEach.call(shell().querySelectorAll('.crm-col.over'), function (c) { if (c !== col) c.classList.remove('over'); });
    col.classList.add('over');
  }
  function onDrop(e) {
    var col = e.target.closest && e.target.closest('[data-drop]');
    var id = state.dragId;
    state.dragId = null;
    Array.prototype.forEach.call(shell().querySelectorAll('.crm-col.over, .crm-card.dragging'), function (c) { c.classList.remove('over', 'dragging'); });
    if (!col || !id) return;
    e.preventDefault();
    moveOpp(id, col.getAttribute('data-drop'));
  }
  function onDragEnd() {
    state.dragId = null;
    var el = shell();
    if (el) Array.prototype.forEach.call(el.querySelectorAll('.crm-col.over, .crm-card.dragging'), function (c) { c.classList.remove('over', 'dragging'); });
  }
  function onImgError(e) {
    var img = e.target;
    if (img && img.tagName === 'IMG' && img.hasAttribute('data-fallback')) {
      var span = img.parentNode;
      if (span) span.textContent = img.getAttribute('data-fallback');
    }
  }

  function bindTo(el) {
    el.addEventListener('click', onClick);
    el.addEventListener('change', onChange);
    el.addEventListener('input', onInput);
    el.addEventListener('focusin', onFocusIn);
    el.addEventListener('submit', onSubmit);
    el.addEventListener('dragstart', onDragStart);
    el.addEventListener('dragover', onDragOver);
    el.addEventListener('drop', onDrop);
    el.addEventListener('dragend', onDragEnd);
    el.addEventListener('error', onImgError, true);
  }
  var bound = false;
  function bind() {
    var el = shell();
    if (!el || bound) return;
    bound = true;
    bindTo(el);
    document.addEventListener('keydown', onKey);
  }

  function show() {
    loadPrefs();
    bind();
    if (!state.loaded && !state.loading) load();
    else render();
  }
  function navToCrm() {
    var item = document.querySelector('.nav-item[data-page="crm"]');
    if (item && typeof global.nav === 'function') global.nav(item, 'crm');
  }
  function openCompany(id) { state.tab = 'accounts'; show(); loadDetail(id); }

  // ─── Estilos base (movimiento y responsive: css/ux.css § CRM) ─────────────
  function ensureStyle() {
    if (document.getElementById('crm-style')) return;
    var st = document.createElement('style');
    st.id = 'crm-style';
    st.textContent = [
      '.crm-wrap{padding:20px 24px 80px;display:flex;flex-direction:column;gap:14px;min-width:0}',
      '.crm-head{display:flex;justify-content:space-between;align-items:center;gap:12px;flex-wrap:wrap}',
      '.crm-tabs{display:inline-flex;gap:4px;padding:4px;border-radius:999px;background:var(--surface2);border:1px solid var(--hair);max-width:100%;overflow-x:auto;scrollbar-width:none}',
      '.crm-tab{border:0;background:transparent;color:var(--ink-3);font:inherit;font-size:13px;font-weight:600;padding:7px 14px;border-radius:999px;cursor:pointer;display:inline-flex;gap:6px;align-items:center;white-space:nowrap}',
      '.crm-tab.on{background:var(--surface-raised);color:var(--ink);box-shadow:var(--shadow-1)}',
      '.crm-tab-n{font-size:11px;font-weight:700;color:var(--module-accent,var(--accent));font-variant-numeric:tabular-nums}',
      '.crm-actions{display:flex;gap:8px;align-items:center;flex-wrap:wrap}',
      '.crm-seg{display:inline-flex;border:1px solid var(--hair);border-radius:999px;overflow:hidden}',
      '.crm-seg button{border:0;background:transparent;color:var(--ink-3);font:inherit;font-size:12px;font-weight:600;padding:6px 12px;cursor:pointer}',
      '.crm-seg button.on{background:var(--surface3);color:var(--ink)}',
      '.crm-toolbar{display:flex;gap:8px;flex-wrap:wrap;align-items:center}',
      '.crm-input{font:inherit;font-family:var(--font-sans);font-size:13px;color:var(--ink);background:var(--surface);border:1px solid var(--hair-3);border-radius:var(--r-sm);padding:8px 10px;min-width:0;width:100%;box-sizing:border-box}',
      '.crm-input:focus{outline:2px solid var(--accent-soft);border-color:var(--accent)}',
      '.crm-search{flex:1 1 280px;width:auto}',
      '.crm-select{width:auto}.crm-select-sm{padding:5px 8px;font-size:12px;width:auto}',
      '.crm-muted{color:var(--ink-3);font-size:12px}.crm-block{display:block}.crm-nowrap{white-space:nowrap}.crm-grow{flex:1;min-width:0}',
      '.crm-late{color:var(--red)!important;font-weight:600}',
      '.crm-error{padding:10px 12px;border-radius:var(--r-md);border:1px solid var(--red);color:var(--red);background:var(--red-soft);font-size:13px}',
      '.crm-warn{padding:10px 12px;border-radius:var(--r-md);border:1px solid var(--hair-3);color:var(--ink-2);background:var(--surface2);font-size:12.5px}',
      '.crm-loading{padding:40px;text-align:center;color:var(--ink-3)}',
      '.crm-link{border:0;background:none;padding:0;font:inherit;color:var(--ink);font-weight:600;cursor:pointer;text-align:left}',
      '.crm-link:hover{color:var(--accent)}',
      '.crm-sr{position:absolute;width:1px;height:1px;overflow:hidden;clip:rect(0 0 0 0);white-space:nowrap}',
      '.crm-suggest{border:1px solid var(--hair);border-radius:var(--r-lg);background:var(--surface);overflow:hidden}',
      '.crm-suggest-h{display:flex;gap:10px;align-items:center;width:100%;border:0;background:transparent;font:inherit;font-size:13px;color:var(--ink-2);padding:12px 14px;cursor:pointer;text-align:left}',
      '.crm-suggest-dot{width:8px;height:8px;border-radius:50%;background:var(--green);flex:0 0 8px;box-shadow:0 0 0 4px var(--green-soft)}',
      '.crm-suggest-cta{margin-left:auto;font-weight:700;color:var(--accent)}',
      '.crm-suggest-note{margin:0 14px 8px}',
      '.crm-suggest-list{list-style:none;margin:0;padding:0 8px 10px;display:flex;flex-direction:column;gap:6px}',
      '.crm-suggest-list li{display:flex;gap:10px;align-items:center;flex-wrap:wrap;padding:8px 8px;border-radius:var(--r-md);background:var(--surface2)}',
      '.crm-suggest-who{flex:1 1 220px;min-width:0;display:flex;flex-direction:column}',
      '.crm-row-actions{display:flex;gap:6px;flex-wrap:wrap;margin-left:auto}',
      '.crm-board{display:grid;grid-auto-flow:column;grid-auto-columns:minmax(260px,1fr);gap:12px;overflow-x:auto;padding-bottom:8px;align-items:start}',
      '.crm-col{background:var(--surface2);border:1px solid var(--hair);border-radius:var(--r-lg);display:flex;flex-direction:column;min-height:200px;max-height:74vh}',
      '.crm-col.over{border-color:var(--module-accent,var(--accent));background:var(--accent-soft-2)}',
      '.crm-col-h{padding:10px 12px 8px;border-bottom:1px solid var(--hair)}',
      '.crm-col-t{display:flex;justify-content:space-between;gap:8px;font-size:13px;font-weight:700;color:var(--ink)}',
      '.crm-col-n{font-size:11.5px;color:var(--ink-3);font-variant-numeric:tabular-nums}',
      '.crm-col-sub{font-size:12px;color:var(--ink-2);margin-top:2px;font-variant-numeric:tabular-nums}',
      '.crm-col-w{font-size:11.5px;color:var(--ink-3);margin-top:1px;font-variant-numeric:tabular-nums}',
      '.crm-col-won .crm-col-t{color:var(--green)}.crm-col-lost .crm-col-t{color:var(--red)}',
      '.crm-col-body{padding:8px;display:flex;flex-direction:column;gap:8px;overflow-y:auto}',
      '.crm-col-empty{font-size:12px;color:var(--ink-4);text-align:center;padding:18px 6px;border:1px dashed var(--hair-3);border-radius:var(--r-md)}',
      '.crm-card{background:var(--surface-raised);border:1px solid var(--hair);border-radius:var(--r-md);box-shadow:var(--shadow-1);display:flex;flex-direction:column}',
      '.crm-card-hot{border-left:3px solid var(--red)}',
      '.crm-card-main{border:0;background:transparent;font:inherit;text-align:left;padding:10px 12px 6px;cursor:pointer;display:flex;flex-direction:column;gap:2px;color:var(--ink)}',
      '.crm-card-top{display:flex;gap:8px;align-items:flex-start;justify-content:space-between}',
      '.crm-card-t{font-size:13px;font-weight:650;line-height:1.3}',
      '.crm-card-co{font-size:12px;color:var(--ink-3)}',
      '.crm-card-amt{font-size:13px;font-weight:700;font-variant-numeric:tabular-nums;margin-top:2px}',
      '.crm-card-step{font-size:12px;color:var(--ink-2);margin-top:3px;line-height:1.35}',
      '.crm-card-nostep{color:var(--ink-4);font-style:italic}',
      '.crm-card-meta{display:flex;flex-wrap:wrap;gap:4px 10px;font-size:11.5px;color:var(--ink-3);margin-top:3px}',
      '.crm-hot{color:var(--red);font-weight:600}.crm-idle{color:var(--gold,#b7791f);font-weight:600}',
      '.crm-av{flex:0 0 22px;width:22px;height:22px;border-radius:50%;background:var(--accent-soft);color:var(--accent);font-size:10px;font-weight:700;display:inline-flex;align-items:center;justify-content:center}',
      '.crm-move{padding:0 10px 8px}',
      '.crm-move-sel{width:100%;font:inherit;font-family:var(--font-sans);font-size:11.5px;color:var(--ink-3);background:transparent;border:1px solid var(--hair);border-radius:var(--r-sm);padding:3px 6px}',
      '.crm-table-wrap{overflow-x:auto}',
      '.crm-table{width:100%;border-collapse:collapse;font-size:13px}',
      '.crm-table th{text-align:left;font-size:11.5px;font-weight:600;color:var(--ink-3);border-bottom:1px solid var(--hair);white-space:nowrap}',
      '.crm-table td{border-bottom:1px solid var(--hair-2);vertical-align:top}',
      '.crm-table .num{text-align:right;font-variant-numeric:tabular-nums;white-space:nowrap}',
      '.crm-table tr.crm-sel td{background:var(--accent-soft-2)}',
      '.crm-chk{width:28px}.crm-chk input{width:15px;height:15px;accent-color:var(--accent);cursor:pointer}',
      '.crm-sort{border:0;background:none;padding:0;font:inherit;color:inherit;cursor:pointer;font-weight:600}',
      '.crm-step-cell{max-width:240px}',
      '.crm-bulk{display:flex;gap:10px;align-items:center;flex-wrap:wrap;padding:8px 12px;border-radius:var(--r-md);background:var(--accent-soft-2);border:1px solid var(--accent-soft);font-size:12.5px;color:var(--ink-2)}',
      '.crm-bulk label{display:inline-flex;gap:6px;align-items:center}',
      '.crm-totals span{color:var(--ink-4)}',
      '.crm-co{display:flex;gap:10px;align-items:center}',
      '.crm-logo{width:30px;height:30px;flex:0 0 30px;border-radius:8px;background:var(--surface3);color:var(--ink-3);display:inline-flex;align-items:center;justify-content:center;font-weight:700;font-size:13px;overflow:hidden}',
      '.crm-logo img{width:100%;height:100%;object-fit:contain;background:#fff}',
      '.crm-detail{display:flex;flex-direction:column;gap:14px}',
      '.crm-back{align-self:flex-start}',
      '.crm-detail-h{display:flex;gap:14px;align-items:flex-start;flex-wrap:wrap}',
      '.crm-detail-h .crm-logo{width:48px;height:48px;flex-basis:48px;border-radius:12px;font-size:18px}',
      '.crm-detail-ttl{flex:1 1 260px;min-width:0}',
      '.crm-detail-ttl h2{margin:0;font-size:20px;font-weight:700;color:var(--ink)}',
      '.crm-chips{display:flex;flex-wrap:wrap;gap:6px 14px;font-size:12.5px;color:var(--ink-3);margin-top:4px}',
      '.crm-chips a{color:var(--accent)}',
      '.crm-detail-actions{display:flex;gap:8px;flex-wrap:wrap}',
      '.crm-detail-grid,.crm-rec-grid{display:grid;grid-template-columns:minmax(0,1.6fr) minmax(0,1fr);gap:14px;align-items:start}',
      '.crm-detail-main,.crm-detail-side,.crm-rec-main,.crm-rec-side{display:flex;flex-direction:column;gap:14px;min-width:0}',
      '.crm-panel{background:var(--surface);border:1px solid var(--hair);border-radius:var(--r-lg);padding:14px 16px}',
      '.crm-panel h3{margin:0 0 10px;font-size:13.5px;font-weight:700;color:var(--ink);display:flex;gap:6px;align-items:baseline}',
      '.crm-add{color:var(--accent);font-size:12.5px}',
      '.crm-mini{list-style:none;margin:0;padding:0;display:flex;flex-direction:column;gap:8px}',
      '.crm-mini li{display:flex;gap:8px;align-items:center;flex-wrap:wrap;font-size:13px}',
      '.crm-timeline{list-style:none;margin:0;padding:0;display:flex;flex-direction:column;gap:12px}',
      '.crm-timeline li{display:flex;gap:10px}',
      '.crm-tl-ic{flex:0 0 26px;height:26px;border-radius:50%;background:var(--surface2);border:1px solid var(--hair);display:inline-flex;align-items:center;justify-content:center;font-size:11px;color:var(--ink-3);font-weight:700}',
      '.crm-tl-in .crm-tl-ic,.crm-tl-won .crm-tl-ic{color:var(--green);background:var(--green-soft)}',
      '.crm-tl-lost .crm-tl-ic,.crm-tl-warn .crm-tl-ic{color:var(--red);background:var(--red-soft)}',
      '.crm-tl-signal .crm-tl-ic,.crm-tl-deal .crm-tl-ic,.crm-tl-act .crm-tl-ic{color:var(--accent);background:var(--accent-soft)}',
      '.crm-tl-meeting .crm-tl-ic{color:var(--cyan);background:var(--cyan-soft)}',
      '.crm-tl-body{min-width:0;flex:1}',
      '.crm-tl-t{font-size:13px;font-weight:600;color:var(--ink)}',
      '.crm-tl-b{font-size:12.5px;color:var(--ink-2);white-space:pre-wrap;word-break:break-word;margin:2px 0}',
      '.crm-dl{display:grid;grid-template-columns:auto 1fr;gap:6px 12px;margin:0;font-size:12.5px}',
      '.crm-dl dt{color:var(--ink-3)}.crm-dl dd{margin:0;color:var(--ink);word-break:break-word}',
      '.crm-desc{font-size:12.5px;color:var(--ink-2);white-space:pre-wrap;margin:10px 0 0}',
      '.crm-signals{list-style:none;margin:0;padding:0;display:flex;flex-direction:column;gap:10px}',
      '.crm-tasks{list-style:none;margin:0;padding:0;display:flex;flex-direction:column;gap:8px}',
      '.crm-task{display:flex;gap:10px;align-items:flex-start}',
      '.crm-task.done .crm-task-t{text-decoration:line-through;color:var(--ink-3)}',
      '.crm-task-t{font-size:13px;font-weight:600;color:var(--ink)}',
      '.crm-check{position:relative;padding-top:2px}.crm-check input{width:16px;height:16px;accent-color:var(--green);cursor:pointer}',
      '.crm-quicklog{display:flex;gap:6px;margin:0 0 12px;flex-wrap:wrap}.crm-quicklog .crm-input:not(select){flex:1 1 220px;width:auto}',
      '.crm-kpis{display:grid;grid-template-columns:repeat(auto-fill,minmax(170px,1fr));gap:10px}',
      '.crm-kpi{background:var(--surface);border:1px solid var(--hair);border-radius:var(--r-lg);padding:12px 14px;display:flex;flex-direction:column;gap:2px;min-width:0}',
      '.crm-kpi-l{font-size:11.5px;color:var(--ink-3);font-weight:600}',
      '.crm-kpi-v{font-size:22px;font-weight:700;color:var(--ink);font-variant-numeric:tabular-nums;line-height:1.2;overflow-wrap:anywhere}',
      '.crm-kpis-sm .crm-kpi-v{font-size:17px}',
      '.crm-kpi-s{font-size:11.5px;color:var(--ink-3);overflow-wrap:anywhere}',
      '.crm-overlay{position:fixed;inset:0;z-index:1250;background:rgba(6,8,14,.42);display:flex;align-items:flex-start;justify-content:center;padding:6vh 16px 16px;overflow-y:auto}',
      '.crm-modal{width:min(680px,100%);background:var(--surface-raised);border:1px solid var(--hair);border-radius:var(--r-xl);box-shadow:var(--glass-shadow-lg,var(--shadow-3));padding:20px 22px}',
      '.crm-modal-wide{width:min(920px,100%)}',
      '.crm-modal h2{margin:0 0 12px;font-size:17px;font-weight:700;color:var(--ink)}',
      '.crm-modal h3{margin:14px 0 6px;font-size:13px;font-weight:700;color:var(--ink)}',
      '.crm-form{display:grid;grid-template-columns:1fr 1fr;gap:10px 12px}',
      '.crm-field{display:flex;flex-direction:column;gap:4px;font-size:12px;color:var(--ink-3);min-width:0}',
      '.crm-field.full,.crm-lost-box.full,.crm-toggle.full{grid-column:1/-1}',
      '.crm-contact-results{display:flex;flex-direction:column;gap:4px}',
      '.crm-contact-results:empty{display:none}',
      '.crm-contact-results p{margin:2px 0;font-size:12.5px}',
      '.crm-contact-opt{display:flex;flex-direction:column;gap:1px;text-align:left;font:inherit;font-size:13px;color:var(--ink);padding:7px 10px;border:1px solid var(--hair);border-radius:var(--r-sm);background:var(--surface2);cursor:pointer}',
      '.crm-contact-opt:hover,.crm-contact-opt:focus-visible{border-color:var(--accent)}',
      '.crm-contact-opt span{font-size:12px}',
      '.crm-coach-link{color:var(--accent);margin-left:8px}',
      '.crm-contact-chip{font-size:13px;color:var(--ink);padding:8px 10px;border-radius:var(--r-sm);background:var(--surface2)}',
      '.crm-lost-box{border:1px solid var(--red);background:var(--red-soft);border-radius:var(--r-md);padding:10px 12px}',
      '.crm-lost-note{font-size:12px;color:var(--ink-2);margin:0 0 8px}',
      '.crm-modal-f,.crm-drawer-f{display:flex;gap:8px;align-items:center;flex-wrap:wrap;margin-top:16px;padding-top:12px;border-top:1px solid var(--hair)}',
      '.crm-danger{color:var(--red)!important}',
      '.crm-stage-list{list-style:none;margin:10px 0;padding:0;display:flex;flex-direction:column;gap:8px}',
      '.crm-stage-row{display:grid;grid-template-columns:1fr 88px auto;gap:8px;align-items:center}',
      '.crm-stage-note{grid-column:1/-1;margin-top:-4px}',
      '.crm-prob{display:flex;align-items:center;gap:4px;font-size:12px;color:var(--ink-3)}',
      '.crm-stage-btns{display:flex;gap:4px}',
      '.crm-ext{display:inline-flex;align-items:center;font-size:10.5px;font-weight:700;letter-spacing:.02em;color:var(--accent);background:var(--accent-soft);border-radius:999px;padding:2px 8px;text-decoration:none}',
      '.crm-card-ext{padding:0 12px 6px}',
      '.crm-toggle{display:flex;gap:8px;align-items:center;font-size:13px;color:var(--ink);margin:6px 0;text-transform:none;letter-spacing:0;font-family:var(--font-sans);font-weight:500}',
      '.crm-native-tabs{margin-bottom:10px}',
      '.crm-map td{padding:6px 4px}',
      // Ficha (panel lateral)
      '.crm-drawer-overlay{position:fixed;inset:0;z-index:1200;background:rgba(6,8,14,.32)}',
      '.crm-drawer{position:fixed;top:0;right:0;bottom:0;z-index:1201;width:min(980px,100vw);background:var(--surface-raised);border-left:1px solid var(--hair);box-shadow:var(--glass-shadow-lg,var(--shadow-3));display:flex;flex-direction:column;outline:none}',
      '.crm-drawer-h{display:flex;gap:12px;align-items:flex-start;padding:16px 20px 10px}',
      '.crm-drawer-h h2{margin:2px 0 4px;font-size:19px;font-weight:700;color:var(--ink);display:flex;gap:8px;align-items:center;flex-wrap:wrap}',
      '.crm-rec-facts{display:flex;flex-wrap:wrap;gap:4px 16px;font-size:12.5px;color:var(--ink-2);font-variant-numeric:tabular-nums}',
      '.crm-rec-amt{font-weight:700;color:var(--ink);font-size:14px}',
      '.crm-path{display:flex;gap:2px;padding:0 20px 12px;overflow-x:auto;scrollbar-width:thin}',
      '.crm-path-step{flex:1 0 auto;border:0;font:inherit;font-size:12px;font-weight:600;padding:8px 14px;background:var(--surface2);color:var(--ink-3);cursor:pointer;clip-path:polygon(0 0,calc(100% - 9px) 0,100% 50%,calc(100% - 9px) 100%,0 100%,9px 50%);white-space:nowrap}',
      '.crm-path-step:first-child{clip-path:polygon(0 0,calc(100% - 9px) 0,100% 50%,calc(100% - 9px) 100%,0 100%);border-radius:999px 0 0 999px}',
      '.crm-path-step.done{background:var(--accent-soft);color:var(--accent)}',
      '.crm-path-step.on{background:var(--accent);color:#fff}',
      '.crm-path-won.on{background:var(--green)}.crm-path-lost.on{background:var(--red)}',
      '.crm-path-step:disabled{cursor:default}',
      '.crm-drawer-body{flex:1;overflow-y:auto;padding:4px 20px 16px}',
      '.crm-drawer-f{margin:0;padding:12px 20px;background:var(--surface-raised)}',
      '.crm-next{border-left:3px solid var(--accent)}.crm-next-late{border-left-color:var(--red)}.crm-next-none{border-left-color:var(--gold,#b7791f)}',
      '.crm-next-form{display:flex;gap:6px;flex-wrap:wrap;align-items:center}.crm-next-form .crm-input:not(.crm-date){flex:1 1 260px;width:auto}.crm-date{width:auto;flex:0 0 150px}',
      '.crm-next-new{margin-top:8px;padding-top:8px;border-top:1px dashed var(--hair-3)}',
      '.crm-composer{display:flex;flex-direction:column;gap:8px}',
      '.crm-composer-row{display:flex;gap:6px;flex-wrap:wrap;align-items:center}.crm-dur{width:96px}',
      '.crm-kinds{display:flex;gap:4px;flex-wrap:wrap}',
      '.crm-kind{display:inline-flex;gap:5px;align-items:center;font-size:12px;font-weight:600;color:var(--ink-3);padding:5px 10px;border:1px solid var(--hair);border-radius:999px;cursor:pointer}',
      '.crm-kind input{position:absolute;opacity:0;pointer-events:none}',
      '.crm-kind.on{background:var(--accent-soft);color:var(--accent);border-color:var(--accent-soft)}',
      '.crm-kind:focus-within{outline:2px solid var(--accent-soft)}',
      '.crm-person{display:flex;flex-direction:column;gap:4px;font-size:13px}.crm-person .crm-row-actions{margin:4px 0 0}',
      '@media (max-width:840px){.crm-rec-grid{grid-template-columns:1fr}.crm-drawer{width:100vw}.crm-form{grid-template-columns:1fr}}',
    ].join('\n');
    document.head.appendChild(st);
  }

  function boot() {
    loadPrefs();
    var page = document.getElementById('page-crm');
    if (page) {
      if (page.classList.contains('active')) show();
      new MutationObserver(function () {
        if (page.classList.contains('active')) show();
        else if (state.modal || state.record) { state.modal = null; state.record = null; modalRoot().innerHTML = ''; lastOverlay = ''; }
      }).observe(page, { attributes: true, attributeFilter: ['class'] });
    }
    setTimeout(refreshBadge, 1500);
  }

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', boot);
  else boot();

  global.crm = {
    LOST_REASONS: LOST_REASONS,
    CURRENCIES: CURRENCIES,
    show: show,
    reload: load,
    openCompany: openCompany,
    openOpportunity: function (id) {
      navToCrm();
      if (state.tab === 'home' || state.tab === 'forecast') state.tab = 'opps';
      show();
      var go = function () { if (state.pro) openRecord(id); else openOppForm(id); };
      if (state.loaded) go();
      else { var tries = 0; var iv = setInterval(function () { tries++; if (state.loaded || tries > 40) { clearInterval(iv); if (state.loaded) go(); } }, 150); }
    },
    goTo: function (tab) { navToCrm(); show(); if (TABS.indexOf(tab) >= 0) goTo(tab); },
    createOpportunityFor: function (memberId, opts) {
      navToCrm();
      state.tab = 'opps';
      show();
      return createOpportunityFor(memberId, opts);
    },
    refreshBadge: refreshBadge,
  };
})(window);
