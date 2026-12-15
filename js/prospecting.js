/**
 * js/prospecting.js — Prospecting workspace UI (Buscar / Listas / Campañas)
 * ─────────────────────────────────────────────────────────────────────────────
 * Self-contained view module. Renders into #prospecting-shell (inside
 * #page-pro-main). Lazy: the first call to window.prospecting.show(tabId)
 * builds the shell (3 panes, no in-page tab bar — navigation between panes
 * is driven entirely by the left sidebar, which calls show(tabId) directly,
 * to avoid duplicating nav UI).
 *
 * El journey es lineal: Buscar → Listas → Campañas.
 *   "Buscar"   = filtros + resultados de personas (Apollo por apollo-proxy).
 *   "Listas"   = las listas guardadas Y el CRM: la pseudo-lista «Todos los
 *                contactos» (id '__all__') muestra a todos los miembros de
 *                todas las listas con filtros (texto / estado / lista), y
 *                cada lista real tiene el CTA «Crear campaña con esta lista».
 *   "Campañas" = js/campaigns.js (canales + campañas + respuestas), montado
 *                en el pane que este shell le reserva.
 * Las pestañas Resumen, Contactos, Secuencias, Bandeja y Generador de
 * mensajes IA se retiraron el 2026-09-03; el hilo de Gmail se abre desde
 * Campañas → Respuestas (openThread). Los ids viejos siguen resolviendo a la
 * pestaña correcta.
 * Desde el 2026-09-15 aquí NO se generan mensajes IA: un mensaje pertenece a
 * una campaña y a un paso (campaign_messages), no a un lead de una lista. Ver
 * js/campaigns.js.
 *
 * Public API (window.prospecting):
 *   show(tabId)                 // 'busqueda'|'listas'|'campanas' (ids viejos → alias)
 *   goTab(tabId)                // navega vía el sidebar (mantiene el resaltado)
 *   refreshBadge()              // updates #nav-listas-badge with list count
 *   openEditContact(member, onSaved)
 *   confirm(opts) · h(tag, attrs, ...children) · emptyHtml(icon, title, sub)
 *   openThread({ threadId, contactEmail, since, subject, contactName, contactId?, fromEmail?, body?, replied?, onSent? })
 *   gmailStatus() → Promise<{connected, email?}> · connectGmail() · disconnectGmail()
 *
 * Data layer: window.prospectingData (built in parallel — referenced lazily
 * inside handlers, never at parse time). All user-visible copy is neutral
 * Latin-American Spanish. Every dynamic string goes through window.escHtml,
 * every dynamic href through window.safeUrl. No demo data, ever.
 */
(function () {
  'use strict';

  // ── Module state ───────────────────────────────────────────────────────
  var state = {
    built: false,
    activeTab: null,
    shell: null,
    panes: {},
    cache: { lists: null, accounts: null, savedSearches: null },
    gmail: null,                 // último gmail_accounts leído (gmailStatus)
    search: {
      filters: null,
      searchError: null,
      loading: false,
      hasSearched: false,
      page: 1,
      perPage: 25,
      // Buffer de filas crudas de Apollo (sin filtrar) + cursor de su paginación.
      // La UI corta páginas de `perPage` filas VISIBLES sobre este buffer.
      buf: [],
      payload: null,
      payloadSig: null,
      apolloPage: 0,
      apolloDone: false,
      apolloTotal: 0,
      apolloPartial: false,
      hitFetchCap: false,
      crumbs: [],
      excluded: null,
      pageRows: [],
      rowsByKey: new Map(),
      selectedRows: new Map(),
      panelHost: null,
      resultsEl: null,
      searchBtn: null,
      badgeSecs: [],
      refreshSavedSearches: null,
      recoHost: null,
      reco: { running: false, msg: '', note: '' },
    },
    listas: {
      leftEl: null, rightEl: null,
      activeListId: null,      // id de lista, o ALL_LIST_ID (pseudo-lista «Todos los contactos»)
      members: [], selected: new Set(),
      loadingLists: false, listsError: null,
      loadingMembers: false, membersError: null,
      // Filtros del CRM (solo en «Todos los contactos»)
      q: '', cf: emptyColFilters(),
      channel: null,           // suscripción realtime a prospect_list_members
      refreshTimer: null, filterTimer: null,
      refreshing: false, refreshQueued: false, refreshLists: false,
      // Enriquecimiento en el navegador (respaldo si enrich-list no está
      // desplegada): [{ lists: {listId: {done,total}} }] + ids en curso.
      enrichJobs: [], enrichingIds: new Set(),
      // Cola del servidor leída de la base: {listId: n en cola}; el máximo
      // visto por lista (para la barra) y un timer de sondeo de respaldo.
      enrichQueue: {}, enrichBaseline: {}, enrichQueueSeen: {}, enrichPollTimer: null,
      // Investigación previa por lead: paneles abiertos, borradores de notas
      // (sobreviven a los refrescos por realtime hasta que se guardan),
      // timers de guardado y corridas de IA en curso desde esta pestaña.
      researchOpen: new Set(), notesDraft: {}, notesTimers: {}, notesSaving: {}, researching: new Set(),
      meetingQuality: {},      // member_id → veredicto del cliente (lead_meetings)
      // Champions (tabla champion_watch, pestaña Champions del Radar): member id
      // → { id, state }. null = la migración no está aplicada (sin estrella).
      champions: {},
      // ¿Está en WhatsApp? Lo aprendido de los envíos (whatsapp_reachability,
      // Map phone_key → fila) que junto al plan de numeración pinta el
      // indicador del teléfono (js/phone-lines.js). null = aún no se leyó.
      waLearned: null,
    },
  };

  var TABS = [
    { id: 'busqueda',   label: 'Buscar' },
    { id: 'listas',     label: 'Listas' },
    { id: 'campanas',   label: 'Campañas' },
  ];

  // Pseudo-lista: todos los miembros de todas las listas (el CRM).
  var ALL_LIST_ID = '__all__';

  // 14 valid department keys for organization_department_or_subdepartment_counts
  var DEPT_OPTIONS = [
    { value: 'c_suite',                        label: 'C-Suite' },
    { value: 'product_management',             label: 'Product Management' },
    { value: 'master_engineering_technical',   label: 'Ingeniería' },
    { value: 'design',                         label: 'Diseño' },
    { value: 'education',                      label: 'Educación' },
    { value: 'master_finance',                 label: 'Finanzas' },
    { value: 'master_human_resources',         label: 'RR.HH.' },
    { value: 'master_information_technology',  label: 'TI' },
    { value: 'master_legal',                   label: 'Legal' },
    { value: 'master_marketing',               label: 'Marketing' },
    { value: 'medical_health',                 label: 'Salud' },
    { value: 'master_operations',              label: 'Operaciones' },
    { value: 'master_sales',                   label: 'Ventas' },
    { value: 'consulting',                     label: 'Consultoría' },
  ];

  var EMAIL_STATUS_OPTIONS = [
    { value: 'verified',         label: 'Verificado' },
    { value: 'unverified',       label: 'No verificado' },
    { value: 'likely to engage', label: 'Probable respuesta' },
    { value: 'unavailable',      label: 'No disponible' },
  ];

  var INDUSTRY_GROUP_LABELS = {
    Tech: 'Tecnología', Finance: 'Finanzas', Media: 'Media & Marketing',
    Health: 'Salud', Education: 'Educación', Retail: 'Retail & Consumo',
    RealEstate: 'Inmobiliario & Construcción', Manufacturing: 'Manufactura',
    Services: 'Servicios', Logistics: 'Logística & Viajes', Energy: 'Energía',
    PublicSector: 'Sector público',
  };

  // Cargos sugeridos en el desplegable de «Cargos» (se puede escribir cualquier otro).
  // Apollo busca el texto del cargo tal cual: van en español y en inglés.
  var TITLE_SUGGESTIONS = [
    'CEO', 'Gerente General', 'Director General', 'Fundador', 'Cofundador', 'Founder', 'Co-Founder', 'Owner', 'Dueño', 'Presidente', 'Socio', 'Partner',
    'COO', 'Director de Operaciones', 'Gerente de Operaciones', 'Operations Manager',
    'CFO', 'Chief Financial Officer', 'Director Financiero', 'Gerente de Finanzas', 'Gerente de Administración y Finanzas', 'Controller', 'Tesorero',
    'CTO', 'Chief Technology Officer', 'CIO', 'Chief Information Officer', 'Director de Tecnología', 'Gerente de TI', 'Gerente de Sistemas', 'Head of IT', 'IT Manager', 'CISO', 'Gerente de Seguridad de la Información',
    'CMO', 'Chief Marketing Officer', 'Director de Marketing', 'Gerente de Marketing', 'Marketing Manager', 'Head of Marketing', 'Gerente de Marca', 'Brand Manager', 'Gerente de Marketing Digital', 'Growth Manager',
    'CRO', 'Chief Revenue Officer', 'Director Comercial', 'Gerente Comercial', 'Director de Ventas', 'Gerente de Ventas', 'Sales Manager', 'VP of Sales', 'Head of Sales', 'Gerente de Desarrollo de Negocios', 'Business Development Manager', 'Key Account Manager', 'Gerente de Cuentas Clave',
    'Chief Customer Officer', 'Gerente de Experiencia del Cliente', 'Customer Success Manager', 'Gerente de Servicio al Cliente',
    'CHRO', 'Director de Recursos Humanos', 'Gerente de Recursos Humanos', 'HR Manager', 'Head of People', 'Gerente de Talento',
    'Gerente de Compras', 'Jefe de Compras', 'Procurement Manager', 'Director de Abastecimiento',
    'Gerente de Logística', 'Gerente de Supply Chain', 'Supply Chain Manager', 'Gerente de Planta', 'Gerente de Producción',
    'Gerente de Producto', 'Product Manager', 'Head of Product', 'CPO',
    'Gerente de Innovación', 'Chief Digital Officer', 'Gerente de Transformación Digital',
    'Gerente Legal', 'General Counsel', 'Director Jurídico', 'Gerente de Cumplimiento', 'Compliance Officer',
    'Gerente de Proyectos', 'Project Manager', 'Gerente de Ecommerce', 'Ecommerce Manager', 'Gerente de Canales',
    'Gerente Regional', 'Country Manager', 'Gerente de Sucursal',
  ];

  // ── Tiny utils (lazy references to globals; never at parse time) ───────
  function pd() {
    var d = window.prospectingData;
    if (!d) throw new Error('El módulo de datos de prospección aún no está cargado. Recarga la página.');
    return d;
  }
  function enums() { return window.APOLLO_ENUMS || {}; }
  function esc(s) { return window.escHtml ? window.escHtml(s) : String(s == null ? '' : s).replace(/[&<>"']/g, ''); }
  function sUrl(u) { return window.safeUrl ? window.safeUrl(u) : '#'; }
  function toast(msg, type) {
    if (window.uiHelpers && window.uiHelpers.toast) window.uiHelpers.toast(msg, type || 'info');
    else console.warn('[prospecting]', msg);
  }
  function btnLoading(btn, text) {
    if (window.uiHelpers && window.uiHelpers.setButtonLoading) return window.uiHelpers.setButtonLoading(btn, text);
    return function () {};
  }
  function errMsg(e) { return (e && e.message) ? e.message : 'Error inesperado'; }
  function guarded(fn) {
    return function (ev) {
      try {
        var r = fn(ev);
        if (r && typeof r.catch === 'function') r.catch(function (err) { console.error('[prospecting]', err); toast(errMsg(err), 'error'); });
      } catch (err) { console.error('[prospecting]', err); toast(errMsg(err), 'error'); }
    };
  }
  function fmtNum(n) {
    var x = Number(n);
    return isFinite(x) ? x.toLocaleString((window.i18n ? i18n.locale() : 'es-MX')) : String(n == null ? 0 : n);
  }
  function fmtDate(v) {
    if (!v) return '—';
    var d = new Date(v);
    if (isNaN(d.getTime())) return '—';
    return d.toLocaleDateString((window.i18n ? i18n.locale() : 'es-MX'), { year: 'numeric', month: 'short', day: 'numeric' });
  }
  function isMaskedEmail(email) {
    if (!email) return true;
    return /email_not_unlocked|not_unlocked/i.test(String(email));
  }
  function normalizeDomain(s) {
    var v = String(s || '').trim().toLowerCase();
    v = v.replace(/^https?:\/\//, '').replace(/^www\./, '');
    v = v.split(/[/?#]/)[0];
    return v;
  }
  function techSlug(s) {
    // Apollo technology uid slug: lowercase, spaces & periods → underscore
    return String(s || '').trim().toLowerCase().replace(/[\s.]+/g, '_').replace(/_+/g, '_').replace(/^_+|_+$/g, '');
  }
  function digitsOnly(s) { return String(s || '').replace(/\D/g, ''); }
  function slugFile(s) {
    return String(s || 'lista').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '') || 'lista';
  }
  function csvCell(v) {
    var s = String(v == null ? '' : v);
    // Datos de Apollo = no confiables: neutralizar inyección de fórmulas
    // (=, +, -, @) al abrir el CSV en Excel/Sheets.
    if (/^[=+\-@\t\r]/.test(s)) s = "'" + s;
    return /[",\n\r]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s;
  }

  // DOM builder. attrs.text → textContent (auto-safe); attrs.html → innerHTML
  // (static or pre-escaped strings ONLY).
  function h(tag, attrs) {
    var node = document.createElement(tag);
    if (attrs) {
      Object.keys(attrs).forEach(function (k) {
        var v = attrs[k];
        if (v == null) return;
        if (k === 'class') node.className = v;
        else if (k === 'style') node.style.cssText = v;
        else if (k === 'text') node.textContent = v;
        else if (k === 'html') node.innerHTML = v;
        else if (k.slice(0, 2) === 'on' && typeof v === 'function') node.addEventListener(k.slice(2), v);
        else node.setAttribute(k, v);
      });
    }
    for (var i = 2; i < arguments.length; i++) {
      var c = arguments[i];
      if (c == null) continue;
      node.appendChild(typeof c === 'string' ? document.createTextNode(c) : c);
    }
    return node;
  }

  // ── Static SVGs ────────────────────────────────────────────────────────
  var SVG_SEARCH = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8"><circle cx="11" cy="11" r="7"/><path d="M21 21l-4.3-4.3"/></svg>';
  var SVG_LIST = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8"><rect x="4" y="4" width="16" height="16" rx="2"/><path d="M8 9h8M8 13h6"/></svg>';
  var SVG_CHAT = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8"><path d="M21 12a8 8 0 0 1-8 8H4l2-3a8 8 0 1 1 15-5z"/></svg>';
  var SVG_LINK = '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8"><path d="M10 14L21 3"/><path d="M15 3h6v6"/><path d="M19 13v6a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V7a2 2 0 0 1 2-2h6"/></svg>';
  var SVG_STAR = '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linejoin="round"><path d="M12 3.5l2.6 5.3 5.9.9-4.3 4.1 1 5.8L12 16.9 6.8 19.6l1-5.8-4.3-4.1 5.9-.9z"/></svg>';
  var SVG_STAR_ON = SVG_STAR.replace('fill="none"', 'fill="currentColor"');
  var SVG_EDIT = '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8"><path d="M11 4H4a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h14a2 2 0 0 0 2-2v-7"/><path d="M18.5 2.5a2.121 2.121 0 0 1 3 3L12 15l-4 1 1-4 9.5-9.5z"/></svg>';
  var SVG_TRASH = '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8"><path d="M3 6h18"/><path d="M8 6V4a1 1 0 0 1 1-1h6a1 1 0 0 1 1 1v2"/><path d="M6 6l1 14a2 2 0 0 0 2 2h6a2 2 0 0 0 2-2l1-14"/></svg>';
  var SVG_USER_PLUS = '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8"><path d="M16 21v-2a4 4 0 0 0-4-4H6a4 4 0 0 0-4 4v2"/><circle cx="9" cy="7" r="4"/><path d="M19 8v6M22 11h-6"/></svg>';
  // Icon matching the Campañas sidebar glyph (CTA «Crear campaña con esta lista»).
  var SVG_WA = '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M3.5 20.5l1.3-4.2A8.5 8.5 0 1 1 8 19.4z"/><path d="M9 8.6c0 3.3 3 6.4 6.4 6.4l1-1.4-2-1-1 .8a4.6 4.6 0 0 1-2.8-2.8l.8-1-1-2z"/></svg>';
  var SVG_MAIL = '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="5" width="18" height="14" rx="2"/><path d="M3.5 6.5L12 13l8.5-6.5"/></svg>';
  var SVG_LI = '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="3" width="18" height="18" rx="3"/><path d="M8 10.5V17M8 7.2v.1M12 17v-6.5M12 13.2c0-1.6 1-2.7 2.4-2.7S16.5 11.4 16.5 13v4"/></svg>';
  var SVG_PHONE = '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M5 3h3.5l1.8 4.6-2.3 1.4a10 10 0 0 0 5 5l1.4-2.3L19 13.5V17a2 2 0 0 1-2.1 2A16 16 0 0 1 3 5.1 2 2 0 0 1 5 3z"/></svg>';
  var SVG_CAMPAIGN = '<svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.6"><path d="M2 8h3l2-4 2 8 2-4h3"/></svg>';

  // Códigos de país más usados en LatAm + España/EE.UU. (celular es texto
  // libre — esto solo evita que cada usuario tenga que teclear el «+»).
  var PHONE_COUNTRY_CODES = [
    { code: '+52', label: 'México (+52)' },
    { code: '+57', label: 'Colombia (+57)' },
    { code: '+54', label: 'Argentina (+54)' },
    { code: '+56', label: 'Chile (+56)' },
    { code: '+51', label: 'Perú (+51)' },
    { code: '+55', label: 'Brasil (+55)' },
    { code: '+593', label: 'Ecuador (+593)' },
    { code: '+507', label: 'Panamá (+507)' },
    { code: '+506', label: 'Costa Rica (+506)' },
    { code: '+502', label: 'Guatemala (+502)' },
    { code: '+1', label: 'EE.UU. / Rep. Dominicana / Puerto Rico (+1)' },
    { code: '+598', label: 'Uruguay (+598)' },
    { code: '+58', label: 'Venezuela (+58)' },
    { code: '+591', label: 'Bolivia (+591)' },
    { code: '+595', label: 'Paraguay (+595)' },
    { code: '+504', label: 'Honduras (+504)' },
    { code: '+503', label: 'El Salvador (+503)' },
    { code: '+505', label: 'Nicaragua (+505)' },
    { code: '+34', label: 'España (+34)' },
  ];

  // ── Scoped CSS (every selector prefixed with #prospecting-shell) ───────
  var SCOPED_CSS = [
    '#prospecting-shell { display:flex; flex-direction:column; gap:18px; padding:0 24px 32px; }',
    '#prospecting-shell .pros-pane { display:none; }',
    '#prospecting-shell .pros-pane.active { display:flex; flex-direction:column; gap:16px; }',
    '#prospecting-shell .pros-grid { display:grid; grid-template-columns:320px minmax(0,1fr); gap:18px; align-items:start; }',
    '#prospecting-shell .pros-apollo-bar { display:flex; align-items:center; gap:10px; flex-wrap:wrap; padding:10px 14px; margin-bottom:12px; border:1px solid var(--border); border-radius:12px; background:var(--surface2); }',
    '#prospecting-shell .pros-apollo-dot { width:8px; height:8px; border-radius:50%; flex:none; background:var(--text3, #888); }',
    '#prospecting-shell .pros-apollo-bar[data-state="on"] .pros-apollo-dot { background:var(--green, #22c55e); }',
    '#prospecting-shell .pros-apollo-bar[data-state="off"] .pros-apollo-dot { background:var(--accent); }',
    '#prospecting-shell .pros-apollo-bar[data-state="down"] { border-color:var(--red, #ef4444); background:color-mix(in srgb, var(--red, #ef4444) 10%, var(--surface2)); }',
    '#prospecting-shell .pros-apollo-bar[data-state="down"] .pros-apollo-dot { background:var(--red, #ef4444); }',
    '#prospecting-shell .pros-apollo-txt { flex:1 1 260px; min-width:0; display:flex; flex-direction:column; gap:2px; font-size:13px; }',
    '#prospecting-shell .pros-apollo-txt span { color:var(--text2); font-size:12px; }',
    '#prospecting-shell .pros-apollo-acts { display:flex; gap:6px; flex-wrap:wrap; }',
    '#prospecting-shell .pros-grid.pros-grid-300 { grid-template-columns:300px minmax(0,1fr); }',
    '#prospecting-shell .pros-2col { display:grid; grid-template-columns:1fr 1fr; gap:18px; align-items:start; }',
    '@media (max-width:1000px) { #prospecting-shell .pros-grid, #prospecting-shell .pros-grid.pros-grid-300, #prospecting-shell .pros-2col { grid-template-columns:1fr; } }',
    '#prospecting-shell .pros-acc { border-bottom:1px solid var(--hair); }',
    '#prospecting-shell .pros-acc-head { display:flex; align-items:center; gap:8px; padding:11px 14px; cursor:pointer; user-select:none; font-size:12.5px; font-weight:600; color:var(--ink-2); }',
    '#prospecting-shell .pros-acc-head:hover { background:var(--surface2); }',
    '#prospecting-shell .pros-acc-badge { display:none; min-width:18px; text-align:center; padding:1px 6px; border-radius:99px; background:var(--accent-soft); color:var(--accent-ink); font-family:var(--font-mono); font-size:10px; font-weight:600; }',
    '#prospecting-shell .pros-acc-badge.on { display:inline-block; }',
    '#prospecting-shell .pros-acc-clear { align-self:flex-start; margin-top:4px; }',
    '#prospecting-shell .pros-acc-chev { margin-left:auto; color:var(--ink-4); font-size:15px; line-height:1; transition:transform .15s; }',
    '#prospecting-shell .pros-acc.open .pros-acc-chev { transform:rotate(90deg); }',
    '#prospecting-shell .pros-acc-body { display:none; padding:2px 14px 14px; flex-direction:column; gap:10px; }',
    '#prospecting-shell .pros-acc.open .pros-acc-body { display:flex; }',
    '#prospecting-shell .pros-lbl { font-family:var(--font-mono); font-size:10px; font-weight:600; color:var(--text2); text-transform:uppercase; letter-spacing:.5px; }',
    '#prospecting-shell .pros-tagbox { display:flex; flex-wrap:wrap; gap:5px; padding:6px 8px; background:var(--surface2); border:1px solid var(--border); border-radius:var(--r-sm); cursor:text; }',
    '#prospecting-shell .pros-tagbox:focus-within { border-color:var(--gold); box-shadow:0 0 0 3px var(--gold-dim); }',
    '#prospecting-shell .pros-tagbox input { border:0 !important; background:transparent !important; padding:2px 4px; flex:1 1 90px; min-width:70px; font-size:12.5px; box-shadow:none !important; }',
    '#prospecting-shell .pros-tag-x { border:0; background:transparent; cursor:pointer; color:inherit; font-size:12px; line-height:1; padding:0 0 0 6px; opacity:.7; }',
    '#prospecting-shell .pros-tag-x:hover { opacity:1; }',
    '#prospecting-shell .pros-chips { display:flex; flex-wrap:wrap; gap:6px; }',
    '#prospecting-shell .pros-combo-list { margin-top:4px; max-height:240px; overflow-y:auto; background:var(--surface); border:1px solid var(--border); border-radius:var(--r-sm); padding:4px 0; box-shadow:0 8px 24px rgba(0,0,0,.12); }',
    '#prospecting-shell .pros-combo-list[hidden] { display:none; }',
    '#prospecting-shell .pros-combo-opt { padding:7px 12px; font-size:12.5px; color:var(--text); cursor:pointer; }',
    '#prospecting-shell .pros-combo-opt.is-active, #prospecting-shell .pros-combo-opt:hover { background:var(--surface2); }',
    '#prospecting-shell .pros-combo-grp { padding:8px 12px 3px; font-family:var(--font-mono); font-size:9px; font-weight:600; letter-spacing:.12em; text-transform:uppercase; color:var(--ink-4); }',
    '#prospecting-shell .pros-combo-empty { padding:8px 12px; font-size:12px; color:var(--text3); }',
    '#prospecting-shell .pros-hint { font-size:11.5px; color:var(--text3); margin-top:5px; line-height:1.4; }',
    '#prospecting-shell .pros-chip-grouplbl { font-family:var(--font-mono); font-size:9px; font-weight:600; letter-spacing:.12em; text-transform:uppercase; color:var(--ink-4); margin-top:4px; }',
    '#prospecting-shell .pros-minmax { display:flex; align-items:center; gap:8px; }',
    '#prospecting-shell .pros-minmax input, #prospecting-shell .pros-minmax select { flex:1; min-width:0; }',
    '#prospecting-shell .pros-check { display:flex; align-items:center; gap:7px; font-size:12px; color:var(--text2); cursor:pointer; font-family:var(--font-body); font-weight:400; text-transform:none; letter-spacing:0; }',
    '#prospecting-shell .pros-check input { accent-color:var(--gold); width:13px; height:13px; cursor:pointer; }',
    '#prospecting-shell .pros-results-head { display:flex; align-items:center; justify-content:space-between; gap:12px; flex-wrap:wrap; }',
    '#prospecting-shell .pros-crumbs { display:flex; flex-wrap:wrap; gap:6px; margin-top:10px; }',
    '#prospecting-shell .pros-selbar { position:sticky; bottom:12px; z-index:5; display:flex; align-items:center; justify-content:space-between; gap:12px; margin-top:12px; padding:10px 14px; background:var(--surface); border:1px solid var(--hair-3); border-radius:var(--r-md); box-shadow:var(--shadow-2); }',
    '#prospecting-shell .pros-cellsub { font-size:11.5px; color:var(--text3); margin-top:2px; }',
    '#prospecting-shell .pros-scroll-x { overflow-x:auto; }',
    '#prospecting-shell .pros-listcard { display:flex; align-items:center; gap:10px; padding:12px 14px; background:var(--surface); border:1px solid var(--hair); border-radius:var(--r-md); cursor:pointer; transition:border-color .15s, box-shadow .15s; }',
    '#prospecting-shell .pros-listcard:hover { border-color:var(--hair-3); }',
    '#prospecting-shell .pros-listcard.active { border-color:var(--accent-2); box-shadow:0 0 0 3px var(--accent-soft); }',
    '#prospecting-shell .pros-enrich-banner { margin:0 18px 4px; padding:10px 12px; border:1px solid var(--hair); border-radius:var(--r-md); background:var(--surface2); font-size:12.5px; color:var(--text2); }',
    '#prospecting-shell .pros-enrich-row { display:flex; align-items:center; gap:8px; flex-wrap:wrap; }',
    '#prospecting-shell .pros-enrich-bar { height:4px; margin-top:8px; border-radius:99px; background:var(--hair); overflow:hidden; }',
    '#prospecting-shell .pros-enrich-bar > i { display:block; height:100%; background:var(--accent-2); border-radius:inherit; transition:width .4s; }',
    '#prospecting-shell .pros-iconbtn { border:0; background:transparent; cursor:pointer; color:var(--ink-4); padding:4px; border-radius:var(--r-xs); display:inline-flex; }',
    '#prospecting-shell .pros-iconbtn:hover { color:var(--red); background:var(--red-soft); }',
    '#prospecting-shell .pros-iconbtn.pros-reach-btn:hover { color:var(--accent-ink); background:var(--surface3); }',
    '#prospecting-shell .pros-wa-preview { background:var(--wa-bg); border-radius:var(--r-md); padding:16px; }',
    '#prospecting-shell .pros-wa-bubble { background:var(--wa-bubble); border-radius:10px 10px 10px 2px; padding:9px 12px; font-size:13px; line-height:1.5; color:var(--text); max-width:360px; box-shadow:var(--shadow-1); word-break:break-word; white-space:pre-wrap; }',
    '#prospecting-shell .pros-chev { border:0; background:transparent; cursor:pointer; color:var(--ink-4); font-size:15px; line-height:1; padding:4px 6px; transition:transform .15s; }',
    '#prospecting-shell .pros-chev.open { transform:rotate(90deg); }',
    '#prospecting-shell .pros-expand td { background:var(--surface2); }',
    '#prospecting-shell .pros-msgblock { background:var(--surface); border:1px solid var(--hair); border-radius:var(--r-md); padding:12px 14px; display:flex; flex-direction:column; gap:8px; }',
    '#prospecting-shell .pros-msgblock-title { font-family:var(--font-mono); font-size:10px; font-weight:600; letter-spacing:.12em; text-transform:uppercase; color:var(--ink-4); }',
    '#prospecting-shell .pros-hint { font-size:11.5px; color:var(--text3); line-height:1.5; }',
    '#prospecting-shell .pros-actions { display:flex; align-items:center; gap:8px; flex-wrap:wrap; }',
    '#prospecting-shell .pros-engine-row { margin:0 0 14px; }',
    // AI-generation buttons: blue gradient so they read as "powered by IA".
    '#prospecting-shell .btn-ai { background:var(--grad-ai, linear-gradient(120deg, #1F4BFF 0%, #4364FF 48%, #6E5CF5 100%)); color:#fff; border-color:transparent; box-shadow:0 1px 2px rgba(31,75,255,.25), 0 8px 20px -10px rgba(90,96,240,.6); }',
    '#prospecting-shell .btn-ai:hover { filter:brightness(1.07); box-shadow:0 1px 2px rgba(31,75,255,.3), 0 12px 28px -10px rgba(90,96,240,.78); }',
    '#prospecting-shell .btn-ai svg { color:#fff; }',
    '#prospecting-shell .btn-ai[disabled] { opacity:.5; cursor:not-allowed; filter:none; box-shadow:none; }',
    '#prospecting-shell .pros-note-red { background:var(--red-soft); border:1px solid rgba(214,69,69,.35); color:var(--red); padding:11px 13px; border-radius:var(--r-md); font-size:12.5px; line-height:1.5; margin-top:12px; }',
    '#prospecting-shell .pros-note-amber { background:var(--amber-soft); border:1px solid rgba(199,126,18,.30); color:var(--amber); padding:11px 13px; border-radius:var(--r-md); font-size:12.5px; line-height:1.5; margin-top:12px; }',
    '#prospecting-shell .pros-progress { display:none; align-items:center; gap:8px; font-size:12px; color:var(--text2); }',
    '#prospecting-shell .pros-progress.on { display:inline-flex; }',
    '#prospecting-shell .pros-progress-bar { width:96px; height:6px; border-radius:99px; background:var(--surface2); border:1px solid var(--hair); overflow:hidden; flex:0 0 auto; }',
    '#prospecting-shell .pros-progress-fill { display:block; height:100%; width:0%; border-radius:99px; background:var(--accent-2, var(--gold)); transition:width .25s ease; }',
    '#prospecting-shell table input[type=checkbox] { accent-color:var(--accent); width:14px; height:14px; cursor:pointer; }',
    '#prospecting-shell .pros-skeleton { background:var(--surface2); border-radius:var(--r-md); animation:skeleton-pulse 2s infinite; }',
    '@keyframes skeleton-pulse { 0%, 100% { opacity:.6; } 50% { opacity:1; } }',
    '#prospecting-shell .pros-skeleton-card { display:flex; flex-direction:column; gap:12px; padding:16px; background:var(--surface); border:1px solid var(--hair); border-radius:var(--r-md); }',
    '#prospecting-shell .pros-skeleton-label { height:12px; width:80px; }',
    '#prospecting-shell .pros-skeleton-value { height:28px; width:60%; margin-top:6px; }',
    '#prospecting-shell .pros-skeleton-sub { height:12px; width:40%; margin-top:4px; }',
    // Listas / CRM: selector de estado inline en la tabla
    '#prospecting-shell .pros-status-sel { font-size:12px; padding:4px 8px; border-radius:99px; border:1px solid var(--border); background:var(--surface2); cursor:pointer; max-width:170px; }',
    '#prospecting-shell .pros-status-no_contactado { color:var(--text2); }',
    '#prospecting-shell .pros-status-saludo_enviado { color:var(--accent-ink); border-color:var(--accent-soft-2, var(--border)); background:var(--accent-soft); }',
    '#prospecting-shell .pros-status-reunion_agendada { color:var(--green); background:var(--green-soft); border-color:rgba(38,150,92,.35); }',
    '#prospecting-shell .pros-status-reunion_tomada { color:var(--teal, var(--green)); background:var(--green-soft); border-color:rgba(38,150,92,.35); }',
    '#prospecting-shell .pros-status-no_interesado { color:var(--red); background:var(--red-soft); border-color:rgba(214,69,69,.35); }',
    '#prospecting-shell .pros-status-no_show { color:var(--amber); background:var(--amber-soft); border-color:rgba(199,126,18,.35); }',
    '#prospecting-shell .pros-ct-toolbar { display:flex; align-items:center; gap:10px; flex-wrap:wrap; }',
    // Listas: investigación previa por lead (notas + «Investigar con IA»)
    '#prospecting-shell .pros-iconbtn.pros-champion-btn.on { color:var(--amber, #d97706); }',
    '#prospecting-shell .pros-iconbtn.pros-champion-btn.sug { color:var(--amber, #d97706); opacity:.75; }',
    '#prospecting-shell td.pros-notes-cell { min-width:230px; max-width:300px; }',
    '#prospecting-shell .pros-notes-cell textarea { width:100%; min-height:62px; resize:vertical; font:inherit; font-size:12.5px; line-height:1.45; padding:7px 9px; border-radius:var(--r-sm); border:1px solid var(--border); background:var(--surface); color:var(--text); box-sizing:border-box; }',
    '#prospecting-shell .pros-notes-actions { display:flex; align-items:center; gap:6px; flex-wrap:wrap; margin-top:6px; }',
    '#prospecting-shell tr.pros-research-row > td { background:var(--surface2); padding:0 !important; }',
    '#prospecting-shell .pros-research { display:grid; grid-template-columns:minmax(220px,1fr) minmax(0,2fr); gap:18px; padding:16px 18px; }',
    // En pantallas angostas la tabla se desplaza en horizontal: el panel se queda fijo al ancho visible.
    '@media (max-width:900px) { #prospecting-shell .pros-research { grid-template-columns:1fr; position:sticky; left:0; box-sizing:border-box; max-width:calc(100vw - 40px); } }',
    '#prospecting-shell .pros-research textarea { width:100%; min-height:132px; resize:vertical; font:inherit; font-size:12.5px; line-height:1.5; padding:9px 11px; border-radius:var(--r-sm); border:1px solid var(--border); background:var(--surface); color:var(--text); }',
    '#prospecting-shell .pros-research-col { display:flex; flex-direction:column; gap:8px; min-width:0; }',
    '#prospecting-shell .pros-research-head { display:flex; align-items:center; justify-content:space-between; gap:10px; flex-wrap:wrap; }',
    '#prospecting-shell .pros-research-sec { background:var(--surface); border:1px solid var(--hair); border-radius:var(--r-md); padding:11px 13px; font-size:12.5px; line-height:1.55; color:var(--text2); }',
    '#prospecting-shell .pros-research-sec b { color:var(--text); font-weight:600; }',
    '#prospecting-shell .pros-research-sec ul { margin:4px 0 0; padding-left:18px; }',
    '#prospecting-shell .pros-research-sec a { color:var(--accent-ink); }',
    '#prospecting-shell .pros-research-title { font-size:13.5px; font-weight:700; color:var(--text); margin-bottom:4px; }',
    '#prospecting-shell .pros-emp { display:inline-flex; margin-top:4px; }',
    '#prospecting-shell .pros-ct-toolbar input[type=search] { flex:1; min-width:150px; }',
    '#prospecting-shell .pros-ct-toggle { display:inline-flex; align-items:center; gap:6px; font-size:12.5px; color:var(--text2); cursor:pointer; white-space:nowrap; font-weight:500; text-transform:none; letter-spacing:0; margin:0; }',
    '#prospecting-shell .pros-th-in { display:inline-flex; align-items:center; gap:6px; }',
    '#prospecting-shell .pros-colf { display:inline-flex; align-items:center; justify-content:center; width:20px; height:20px; padding:0; border:0; border-radius:5px; background:transparent; color:var(--text3); cursor:pointer; opacity:.55; }',
    '#prospecting-shell .pros-colf svg { width:12px; height:12px; }',
    '#prospecting-shell th:hover .pros-colf, #prospecting-shell .pros-colf:focus-visible { opacity:1; }',
    '#prospecting-shell .pros-colf:hover { background:var(--surface3); color:var(--text); }',
    '#prospecting-shell .pros-colf.on { opacity:1; color:var(--accent-ink); background:var(--accent-soft); }',
  ].join('\n');


  // El menú de filtro de columna vive en <body>, fuera de #prospecting-shell.
  var COLPOP_CSS = [
    '.pros-colpop { position:fixed; z-index:9000; width:248px; max-height:min(420px, calc(100vh - 16px)); overflow:auto; padding:10px; border-radius:12px; border:1px solid var(--border); background:var(--surface-raised, var(--surface)); color:var(--text); box-shadow:0 12px 32px rgba(0,0,0,.18); -webkit-backdrop-filter:blur(14px); backdrop-filter:blur(14px); font-size:12.5px; }',
    '.pros-colpop input[type=search] { width:100%; box-sizing:border-box; font-size:12.5px; padding:6px 8px; margin-top:4px; }',
    '.pros-colpop-lbl { display:block; font-weight:600; color:var(--text2); margin-bottom:8px; }',
    '.pros-colpop-acts { display:flex; gap:12px; margin:8px 2px 4px; }',
    '.pros-colpop-acts button { border:0; background:none; padding:0; color:var(--accent-ink); font-size:12px; font-weight:600; cursor:pointer; }',
    '.pros-colpop-list { max-height:240px; overflow:auto; }',
    '.pros-colpop-opt { display:flex; align-items:center; gap:8px; padding:5px 4px; border-radius:6px; cursor:pointer; }',
    '.pros-colpop-opt:hover { background:var(--surface3); }',
    '.pros-colpop-opt input { accent-color:var(--accent); margin:0; }',
    '.pros-colpop-opt span { flex:1; min-width:0; overflow:hidden; text-overflow:ellipsis; white-space:nowrap; }',
    '.pros-colpop-opt em { font-style:normal; color:var(--text3); font-size:11.5px; }',
    '.pros-colpop-empty { padding:10px 4px; color:var(--text3); }',
    '.pros-selpop-opt { display:block; width:100%; text-align:left; border:0; background:none; color:var(--text); font-size:12.5px; padding:7px 6px; border-radius:6px; cursor:pointer; }',
    '.pros-selpop-opt:hover:not([disabled]), .pros-selpop-opt:focus-visible { background:var(--surface3); }',
    '.pros-selpop-opt[disabled] { color:var(--text3); cursor:default; }',
    '.pros-selpop-n { margin:6px 0; padding:8px 6px; border-top:1px solid var(--border); border-bottom:1px solid var(--border); }',
    '.pros-selpop-n label { display:block; color:var(--text2); margin-bottom:6px; }',
    '.pros-selpop-row { display:flex; gap:8px; align-items:center; }',
    '.pros-selpop-row input { width:90px; box-sizing:border-box; font-size:12.5px; padding:6px 8px; }',
    '.pros-selpop-hint { margin-top:6px; font-size:11.5px; color:var(--text3); }',
    '.pros-selcount { font-size:12px; font-weight:600; color:var(--accent-ink); margin-right:4px; }'
  ].join('\n');

  // Manual-add form grid lives inside a modal (outside #prospecting-shell),
  // so its rules are scoped to a dedicated class instead.
  var MANUAL_FORM_CSS = [
    '.pros-manual-form { display:flex; flex-direction:column; gap:12px; }',
    '.pros-manual-row { display:flex; gap:10px; }',
    '.pros-manual-row > * { flex:1; min-width:0; }',
    '.pros-manual-row .pros-phone-code { flex:0 0 auto; width:150px; }',
    '.pros-linkbtn { background:none; border:0; padding:0 0 0 4px; color:var(--accent); font-size:11.5px; cursor:pointer; text-decoration:underline; }',
    '.pros-manual-linkedin { display:flex; gap:8px; align-items:flex-start; }',
    '.pros-manual-linkedin input { flex:1; min-width:0; }',
  ].join('\n');

  // Hilo de Gmail + responder: vive en un modal (fuera del shell), lo abre
  // Campañas → Respuestas vía window.prospecting.openThread().
  var THREAD_CSS = [
    '.thread-wrap { display:flex; flex-direction:column; gap:14px; }',
    '.thread-list { display:flex; flex-direction:column; gap:10px; max-height:min(46vh,420px); overflow-y:auto; padding-right:4px; }',
    '.thread-msg { border:1px solid var(--hair); border-radius:var(--r-md); background:var(--surface); padding:10px 12px; }',
    '.thread-msg-out { background:var(--accent-soft); border-color:transparent; }',
    '.thread-msg-head { display:flex; align-items:baseline; justify-content:space-between; gap:10px; margin-bottom:6px; flex-wrap:wrap; }',
    '.thread-msg-who { font-size:12px; font-weight:600; color:var(--text); word-break:break-word; }',
    '.thread-msg-date { font-size:11px; color:var(--text3); white-space:nowrap; }',
    '.thread-msg-body { font-size:13px; line-height:1.6; color:var(--text2); white-space:pre-wrap; word-break:break-word; }',
    '.thread-composer textarea { width:100%; box-sizing:border-box; min-height:110px; resize:vertical; line-height:1.55; font-family:var(--font-body); }',
    '.thread-composer-row { display:flex; align-items:flex-end; justify-content:space-between; gap:12px; margin-top:10px; flex-wrap:wrap; }',
    '.thread-composer-from { display:flex; flex-direction:column; gap:4px; min-width:200px; }',
  ].join('\n');

  // ── Modal + progress helpers (reuse .logout-overlay/.logout-modal) ─────
  function openModal(opts) {
    var overlay = h('div', { class: 'logout-overlay open' });
    var modal = h('div', { class: 'logout-modal', style: opts.width ? ('width:' + opts.width + 'px') : '' });
    var body = h('div', null);
    if (opts.bodyNode) body.appendChild(opts.bodyNode);
    var actionsEl = h('div', { class: 'logout-modal-actions' });
    var closed = false;
    function onKey(e) { if (e.key === 'Escape') close(); }
    function close() {
      if (closed) return;
      closed = true;
      document.removeEventListener('keydown', onKey);
      overlay.remove();
      if (opts.onClose) { try { opts.onClose(); } catch (_) {} }
    }
    var api = { overlay: overlay, body: body, close: close, buttons: [], setBusy: setBusy };
    function setBusy(b) {
      api.buttons.forEach(function (x) { x.disabled = b; x.style.opacity = b ? '.6' : ''; });
    }
    (opts.actions || []).forEach(function (a) {
      var btn = h('button', { type: 'button', class: a.className || 'logout-btn logout-btn-cancel', text: a.label });
      btn.addEventListener('click', function () {
        if (!a.onClick) return close();
        try {
          var r = a.onClick(api);
          if (r && typeof r.catch === 'function') r.catch(function (e) { setBusy(false); toast(errMsg(e), 'error'); });
        } catch (e) { setBusy(false); toast(errMsg(e), 'error'); }
      });
      api.buttons.push(btn);
      actionsEl.appendChild(btn);
    });
    modal.appendChild(h('h3', { text: opts.title || '' }));
    modal.appendChild(body);
    modal.appendChild(actionsEl);
    overlay.appendChild(modal);
    overlay.addEventListener('mousedown', function (e) { if (e.target === overlay) close(); });
    document.addEventListener('keydown', onKey);
    document.body.appendChild(overlay);
    return api;
  }

  function confirmModal(opts) {
    return openModal({
      title: opts.title,
      bodyNode: h('p', { text: opts.message }),
      actions: [
        { label: 'Cancelar', className: 'logout-btn logout-btn-cancel' },
        {
          label: opts.confirmLabel || 'Confirmar',
          className: opts.danger ? 'logout-btn logout-btn-confirm' : 'btn btn-primary',
          onClick: function (api) {
            api.setBusy(true);
            return Promise.resolve(opts.onConfirm(api)).then(
              function () { api.close(); },
              function (e) { api.setBusy(false); toast(errMsg(e), 'error'); }
            );
          },
        },
      ],
    });
  }

  // Small inline status line ("⏳ texto…") updatable during long operations.
  function progressLine() {
    var textSpan = h('span', null);
    var el = h('div', { style: 'display:none;align-items:center;gap:8px;font-size:12.5px;color:var(--text2);margin-top:10px' },
      h('span', { class: 'saving', text: '⏳' }), textSpan);
    return {
      el: el,
      set: function (t) { el.style.display = 'flex'; textSpan.textContent = t; },
      hide: function () { el.style.display = 'none'; },
    };
  }

  function emptyHtml(icon, title, sub, extraHtml) {
    // title/sub must be static strings or pre-escaped by the caller.
    return '<div class="empty"><div class="empty-ic">' + icon + '</div>' +
      '<div class="empty-title">' + title + '</div>' +
      '<div class="empty-sub">' + sub + '</div>' +
      (extraHtml || '') + '</div>';
  }

  function linkedinCell(url) {
    if (!url) return '<span style="color:var(--text3)">—</span>';
    return '<a href="' + esc(sUrl(url)) + '" target="_blank" rel="noopener" title="Abrir perfil de LinkedIn" style="color:var(--accent-ink);display:inline-flex">' + SVG_LINK + '</a>';
  }

  function emailPillHtml(status) {
    var s = String(status || '').toLowerCase().replace(/_/g, ' ');
    if (s === 'verified') return '<span class="pill pill-green">Verificado</span>';
    if (s === 'likely to engage') return '<span class="pill pill-blue">Probable respuesta</span>';
    if (s === 'unverified') return '<span class="pill pill-amber">No verificado</span>';
    return '<span class="pill pill-gray">No disponible</span>';
  }

  // Quién encontró cada dato (prospect_list_members.source_provider, waterfall
  // de enrich-list). Espejo de los ids de supabase/functions/_shared/enrichment/
  // registry.ts (lo verifica enrichment.test.ts).
  var ENRICH_SOURCES = {
    apollo: 'Apollo', prospeo: 'Prospeo', bettercontact: 'BetterContact', fullenrich: 'FullEnrich',
    contactout: 'ContactOut', kaspr: 'Kaspr', lusha: 'Lusha', millionverifier: 'MillionVerifier', reoon: 'Reoon', zerobounce: 'ZeroBounce',
  };

  function sourceLabel(id) {
    return id ? (ENRICH_SOURCES[id] || String(id)) : '';
  }

  // Veredicto del verificador / del proveedor (email_verification), que manda
  // sobre el email_status de Apollo cuando existe.
  function verificationPillHtml(v) {
    if (v === 'valid') return '<span class="pill pill-green">Verificado</span>';
    if (v === 'catch_all') return '<span class="pill pill-blue" title="El dominio acepta cualquier dirección: no se puede confirmar el buzón">Catch-all</span>';
    if (v === 'risky') return '<span class="pill pill-amber">Riesgoso</span>';
    if (v === 'invalid') return '<span class="pill pill-red">Inválido</span>';
    return '<span class="pill pill-amber">Sin confirmar</span>';
  }

  function sourceLineHtml(m, field) {
    var src = m.source_provider || {};
    var parts = [];
    if (src[field]) parts.push('vía ' + sourceLabel(src[field]) + (src[field + '_via'] ? ' (' + src[field + '_via'] + ')' : ''));
    if (field === 'email' && src.email_verifier && m.email_verification) parts.push('verificado con ' + sourceLabel(src.email_verifier));
    if (!parts.length) return '';
    return '<div class="pros-cellsub" style="margin-top:2px">' + esc(parts.join(' · ')) + '</div>';
  }

  function memberEmailCell(m) {
    var hasEmail = m.email && !isMaskedEmail(m.email);
    if (!hasEmail && (m.email_status === 'pending' || m.enrich_requested_at || state.listas.enrichingIds.has(String(m.id)))) {
      return '<span class="pill pill-amber">Enriqueciendo…</span>';
    }
    if (hasEmail) {
      var pill = m.email_verification ? verificationPillHtml(m.email_verification) : (m.email_status ? emailPillHtml(m.email_status) : '');
      return '<div>' + esc(m.email) + '</div>' +
        (pill ? '<div style="margin-top:3px">' + pill + '</div>' : '') + sourceLineHtml(m, 'email');
    }
    var rejected = (m.source_provider && m.source_provider.rejected_emails) || [];
    var title = [m.enrich_error, rejected.length ? 'Descartados por inválidos: ' + rejected.join(', ') : ''].filter(Boolean).join(' · ');
    return '<span class="pill pill-gray"' + (title ? ' title="' + esc(title) + '"' : '') + '>Sin email</span>';
  }

  // ── ¿El número está en WhatsApp? (js/phone-lines.js) ─────────────────────
  // Mismo veredicto que usa campaign-run antes de mandar una plantilla: un
  // fijo o un número que ya falló con #131026 no la recibe (el paso se omite).
  var WA_REACH_PILL = { confirmed: 'green', probable: 'blue', unknown: 'gray', fixed: 'amber', switchboard: 'amber', no_whatsapp: 'red' };

  function waReachOf(m) {
    var PL = window.PhoneLines;
    return PL && m && m.phone ? PL.memberReach(m, state.listas.waLearned) : null;
  }

  function waReachPillHtml(m) {
    var r = waReachOf(m);
    if (!r || !WA_REACH_PILL[r.status]) return '';
    var reset = r.status === 'no_whatsapp'
      ? ' <button type="button" class="pros-linkbtn" data-action="wa-reach-reset" data-key="' + esc(window.PhoneLines.reachKey(m.phone)) + '" title="Si sabes que este número ya tiene WhatsApp, las campañas vuelven a intentarlo">Volver a intentar</button>'
      : '';
    return '<div style="margin-top:3px" title="' + esc(r.reason) + '"><span class="pill pill-' + WA_REACH_PILL[r.status] + '">' + esc(r.label) + '</span>' + reset + '</div>';
  }

  // Resumen de la tabla: cuántos números recibirían la plantilla y cuántos envíos se evitan.
  function waSummaryHtml(rows) {
    var PL = window.PhoneLines;
    if (!PL) return '';
    var reaches = rows.filter(function (m) { return m.phone; }).map(waReachOf);
    if (!reaches.length) return '';
    var s = PL.reachSummary(reaches, 1);
    var parts = [];
    if (s.confirmed) parts.push(fmtNum(s.confirmed) + ' con WhatsApp confirmado');
    if (s.probable) parts.push(fmtNum(s.probable) + ' probables');
    if (s.unknown) parts.push(fmtNum(s.unknown) + ' por confirmar');
    if (s.fixed) parts.push(fmtNum(s.fixed) + ' fijos');
    if (s.switchboard) parts.push(fmtNum(s.switchboard) + ' conmutadores');
    if (s.no_whatsapp) parts.push(fmtNum(s.no_whatsapp) + ' sin WhatsApp');
    var saved = s.avoided
      ? ' · <strong>' + esc(fmtNum(s.avoided)) + ' plantilla' + (s.avoided === 1 ? '' : 's') + ' que no se mandan</strong> por paso de WhatsApp: el lead pasa directo al siguiente canal'
      : '';
    return '<div class="pros-cellsub" style="margin-top:2px" title="Celular, fijo o conmutador según el plan de numeración de cada país (el mismo tipo que guarda el enriquecimiento); «sin WhatsApp» = WhatsApp ya rechazó un envío a ese número (#131026). Por confirmar = el número no lo dice (p. ej. México): se envía igual.">WhatsApp: ' +
      esc(parts.join(' · ')) + saved + '</div>';
  }

  function memberPhoneCell(m) {
    if (m.phone) {
      // El indicador de WhatsApp incluye el tipo de línea (phone_type del
      // waterfall o el plan de numeración): Fijo / Conmutador / Probable…
      return '<div>' + esc(m.phone) + '</div>' + waReachPillHtml(m) + sourceLineHtml(m, 'phone');
    }
    if (m.phone_status === 'pending') return '<span class="pill pill-amber">Pendiente…</span>';
    if (m.phone_status === 'unavailable') return '<span class="pill pill-gray">No disponible</span>';
    return '<span style="color:var(--text3)">—</span>';
  }

  // ── Estados CRM (contact_status) ────────────────────────────────────────
  function contactStatuses() {
    var d = window.prospectingData;
    return (d && d.CONTACT_STATUSES) || [];
  }

  function statusMeta(value) {
    return contactStatuses().find(function (s) { return s.value === value; }) ||
      { value: 'no_contactado', label: 'No contactado', pill: 'gray' };
  }

  // <select> inline para cambiar el estado de un contacto desde la tabla.
  function statusSelectHtml(m) {
    var cur = m.contact_status || 'no_contactado';
    return '<select data-action="ct-status" data-id="' + esc(String(m.id)) + '" class="pros-status-sel pros-status-' + esc(cur) + '">' +
      contactStatuses().map(function (s) {
        return '<option value="' + esc(s.value) + '"' + (s.value === cur ? ' selected' : '') + '>' + esc(s.label) + '</option>';
      }).join('') + '</select>';
  }

  // ── Shared data loaders ────────────────────────────────────────────────
  function loadLists(force) {
    if (!force && state.cache.lists) return Promise.resolve(state.cache.lists);
    return Promise.resolve(pd().fetchLists()).then(function (lists) {
      state.cache.lists = Array.isArray(lists) ? lists : [];
      return state.cache.lists;
    });
  }
  function findList(id) {
    return (state.cache.lists || []).find(function (l) { return String(l.id) === String(id); }) || null;
  }

  // Las búsquedas de empresas (js/company-search.js) viven en la misma tabla
  // con filters._kind = 'companies'; el panel de personas no las muestra.
  function peopleSaved(rows) {
    return (rows || []).filter(function (r) { return !(r && r.filters && r.filters._kind === 'companies'); });
  }

  function loadSavedSearches(force) {
    if (!force && state.cache.savedSearches) return Promise.resolve(state.cache.savedSearches);
    return Promise.resolve(pd().fetchSavedSearches()).then(function (rows) {
      state.cache.savedSearches = Array.isArray(rows) ? rows : [];
      return state.cache.savedSearches;
    });
  }

  function refreshBadge() {
    try {
      var el = document.getElementById('nav-listas-badge');
      if (!el) return;
      loadLists(false).then(function (lists) {
        var n = lists.length;
        el.textContent = String(n);
        el.style.display = n > 0 ? '' : 'none';
      }).catch(function () { /* silent: badge is best-effort */ });
    } catch (_) { /* silent */ }
  }

  // ══ TAB 1: BÚSQUEDA — filter state ══════════════════════════════════════
  // «Todas mis listas» cuenta como una exclusión (no sabemos cuántas listas
  // hay sin consultarlas); si está activa, las listas sueltas no se suman.
  function excludedListCount(fl) {
    var own = fl && fl.exclude_all_lists ? 1 : ((fl && fl.exclude_list_ids) || []).length;
    return own + ((fl && fl.exclude_apollo_list_ids) || []).length;
  }

  function excludedLabel(fl) {
    if (fl && fl.exclude_all_lists) return 'excluye tus listas';
    var n = excludedListCount(fl);
    return n ? 'excluye ' + n + (n === 1 ? ' lista' : ' listas') : '';
  }

  function defaultFilters() {
    return {
      // Excluir listas (personas ya guardadas — no repetir contacto).
      // Por defecto se excluyen TODAS las listas del usuario: una búsqueda
      // nueva no vuelve a mostrar a quien ya guardó.
      exclude_all_lists: true,
      exclude_list_ids: [],
      // Listas de Apollo a excluir (solo cuentas habilitadas en apollo-proxy)
      exclude_apollo_list_ids: [],
      // Cargos
      person_titles: [], include_similar_titles: true, person_seniorities: [],
      // Ubicación
      person_locations: [], organization_locations: [],
      // Email
      contact_email_status: [],
      // Nº de empleados
      organization_num_employees_ranges: [],
      // Industria y keywords (industry_tags merges into q_organization_keyword_tags)
      industry_tags: [], q_organization_keyword_tags: [], market_segments: [], q_keywords: '',
      // Empresa
      q_organization_domains_list: [], person_linkedin_urls: [],
      // Tecnologías
      tech_any: [], tech_all: [], tech_not: [],
      // Financiero
      revenue_min: '', revenue_max: '',
      founded_min: '', founded_max: '', organization_include_unknown_founded_year: false,
      // Señales de contratación
      q_organization_job_titles: [], organization_job_locations: [],
      jobs_min: '', jobs_max: '', job_posted_min: '', job_posted_max: '',
      // Experiencia
      years_title_min: '', years_title_max: '', yoe_min: '', yoe_max: '',
      // Crecimiento y equipo + códigos NAICS/SIC (en Industria)
      dept_counts: [], // [{key,min,max}]
      growth_min: '', growth_max: '', growth_months: '',
      naics_codes: [], not_naics_codes: [], sic_codes: [], not_sic_codes: [],
      // Filtros de un enlace de Apollo importado que Buscar no tiene como
      // control: viajan tal cual (snake_case de la API). js/apollo-search-url.js.
      apollo_extra: {},
    };
  }

  // Búsqueda guardada que el usuario cargó por última vez: "Guardar búsqueda"
  // ofrece actualizarla (con las listas excluidas de ahora) en vez de crear
  // otra con otro nombre.
  var ACTIVE_SAVED_KEY = 'prospecting_active_saved_v1';
  function getActiveSavedId() {
    try { return localStorage.getItem(ACTIVE_SAVED_KEY) || null; } catch (_) { return null; }
  }
  function setActiveSavedId(id) {
    try {
      if (id) localStorage.setItem(ACTIVE_SAVED_KEY, String(id));
      else localStorage.removeItem(ACTIVE_SAVED_KEY);
    } catch (_) {}
  }
  function activeSavedSearch() {
    var id = getActiveSavedId();
    if (!id) return null;
    return (state.cache.savedSearches || []).find(function (r) { return String(r.id) === id; }) || null;
  }

  function persistFilters() {
    try { localStorage.setItem('prospecting_filters_v1', JSON.stringify(state.search.filters)); } catch (_) {}
  }

  function loadFiltersFromStorage() {
    var d = defaultFilters();
    var saved = null;
    try { saved = JSON.parse(localStorage.getItem('prospecting_filters_v1') || 'null'); } catch (_) { saved = null; }
    if (!saved || typeof saved !== 'object') return d;
    Object.keys(d).forEach(function (k) {
      var v = saved[k];
      if (v == null) return;
      if (Array.isArray(d[k])) { if (Array.isArray(v)) d[k] = v; }
      else if (k === 'apollo_extra') { if (typeof v === 'object' && !Array.isArray(v)) d[k] = v; }
      else if (typeof d[k] === 'boolean') d[k] = !!v;
      else if (typeof v === 'string' || typeof v === 'number') d[k] = String(v);
    });
    Object.keys(d).forEach(function (k) {
      if (Array.isArray(d[k]) && k !== 'dept_counts') {
        d[k] = d[k].filter(function (x) { return typeof x === 'string' && x.trim() !== ''; });
      }
    });
    d.dept_counts = (Array.isArray(d.dept_counts) ? d.dept_counts : []).filter(function (r) {
      return r && typeof r === 'object' && typeof r.key === 'string';
    }).map(function (r) { return { key: r.key, min: String(r.min == null ? '' : r.min), max: String(r.max == null ? '' : r.max) }; });
    return d;
  }

  // Maps UI filter state → Apollo payload (param names verbatim, only
  // non-empty values).
  function buildSearchFilters(f) {
    // Lo importado de Apollo va primero; cada control de Buscar lo pisa si
    // toca la misma clave.
    var p = f && f.apollo_extra && typeof f.apollo_extra === 'object' ? JSON.parse(JSON.stringify(f.apollo_extra)) : {};
    delete p.page; delete p.per_page;
    function num(v) { if (v === '' || v == null) return null; var n = Number(v); return isFinite(n) ? n : null; }
    function arr(a) { return Array.isArray(a) ? a.filter(Boolean) : []; }
    function range(minV, maxV) {
      var r = {};
      if (num(minV) != null) r.min = num(minV);
      if (num(maxV) != null) r.max = num(maxV);
      return Object.keys(r).length ? r : null;
    }
    if (arr(f.person_titles).length) {
      p.person_titles = arr(f.person_titles);
      p.include_similar_titles = !!f.include_similar_titles;
    }
    if (arr(f.person_seniorities).length) p.person_seniorities = arr(f.person_seniorities);
    if (arr(f.person_locations).length) p.person_locations = arr(f.person_locations);
    if (arr(f.organization_locations).length) p.organization_locations = arr(f.organization_locations);
    if (arr(f.contact_email_status).length) p.contact_email_status = arr(f.contact_email_status);
    if (arr(f.organization_num_employees_ranges).length) p.organization_num_employees_ranges = arr(f.organization_num_employees_ranges);
    if (f.q_keywords && String(f.q_keywords).trim()) p.q_keywords = String(f.q_keywords).trim();
    var kw = Array.from(new Set(arr(f.industry_tags).concat(arr(f.q_organization_keyword_tags))));
    if (kw.length) p.q_organization_keyword_tags = kw;
    if (arr(f.market_segments).length) p.market_segments = arr(f.market_segments);
    if (arr(f.q_organization_domains_list).length) p.q_organization_domains_list = arr(f.q_organization_domains_list);
    if (arr(f.person_linkedin_urls).length) p.person_linkedin_urls = arr(f.person_linkedin_urls);
    if (arr(f.tech_any).length) p.currently_using_any_of_technology_uids = arr(f.tech_any);
    if (arr(f.tech_all).length) p.currently_using_all_of_technology_uids = arr(f.tech_all);
    if (arr(f.tech_not).length) p.currently_not_using_any_of_technology_uids = arr(f.tech_not);
    var rev = range(f.revenue_min, f.revenue_max);
    if (rev) p.revenue_range = rev;
    var fy = range(f.founded_min, f.founded_max);
    if (fy) {
      p.organization_founded_year_range = fy;
      if (f.organization_include_unknown_founded_year) p.organization_include_unknown_founded_year = true;
    }
    if (arr(f.naics_codes).length) p.organization_naics_codes = arr(f.naics_codes);
    if (arr(f.not_naics_codes).length) p.not_organization_naics_codes = arr(f.not_naics_codes);
    if (arr(f.sic_codes).length) p.organization_sic_codes = arr(f.sic_codes);
    if (arr(f.not_sic_codes).length) p.not_organization_sic_codes = arr(f.not_sic_codes);
    if (arr(f.q_organization_job_titles).length) p.q_organization_job_titles = arr(f.q_organization_job_titles);
    if (arr(f.organization_job_locations).length) p.organization_job_locations = arr(f.organization_job_locations);
    var nj = range(f.jobs_min, f.jobs_max);
    if (nj) p.organization_num_jobs_range = nj;
    var posted = {};
    if (f.job_posted_min) posted.min = f.job_posted_min;
    if (f.job_posted_max) posted.max = f.job_posted_max;
    if (Object.keys(posted).length) p.organization_job_posted_at_range = posted;
    var td = {};
    if (num(f.years_title_min) != null) td.min = Math.round(num(f.years_title_min) * 365);
    if (num(f.years_title_max) != null) td.max = Math.round(num(f.years_title_max) * 365);
    if (Object.keys(td).length) p.person_days_in_current_title_range = td;
    var yoe = range(f.yoe_min, f.yoe_max);
    if (yoe) p.person_total_yoe_range = yoe;
    var dep = {};
    (Array.isArray(f.dept_counts) ? f.dept_counts : []).forEach(function (r) {
      if (!r || !r.key) return;
      var dr = range(r.min, r.max);
      if (dr) dep[r.key] = dr;
    });
    if (Object.keys(dep).length) p.organization_department_or_subdepartment_counts = dep;
    var gr = range(f.growth_min, f.growth_max);
    if (gr) {
      p.organization_headcount_growth_range = gr;
      // Apollo mide el crecimiento en una ventana: sin meses, 12 (igual que Empresas).
      p.organization_headcount_growth_past_n_months = num(f.growth_months) != null ? Math.max(1, Math.round(num(f.growth_months))) : 12;
    }
    return p;
  }

  // ── Form components ────────────────────────────────────────────────────
  // Tag input: Enter/comma/blur adds chip; chips removable; .icp-tag look.
  function tagInput(opts) {
    var box = h('div', { class: 'pros-tagbox' });
    var input = h('input', { type: 'text', placeholder: opts.placeholder || '' });
    function fire() { if (opts.onChange) opts.onChange(); }
    function removeVal(val) {
      var arr = opts.get();
      var i = arr.indexOf(val);
      if (i > -1) arr.splice(i, 1);
      render(); fire();
    }
    function commit() {
      var raw = input.value;
      input.value = '';
      var added = false;
      raw.split(',').forEach(function (piece) {
        var t = piece.trim();
        if (!t) return;
        var val = opts.normalize ? opts.normalize(t) : t;
        if (!val) return;
        var arr = opts.get();
        if (arr.indexOf(val) === -1) { arr.push(val); added = true; }
      });
      if (added) { render(); fire(); }
    }
    input.addEventListener('keydown', function (e) {
      if (e.key === 'Enter' || e.key === ',') { e.preventDefault(); commit(); }
    });
    input.addEventListener('blur', function () { if (input.value.trim()) commit(); });
    box.addEventListener('click', function (e) { if (e.target === box) input.focus(); });
    function render() {
      box.innerHTML = '';
      opts.get().forEach(function (val) {
        var x = h('button', { type: 'button', class: 'pros-tag-x', 'aria-label': 'Quitar', text: '×' });
        x.addEventListener('click', function () { removeVal(val); });
        box.appendChild(h('span', { class: 'icp-tag' }, val, x)); // text node → auto-escaped
      });
      box.appendChild(input);
    }
    render();
    box.refreshTags = render;
    return box;
  }

  // Multi-toggle chips (.seniority-tag pattern).
  function chipGroup(opts) {
    var wrap = h('div', { class: 'pros-chips' });
    var syncs = [];
    (opts.options || []).forEach(function (o) {
      var chip = h('span', { class: 'seniority-tag', role: 'button', tabindex: '0', text: o.label });
      function sync() { chip.classList.toggle('active', opts.get().indexOf(o.value) > -1); }
      function toggle() {
        var arr = opts.get();
        var i = arr.indexOf(o.value);
        if (i > -1) arr.splice(i, 1); else arr.push(o.value);
        sync();
        if (opts.onChange) opts.onChange();
      }
      chip.addEventListener('click', toggle);
      chip.addEventListener('keydown', function (e) { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); toggle(); } });
      syncs.push(sync);
      sync();
      wrap.appendChild(chip);
    });
    wrap.refreshChips = function () { syncs.forEach(function (s) { s(); }); };
    return wrap;
  }

  // Desplegable con búsqueda (como Apollo): muestra todas las opciones al enfocar,
  // filtra al escribir, y acepta varias separadas por coma (se incluyen todas).
  // opts.options = [{ value, label, group? }]; opts.allowFree = acepta texto que no
  // está en la lista; opts.groupLabels = nombres de grupo para los títulos.
  function comboInput(opts) {
    var wrap = h('div', { class: 'pros-combo' });
    var box = h('div', { class: 'pros-tagbox' });
    var input = h('input', { type: 'text', placeholder: opts.placeholder || '', autocomplete: 'off', role: 'combobox', 'aria-expanded': 'false', 'aria-autocomplete': 'list' });
    var list = h('div', { class: 'pros-combo-list', role: 'listbox', hidden: 'hidden' });
    var options = opts.options || [];
    var active = -1;
    var shown = [];
    function norm(t) {
      return String(t || '').toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g, '').replace(/\s+/g, ' ').trim();
    }
    function labelOf(val) {
      for (var i = 0; i < options.length; i++) if (options[i].value === val) return options[i].label;
      return val;
    }
    function fire() { if (opts.onChange) opts.onChange(); }
    function has(val) { return opts.get().indexOf(val) > -1; }
    function add(val) {
      if (!val || has(val)) return false;
      opts.get().push(val);
      return true;
    }
    function resolve(piece) {
      var n = norm(piece);
      if (!n) return null;
      for (var i = 0; i < options.length; i++) {
        if (norm(options[i].label) === n || norm(options[i].value) === n) return options[i].value;
      }
      return opts.allowFree === false ? null : piece.trim();
    }
    function commitText() {
      var raw = input.value;
      var added = false;
      var rejected = [];
      raw.split(',').forEach(function (piece) {
        if (!piece.trim()) return;
        var val = resolve(piece);
        if (val == null) { rejected.push(piece.trim()); return; }
        if (add(val)) added = true;
      });
      input.value = rejected.join(', ');
      if (added) { renderTags(); fire(); }
      renderList();
    }
    function pick(o) {
      if (add(o.value)) { renderTags(); fire(); }
      input.value = '';
      renderList();
      input.focus();
    }
    function removeVal(val) {
      var arr = opts.get();
      var i = arr.indexOf(val);
      if (i > -1) arr.splice(i, 1);
      renderTags(); renderList(); fire();
    }
    function renderTags() {
      // No saca el input del DOM: así no pierde el foco al agregar con coma o Enter.
      Array.prototype.slice.call(box.children).forEach(function (c) { if (c !== input) box.removeChild(c); });
      if (input.parentNode !== box) box.appendChild(input);
      opts.get().forEach(function (val) {
        var x = h('button', { type: 'button', class: 'pros-tag-x', 'aria-label': 'Quitar', text: '×' });
        x.addEventListener('mousedown', function (e) { e.preventDefault(); });
        x.addEventListener('click', function () { removeVal(val); });
        box.insertBefore(h('span', { class: 'icp-tag' + (opts.noTranslate ? ' notranslate' : '') }, labelOf(val), x), input);
      });
    }
    function open() { list.hidden = false; input.setAttribute('aria-expanded', 'true'); }
    function close() { list.hidden = true; input.setAttribute('aria-expanded', 'false'); active = -1; }
    function renderList() {
      // Filtra por lo último que se está escribiendo (después de la última coma).
      var parts = input.value.split(',');
      var q = norm(parts[parts.length - 1]);
      list.innerHTML = '';
      shown = options.filter(function (o) {
        if (has(o.value)) return false;
        return !q || norm(o.label).indexOf(q) > -1 || norm(o.value).indexOf(q) > -1;
      });
      if (active >= shown.length) active = shown.length - 1;
      var lastGroup = null;
      shown.forEach(function (o, idx) {
        if (o.group && o.group !== lastGroup && !q) {
          lastGroup = o.group;
          list.appendChild(h('div', { class: 'pros-combo-grp', text: (opts.groupLabels && opts.groupLabels[o.group]) || o.group }));
        }
        var el = h('div', { class: 'pros-combo-opt' + (idx === active ? ' is-active' : '') + (opts.noTranslate ? ' notranslate' : ''), role: 'option', text: o.label });
        el.addEventListener('mousedown', function (e) { e.preventDefault(); pick(o); });
        list.appendChild(el);
      });
      if (!shown.length) {
        list.appendChild(h('div', { class: 'pros-combo-empty', text: q && opts.allowFree !== false
          ? 'Sin coincidencias en la lista — Enter para agregarlo tal cual'
          : 'Sin coincidencias' }));
      }
    }
    function move(d) {
      if (list.hidden) { open(); renderList(); return; }
      if (!shown.length) return;
      active = (active + d + shown.length) % shown.length;
      renderList();
      var el = list.querySelectorAll('.pros-combo-opt')[active];
      if (el && el.scrollIntoView) el.scrollIntoView({ block: 'nearest' });
    }
    input.addEventListener('focus', function () { open(); renderList(); });
    input.addEventListener('input', function () { active = -1; open(); renderList(); });
    input.addEventListener('keydown', function (e) {
      if (e.key === 'ArrowDown') { e.preventDefault(); move(1); }
      else if (e.key === 'ArrowUp') { e.preventDefault(); move(-1); }
      else if (e.key === 'Enter') {
        e.preventDefault();
        if (!list.hidden && active > -1 && shown[active]) pick(shown[active]);
        else commitText();
      } else if (e.key === ',') { e.preventDefault(); commitText(); }
      else if (e.key === 'Escape') { close(); }
      else if (e.key === 'Backspace' && !input.value) {
        var arr = opts.get();
        if (arr.length) removeVal(arr[arr.length - 1]);
      }
    });
    input.addEventListener('paste', function () { setTimeout(function () { if (input.value.indexOf(',') > -1) commitText(); }, 0); });
    input.addEventListener('blur', function () { if (input.value.trim()) commitText(); close(); });
    box.addEventListener('click', function (e) { if (e.target === box) input.focus(); });
    renderTags();
    wrap.appendChild(box);
    wrap.appendChild(list);
    wrap.refreshTags = function () { renderTags(); if (!list.hidden) renderList(); };
    return wrap;
  }

  // Input bound to a scalar filter field.
  function boundInput(opts) {
    var attrs = { type: opts.type || 'text', placeholder: opts.placeholder || '' };
    if (opts.attrs) Object.keys(opts.attrs).forEach(function (k) { attrs[k] = opts.attrs[k]; });
    var input = h('input', attrs);
    var v = opts.get();
    input.value = v == null ? '' : v;
    input.addEventListener('input', function () {
      opts.set(input.value);
      if (opts.onChange) opts.onChange();
    });
    return input;
  }

  function boundCheckbox(labelText, opts) {
    var cb = h('input', { type: 'checkbox' });
    cb.checked = !!opts.get();
    cb.addEventListener('change', function () {
      opts.set(cb.checked);
      if (opts.onChange) opts.onChange();
    });
    return h('label', { class: 'pros-check' }, cb, labelText);
  }

  function minMaxRow(minEl, maxEl) {
    return h('div', { class: 'pros-minmax' }, minEl, h('span', { style: 'color:var(--text3)', text: '–' }), maxEl);
  }

  function lbl(text) { return h('div', { class: 'pros-lbl', text: text }); }

  // Facturación anual (como el filtro «Revenue» de Apollo): rangos rápidos que
  // fijan mín/máx + rango propio en USD y una línea que lo lee en claro. Lo
  // usan Personas y Empresas (company-search.js, vía window.prospecting).
  // opts.get() → { min, max } (strings en USD); opts.set(min, max).
  var REVENUE_M = 1000000;
  var REVENUE_PRESETS = [
    { label: 'Menos de 1 M', min: '', max: String(REVENUE_M) },
    { label: '1 M – 10 M', min: String(REVENUE_M), max: String(10 * REVENUE_M) },
    { label: '10 M – 50 M', min: String(10 * REVENUE_M), max: String(50 * REVENUE_M) },
    { label: '50 M – 100 M', min: String(50 * REVENUE_M), max: String(100 * REVENUE_M) },
    { label: '100 M – 500 M', min: String(100 * REVENUE_M), max: String(500 * REVENUE_M) },
    { label: '500 M – 1.000 M', min: String(500 * REVENUE_M), max: String(1000 * REVENUE_M) },
    { label: 'Más de 1.000 M', min: String(1000 * REVENUE_M), max: '' },
  ];
  function revenueRange(opts) {
    var M = REVENUE_M;
    var wrap = h('div', { class: 'pros-revenue' });
    function s(v) { return v == null ? '' : String(v); }
    function cur() { var c = opts.get() || {}; return { min: s(c.min), max: s(c.max) }; }
    var chips = h('div', { class: 'pros-chips' });
    var minIn, maxIn;
    var summary = h('div', { class: 'pros-hint', style: 'margin-top:6px' });
    function money(v) {
      var n = Number(v);
      if (!isFinite(n)) return '';
      var fmt = function (x) { return window.i18n && window.i18n.formatNumber ? window.i18n.formatNumber(x) : String(x); };
      if (n >= 1000 * M) return 'US$ ' + fmt(Math.round(n / (1000 * M) * 10) / 10) + ' mil M';
      if (n >= M) return 'US$ ' + fmt(Math.round(n / M * 10) / 10) + ' M';
      return 'US$ ' + fmt(n);
    }
    function paint() {
      var c = cur();
      Array.prototype.forEach.call(chips.children, function (el, i) {
        var on = REVENUE_PRESETS[i].min === c.min && REVENUE_PRESETS[i].max === c.max;
        el.classList.toggle('active', on);
        el.setAttribute('aria-pressed', on ? 'true' : 'false');
      });
      if (minIn && document.activeElement !== minIn) minIn.value = c.min;
      if (maxIn && document.activeElement !== maxIn) maxIn.value = c.max;
      var lo = c.min !== '' ? money(c.min) : '', hi = c.max !== '' ? money(c.max) : '';
      summary.textContent = lo && hi ? 'Entre ' + lo + ' y ' + hi + ' al año.'
        : lo ? 'Desde ' + lo + ' al año.'
        : hi ? 'Hasta ' + hi + ' al año.'
        : 'Elige un rango o escribe el tuyo. Las empresas sin facturación conocida quedan fuera al filtrar.';
    }
    REVENUE_PRESETS.forEach(function (p) {
      var b = h('span', { class: 'seniority-tag', role: 'button', tabindex: '0', text: p.label });
      function pick() {
        var c = cur(), on = p.min === c.min && p.max === c.max;
        opts.set(on ? '' : p.min, on ? '' : p.max);
        paint();
        if (opts.onChange) opts.onChange();
      }
      b.addEventListener('click', pick);
      b.addEventListener('keydown', function (e) { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); pick(); } });
      chips.appendChild(b);
    });
    function onInput() { opts.set(minIn.value, maxIn.value); paint(); if (opts.onChange) opts.onChange(); }
    minIn = h('input', { type: 'number', placeholder: 'Mín', min: '0', step: '100000', 'aria-label': 'Facturación mínima (USD)' });
    maxIn = h('input', { type: 'number', placeholder: 'Máx', min: '0', step: '100000', 'aria-label': 'Facturación máxima (USD)' });
    minIn.addEventListener('input', onInput);
    maxIn.addEventListener('input', onInput);
    if (opts.onEnter) [minIn, maxIn].forEach(function (i) { i.addEventListener('keydown', function (e) { if (e.key === 'Enter') opts.onEnter(); }); });
    wrap.appendChild(lbl('Rangos (USD)'));
    wrap.appendChild(chips);
    var lbl2 = lbl('Rango propio (USD)'); lbl2.style.marginTop = '10px';
    wrap.appendChild(lbl2);
    wrap.appendChild(minMaxRow(minIn, maxIn));
    wrap.appendChild(summary);
    paint();
    return wrap;
  }

  // ── Filter panel (11 collapsible accordion sections) ───────────────────
  function buildFilterPanel() {
    function f() { return state.search.filters; }
    function changed() { persistFilters(); updateFilterBadges(); }
    var panel = h('div', { class: 'chart-card', style: 'padding:0;overflow:hidden' });
    state.search.badgeSecs = [];

    // keys = campos de `filters` que pertenecen a la sección; con ellos
    // aparece el botón «Limpiar sección» (solo si hay algo aplicado).
    function section(title, countFn, build, open, keys) {
      var badge = h('span', { class: 'pros-acc-badge' });
      var body = h('div', { class: 'pros-acc-body' });
      var head = h('div', { class: 'pros-acc-head' },
        h('span', { text: title }), badge, h('span', { class: 'pros-acc-chev', text: '›' }));
      var wasOpen = (state.search.openSecs || {})[title];
      var acc = h('div', { class: 'pros-acc' + ((wasOpen != null ? wasOpen : open) ? ' open' : '') }, head, body);
      head.addEventListener('click', function () {
        acc.classList.toggle('open');
        state.search.openSecs = state.search.openSecs || {};
        state.search.openSecs[title] = acc.classList.contains('open');
      });
      build(body);
      var entry = { badge: badge, countFn: countFn };
      if (keys && keys.length) {
        var clr = h('button', { type: 'button', class: 'btn btn-ghost btn-sm pros-acc-clear', text: 'Limpiar ' + title.toLowerCase() });
        clr.addEventListener('click', guarded(function () { clearSection(title, keys); }));
        body.appendChild(clr);
        entry.clearBtn = clr;
      }
      state.search.badgeSecs.push(entry);
      panel.appendChild(acc);
    }

    function scalarCount(keys) {
      var n = 0;
      keys.forEach(function (k) { if (f()[k] !== '' && f()[k] != null && f()[k] !== false) n++; });
      return n;
    }

    // 0. Búsquedas guardadas
    section('Búsquedas guardadas', function () { return peopleSaved(state.cache.savedSearches).length; }, function (body) {
      var list = h('div', { style: 'display:flex;flex-direction:column;gap:6px' });
      if (window.Skeleton) list.innerHTML = window.Skeleton.listRows(2, { avatar: false });
      else list.appendChild(h('div', { style: 'font-size:12px;color:var(--text3)', text: 'Cargando…' }));
      body.appendChild(list);
      function renderList(rows) {
        rows = peopleSaved(rows);
        list.innerHTML = '';
        if (!rows.length) {
          list.appendChild(h('div', { style: 'font-size:12px;color:var(--text3)', text: 'Aún no guardas ninguna búsqueda.' }));
          return;
        }
        rows.forEach(function (row) {
          var isActive = String(row.id) === getActiveSavedId();
          var exLbl = excludedLabel(Object.assign(defaultFilters(), row.filters || {}));
          var loadBtn = h('button', {
            type: 'button', class: 'btn btn-ghost btn-sm',
            style: 'flex:1;justify-content:flex-start' + (isActive ? ';font-weight:700;color:var(--accent)' : ''),
            text: row.name + (exLbl ? ' · ' + exLbl : ''),
            title: isActive ? 'Búsqueda cargada' : 'Cargar esta búsqueda',
          });
          loadBtn.addEventListener('click', guarded(function () {
            state.search.filters = Object.assign(defaultFilters(), row.filters || {});
            setActiveSavedId(row.id);
            persistFilters();
            state.search.panelHost.innerHTML = '';
            state.search.panelHost.appendChild(buildFilterPanel());
            updateFilterBadges();
            toast('Búsqueda «' + row.name + '» cargada.', 'info');
            runSearch(1, true);
          }));
          var delBtn = h('button', { type: 'button', class: 'btn btn-ghost btn-sm', text: '🗑', title: 'Eliminar' });
          delBtn.addEventListener('click', guarded(function () {
            return Promise.resolve(pd().deleteSavedSearch(row.id)).then(function () {
              if (String(row.id) === getActiveSavedId()) setActiveSavedId(null);
              state.cache.savedSearches = null;
              return loadSavedSearches(true);
            }).then(function (rows2) { renderList(rows2); updateFilterBadges(); toast('Búsqueda eliminada.', 'info'); });
          }));
          list.appendChild(h('div', { style: 'display:flex;align-items:center;gap:4px' }, loadBtn, delBtn));
        });
      }
      state.search.refreshSavedSearches = function () {
        return loadSavedSearches(true).then(function (rows) {
          renderList(rows);
          updateFilterBadges();
        });
      };
      loadSavedSearches(false).then(renderList).catch(function (e) {
        list.innerHTML = '';
        list.appendChild(h('div', { style: 'font-size:12px;color:var(--red)', text: errMsg(e) }));
      });
    });

    // 0b. Filtros importados de un enlace de Apollo que viajan tal cual.
    if (Object.keys(f().apollo_extra || {}).length) {
      section('Filtros importados de Apollo', function (x) { return Object.keys(x.apollo_extra || {}).length; }, function (body) {
        var parser = window.ApolloSearchUrl;
        var listBox = h('div', { style: 'display:flex;flex-direction:column;gap:4px' });
        function renderExtra() {
          listBox.innerHTML = '';
          var extra = f().apollo_extra || {};
          var rows = parser ? parser.describeExtra(extra) : Object.keys(extra).map(function (k) { return { key: k, label: k, values: [] }; });
          if (!rows.length) {
            listBox.appendChild(h('div', { style: 'font-size:12px;color:var(--text3)', text: 'Ya quitaste todos los filtros importados.' }));
            return;
          }
          rows.forEach(function (x) {
            var del = h('button', { type: 'button', class: 'btn btn-ghost btn-sm', text: '×', title: 'Quitar este filtro', 'aria-label': 'Quitar ' + x.label });
            del.addEventListener('click', function () { delete f().apollo_extra[x.key]; changed(); renderExtra(); });
            listBox.appendChild(h('div', { style: 'display:flex;align-items:flex-start;gap:6px;font-size:12.5px;color:var(--text2);line-height:1.4;word-break:break-word' },
              h('div', { style: 'flex:1;min-width:0' }, h('b', { text: x.label + ': ' }), h('span', { class: 'notranslate', text: x.values.join(', ') })),
              del));
          });
        }
        renderExtra();
        body.appendChild(listBox);
        body.appendChild(h('div', {
          style: 'font-size:11.5px;color:var(--text3);margin-top:6px;line-height:1.4',
          text: 'Se envían a Apollo tal como estaban en tu búsqueda. Compara el total con el que muestra Apollo.',
        }));
      }, true);
    }

    // 1. Excluir listas — no volver a mostrar a quien ya está guardado
    section('Excluir listas', excludedListCount, function (body) {
      body.appendChild(boundCheckbox('Todas mis listas', {
        get: function () { return f().exclude_all_lists; },
        set: function (v) { f().exclude_all_lists = !!v; },
        onChange: function () { syncAllLists(); changed(); reapplyExclusions(); },
      }));
      var pickWrap = h('div', { style: 'margin-top:10px' });
      body.appendChild(pickWrap);
      pickWrap.appendChild(lbl('O solo las listas que elijas'));
      var chipsHost = h('div', null);
      function syncAllLists() {
        var on = !!f().exclude_all_lists;
        pickWrap.style.opacity = on ? '.45' : '';
        pickWrap.style.pointerEvents = on ? 'none' : '';
        pickWrap.setAttribute('aria-disabled', on ? 'true' : 'false');
      }
      syncAllLists();
      if (window.Skeleton) chipsHost.innerHTML = window.Skeleton.listRows(2, { avatar: false });
      else chipsHost.appendChild(h('div', { style: 'font-size:12px;color:var(--text3)', text: 'Cargando…' }));
      pickWrap.appendChild(chipsHost);
      body.appendChild(h('div', {
        style: 'font-size:11.5px;color:var(--text3);margin-top:6px;line-height:1.4',
        text: 'Oculta de los resultados a quienes ya guardaste (por persona de Apollo o perfil de LinkedIn), para no volver a contactarlos.',
      }));
      function renderChips(lists) {
        chipsHost.innerHTML = '';
        if (!lists.length) {
          chipsHost.appendChild(h('div', { style: 'font-size:12px;color:var(--text3)', text: 'Aún no tienes listas guardadas.' }));
          return;
        }
        var validIds = new Set(lists.map(function (l) { return String(l.id); }));
        f().exclude_list_ids = f().exclude_list_ids.filter(function (id) { return validIds.has(id); });
        chipsHost.appendChild(chipGroup({
          options: lists.map(function (l) { return { label: l.name + ' (' + fmtNum(l.member_count || 0) + ')', value: String(l.id) }; }),
          get: function () { return f().exclude_list_ids; },
          onChange: function () { changed(); reapplyExclusions(); },
        }));
      }
      state.search.refreshExcludeLists = function () {
        return loadLists(true).then(renderChips);
      };
      loadLists(false).then(renderChips).catch(function (e) {
        chipsHost.innerHTML = '';
        chipsHost.appendChild(h('div', { style: 'font-size:12px;color:var(--red)', text: errMsg(e) }));
      });

      // Listas guardadas en Apollo. Solo aparece si apollo-proxy la habilita
      // para esta cuenta (fetchApolloLists → null en las demás).
      var apolloHost = h('div', null);
      body.appendChild(apolloHost);
      function renderApollo(labels) {
        apolloHost.innerHTML = '';
        if (labels === null) {
          f().exclude_apollo_list_ids = [];
          return;
        }
        var head = h('div', { style: 'display:flex;align-items:center;justify-content:space-between;gap:8px;margin-top:14px' });
        head.appendChild(lbl('Listas de Apollo'));
        var reload = h('button', { type: 'button', class: 'btn btn-ghost btn-sm', text: '↻ Actualizar', title: 'Volver a traer las listas de tu Apollo' });
        reload.addEventListener('click', function () {
          apolloHost.innerHTML = '';
          apolloHost.appendChild(h('div', { style: 'font-size:12px;color:var(--text3);margin-top:14px', text: 'Cargando listas de Apollo…' }));
          state.search._apolloExcludeCache = null;
          state.search._excludeCache = null;
          pd().fetchApolloLists().then(function (l) { state.search.apolloLabels = l; renderApollo(l); reapplyExclusions(); })
            .catch(showApolloError);
        });
        head.appendChild(reload);
        apolloHost.appendChild(head);
        if (!labels.length) {
          apolloHost.appendChild(h('div', { style: 'font-size:12px;color:var(--text3)', text: 'Tu cuenta de Apollo no tiene listas de contactos.' }));
          f().exclude_apollo_list_ids = [];
          return;
        }
        var valid = new Set(labels.map(function (l) { return l.id; }));
        f().exclude_apollo_list_ids = (f().exclude_apollo_list_ids || []).filter(function (id) { return valid.has(id); });
        apolloHost.appendChild(chipGroup({
          options: labels.map(function (l) { return { label: l.name + (l.count != null ? ' (' + fmtNum(l.count) + ')' : ''), value: l.id }; }),
          get: function () { return f().exclude_apollo_list_ids; },
          onChange: function () { changed(); reapplyExclusions(); },
        }));
        apolloHost.appendChild(h('div', {
          style: 'font-size:11.5px;color:var(--text3);margin-top:6px;line-height:1.4',
          text: 'Oculta a quienes ya están guardados en esas listas de tu Apollo. No se copian a Predictable.',
        }));
      }
      function showApolloError(e) {
        apolloHost.innerHTML = '';
        apolloHost.appendChild(h('div', { style: 'font-size:12px;color:var(--red);margin-top:14px', text: 'Listas de Apollo: ' + errMsg(e) }));
      }
      if (state.search.apolloLabels !== undefined) renderApollo(state.search.apolloLabels);
      else {
        pd().fetchApolloLists().then(function (l) {
          state.search.apolloLabels = l;
          renderApollo(l);
          if (l && (f().exclude_apollo_list_ids || []).length) reapplyExclusions();
        }).catch(showApolloError);
      }
    }, false, ['exclude_all_lists', 'exclude_list_ids', 'exclude_apollo_list_ids']);

    // 2. Cargos
    section('Cargos', function (x) { return x.person_titles.length + x.person_seniorities.length; }, function (body) {
      body.appendChild(lbl('Cargos'));
      body.appendChild(comboInput({
        placeholder: 'Busca o escribe cargos, separados por coma',
        options: TITLE_SUGGESTIONS.map(function (t) { return { value: t, label: t }; }),
        noTranslate: true,
        get: function () { return f().person_titles; }, onChange: changed,
      }));
      body.appendChild(h('div', { class: 'pros-hint', text: 'Elige de la lista o escribe varios separados por coma: se buscan todos.' }));
      body.appendChild(boundCheckbox('Incluir cargos similares', {
        get: function () { return f().include_similar_titles; },
        set: function (v) { f().include_similar_titles = v; }, onChange: changed,
      }));
      body.appendChild(lbl('Seniority'));
      body.appendChild(chipGroup({
        options: enums().seniorities || [],
        get: function () { return f().person_seniorities; }, onChange: changed,
      }));
    }, true, ['person_titles', 'include_similar_titles', 'person_seniorities']);

    // 3. Ubicación
    section('Ubicación', function (x) { return x.person_locations.length + x.organization_locations.length; }, function (body) {
      body.appendChild(lbl('Ubicación de la persona'));
      var countryChips = null;
      var personLocInput = tagInput({
        placeholder: 'País, estado o ciudad',
        get: function () { return f().person_locations; },
        onChange: function () { changed(); if (countryChips) countryChips.refreshChips(); },
      });
      body.appendChild(personLocInput);
      countryChips = chipGroup({
        options: enums().countries || [],
        get: function () { return f().person_locations; },
        onChange: function () { changed(); personLocInput.refreshTags(); },
      });
      body.appendChild(countryChips);
      body.appendChild(lbl('Ubicación de la empresa (HQ)'));
      body.appendChild(tagInput({
        placeholder: 'País, estado o ciudad',
        get: function () { return f().organization_locations; }, onChange: changed,
      }));
    }, false, ['person_locations', 'organization_locations']);

    // 4. Email
    section('Email', function (x) { return x.contact_email_status.length; }, function (body) {
      body.appendChild(lbl('Estado del email'));
      body.appendChild(chipGroup({
        options: EMAIL_STATUS_OPTIONS,
        get: function () { return f().contact_email_status; }, onChange: changed,
      }));
    }, false, ['contact_email_status']);

    // 5. Nº de empleados
    section('Nº de empleados', function (x) { return x.organization_num_employees_ranges.length; }, function (body) {
      body.appendChild(chipGroup({
        options: enums().employee_ranges || [],
        get: function () { return f().organization_num_employees_ranges; }, onChange: changed,
      }));
    }, false, ['organization_num_employees_ranges']);

    // 5b. Facturación anual (como el filtro «Revenue» de Apollo): rangos
    // rápidos que fijan mín/máx + rango propio en USD. Mismas claves que
    // antes (revenue_min/revenue_max → revenue_range), así las búsquedas
    // guardadas, el brief y el enlace de Apollo siguen funcionando.
    section('Facturación anual', function () {
      return scalarCount(['revenue_min', 'revenue_max']) ? 1 : 0;
    }, function (body) {
      body.appendChild(revenueRange({
        get: function () { return { min: f().revenue_min, max: f().revenue_max }; },
        set: function (lo, hi) { f().revenue_min = lo; f().revenue_max = hi; },
        onChange: changed,
      }));
    }, false, ['revenue_min', 'revenue_max']);

    // 5c. Crecimiento y equipo (mismos filtros que Empresas)
    section('Crecimiento y equipo', function (x) {
      var deptActive = (x.dept_counts || []).filter(function (r) { return r && r.key && (r.min !== '' || r.max !== ''); }).length;
      return deptActive + scalarCount(['growth_min', 'growth_max']);
    }, function (body) {
      body.appendChild(lbl('Crecimiento de empleados (%)'));
      body.appendChild(minMaxRow(
        boundInput({ type: 'number', placeholder: 'Mín %', get: function () { return f().growth_min; }, set: function (v) { f().growth_min = v; }, onChange: changed }),
        boundInput({ type: 'number', placeholder: 'Máx %', get: function () { return f().growth_max; }, set: function (v) { f().growth_max = v; }, onChange: changed })
      ));
      body.appendChild(lbl('En los últimos N meses'));
      body.appendChild(boundInput({
        type: 'number', placeholder: 'Ej. 6 (si lo dejas vacío, 12)', attrs: { min: '1' },
        get: function () { return f().growth_months; }, set: function (v) { f().growth_months = v; }, onChange: changed,
      }));
      body.appendChild(h('div', { class: 'pros-hint', text: 'Por ejemplo, de 10 a 100 = empresas que crecieron entre 10 % y 100 %.' }));
      body.appendChild(lbl('Empleados por departamento'));
      var rowsWrap = h('div', { style: 'display:flex;flex-direction:column;gap:8px' });
      function renderDeptRows() {
        rowsWrap.innerHTML = '';
        f().dept_counts.forEach(function (row, idx) {
          var sel = h('select', null);
          DEPT_OPTIONS.forEach(function (o) {
            var opt = h('option', { value: o.value, text: o.label });
            if (o.value === row.key) opt.selected = true;
            sel.appendChild(opt);
          });
          sel.addEventListener('change', function () { row.key = sel.value; changed(); });
          var minI = h('input', { type: 'number', placeholder: 'Mín', min: '0', style: 'width:64px' });
          minI.value = row.min || '';
          minI.addEventListener('input', function () { row.min = minI.value; changed(); });
          var maxI = h('input', { type: 'number', placeholder: 'Máx', min: '0', style: 'width:64px' });
          maxI.value = row.max || '';
          maxI.addEventListener('input', function () { row.max = maxI.value; changed(); });
          var rm = h('button', { type: 'button', class: 'pros-tag-x', 'aria-label': 'Quitar departamento', text: '×' });
          rm.addEventListener('click', function () { f().dept_counts.splice(idx, 1); renderDeptRows(); changed(); });
          rowsWrap.appendChild(h('div', { class: 'pros-minmax' }, sel, minI, maxI, rm));
        });
      }
      renderDeptRows();
      body.appendChild(rowsWrap);
      var addBtn = h('button', { type: 'button', class: 'btn btn-ghost btn-sm', text: '+ Agregar departamento' });
      addBtn.addEventListener('click', function () {
        f().dept_counts.push({ key: 'c_suite', min: '', max: '' });
        renderDeptRows(); changed();
      });
      body.appendChild(addBtn);
      body.appendChild(h('div', { class: 'pros-hint', text: 'Ej. Ventas con 10 a 50 personas.' }));
    }, false, ['dept_counts', 'growth_min', 'growth_max', 'growth_months']);

    // 6. Industria y keywords
    section('Industria y keywords', function (x) {
      return x.industry_tags.length + x.q_organization_keyword_tags.length + x.market_segments.length +
        (x.q_keywords && String(x.q_keywords).trim() ? 1 : 0) +
        x.naics_codes.length + x.not_naics_codes.length + x.sic_codes.length + x.not_sic_codes.length;
    }, function (body) {
      body.appendChild(lbl('Industrias'));
      body.appendChild(comboInput({
        placeholder: 'Busca industrias o escribe varias separadas por coma',
        options: enums().industries || [],
        groupLabels: INDUSTRY_GROUP_LABELS,
        get: function () { return f().industry_tags; }, onChange: changed,
      }));
      body.appendChild(h('div', { class: 'pros-hint', text: 'Elige de la lista o escribe varias separadas por coma: se incluyen todas.' }));
      body.appendChild(lbl('Keywords de la empresa'));
      body.appendChild(tagInput({
        placeholder: 'Ej. saas, logística — Enter para agregar',
        get: function () { return f().q_organization_keyword_tags; }, onChange: changed,
      }));
      body.appendChild(lbl('Segmento de mercado'));
      body.appendChild(tagInput({
        placeholder: 'Ej. B2B, Enterprise',
        get: function () { return f().market_segments; }, onChange: changed,
      }));
      body.appendChild(h('div', { class: 'pros-hint', text: 'Se compara con las etiquetas y el nombre de la empresa.' }));
      body.appendChild(lbl('Búsqueda libre'));
      body.appendChild(boundInput({
        placeholder: 'Texto libre sobre la persona o empresa',
        get: function () { return f().q_keywords; },
        set: function (v) { f().q_keywords = v; }, onChange: changed,
      }));
      body.appendChild(lbl('Códigos NAICS'));
      body.appendChild(tagInput({
        placeholder: 'Ej. 541511', normalize: digitsOnly,
        get: function () { return f().naics_codes; }, onChange: changed,
      }));
      body.appendChild(lbl('Excluir códigos NAICS'));
      body.appendChild(tagInput({
        placeholder: 'Ej. 522110', normalize: digitsOnly,
        get: function () { return f().not_naics_codes; }, onChange: changed,
      }));
      body.appendChild(lbl('Códigos SIC'));
      body.appendChild(tagInput({
        placeholder: 'Ej. 7372', normalize: digitsOnly,
        get: function () { return f().sic_codes; }, onChange: changed,
      }));
      body.appendChild(lbl('Excluir códigos SIC'));
      body.appendChild(tagInput({
        placeholder: 'Ej. 6021', normalize: digitsOnly,
        get: function () { return f().not_sic_codes; }, onChange: changed,
      }));
    }, false, ['industry_tags', 'q_organization_keyword_tags', 'market_segments', 'q_keywords', 'naics_codes', 'not_naics_codes', 'sic_codes', 'not_sic_codes']);

    // 7. Empresa
    section('Empresa', function (x) { return x.q_organization_domains_list.length + x.person_linkedin_urls.length; }, function (body) {
      body.appendChild(lbl('Dominios'));
      body.appendChild(tagInput({
        placeholder: 'Ej. empresa.com — Enter para agregar',
        normalize: normalizeDomain,
        get: function () { return f().q_organization_domains_list; }, onChange: changed,
      }));
      body.appendChild(lbl('URLs de LinkedIn de personas'));
      body.appendChild(tagInput({
        placeholder: 'https://linkedin.com/in/…',
        get: function () { return f().person_linkedin_urls; }, onChange: changed,
      }));
    }, false, ['q_organization_domains_list', 'person_linkedin_urls']);

    // 8. Tecnologías
    section('Tecnologías', function (x) { return x.tech_any.length + x.tech_all.length + x.tech_not.length; }, function (body) {
      body.appendChild(lbl('Usa alguna de'));
      body.appendChild(tagInput({
        placeholder: 'Ej. salesforce, hubspot', normalize: techSlug,
        get: function () { return f().tech_any; }, onChange: changed,
      }));
      body.appendChild(lbl('Usa todas'));
      body.appendChild(tagInput({
        placeholder: 'Ej. shopify', normalize: techSlug,
        get: function () { return f().tech_all; }, onChange: changed,
      }));
      body.appendChild(lbl('No usa'));
      body.appendChild(tagInput({
        placeholder: 'Ej. sap', normalize: techSlug,
        get: function () { return f().tech_not; }, onChange: changed,
      }));
      body.appendChild(h('div', { class: 'pros-hint', text: 'Se normaliza al slug de Apollo (minúsculas, espacios y puntos → guion bajo).' }));
    }, false, ['tech_any', 'tech_all', 'tech_not']);

    // 9. Año de fundación (la facturación tiene sección propia, arriba)
    section('Año de fundación', function (x) {
      return scalarCount(['founded_min', 'founded_max']) +
        (x.organization_include_unknown_founded_year ? 1 : 0);
    }, function (body) {
      body.appendChild(minMaxRow(
        boundInput({ type: 'number', placeholder: 'Desde', attrs: { min: '1800', max: '2100' }, get: function () { return f().founded_min; }, set: function (v) { f().founded_min = v; }, onChange: changed }),
        boundInput({ type: 'number', placeholder: 'Hasta', attrs: { min: '1800', max: '2100' }, get: function () { return f().founded_max; }, set: function (v) { f().founded_max = v; }, onChange: changed })
      ));
      body.appendChild(boundCheckbox('Incluir año desconocido', {
        get: function () { return f().organization_include_unknown_founded_year; },
        set: function (v) { f().organization_include_unknown_founded_year = v; }, onChange: changed,
      }));
    }, false, ['founded_min', 'founded_max', 'organization_include_unknown_founded_year']);

    // 10. Señales de contratación
    section('Señales de contratación', function (x) {
      return x.q_organization_job_titles.length + x.organization_job_locations.length +
        scalarCount(['jobs_min', 'jobs_max', 'job_posted_min', 'job_posted_max']);
    }, function (body) {
      body.appendChild(lbl('Cargos en vacantes activas'));
      body.appendChild(tagInput({
        placeholder: 'Ej. Vendedor, SDR',
        get: function () { return f().q_organization_job_titles; }, onChange: changed,
      }));
      body.appendChild(lbl('Ubicación de vacantes'));
      body.appendChild(tagInput({
        placeholder: 'País, estado o ciudad',
        get: function () { return f().organization_job_locations; }, onChange: changed,
      }));
      body.appendChild(lbl('Nº de vacantes'));
      body.appendChild(minMaxRow(
        boundInput({ type: 'number', placeholder: 'Mín', get: function () { return f().jobs_min; }, set: function (v) { f().jobs_min = v; }, onChange: changed }),
        boundInput({ type: 'number', placeholder: 'Máx', get: function () { return f().jobs_max; }, set: function (v) { f().jobs_max = v; }, onChange: changed })
      ));
      body.appendChild(lbl('Vacantes publicadas entre'));
      body.appendChild(minMaxRow(
        boundInput({ type: 'date', get: function () { return f().job_posted_min; }, set: function (v) { f().job_posted_min = v; }, onChange: changed }),
        boundInput({ type: 'date', get: function () { return f().job_posted_max; }, set: function (v) { f().job_posted_max = v; }, onChange: changed })
      ));
    }, false, ['q_organization_job_titles', 'organization_job_locations', 'jobs_min', 'jobs_max', 'job_posted_min', 'job_posted_max']);

    // 11. Experiencia
    section('Experiencia', function () {
      return scalarCount(['years_title_min', 'years_title_max', 'yoe_min', 'yoe_max']);
    }, function (body) {
      body.appendChild(lbl('Años en el puesto actual'));
      body.appendChild(minMaxRow(
        boundInput({ type: 'number', placeholder: 'Mín', attrs: { min: '0' }, get: function () { return f().years_title_min; }, set: function (v) { f().years_title_min = v; }, onChange: changed }),
        boundInput({ type: 'number', placeholder: 'Máx', attrs: { min: '0' }, get: function () { return f().years_title_max; }, set: function (v) { f().years_title_max = v; }, onChange: changed })
      ));
      body.appendChild(lbl('Años de experiencia total'));
      body.appendChild(minMaxRow(
        boundInput({ type: 'number', placeholder: 'Mín', attrs: { min: '0' }, get: function () { return f().yoe_min; }, set: function (v) { f().yoe_min = v; }, onChange: changed }),
        boundInput({ type: 'number', placeholder: 'Máx', attrs: { min: '0' }, get: function () { return f().yoe_max; }, set: function (v) { f().yoe_max = v; }, onChange: changed })
      ));
    }, false, ['years_title_min', 'years_title_max', 'yoe_min', 'yoe_max']);


    // Footer
    var searchBtn = h('button', { type: 'button', class: 'btn btn-primary', style: 'width:100%;justify-content:center', text: 'Buscar' });
    searchBtn.addEventListener('click', guarded(function () { return runSearch(1, true); }));
    var clearBtn = h('button', { type: 'button', class: 'btn btn-ghost', style: 'width:100%;justify-content:center', text: 'Limpiar filtros' });
    clearBtn.addEventListener('click', guarded(function () { clearFilters(); }));
    panel.appendChild(h('div', { style: 'padding:14px;display:flex;flex-direction:column;gap:10px' },
      searchBtn, clearBtn));
    state.search.searchBtn = searchBtn;
    updateFilterBadges();
    return panel;
  }

  function updateFilterBadges() {
    var f = state.search.filters;
    (state.search.badgeSecs || []).forEach(function (s) {
      var n = 0;
      try { n = s.countFn(f) || 0; } catch (_) { n = 0; }
      s.badge.textContent = String(n);
      s.badge.classList.toggle('on', n > 0);
      if (s.clearBtn) s.clearBtn.style.display = n > 0 ? '' : 'none';
    });
  }

  function clearSection(title, keys) {
    var defaults = defaultFilters();
    var hadExclusions = keys.indexOf('exclude_all_lists') !== -1 || keys.indexOf('exclude_list_ids') !== -1 || keys.indexOf('exclude_apollo_list_ids') !== -1;
    keys.forEach(function (k) { state.search.filters[k] = defaults[k]; });
    persistFilters();
    if (state.search.panelHost) {
      state.search.openSecs = state.search.openSecs || {};
      state.search.openSecs[title] = true;
      state.search.panelHost.innerHTML = '';
      state.search.panelHost.appendChild(buildFilterPanel());
    }
    updateFilterBadges();
    if (hadExclusions) reapplyExclusions();
    toast('Sección «' + title + '» restablecida.', 'info');
  }

  function clearFilters() {
    state.search.openSecs = null;
    state.search.filters = defaultFilters();
    setActiveSavedId(null);
    persistFilters();
    if (state.search.panelHost) {
      state.search.panelHost.innerHTML = '';
      state.search.panelHost.appendChild(buildFilterPanel());
    }
    updateFilterBadges();
    toast('Filtros restablecidos.', 'info');
  }

  // ── Búsqueda recomendada: ICP del cliente (client_brief) → filtros Apollo ──
  // El brief lo genera generate-client-brief a partir del onboarding + web
  // research; aquí solo se aplica y se amplía hasta alcanzar RECO_TARGET.
  var RECO_TARGET = 1000;
  var RECO_LATAM = ['Mexico', 'Colombia', 'Peru', 'Chile', 'Argentina', 'Ecuador',
    'Guatemala', 'Panama', 'Uruguay', 'Paraguay', 'Bolivia', 'Costa Rica', 'Dominican Republic'];

  function renderRecoCard() {
    var host = state.search.recoHost;
    if (!host) return;
    var r = state.search.reco;
    host.innerHTML = '';
    var btn = h('button', {
      type: 'button', class: 'btn btn-primary btn-sm',
      text: r.running ? '⏳ Trabajando…' : 'Aplicar búsqueda recomendada',
    });
    btn.disabled = !!r.running;
    btn.addEventListener('click', guarded(function () { return runRecommendedSearch(); }));
    host.appendChild(h('div', { class: 'chart-card', style: 'margin-bottom:14px' },
      h('div', { style: 'display:flex;justify-content:space-between;align-items:center;gap:14px;flex-wrap:wrap' },
        h('div', { style: 'min-width:220px;flex:1' },
          h('div', { class: 'chart-title', text: 'Búsqueda recomendada según tu empresa' }),
          h('div', { style: 'font-size:12.5px;color:var(--text3);margin-top:4px;line-height:1.5', text: 'Armamos los filtros con tu ICP y el contexto de tu Intelligence Hub, y los ampliamos hasta encontrar al menos ' + fmtNum(RECO_TARGET) + ' personas.' })),
        btn),
      r.msg ? h('div', { style: 'font-size:12px;color:var(--text2);margin-top:8px', text: r.msg }) : null,
      r.note ? h('div', { style: 'font-size:12px;color:var(--accent-ink);margin-top:4px;line-height:1.5', text: r.note }) : null));
  }

  function setReco(patch) {
    Object.assign(state.search.reco, patch);
    renderRecoCard();
  }

  // Vuelca el payload recomendado (validado contra los enums de Apollo)
  // sobre el estado de filtros y reconstruye el panel.
  function applyRecommendedFilters(p) {
    var keep = state.search.filters || defaultFilters();
    var f = defaultFilters();
    // Las listas excluidas son del usuario, no del ICP: se conservan.
    f.exclude_all_lists = keep.exclude_all_lists !== false;
    f.exclude_list_ids = (keep.exclude_list_ids || []).slice();
    f.exclude_apollo_list_ids = (keep.exclude_apollo_list_ids || []).slice();
    var E = enums();
    function arr(v) { return Array.isArray(v) ? v.filter(function (x) { return typeof x === 'string' && x.trim(); }) : []; }
    function allowed(list, values) {
      var ok = new Set((list || []).map(function (o) { return o.value; }));
      return values.filter(function (v) { return ok.has(v); });
    }
    f.person_titles = arr(p.person_titles).slice(0, 15);
    f.include_similar_titles = p.include_similar_titles !== false;
    f.person_seniorities = allowed(E.seniorities, arr(p.person_seniorities));
    f.person_locations = arr(p.person_locations).slice(0, 20);
    f.organization_num_employees_ranges = allowed(E.employee_ranges, arr(p.organization_num_employees_ranges));
    f.q_organization_keyword_tags = arr(p.q_organization_keyword_tags).slice(0, 6);
    state.search.filters = f;
    setActiveSavedId(null);
    persistFilters();
    if (state.search.panelHost) {
      state.search.panelHost.innerHTML = '';
      state.search.panelHost.appendChild(buildFilterPanel());
    }
    updateFilterBadges();
  }

  // Un paso de ampliación por llamada; devuelve la descripción del paso o
  // null cuando ya no hay nada razonable que ampliar (la geografía se
  // respeta salvo el paso LATAM: sin ubicación el outbound pierde sentido).
  function broadenOnce(f) {
    var E = enums();
    if (!f.include_similar_titles && f.person_titles.length) {
      f.include_similar_titles = true;
      return 'títulos similares incluidos';
    }
    if (f.q_organization_keyword_tags.length) {
      f.q_organization_keyword_tags = [];
      return 'keywords de industria eliminadas';
    }
    var ranges = (E.employee_ranges || []).map(function (o) { return o.value; });
    var cur = f.organization_num_employees_ranges;
    if (cur.length && cur.length < ranges.length) {
      var idxs = cur.map(function (v) { return ranges.indexOf(v); }).filter(function (i) { return i >= 0; });
      if (idxs.length) {
        var lo = Math.max(0, Math.min.apply(null, idxs) - 1);
        var hi = Math.min(ranges.length - 1, Math.max.apply(null, idxs) + 1);
        var next = ranges.slice(lo, hi + 1);
        if (next.length > cur.length) {
          f.organization_num_employees_ranges = next;
          return 'rango de empleados ampliado';
        }
      }
      f.organization_num_employees_ranges = [];
      return 'filtro de tamaño de empresa eliminado';
    }
    if (f.person_seniorities.length) {
      f.person_seniorities = [];
      return 'filtro de seniority eliminado';
    }
    if (cur.length) {
      f.organization_num_employees_ranges = [];
      return 'filtro de tamaño de empresa eliminado';
    }
    var isLatam = f.person_locations.length &&
      f.person_locations.every(function (c) { return RECO_LATAM.indexOf(c) !== -1; });
    if (isLatam && f.person_locations.length < RECO_LATAM.length) {
      f.person_locations = RECO_LATAM.slice();
      return 'geografía ampliada a toda LATAM';
    }
    return null;
  }

  // Devuelve { value, exact }. `exact:true` cuando Apollo reporta el total;
  // `exact:false` cuando no lo reporta y `value` es solo un piso (las filas de
  // esta página).
  function recoTotal() {
    var s = state.search;
    // Same Apollo quirk as renderResults(): total_entries can report 0 even
    // when people/contacts came back. Trusting it literally here made the
    // recommended-search widget think it found only one page and report
    // "25 personas — es lo máximo con tu ICP" aunque Apollo tenga miles más.
    // Un total positivo es exacto; si no, lo traído es un piso, no el total.
    if (s.apolloTotal > 0) return { value: s.apolloTotal, exact: true };
    return { value: visibleRows().length, exact: false };
  }

  function waitForBrief(say) {
    // Espera (poll cada 6s, máx ~2 min) a que generate-client-brief termine.
    var tries = 0;
    function step() {
      tries++;
      return Promise.resolve(pd().fetchClientBrief()).then(function (b) {
        if (b && b.status === 'ready') return b;
        if (b && b.status === 'error') {
          throw new Error('No se pudo generar tu brief: ' + (b.error_message || 'error desconocido') + '. Reintenta.');
        }
        if (tries >= 20) throw new Error('Tu brief sigue generándose. Vuelve a intentarlo en un minuto.');
        (say || function (m) { setReco({ msg: m }); })('La IA está leyendo tu web y tu LinkedIn para entender tu empresa… (' + (tries * 6) + 's)');
        return new Promise(function (resolve) { setTimeout(resolve, 6000); }).then(step);
      });
    }
    return step();
  }

  // Brief listo con filtros recomendados: lo lee, lo genera si falta y espera
  // a que termine. Lo usan la búsqueda recomendada de personas y la de
  // empresas (js/company-search.js, vía prospecting.loadRecommendedBrief).
  function ensureRecommendedBrief(onMsg) {
    var say = onMsg || function () {};
    return Promise.resolve(pd().fetchClientBrief())
      .then(function (brief) {
        if (brief && brief.status === 'ready' && brief.recommended_filters) return brief;
        if (!brief || brief.status === 'error' || (brief.status === 'ready' && !brief.recommended_filters)) {
          say('Aún no tienes un brief: lo estamos generando desde tu onboarding y tu web…');
          return Promise.resolve(pd().generateClientBrief()).then(function () { return waitForBrief(say); });
        }
        return waitForBrief(say); // status pending/generating
      });
  }

  function runRecommendedSearch() {
    var s = state.search;
    if (s.reco.running || s.loading) return Promise.resolve();
    setReco({ running: true, msg: 'Cargando el contexto de tu empresa…', note: '' });
    return ensureRecommendedBrief(function (m) { setReco({ msg: m }); })
      .then(function (brief) {
        if (!brief.recommended_filters) throw new Error('Tu brief no incluye filtros recomendados. Revisa el ICP en Contexto de la empresa y vuelve a generar el Intelligence Hub.');
        applyRecommendedFilters(brief.recommended_filters);
        setReco({ msg: 'Buscando con los filtros de tu ICP…' });
        var applied = [];
        function searchAndBroaden() {
          return runSearch(1, true).then(function () {
            if (s.searchError) throw new Error(s.searchError);
            var total = recoTotal();
            var fullPage = (s.pageRows || []).length >= s.perPage;
            // Total exacto conocido y ya alcanzamos el objetivo → listo.
            if (total.exact && total.value >= RECO_TARGET) return total;
            // Apollo no reporta el total exacto pero volvió una página llena:
            // hay claramente más de una página de resultados. Seguir ampliando
            // una búsqueda que ya devuelve una página completa solo empeora la
            // segmentación, así que paramos y reportamos el conteo como piso
            // (mismo criterio que renderResults()).
            if (!total.exact && fullPage) return total;
            var desc = broadenOnce(s.filters);
            if (!desc) return total;
            applied.push(desc);
            persistFilters();
            if (s.panelHost) {
              s.panelHost.innerHTML = '';
              s.panelHost.appendChild(buildFilterPanel());
            }
            updateFilterBadges();
            setReco({ msg: 'Solo ' + fmtNum(total.value) + ' personas — ampliando: ' + desc + '…' });
            return searchAndBroaden();
          });
        }
        return searchAndBroaden().then(function (total) {
          return { total: total, applied: applied };
        });
      })
      .then(function (r) {
        var t = r.total;
        var note;
        if (!t.exact) {
          // Apollo no da el total exacto para esta búsqueda: `value` es un piso.
          note = '✓ Más de ' + fmtNum(t.value) + ' personas encontradas con tu ICP. ' +
            'Apollo no reporta el total exacto para esta búsqueda; usa la paginación de resultados para ver más.';
        } else if (t.value >= RECO_TARGET) {
          note = '✓ ' + fmtNum(t.value) + ' personas encontradas con tu ICP.';
        } else {
          note = '✓ ' + fmtNum(t.value) + ' personas — es lo máximo con tu ICP, incluso ampliado.';
        }
        if (r.applied.length) note += ' Ajustes aplicados: ' + r.applied.join(', ') + '.';
        setReco({ running: false, msg: '', note: note });
      })
      .catch(function (e) {
        setReco({ running: false, msg: '', note: '' });
        toast(errMsg(e), 'error');
      });
  }

  // ══ TAB 1: BÚSQUEDA — search + results ══════════════════════════════════
  // Buscar tiene tres modos: personas en Apollo (lo de siempre), empresas en
  // Apollo (js/company-search.js, 2026-10-19) y empresas en registros públicos
  // (js/registry-search.js: registros públicos de Latam). El
  // modo se recuerda por navegador. «Importar búsqueda de Apollo» traduce el
  // enlace de una búsqueda de Apollo a los filtros de personas o de empresas
  // (js/apollo-search-url.js; no llama a Apollo).
  var SEARCH_MODE_KEY = 'prospecting_search_mode_v1';
  var SEARCH_MODES = ['people', 'companies', 'registry'];
  function getSearchMode() {
    var m = null;
    try { m = localStorage.getItem(SEARCH_MODE_KEY); } catch (_) {}
    return SEARCH_MODES.indexOf(m) !== -1 ? m : 'people';
  }
  function setSearchMode(mode) {
    if (SEARCH_MODES.indexOf(mode) === -1) mode = 'people';
    try { localStorage.setItem(SEARCH_MODE_KEY, mode); } catch (_) {}
    var s = state.search;
    if (!s.modeHosts) return;
    SEARCH_MODES.forEach(function (m) { s.modeHosts[m].style.display = mode === m ? '' : 'none'; });
    s.modeBtns.forEach(function (b) {
      var on = b.getAttribute('data-mode') === mode;
      b.className = 'btn btn-sm ' + (on ? 'btn-primary' : 'btn-ghost');
      b.setAttribute('aria-pressed', on ? 'true' : 'false');
    });
    if (mode === 'registry' && !s.registryMounted) {
      if (!window.registrySearch) { s.modeHosts.registry.textContent = 'El módulo de registros públicos no está cargado. Recarga la página.'; return; }
      s.registryMounted = true;
      Promise.resolve(window.registrySearch.mount(s.modeHosts.registry)).catch(function (e) { toast(errMsg(e), 'error'); });
    }
    if (mode === 'companies' && !s.companiesMounted) {
      if (!window.companySearch) { s.modeHosts.companies.textContent = 'El módulo de búsqueda de empresas no está cargado. Recarga la página.'; return; }
      s.companiesMounted = true;
      Promise.resolve(window.companySearch.mount(s.modeHosts.companies)).catch(function (e) { toast(errMsg(e), 'error'); });
    }
  }

  // ── Base de datos de Buscar: Apollo (2026-11-05, pedido del dueño) ────────
  // Apollo se conecta AQUÍ, como base de datos, no en el canal Email: Canales
  // → Email solo lo usa como remitente si ya está conectado. Sin conectarlo,
  // Buscar usa los datos integrados (la key de la plataforma, apollo-proxy).
  function renderApolloBar() {
    var bar = state.search && state.search.apolloBar;
    if (!bar) return;
    bar.innerHTML = '';
    bar.setAttribute('role', 'status');
    var C = window.campaigns;
    var canConnect = !!(C && typeof C.connectApollo === 'function');
    var dot = h('span', { 'aria-hidden': 'true', class: 'pros-apollo-dot' });
    var txt = h('div', { class: 'pros-apollo-txt' });
    var acts = h('div', { class: 'pros-apollo-acts' });
    function act(label, cls, fn) {
      var b = h('button', { type: 'button', class: 'btn btn-sm ' + cls, text: label });
      b.addEventListener('click', guarded(function () {
        if (!canConnect) return toast('El módulo de canales no está cargado. Recarga la página.', 'warn');
        return fn();
      }));
      acts.appendChild(b);
    }
    if (apollo.connected === null) {
      txt.appendChild(h('b', { text: 'Base de datos' }));
      txt.appendChild(h('span', { text: apollo.error ? 'No se pudo leer el estado de Apollo.' : 'Revisando tu cuenta de Apollo…' }));
      bar.setAttribute('data-state', 'loading');
      if (apollo.error) act('Reintentar', 'btn-ghost', function () { return checkApollo(true).then(renderApolloBar); });
    } else if (apollo.connected) {
      txt.appendChild(h('b', { text: 'Base de datos: tu Apollo' }));
      txt.appendChild(h('span', { text: (apollo.detail ? apollo.detail + ' · ' : '') + 'Buscas personas y empresas y enriqueces con tus créditos de Apollo.' }));
      bar.setAttribute('data-state', 'on');
      act('Cambiar API key', 'btn-ghost', function () { return window.campaigns.connectApollo('have'); });
      act('Desconectar', 'btn-ghost', function () { return window.campaigns.disconnectApollo(); });
    } else if (platformApolloDown()) {
      // Emergencia (2026-12-09, pedido del dueño): sin esto la búsqueda y el
      // enriquecimiento fallaban en silencio, fila por fila.
      txt.appendChild(h('b', { text: 'Apollo no está disponible' }));
      txt.appendChild(h('span', { text: 'Los datos integrados de Predictable no responden, así que buscar personas y enriquecer contactos no funciona ahora. Conecta tu propio Apollo para seguir, o avisa al equipo de Predictable.' }));
      bar.setAttribute('data-state', 'down');
      bar.setAttribute('role', 'alert');
      act('Conectar Apollo', 'btn-primary', function () { return window.campaigns.connectApollo(); });
      act('Volver a comprobar', 'btn-ghost', function () { return checkApollo(true, true).then(renderApolloBar); });
    } else {
      txt.appendChild(h('b', { text: 'Base de datos: datos integrados de Predictable' }));
      txt.appendChild(h('span', { text: 'Personas, empresas, enriquecimiento y registros públicos vienen incluidos: no necesitas conectar nada. Si prefieres, conecta tu Apollo para buscar y enriquecer con tus propios créditos.' }));
      bar.setAttribute('data-state', 'off');
      act('Usar mi Apollo', 'btn-ghost', function () { return window.campaigns.connectApollo(); });
    }
    bar.appendChild(dot);
    bar.appendChild(txt);
    bar.appendChild(acts);
  }

  // Filtros de personas que vienen de fuera (enlace de Apollo importado):
  // reemplazan a los actuales, salvo las listas excluidas, que son de Predictable.
  function applyPeopleFilters(filters, opts) {
    ensureBuilt();
    switchTab('busqueda');
    setSearchMode('people');
    var keep = state.search.filters || defaultFilters();
    var f = defaultFilters();
    f.exclude_all_lists = keep.exclude_all_lists !== false;
    f.exclude_list_ids = (keep.exclude_list_ids || []).slice();
    f.exclude_apollo_list_ids = (keep.exclude_apollo_list_ids || []).slice();
    Object.keys(filters || {}).forEach(function (k) { if (k in f) f[k] = filters[k]; });
    state.search.filters = f;
    setActiveSavedId(opts && opts.savedId ? opts.savedId : null);
    persistFilters();
    if (state.search.panelHost) { state.search.panelHost.innerHTML = ''; state.search.panelHost.appendChild(buildFilterPanel()); }
    updateFilterBadges();
    return runSearch(1, true);
  }

  // Cargos del ICP declarado en Contexto (manda sobre cualquier inferencia);
  // sin cargos declarados, los del brief de IA si ya existe. Nunca genera ni
  // inventa: si no hay ninguno, devuelve null.
  async function loadIcpPersonFilters() {
    function arr(v) { return Array.isArray(v) ? v.filter(function (x) { return typeof x === 'string' && x.trim(); }) : []; }
    var E = enums();
    function allowed(list, values) {
      var ok = new Set((list || []).map(function (o) { return o.value; }));
      return values.filter(function (v) { return ok.has(v); });
    }
    var titles = [], seniorities = [];
    var sb = window.supabaseClient;
    if (sb) {
      var q = sb.from('intel_hub_intake').select('icp_titles, icp_seniorities');
      if (window.currentUser && window.currentUser.id) q = q.eq('user_id', window.currentUser.id);
      var res = await q.maybeSingle();
      if (res.error) throw new Error('No se pudo leer tu ICP en Contexto: ' + res.error.message);
      titles = arr(res.data && res.data.icp_titles);
      seniorities = arr(res.data && res.data.icp_seniorities);
    }
    if (!titles.length && !seniorities.length) {
      try {
        var brief = await pd().fetchClientBrief();
        var rf = brief && brief.status === 'ready' && brief.recommended_filters;
        if (rf) { titles = arr(rf.person_titles); seniorities = arr(rf.person_seniorities); }
      } catch (_) { /* sin brief: se decide abajo */ }
    }
    seniorities = allowed(E.seniorities, seniorities);
    titles = titles.slice(0, 15);
    if (!titles.length && !seniorities.length) return null;
    return { person_titles: titles, include_similar_titles: true, person_seniorities: seniorities };
  }

  // Empresas → «Personas del ICP»: personas de esas empresas (por dominio o,
  // sin dominio, por nombre) con los cargos y seniorities de tu ICP. Reemplaza
  // los filtros de personas por una búsqueda nueva (conserva solo las listas
  // excluidas): la ubicación y el tamaño no se aplican porque la empresa ya
  // está elegida.
  async function searchCompanyPeopleIcp(opts) {
    try {
      var domains = (Array.isArray(opts.domains) ? opts.domains : [opts.domain]).map(normalizeDomain).filter(Boolean);
      domains = domains.filter(function (d, i) { return domains.indexOf(d) === i; });
      var name = String(opts.name || '').trim();
      if (!domains.length && !name) return toast('Esta empresa no tiene dominio ni nombre para buscar.', 'warn');
      var icp = await loadIcpPersonFilters();
      if (!icp) {
        return toast('Tu ICP no tiene cargos ni seniorities. Agrégalos en Contexto de tu empresa → Empresas objetivo para buscar a las personas que encajan.', 'warn');
      }
      var f = defaultFilters();
      f.person_titles = icp.person_titles;
      f.include_similar_titles = true;
      f.person_seniorities = icp.person_seniorities;
      f.q_organization_domains_list = domains;
      f.q_keywords = domains.length ? '' : name;
      toast(domains.length > 1 ? 'Buscando personas de tu ICP en ' + fmtNum(domains.length) + ' empresas'
        : domains.length ? 'Buscando personas de tu ICP en ' + domains[0]
        : 'Buscando personas de tu ICP en «' + name + '» (sin dominio: por nombre, revisa que sean de esa empresa)', 'info');
      return applyPeopleFilters(f);
    } catch (e) {
      console.error('[prospecting]', e);
      toast(errMsg(e), 'error');
    }
  }

  function buildSearchPane() {
    var root = state.panes.busqueda;
    var modeBtns = [
      h('button', { type: 'button', 'data-mode': 'people', text: 'Personas' }),
      h('button', { type: 'button', 'data-mode': 'companies', text: 'Empresas' }),
      h('button', { type: 'button', 'data-mode': 'registry', text: 'Registros públicos' }),
    ];
    modeBtns.forEach(function (b) { b.addEventListener('click', function () { setSearchMode(b.getAttribute('data-mode')); }); });
    var importBtn = h('button', { type: 'button', class: 'btn btn-ghost btn-sm', text: 'Importar búsqueda de Apollo', title: 'Pega el enlace de una búsqueda de personas o empresas de Apollo' });
    importBtn.addEventListener('click', guarded(function () {
      if (!window.companySearch || !window.companySearch.openImport) return toast('El importador no está cargado. Recarga la página.', 'warn');
      window.companySearch.openImport();
    }));
    var briefBtn = h('button', { type: 'button', class: 'btn btn-ghost btn-sm', text: '✨ Búsqueda desde un brief', title: 'Pega tu brief de prospección y la IA arma la búsqueda de personas y de empresas' });
    briefBtn.addEventListener('click', guarded(function () {
      if (!window.briefSearch || !window.briefSearch.open) return toast('La búsqueda desde un brief no está cargada. Recarga la página.', 'warn');
      window.briefSearch.open();
    }));
    var apolloBar = h('div', { class: 'pros-apollo-bar', role: 'status' });
    state.search.apolloBar = apolloBar;
    root.appendChild(apolloBar);
    renderApolloBar();
    checkApollo(false).then(renderApolloBar);
    root.appendChild(h('div', { style: 'display:flex;gap:6px;flex-wrap:wrap;align-items:center;justify-content:space-between;margin-bottom:12px' },
      h('div', { role: 'group', 'aria-label': 'Qué buscar', style: 'display:flex;gap:6px;flex-wrap:wrap' }, modeBtns[0], modeBtns[1], modeBtns[2]),
      h('div', { style: 'display:flex;gap:6px;flex-wrap:wrap' }, briefBtn, importBtn)));
    var pane = h('div', null);
    var companiesHost = h('div', { style: 'display:none' });
    var registryHost = h('div', { style: 'display:none' });
    root.appendChild(pane);
    root.appendChild(companiesHost);
    root.appendChild(registryHost);
    state.search.modeHosts = { people: pane, companies: companiesHost, registry: registryHost };
    state.search.modeBtns = modeBtns;
    var recoHost = h('div', null);
    pane.appendChild(recoHost);
    state.search.recoHost = recoHost;
    renderRecoCard();
    var saveSearchBtn = h('button', { type: 'button', class: 'btn btn-ghost btn-sm', text: '💾 Guardar búsqueda' });
    saveSearchBtn.addEventListener('click', guarded(function () { openSaveSearchModal(); }));
    pane.appendChild(h('div', { style: 'display:flex;justify-content:flex-end;margin-bottom:10px' }, saveSearchBtn));
    var filterHost = h('div', null);
    var results = h('div', { style: 'min-width:0' });
    pane.appendChild(h('div', { class: 'pros-grid' }, filterHost, results));
    state.search.panelHost = filterHost;
    state.search.resultsEl = results;
    filterHost.appendChild(buildFilterPanel());
    updateFilterBadges();
    results.addEventListener('click', guarded(onResultsClick));
    results.addEventListener('change', guarded(onResultsChange));
    renderResults();
    setSearchMode(getSearchMode());
  }

  // ── Paginación con buffer ───────────────────────────────────────────────
  // Apollo pagina sobre resultados SIN filtrar, pero la vista oculta a quien ya
  // esté en una lista excluida. Cuando una página de la UI era una página de
  // Apollo, una con 24 de 25 ocultos se veía casi vacía y había que ir a
  // «siguiente» a mano. En vez de eso se acumulan las filas crudas en un buffer
  // y la UI corta páginas de `perPage` filas VISIBLES, pidiendo más páginas a
  // Apollo hasta llenarla. El buffer también hace gratis volver atrás y
  // cambiar el tamaño de página (las filas no dependen de él).
  var APOLLO_PAGE_SIZE = 100;     // máximo de Apollo: menos viajes por página
  var APOLLO_MAX_ROWS = 50000;    // tope duro de resultados visibles de Apollo
  var MAX_FETCHES_PER_PAGE = 10;  // tope por acción (hasta 1.000 filas crudas)

  function searchRowsFrom(res, offset) {
    var rows = [];
    (res.contacts || []).forEach(function (c, i) {
      var r = Object.assign({}, c);
      r._saved = true;
      r._key = 'c:' + String(c.id != null ? c.id : (c.apollo_contact_id != null ? c.apollo_contact_id : 'i' + (offset + i)));
      rows.push(r);
    });
    (res.people || []).forEach(function (p, i) {
      var r = Object.assign({}, p);
      r._saved = false;
      r._key = 'p:' + String(p.id != null ? p.id : 'i' + (offset + i));
      rows.push(r);
    });
    return rows;
  }

  function isExcludedRow(row) {
    var ex = state.search.excluded;
    if (!ex || !row) return false;
    if (ex.linkedinUrls && ex.linkedinUrls.size && row.linkedin_url) {
      var li = pd().normLinkedin ? pd().normLinkedin(row.linkedin_url) : '';
      if (li && ex.linkedinUrls.has(li)) return true;
    }
    if (row._saved) {
      return !!((row.id && ex.contactIds.has(row.id)) || (row.person_id && ex.personIds.has(row.person_id)));
    }
    return !!(row.id && ex.personIds.has(row.id));
  }

  function visibleRows() {
    var buf = state.search.buf || [];
    if (!state.search.excluded) return buf;
    return buf.filter(function (r) { return !isExcludedRow(r); });
  }

  // Person/contact IDs ya guardados en las listas marcadas para excluir.
  // Cacheado por firma de IDs seleccionados: paginar no debe re-consultar
  // Supabase. Best-effort: si falla, se muestra sin filtrar en vez de romper.
  function refreshExcludedIds() {
    var s = state.search;
    var allOwn = !!s.filters.exclude_all_lists;
    var ids = allOwn ? [] : (s.filters.exclude_list_ids || []).slice();
    // Las listas de Apollo solo cuentan cuando la cuenta las tiene habilitadas
    // (apolloLabels = null en las demás) y ya se cargaron.
    var apolloIds = s.apolloLabels ? (s.filters.exclude_apollo_list_ids || []).slice() : [];
    if (!allOwn && !ids.length && !apolloIds.length) { s.excluded = null; return Promise.resolve(null); }
    var sig = (allOwn ? '*' : ids.slice().sort().join(',')) + '|' + apolloIds.slice().sort().join(',');
    if (s._excludeCache && s._excludeCache.sig === sig) {
      s.excluded = s._excludeCache.data;
      return Promise.resolve(s.excluded);
    }
    // Las de Apollo se cachean aparte: guardar en una lista de Predictable
    // invalida _excludeCache, y no hace falta volver a paginar Apollo por eso.
    var apolloSig = apolloIds.slice().sort().join(',');
    var apolloP = !apolloIds.length ? Promise.resolve(null)
      : (s._apolloExcludeCache && s._apolloExcludeCache.sig === apolloSig) ? Promise.resolve(s._apolloExcludeCache.data)
      : Promise.resolve(pd().fetchApolloListMemberIds(apolloIds)).then(function (d) {
          s._apolloExcludeCache = { sig: apolloSig, data: d };
          return d;
        });
    var ownP = allOwn ? Promise.resolve(pd().fetchListMemberIds('all'))
      : ids.length ? Promise.resolve(pd().fetchListMemberIds(ids))
      : Promise.resolve({ personIds: new Set(), contactIds: new Set(), linkedinUrls: new Set(), total: 0 });
    return Promise.all([ownP, apolloP]).then(function (both) {
      var data = both[0];
      var ap = both[1];
      if (ap) {
        // Total sin contar dos veces a quien está en las dos fuentes.
        var extra = 0;
        ap.personIds.forEach(function (id) { if (!data.personIds.has(id)) extra++; });
        ap.personIds.forEach(function (id) { data.personIds.add(id); });
        ap.contactIds.forEach(function (id) { data.contactIds.add(id); });
        data.total += Math.max(extra, ap.total - (ap.personIds.size - extra));
      }
      return data;
    }).then(function (data) {
      s._excludeCache = { sig: sig, data: data };
      s.excluded = data;
      return data;
    }).catch(function (e) {
      console.warn('[prospecting] exclude-lists filter falló:', e);
      s.excluded = null;
      return null;
    });
  }

  // Trae la siguiente página de Apollo al buffer.
  function fetchMoreRows() {
    var s = state.search;
    var payload = Object.assign({}, s.payload || {});
    payload.page = s.apolloPage + 1;
    payload.per_page = APOLLO_PAGE_SIZE;
    return Promise.resolve(pd().searchPeople(payload)).then(function (res) {
      s.apolloPage = payload.page;
      var rows = searchRowsFrom(res, s.buf.length);
      s.buf = s.buf.concat(rows);
      var pg = res.pagination || {};
      if (pg.total_entries > 0) s.apolloTotal = pg.total_entries;
      s.apolloPartial = !!res.partial_results_only;
      if (!s.crumbs.length) s.crumbs = res.breadcrumbs || [];
      s.apolloDone = rows.length < APOLLO_PAGE_SIZE ||
        (s.apolloTotal > 0 && s.buf.length >= s.apolloTotal) ||
        s.buf.length >= APOLLO_MAX_ROWS;
    });
  }

  // Asegura que haya filas visibles suficientes para pintar la página `page`.
  function ensurePage(page) {
    var s = state.search;
    var need = page * (s.perPage || 25);
    var fetches = 0;
    s.hitFetchCap = false;
    function step() {
      if (visibleRows().length >= need || s.apolloDone) return Promise.resolve();
      if (fetches >= MAX_FETCHES_PER_PAGE) { s.hitFetchCap = true; return Promise.resolve(); }
      fetches++;
      return fetchMoreRows().then(step);
    }
    return step();
  }

  function searchSkeleton() {
    var s = state.search;
    if (!s.resultsEl || !window.Skeleton) return;
    var skRows = Math.min(10, Math.max(5, s.perPage || 6));
    s.resultsEl.innerHTML =
      '<div class="pros-results-head">' + window.Skeleton.line(210, 13) +
        '<div style="display:flex;align-items:center;gap:8px">' +
          window.Skeleton.line(110, 28) + window.Skeleton.line(120, 28) +
        '</div></div>' +
      window.Skeleton.tableCard({ cols: 6, rows: skRows, title: false });
  }

  // Navega dentro de los resultados ya buscados (sin rearmar el buffer).
  function goToPage(page) {
    var s = state.search;
    if (s.loading || !s.hasSearched) return Promise.resolve();
    var target = Math.max(1, page);
    s.loading = true;
    var restore = btnLoading(s.searchBtn, '⏳ Buscando…');
    return ensurePage(target)
      .then(function () {
        var vis = visibleRows();
        // Si Apollo se quedó sin resultados antes de llegar, no dejes la vista
        // en una página vacía.
        if (target > 1 && (target - 1) * s.perPage >= vis.length) {
          target = Math.max(1, Math.ceil(vis.length / s.perPage));
        }
        s.page = target;
        s.searchError = null;
        renderResults();
      })
      .catch(function (e) {
        s.searchError = errMsg(e);
        renderResults();
        toast(errMsg(e), 'error');
      })
      .then(function () { s.loading = false; restore(); });
  }

  // Rellena/restaura la página al (des)marcar una lista a excluir, sin
  // esperar a que el usuario presione «Buscar» de nuevo.
  function reapplyExclusions() {
    var s = state.search;
    if (!s.hasSearched || s.loading) return Promise.resolve();
    s.loading = true;
    var restore = btnLoading(s.searchBtn, '⏳ Buscando…');
    return refreshExcludedIds()
      .then(function () { return ensurePage(s.page || 1); })
      .then(function () {
        var vis = visibleRows();
        if ((s.page || 1) > 1 && ((s.page || 1) - 1) * s.perPage >= vis.length) {
          s.page = Math.max(1, Math.ceil(vis.length / s.perPage));
        }
        renderResults();
      })
      .catch(function (e) { console.warn('[prospecting] exclude-lists refill falló:', e); })
      .then(function () { s.loading = false; restore(); });
  }

  function runSearch(page, fromButton) {
    var s = state.search;
    if (s.loading) return Promise.resolve();
    var payload = buildSearchFilters(s.filters);
    // Los filtros (sin página) son la identidad del buffer: si cambian —o el
    // usuario vuelve a pulsar «Buscar»— se empieza de cero; paginar no.
    var sig = JSON.stringify(payload);
    var fresh = !!fromButton || sig !== s.payloadSig || !s.hasSearched;
    if (fresh) {
      s.payload = payload;
      s.payloadSig = sig;
      s.buf = [];
      s.apolloPage = 0;
      s.apolloDone = false;
      s.apolloTotal = 0;
      s.apolloPartial = false;
      s.crumbs = [];
      page = 1;
    }
    s.loading = true;
    var restore = btnLoading(s.searchBtn, '⏳ Buscando…');
    searchSkeleton();
    return Promise.resolve()
      .then(function () { return refreshExcludedIds(); })
      .then(function () { return ensurePage(page); })
      .then(function () {
        s.hasSearched = true;
        s.page = page;
        s.searchError = null;
        if (fromButton) s.selectedRows.clear();
        renderResults();
        // El ICP se arma aquí (ya no en el onboarding): los filtros de esta
        // búsqueda se persisten en Supabase (client_icp + intel_hub_intake)
        // para que el Intelligence Hub y el brief del cliente los consuman.
        pd().syncIcpFromSearch(s.payload);
        // Señal para el tour de onboarding (paso "primera búsqueda")
        try { document.dispatchEvent(new CustomEvent('prospecting:search-run')); } catch (_) {}
      })
      .catch(function (e) {
        s.hasSearched = true;
        s.searchError = errMsg(e);
        renderResults();
        toast(errMsg(e), 'error');
      })
      .then(function () { s.loading = false; restore(); });
  }

  function searchRowHtml(row) {
    var key = row._key;
    var checked = state.search.selectedRows.has(key) ? ' checked' : '';
    // Búsqueda mezcla dos esquemas de Apollo: personas nuevas traen la
    // empresa anidada en `organization`, pero los ya guardados como contacto
    // ("Guardado") solo traen `organization_name`/`account` planos.
    var org = row.organization || row.account || {};
    var companyName = org.name || row.organization_name || '—';
    var companyDomain = org.primary_domain || org.domain || row.organization_domain || '';
    var name = row.name || ((row.first_name || '') + ' ' + (row.last_name || '')).trim() || '—';
    var loc = [row.city, row.country].filter(Boolean).join(', ');
    var emailCell;
    if (row._saved && row.email && !isMaskedEmail(row.email)) {
      // Saved contact with a real unlocked email — show it.
      emailCell = '<div>' + esc(row.email) + '</div>' +
        (row.email_status ? '<div style="margin-top:3px">' + emailPillHtml(row.email_status) + '</div>' : '');
    } else {
      // NEVER print the masked email placeholder — status pill only.
      emailCell = emailPillHtml(row.email_status);
    }
    return '<tr>' +
      '<td><input type="checkbox" data-action="row-check" data-key="' + esc(key) + '"' + checked + '></td>' +
      '<td><div style="font-weight:600">' + esc(name) + '</div>' +
        (row.title ? '<div class="pros-cellsub" style="font-size:12px">' + esc(row.title) + '</div>' : '') + '</td>' +
      '<td>' + esc(companyName) +
        (companyDomain ? '<div class="pros-cellsub">' + esc(companyDomain) + '</div>' : '') + '</td>' +
      '<td>' + esc(loc || '—') + '</td>' +
      '<td>' + emailCell + '</td>' +
      '<td>' + linkedinCell(row.linkedin_url) + '</td>' +
      '<td>' + (row._saved ? '<span class="pill pill-teal">Guardado</span>' : '') + '</td>' +
      '</tr>';
  }

  function renderResults() {
    var s = state.search;
    var root = s.resultsEl;
    if (!root) return;
    var noteHtml = s.searchError
      ? '<div class="pros-note-red">⚠ ' + esc(s.searchError) + '</div>'
      : '';
    if (!s.hasSearched) {
      root.innerHTML = '<div class="table-card">' +
        emptyHtml(SVG_SEARCH, 'Aún no hay resultados',
          'Define tus filtros en el panel izquierdo y presiona «Buscar» para encontrar prospectos en la base de datos de Apollo.') +
        '</div>' + noteHtml;
      return;
    }
    var perPage = s.perPage || 25;
    var vis = visibleRows();
    var hidden = (s.buf || []).length - vis.length;
    var pageNum = s.page || 1;
    var rows = vis.slice((pageNum - 1) * perPage, pageNum * perPage);
    s.pageRows = rows;
    s.rowsByKey = new Map(rows.map(function (r) { return [r._key, r]; }));

    // Sin exclusiones, el total es el que reporta Apollo (pagination.total_entries);
    // si Apollo no lo reporta, lo visible es un piso honesto. No se le resta el
    // total global de las listas (personas que quizá ni salen en esta búsqueda):
    // se usa solo lo que ya se revisó del buffer.
    var totalKnown = s.apolloTotal > 0;
    var bufLen = (s.buf || []).length;
    // Con exclusiones, lo que importa es cuántas personas NUEVAS hay (las que
    // no están en tus listas), no el total bruto de Apollo. Es exacto cuando ya
    // se revisaron todos los resultados; si no, se estima con la proporción de
    // ocultas en lo ya revisado y se dice que es un estimado.
    var excluding = hidden > 0;
    var allChecked = s.apolloDone || (totalKnown && bufLen >= s.apolloTotal);
    var newExact = excluding && allChecked;
    var newEstimate = excluding && !allChecked && totalKnown && bufLen > 0;
    var total;
    if (newExact) total = vis.length;
    else if (newEstimate) total = Math.max(vis.length, Math.round(s.apolloTotal * vis.length / bufLen));
    else total = totalKnown ? Math.max(vis.length, s.apolloTotal) : vis.length;
    // El total de páginas es exacto cuando Apollo reporta el total o cuando ya
    // trajimos todo; si no, es un piso y se marca con "+" (o "≈" si es estimado).
    var pagesKnown = newEstimate ? false : (totalKnown || s.apolloDone);
    var totalPages = Math.max(1, pageNum, Math.ceil(total / perPage));
    var totalPagesLabel = pagesKnown ? fmtNum(totalPages) : newEstimate ? '≈' + fmtNum(totalPages) : fmtNum(totalPages) + '+';
    var hasNextPage = vis.length > pageNum * perPage || !s.apolloDone;
    var partial = s.apolloPartial;

    var headLine;
    if (newExact) {
      headLine = '<b style="color:var(--text)">' + esc(fmtNum(total)) + '</b> personas nuevas' +
        ' <span style="color:var(--text3)">· ' + esc(fmtNum(hidden)) + ' ya están en tus listas</span>';
    } else if (newEstimate) {
      headLine = '<b style="color:var(--text)">≈' + esc(fmtNum(total)) + '</b> personas nuevas' +
        ' <span style="color:var(--text3)">· de ' + esc(fmtNum(s.apolloTotal)) + ' en Apollo; estimado con las ' +
        esc(fmtNum(bufLen)) + ' revisadas, ' + esc(fmtNum(hidden)) + ' ya están en tus listas</span>';
    } else {
      headLine = '<b style="color:var(--text)">' + (!totalKnown && rows.length ? '≥' : '') + esc(fmtNum(total)) +
        '</b> personas encontradas' + (totalKnown ? ' <span style="color:var(--text3)">· total de Apollo para estos filtros</span>' : '');
    }

    var html = '<div class="pros-results-head">' +
      '<div style="font-size:13px;color:var(--text2)">' + headLine +
      (partial ? ' <span style="color:var(--text3)">· resultados parciales, máx. 50.000 visibles</span>' : '') +
      (!totalKnown && rows.length && !newExact ? ' <span style="color:var(--text3)">· Apollo no reporta el total exacto para esta búsqueda; usa «›» para ver más</span>' : '') +
      '</div>' +
      '<div style="display:flex;align-items:center;gap:8px">' +
      '<select data-action="per-page" style="padding:5px 8px;font-size:12px">' +
      [25, 50, 100].map(function (n) {
        return '<option value="' + n + '"' + (s.perPage === n ? ' selected' : '') + '>' + n + ' por página</option>';
      }).join('') +
      '</select>' +
      '<button type="button" class="btn btn-ghost btn-sm" data-action="page-prev"' + (pageNum <= 1 ? ' disabled' : '') + '>‹</button>' +
      '<span style="font-size:12px;color:var(--text2);white-space:nowrap">Página ' + esc(fmtNum(pageNum)) + ' de ' + esc(totalPagesLabel) + '</span>' +
      '<button type="button" class="btn btn-ghost btn-sm" data-action="page-next"' + (hasNextPage ? '' : ' disabled') + '>›</button>' +
      '</div></div>';

    // Total excluido = personas guardadas en las listas excluidas (no solo las que
    // coinciden con el buffer cargado, que daba 79 con ~325 contactos excluidos).
    var excludedTotal = s.excluded && s.excluded.total > 0 ? s.excluded.total : 0;
    if (excludedTotal > 0 || hidden > 0) {
      html += '<div style="font-size:12px;color:var(--text3);margin-top:6px">' +
        (s.filters.exclude_all_lists
          ? '🚫 Tus listas tienen ' + esc(fmtNum(excludedTotal)) + ' persona(s) guardadas: no se vuelven a mostrar'
          : '🚫 ' + esc(fmtNum(Math.max(excludedTotal, hidden))) + ' persona(s) excluidas por estar en las listas excluidas') +
        '.</div>';
    }

    if (s.hitFetchCap && rows.length < perPage) {
      html += '<div style="font-size:12px;color:var(--text3);margin-top:6px">' +
        'Casi todas las personas encontradas hasta aquí ya están en las listas excluidas. ' +
        'Usa «›» para seguir buscando más.</div>';
    }

    var crumbs = s.crumbs || [];
    if (crumbs.length) {
      html += '<div class="pros-crumbs">' + crumbs.map(function (b) {
        var label = (b && (b.label || b.signal_field_name)) || '';
        var val = b && (b.display_name != null ? b.display_name : b.value);
        if (Array.isArray(val)) val = val.join(', ');
        if (val != null && typeof val === 'object') { try { val = JSON.stringify(val); } catch (_) { val = ''; } }
        return '<span class="icp-tag">' + esc(label) + (val != null && val !== '' ? ': ' + esc(val) : '') + '</span>';
      }).join('') + '</div>';
    }

    if (!rows.length) {
      html += '<div class="table-card" style="margin-top:12px">' +
        emptyHtml(SVG_SEARCH, 'Sin resultados',
          'Ningún prospecto coincide con estos filtros. Ajusta o quita algunos filtros y vuelve a buscar.') +
        '</div>';
    } else {
      var allChecked = rows.every(function (r) { return s.selectedRows.has(r._key); });
      html += '<div class="table-card" style="margin-top:12px"><div class="pros-scroll-x"><table><thead><tr>' +
        '<th style="width:34px"><input type="checkbox" data-action="check-all"' + (allChecked ? ' checked' : '') + '></th>' +
        '<th>Nombre</th><th>Empresa</th><th>Ubicación</th><th>Email</th><th>LinkedIn</th><th></th>' +
        '</tr></thead><tbody>' + rows.map(searchRowHtml).join('') + '</tbody></table></div></div>';
    }

    var selCount = s.selectedRows.size;
    html += '<div class="pros-selbar" data-selbar' + (selCount ? '' : ' style="display:none"') + '>' +
      '<span style="font-size:13px"><b data-selcount>' + esc(fmtNum(selCount)) + '</b> seleccionados</span>' +
      '<button type="button" class="btn btn-primary" data-action="add-to-list">Agregar a lista →</button>' +
      '</div>';

    html += noteHtml;
    root.innerHTML = html;
  }

  function updateSearchSelbar() {
    var root = state.search.resultsEl;
    if (!root) return;
    var bar = root.querySelector('[data-selbar]');
    if (!bar) return;
    var n = state.search.selectedRows.size;
    bar.style.display = n ? 'flex' : 'none';
    var c = bar.querySelector('[data-selcount]');
    if (c) c.textContent = fmtNum(n);
  }

  function onResultsChange(e) {
    var t = e.target;
    var action = t.getAttribute && t.getAttribute('data-action');
    if (action === 'row-check') {
      var key = t.getAttribute('data-key');
      var row = state.search.rowsByKey.get(key);
      if (!row) return;
      if (t.checked) state.search.selectedRows.set(key, row);
      else state.search.selectedRows.delete(key);
      updateSearchSelbar();
    } else if (action === 'check-all') {
      var on = t.checked;
      (state.search.pageRows || []).forEach(function (r) {
        if (on) state.search.selectedRows.set(r._key, r);
        else state.search.selectedRows.delete(r._key);
      });
      renderResults();
    } else if (action === 'per-page') {
      // Las filas del buffer no dependen del tamaño de página: se recorta de
      // nuevo desde el principio, sin volver a pedirle nada a Apollo.
      state.search.perPage = parseInt(t.value, 10) || 25;
      return goToPage(1);
    }
  }

  function onResultsClick(e) {
    var btn = e.target.closest ? e.target.closest('[data-action]') : null;
    if (!btn) return;
    var action = btn.getAttribute('data-action');
    if (action === 'page-prev') return goToPage((state.search.page || 1) - 1);
    if (action === 'page-next') return goToPage((state.search.page || 1) + 1);
    if (action === 'add-to-list') return openAddToListModal();
  }

  // ── "Agregar a lista" modal ────────────────────────────────────────────
  function openAddToListModal() {
    var people = Array.from(state.search.selectedRows.values());
    if (!people.length) return toast('Selecciona al menos un prospecto.', 'warn');

    var listBox = h('div', { style: 'display:flex;flex-direction:column;gap:6px;max-height:180px;overflow-y:auto;margin:6px 0 12px' });
    if (window.Skeleton) {
      listBox.innerHTML = window.Skeleton.listRows(3, { avatar: false });
    } else {
      listBox.appendChild(h('div', { style: 'font-size:12px;color:var(--text3)', text: 'Cargando listas…' }));
    }
    var nameInput = h('input', { type: 'text', placeholder: 'Nombre de la nueva lista', style: 'width:100%' });
    var prog = progressLine();
    var mLbl = 'display:block;font-family:var(--font-mono);font-size:10px;font-weight:600;color:var(--text2);text-transform:uppercase;letter-spacing:.5px;margin-bottom:4px';

    var bodyN = h('div', null,
      h('p', { style: 'font-size:13px;color:var(--text2);margin:0 0 12px', text: 'Vas a agregar ' + fmtNum(people.length) + ' prospectos a una lista.' }),
      h('div', { style: mLbl, text: 'Listas existentes' }),
      listBox,
      h('div', { style: mLbl, text: 'Nueva lista' }),
      nameInput,
      h('p', { style: 'font-size:12px;color:var(--amber);background:var(--amber-soft);border:1px solid rgba(199,126,18,.30);border-radius:var(--r-sm);padding:9px 11px;margin:12px 0 0;line-height:1.5', text: 'Apollo revela el email laboral de cada persona (2 créditos por email encontrado; gratis con tu propia cuenta de Apollo). El reveal corre en segundo plano — la lista se guarda de inmediato y los contactos aparecen como «Enriqueciendo…» hasta que Apollo responda.' }),
      prog.el);

    var api = openModal({
      title: 'Agregar a lista',
      bodyNode: bodyN,
      actions: [
        { label: 'Cancelar', className: 'logout-btn logout-btn-cancel' },
        { label: 'Agregar', className: 'btn btn-primary', onClick: onConfirm },
      ],
    });

    loadLists(false).then(function (lists) {
      listBox.innerHTML = '';
      if (!lists.length) {
        listBox.appendChild(h('div', { style: 'font-size:12px;color:var(--text3)', text: 'Aún no tienes listas — escribe el nombre de una nueva abajo.' }));
        return;
      }
      lists.forEach(function (l) {
        var radio = h('input', { type: 'radio', name: 'pros-target-list', value: String(l.id) });
        listBox.appendChild(h('label', {
          style: 'display:flex;align-items:center;gap:8px;font-size:13px;color:var(--text);cursor:pointer;font-family:var(--font-body);font-weight:400;text-transform:none;letter-spacing:0',
        }, radio, h('span', { text: (l.name || '—') + ' (' + fmtNum(l.member_count || 0) + ')' })));
      });
    }).catch(function (e) {
      listBox.innerHTML = '';
      listBox.appendChild(h('div', { style: 'font-size:12px;color:var(--red)', text: errMsg(e) }));
    });

    function onConfirm() {
      var newName = nameInput.value.trim();
      var checkedRadio = listBox.querySelector('input[name="pros-target-list"]:checked');
      if (!newName && !checkedRadio) {
        toast('Selecciona una lista existente o escribe el nombre de una nueva.', 'warn');
        return;
      }
      api.setBusy(true);
      return Promise.resolve()
        .then(function () {
          if (newName) {
            return Promise.resolve(pd().createList(newName)).then(function (list) {
              state.cache.lists = null;
              refreshBadge();
              return list;
            });
          }
          return loadLists(false).then(function (lists) {
            return lists.find(function (l) { return String(l.id) === checkedRadio.value; });
          });
        })
        .then(function (list) {
          if (!list) throw new Error('No se encontró la lista seleccionada.');
          prog.set('Guardando…');
          var job = enrichJobCreate({});
          return pd().addPeopleToList({
            list: list, people: people,
            onProgress: function (p) { enrichJobProgress(job, p); },
          }).then(function (res) {
            res = res || {};
            if (res.enrichment) {
              Promise.resolve(res.enrichment).catch(function () {}).then(function () { enrichJobFinish(job); });
            } else {
              enrichJobFinish(job);
            }
            return { list: list, res: res };
          }, function (e) { enrichJobFinish(job); throw e; });
        })
        .then(function (r) {
          var list = r.list;
          var res = r.res;
          prog.hide();
          state.cache.lists = null;
          refreshBadge();
          // La gente recién guardada debe poder excluirse de inmediato en la
          // próxima búsqueda — invalida el caché de exclusión y refresca los
          // chips de listas del panel de filtros.
          state.search._excludeCache = null;
          if (state.search.refreshExcludeLists) state.search.refreshExcludeLists();
          toast(
            fmtNum(res.added || 0) + ' agregados · ' + fmtNum(res.alreadyInList || 0) + ' ya estaban en la lista' +
            (res.enriching ? ' · enriqueciendo ' + fmtNum(res.enriching) + ' email' + (res.enriching === 1 ? '' : 's') + ' en segundo plano…' : ''),
            'success'
          );
          state.search.selectedRows.clear();
          // Si la lista recién alimentada está entre las excluidas, esa gente
          // debe desaparecer de los resultados ya visibles (y la página
          // rellenarse) sin tener que volver a buscar.
          if (state.search.filters.exclude_all_lists || (state.search.filters.exclude_list_ids || []).length) reapplyExclusions();
          else renderResults();
          // Señal para el tour de onboarding (paso "primera lista")
          if (res.added) { try { document.dispatchEvent(new CustomEvent('prospecting:list-saved')); } catch (_) {} }
          api.close();

          // El reveal de emails NO bloquea el modal ni la app: sigue en
          // segundo plano (res.enrichment) y, si el usuario está viendo esta
          // lista en Listas, se refresca sola cuando termina.
          if (res.enrichment) {
            Promise.resolve(res.enrichment).then(function (er) {
              er = er || {};
              var failedN = (er.failed || []).length;
              if (res.enriching && !er.server) {
                toast(
                  fmtNum(er.updated || 0) + ' emails enriquecidos en «' + (list.name || 'la lista') + '»' +
                  (failedN ? ' · ' + fmtNum(failedN) + ' fallaron' : ''),
                  failedN ? 'warn' : 'success'
                );
              }
              if (state.listas.activeListId && (isAllList() || String(state.listas.activeListId) === String(list.id))) {
                reloadMembers({ keepSelection: true });
              }
            }).catch(function (e) { console.warn('[prospecting] enriquecimiento en segundo plano falló:', e); });
          }
        })
        .catch(function (e) {
          prog.hide();
          api.setBusy(false);
          toast(errMsg(e), 'error');
        });
    }
  }

  // ── "Guardar búsqueda" modal ────────────────────────────────────────────
  // Persiste los criterios de filtro en Predictable. Como el API público de
  // Apollo no expone "saved searches", la casilla opcional reutiliza el
  // mismo mecanismo de "Agregar a lista" para guardar también los resultados
  // ya cargados como una lista/contactos etiquetados en Apollo.
  function openSaveSearchModal() {
    var nameInput = h('input', { type: 'text', placeholder: 'Ej. VPs de ventas en México', style: 'width:100%' });
    var rows = state.search.pageRows || [];
    var alsoApollo = h('input', { type: 'checkbox', disabled: !rows.length });
    var prog = progressLine();
    var mLbl = 'display:block;font-family:var(--font-mono);font-size:10px;font-weight:600;color:var(--text2);text-transform:uppercase;letter-spacing:.5px;margin-bottom:4px';
    // Si hay una búsqueda guardada cargada, se ofrece actualizarla: así
    // las listas excluidas quedan guardadas en ella y no hay que volver a
    // marcarlas la próxima vez.
    var active = activeSavedSearch();
    var nEx = excludedListCount(state.search.filters);
    var exNote = state.search.filters.exclude_all_lists
      ? 'Se guarda excluyendo todas tus listas: al cargarla, quien ya guardaste no aparece.'
      : nEx
      ? 'Se guarda con ' + nEx + (nEx === 1 ? ' lista excluida' : ' listas excluidas') + ': al cargarla, esas personas ya no aparecen.'
      : '';
    var modeUpdate = h('input', { type: 'radio', name: 'pros-save-mode', value: 'update' });
    var modeNew = h('input', { type: 'radio', name: 'pros-save-mode', value: 'new' });
    var nameWrap = h('div', null, h('div', { style: mLbl, text: 'Nombre de la búsqueda' }), nameInput);
    var modeBox = null;
    if (active) {
      modeUpdate.checked = true;
      nameWrap.style.display = 'none';
      var rowStyle = 'display:flex;align-items:center;gap:8px;font-size:13px;color:var(--text);cursor:pointer';
      modeBox = h('div', { style: 'display:flex;flex-direction:column;gap:8px;margin-bottom:12px' },
        h('label', { style: rowStyle }, modeUpdate, h('span', { text: 'Actualizar «' + active.name + '» con los filtros actuales' })),
        h('label', { style: rowStyle }, modeNew, h('span', { text: 'Guardar como una búsqueda nueva' })));
      [modeUpdate, modeNew].forEach(function (r) {
        r.addEventListener('change', function () {
          nameWrap.style.display = modeNew.checked ? '' : 'none';
          if (modeNew.checked) nameInput.focus();
        });
      });
    } else {
      modeNew.checked = true;
    }
    var bodyN = h('div', null,
      modeBox,
      nameWrap,
      exNote ? h('div', { style: 'font-size:12px;color:var(--text3);margin-top:8px;line-height:1.4', text: exNote }) : null,
      h('label', { style: 'display:flex;align-items:flex-start;gap:8px;font-size:12.5px;color:var(--text2);margin-top:14px;cursor:' + (rows.length ? 'pointer' : 'not-allowed') },
        alsoApollo,
        h('span', { text: rows.length
          ? 'También guardar los ' + fmtNum(rows.length) + ' resultados de esta página en una lista (2 créditos por email encontrado).'
          : 'Ejecuta una búsqueda con resultados para poder guardarlos también en una lista.' })),
      prog.el);
    var api = openModal({
      title: 'Guardar búsqueda',
      bodyNode: bodyN,
      actions: [
        { label: 'Cancelar', className: 'logout-btn logout-btn-cancel' },
        { label: 'Guardar', className: 'btn btn-primary', onClick: onConfirm },
      ],
    });

    function onConfirm() {
      var updating = !!(active && modeUpdate.checked);
      var name = updating ? active.name : nameInput.value.trim();
      if (!name) { toast('Escribe un nombre para la búsqueda.', 'warn'); return; }
      api.setBusy(true);
      var filtersCopy = JSON.parse(JSON.stringify(state.search.filters));
      var save = updating
        ? pd().updateSavedSearch(active.id, filtersCopy)
        : pd().createSavedSearch(name, filtersCopy);
      return Promise.resolve(save)
        .then(function (row) {
          if (row && row.id) setActiveSavedId(row.id);
          state.cache.savedSearches = null;
          if (state.search.refreshSavedSearches) {
            state.search.refreshSavedSearches().catch(function () { /* silent: panel refresh is best-effort */ });
          }
          if (!alsoApollo.checked || !rows.length) return null;
          prog.set('Guardando la lista…');
          return Promise.resolve(pd().createList(name)).then(function (list) {
            var job = enrichJobCreate({});
            return pd().addPeopleToList({
              list: list, people: rows,
              onProgress: function (p) { enrichJobProgress(job, p); },
            }).then(function (res) {
              if (res && res.enrichment) {
                Promise.resolve(res.enrichment).catch(function () {}).then(function () { enrichJobFinish(job); });
              } else {
                enrichJobFinish(job);
              }
              state.cache.lists = null;
              refreshBadge();
              res = res || {};
              // El reveal de emails no bloquea: sigue en segundo plano (mismo
              // mecanismo que "Agregar a lista" en Buscar).
              if (res.enrichment && res.enriching) {
                Promise.resolve(res.enrichment).then(function (er) {
                  er = er || {};
                  if (er.server) return; // el aviso de fin lo da la cola
                  var failedN = (er.failed || []).length;
                  toast(
                    fmtNum(er.updated || 0) + ' emails enriquecidos en «' + name + '»' +
                    (failedN ? ' · ' + fmtNum(failedN) + ' fallaron' : ''),
                    failedN ? 'warn' : 'success'
                  );
                  if (state.listas.activeListId && (isAllList() || String(state.listas.activeListId) === String(list.id))) {
                    reloadMembers({ keepSelection: true });
                  }
                }).catch(function (e) { console.warn('[prospecting] enriquecimiento en segundo plano falló:', e); });
              }
            });
          });
        })
        .then(function () {
          prog.hide();
          toast('Búsqueda «' + name + '» ' + (updating ? 'actualizada' : 'guardada') + '.', 'success');
          api.close();
        })
        .catch(function (e) {
          prog.hide();
          api.setBusy(false);
          toast(errMsg(e), 'error');
        });
    }
  }

  // ══ TAB 2: LISTAS ════════════════════════════════════════════════════════
  function buildListasPane() {
    var pane = state.panes.listas;
    var left = h('div', { style: 'display:flex;flex-direction:column;gap:12px' });
    var right = h('div', { style: 'min-width:0' });
    pane.appendChild(h('div', { class: 'pros-grid pros-grid-300' }, left, right));
    state.listas.leftEl = left;
    state.listas.rightEl = right;
    pane.addEventListener('click', guarded(onListasClick));
    pane.addEventListener('change', guarded(onListasChange));
    pane.addEventListener('input', onListasInput);
    // Columnas IA (js/ai-columns.js): cabeceras, celdas, filtros y orden de la tabla.
    if (window.AIColumns) {
      window.AIColumns.attach({
        toast: toast,
        openModal: openModal,
        rerender: function () { renderListsRight(); },
        members: function () { return isAllList() ? [] : state.listas.members; },
        visibleMembers: function () { return visibleListMembers(); },
        host: function () { return state.listas.rightEl; },
      });
    }
  }

  // Columnas IA de la lista abierta (no en «Todos los contactos»: son por lista).
  function aiCols() {
    return (window.AIColumns && !isAllList() && state.listas.activeListId) ? window.AIColumns : null;
  }
  function aiColCount() { var a = aiCols(); return a ? a.count() : 0; }

  function isAllList() { return state.listas.activeListId === ALL_LIST_ID; }

  function initListasTab() {
    var st = state.listas;
    st.loadingLists = true;
    st.listsError = null;
    renderListsLeft();
    subscribeMembersRealtime();
    return loadLists(false)
      .catch(function (e) { st.listsError = errMsg(e); })
      .then(function () {
        st.loadingLists = false;
        if (st.activeListId && !isAllList() && !findList(st.activeListId)) {
          st.activeListId = null;
          st.members = [];
          st.selected.clear();
        }
        renderListsLeft();
        // Cola del servidor: si quedó algo pendiente (p. ej. la pestaña se
        // cerró), mostrarlo y darle un empujón sin esperar al cron.
        refreshEnrichQueue().then(function (n) {
          if (n && pd().kickEnrichment) pd().kickEnrichment().catch(function () {});
        });
        // Siempre re-consultar a Supabase al entrar: un contacto pudo cambiar
        // desde Campañas, el coach u otro dispositivo (teléfonos async, estado
        // CRM, mensajes IA) y esta pestaña debe reflejarlo.
        if (st.activeListId) return reloadMembers();
        renderListsRight();
      });
  }

  function renderListsLeft() {
    var st = state.listas;
    var host = st.leftEl;
    if (!host) return;
    var lists = state.cache.lists || [];
    var html = '<div class="chart-card"><div class="chart-title">Nueva lista</div>' +
      '<div style="display:flex;gap:8px;margin-top:12px">' +
      '<input id="pros-newlist-name" type="text" placeholder="Nombre de la lista" style="flex:1;min-width:0">' +
      '<button type="button" class="btn btn-primary" data-action="create-list">Crear</button>' +
      '</div></div>';
    // Listas de la versión anterior (localStorage) pendientes de importar
    var legacyCount = 0;
    try { legacyCount = pd().hasLegacyListsPendingImport ? pd().hasLegacyListsPendingImport() : 0; } catch (_) {}
    if (legacyCount > 0) {
      html += '<div class="chart-card" style="border-color:rgba(199,126,18,.35)">' +
        '<div style="font-size:13px;font-weight:600">Listas de la versión anterior</div>' +
        '<div style="font-size:12px;color:var(--text2);margin:6px 0 10px">Encontramos ' + esc(fmtNum(legacyCount)) + ' contactos guardados en este navegador (incluye teléfonos y emails ya enriquecidos). Impórtalos para no perderlos.</div>' +
        '<button type="button" class="btn btn-teal btn-sm" data-action="import-legacy">Importar a mis listas</button>' +
        '</div>';
    }
    if (st.loadingLists) {
      html += window.Skeleton
        ? '<div style="margin-top:4px">' + window.Skeleton.listRows(4, { avatar: false, trailing: true }) + '</div>'
        : '<div style="font-size:12.5px;color:var(--text3);padding:4px 2px">Cargando listas…</div>';
    } else if (st.listsError) {
      html += '<div class="pros-note-red" style="margin-top:0">⚠ ' + esc(st.listsError) + '</div>';
    } else if (!lists.length) {
      html += '<div class="table-card">' +
        emptyHtml(SVG_LIST, 'Aún no tienes listas',
          'Créalas desde Buscar seleccionando prospectos y presionando «Agregar a lista», o crea una aquí con el campo de arriba.') +
        '</div>';
    } else {
      // Pseudo-lista «Todos los contactos»: el CRM (todas las listas en una tabla).
      var totalMembers = lists.reduce(function (n, l) { return n + (l.member_count || 0); }, 0);
      html += '<div class="pros-listcard' + (isAllList() ? ' active' : '') + '" data-action="select-list" data-id="' + ALL_LIST_ID + '">' +
        '<div style="flex:1;min-width:0">' +
        '<div style="font-size:13px;font-weight:600;color:var(--text)">Todos los contactos</div>' +
        '<div class="pros-cellsub">' + esc(fmtNum(totalMembers)) + ' contactos · ' + esc(fmtNum(lists.length)) + ' lista' + (lists.length === 1 ? '' : 's') + '</div>' +
        '<span data-enrich-slot="' + ALL_LIST_ID + '">' + enrichPillHtml(ALL_LIST_ID) + '</span>' +
        '</div></div>';
      html += lists.map(function (l) {
        var active = String(st.activeListId) === String(l.id);
        return '<div class="pros-listcard' + (active ? ' active' : '') + '" data-action="select-list" data-id="' + esc(String(l.id)) + '">' +
          '<div style="flex:1;min-width:0">' +
          '<div style="font-size:13px;font-weight:600;color:var(--text);overflow:hidden;text-overflow:ellipsis;white-space:nowrap">' + esc(l.name || '—') + '</div>' +
          '<div class="pros-cellsub">' + esc(fmtNum(l.member_count || 0)) + ' contactos · ' + esc(fmtDate(l.created_at)) + '</div>' +
          '<span data-enrich-slot="' + esc(String(l.id)) + '">' + enrichPillHtml(l.id) + '</span>' +
          '</div>' +
          '<button type="button" class="pros-iconbtn" data-action="rename-list" data-id="' + esc(String(l.id)) + '" title="Renombrar lista" style="font-size:14px">✎</button>' +
          '<button type="button" class="pros-iconbtn" data-action="delete-list" data-id="' + esc(String(l.id)) + '" title="Eliminar lista">' + SVG_TRASH + '</button>' +
          '</div>';
      }).join('');
    }
    host.innerHTML = html;
  }

  // Minúsculas y sin acentos, para que «Ingeniería» coincida con «ingenieria».
  function filterNorm(v) {
    return String(v == null ? '' : v).toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '').trim();
  }


  var SVG_FUNNEL = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M3 5h18l-7 8v6l-4 2v-8z"/></svg>';

  function thFilterHtml(col) {
    var def = COL_FILTERS[col], on = colFilterActive(col);
    return '<th><span class="pros-th-in">' + esc(def.label) +
      '<button type="button" class="pros-colf' + (on ? ' on' : '') + '" data-action="col-filter" data-col="' + col + '" aria-haspopup="true" ' +
      'title="Filtrar por ' + esc(def.label) + '" aria-label="Filtrar por ' + esc(def.label) + (on ? ' (activo)' : '') + '">' + SVG_FUNNEL + '</button></span></th>';
  }

  // ── Menú de filtro de una columna (se monta en <body>, fuera de la tabla que se re-pinta) ──
  var colPop = null;

  function closeColPop() {
    if (!colPop) return;
    document.removeEventListener('mousedown', colPop.onDown, true);
    document.removeEventListener('keydown', colPop.onKey, true);
    window.removeEventListener('resize', closeColPop);
    if (colPop.el.parentNode) colPop.el.parentNode.removeChild(colPop.el);
    colPop = null;
  }

  // Valores distintos de la columna con cuántos contactos tiene cada uno.
  function colValueOptions(col) {
    var map = {}, order = [];
    state.listas.members.forEach(function (m) {
      var v = colValueOf(m, col);
      if (!map[v.key]) { map[v.key] = { key: v.key, label: v.label, n: 0 }; order.push(v.key); }
      map[v.key].n++;
    });
    return order.map(function (k) { return map[k]; }).sort(function (a, b) {
      if (!a.key !== !b.key) return a.key ? -1 : 1; // «(vacío)» al final
      return a.label.localeCompare(b.label);
    });
  }

  function colPopBodyHtml(col, search) {
    var st = state.listas, cf = st.cf, def = COL_FILTERS[col];
    if (def.kind === 'text') {
      return def.fields.map(function (f) {
        return '<label class="pros-colpop-lbl">' + esc(f[1]) +
          '<input type="search" data-pop="text" data-field="' + f[0] + '" value="' + esc(cf[f[0]] || '') + '" placeholder="Escribe para filtrar…"></label>';
      }).join('');
    }
    if (def.kind === 'has') {
      return [['', 'Todos'], ['con', 'Con ' + def.label.toLowerCase()], ['sin', 'Sin ' + def.label.toLowerCase()]].map(function (o) {
        return '<label class="pros-colpop-opt"><input type="radio" name="pros-has" data-pop="has" value="' + o[0] + '"' + (cf[col] === o[0] ? ' checked' : '') + '><span>' + esc(o[1]) + '</span></label>';
      }).join('');
    }
    var q = filterNorm(search);
    var opts = colValueOptions(col).filter(function (o) { return !q || filterNorm(o.label).indexOf(q) !== -1; });
    return '<input type="search" class="pros-colpop-search" data-pop="search" placeholder="Buscar…" value="' + esc(search || '') + '">' +
      '<div class="pros-colpop-acts"><button type="button" data-pop="all">Seleccionar todo</button><button type="button" data-pop="none">Borrar</button></div>' +
      '<div class="pros-colpop-list">' + (opts.length ? opts.map(function (o) {
        var checked = !cf[col].length || cf[col].indexOf(o.key) !== -1;
        return '<label class="pros-colpop-opt"><input type="checkbox" data-pop="val" data-key="' + esc(o.key) + '"' + (checked ? ' checked' : '') + '>' +
          '<span>' + esc(o.label || '(vacío)') + '</span><em>' + esc(fmtNum(o.n)) + '</em></label>';
      }).join('') : '<div class="pros-colpop-empty">Sin resultados</div>') + '</div>';
  }

  function openColPop(btn, col) {
    var wasSame = colPop && colPop.col === col;
    closeColPop();
    if (wasSame) return;
    var el = document.createElement('div');
    el.className = 'pros-colpop';
    el.setAttribute('role', 'dialog');
    el.setAttribute('aria-label', 'Filtrar por ' + COL_FILTERS[col].label);
    el.innerHTML = '<div class="pros-colpop-body">' + colPopBodyHtml(col, '') + '</div>';
    document.body.appendChild(el);
    var r = btn.getBoundingClientRect();
    var left = Math.max(8, Math.min(r.left, window.innerWidth - el.offsetWidth - 8));
    var top = Math.min(r.bottom + 4, Math.max(8, window.innerHeight - el.offsetHeight - 8));
    el.style.left = left + 'px'; el.style.top = top + 'px';
    var search = '';
    var refresh = function () { renderListsRight(); };
    var rebuild = function () {
      var body = el.querySelector('.pros-colpop-body');
      body.innerHTML = colPopBodyHtml(col, search);
      var s = body.querySelector('[data-pop="search"]');
      if (s) { s.focus(); try { s.setSelectionRange(search.length, search.length); } catch (_) {} }
    };
    var cf = state.listas.cf;
    el.addEventListener('input', function (e) {
      var t = e.target, kind = t.getAttribute('data-pop');
      if (kind === 'search') { search = t.value; rebuild(); }
      else if (kind === 'text') {
        cf[t.getAttribute('data-field')] = t.value;
        clearTimeout(colPop && colPop.timer);
        if (colPop) colPop.timer = setTimeout(refresh, 200);
      }
    });
    el.addEventListener('change', function (e) {
      var t = e.target, kind = t.getAttribute('data-pop');
      if (kind === 'has') { cf[col] = t.value; refresh(); return; }
      if (kind !== 'val') return;
      // Marcar/desmarcar parte desde «todos» deja marcado solo lo que se ve marcado.
      var all = colValueOptions(col).map(function (o) { return o.key; });
      var cur = cf[col].length ? cf[col].filter(function (k) { return k !== '\u0000none'; }) : all.slice();
      var key = t.getAttribute('data-key'), i = cur.indexOf(key);
      if (t.checked && i === -1) cur.push(key);
      if (!t.checked && i !== -1) cur.splice(i, 1);
      cf[col] = cur.length === all.length ? [] : (cur.length ? cur : ['\u0000none']);
      refresh();
    });
    el.addEventListener('click', function (e) {
      var kind = e.target.getAttribute && e.target.getAttribute('data-pop');
      if (kind === 'all') { cf[col] = []; refresh(); rebuild(); }
      else if (kind === 'none') { cf[col] = ['\u0000none']; refresh(); rebuild(); }
    });
    colPop = {
      el: el, col: col, timer: null,
      onDown: function (e) { if (!el.contains(e.target) && !(e.target.closest && e.target.closest('[data-action="col-filter"]'))) closeColPop(); },
      onKey: function (e) { if (e.key === 'Escape') closeColPop(); }
    };
    document.addEventListener('mousedown', colPop.onDown, true);
    document.addEventListener('keydown', colPop.onKey, true);
    window.addEventListener('resize', closeColPop);
    var first = el.querySelector('input'); if (first) first.focus();
  }

  // Menú de la casilla de la cabecera: seleccionar todos, los primeros N o quitar.
  // Siempre sobre los contactos que se ven (búsqueda y filtros aplicados), en su orden.
  function selectPopBodyHtml() {
    var st = state.listas;
    var rows = visibleListMembers();
    var total = rows.length;
    var n = st.selected.size;
    var filtered = total !== st.members.length;
    var def = Math.min(total, 50);
    return '<span class="pros-colpop-lbl">Seleccionar contactos</span>' +
      '<button type="button" class="pros-selpop-opt" data-pop="sel-all"' + (total ? '' : ' disabled') + '>' +
        esc(filtered ? 'Seleccionar los ' + fmtNum(total) + ' que coinciden' : 'Seleccionar todos (' + fmtNum(total) + ')') + '</button>' +
      '<div class="pros-selpop-n">' +
        '<label for="pros-selpop-count">Seleccionar los primeros</label>' +
        '<div class="pros-selpop-row">' +
          '<input type="number" id="pros-selpop-count" data-pop="sel-count" min="1" max="' + total + '" step="1" value="' + def + '"' + (total ? '' : ' disabled') + '>' +
          '<button type="button" class="btn btn-primary btn-sm" data-pop="sel-first"' + (total ? '' : ' disabled') + '>Seleccionar</button>' +
        '</div>' +
        '<div class="pros-selpop-hint">' + esc('De ' + fmtNum(total) + ' contactos, en el orden de la tabla.') + '</div>' +
      '</div>' +
      (n ? '<button type="button" class="pros-selpop-opt" data-pop="sel-none">' + esc('Quitar selección (' + fmtNum(n) + ')') + '</button>' : '');
  }

  function openSelectPop(anchor) {
    var wasSame = colPop && colPop.col === '__select';
    closeColPop();
    if (wasSame) return;
    var st = state.listas;
    var el = document.createElement('div');
    el.className = 'pros-colpop';
    el.setAttribute('role', 'dialog');
    el.setAttribute('aria-label', 'Seleccionar contactos');
    el.innerHTML = selectPopBodyHtml();
    document.body.appendChild(el);
    var r = anchor.getBoundingClientRect();
    var left = Math.max(8, Math.min(r.left, window.innerWidth - el.offsetWidth - 8));
    var top = Math.min(r.bottom + 4, Math.max(8, window.innerHeight - el.offsetHeight - 8));
    el.style.left = left + 'px'; el.style.top = top + 'px';
    var apply = function (rows) {
      st.selected.clear();
      rows.forEach(function (m) { st.selected.add(String(m.id)); });
      closeColPop();
      renderListsRight();
    };
    var pickFirst = function () {
      var rows = visibleListMembers();
      var inp = el.querySelector('[data-pop="sel-count"]');
      var k = parseInt(inp && inp.value, 10);
      if (!(k > 0)) { toast('Escribe cuántos contactos quieres seleccionar.', 'warn'); if (inp) inp.focus(); return; }
      apply(rows.slice(0, Math.min(k, rows.length)));
    };
    el.addEventListener('click', function (e) {
      var b = e.target.closest ? e.target.closest('[data-pop]') : null;
      var kind = b && b.getAttribute('data-pop');
      if (kind === 'sel-all') apply(visibleListMembers());
      else if (kind === 'sel-first') pickFirst();
      else if (kind === 'sel-none') apply([]);
    });
    el.addEventListener('keydown', function (e) {
      if (e.key === 'Enter' && e.target.getAttribute('data-pop') === 'sel-count') { e.preventDefault(); pickFirst(); }
    });
    colPop = {
      el: el, col: '__select', timer: null,
      onDown: function (e) { if (!el.contains(e.target) && !(e.target.closest && e.target.closest('[data-action="mem-check-all"]'))) closeColPop(); },
      onKey: function (e) { if (e.key === 'Escape') closeColPop(); }
    };
    document.addEventListener('mousedown', colPop.onDown, true);
    document.addEventListener('keydown', colPop.onKey, true);
    window.addEventListener('resize', closeColPop);
    var first = el.querySelector('button:not([disabled])'); if (first) first.focus();
  }

  // Filtros por columna (estilo hoja de cálculo): las columnas de valores guardan
  // los valores marcados (vacío = todos) y las de texto / dato, un texto o «con» / «sin».
  function emptyColFilters() {
    return { company: [], country: [], status: [], list: [], name: '', title: '', email: '', phone: '', linkedin: '', otherList: false };
  }

  var COL_FILTERS = {
    name:     { label: 'Nombre',   kind: 'text', fields: [['name', 'Nombre contiene']] },
    title:    { label: 'Cargo',    kind: 'text', fields: [['title', 'Cargo contiene']] },
    company:  { label: 'Empresa',  kind: 'values' },
    country:  { label: 'País',     kind: 'values' },
    list:     { label: 'Lista',    kind: 'values' },
    status:   { label: 'Estado',   kind: 'values' },
    email:    { label: 'Email',    kind: 'has' },
    phone:    { label: 'Teléfono', kind: 'has' },
    linkedin: { label: 'LinkedIn', kind: 'has' }
  };

  function colFilterActive(col) {
    var cf = state.listas.cf, def = COL_FILTERS[col];
    if (def.kind === 'values') return cf[col].length > 0;
    if (def.kind === 'has') return !!cf[col];
    return def.fields.some(function (f) { return String(cf[f[0]] || '').trim() !== ''; });
  }

  function activeListFilters() {
    var st = state.listas;
    return (String(st.q || '').trim() ? 1 : 0) +
      Object.keys(COL_FILTERS).filter(function (c) { return (c !== 'list' || isAllList()) && colFilterActive(c); }).length +
      (st.cf.otherList ? 1 : 0);
  }

  // Valor de una fila para una columna de valores (clave interna + etiqueta).
  function colValueOf(m, col) {
    if (col === 'company') return { key: m.company || '', label: m.company || '' };
    if (col === 'country') return { key: m.country || '', label: m.country || '' };
    if (col === 'list') return { key: String(m.list_id || ''), label: m.list_name || '' };
    var v = m.contact_status || 'no_contactado';
    return { key: v, label: statusMeta(v).label };
  }

  // Filtros del CRM: búsqueda general + los de cada columna.
  function visibleListMembers() {
    var st = state.listas;
    var q = (st.q || '').trim().toLowerCase();
    var all = isAllList();
    var cf = st.cf;
    var fName = filterNorm(cf.name), fTitle = filterNorm(cf.title);
    var rows = st.members.filter(function (m) {
      var cols = ['company', 'country', 'status'].concat(all ? ['list'] : []);
      for (var i = 0; i < cols.length; i++) {
        if (cf[cols[i]].length && cf[cols[i]].indexOf(colValueOf(m, cols[i]).key) === -1) return false;
      }
      if (fName && filterNorm(m.name || ((m.first_name || '') + ' ' + (m.last_name || ''))).indexOf(fName) === -1) return false;
      if (fTitle && filterNorm(m.title).indexOf(fTitle) === -1) return false;
      var has = { email: !!m.email, phone: !!m.phone, linkedin: !!m.linkedin_url };
      for (var k in has) { if (cf[k] && has[k] !== (cf[k] === 'con')) return false; }
      // «Excluir los que ya están en otra lista»: misma persona (Apollo, email o
      // LinkedIn) guardada en una lista distinta de la suya.
      if (cf.otherList && st.otherListsOf && st.otherListsOf(m).size) return false;
      if (!q) return true;
      var hay = [m.name, m.first_name, m.last_name, m.company, m.title, m.email, m.phone, m.list_name, m.country, m.city]
        .filter(Boolean).join(' ').toLowerCase();
      return hay.indexOf(q) !== -1;
    });
    // Filtros y orden por columnas IA.
    var ai = aiCols();
    return ai ? ai.apply(rows) : rows;
  }

  function listMemberRowHtml(m) {
    var st = state.listas;
    var id = esc(String(m.id));
    var checked = st.selected.has(String(m.id)) ? ' checked' : '';
    var name = m.name || ((m.first_name || '') + ' ' + (m.last_name || '')).trim() || '—';
    var open = st.researchOpen.has(String(m.id));
    return '<tr>' +
      '<td><input type="checkbox" data-action="mem-check" data-id="' + id + '"' + checked + '></td>' +
      '<td><div style="font-weight:600">' + esc(name) + '</div>' +
        employmentPillHtml(m) + '</td>' +
      '<td>' + esc(m.title || '—') + '</td>' +
      '<td>' + esc(m.company || '—') +
        (m.company_domain ? '<div class="pros-cellsub">' + esc(m.company_domain) + '</div>' : '') + '</td>' +
      '<td>' + esc(m.country || '—') +
        (m.city ? '<div class="pros-cellsub">' + esc(m.city) + '</div>' : '') + '</td>' +
      (isAllList() ? '<td><span class="pill pill-purple">' + esc(m.list_name || '—') + '</span></td>' : '') +
      '<td>' + statusSelectHtml(m) + crmPillHtml(m) + meetingQualityPillHtml(m) + '</td>' +
      '<td>' + memberEmailCell(m) + '</td>' +
      '<td>' + memberPhoneCell(m) + '</td>' +
      '<td>' + linkedinCell(m.linkedin_url) + '</td>' +
      '<td class="pros-notes-cell">' + notesCellHtml(m, id, open) + '</td>' +
      (aiCols() ? aiCols().cellsHtml(m) : '') +
      '<td style="white-space:nowrap">' +
        // Clic para llamar (js/dialer.js): dialer de Predictable o el proveedor conectado.
        (window.Dialer && String(m.phone || '').replace(/\D/g, '').length >= 8
          ? '<button type="button" class="pros-iconbtn" data-action="call-member" data-id="' + id + '" title="Llamar" aria-label="Llamar">' + SVG_PHONE + '</button>' : '') +
        contactBtnsHtml(m, id) +
        championBtnHtml(m) +
        '<button type="button" class="pros-iconbtn" data-action="edit-member" data-id="' + id + '" title="Editar contacto">' + SVG_EDIT + '</button>' +
        '<button type="button" class="pros-iconbtn" data-action="delete-member" data-id="' + id + '" title="Eliminar contacto">' + SVG_TRASH + '</button>' +
      '</td>' +
      '</tr>' +
      (open ? '<tr class="pros-research-row"><td colspan="' + ((isAllList() ? 11 : 10) + aiColCount()) + '">' + researchPanelHtml(m) + '</td></tr>' : '');
  }

  // ── Escribirle desde la fila (2026-11-06) ──────────────────────────────
  // WhatsApp, email y LinkedIn abren su conversación en la Bandeja con ese
  // canal (campaigns.composeTo): el mismo cuadro de respuesta de siempre, con
  // sus reglas (plantilla si la ventana de 24 h está cerrada, buzón propio o
  // Apollo para el email, LinkedIn solo a contactos). La invitación de
  // LinkedIn abre su perfil: no hay envío de invitaciones sueltas por API.
  function canCompose() { return !!(window.campaigns && window.campaigns.composeTo); }
  function contactBtnsHtml(m, id) {
    if (!canCompose()) return '';
    var out = '';
    if (String(m.phone || '').replace(/\D/g, '').length >= 8) {
      out += '<button type="button" class="pros-iconbtn pros-reach-btn" data-action="compose-member" data-channel="whatsapp" data-id="' + id + '" title="Enviar WhatsApp" aria-label="Enviar WhatsApp">' + SVG_WA + '</button>';
    }
    if (m.email && !isMaskedEmail(m.email)) {
      out += '<button type="button" class="pros-iconbtn pros-reach-btn" data-action="compose-member" data-channel="email" data-id="' + id + '" title="Enviar email" aria-label="Enviar email">' + SVG_MAIL + '</button>';
    }
    if (m.linkedin_url) {
      out += '<button type="button" class="pros-iconbtn pros-reach-btn" data-action="linkedin-menu" data-id="' + id + '" title="LinkedIn: conexión o mensaje" aria-label="LinkedIn: conexión o mensaje" aria-haspopup="menu">' + SVG_LI + '</button>';
    }
    return out;
  }
  var liMenu = null;
  function closeLiMenu() {
    if (!liMenu) return;
    document.removeEventListener('mousedown', liMenu.onDown, true);
    document.removeEventListener('keydown', liMenu.onKey, true);
    if (liMenu.el.parentNode) liMenu.el.parentNode.removeChild(liMenu.el);
    liMenu = null;
  }
  function openLiMenu(btn, m) {
    closeLiMenu();
    var el = document.createElement('div');
    el.className = 'pros-colpop';
    el.setAttribute('role', 'menu');
    el.style.width = '230px';
    el.innerHTML =
      '<span class="pros-colpop-lbl">LinkedIn</span>' +
      '<button type="button" role="menuitem" class="pros-colpop-opt" data-li="connect" data-credit-cost="linkedin_send" data-credit-pos="inside" style="width:100%;border:0;background:none;text-align:left;color:inherit;font:inherit">' +
        '<span>Enviar solicitud de conexión<br><em>Sale desde tu LinkedIn conectado, sin nota</em></span></button>' +
      '<button type="button" role="menuitem" class="pros-colpop-opt" data-li="message" style="width:100%;border:0;background:none;text-align:left;color:inherit;font:inherit">' +
        '<span>Enviar mensaje<br><em>Desde la Bandeja (solo a tus contactos)</em></span></button>';
    el.querySelectorAll('.pros-colpop-opt span').forEach(function (sp) { sp.style.whiteSpace = 'normal'; });
    document.body.appendChild(el);
    var r = btn.getBoundingClientRect();
    var left = Math.min(Math.max(8, r.right - 230), window.innerWidth - 238);
    var top = r.bottom + 6;
    if (top + el.offsetHeight > window.innerHeight - 8) top = Math.max(8, r.top - el.offsetHeight - 6);
    el.style.left = left + 'px';
    el.style.top = top + 'px';
    el.addEventListener('click', function (e) {
      var b = e.target.closest('[data-li]');
      if (!b) return;
      var kind = b.getAttribute('data-li');
      closeLiMenu();
      if (kind === 'connect') sendLinkedinInvite(btn, m);
      else composeMember(m, 'linkedin');
    });
    liMenu = {
      el: el,
      onDown: function (e) { if (!el.contains(e.target) && e.target !== btn && !btn.contains(e.target)) closeLiMenu(); },
      onKey: function (e) { if (e.key === 'Escape') { closeLiMenu(); btn.focus(); } },
    };
    document.addEventListener('mousedown', liMenu.onDown, true);
    document.addEventListener('keydown', liMenu.onKey, true);
    var first = el.querySelector('[data-li]');
    if (first) first.focus();
  }
  /**
   * Invitación de LinkedIn con un clic desde la cuenta propia (inbox-send
   * `linkedin_invite`: mismos topes, bloqueos, lista «No contactar» y costo
   * —1 crédito, solo si sale— que las campañas). Sin LinkedIn conectado
   * abre su perfil para conectar a mano.
   */
  function sendLinkedinInvite(btn, m) {
    var pdApi = pd();
    if (!pdApi || !pdApi.linkedinInvite) return;
    if (btn.disabled) return;
    btn.disabled = true;
    pdApi.linkedinInvite(m.id).then(function (r) {
      var st = r && r.status;
      if (st === 'already_connected') toast('Ya son contactos en LinkedIn: puedes escribirle un mensaje.', 'info');
      else if (st === 'pending') toast('Ya tiene una invitación tuya pendiente en LinkedIn.', 'info');
      else {
        toast('Solicitud de conexión enviada desde tu LinkedIn.', 'success');
        if (window.credits && window.credits.refresh) window.credits.refresh();
        if (m.contact_status === 'no_contactado' || m.contact_status === 'en_campana') {
          m.contact_status = 'conexion_enviada';
          renderListsRight();
        }
      }
    }, function (e) {
      if (e && e.code === 'linkedin_account_required') {
        var url = sUrl(m.linkedin_url);
        if (url !== '#') window.open(url, '_blank', 'noopener');
        toast('Conecta tu LinkedIn en Canales → LinkedIn para enviar invitaciones desde Predictable. Mientras, abrimos su perfil para que toques «Conectar».', 'warn');
      } else toast((e && e.message) || 'No se pudo enviar la invitación de LinkedIn.', 'error');
    }).then(function () { btn.disabled = false; });
  }
  function composeMember(m, channel) {
    if (!m || !canCompose()) return;
    var item = document.querySelector('.nav-item[data-page="pro-main"][data-pros-view="inbox"]');
    window.campaigns.composeTo(m, channel);
    if (item && typeof window.nav === 'function') window.nav(item, 'pro-main');
    if (window.prospecting && window.prospecting.show) window.prospecting.show('campanas');
  }

  // ── Estado en el CRM (2026-10-17) ───────────────────────────────────────
  // Lo escribe la edge function `integrations` (crm_state por plataforma +
  // crm_suppressed_at). «No contactar» = en el CRM ya es cliente o tiene una
  // oportunidad abierta: Campañas no lo enrola. Se levanta solo cuando cambia
  // en el CRM (el navegador no puede escribir esas columnas).
  function crmPillHtml(m) {
    var hs = m && m.crm_state && m.crm_state.hubspot;
    var parts = [];
    if (m && m.crm_suppressed_at) {
      parts.push('<span class="pill pill-red" title="' + esc(m.crm_suppression_reason || 'En tu CRM ya es cliente o tiene una oportunidad abierta') + '">No contactar</span>');
    }
    if (hs && (hs.lifecycle_label || hs.deal)) {
      var bits = [hs.lifecycle_label, hs.deal && hs.deal.stage_label, hs.owner && hs.owner.name].filter(Boolean);
      var label = 'HubSpot: ' + bits.join(' · ');
      parts.push('<span class="pros-cellsub" style="font-size:11.5px" title="' + esc(label) + '">' +
        (hs.url ? '<a href="' + esc(safeHref(hs.url)) + '" target="_blank" rel="noopener">' + esc(label) + '</a>' : esc(label)) + '</span>');
    }
    return parts.length ? '<div class="pros-emp" style="display:flex;flex-direction:column;gap:2px;margin-top:4px">' + parts.join('') + '</div>' : '';
  }
  function safeHref(u) { return /^https:\/\//i.test(String(u || '')) ? String(u) : '#'; }

  // ── Champions ───────────────────────────────────────────────────────────
  // La estrella marca al lead como champion: el Radar (detector
  // champion_moves) lo chequea y avisa si cambia de empresa. Sugerido = lo
  // propuso la base porque tuvo una reunión; un clic lo sigue.

  function championBtnHtml(m) {
    var ch = state.listas.champions;
    if (!ch) return '';
    var w = ch[String(m.id)];
    var on = w && w.state === 'active';
    var sug = w && w.state === 'suggested';
    var title = on ? 'Champion en seguimiento: el Radar te avisa si cambia de empresa. Clic para dejar de seguirlo.'
      : sug ? 'Sugerido como champion (tuvo una reunión). Clic para seguirlo.'
      : 'Marcar como champion: el Radar te avisa si cambia de empresa.';
    return '<button type="button" class="pros-iconbtn pros-champion-btn' + (on ? ' on' : '') + (sug ? ' sug' : '') + '" data-action="toggle-champion" data-id="' + esc(String(m.id)) + '" title="' + esc(title) + '" aria-pressed="' + (on ? 'true' : 'false') + '">' + (on ? SVG_STAR_ON : SVG_STAR) + '</button>';
  }

  // Una sola consulta por recarga: la lista de champions de un usuario es
  // chica comparada con sus contactos (RLS: solo las filas propias).
  function loadChampionMarks() {
    var st = state.listas;
    if (!window.supabaseClient) return Promise.resolve();
    return Promise.resolve(window.supabaseClient.from('champion_watch').select('id, member_id, state')
      .not('member_id', 'is', null).neq('state', 'dismissed').limit(5000))
      .then(function (r) {
        if (r.error) { if (/champion_watch|does not exist|schema cache/i.test(r.error.message)) st.champions = null; return; }
        var map = {};
        (r.data || []).forEach(function (w) { map[String(w.member_id)] = { id: w.id, state: w.state }; });
        st.champions = map;
      })
      .catch(function (e) { console.warn('[prospecting] champions:', e); });
  }

  function toggleChampion(id) {
    var st = state.listas;
    var m = findListMember(id);
    if (!m || !st.champions) return Promise.resolve();
    var w = st.champions[id];
    var sb = window.supabaseClient;
    var done = function (msg) { renderListsRight(); if (msg) toast(msg, 'success'); };
    var fail = function (e) { toast('No se pudo guardar: ' + errMsg(e), 'error'); };
    if (w && w.state === 'active') {
      return Promise.resolve(sb.from('champion_watch').delete().eq('id', w.id)).then(function (r) {
        if (r.error) throw r.error;
        delete st.champions[id]; done('Dejaste de seguirlo como champion.');
      }).catch(fail);
    }
    if (w) {
      return Promise.resolve(sb.from('champion_watch').update({ state: 'active', next_check_at: new Date().toISOString() }).eq('id', w.id)).then(function (r) {
        if (r.error) throw r.error;
        w.state = 'active'; done('Champion en seguimiento: el Radar te avisa si cambia de empresa.');
      }).catch(fail);
    }
    var name = m.name || ((m.first_name || '') + ' ' + (m.last_name || '')).trim();
    if (!name || !(m.company || m.company_domain)) { toast('Para seguirlo como champion necesita nombre y empresa: agrégalos con «Editar contacto».', 'warn'); return Promise.resolve(); }
    return Promise.resolve(sb.from('champion_watch').insert({
      user_id: m.user_id || (window.currentUser && window.currentUser.id), member_id: m.id, origin: 'manual', state: 'active',
      name: name, first_name: m.first_name || null, last_name: m.last_name || null, title: m.title || null,
      company: m.company || null, company_domain: m.company_domain || null, linkedin_url: m.linkedin_url || null,
      email: m.email || null, apollo_person_id: m.apollo_person_id || null,
    }).select('id, state').single()).then(function (r) {
      // Ya estaba (descartada antes): se reactiva en vez de duplicarla.
      if (r.error && /duplicate|unique/i.test(r.error.message)) {
        return sb.from('champion_watch').update({ state: 'active', next_check_at: new Date().toISOString() })
          .eq('member_id', m.id).select('id, state').single();
      }
      return r;
    }).then(function (r) {
      if (r.error) throw new Error(/duplicate|unique/i.test(r.error.message) ? 'esa persona ya está en tu lista de champions.' : r.error.message);
      st.champions[id] = { id: r.data.id, state: r.data.state };
      done('Champion en seguimiento: el Radar te avisa si cambia de empresa (pestaña Champions).');
    }).catch(fail);
  }

  // ── Investigación previa por lead ───────────────────────────────────────
  // Notas libres del vendedor + «Investigar con IA» (edge function
  // lead-research): verifica que la persona siga en la empresa (Apollo + web),
  // investiga la empresa y propone el ángulo con el Contexto, el análisis de
  // mercado, el Radar y lo aprendido. El resultado vive en la fila
  // (research / research_status) y lo leen los pasos de campaña y el coach.
  var EMPLOYMENT_META = {
    current: { label: 'Verificado', pill: 'green', title: 'Sigue trabajando en esta empresa' },
    outdated: { label: 'Desactualizado', pill: 'red', title: 'Probablemente ya no trabaja en esta empresa' },
    unconfirmed: { label: 'Por confirmar', pill: 'amber', title: 'Las fuentes no coinciden: revisa su LinkedIn antes de escribirle' },
    unknown: { label: 'Sin verificar', pill: 'gray', title: 'No se encontró su cargo actual' },
  };

  function researchOf(m) { return (m && m.research && typeof m.research === 'object') ? m.research : {}; }
  function memberNotes(m) {
    var d = state.listas.notesDraft[String(m.id)];
    return d != null ? d : (m.research_notes || '');
  }
  function isResearching(m) {
    if (state.listas.researching.has(String(m.id))) return true;
    if (m.research_status !== 'running') return false;
    // Una corrida colgada (la función murió) no deja la fila «Investigando» para siempre.
    var t = Date.parse(m.updated_at || '');
    return !isFinite(t) || Date.now() - t < 4 * 60 * 1000;
  }

  function employmentPillHtml(m) {
    if (isResearching(m)) return '<div class="pros-emp"><span class="pill pill-blue">Investigando…</span></div>';
    var emp = researchOf(m).employment;
    var meta = emp && EMPLOYMENT_META[emp.status];
    if (!meta || emp.status === 'unknown') return '';
    var title = meta.title + (emp.reason ? ' — ' + emp.reason : '');
    return '<div class="pros-emp" title="' + esc(title) + '"><span class="pill pill-' + meta.pill + '">' + esc(meta.label) + '</span></div>';
  }

  // ── Calidad de reunión según el cliente ──────────────────────────────────
  // Lo marca el cliente final en su portal (client.html); aquí solo se lee.
  // Espejo de VERDICT_LABEL en supabase/functions/_shared/meeting-quality.ts.
  var MEETING_VERDICT_LABELS = {
    held: 'Se dio',
    no_show: 'No se presentó',
    qualified: 'Calificada',
    not_qualified: 'No calificada',
  };
  var MEETING_VERDICT_PILL = { qualified: 'green', not_qualified: 'amber', held: 'blue', no_show: 'red' };
  function meetingQualityOf(m) { return state.listas.meetingQuality[String(m.id)] || null; }
  function meetingQualityPillHtml(m) {
    var q = meetingQualityOf(m);
    if (!q || !q.client_verdict || !MEETING_VERDICT_LABELS[q.client_verdict]) return '';
    var title = 'Según el cliente' + (q.client_reason ? ': ' + q.client_reason : '');
    return '<div class="pros-emp" title="' + esc(title) + '"><span class="pill pill-' + MEETING_VERDICT_PILL[q.client_verdict] + '">Cliente: ' + esc(MEETING_VERDICT_LABELS[q.client_verdict]) + '</span></div>';
  }
  function meetingQualitySectionHtml(m) {
    var q = meetingQualityOf(m);
    if (!q) return '';
    var verdict = q.client_verdict && MEETING_VERDICT_LABELS[q.client_verdict];
    return '<div class="pros-research-sec"><div class="pros-lbl" style="margin-bottom:4px">Calidad de la reunión según el cliente</div>' +
      (verdict
        ? '<div><b>' + esc(verdict) + '</b>' + (q.verdict_at ? ' <span class="pros-cellsub">· ' + esc(fmtDay(q.verdict_at)) + '</span>' : '') + '</div>' +
          (q.client_reason ? '<div class="pros-cellsub">' + esc(q.client_reason) + '</div>' : '')
        : '<div class="pros-cellsub">El cliente todavía no la calificó en su portal.</div>') +
      '</div>';
  }
  function loadMeetingQuality(members) {
    var ids = (members || []).filter(function (m) {
      return ['reunion_agendada', 'reunion_tomada', 'no_show'].indexOf(m.contact_status) !== -1;
    }).map(function (m) { return String(m.id); });
    if (!ids.length || !pd().fetchMeetingQuality) { state.listas.meetingQuality = {}; return Promise.resolve(); }
    return Promise.resolve(pd().fetchMeetingQuality(ids))
      .then(function (map) { state.listas.meetingQuality = map || {}; })
      .catch(function () { state.listas.meetingQuality = {}; });
  }

  function fmtDay(iso) {
    var d = new Date(iso);
    if (isNaN(d.getTime())) return '';
    return d.toLocaleDateString((window.i18n ? i18n.locale() : 'es-MX'), { day: 'numeric', month: 'short', year: 'numeric' });
  }
  function extLink(url, label) {
    if (!/^https?:\/\//i.test(String(url || ''))) return esc(label || '');
    return '<a href="' + esc(sUrl(url)) + '" target="_blank" rel="noopener">' + esc(label || url) + '</a>';
  }
  function hostOf(url) {
    try { return new URL(url).hostname.replace(/^www\./, ''); } catch (_) { return url; }
  }

  function employmentSectionHtml(m, emp) {
    var meta = EMPLOYMENT_META[emp.status] || EMPLOYMENT_META.unknown;
    var html = '<div class="pros-research-sec"><div class="pros-research-head" style="margin-bottom:6px">' +
      '<b>¿Sigue en la empresa?</b><span class="pill pill-' + meta.pill + '">' + esc(meta.label) + '</span></div>';
    if (emp.reason) html += '<div>' + esc(emp.reason) + '</div>';
    var listed = [emp.listed_title, emp.listed_company].filter(Boolean).join(' en ');
    var now = [emp.current_title, emp.current_company].filter(Boolean).join(' en ');
    if (now && (emp.status !== 'current' || now !== listed)) {
      html += '<div style="margin-top:6px">' + (listed ? 'Guardado: ' + esc(listed) + '<br>' : '') +
        '<b>Hoy:</b> ' + esc(now) + (emp.since ? ' (desde ' + esc(String(emp.since).slice(0, 7)) + ')' : '') + '</div>';
    }
    var web = emp.web;
    if (web && (web.evidence || web.url)) {
      html += '<div class="pros-cellsub" style="margin-top:6px">Web: ' + esc(web.evidence || '') +
        (web.url ? ' · ' + extLink(web.url, hostOf(web.url)) : '') + '</div>';
    }
    if (emp.status === 'outdated' || emp.status === 'unconfirmed') {
      html += '<div class="pros-cellsub" style="margin-top:6px">' +
        (m.linkedin_url ? 'Revisa ' + extLink(m.linkedin_url, 'su LinkedIn') + ' y, si cambió de empresa, actualízalo con «Editar contacto».' : 'Si cambió de empresa, actualízalo con «Editar contacto».') +
        ' Puedes enrolarlo en una campaña igual; Campañas te lo va a recordar.</div>';
    }
    return html + '</div>';
  }

  function researchResultHtml(m) {
    var r = researchOf(m);
    var html = '';
    if (r.error) html += '<div class="pros-note-red" style="margin-top:0">⚠ ' + esc(r.error) + '</div>';
    if (r.employment) html += employmentSectionHtml(m, r.employment);
    var a = r.angle;
    if (a && (a.headline || a.hook)) {
      var rows = [
        ['Por qué ahora', a.why_now], ['Gancho', a.hook], ['Dolor probable', a.pain],
        ['Qué le resuelves', a.value], ['Prueba a citar', a.proof], ['Evitar', a.avoid],
      ].filter(function (x) { return x[1]; });
      var CH = { email: 'Email', whatsapp: 'WhatsApp', linkedin: 'LinkedIn', llamada: 'Llamada' };
      html += '<div class="pros-research-sec"><div class="pros-lbl" style="margin-bottom:4px">Ángulo sugerido</div>' +
        (a.headline ? '<div class="pros-research-title">' + esc(a.headline) + '</div>' : '') +
        rows.map(function (x) { return '<div><b>' + esc(x[0]) + ':</b> ' + esc(x[1]) + '</div>'; }).join('') +
        (a.questions && a.questions.length ? '<div style="margin-top:4px"><b>Preguntas para la primera conversación:</b><ul>' +
          a.questions.map(function (q) { return '<li>' + esc(q) + '</li>'; }).join('') + '</ul></div>' : '') +
        (a.channel && CH[a.channel] ? '<div style="margin-top:4px"><b>Canal para abrir:</b> ' + esc(CH[a.channel]) + '</div>' : '') +
        '</div>';
    }
    var c = r.company || {};
    if (c.summary || (c.signals && c.signals.length)) {
      html += '<div class="pros-research-sec"><div class="pros-lbl" style="margin-bottom:4px">La empresa</div>' +
        (c.summary ? '<div>' + esc(c.summary) + '</div>' : '') +
        (c.signals && c.signals.length ? '<ul>' + c.signals.map(function (sg) {
          return '<li>' + esc(sg.text) + (sg.url ? ' · ' + extLink(sg.url, hostOf(sg.url)) : '') + '</li>';
        }).join('') + '</ul>' : '') + '</div>';
    }
    if (r.person && r.person.summary) {
      html += '<div class="pros-research-sec"><div class="pros-lbl" style="margin-bottom:4px">La persona</div><div>' + esc(r.person.summary) + '</div></div>';
    }
    if (r.sources && r.sources.length) {
      html += '<div class="pros-cellsub">Fuentes: ' + r.sources.map(function (src) {
        return extLink(src.url, src.title || hostOf(src.url));
      }).join(' · ') + '</div>';
    }
    if (r.generated_at) {
      html += '<div class="pros-cellsub">Investigado el ' + esc(fmtDay(r.generated_at)) +
        (r.notes_used ? ' · usó tus notas' : '') + '. Lo usan los mensajes de campaña y el AI Sales Coach de este lead.</div>';
    }
    return html;
  }

  // ── Columna «Notas» ─────────────────────────────────────────────────────
  // Notas libres del vendedor, o escritas por la IA con todo lo que ya se sabe
  // del lead (investigación, ángulo, empresa y registro público). Lo de la IA va
  // después de un separador: «Generar con IA» solo reemplaza ese bloque y nunca
  // toca lo que el usuario escribió.
  var AI_NOTES_MARK = '── Notas de la IA ──';

  function notesStateText(id) {
    var v = state.listas.notesSaving[String(id)];
    return v === 'saving' ? 'Guardando…' : v === 'error' ? 'No se pudo guardar. Reintenta.' : v === 'saved' ? 'Guardado' : '';
  }

  function hasKnownContext(m) {
    var r = researchOf(m);
    return !!(r.angle || r.person || r.company || memberRegistry(m));
  }

  function notesCellHtml(m, id, open) {
    var running = isResearching(m);
    var known = hasKnownContext(m);
    return '<textarea data-action="research-notes" data-id="' + id + '" maxlength="5000" aria-label="Notas del contacto" placeholder="Escribe una nota o deja que la IA la arme…">' + esc(memberNotes(m)) + '</textarea>' +
      '<div class="pros-notes-actions">' +
        '<button type="button" class="btn btn-ai btn-sm" data-action="notes-ai" data-id="' + id + '"' +
          (known || running ? '' : ' data-credit-cost="lead_research"') + (running ? ' disabled' : '') +
          ' title="' + (known ? 'Arma la nota con la investigación y los datos que ya tiene este contacto' : 'Investiga este contacto y arma la nota (usa créditos)') + '">' +
          (running ? 'Investigando…' : 'Generar con IA') + '</button>' +
        '<button type="button" class="btn btn-ghost btn-sm" data-action="toggle-research" data-id="' + id + '" aria-expanded="' + (open ? 'true' : 'false') + '">' + (open ? 'Ocultar detalle' : 'Ver detalle') + '</button>' +
        // Acceso directo a las fuentes del lead (js/lead-sources.js): viven en el detalle.
        (open ? '' : '<button type="button" class="btn btn-ghost btn-sm" data-action="toggle-research" data-id="' + id + '" title="Enlaces y archivos de este lead o de su empresa para el coach y la investigación">' +
          (Array.isArray(m.sources) && m.sources.length ? 'Fuentes (' + m.sources.length + ')' : 'Agregar fuentes') + '</button>') +
        '<span class="pros-cellsub" data-notes-state="' + id + '">' + esc(notesStateText(id)) + '</span>' +
      '</div>';
  }

  // Texto de la nota a partir de lo que ya hay en la fila; nunca inventa.
  function buildAiNotes(m) {
    var r = researchOf(m), out = [];
    var emp = r.employment;
    if (emp && emp.status && emp.status !== 'unknown') {
      var em = EMPLOYMENT_META[emp.status];
      out.push('Cargo: ' + em.label + (emp.reason ? ' — ' + emp.reason : ''));
    }
    if (r.person && r.person.summary) out.push('Persona: ' + r.person.summary);
    var c = r.company || {};
    if (c.summary) out.push('Empresa: ' + c.summary);
    var reg = memberRegistry(m);
    if (reg) {
      var rb = [reg.legal_name, reg.activity && reg.activity.description, reg.founded_on ? 'desde ' + String(reg.founded_on).slice(0, 4) : '', reg.size && reg.size.label].filter(Boolean);
      if (rb.length) out.push('Registro público: ' + rb.join(' · '));
    }
    if (c.signals && c.signals.length) out.push('Señales: ' + c.signals.slice(0, 3).map(function (sg) { return sg.text; }).filter(Boolean).join('; '));
    var a = r.angle || {};
    [['Por qué ahora', a.why_now], ['Gancho', a.hook], ['Dolor probable', a.pain], ['Qué le resuelves', a.value], ['Prueba a citar', a.proof], ['Evitar', a.avoid]]
      .forEach(function (x) { if (x[1]) out.push(x[0] + ': ' + x[1]); });
    if (a.questions && a.questions.length) out.push('Preguntas: ' + a.questions.slice(0, 3).join(' · '));
    return out.join('\n');
  }

  function mergeAiNotes(existing, ai) {
    var cut = String(existing || '').indexOf(AI_NOTES_MARK);
    var mine = (cut === -1 ? String(existing || '') : String(existing).slice(0, cut)).replace(/\s+$/, '');
    return (mine ? mine + '\n\n' : '') + AI_NOTES_MARK + '\n' + ai;
  }

  function applyAiNotes(id) {
    var st = state.listas;
    var mm = findListMember(id);
    var ai = mm && buildAiNotes(mm);
    if (!ai) return Promise.resolve(false);
    st.notesDraft[String(id)] = mergeAiNotes(memberNotes(mm), ai).slice(0, 5000);
    return saveNotes(String(id)).then(function () { return true; });
  }

  function generateNotes(id) {
    var m = findListMember(id);
    if (!m || isResearching(m)) return Promise.resolve();
    // Ya hay investigación o datos: se arma la nota sin gastar créditos.
    if (hasKnownContext(m)) {
      return applyAiNotes(id).then(function (ok) {
        renderListsRight();
        toast(ok ? 'Nota armada con lo que ya sabemos de este contacto.' : 'Todavía no hay datos para armar la nota.', ok ? 'success' : 'warn');
      }).catch(function () { toast('No se pudo guardar la nota. Reintenta.', 'error'); });
    }
    return runResearch(null, id, { fillNotes: true });
  }

  function researchPanelHtml(m) {
    var id = esc(String(m.id));
    var st = state.listas;
    var running = isResearching(m);
    var r = researchOf(m);
    var right = running
      ? '<div class="pros-research-sec">Investigando la empresa y verificando su cargo actual en Apollo y la web… Suele tardar entre 30 y 90 segundos. Puedes seguir trabajando: el resultado aparece aquí solo.</div>'
      : (r.angle || r.employment || r.error
        ? researchResultHtml(m)
        : '<div class="pros-research-sec">Todavía no hay investigación. La IA revisa si la persona sigue en la empresa (Apollo y su perfil público), investiga la empresa y propone cómo abordarla según tu Contexto, tu análisis de mercado y las señales del Radar.</div>');
    return '<div class="pros-research" data-research-panel="' + id + '">' +
      '<div class="pros-research-col">' +
        meetingQualitySectionHtml(m) +
        registryPanelHtml(m) +
        // Fuentes del lead (js/lead-sources.js): enlaces y material para el coach.
        '<div data-lead-sources="' + id + '"></div>' +
      '</div>' +
      '<div class="pros-research-col">' +
        '<div class="pros-research-head"><span class="pros-lbl">Ángulo e investigación</span>' +
          '<button type="button" class="btn btn-ai btn-sm" data-action="research-run" data-id="' + id + '" data-credit-cost="lead_research"' + (running ? ' disabled' : '') + '>' +
            (running ? 'Investigando…' : (r.angle ? 'Volver a investigar' : 'Investigar con IA')) + '</button></div>' +
        right +
        // Las llamadas del lead con el reporte del AI Sales Coach (js/calls.js).
        '<div data-lead-calls="' + id + '"></div>' +
        // Agente de voz IA (js/voice-agent.js): llamadas a este lead con su resultado.
        '<div data-voice-mount="' + id + '"></div>' +
      '</div>' +
    '</div>';
  }

  // ── Datos de registro de la empresa del lead (company-registry) ────────
  // Enriquecimiento de cuenta: identificador fiscal, actividad, fecha de
  // constitución, socios y estado según el registro público del país
  // (Brasil, México y Colombia en vivo; el resto de Latam desde los archivos
  // importados). Solo se guarda una ficha inequívoca; si hay
  // varias parecidas, el usuario elige.
  function memberRegistry(m) {
    var r = m && m.registry && typeof m.registry === 'object' && m.registry.registry_id ? m.registry : null;
    if (r) return r;
    var s = m && m.snapshot && m.snapshot.registry;
    return s && typeof s === 'object' && s.registry_id ? s : null;
  }

  function registryPanelHtml(m) {
    var id = esc(String(m.id));
    var st = state.listas;
    st.registryCands = st.registryCands || {};
    var busy = st.registryBusy && st.registryBusy[String(m.id)];
    var r = memberRegistry(m);
    var out = '<div class="pros-research-head" style="margin-top:10px"><span class="pros-lbl">Datos de registro</span>' +
      '<button type="button" class="btn btn-ghost btn-sm" data-action="registry-run" data-id="' + id + '"' + (busy ? ' disabled' : '') + '>' +
      (busy ? 'Buscando…' : (r ? 'Actualizar' : 'Buscar en el registro público')) + '</button></div>';
    if (r) {
      var stat = { active: 'Activa', inactive: 'De baja', unknown: 'Estado sin confirmar' }[r.status] || '';
      var rows = [
        r.tax_id ? (r.tax_id_label || 'ID fiscal') + ': ' + r.tax_id : '',
        r.legal_name ? 'Razón social: ' + r.legal_name : '',
        r.activity && (r.activity.code || r.activity.description) ? 'Actividad: ' + [r.activity.code, r.activity.description].filter(Boolean).join(' · ') : '',
        r.founded_on ? (r.founded_label || 'Constitución') + ': ' + fmtDate(r.founded_on) : '',
        stat || r.status_detail ? 'Estado: ' + [stat, r.status_detail].filter(Boolean).join(' · ') : '',
        r.size && r.size.label ? 'Tamaño: ' + r.size.label : '',
      ].filter(Boolean);
      out += '<div class="pros-research-sec">' + rows.map(function (x) { return '<div>' + esc(x) + '</div>'; }).join('');
      if (Array.isArray(r.partners) && r.partners.length) {
        out += '<div style="margin-top:6px">Socios: ' + esc(r.partners.slice(0, 6).map(function (p) { return p.name + (p.role ? ' (' + p.role + ')' : ''); }).join(', ')) + '</div>' +
          '<div class="pros-cellsub">Dato público del registro; úsalo solo para identificar la cuenta (LGPD).</div>';
      }
      out += '<div class="pros-cellsub">Fuente: ' + esc(r.source || r.registry || 'registro público') + (r.fetched_at ? ' · ' + esc(fmtDate(r.fetched_at)) : '') + '</div></div>';
    }
    var c = st.registryCands[String(m.id)];
    if (c) {
      if (c.note) out += '<div class="pros-cellsub">' + esc(c.note) + '</div>';
      (c.candidates || []).forEach(function (x) {
        out += '<button type="button" class="btn btn-ghost btn-sm" style="justify-content:flex-start;text-align:left" data-action="registry-pick" data-id="' + id + '" data-registry="' + esc(x.registry) + '" data-rid="' + esc(x.registry_id) + '">' +
          esc((x.trade_name || x.legal_name || '—') + (x.tax_id ? ' · ' + x.tax_id : '') + (x.address && x.address.city ? ' · ' + x.address.city : '')) + '</button>';
      });
    } else if (!r) {
      out += '<div class="pros-cellsub">Completa el identificador fiscal, la actividad, la fecha de constitución, los socios y el estado de la empresa desde el registro oficial de su país, cuando el país lo publica.</div>';
    }
    return out;
  }

  function runRegistry(id, choice) {
    var st = state.listas;
    st.registryBusy = st.registryBusy || {};
    st.registryCands = st.registryCands || {};
    st.registryBusy[String(id)] = true;
    renderListsRight();
    return Promise.resolve(pd().enrichMemberRegistry(id, choice ? { choice: choice } : {}))
      .then(function (res) {
        res = res || {};
        if (res.match) {
          delete st.registryCands[String(id)];
          var mm = findListMember(id);
          if (mm) mm.registry = res.match;
          toast('Datos de registro guardados.', 'success');
        } else {
          st.registryCands[String(id)] = { note: res.note || 'No encontramos una ficha inequívoca.', candidates: res.candidates || [] };
        }
        if (res.charged && window.credits && typeof window.credits.refresh === 'function') window.credits.refresh();
      })
      .catch(function (e) {
        if (e && e.status === 503) throw new Error((e.detail || 'El registro público no está disponible en el servidor') + '.');
        throw new Error('No se pudo consultar el registro' + (e && e.detail ? ' (' + e.detail + ')' : '') + '.');
      })
      .then(function () {
        delete st.registryBusy[String(id)];
        return reloadMembers({ keepSelection: true });
      }, function (err) {
        delete st.registryBusy[String(id)];
        renderListsRight();
        throw err;
      });
  }

  function setNotesState(id, value) {
    var st = state.listas;
    st.notesSaving[id] = value;
    var el = st.rightEl && st.rightEl.querySelector('[data-notes-state="' + id + '"]');
    if (el) el.textContent = value === 'saving' ? 'Guardando…' : value === 'error' ? 'No se pudo guardar. Reintenta.' : value === 'saved' ? 'Guardado' : '';
  }

  function saveNotes(id) {
    var st = state.listas;
    clearTimeout(st.notesTimers[id]);
    delete st.notesTimers[id];
    var draft = st.notesDraft[id];
    if (draft == null) return Promise.resolve();
    var m = findListMember(id);
    if (m && (m.research_notes || '') === draft) { delete st.notesDraft[id]; return Promise.resolve(); }
    setNotesState(id, 'saving');
    return Promise.resolve(pd().updateMember(id, { research_notes: draft.trim() ? draft : null }))
      .then(function () {
        var mm = findListMember(id);
        if (mm) mm.research_notes = draft.trim() ? draft : null;
        // Si siguió escribiendo mientras se guardaba, el borrador nuevo se queda.
        if (st.notesDraft[id] === draft) delete st.notesDraft[id];
        setNotesState(id, 'saved');
      })
      .catch(function (e) {
        setNotesState(id, 'error');
        throw e;
      });
  }

  function onResearchNotesInput(t) {
    var st = state.listas;
    var id = t.getAttribute('data-id');
    st.notesDraft[id] = t.value || '';
    setNotesState(id, '');
    clearTimeout(st.notesTimers[id]);
    st.notesTimers[id] = setTimeout(function () {
      saveNotes(id).catch(function (e) { console.warn('[prospecting] notas:', e); });
    }, 900);
  }

  function runResearch(btn, id, opts) {
    var st = state.listas;
    var m = findListMember(id);
    if (!m || isResearching(m)) return;
    st.researching.add(String(id));
    renderListsRight();
    // Las notas pendientes se guardan antes: la IA las lee de la fila.
    return saveNotes(String(id)).catch(function () {})
      .then(function () { return pd().researchLead(id); })
      .then(function (res) {
        var mm = findListMember(id);
        if (mm && res && res.research) { mm.research = res.research; mm.research_status = res.research_status || 'ready'; }
        var emp = res && res.research && res.research.employment;
        if (emp && emp.status === 'outdated') toast('Investigación lista. Ojo: probablemente ya no trabaja en ' + (emp.listed_company || 'esa empresa') + '.', 'warn');
        else toast(opts && opts.fillNotes ? 'Investigación lista y nota armada.' : 'Investigación lista.', 'success');
        if (window.credits && typeof window.credits.refresh === 'function') window.credits.refresh();
        return opts && opts.fillNotes ? applyAiNotes(id) : null;
      })
      .catch(function (e) {
        if (e && e.status === 402) throw new Error('No te alcanzan los créditos para investigar este lead. Recarga créditos e intenta de nuevo.');
        if (e && e.status === 409) throw new Error('La investigación de este lead ya está corriendo.');
        if (e && e.status === 503) throw new Error('La investigación todavía no está activada en el servidor (falta aplicar la migración).');
        if (e && e.status === 400 && e.detail) throw new Error(e.detail);
        throw new Error('No se pudo investigar este lead' + (e && e.detail ? ' (' + e.detail + ')' : '') + '. Reintenta.');
      })
      .then(function () {
        st.researching.delete(String(id));
        return reloadMembers({ keepSelection: true });
      }, function (err) {
        st.researching.delete(String(id));
        return reloadMembers({ keepSelection: true }).then(function () { throw err; });
      });
  }

  function renderListsRight() {
    var st = state.listas;
    var host = st.rightEl;
    if (!host) return;
    if (!st.activeListId) {
      host.innerHTML = '<div class="table-card">' +
        emptyHtml(SVG_LIST, 'Selecciona una lista',
          'Elige una lista del panel izquierdo para ver y gestionar sus contactos, o «Todos los contactos» para ver tu CRM completo.') +
        '</div>';
      return;
    }
    var all = isAllList();
    var list = all ? null : findList(st.activeListId);
    var n = st.selected.size;
    var rows = visibleListMembers();
    var html = '';

    if (all) {
      // KPIs reales del CRM (mismos criterios que el dashboard).
      var total = st.members.length;
      var meetings = st.members.filter(function (m) {
        return m.contact_status === 'reunion_agendada' || m.contact_status === 'reunion_tomada';
      }).length;
      var contacted = st.members.filter(function (m) {
        return m.contact_status && m.contact_status !== 'no_contactado';
      }).length;
      html += '<div style="display:grid;grid-template-columns:repeat(auto-fit,minmax(170px,1fr));gap:12px;margin-bottom:16px">' +
        '<div class="chart-card" style="padding:14px"><div style="font-size:11px;font-weight:700;color:var(--text3);text-transform:uppercase;letter-spacing:.5px">Contactos</div><div style="font-size:24px;font-weight:800;margin-top:4px">' + esc(fmtNum(total)) + '</div></div>' +
        '<div class="chart-card" style="padding:14px"><div style="font-size:11px;font-weight:700;color:var(--text3);text-transform:uppercase;letter-spacing:.5px">Contactados</div><div style="font-size:24px;font-weight:800;margin-top:4px">' + esc(fmtNum(contacted)) + '</div></div>' +
        '<div class="chart-card" style="padding:14px"><div style="font-size:11px;font-weight:700;color:var(--text3);text-transform:uppercase;letter-spacing:.5px">Reuniones conseguidas</div><div style="font-size:24px;font-weight:800;margin-top:4px;color:var(--green)">' + esc(fmtNum(meetings)) + '</div></div>' +
        '</div>';
    }

    html += '<div class="table-card">' +
      // Header: título + acción principal en la esquina superior derecha.
      '<div class="table-head" style="gap:12px;flex-wrap:wrap;align-items:flex-start">' +
      '<div><div style="font-weight:600;font-size:13.5px">' + esc(all ? 'Todos los contactos' : ((list && list.name) || 'Lista')) + '</div>' +
      '<div class="pros-cellsub">' + esc(fmtNum(st.members.length)) + ' contactos' + (all ? ' en todas tus listas' : '') + '</div>' +
      waSummaryHtml(st.members) + '</div>' +
      (all
        ? '<button type="button" class="btn btn-primary btn-sm" data-action="enrich-selected" data-credit-cost="enrich_phone" data-credit-muted' + (n ? '' : ' disabled') + '>Enriquecer</button>'
        : '<button type="button" class="btn btn-primary btn-sm" data-action="create-campaign"' + (st.members.length ? '' : ' disabled') + '>' + SVG_CAMPAIGN + ' Crear campaña con esta lista</button>') +
      '</div>' +
      '<div data-enrich-banner>' + enrichBannerHtml() + '</div>';

    if (st.members.length) {
      var nAct = activeListFilters();
      html += '<div class="pros-ct-toolbar" style="padding:12px 18px 0">' +
        '<input type="search" data-action="ct-search" placeholder="Buscar por nombre, empresa, email…" value="' + esc(st.q) + '">' +
        '<label class="pros-ct-toggle" title="Oculta a las personas que también están guardadas en otra de tus listas (por persona de Apollo, email o LinkedIn)">' +
          '<input type="checkbox" data-action="ct-exclude-other"' + (st.cf.otherList ? ' checked' : '') + (st.otherListsLoading ? ' disabled' : '') + '> ' +
          esc(st.otherListsLoading ? 'Revisando otras listas…' : 'Excluir los que ya están en otra lista') + '</label>' +
        (nAct ? '<button type="button" class="btn btn-ghost btn-sm" data-action="ct-clear-filters">Limpiar filtros (' + nAct + ')</button>' : '') +
        '</div>' +
        (nAct ? '<div style="padding:8px 18px 0;font-size:12px;color:var(--text3)">' + esc(fmtNum(rows.length)) + ' de ' + esc(fmtNum(st.members.length)) + ' contactos coinciden con los filtros.</div>' : '');
    }

    // Acciones sobre la selección / la lista.
    html += '<div class="pros-actions" style="padding:10px 18px 14px">' +
      '<span class="pros-selcount" data-sel-count' + (n ? '' : ' hidden') + '>' + esc(fmtNum(n) + (n === 1 ? ' seleccionado' : ' seleccionados')) + '</span>' +
      (all ? '' : '<button type="button" class="btn btn-ghost btn-sm" data-action="enrich-selected" data-credit-cost="enrich_phone" data-credit-muted' + (n ? '' : ' disabled') + '>Enriquecer</button>') +
      (all ? '' : '<button type="button" class="btn btn-ghost btn-sm" data-action="add-manual">' + SVG_USER_PLUS + ' Agregar manualmente</button>') +
      '<button type="button" class="btn btn-ghost btn-sm" data-action="copy-to-list" title="Copia los contactos seleccionados a otra lista (o a una nueva): siguen también en esta"' + (n ? '' : ' disabled') + '>Agregar a otra lista</button>' +
      '<button type="button" class="btn btn-ghost btn-sm" data-action="move-to-list" title="Pasa los contactos seleccionados a otra lista (o a una nueva): dejan de estar en esta, sin duplicarse"' + (n ? '' : ' disabled') + '>Mover a otra lista</button>' +
      (window.Dialer ? '<button type="button" class="btn btn-ghost btn-sm" data-action="power-dial"' + (st.members.length ? '' : ' disabled') + ' title="Llama uno por uno a los seleccionados (o a todos los que ves) y marca el resultado de cada uno">' + SVG_PHONE + ' Llamar ' + (n ? 'a los seleccionados' : 'a la lista') + '</button>' : '') +
      (aiCols() ? aiCols().addButtonHtml() : '') +
      '<button type="button" class="btn btn-ghost btn-sm" data-action="refresh-members">Actualizar</button>' +
      '<button type="button" class="btn btn-ghost btn-sm" data-action="export-csv"' + (st.members.length ? '' : ' disabled') + '>Exportar CSV</button>' +
      '<button type="button" class="btn btn-ghost btn-sm" data-action="delete-members" style="color:var(--red)"' + (n ? '' : ' disabled') + '>Eliminar</button>' +
      '</div>';
    if (aiCols() && st.members.length) html += aiCols().progressHtml() + aiCols().filtersHtml();

    var cols = all ? ['30%', '30%', '35%', '25%', '20%', '30%', '40%', '28%', '18%', '14%'] : ['30%', '30%', '40%', '20%', '30%', '45%', '30%', '25%', '14%'];
    if (st.loadingMembers) {
      html += window.Skeleton
        ? '<div class="pros-scroll-x"><table><tbody>' + window.Skeleton.tableRows(cols, 6) + '</tbody></table></div>'
        : '<div style="padding:24px;text-align:center;font-size:12.5px;color:var(--text3)">Cargando contactos…</div>';
    } else if (st.membersError) {
      html += '<div style="padding:16px"><div class="pros-note-red" style="margin-top:0">⚠ ' + esc(st.membersError) + '</div></div>';
    } else if (!st.members.length) {
      html += all
        ? emptyHtml(SVG_LIST, 'Aún no tienes contactos', 'Busca personas en Buscar y guárdalas en una lista: todas aparecerán aquí, tu CRM de prospección.')
        : emptyHtml(SVG_LIST, 'Lista vacía', 'Agrega prospectos a esta lista desde Buscar.');
    } else {
      var allChecked = rows.length > 0 && rows.every(function (m) { return st.selected.has(String(m.id)); });
      var someChecked = !allChecked && rows.some(function (m) { return st.selected.has(String(m.id)); });
      html += '<div class="pros-scroll-x"><table><thead><tr>' +
        '<th style="width:34px"><input type="checkbox" data-action="mem-check-all" aria-haspopup="true" title="Seleccionar todos, los primeros N o quitar la selección" aria-label="Opciones de selección"' + (allChecked ? ' checked' : '') + (someChecked ? ' data-indeterminate="1"' : '') + '></th>' +
        thFilterHtml('name') + thFilterHtml('title') + thFilterHtml('company') + thFilterHtml('country') + (all ? thFilterHtml('list') : '') + thFilterHtml('status') +
        thFilterHtml('email') + thFilterHtml('phone') + thFilterHtml('linkedin') + '<th>Notas</th>' +
        (aiCols() ? aiCols().headHtml() : '') + '<th></th>' +
        '</tr></thead><tbody>' + (rows.length ? rows.map(listMemberRowHtml).join('') :
          '<tr><td colspan="' + (11 + (all ? 1 : 0) + (aiCols() ? aiCols().headHtml().split('<th').length - 1 : 0)) + '" style="text-align:center;padding:28px 12px;color:var(--text3);font-size:12.5px">Sin resultados: ningún contacto coincide con la búsqueda o los filtros.</td></tr>') +
        '</tbody></table></div>';
      if (all) {
        html += '<div style="padding:10px 18px;font-size:12px;color:var(--text3)">' + esc(fmtNum(rows.length)) + ' de ' + esc(fmtNum(st.members.length)) + ' contactos · El estado se actualiza al instante en todo el sistema (Campañas, dashboard y este CRM leen la misma base).</div>';
      }
    }
    html += '</div>';
    // Un refresco por realtime no debe sacar al usuario de las notas que está escribiendo.
    var active = document.activeElement;
    var keepNotes = active && host.contains(active) && active.getAttribute('data-action') === 'research-notes'
      ? { id: active.getAttribute('data-id'), start: active.selectionStart, end: active.selectionEnd, scroll: active.scrollTop }
      : null;
    host.innerHTML = html;
    var ind = host.querySelector('[data-action="mem-check-all"][data-indeterminate]');
    if (ind) ind.indeterminate = true;
    if (window.Calls) {
      Array.prototype.forEach.call(host.querySelectorAll('[data-lead-calls]'), function (el) {
        window.Calls.renderLeadCalls(el, el.getAttribute('data-lead-calls')).catch(function () {});
      });
    }
    if (window.VoiceAgent) window.VoiceAgent.mountAll(host);
    if (window.LeadSources) {
      window.LeadSources.mountAll(host, {
        find: findListMember,
        // Los demás contactos de la misma empresa en esta lista.
        peers: function (m) {
          var co = String(m.company || '').trim().toLowerCase();
          if (!co) return [];
          return state.listas.members.filter(function (x) {
            return String(x.id) !== String(m.id) && String(x.list_id) === String(m.list_id) && String(x.company || '').trim().toLowerCase() === co;
          });
        },
      });
    }
    if (keepNotes) {
      var again = host.querySelector('textarea[data-action="research-notes"][data-id="' + keepNotes.id + '"]');
      if (again) {
        again.focus();
        try { again.setSelectionRange(keepNotes.start, keepNotes.end); } catch (_) {}
        again.scrollTop = keepNotes.scroll;
      }
    }
  }

  function updateListasToolbar() {
    var host = state.listas.rightEl;
    if (!host) return;
    var n = state.listas.selected.size;
    ['enrich-selected', 'delete-members', 'copy-to-list', 'move-to-list'].forEach(function (a) {
      var btn = host.querySelector('[data-action="' + a + '"]');
      if (btn) btn.disabled = !n;
    });
    var cnt = host.querySelector('[data-sel-count]');
    if (cnt) { cnt.hidden = !n; cnt.textContent = fmtNum(n) + (n === 1 ? ' seleccionado' : ' seleccionados'); }
    var head = host.querySelector('[data-action="mem-check-all"]');
    if (head) {
      var rows = visibleListMembers();
      var sel = rows.filter(function (m) { return state.listas.selected.has(String(m.id)); }).length;
      head.checked = rows.length > 0 && sel === rows.length;
      head.indeterminate = sel > 0 && sel < rows.length;
    }
  }

  // opts.keepSelection: refrescos por realtime no deben borrar lo marcado.
  function reloadMembers(opts) {
    var st = state.listas;
    var keep = !!(opts && opts.keepSelection);
    st.loadingMembers = !keep;
    st.membersError = null;
    if (!keep) st.selected.clear();
    if (!keep) renderListsRight();
    var all = isAllList();
    var listId = st.activeListId;
    if (window.AIColumns) window.AIColumns.setList(all ? null : listId);
    return Promise.resolve()
      .then(function () {
        var learned = window.PhoneLines ? window.PhoneLines.loadLearned().catch(function () { return null; }) : null;
        return Promise.all([all ? pd().fetchAllContacts() : pd().fetchMembers(listId), learned]);
      })
      .then(function (res) {
        var members = res[0];
        if (st.activeListId !== listId) return; // el usuario cambió de lista mientras cargaba
        if (res[1]) st.waLearned = res[1];
        st.members = Array.isArray(members) ? members : [];
        if (st.champions) return loadChampionMarks();
      })
      .then(function () {
        if (keep) {
          var ids = new Set(st.members.map(function (m) { return String(m.id); }));
          Array.from(st.selected).forEach(function (id) { if (!ids.has(id)) st.selected.delete(id); });
        }
        // El veredicto del cliente (portal) llega antes de pintar; si falla, la tabla sale igual.
        return loadMeetingQuality(st.members);
      })
      .catch(function (e) { st.members = []; st.membersError = errMsg(e); })
      .then(function () {
        st.loadingMembers = false;
        // El índice de «otra lista» envejece con cada cambio: se rearma si el filtro está puesto.
        st.otherListsOf = null;
        if (st.cf.otherList) return refreshOtherListsIndex();
        renderListsRight();
      });
  }

  // Índice de en qué listas está cada persona (para «Excluir los que ya están en otra lista»).
  function refreshOtherListsIndex() {
    var st = state.listas;
    st.otherListsLoading = true;
    renderListsRight();
    return Promise.resolve(pd().fetchMembershipIndex())
      .then(function (fn) { st.otherListsOf = fn; })
      .catch(function (e) { st.cf.otherList = false; toast(errMsg(e), 'error'); })
      .then(function () {
        st.otherListsLoading = false;
        var ids = new Set(visibleListMembers().map(function (m) { return String(m.id); }));
        // Lo que el filtro oculta no queda seleccionado (una acción no debe tocar lo que no se ve).
        Array.from(st.selected).forEach(function (id) { if (!ids.has(id)) st.selected.delete(id); });
        renderListsRight();
      });
  }

  // Listas → «Agregar a otra lista» (mode 'copy') / «Mover a otra lista»
  // (mode 'move'). Copiar duplica la fila en la lista destino (los datos ya
  // revelados viajan sin volver a cobrar; el estado del CRM empieza en «No
  // contactado»). Mover cambia la MISMA fila de lista: deja de estar en la de
  // origen y conserva su estado, notas, investigación y campañas.
  function openCopyToListModal(mode) {
    var move = mode === 'move';
    var st = state.listas;
    var members = selectedListMembers();
    if (!members.length) return toast('Selecciona al menos un contacto.', 'warn');
    var currentId = isAllList() ? null : String(st.activeListId);
    var mLbl = 'display:block;font-family:var(--font-mono);font-size:10px;font-weight:600;color:var(--text2);text-transform:uppercase;letter-spacing:.5px;margin-bottom:4px';
    var listBox = h('div', { style: 'display:flex;flex-direction:column;gap:6px;max-height:220px;overflow-y:auto;margin:6px 0 12px' });
    listBox.appendChild(h('div', { style: 'font-size:12px;color:var(--text3)', text: 'Cargando listas…' }));
    var nameInput = h('input', { type: 'text', placeholder: 'Nombre de la nueva lista', style: 'width:100%' });
    var excludeBox = h('input', { type: 'checkbox' });
    var excludeRow = h('label', {
      style: 'display:flex;align-items:flex-start;gap:8px;font-size:13px;color:var(--text);cursor:pointer;margin:12px 0 0;font-family:var(--font-body);font-weight:400;text-transform:none;letter-spacing:0;line-height:1.45',
    }, excludeBox, h('span', { text: move
      ? 'Excluir los que ya están en otra lista (distinta de la suya): esos no se mueven.'
      : 'Excluir los que ya están en otra lista (distinta de la suya): esos no se agregan.' }));
    var prog = progressLine();
    var count = members.length === 1 ? '1 contacto' : fmtNum(members.length) + ' contactos';
    var bodyN = h('div', null,
      h('p', { style: 'font-size:13px;color:var(--text2);margin:0 0 12px', text: (move ? 'Vas a mover ' : 'Vas a agregar ') + count + ' a otra lista.' }),
      h('div', { style: mLbl, text: 'Listas existentes' }),
      listBox,
      h('div', { style: mLbl, text: 'Nueva lista' }),
      nameInput,
      excludeRow,
      h('p', { style: 'font-size:12px;color:var(--text3);margin:10px 0 0;line-height:1.5', text: move
        ? 'Los contactos pasan a la lista destino y dejan de estar en la de origen: no se duplican. Conservan su estado, notas, investigación y campañas. Si alguno ya estaba en la lista destino, se quita de la de origen (salvo que esté en una campaña: ese se queda donde está para no cortar su cadencia).'
        : 'Se copian sus datos (email, teléfono, investigación y notas) sin volver a cobrar créditos. Siguen también en la lista actual y en la nueva empiezan como «No contactado». Los que ya estén en la lista destino se omiten.' }),
      prog.el);
    var api = openModal({
      title: move ? 'Mover a otra lista' : 'Agregar a otra lista',
      bodyNode: bodyN,
      actions: [
        { label: 'Cancelar', className: 'logout-btn logout-btn-cancel' },
        { label: move ? 'Mover' : 'Agregar', className: 'btn btn-primary', onClick: onConfirm },
      ],
    });
    nameInput.addEventListener('input', function () {
      if (nameInput.value.trim()) Array.prototype.forEach.call(listBox.querySelectorAll('input[type=radio]'), function (r) { r.checked = false; });
    });
    loadLists(true).then(function (lists) {
      listBox.innerHTML = '';
      var others = lists.filter(function (l) { return String(l.id) !== currentId; });
      if (!others.length) {
        listBox.appendChild(h('div', { style: 'font-size:12px;color:var(--text3)', text: 'No tienes otras listas: escribe el nombre de una nueva abajo.' }));
        return;
      }
      others.forEach(function (l) {
        var radio = h('input', { type: 'radio', name: 'pros-copy-list', value: String(l.id) });
        radio.addEventListener('change', function () { nameInput.value = ''; });
        listBox.appendChild(h('label', {
          style: 'display:flex;align-items:center;gap:8px;font-size:13px;color:var(--text);cursor:pointer;font-family:var(--font-body);font-weight:400;text-transform:none;letter-spacing:0',
        }, radio, h('span', { text: (l.name || '—') + ' (' + fmtNum(l.member_count || 0) + ')' })));
      });
    }).catch(function (e) {
      listBox.innerHTML = '';
      listBox.appendChild(h('div', { style: 'font-size:12px;color:var(--red)', text: errMsg(e) }));
    });

    function onConfirm() {
      var newName = nameInput.value.trim();
      var checked = listBox.querySelector('input[name="pros-copy-list"]:checked');
      if (!newName && !checked) return toast('Selecciona una lista existente o escribe el nombre de una nueva.', 'warn');
      api.setBusy(true);
      prog.set(move ? 'Moviendo…' : 'Copiando…');
      var excluded = 0;
      return Promise.resolve()
        .then(function () {
          if (!excludeBox.checked) return members;
          return Promise.resolve(pd().fetchMembershipIndex()).then(function (otherListsOf) {
            var keep = members.filter(function (m) { return !otherListsOf(m).size; });
            excluded = members.length - keep.length;
            return keep;
          });
        })
        .then(function (toUse) {
          if (!toUse.length) throw new Error('Todos los contactos seleccionados ya están en otra lista: no hay nada que ' + (move ? 'mover' : 'agregar') + '.');
          return Promise.resolve()
            .then(function () {
              if (newName) return Promise.resolve(pd().createList(newName));
              return loadLists(false).then(function (lists) {
                return lists.find(function (l) { return String(l.id) === checked.value; });
              });
            })
            .then(function (list) {
              if (!list) throw new Error('No se encontró la lista seleccionada.');
              var op = move ? pd().moveMembersToList({ list: list, members: toUse }) : pd().copyMembersToList({ list: list, members: toUse });
              return Promise.resolve(op).then(function (res) { return { list: list, res: res || {} }; });
            });
        })
        .then(function (r) {
          prog.hide();
          state.cache.lists = null;
          refreshBadge();
          var listName = '«' + (r.list.name || 'la lista') + '»';
          var parts = [];
          if (move) {
            var mv = r.res.moved || 0, mg = r.res.merged || 0, ke = r.res.keptEnrolled || 0, al = r.res.alreadyInList || 0;
            parts.push((mv === 1 ? '1 contacto movido' : fmtNum(mv) + ' contactos movidos') + ' a ' + listName);
            if (mg) parts.push(mg === 1 ? '1 ya estaba ahí y se quitó de la lista de origen' : fmtNum(mg) + ' ya estaban ahí y se quitaron de la lista de origen');
            if (ke) parts.push(ke === 1 ? '1 ya estaba ahí pero está en una campaña: se quedó en su lista' : fmtNum(ke) + ' ya estaban ahí pero están en una campaña: se quedaron en su lista');
            if (al) parts.push(al === 1 ? '1 ya era de esa lista' : fmtNum(al) + ' ya eran de esa lista');
          } else {
            var added = r.res.added || 0, skipped = r.res.alreadyInList || 0;
            parts.push((added === 1 ? '1 contacto agregado' : fmtNum(added) + ' contactos agregados') + ' a ' + listName);
            if (skipped) parts.push(skipped === 1 ? '1 ya estaba en la lista' : fmtNum(skipped) + ' ya estaban en la lista');
          }
          if (excluded) parts.push(excluded === 1 ? '1 excluido por estar en otra lista' : fmtNum(excluded) + ' excluidos por estar en otra lista');
          toast(parts.join(' · ') + '.', 'success');
          st.selected.clear();
          api.close();
          return loadLists(true).then(function () {
            renderListsLeft();
            // Al mover, los contactos salen de la lista actual: se relee.
            if (move) return reloadMembers();
            renderListsRight();
          });
        }, function (e) { prog.hide(); api.setBusy(false); throw e; });
    }
  }

  function selectedListMembers() {
    var st = state.listas;
    return st.members.filter(function (m) { return st.selected.has(String(m.id)); });
  }

  function findListMember(id) {
    return state.listas.members.find(function (x) { return String(x.id) === String(id); }) || null;
  }

  // Listas → Campañas: abre el constructor con esta lista preseleccionada.
  // campaigns.newFromList guarda el id pendiente y lo aplica al montar, así
  // que el orden (newFromList → goTab) es seguro aunque Campañas no exista aún.
  function createCampaignFromList() {
    var st = state.listas;
    if (!st.activeListId || isAllList()) return;
    if (!st.members.length) return toast('Esta lista está vacía: agrega contactos antes de crear la campaña.', 'warn');
    var listId = String(st.activeListId);
    if (window.campaigns && typeof window.campaigns.newFromList === 'function') {
      try { window.campaigns.newFromList(listId); } catch (e) { console.warn('[prospecting] newFromList:', e); }
    }
    goTab('campanas');
  }

  function onListasInput(e) {
    var t = e.target;
    if (t.getAttribute && t.getAttribute('data-action') === 'research-notes') return onResearchNotesInput(t);
    if (window.AIColumns && window.AIColumns.handleInput(t)) return;
    var inAct = t.getAttribute && t.getAttribute('data-action');
    if (inAct !== 'ct-search') return;
    var st = state.listas;
    st.q = t.value || '';
    clearTimeout(st.filterTimer);
    st.filterTimer = setTimeout(function () {
      // Re-render solo la tabla conservando el foco del buscador.
      var hadFocus = document.activeElement === t;
      var pos = t.selectionStart;
      renderListsRight();
      if (hadFocus) {
        var again = st.rightEl && st.rightEl.querySelector('[data-action="' + inAct + '"]');
        if (again) {
          again.focus();
          try { again.setSelectionRange(pos, pos); } catch (_) {}
        }
      }
    }, 250);
  }

  function onListasChange(e) {
    var t = e.target;
    var action = t.getAttribute && t.getAttribute('data-action');
    var st = state.listas;
    if (window.AIColumns && window.AIColumns.handleChange(t)) return;
    if (action === 'ct-exclude-other') {
      st.cf.otherList = !!t.checked;
      if (!st.cf.otherList) return renderListsRight();
      return refreshOtherListsIndex();
    }
    if (action === 'mem-check') {
      var id = t.getAttribute('data-id');
      if (t.checked) st.selected.add(id); else st.selected.delete(id);
      updateListasToolbar();
    } else if (action === 'mem-check-all') {
      var on = t.checked;
      visibleListMembers().forEach(function (m) {
        if (on) st.selected.add(String(m.id)); else st.selected.delete(String(m.id));
      });
      renderListsRight();
    } else if (action === 'ct-status') {
      var mid = t.getAttribute('data-id');
      var m = findListMember(mid);
      if (!m) return;
      var next = t.value;
      var prev = m.contact_status || 'no_contactado';
      if (next === prev) return;
      m.contact_status = next; // optimista; se revierte si falla
      t.className = 'pros-status-sel pros-status-' + next;
      return Promise.resolve(pd().setContactStatus(mid, next))
        .then(function () {
          toast('Estado actualizado a «' + statusMeta(next).label + '».', 'success');
          renderListsRight();
        })
        .catch(function (err) {
          m.contact_status = prev;
          renderListsRight();
          throw err;
        });
    }
  }

  function onListasClick(e) {
    var btn = e.target.closest ? e.target.closest('[data-action]') : null;
    if (!btn) return;
    var action = btn.getAttribute('data-action');
    var st = state.listas;
    if (window.AIColumns && window.AIColumns.handleClick(btn)) return;
    if (action === 'mem-check-all') {
      // La casilla no se marca sola: abre el menú (todos / primeros N / quitar).
      e.preventDefault();
      return openSelectPop(btn);
    }
    if (action === 'create-list') {
      var input = document.getElementById('pros-newlist-name');
      var name = input ? input.value.trim() : '';
      if (!name) return toast('Escribe un nombre para la lista.', 'warn');
      var restore = btnLoading(btn, '⏳ Creando…');
      return Promise.resolve()
        .then(function () { return pd().createList(name); })
        .then(function (list) {
          state.cache.lists = null;
          return loadLists(false).then(function () {
            st.activeListId = (list && list.id != null) ? String(list.id) : null;
            toast('Lista «' + name + '» creada.', 'success');
            refreshBadge();
            renderListsLeft();
            if (st.activeListId) return reloadMembers();
            renderListsRight();
          });
        })
        .then(function () { restore(); }, function (e) { restore(); throw e; });
    }
    if (action === 'import-legacy') {
      var restoreImp = btnLoading(btn, '⏳ Importando…');
      return Promise.resolve()
        .then(function () { return pd().importLegacyLists({}); })
        .then(function (res) {
          state.cache.lists = null;
          refreshBadge();
          toast(fmtNum((res && res.lists) || 0) + ' listas y ' + fmtNum((res && res.members) || 0) + ' contactos importados.', 'success');
          return initListasTab();
        })
        .then(function () { restoreImp(); }, function (e) { restoreImp(); throw e; });
    }
    if (action === 'col-filter') return openColPop(btn, btn.getAttribute('data-col'));
    if (action === 'ct-clear-filters') {
      st.q = ''; st.cf = emptyColFilters(); closeColPop();
      return renderListsRight();
    }
    if (action === 'rename-list') return openRenameListModal(btn.getAttribute('data-id'));
    if (action === 'delete-list') return openDeleteListModal(btn.getAttribute('data-id'));
    if (action === 'select-list') {
      st.activeListId = btn.getAttribute('data-id');
      st.selected.clear();
      st.q = ''; st.cf = emptyColFilters(); closeColPop();
      renderListsLeft();
      return reloadMembers();
    }
    if (action === 'toggle-research') {
      var rid = String(btn.getAttribute('data-id'));
      if (st.researchOpen.has(rid)) {
        st.researchOpen.delete(rid);
        if (st.notesDraft[rid] != null) saveNotes(rid).catch(function (e) { console.warn('[prospecting] notas:', e); });
      } else st.researchOpen.add(rid);
      renderListsRight();
      return;
    }
    if (action === 'notes-ai') return generateNotes(btn.getAttribute('data-id'));
    if (action === 'research-run') return runResearch(btn, btn.getAttribute('data-id'));
    if (action === 'call-member') {
      var cm = findListMember(btn.getAttribute('data-id'));
      if (cm && window.Dialer) window.Dialer.call(cm, { onDone: function () { reloadMembers({ keepSelection: true }); } });
      return;
    }
    if (action === 'compose-member') {
      return composeMember(findListMember(btn.getAttribute('data-id')), btn.getAttribute('data-channel'));
    }
    if (action === 'linkedin-menu') {
      var lm = findListMember(btn.getAttribute('data-id'));
      if (liMenu && liMenu.btn === btn) return closeLiMenu();
      if (lm) { openLiMenu(btn, lm); liMenu.btn = btn; }
      return;
    }
    if (action === 'power-dial') {
      if (!window.Dialer) return;
      var pdRows = st.selected.size ? selectedListMembers() : visibleListMembers();
      var lst = isAllList() ? null : findList(st.activeListId);
      window.Dialer.power(pdRows.map(function (m) { return { member: m, opts: {} }; }), { title: lst ? lst.name : 'Todos los contactos' });
      return;
    }
    if (action === 'toggle-champion') return toggleChampion(String(btn.getAttribute('data-id')));
    if (action === 'registry-run') return runRegistry(btn.getAttribute('data-id'));
    if (action === 'registry-pick') return runRegistry(btn.getAttribute('data-id'), { registry: btn.getAttribute('data-registry'), registry_id: btn.getAttribute('data-rid') });
    if (action === 'create-campaign') return createCampaignFromList();
    if (action === 'add-manual') return openAddManualModal();
    if (action === 'enrich-selected') return openEnrichModal();
    if (action === 'copy-to-list') return openCopyToListModal('copy');
    if (action === 'move-to-list') return openCopyToListModal('move');
    if (action === 'refresh-members') {
      // Refetch lists too (member counts) — phones arrive asynchronously.
      return loadLists(true)
        .catch(function () {})
        .then(function () { renderListsLeft(); return reloadMembers(); });
    }
    if (action === 'export-csv') return exportListCsv();
    if (action === 'wa-reach-reset') {
      // Olvida el «sin WhatsApp» aprendido de ese número: la próxima campaña lo intenta.
      var key = btn.getAttribute('data-key');
      return window.supabaseClient.from('whatsapp_reachability').delete().eq('phone_key', key)
        .then(function (r) {
          if (r.error) throw new Error('No se pudo reiniciar el número: ' + r.error.message);
          if (st.waLearned) st.waLearned.delete(key);
          toast('Listo: las campañas vuelven a intentar este WhatsApp.', 'success');
          renderListsRight();
        });
    }
    if (action === 'delete-members') return openDeleteMembersModal();
    if (action === 'delete-member') {
      var mDel = findListMember(btn.getAttribute('data-id'));
      if (!mDel) return;
      return openDeleteContactoModal(mDel);
    }
    if (action === 'edit-member') {
      var mem = findListMember(btn.getAttribute('data-id'));
      if (!mem) return;
      return openEditContactModal(mem, function (patch) {
        Object.assign(mem, patch);
        renderListsRight();
      });
    }
  }

  function openDeleteListModal(listId) {
    var list = findList(listId);
    if (!list) return;
    confirmModal({
      title: 'Eliminar lista',
      message: 'Se eliminarán la lista «' + (list.name || '') + '» y sus ' + fmtNum(list.member_count || 0) +
        ' contactos. Los contactos ya creados en Apollo no se borran.',
      confirmLabel: 'Eliminar',
      danger: true,
      onConfirm: function () {
        return Promise.resolve(pd().deleteList(list.id)).then(function () {
          state.cache.lists = null;
          if (String(state.listas.activeListId) === String(list.id)) {
            state.listas.activeListId = null;
            state.listas.members = [];
            state.listas.selected.clear();
          }
          return loadLists(false).catch(function () {}).then(function () {
            refreshBadge();
            renderListsLeft();
            renderListsRight();
            toast('Lista eliminada.', 'success');
          });
        });
      },
    });
  }

  function openRenameListModal(listId) {
    var list = findList(listId);
    if (!list) return;
    var nameInput = h('input', { type: 'text', class: 'form-input', value: list.name || '' });
    var api = openModal({
      title: 'Renombrar lista',
      width: 360,
      bodyNode: h('div', null,
        h('label', { style: 'display:block;font-size:12.5px;color:var(--text2);margin-bottom:8px;font-weight:600', text: 'Nuevo nombre' }),
        nameInput),
      actions: [
        { label: 'Cancelar', className: 'logout-btn logout-btn-cancel' },
        { label: 'Renombrar', className: 'btn btn-primary', onClick: onConfirm },
      ],
    });
    nameInput.focus();
    nameInput.select();
    function onConfirm() {
      var newName = nameInput.value.trim();
      if (!newName) return toast('Escribe un nombre para la lista.', 'warn');
      if (newName === list.name) return api.close();
      api.setBusy(true);
      return Promise.resolve(pd().renameList(list.id, newName))
        .then(function () {
          state.cache.lists = null;
          return loadLists(false);
        })
        .then(function () {
          refreshBadge();
          renderListsLeft();
          toast('Lista renombrada a «' + newName + '».', 'success');
          api.close();
        })
        .catch(function (e) {
          api.setBusy(false);
          toast(errMsg(e), 'error');
        });
    }
  }

  // ── "Agregar manualmente" modal ─────────────────────────────────────────
  function openAddManualModal() {
    var st = state.listas;
    var list = findList(st.activeListId);
    if (!list) return toast('Selecciona una lista primero.', 'warn');

    var liUrl = h('input', { type: 'url', placeholder: 'https://linkedin.com/in/…' });
    var liBtn = h('button', { type: 'button', class: 'btn btn-ghost btn-sm', text: 'Autocompletar con Apollo' });
    var firstName = h('input', { type: 'text', placeholder: 'Nombre' });
    var lastName = h('input', { type: 'text', placeholder: 'Apellido' });
    var codeSel = h('select', { class: 'pros-phone-code' });
    codeSel.appendChild(h('option', { value: '', text: 'Código' }));
    PHONE_COUNTRY_CODES.forEach(function (c) {
      codeSel.appendChild(h('option', { value: c.code, text: c.label }));
    });
    var phoneInput = h('input', { type: 'tel', placeholder: 'Celular' });
    var countryInput = h('input', { type: 'text', placeholder: 'País' });
    var roleInput = h('input', { type: 'text', placeholder: 'Rol / cargo' });
    var companyInput = h('input', { type: 'text', placeholder: 'Empresa (se completa sola si la dejas vacía)' });
    var emailInput = h('input', { type: 'email', placeholder: 'correo@empresa.com' });
    var prog = progressLine();

    var bodyN = h('div', { class: 'pros-manual-form' },
      h('div', null,
        h('div', { class: 'pros-lbl', style: 'margin-bottom:6px', text: 'LinkedIn' }),
        h('div', { class: 'pros-manual-linkedin' }, liUrl, liBtn),
        h('div', { class: 'pros-hint', style: 'margin-top:4px', text: 'Pega la URL del perfil y presiona «Autocompletar» para traer los datos desde Apollo (usa 1 crédito si encuentra el perfil).' })),
      h('div', { class: 'pros-manual-row' }, firstName, lastName),
      h('div', { class: 'pros-manual-row' }, codeSel, phoneInput),
      h('div', { class: 'pros-manual-row' }, countryInput, roleInput),
      companyInput,
      emailInput,
      h('div', { class: 'pros-hint', text: 'Si no escribes la empresa, la buscamos automáticamente en Apollo con el email, LinkedIn o nombre del contacto al guardarlo.' }),
      prog.el);

    var api = openModal({
      title: 'Agregar contacto manualmente',
      width: 440,
      bodyNode: bodyN,
      actions: [
        { label: 'Cancelar', className: 'logout-btn logout-btn-cancel' },
        { label: 'Agregar', className: 'btn btn-primary', onClick: onConfirm },
      ],
    });

    liBtn.addEventListener('click', guarded(function () {
      var url = liUrl.value.trim();
      if (!url) return toast('Pega una URL de LinkedIn primero.', 'warn');
      var restore = btnLoading(liBtn, '⏳ Buscando…');
      return Promise.resolve(pd().matchByLinkedinUrl(url))
        .then(function (match) {
          if (!match) {
            toast('No encontramos ese perfil en Apollo. Completa los datos manualmente.', 'warn');
            return;
          }
          if (match.first_name) firstName.value = match.first_name;
          if (match.last_name) lastName.value = match.last_name;
          if (match.title) roleInput.value = match.title;
          if (match.company) companyInput.value = match.company;
          if (match.email) emailInput.value = match.email;
          if (match.country) countryInput.value = match.country;
          if (match.phone) phoneInput.value = match.phone;
          if (match.linkedin_url) liUrl.value = match.linkedin_url;
          toast('Datos completados desde Apollo.', 'success');
        })
        .then(function () { restore(); }, function (e) { restore(); throw e; });
    }));

    function onConfirm() {
      var code = codeSel.value.trim();
      var celular = digitsOnly(phoneInput.value);
      var phone = celular ? (code + celular) : '';
      var contact = {
        first_name: firstName.value.trim(),
        last_name: lastName.value.trim(),
        title: roleInput.value.trim(),
        company: companyInput.value.trim(),
        email: emailInput.value.trim(),
        country: countryInput.value.trim(),
        phone: phone,
        linkedin_url: liUrl.value.trim(),
      };
      api.setBusy(true);
      prog.set(contact.company ? 'Guardando…' : 'Buscando la empresa en Apollo y guardando…');
      return Promise.resolve(pd().addManualMember({ list: list, contact: contact }))
        .then(function () {
          prog.hide();
          state.cache.lists = null;
          return loadLists(true).catch(function () {}).then(function () {
            refreshBadge();
            renderListsLeft();
            return reloadMembers();
          });
        })
        .then(function () {
          toast('Contacto agregado a «' + (list.name || '') + '».', 'success');
          api.close();
        })
        .catch(function (e) {
          prog.hide();
          api.setBusy(false);
          toast(errMsg(e), 'error');
        });
    }
  }

  // ── "Editar contacto" modal — reutilizable desde Listas, Contactos y el
  // panel de detalle del Inbox de WhatsApp. Recibe la fila completa de
  // prospect_list_members y, al guardar, actualiza esos mismos campos vía
  // pd().updateMember (el mismo primitivo que ya usa el estado CRM).
  function openEditContactModal(member, onSaved) {
    if (!member || member.id == null) return;
    var firstName = h('input', { type: 'text', placeholder: 'Nombre', value: member.first_name || '' });
    var lastName = h('input', { type: 'text', placeholder: 'Apellido', value: member.last_name || '' });
    var roleInput = h('input', { type: 'text', placeholder: 'Cargo', value: member.title || '' });
    var companyInput = h('input', { type: 'text', placeholder: 'Empresa', value: member.company || '' });
    var companyDomainInput = h('input', { type: 'text', placeholder: 'Dominio (ej: empresa.com)', value: member.company_domain || '' });
    var emailInput = h('input', { type: 'email', placeholder: 'correo@empresa.com', value: member.email || '' });
    var phoneInput = h('input', { type: 'tel', placeholder: 'Celular (con código de país)', value: member.phone || '' });
    var liUrl = h('input', { type: 'url', placeholder: 'https://linkedin.com/in/…', value: member.linkedin_url || '' });
    var cityInput = h('input', { type: 'text', placeholder: 'Ciudad', value: member.city || '' });
    var stateInput = h('input', { type: 'text', placeholder: 'Estado / provincia', value: member.state || '' });
    var countryInput = h('input', { type: 'text', placeholder: 'País', value: member.country || '' });

    var bodyN = h('div', { class: 'pros-manual-form' },
      h('div', { class: 'pros-manual-row' }, firstName, lastName),
      roleInput,
      h('div', { class: 'pros-manual-row' }, companyInput, companyDomainInput),
      emailInput,
      phoneInput,
      liUrl,
      h('div', { class: 'pros-manual-row' }, cityInput, stateInput),
      countryInput);

    var api = openModal({
      title: 'Editar contacto',
      width: 440,
      bodyNode: bodyN,
      actions: [
        { label: 'Cancelar', className: 'logout-btn logout-btn-cancel' },
        { label: 'Guardar', className: 'btn btn-primary', onClick: onConfirm },
      ],
    });
    firstName.focus();

    function onConfirm() {
      var fn = firstName.value.trim();
      var ln = lastName.value.trim();
      if (!fn && !ln && !emailInput.value.trim()) {
        return toast('Escribe al menos un nombre o un correo.', 'warn');
      }
      var patch = {
        first_name: fn || null,
        last_name: ln || null,
        name: [fn, ln].filter(Boolean).join(' ') || null,
        title: roleInput.value.trim() || null,
        company: companyInput.value.trim() || null,
        company_domain: companyDomainInput.value.trim() || null,
        email: emailInput.value.trim() || null,
        phone: phoneInput.value.trim() || null,
        linkedin_url: liUrl.value.trim() || null,
        city: cityInput.value.trim() || null,
        state: stateInput.value.trim() || null,
        country: countryInput.value.trim() || null,
      };
      api.setBusy(true);
      return Promise.resolve(pd().updateMember(member.id, patch))
        .then(function () {
          toast('Contacto actualizado.', 'success');
          api.close();
          if (typeof onSaved === 'function') onSaved(patch);
        })
        .catch(function (e) {
          api.setBusy(false);
          toast(errMsg(e), 'error');
        });
    }
  }

  // Texto de la cascada vigente: "Si Apollo no lo encuentra: Prospeo →
  // FullEnrich (3 créditos por email y 20 por teléfono, solo si lo encuentra)".
  function cascadeText(cfg) {
    if (!cfg) return '';
    var labels = cfg.labels || {};
    var name = function (id) { return labels[id] || sourceLabel(id); };
    var em = (cfg.email || []).filter(function (id) { return id !== 'apollo'; }).map(name);
    var ph = (cfg.phone || []).filter(function (id) { return id !== 'apollo'; }).map(name);
    var costs = cfg.costs || {};
    var out = [];
    if (em.length || ph.length) {
      var same = em.join() === ph.join();
      out.push('Si Apollo no lo encuentra, se busca en cascada' +
        (same ? ' con ' + em.join(' → ') : (em.length ? ' — email: ' + em.join(' → ') : '') + (ph.length ? (em.length ? '; teléfono: ' : ' — teléfono: ') + ph.join(' → ') : '')) +
        '. Se cobra solo lo que se encuentra' +
        (em.length && costs.email ? ': ' + costs.email + ' créditos por email' : '') +
        (ph.length && costs.phone ? (em.length && costs.email ? ' y ' : ': ') + costs.phone + ' por teléfono' : '') +
        ', también con tu propio Apollo.');
    }
    if (cfg.verifier) out.push('Los emails sin verificar se revisan con ' + name(cfg.verifier) + ' y los inválidos se descartan.');
    return out.join(' ');
  }

  // ── Apollo antes de enriquecer (2026-12-09, pedido del dueño) ────────────
  // Toda cuenta enriquece con los datos integrados (la key de Apollo de
  // Predictable) o con su propio Apollo. Si ninguno sirve, «Enriquecer» se
  // frena ANTES de encolar con un aviso que no se puede pasar por alto.
  function platformApolloDown() {
    return !apollo.connected && !!apollo.platform && apollo.platform.ok === false;
  }
  // Promesa de true si se puede enriquecer. Ante la duda (no se pudo leer el
  // estado, o Apollo no respondió la prueba) no se bloquea: el servidor
  // vuelve a decirlo si falla (apollo_down).
  function ensureApolloReady() {
    return checkApollo(false).then(function () {
      if (!platformApolloDown()) return true;
      openApolloDownModal('unavailable');
      return false;
    }, function () { return true; });
  }
  function openApolloDownModal(kind) {
    var own = kind === 'own_rejected';
    var api = openModal({
      title: own ? 'Apollo rechazó tu API key' : 'Apollo no está disponible',
      bodyNode: h('div', null,
        h('p', {
          style: 'font-size:13px;color:var(--text2);margin:0 0 10px;line-height:1.55',
          text: own
            ? 'Tu cuenta de Apollo conectada ya no acepta la API key, así que no se puede enriquecer. Vuelve a conectarla para seguir.'
            : 'Los datos integrados de Predictable (la conexión de Apollo que trae toda cuenta) no responden, así que no se puede enriquecer ni buscar personas en este momento. No se cobró ningún crédito.',
        }),
        own ? null : h('p', {
          style: 'font-size:13px;color:var(--text2);margin:0;line-height:1.55',
          text: 'Para seguir ahora, conecta tu propio Apollo (usa tus créditos de Apollo). Si no tienes, avisa al equipo de Predictable: es un problema de la plataforma, no de tu cuenta.',
        })),
      actions: [
        { label: 'Cerrar', className: 'logout-btn logout-btn-cancel' },
        {
          label: own ? 'Cambiar API key' : 'Conectar Apollo',
          className: 'btn btn-primary',
          onClick: function () {
            api.close();
            if (!window.campaigns || typeof window.campaigns.connectApollo !== 'function') return toast('El módulo de canales no está cargado. Recarga la página.', 'warn');
            return window.campaigns.connectApollo(own ? 'have' : undefined);
          },
        },
      ],
    });
    renderApolloBar();
    return api;
  }

  function openEnrichModal() {
    var picked = selectedListMembers();
    if (!picked.length) return toast('Selecciona al menos un contacto.', 'warn');
    return ensureApolloReady().then(function (ok) { if (ok) openEnrichModalReady(picked); });
  }

  function openEnrichModalReady(picked) {
    // Teléfono: los que ya tienen uno (o lo están buscando) no se vuelven a
    // cobrar. Email: solo los que no tienen y ya tienen teléfono (los demás
    // reciben el email en la misma búsqueda del teléfono).
    var sel = picked.filter(function (m) { return !m.phone && m.phone_status !== 'pending' && !m.enrich_requested_at; });
    var emailSel = picked.filter(function (m) {
      return sel.indexOf(m) === -1 && !(m.email && !isMaskedEmail(m.email)) && !m.enrich_requested_at && m.email_status !== 'pending';
    });
    var skipped = picked.length - sel.length - emailSel.length;
    if (!sel.length && !emailSel.length) return toast('Los contactos seleccionados ya tienen teléfono y email, o se están buscando.', 'info');
    var parts = [];
    if (sel.length) parts.push('el teléfono de ' + fmtNum(sel.length) + ' contacto' + (sel.length === 1 ? '' : 's') + ' (y su email si falta)');
    if (emailSel.length) parts.push(emailSel.length === 1 ? 'el email de 1 contacto que ya tiene teléfono' : 'el email de ' + fmtNum(emailSel.length) + ' contactos que ya tienen teléfono');
    var cascadeP = h('p', { style: 'font-size:12.5px;color:var(--text2);margin:0 0 12px;line-height:1.55;display:none' });
    var bodyN = h('div', null,
      h('p', {
        style: 'font-size:13px;color:var(--text2);margin:0 0 12px;line-height:1.55',
        text: 'Se buscará ' + parts.join(' y ') +
          (skipped ? ' (' + fmtNum(skipped) + ' ya tenían los datos o se están buscando y se omiten)' : '') +
          ' vía Apollo. Costo en Apollo: 8 créditos por teléfono y 2 por email, solo cuando Apollo lo encuentra (con tu propia cuenta de Apollo conectada no gastas créditos de predictable.ai). ' +
          'Corre en segundo plano — puedes seguir usando la app; los resultados aparecen solos en la tabla.',
      }),
      cascadeP);
    Promise.resolve(pd().fetchEnrichProviders && pd().fetchEnrichProviders()).then(function (cfg) {
      var t = cascadeText(cfg);
      if (t) { cascadeP.textContent = t; cascadeP.style.display = ''; }
    }).catch(function () {});
    var api = openModal({
      title: 'Enriquecer contactos',
      bodyNode: bodyN,
      actions: [
        { label: 'Cancelar', className: 'logout-btn logout-btn-cancel' },
        {
          label: 'Enriquecer',
          className: 'btn btn-primary',
          onClick: function () {
            var members = sel.concat(emailSel);
            var targetListId = state.listas.activeListId;
            // No bloquea el modal: el enriquecimiento sigue en segundo plano
            // (mismo espíritu que los teléfonos, que ya llegan async vía
            // apollo-webhook) — cerrar de inmediato evita que tardar en
            // enriquecer a todos malogre la experiencia.
            api.close();
            toast('Enriqueciendo ' + fmtNum(members.length) + ' contacto' + (members.length === 1 ? '' : 's') + ' en segundo plano…', 'info');
            var counts = {};
            members.forEach(function (m) {
              var k = String(m.list_id);
              counts[k] = (counts[k] || 0) + 1;
              state.listas.enrichingIds.add(String(m.id));
            });
            var job = enrichJobCreate(counts);
            job.ids = members.map(function (m) { return m.id; });
            if (state.listas.rightEl) renderListsRight();
            // La cola del servidor se escribe al empezar: leerla para que la
            // barra arranque aunque el realtime tarde.
            setTimeout(function () { refreshEnrichQueue(); }, 1500);
            Promise.resolve()
              .then(function () {
                var onProgress = function (p) { enrichJobProgress(job, p); };
                var phones = sel.length ? pd().enrichMembers({ members: sel, revealPhones: true, onProgress: onProgress }) : Promise.resolve(null);
                return phones.then(function (a) {
                  if (!emailSel.length) return a;
                  return pd().enrichMembers({ members: emailSel, revealPhones: false, onProgress: onProgress }).then(function (b) {
                    if (!a) return b;
                    return Object.assign({}, a, {
                      server: a.server && b.server,
                      updated: (a.updated || 0) + (b.updated || 0),
                      phonePending: (a.phonePending || 0) + (b.phonePending || 0),
                      failed: (a.failed || []).concat(b.failed || []),
                      apollo_down: a.apollo_down || b.apollo_down || null,
                    });
                  });
                });
              })
              .then(function (res) {
                res = res || {};
                var failed = res.failed || [];
                if (res.apollo_down) {
                  // El servidor no pudo hablar con Apollo: se avisa en grande y se relee el estado.
                  checkApollo(true, true).then(renderApolloBar, function () {});
                  openApolloDownModal(res.apollo_down);
                  return;
                }
                // En el servidor el aviso de fin lo da la cola (settleEnrichBaselines).
                if (res.server) {
                  if (failed.length) toast(fmtNum(failed.length) + ' contacto' + (failed.length === 1 ? '' : 's') + ' sin datos suficientes para buscar en Apollo.', 'warn');
                  return;
                }
                toast(
                  fmtNum(res.updated || 0) + ' contactos actualizados' +
                  (res.phonePending ? ' · ' + fmtNum(res.phonePending) + ' teléfonos pendientes' : '') +
                  (failed.length ? ' · ' + fmtNum(failed.length) + ' fallaron' : ''),
                  failed.length ? 'warn' : 'success'
                );
                if (state.listas.activeListId && state.listas.activeListId === targetListId) reloadMembers();
              })
              .catch(function (e) { toast(errMsg(e), 'error'); })
              .then(function () {
                // Incluye a los que el data layer descartó sin llamar a Apollo.
                members.forEach(function (m) { state.listas.enrichingIds.delete(String(m.id)); });
                enrichJobFinish(job);
              });
          },
        },
      ],
    });
  }

  function openDeleteMembersModal() {
    var sel = selectedListMembers();
    if (!sel.length) return toast('Selecciona al menos un contacto.', 'warn');
    confirmModal({
      title: 'Eliminar contactos',
      message: 'Se eliminarán ' + fmtNum(sel.length) + ' contactos de ' + (isAllList() ? 'sus listas' : 'esta lista') + '. Los contactos ya creados en Apollo no se borran.',
      confirmLabel: 'Eliminar',
      danger: true,
      onConfirm: function () {
        var ids = sel.map(function (m) { return m.id; });
        return Promise.resolve(pd().deleteMembers(ids)).then(function () {
          state.cache.lists = null;
          return loadLists(false).catch(function () {}).then(function () {
            renderListsLeft();
            toast(fmtNum(sel.length) + ' contactos eliminados.', 'success');
            return reloadMembers();
          });
        });
      },
    });
  }

  function openDeleteContactoModal(contacto) {
    if (!contacto) return;
    var name = contacto.name || ((contacto.first_name || '') + ' ' + (contacto.last_name || '')).trim() || 'Contacto sin nombre';
    var list = isAllList() ? null : findList(state.listas.activeListId);
    var listName = contacto.list_name || (list && list.name) || 'sin lista';
    confirmModal({
      title: 'Eliminar contacto',
      message: 'Se eliminará el contacto «' + name + '» de «' + listName + '». El contacto ya creado en Apollo no se borra.',
      confirmLabel: 'Eliminar',
      danger: true,
      onConfirm: function () {
        return Promise.resolve(pd().deleteMembers([contacto.id])).then(function () {
          state.cache.lists = null;
          return loadLists(false).catch(function () {}).then(function () {
            renderListsLeft();
            toast('Contacto eliminado.', 'success');
            return reloadMembers();
          });
        });
      },
    });
  }

  function exportListCsv() {
    var st = state.listas;
    var list = isAllList() ? { name: 'todos-los-contactos' } : findList(st.activeListId);
    var rows = st.selected.size ? selectedListMembers() : visibleListMembers();
    if (!rows.length) return toast('No hay contactos para exportar.', 'warn');
    var cols = isAllList()
      ? ['name', 'title', 'company', 'list_name', 'contact_status', 'email', 'phone', 'linkedin_url']
      : ['name', 'title', 'company', 'contact_status', 'email', 'phone', 'linkedin_url'];
    // Columnas IA: respuesta, evidencia y fuente de cada una.
    var extra = aiCols() ? aiCols().csvColumns() : [];
    var lines = [cols.concat(extra.map(function (x) { return csvCell(x.header); })).join(',')];
    rows.forEach(function (m) {
      lines.push(cols.map(function (c) { return csvCell(m[c]); })
        .concat(extra.map(function (x) { return csvCell(x.get(m)); })).join(','));
    });
    var blob = new Blob(['\uFEFF' + lines.join('\r\n')], { type: 'text/csv;charset=utf-8' });
    var url = URL.createObjectURL(blob);
    var a = document.createElement('a');
    a.href = url;
    a.download = 'lista-' + slugFile(list && list.name) + '-' + new Date().toISOString().slice(0, 10) + '.csv';
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(function () { URL.revokeObjectURL(url); }, 2000);
    toast('CSV exportado (' + fmtNum(rows.length) + ' contactos).', 'success');
  }

  // ── Enriquecimiento en curso ────────────────────────────────────────────
  // Mientras una lista se enriquece, el frente la marca como pendiente
  // (píldora en su tarjeta + banner con barra en la tabla), pero cada
  // contacto que ya terminó aparece con su resultado en el momento: el
  // enriquecimiento escribe fila por fila y la tabla se refresca con cada
  // avance (onProgress) y con cada UPDATE que llega por realtime.
  function enrichJobCreate(counts) {
    var job = { lists: {} };
    Object.keys(counts || {}).forEach(function (k) { job.lists[k] = { done: 0, total: counts[k] }; });
    state.listas.enrichJobs.push(job);
    paintEnrich();
    return job;
  }

  // Un avance del data layer: {listId, total, personId|memberId}. Los avances
  // sin id (inicio de cada lote) solo abren la entrada de la lista.
  function enrichJobProgress(job, p) {
    if (p && p.phase === 'queued') {
      // Lo tomó la cola del servidor: el conteo local sobra (la barra la
      // lleva la cola en la base) y las filas se pintan desde enrich_requested_at.
      (job.ids || []).forEach(function (id) { state.listas.enrichingIds.delete(String(id)); });
      state.listas.enrichJobs = state.listas.enrichJobs.filter(function (j) { return j !== job; });
      refreshEnrichQueue();
      return;
    }
    if (!p || p.phase !== 'enriching' || p.listId == null) return;
    var key = String(p.listId);
    var e = job.lists[key];
    if (!e) e = job.lists[key] = { done: 0, total: p.total || 0 };
    if (p.memberId != null) state.listas.enrichingIds.delete(String(p.memberId));
    if (p.personId == null && p.memberId == null) { paintEnrich(); return; }
    if (e.done < e.total) e.done++;
    paintEnrich();
    scheduleMembersRefresh({ listId: key });
  }

  function enrichJobFinish(job) {
    var st = state.listas;
    st.enrichJobs = st.enrichJobs.filter(function (j) { return j !== job; });
    paintEnrich();
    scheduleMembersRefresh({ lists: true });
  }

  // Pendientes de una lista (o de todas con ALL_LIST_ID): en el navegador
  // (respaldo) + en la cola del servidor.
  function enrichPending(listId) {
    var st = state.listas;
    var key = String(listId);
    var local = 0, server = 0;
    st.enrichJobs.forEach(function (j) {
      Object.keys(j.lists).forEach(function (k) {
        if (key !== ALL_LIST_ID && k !== key) return;
        local += Math.max(0, j.lists[k].total - j.lists[k].done);
      });
    });
    Object.keys(st.enrichQueue).forEach(function (k) {
      if (key !== ALL_LIST_ID && k !== key) return;
      server += st.enrichQueue[k] || 0;
    });
    return { local: local, server: server, total: local + server };
  }

  // {done,total,server} para la barra, o null si no hay nada pendiente. El
  // total es el máximo de pendientes visto desde que empezó (también tras
  // recargar la página: la cola vive en la base).
  function enrichStatus(listId) {
    var st = state.listas;
    var key = String(listId);
    var p = enrichPending(key);
    if (!p.total) return null;
    var base = Math.max(st.enrichBaseline[key] || 0, p.total);
    st.enrichBaseline[key] = base;
    return { done: base - p.total, total: base, server: p.server > 0 };
  }

  // Cierra las barras que llegaron a cero y avisa de las listas cuya cola del
  // servidor terminó (el respaldo del navegador ya avisa con su propio toast).
  function settleEnrichBaselines() {
    var st = state.listas;
    Object.keys(st.enrichBaseline).forEach(function (key) {
      if (enrichPending(key).total) return;
      delete st.enrichBaseline[key];
      if (st.enrichQueueSeen[key] && key !== ALL_LIST_ID) {
        var l = findList(key);
        toast('Enriquecimiento de «' + ((l && l.name) || 'la lista') + '» terminado.', 'success');
      }
      delete st.enrichQueueSeen[key];
    });
  }

  // Relee la cola del servidor. Mientras quede algo, se vuelve a leer cada
  // 8 s (respaldo por si el realtime no entrega un UPDATE).
  function refreshEnrichQueue() {
    var st = state.listas;
    return Promise.resolve()
      .then(function () { return pd().fetchEnrichmentQueue ? pd().fetchEnrichmentQueue() : null; })
      .catch(function () { return null; })
      .then(function (q) {
        var before = pendingServerTotal();
        st.enrichQueue = q || {};
        Object.keys(st.enrichQueue).forEach(function (k) {
          if (st.enrichQueue[k]) { st.enrichQueueSeen[k] = true; st.enrichQueueSeen[ALL_LIST_ID] = true; }
        });
        var after = pendingServerTotal();
        paintEnrich();
        clearTimeout(st.enrichPollTimer);
        if (after) {
          st.enrichPollTimer = setTimeout(function () {
            if (state.activeTab === 'listas') scheduleMembersRefresh({ lists: true });
            else refreshEnrichQueue();
          }, 8000);
        } else if (before) {
          // La cola se vació desde la última lectura: última pasada a la tabla.
          scheduleMembersRefresh({ lists: true });
        }
        return after;
      });
  }

  function pendingServerTotal() {
    var q = state.listas.enrichQueue;
    return Object.keys(q).reduce(function (n, k) { return n + (q[k] || 0); }, 0);
  }

  function enrichPillHtml(listId) {
    var s = enrichStatus(listId);
    if (!s) return '';
    return '<span class="pill pill-amber" style="margin-top:6px;display:inline-flex">Enriqueciendo… ' +
      esc(fmtNum(s.done)) + '/' + esc(fmtNum(s.total)) + '</span>';
  }

  function enrichBannerHtml() {
    var st = state.listas;
    if (!st.activeListId) return '';
    var s = enrichStatus(isAllList() ? ALL_LIST_ID : st.activeListId);
    if (s) {
      var pct = Math.max(2, Math.round((s.done / s.total) * 100));
      return '<div class="pros-enrich-banner">' +
        '<div class="pros-enrich-row"><span class="pill pill-amber">Pendiente</span>' +
        '<span>Enriqueciendo contactos: <b>' + esc(fmtNum(s.done)) + ' de ' + esc(fmtNum(s.total)) + '</b> listos. ' +
        'Los resultados aparecen aquí a medida que llegan' +
        (s.server
          ? '; corre en el servidor, así que puedes cerrar la pestaña y seguirá.'
          : '; puedes seguir usando la app, pero no cierres esta pestaña.') + '</span></div>' +
        '<div class="pros-enrich-bar"><i style="width:' + pct + '%"></i></div></div>';
    }
    // Sin trabajo en esta pestaña: filas que siguen en 'pending' (otra
    // pestaña enriqueciendo, o una corrida que se cortó al cerrar la app).
    var pending = st.members.filter(function (m) { return m.email_status === 'pending' && !m.enrich_requested_at; }).length;
    if (!pending) return '';
    return '<div class="pros-enrich-banner"><div class="pros-enrich-row"><span class="pill pill-amber">Pendiente</span>' +
      '<span>' + (pending === 1 ? '1 contacto pendiente de enriquecer.' : esc(fmtNum(pending)) + ' contactos pendientes de enriquecer.') +
      '</span></div></div>';
  }

  // Repinta solo las píldoras y el banner (sin re-renderizar la tabla ni
  // perder lo que el usuario esté escribiendo).
  function paintEnrich() {
    var st = state.listas;
    settleEnrichBaselines();
    if (st.leftEl) {
      Array.prototype.forEach.call(st.leftEl.querySelectorAll('[data-enrich-slot]'), function (el) {
        el.innerHTML = enrichPillHtml(el.getAttribute('data-enrich-slot'));
      });
    }
    if (st.rightEl) {
      var b = st.rightEl.querySelector('[data-enrich-banner]');
      if (b) b.innerHTML = enrichBannerHtml();
    }
  }

  // Refresco de la tabla de Listas. Throttle, no debounce: con cambios
  // seguidos (un enriquecimiento escribe una fila cada pocos cientos de ms)
  // un debounce se reiniciaba sin parar y la tabla no mostraba nada hasta
  // el final. opts.listId: solo si esa lista (o «Todos») está a la vista.
  function scheduleMembersRefresh(opts) {
    var st = state.listas;
    opts = opts || {};
    if (opts.listId != null && st.activeListId && !isAllList() && String(st.activeListId) !== String(opts.listId)) return;
    if (opts.lists) st.refreshLists = true;
    if (st.refreshTimer) return;
    st.refreshTimer = setTimeout(function () {
      st.refreshTimer = null;
      runMembersRefresh();
    }, 400);
  }

  function runMembersRefresh() {
    var st = state.listas;
    if (state.activeTab !== 'listas' || !st.activeListId) return;
    if (st.refreshing) { st.refreshQueued = true; return; }
    st.refreshing = true;
    var withLists = st.refreshLists;
    st.refreshLists = false;
    (withLists ? loadLists(true).catch(function () {}).then(renderListsLeft) : Promise.resolve())
      .then(function () { return reloadMembers({ keepSelection: true }); })
      .then(function () { return refreshEnrichQueue(); })
      .catch(function () {})
      .then(function () {
        st.refreshing = false;
        if (st.refreshQueued) { st.refreshQueued = false; scheduleMembersRefresh(); }
      });
  }

  // Cerrar la pestaña corta el enriquecimiento (corre en el navegador):
  // el navegador pide confirmación mientras haya uno en curso.
  window.addEventListener('beforeunload', function (e) {
    if (!state.listas.enrichJobs.length) return;
    e.preventDefault();
    e.returnValue = '';
  });

  // ── Realtime: prospect_list_members ─────────────────────────────────────
  // Cualquier cambio (teléfonos que llegan async por apollo-webhook, estado
  // CRM que mueve el motor de campañas, edición desde otro dispositivo)
  // refresca la tabla de Listas sin recargar la página y sin perder la
  // selección del usuario.
  function subscribeMembersRealtime() {
    var st = state.listas;
    if (st.channel || !window.supabaseClient || !window.currentUser) return;
    try {
      st.channel = window.supabaseClient
        .channel('pros-members-' + window.currentUser.id)
        .on('postgres_changes',
          { event: '*', schema: 'public', table: 'prospect_list_members', filter: 'user_id=eq.' + window.currentUser.id },
          function () { scheduleMembersRefresh({ lists: true }); })
        .subscribe();
    } catch (e) {
      console.warn('[prospecting] realtime de contactos no disponible:', e);
    }
  }

  // ══ HILO DE GMAIL + RESPONDER (helper independiente) ═══════════════════
  // Lo abre Campañas → Respuestas para leer la conversación completa de un
  // email. Apollo registra lo enviado y si contestaron, pero no entrega el
  // texto de la respuesta: para eso hace falta el Gmail del usuario
  // (gmail-proxy). La respuesta se envía SIEMPRE por Apollo
  // (pd().sendApolloReply) para que quede en su CRM.
  function loadEmailAccounts(force) {
    if (!force && state.cache.accounts) return Promise.resolve(state.cache.accounts);
    return Promise.resolve().then(function () { return pd().fetchEmailAccounts(); })
      .then(function (r) { state.cache.accounts = Array.isArray(r) ? r : []; return state.cache.accounts; })
      .catch(function (e) { state.cache.accounts = null; throw e; });
  }

  function gmailStatus() {
    return Promise.resolve().then(function () { return pd().fetchGmailAccount(); })
      .then(function (a) {
        state.gmail = a || null;
        var connected = !!(a && a.status === 'connected');
        return { connected: connected, email: (a && a.email) || undefined, status: (a && a.status) || null, last_error: (a && a.last_error) || null };
      });
  }

  function connectGmail() {
    return Promise.resolve().then(function () { return pd().startGmailConnect(); })
      .catch(function (e) { toast(errMsg(e), 'error'); throw e; });
  }

  // Resuelve true si se desconectó, false si el usuario canceló (la promesa
  // siempre se cierra: quien la espera no se queda colgado).
  function disconnectGmail() {
    return new Promise(function (resolve, reject) {
      var done = false;
      openModal({
        title: 'Desconectar Gmail',
        bodyNode: h('p', { text: 'Dejarás de ver el texto de las respuestas por email. Seguirás pudiendo responder: eso lo envía tu cuenta de email, no Gmail.' }),
        onClose: function () { if (!done) { done = true; resolve(false); } },
        actions: [
          { label: 'Cancelar', className: 'logout-btn logout-btn-cancel' },
          {
            label: 'Desconectar',
            className: 'logout-btn logout-btn-confirm',
            onClick: function (api) {
              api.setBusy(true);
              return Promise.resolve(pd().disconnectGmail()).then(function () {
                state.gmail = null;
                done = true;
                toast('Gmail desconectado.', 'success');
                api.close();
                resolve(true);
              }, function (e) {
                api.setBusy(false);
                toast(errMsg(e), 'error');
                done = true;
                api.close();
                reject(e);
              });
            },
          },
        ],
      });
    });
  }

  function threadMessageNode(m, mailbox) {
    var who = m.outbound ? (mailbox || 'Tú') : (m.from || 'El contacto');
    return h('div', {
      class: 'thread-msg' + (m.outbound ? ' thread-msg-out' : ''),
    },
      h('div', { class: 'thread-msg-head' },
        h('span', { class: 'thread-msg-who', text: (m.outbound ? 'Tú · ' : '') + who }),
        h('span', { class: 'thread-msg-date', text: m.date || '' })),
      h('div', { class: 'thread-msg-body', text: m.body || m.snippet || '(sin contenido)' }));
  }

  // opts: { threadId, contactEmail, since, subject, contactName, contactId?,
  //         fromEmail?, body?, replied?, onSent? }
  // contactId = id del contacto en Apollo: sin él no se puede responder desde
  // el modal (solo leer el hilo).
  function openThreadModal(opts) {
    var msg = opts || {};
    var listHost = h('div', { class: 'thread-list' });
    var composerHost = h('div', null);
    var prog = progressLine();
    var bodyN = h('div', { class: 'thread-wrap' }, listHost, composerHost, prog.el);

    var api = openModal({
      title: msg.contactName || msg.contactEmail || msg.subject || 'Hilo',
      width: 680,
      bodyNode: bodyN,
      actions: [{ label: 'Cerrar', className: 'logout-btn logout-btn-cancel' }],
    });

    // El compositor NO depende de Gmail: se envía por Apollo. Gmail solo hace
    // falta para leer lo que contestó el prospecto.
    if (msg.contactId) {
      composerHost.appendChild(h('div', { class: 'pros-hint', text: 'Cargando buzones…' }));
      loadEmailAccounts(false).then(function () {
        composerHost.innerHTML = '';
        composerHost.appendChild(buildComposer(msg, api, prog));
      }).catch(function (e) {
        composerHost.innerHTML = '';
        composerHost.appendChild(h('div', { class: 'pros-note-amber', text: 'No se pudieron leer los buzones de email: ' + errMsg(e) }));
      });
    } else {
      composerHost.appendChild(buildComposer(msg, api, prog));
    }

    listHost.appendChild(h('div', { class: 'pros-hint', text: 'Revisando la conexión con Gmail…' }));

    function renderWithoutGmail() {
      listHost.innerHTML = '';
      // Sin Gmail solo se puede mostrar lo que se envió: se dice tal cual,
      // en vez de dejar el hilo vacío como si no hubiera conversación.
      if (msg.body || msg.since) {
        listHost.appendChild(threadMessageNode({
          outbound: true, from: msg.fromEmail, date: fmtDate(msg.since),
          body: msg.body || '(El cuerpo de este correo no está disponible todavía.)',
        }, msg.fromEmail));
      }
      listHost.appendChild(h('div', { class: 'pros-note-amber', style: 'margin-top:0' },
        h('div', { text: msg.replied
          ? 'Este contacto respondió, pero el texto de la respuesta solo se puede leer desde tu Gmail. Conéctalo para verla — igual puedes contestar aquí abajo.'
          : 'Conecta Gmail para leer el hilo completo cuando responda.' }),
        h('div', { class: 'pros-actions', style: 'margin-top:10px' },
          h('button', {
            type: 'button', class: 'btn btn-ghost btn-sm', text: 'Conectar Gmail',
            onclick: function () { connectGmail().catch(function () {}); },
          }))));
    }

    gmailStatus().catch(function () { return { connected: false }; }).then(function (gs) {
      if (!gs.connected) return renderWithoutGmail();
      if (!msg.threadId) {
        listHost.innerHTML = '';
        listHost.appendChild(h('div', { class: 'pros-hint', text: 'Este correo todavía no tiene un hilo en Gmail.' }));
        return;
      }
      listHost.innerHTML = '';
      listHost.appendChild(h('div', { class: 'pros-hint', text: 'Cargando el hilo desde Gmail…' }));
      return Promise.resolve(pd().fetchGmailThread(msg.threadId, msg.contactEmail, msg.since)).then(function (res) {
        listHost.innerHTML = '';
        var messages = res.messages || [];
        if (!messages.length) {
          listHost.appendChild(h('div', { class: 'pros-hint', text: 'Gmail no devolvió mensajes para este hilo.' }));
          return;
        }
        messages.forEach(function (m) { listHost.appendChild(threadMessageNode(m, res.mailbox)); });
      }).catch(function (e) {
        listHost.innerHTML = '';
        listHost.appendChild(h('div', { class: 'pros-note-red', style: 'margin-top:0', text: errMsg(e) }));
      });
    });

    return api;
  }

  // Compositor de respuesta. Envía SIEMPRE por Apollo, para que la respuesta
  // quede registrada en el CRM y cuente en sus métricas.
  function buildComposer(msg, api, prog) {
    var accts = state.cache.accounts || [];
    if (!msg.contactId) {
      return h('div', { class: 'pros-note-amber', style: 'margin-top:0',
        text: 'Este correo no tiene un contacto asociado en tu cuenta de email, así que no se puede responder desde aquí.' });
    }
    if (!accts.length) {
      return h('div', { class: 'pros-note-amber', style: 'margin-top:0',
        text: 'No hay buzones conectados en tu cuenta de email, así que no hay desde dónde enviar.' });
    }

    // Por defecto, el mismo buzón que mandó el correo original; si ya no
    // existe, el que la cuenta marque como predeterminado.
    var preferred = accts.find(function (a) {
      return msg.fromEmail && String(a.email).toLowerCase() === String(msg.fromEmail).toLowerCase();
    }) || accts.find(function (a) { return a.default; }) || accts[0];

    var acctSel = h('select');
    accts.forEach(function (a) {
      var o = h('option', { value: String(a.id), text: a.email || '—' });
      if (String(a.id) === String(preferred.id)) o.selected = true;
      acctSel.appendChild(o);
    });

    var ta = h('textarea', { placeholder: 'Escribe tu respuesta…', rows: '5' });
    var sendBtn = h('button', { type: 'button', class: 'btn btn-primary', text: 'Enviar por email' });

    sendBtn.addEventListener('click', function () {
      var text = ta.value.trim();
      if (!text) return toast('Escribe la respuesta antes de enviarla.', 'warn');
      var acct = accts.find(function (a) { return String(a.id) === String(acctSel.value); });
      if (!acct) return toast('Selecciona el buzón desde el que quieres responder.', 'warn');

      // El envío es inmediato y no hay forma de deshacerlo, así que nunca
      // ocurre sin una confirmación explícita.
      return confirmModal({
        title: 'Enviar respuesta',
        message: 'Se enviará un correo real a ' + (msg.contactEmail || 'el contacto') + ' desde ' + acct.email +
          '. Sale de inmediato y no se puede cancelar. Al prospecto le llegará como un hilo nuevo, no dentro de la conversación.',
        confirmLabel: 'Enviar ahora',
        onConfirm: function () {
          sendBtn.disabled = true;
          prog.set('Enviando…');
          return Promise.resolve(pd().sendApolloReply({
            contactId: msg.contactId,
            subject: msg.subject || '',
            body: text,
            emailAccountId: acct.id,
            emailAccountAddress: acct.email,
          })).then(function (res) {
            prog.hide();
            ta.value = '';
            sendBtn.disabled = false;
            toast('Respuesta enviada desde ' + acct.email + '.', 'success');
            if (api) api.close();
            if (typeof msg.onSent === 'function') { try { msg.onSent(res); } catch (_) {} }
          }).catch(function (e) {
            prog.hide();
            sendBtn.disabled = false;
            toast(errMsg(e), 'error');
          });
        },
      });
    });

    return h('div', { class: 'thread-composer' },
      h('div', { class: 'pros-lbl', style: 'margin-bottom:6px', text: 'Responder a ' + (msg.contactEmail || '—') }),
      ta,
      h('div', { class: 'thread-composer-row' },
        h('div', { class: 'thread-composer-from' },
          h('span', { class: 'pros-lbl', text: 'Enviar desde' }), acctSel),
        sendBtn));
  }

  // ══ MENSAJES IA ═══════════════════════════════════════════════════════════
  // Ya no viven aquí (2026-09-15). Un mensaje IA pertenece a una CAMPAÑA, no a
  // una lista: el motor escribe el de cada paso (campaign_messages) 24 h antes
  // de su envío, con el ángulo y las instrucciones de ese paso, y se revisa en
  // Campañas. La única generación fuera de una campaña es "Redactar con IA" en
  // la Bandeja, cuando el lead ya respondió. Generarlos desde la lista producía
  // un único texto por lead que se reusaba como apertura de toda campaña,
  // ignorando su cadencia. El lead se lleva al coach desde el propio coach
  // (js/coach-lead-picker.js), que lista todos los contactos de tus listas.

  // ══ SHELL + TAB SWITCHING ════════════════════════════════════════════════
  // Pestañas retiradas (2026-09-03) → dónde vive hoy cada cosa. También cubre
  // valores viejos guardados en localStorage['predictable_pros_tab'].
  var LEGACY_TABS = {
    resumen: 'busqueda',
    contactos: 'listas',
    secuencias: 'campanas',
    bandeja: 'campanas',
    outreach: 'campanas',
    'pro-mensajes': 'campanas',
  };

  function normalizeTab(tabId) {
    var id = String(tabId || '');
    if (LEGACY_TABS[id]) id = LEGACY_TABS[id];
    return TABS.some(function (t) { return t.id === id; }) ? id : 'busqueda';
  }

  function ensureBuilt() {
    if (state.built) return;
    var shell = document.getElementById('prospecting-shell');
    if (!shell) throw new Error('No se encontró el contenedor de prospección (#prospecting-shell).');
    state.shell = shell;
    state.search.filters = loadFiltersFromStorage();
    shell.innerHTML = '';
    shell.appendChild(h('style', { text: SCOPED_CSS + '\n' + MANUAL_FORM_CSS + '\n' + THREAD_CSS + '\n' + COLPOP_CSS }));
    // Título y subtítulo viven en el <div class="topbar"> estático de
    // index.html (cabecera única, igual que Intelligence Hub y Contexto).
    // No in-page tab bar here on purpose — the left sidebar (Prospección →
    // Buscar / Listas / Campañas) is the only navigation between these panes;
    // a second, duplicate set of tabs at the top of the page confused users
    // about which nav to use.
    state.panes = {};
    TABS.forEach(function (t) {
      var p = h('div', { class: 'pros-pane', id: 'pros-pane-' + t.id });
      state.panes[t.id] = p;
      shell.appendChild(p);
    });
    buildSearchPane();
    buildListasPane();
    // Campañas vive en su propio módulo (js/campaigns.js) y se monta en el
    // pane que este shell le reserva, así hereda los estilos .pros-*.
    state.built = true;
  }

  // ── Apollo ya no bloquea Prospección (2026-10-27, pedido del dueño) ────
  // Los datos vienen integrados: Buscar, Listas y Campañas se abren sin
  // conectar nada. El estado de la cuenta propia de Apollo se sigue leyendo
  // en segundo plano (js/campaigns.js, una sola fuente) solo para lo que sí
  // la exige: la búsqueda de empresas y el canal de Email.
  var apollo = { connected: null, detail: '', platform: null, checking: null, error: null, pendingTab: null };
  /** Abre la pestaña Canales (sin Apollo), con el canal elegido. */
  function openChannels(key) {
    if (!window.campaigns || typeof window.campaigns.openChannels !== 'function') return;
    window.campaigns.openChannels(key || null);
  }
  /** Abre Campañas → Llamadas (sin Apollo). */
  function openCalls(tab) {
    if (tab === 'config') return openChannels('calls');
    if (!window.campaigns || typeof window.campaigns.openCalls !== 'function') return;
    window.campaigns.openCalls(tab || null);
    // No se usa goTab: el clic del ítem «Campañas» del sidebar devolvería la vista a la lista.
    var item = document.querySelector('.nav-item[data-page="pro-main"][data-pros-tab="campanas"]:not([data-pros-view])');
    if (typeof window.nav === 'function') window.nav(item, 'pro-main');
    ensureBuilt();
    switchTab('campanas');
  }
  function checkApollo(force, recheck) {
    if (!window.campaigns || typeof window.campaigns.apolloStatus !== 'function') {
      apollo.error = 'No se pudo cargar el módulo de canales. Recarga la página.';
      return Promise.resolve(false);
    }
    if (apollo.checking && !force && !recheck) return apollo.checking;
    apollo.checking = window.campaigns.apolloStatus(force, recheck).then(function (r) {
      apollo.connected = r && r.error ? null : !!(r && r.connected);
      apollo.detail = (r && r.detail) || '';
      apollo.platform = (r && r.platform) || null;
      apollo.error = (r && r.error) || null;
      return !!apollo.connected;
    }, function (e) {
      apollo.error = errMsg(e);
      return false;
    }).then(function (ok) { apollo.checking = null; return ok; });
    return apollo.checking;
  }
  document.addEventListener('predictable:apollo-status', function (ev) {
    apollo.connected = !!(ev && ev.detail && ev.detail.connected);
    apollo.error = null;
    // Conectó o desconectó: releer el detalle (cuenta) y repintar la cabecera de Buscar.
    renderApolloBar();
    if (apollo.connected) checkApollo(false).then(renderApolloBar);
    else apollo.detail = '';
  });

  function switchTab(tabId) {
    tabId = normalizeTab(tabId);
    state.activeTab = tabId;
    openPane(tabId);
    if (apollo.connected === null) checkApollo(false);
  }

  function openPane(tabId) {
    try { localStorage.setItem('predictable_pros_tab', tabId); } catch (e) {}
    // Respaldo en el hash de la URL: sobrevive un refresh aunque localStorage
    // falle silenciosamente (modo privado, extensiones de privacidad, etc.).
    try { history.replaceState(null, '', '#pro-main:' + tabId); } catch (e) {}
    TABS.forEach(function (t) {
      state.panes[t.id].classList.toggle('active', t.id === tabId);
    });
    var loader = null;
    if (tabId === 'listas') loader = initListasTab;
    else if (tabId === 'campanas') loader = initCampanasTab;
    if (loader) {
      loader().catch(function (e) {
        console.error('[prospecting]', e);
        toast(errMsg(e), 'error');
      });
    }
  }

  function goTab(tabId) {
    tabId = normalizeTab(tabId);
    // Click the matching sidebar item (not just switchTab) so the sidebar's
    // active-item highlight stays in sync with the pane actually shown.
    // Canales y Bandeja comparten data-pros-tab="campanas" con su propia
    // data-pros-view: se elige el ítem sin vista (Campañas), no el primero.
    var navItem = document.querySelector('.nav-item[data-pros-tab="' + tabId + '"]:not([data-pros-view])') ||
      document.querySelector('.nav-item[data-pros-tab="' + tabId + '"]');
    if (navItem) navItem.click(); else switchTab(tabId);
  }

  // ── TAB: CAMPAÑAS (js/campaigns.js) ──────────────────────────────────
  function initCampanasTab() {
    var pane = state.panes.campanas;
    if (!window.campaigns || typeof window.campaigns.show !== 'function') {
      pane.innerHTML = emptyHtml(SVG_CHAT, 'Campañas no está cargado', 'Recarga la página para cargar el módulo de campañas.');
      return Promise.resolve();
    }
    return Promise.resolve(window.campaigns.show(pane));
  }

  // ── Public API ─────────────────────────────────────────────────────────
  window.prospecting = {
    openCalls: openCalls,
    openChannels: openChannels,
    // Acción directa del Intelligence Hub: abre Buscar con palabras clave de
    // empresa (q_organization_keyword_tags) y lanza la búsqueda.
    searchFor: function (opts) {
      try {
        ensureBuilt();
        switchTab('busqueda');
        var kw =(opts && Array.isArray(opts.keywords) ? opts.keywords : []).map(function (k) { return String(k || '').trim(); }).filter(Boolean);
        if (kw.length) {
          var f = state.search.filters || defaultFilters();
          f.q_organization_keyword_tags = Array.from(new Set((f.q_organization_keyword_tags || []).concat(kw))).slice(0, 6);
          state.search.filters = f;
          persistFilters();
          if (state.search.panelHost) { state.search.panelHost.innerHTML = ''; state.search.panelHost.appendChild(buildFilterPanel()); }
          updateFilterBadges();
          toast('Buscando empresas con «' + kw.join(', ') + '»' + (opts && opts.note ? '. Sugerencia del Hub: ' + opts.note : ''), 'info');
          return runSearch(1, true);
        }
      } catch (e) {
        console.error('[prospecting]', e);
        toast(errMsg(e), 'error');
      }
    },
    // Registros públicos → «Buscar personas en Apollo»: Buscar (personas) con
    // el dominio de la empresa o, sin dominio, su nombre como palabra clave,
    // y el país. No borra el resto de los filtros a propósito: el usuario ve
    // y ajusta lo que se aplicó.
    searchCompanyPeople: function (opts) {
      if (opts && opts.icp) return searchCompanyPeopleIcp(opts);
      try {
        ensureBuilt();
        switchTab('busqueda');
        setSearchMode('people');
        var f = state.search.filters || defaultFilters();
        var domains = (opts && Array.isArray(opts.domains) ? opts.domains : [opts && opts.domain])
          .map(normalizeDomain).filter(Boolean);
        domains = domains.filter(function (d, i) { return domains.indexOf(d) === i; });
        var domain = domains.length === 1 ? domains[0] : '';
        var name = String((opts && opts.name) || '').trim();
        if (!domains.length && !name) return toast('Esta empresa no tiene dominio ni nombre para buscar.', 'warn');
        f.q_organization_domains_list = domains;
        f.q_keywords = domains.length ? '' : name;
        if (opts && opts.country) f.organization_locations = [opts.country];
        setActiveSavedId(null);
        state.search.filters = f;
        persistFilters();
        if (state.search.panelHost) { state.search.panelHost.innerHTML = ''; state.search.panelHost.appendChild(buildFilterPanel()); }
        updateFilterBadges();
        toast(domains.length > 1 ? 'Buscando personas en ' + fmtNum(domains.length) + ' empresas'
          : domain ? 'Buscando personas en ' + domain : 'Buscando personas de «' + name + '» (sin dominio: por nombre, revisa que sean de esa empresa)', 'info');
        return runSearch(1, true);
      } catch (e) {
        console.error('[prospecting]', e);
        toast(errMsg(e), 'error');
      }
    },
    applyPeopleFilters: function (filters, opts) {
      try { return applyPeopleFilters(filters, opts); } catch (e) { console.error('[prospecting]', e); toast(errMsg(e), 'error'); }
    },
    setSearchMode: function (mode) {
      try { ensureBuilt(); switchTab('busqueda'); setSearchMode(mode); } catch (e) { console.error('[prospecting]', e); toast(errMsg(e), 'error'); }
    },
    loadSavedSearches: loadSavedSearches,
    refreshSavedSearches: function () {
      state.cache.savedSearches = null;
      if (state.search.refreshSavedSearches) return state.search.refreshSavedSearches().catch(function () {});
      return Promise.resolve();
    },
    apolloConnected: function () { return apollo.connected !== false; },
    tagInput: tagInput,
    chipGroup: chipGroup,
    revenueRange: revenueRange,
    deptOptions: function () { return DEPT_OPTIONS.slice(); },
    techSlug: techSlug,
    loadRecommendedBrief: ensureRecommendedBrief,
    icpPersonFilters: loadIcpPersonFilters,
    show: function (tabId) {
      try {
        ensureBuilt();
        switchTab(tabId || state.activeTab || 'busqueda');
      } catch (e) {
        console.error('[prospecting]', e);
        toast(errMsg(e), 'error');
      }
    },
    goTab: goTab,
    refreshBadge: refreshBadge,
    // js/voice-agent.js abre el diálogo de llamada con el lead que ya está en memoria.
    findMember: findListMember,
    openEditContact: openEditContactModal,
    // Reutilizados por js/campaigns.js para no duplicar el modal ni el DOM helper.
    confirm: confirmModal,
    openModal: openModal,
    h: h,
    emptyHtml: emptyHtml,
    // Hilo de Gmail + responder por email (Campañas → Respuestas).
    openThread: openThreadModal,
    gmailStatus: gmailStatus,
    connectGmail: connectGmail,
    disconnectGmail: disconnectGmail,
  };

  // Otros módulos (p. ej. Radar) crean listas llamando directo a
  // prospectingData.createList, sin pasar por este archivo: escuchar el
  // evento evita que la pestaña Listas se quede con el caché viejo hasta
  // un refresh completo de la página.
  document.addEventListener('prospecting:list-saved', function () {
    state.cache.lists = null;
    refreshBadge();
    if (state.activeTab === 'listas') {
      loadLists(true).then(renderListsLeft).catch(function () {});
    }
  });

  // Badge de listas al cargar la app (la versión anterior lo poblaba en cada
  // load): esperar a que auth-guard exponga la sesión y refrescar una vez.
  (function initBadgeOnLoad() {
    var tries = 0;
    function tick() {
      if (window.currentUser) { refreshBadge(); return; }
      if (++tries < 30) setTimeout(tick, 1000);
    }
    if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', function () { setTimeout(tick, 500); });
    else setTimeout(tick, 500);
  })();

  console.log('[prospecting] module loaded');
})();
