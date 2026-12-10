/**
 * js/clients-hub.js — Página «Clientes» con pestañas (2026-12-04, pedido del dueño).
 * ─────────────────────────────────────────────────────────────────────────────
 * Clientes y Agencia eran dos entradas del sidebar bajo «Operar»; ahora son una
 * sola página arriba del todo, junto al Dashboard (el sidebar queda con los
 * tres módulos: Inteligencia, Prospección y Ventas, más Conectar). Pestañas:
 *
 *   · Mis clientes            → las tarjetas de js/clients.js (#clients-shell) y,
 *                               debajo, créditos por espacio, consumo y empresas
 *                               vinculadas de js/agency.js (#agency-spaces-shell).
 *   · Cuentas de Predictable  → js/platform-accounts.js (#accounts-shell). Solo
 *                               el equipo @vanarsi.com (el RPC lo revalida).
 *   · Costos de IA            → js/ai-costs.js (#aicosts-shell). Solo el equipo:
 *                               USD reales por función y por cuenta (llm_usage).
 *   · Agencia                 → ficha del directorio + acceso a tu cuenta
 *                               (js/agency.js, #agency-shell).
 *
 * Quién ve qué (my_workspace_access): el equipo, las tres; una agencia
 * aprobada, Mis clientes y Agencia; cualquier otra cuenta, solo Agencia (la
 * entrada del menú se llama entonces «Agencia», como antes); dentro del
 * espacio de un cliente la entrada no aparece. Las políticas RLS siguen
 * decidiendo el acceso real a los datos. #agency (enlaces viejos) abre la
 * pestaña Agencia. La pestaña elegida se recuerda en predictable_clients_tab.
 */
(function (global) {
  'use strict';

  var LS_TAB = 'predictable_clients_tab';
  var TABS = {
    mine:     { label: 'Mis clientes', sub: 'Gestiona tus clientes: status, materiales, métricas de CRM y los créditos de cada espacio.' },
    accounts: { label: 'Cuentas de Predictable', sub: 'Todas las cuentas registradas: plan, créditos, consumo y renovación.' },
    agency:   { label: 'Agencia', sub: 'La ficha de tu agencia en el directorio y quién tiene acceso a tu cuenta.' },
    aicosts:  { label: 'Costos de IA', sub: 'Lo que cuesta cada función con IA y cada cuenta, en dólares reales.' },
  };

  var access = null;
  var accessPromise = null;
  var current = null;

  function sb() { return global.supabaseClient; }
  function isTeam() {
    var u = global.currentUser;
    return !!(u && /@vanarsi\.com$/i.test(u.email || '') && !(access && access.inside_workspace));
  }

  function loadAccess() {
    if (accessPromise) return accessPromise;
    accessPromise = (async function () {
      try {
        var r = await sb().rpc('my_workspace_access');
        access = r.error ? {} : (r.data || {});
      } catch (e) { access = {}; }
      return access;
    })();
    return accessPromise;
  }

  function available() {
    var a = access || {};
    if (a.inside_workspace) return [];
    if (isTeam()) return ['mine', 'accounts', 'aicosts', 'agency'];
    if (a.can_open) return ['mine', 'agency'];
    return ['agency'];
  }

  function readTab() { try { return localStorage.getItem(LS_TAB); } catch (e) { return null; } }
  function saveTab(t) { try { localStorage.setItem(LS_TAB, t); } catch (e) { /* almacenamiento bloqueado */ } }

  function syncNav() {
    var tabs = available();
    var label = tabs.indexOf('mine') !== -1 ? 'Clientes' : 'Agencia';
    document.querySelectorAll('.nav-item[data-page="clients"]').forEach(function (el) {
      el.style.display = tabs.length ? '' : 'none';
      var span = el.querySelector('#nav-clients-label');
      if (span && span.textContent !== label) span.textContent = label;
    });
    var title = document.getElementById('clients-topbar-title');
    if (title && title.textContent !== label) title.textContent = label;
  }

  function renderTabs(tabs) {
    var bar = document.getElementById('clients-tabs');
    if (!bar) return;
    bar.hidden = tabs.length < 2;
    bar.innerHTML = '';
    tabs.forEach(function (key) {
      var b = document.createElement('button');
      b.type = 'button';
      b.className = 'cl-tab';
      b.setAttribute('role', 'tab');
      b.setAttribute('aria-selected', key === current ? 'true' : 'false');
      b.setAttribute('aria-controls', 'clients-pane-' + key);
      b.id = 'clients-tab-' + key;
      b.textContent = TABS[key].label;
      b.addEventListener('click', function () { show(key); });
      bar.appendChild(b);
    });
  }

  async function show(tab) {
    if (!global.currentUser || !sb()) {
      document.addEventListener('predictable:profile-ready', function () { show(tab); }, { once: true });
      return;
    }
    await loadAccess();
    syncNav();
    var tabs = available();
    if (!tabs.length) {
      // Dentro del espacio de un cliente esta página no aplica.
      var dash = document.querySelector('.nav-item[data-page="dashboard"]');
      if (typeof global.nav === 'function' && dash) global.nav(dash, 'dashboard');
      return;
    }
    var want = tab || current || readTab();
    current = tabs.indexOf(want) !== -1 ? want : tabs[0];
    saveTab(current);
    renderTabs(tabs);

    Object.keys(TABS).forEach(function (key) {
      var pane = document.getElementById('clients-pane-' + key);
      if (pane) pane.hidden = key !== current;
    });
    var actions = document.getElementById('clients-topbar-actions');
    if (actions) actions.style.display = current === 'mine' ? '' : 'none';
    var sub = document.getElementById('clients-topbar-sub');
    if (sub && current !== 'mine') sub.textContent = TABS[current].sub;

    if (current === 'mine') {
      if (global.clientsModule) global.clientsModule.show();
      if (global.Agency) global.Agency.show();
    } else if (current === 'accounts') {
      if (global.PlatformAccounts) global.PlatformAccounts.show();
    } else if (current === 'aicosts') {
      if (global.AICosts) global.AICosts.show();
    } else if (current === 'agency') {
      if (global.Agency) global.Agency.show();
    }
  }

  /** Navega a Clientes y abre una pestaña (la usa el aviso de invitaciones). */
  function open(tab) {
    var item = document.querySelector('.nav-item[data-page="clients"]');
    if (typeof global.nav === 'function') global.nav(item, 'clients');
    show(tab);
  }

  function injectCss() {
    if (document.getElementById('clients-hub-css')) return;
    var s = document.createElement('style');
    s.id = 'clients-hub-css';
    s.textContent =
      '.cl-tabs{display:flex;gap:4px;padding:0 24px;border-bottom:1px solid var(--border);overflow-x:auto}' +
      '.cl-tabs[hidden]{display:none}' +
      '.cl-tab{font:inherit;font-size:13px;font-weight:500;padding:10px 12px;margin-bottom:-1px;border:0;border-bottom:2px solid transparent;background:none;color:var(--ink-3);cursor:pointer;white-space:nowrap}' +
      '.cl-tab:hover{color:var(--ink)}' +
      '.cl-tab[aria-selected="true"]{color:var(--ink);border-bottom-color:var(--accent,var(--ink))}' +
      '@media (max-width:840px){.cl-tabs{padding:0 16px}}';
    document.head.appendChild(s);
  }

  injectCss();
  document.addEventListener('predictable:profile-ready', function () {
    loadAccess().then(function () {
      syncNav();
      var page = document.getElementById('page-clients');
      if (page && page.classList.contains('active') && !current) show();
    });
  });

  global.ClientsHub = {
    show: show,
    open: open,
    current: function () { return current; },
  };
})(window);
