/**
 * js/platform-accounts.js — «Cuentas de Predictable» (pestaña de Clientes).
 * ─────────────────────────────────────────────────────────────────────────────
 * Solo el equipo @vanarsi.com. Lista TODAS las cuentas registradas con su plan,
 * su saldo (y la parte que vence con el plan), la prueba, el estado de Stripe,
 * el consumo de 30 días y la próxima renovación, paginadas en el servidor por
 * el RPC platform_accounts_page (migración 20261204150000), que valida el
 * permiso y aplica la búsqueda, el segmento y el orden. Reemplaza las dos
 * tablas sin paginar que vivían en Clientes («Cuentas registradas») y en
 * Agencia («Todas las cuentas de Predictable»).
 *
 * Acciones por cuenta: entrar (Workspace.enterAccount, queda en el registro
 * que ve la empresa), sumar créditos (RPC platform_grant_credits, migración
 * 20261214160000: créditos que no vencen, quedan como «platform_grant»), ver
 * los últimos movimientos de créditos y copiar el correo. El mismo diálogo de
 * sumar créditos lo abre «Mis clientes» en las empresas vinculadas
 * (PlatformAccounts.openGrant). «Exportar CSV» baja el filtro actual completo (hasta 10.000 filas).
 */
(function (global) {
  'use strict';

  var esc = global.escHtml || function (v) {
    return String(v == null ? '' : v).replace(/[&<>"']/g, function (c) { return ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]; });
  };
  function sb() { return global.supabaseClient; }
  function toast(m, t) { if (global.uiHelpers && global.uiHelpers.toast) global.uiHelpers.toast(m, t || 'info'); }
  function locale() { return global.i18n ? global.i18n.locale() : 'es-MX'; }
  function fmt(n) { return Number(n || 0).toLocaleString(locale()); }
  function fmtDate(iso) {
    return iso ? new Date(iso).toLocaleDateString(locale(), { day: 'numeric', month: 'short', year: 'numeric' }) : '—';
  }
  function fmtWhen(iso) {
    return iso ? new Date(iso).toLocaleString(locale(), { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' }) : '—';
  }
  function daysFrom(iso) {
    if (!iso) return null;
    return Math.round((new Date(iso).getTime() - Date.now()) / 86400000);
  }

  var SEGMENTS = [
    ['all', 'Todas'], ['paying', 'Pagando'], ['starter', 'Starter'], ['growth', 'Growth'],
    ['trial', 'En prueba'], ['free', 'Sin plan'], ['past_due', 'Pago vencido'], ['canceling', 'Cancelan al renovar'],
    ['low_credits', 'Saldo bajo'], ['inactive', 'Inactivas 30 días'], ['unconfirmed', 'Sin confirmar'],
    ['agency', 'Agencias'], ['unlimited', 'Ilimitadas'],
  ];
  var SORTS = [
    ['created_desc', 'Más recientes'], ['created_asc', 'Más antiguas'], ['last_sign_in_desc', 'Último acceso'],
    ['spent_desc', 'Más consumo (30 días)'], ['balance_asc', 'Menos créditos'], ['balance_desc', 'Más créditos'],
    ['renewal_asc', 'Próxima renovación'],
  ];
  var PLAN = {
    starter:   { label: 'Starter', cls: 'ag-st-green' },
    growth:    { label: 'Growth', cls: 'ag-st-green' },
    trial:     { label: 'Prueba', cls: 'ag-st-amber' },
    free:      { label: 'Sin plan', cls: 'ag-st-gray' },
    unlimited: { label: 'Ilimitada', cls: 'ag-st-gray' },
  };
  var SUB_STATUS = {
    active: 'Activa', trialing: 'En prueba de Stripe', past_due: 'Pago vencido', canceled: 'Cancelada',
    unpaid: 'Impaga', incomplete: 'Incompleta', incomplete_expired: 'Vencida', paused: 'Pausada',
  };
  var PROVIDER = { email: 'Correo y contraseña', google: 'Google' };
  var REASON_LABEL = { platform_grant: 'Créditos sumados por el equipo' };

  var state = {
    root: null,
    q: '',
    segment: 'all',
    sort: 'created_desc',
    limit: 25,
    page: 0,
    data: null,       // { total, rows, summary }
    error: null,
    loading: false,
    open: {},         // user_id -> { loading, rows, error }
    seq: 0,
  };
  var searchTimer = null;

  function injectCss() {
    if (global.Agency && global.Agency.ensureCss) global.Agency.ensureCss();
    if (document.getElementById('pa-css')) return;
    var s = document.createElement('style');
    s.id = 'pa-css';
    s.textContent =
      '.pa-segs{display:flex;flex-wrap:wrap;gap:6px;margin-bottom:12px}' +
      '.pa-seg{font:inherit;font-size:12px;padding:5px 10px;border-radius:999px;border:1px solid var(--border2);background:var(--surface);color:var(--ink-2);cursor:pointer;white-space:nowrap}' +
      '.pa-seg b{font-weight:600;color:var(--ink-3);margin-left:4px}' +
      '.pa-seg[aria-pressed="true"]{background:var(--accent-soft,var(--surface2));border-color:var(--accent,var(--border2));color:var(--ink)}' +
      '.pa-sub{font-size:11.5px;color:var(--ink-3);margin-top:2px}' +
      '.pa-pager{display:flex;flex-wrap:wrap;gap:8px;align-items:center;justify-content:space-between;margin-top:12px;font-size:12.5px;color:var(--ink-3)}' +
      '.pa-pager .ag-acts{justify-content:flex-start}' +
      '.pa-pg{font:inherit;font-size:12px;min-width:30px;padding:5px 8px;border-radius:8px;border:1px solid var(--border2);background:var(--surface);color:var(--ink-2);cursor:pointer}' +
      '.pa-pg[aria-current="page"]{background:var(--ink);color:var(--surface);border-color:var(--ink)}' +
      '.pa-pg:disabled{opacity:.45;cursor:default}' +
      '.pa-detail td{background:var(--surface2)}' +
      '.pa-act-t{width:100%;border-collapse:collapse;font-size:12px}' +
      '.pa-act-t td{padding:4px 8px;border-bottom:1px solid var(--border)}' +
      '.pa-warn{color:var(--red)}' +
      '.pa-loading{opacity:.55;pointer-events:none}' +
      '.pa-kpis .ag-kpi{flex:1 1 130px}' +
      '.pa-t td:last-child{min-width:150px}';
    document.head.appendChild(s);
  }

  // ── Datos ──────────────────────────────────────────────────────────────
  async function fetchPage(offset, limit) {
    var r = await sb().rpc('platform_accounts_page', {
      p_query: state.q || null,
      p_segment: state.segment,
      p_sort: state.sort,
      p_limit: limit,
      p_offset: offset,
    });
    if (r.error) throw r.error;
    return r.data || { total: 0, rows: [], summary: {} };
  }

  async function load() {
    var seq = ++state.seq;
    state.loading = true;
    render();
    try {
      var data = await fetchPage(state.page * state.limit, state.limit);
      if (seq !== state.seq) return;
      state.data = data;
      state.error = null;
      // La página pedida quedó fuera (p. ej. el filtro achicó el total): a la última.
      var pages = Math.max(1, Math.ceil((data.total || 0) / state.limit));
      if (state.page > pages - 1 && data.total > 0) { state.page = pages - 1; state.loading = false; return load(); }
    } catch (e) {
      if (seq !== state.seq) return;
      state.error = /42501|autorizado/i.test(e.message || '') ? 'forbidden' : (e.message || String(e));
    }
    state.loading = false;
    render();
  }

  async function loadActivity(userId) {
    state.open[userId] = { loading: true };
    render();
    var r = await sb().rpc('platform_account_activity', { p_user_id: userId, p_limit: 20 });
    state.open[userId] = r.error ? { error: r.error.message } : { rows: r.data || [] };
    render();
  }

  // ── Pintar ─────────────────────────────────────────────────────────────
  function kpis(s) {
    s = s || {};
    function k(val, label) { return '<div class="ag-kpi"><b>' + val + '</b><span>' + esc(label) + '</span></div>'; }
    return '<div class="ag-kpis pa-kpis">' +
      k(fmt(s.all), 'Cuentas registradas') +
      k(fmt(s.paying) + ' <span style="font-size:12px;font-weight:500;color:var(--ink-3)">' + esc(fmt(s.starter) + ' Starter · ' + fmt(s.growth) + ' Growth') + '</span>', 'Pagando') +
      k(fmt(s.trial), 'En prueba') +
      k('US$ ' + fmt(s.mrr_starter_usd), 'MRR de Starter (precio de lista)') +
      k(fmt(s.new_30d), 'Nuevas en 30 días') +
      k(fmt(s.active_7d), 'Entraron en 7 días') +
    '</div>';
  }

  function planCell(a) {
    var p = PLAN[a.plan] || PLAN.free;
    var bits = [];
    if (a.plan === 'starter' || a.plan === 'growth') {
      if (a.billing_interval) bits.push(a.billing_interval === 'year' ? 'Anual' : 'Mensual');
      if (a.sub_provider === 'manual') bits.push('Manual');
      if (a.sub_status && a.sub_status !== 'active') bits.push(SUB_STATUS[a.sub_status] || a.sub_status);
      if (a.cancel_at_period_end) bits.push('Cancela al renovar');
    } else if (a.sub_status && SUB_STATUS[a.sub_status]) {
      bits.push('Suscripción ' + SUB_STATUS[a.sub_status]);
    }
    if (a.is_agency) bits.push('Agencia');
    if (a.workspaces) bits.push(a.workspaces === 1 ? '1 espacio' : a.workspaces + ' espacios');
    return '<span class="ag-chip ' + p.cls + '">' + esc(p.label) + '</span>' +
      (bits.length ? '<div class="pa-sub' + (a.sub_status === 'past_due' ? ' pa-warn' : '') + '">' +
        bits.map(function (b) { return '<span>' + esc(b) + '</span>'; }).join(' · ') + '</div>' : '');
  }

  function creditsCell(a) {
    if (a.unlimited) return 'Ilimitados';
    var low = Number(a.balance) < 100;
    var out = '<span class="' + (low ? 'pa-warn' : '') + '">' + esc(fmt(a.balance)) + '</span>';
    if (Number(a.plan_balance) > 0) {
      out += '<div class="pa-sub">' + esc(fmt(a.plan_balance)) + ' del plan' + (a.current_period_end ? ', vencen ' + esc(fmtDate(a.current_period_end)) : '') + '</div>';
    }
    return out;
  }

  function renewalCell(a) {
    if ((a.plan === 'starter' || a.plan === 'growth') && a.current_period_end) {
      var d = daysFrom(a.current_period_end);
      return esc(fmtDate(a.current_period_end)) + '<div class="pa-sub">' +
        esc(a.cancel_at_period_end ? 'Termina' : 'Renueva') + (d != null ? ' en ' + Math.max(0, d) + ' días' : '') + '</div>';
    }
    if (a.plan === 'trial' && a.trial_expires_at) {
      var t = daysFrom(a.trial_expires_at);
      return esc(fmtDate(a.trial_expires_at)) + '<div class="pa-sub">Prueba vence' + (t != null ? ' en ' + Math.max(0, t) + ' días' : '') + '</div>';
    }
    return '—';
  }

  function activityHtml(userId) {
    var o = state.open[userId];
    if (!o) return '';
    var inner;
    if (o.loading) inner = '<div class="ag-empty">Cargando…</div>';
    else if (o.error) inner = '<div class="ag-empty">No se pudieron cargar los movimientos: ' + esc(o.error) + '</div>';
    else if (!o.rows.length) inner = '<div class="ag-empty">Esta cuenta todavía no tiene movimientos de créditos.</div>';
    else inner = '<div style="font-size:11.5px;color:var(--ink-3);margin-bottom:6px">Últimos movimientos de créditos</div>' +
      '<table class="pa-act-t"><tbody>' + o.rows.map(function (m) {
        return '<tr><td style="white-space:nowrap">' + esc(fmtWhen(m.created_at)) + '</td><td>' + esc(REASON_LABEL[m.reason] || m.reason) + '</td>' +
          '<td class="ag-num" style="color:' + (m.delta < 0 ? 'var(--ink)' : 'var(--green)') + '">' + (m.delta > 0 ? '+' : '') + esc(fmt(m.delta)) + '</td></tr>';
      }).join('') + '</tbody></table>';
    return '<tr class="pa-detail"><td colspan="7">' + inner + '</td></tr>';
  }

  function rowHtml(a) {
    var me = global.currentUser && global.currentUser.id;
    var isTeam = /@vanarsi\.com$/i.test(a.email || '') || a.user_id === me;
    var name = a.company || a.full_name || '—';
    var tags = [];
    if (!a.email_confirmed) tags.push('<span class="ag-chip ag-st-amber">Sin confirmar</span>');
    var opened = !!state.open[a.user_id];
    return '<tr>' +
      '<td><b>' + esc(name) + '</b> ' + tags.join(' ') +
        '<div class="pa-sub">' + esc(a.email || '') + '</div>' +
        (a.company && a.full_name ? '<div class="pa-sub">' + esc(a.full_name) + '</div>' : '') + '</td>' +
      '<td>' + planCell(a) + '</td>' +
      '<td class="ag-num">' + creditsCell(a) + '</td>' +
      '<td class="ag-num">' + (a.spent_30d ? esc(fmt(a.spent_30d)) : '—') +
        (a.last_spend_at ? '<div class="pa-sub">Último gasto ' + esc(fmtDate(a.last_spend_at)) + '</div>' : '') + '</td>' +
      '<td>' + renewalCell(a) + '</td>' +
      '<td>' + esc(a.last_sign_in_at ? fmtWhen(a.last_sign_in_at) : 'Nunca') +
        '<div class="pa-sub">Registro ' + esc(fmtDate(a.created_at)) + ' · ' + esc(PROVIDER[a.provider] || a.provider || '') + '</div></td>' +
      '<td><div class="ag-acts">' +
        '<button class="btn btn-ghost btn-sm" data-pa-detail="' + esc(a.user_id) + '" aria-expanded="' + opened + '">' + (opened ? 'Ocultar' : 'Movimientos') + '</button>' +
        (a.unlimited ? '' : '<button class="btn btn-ghost btn-sm" data-pa-grant="' + esc(a.user_id) + '" title="Sumar créditos a esta cuenta">+ Créditos</button>') +
        '<button class="btn btn-ghost btn-sm" data-pa-copy="' + esc(a.email || '') + '" title="Copiar el correo">Copiar</button>' +
        (isTeam || !a.email_confirmed ? '' : '<button class="btn btn-primary btn-sm" data-pa-enter="' + esc(a.user_id) + '">Entrar →</button>') +
      '</div></td>' +
    '</tr>' + activityHtml(a.user_id);
  }

  function pagerHtml(total) {
    var pages = Math.max(1, Math.ceil(total / state.limit));
    var cur = state.page;
    var from = total ? cur * state.limit + 1 : 0;
    var to = Math.min(total, (cur + 1) * state.limit);
    var nums = [];
    var lo = Math.max(0, cur - 2), hi = Math.min(pages - 1, cur + 2);
    if (lo > 0) nums.push(0);
    if (lo > 1) nums.push('…');
    for (var i = lo; i <= hi; i++) nums.push(i);
    if (hi < pages - 2) nums.push('…');
    if (hi < pages - 1) nums.push(pages - 1);
    return '<div class="pa-pager">' +
      '<span>' + esc(fmt(from) + '–' + fmt(to) + ' de ' + fmt(total)) + '</span>' +
      '<div class="ag-acts">' +
        '<button class="pa-pg" data-pa-page="' + (cur - 1) + '"' + (cur <= 0 ? ' disabled' : '') + ' aria-label="Página anterior">‹</button>' +
        nums.map(function (n) {
          if (n === '…') return '<span style="padding:0 2px">…</span>';
          return '<button class="pa-pg" data-pa-page="' + n + '"' + (n === cur ? ' aria-current="page"' : '') + '>' + (n + 1) + '</button>';
        }).join('') +
        '<button class="pa-pg" data-pa-page="' + (cur + 1) + '"' + (cur >= pages - 1 ? ' disabled' : '') + ' aria-label="Página siguiente">›</button>' +
      '</div>' +
      '<label style="display:flex;gap:6px;align-items:center">Por página <select class="ag-in" id="pa-limit">' +
        [25, 50, 100].map(function (n) { return '<option value="' + n + '"' + (n === state.limit ? ' selected' : '') + '>' + n + '</option>'; }).join('') +
      '</select></label>' +
    '</div>';
  }

  function render() {
    var root = state.root;
    if (!root) return;
    if (state.error === 'forbidden') {
      root.innerHTML = '<div class="ag-wrap"><div class="ag-card"><div class="ag-empty">Solo el equipo de predictable.ai puede ver las cuentas de la plataforma.</div></div></div>';
      return;
    }
    var d = state.data;
    var s = (d && d.summary) || {};
    var hadFocus = document.activeElement && document.activeElement.id === 'pa-q';
    var typed = hadFocus ? document.activeElement.value : null;
    var html = '<div class="ag-wrap">' +
      '<section class="ag-card">' +
        '<h3 class="ag-h">Cuentas de Predictable</h3>' +
        '<p class="ag-sub">Todas las cuentas registradas en la plataforma, con su plan, sus créditos y su actividad. Los espacios de tus clientes no aparecen aquí: están en «Mis clientes». Al entrar a una cuenta, el ingreso queda en el registro que la empresa ve.</p>' +
        (d ? kpis(s) : '') +
        '<div class="pa-segs" role="group" aria-label="Filtrar cuentas">' + SEGMENTS.map(function (sg) {
          var n = s[sg[0]];
          if (sg[0] !== 'all' && sg[0] !== state.segment && d && !n) return '';
          return '<button type="button" class="pa-seg" data-pa-seg="' + sg[0] + '" aria-pressed="' + (state.segment === sg[0]) + '">' +
            esc(sg[1]) + (n != null ? '<b>' + esc(fmt(n)) + '</b>' : '') + '</button>';
        }).join('') + '</div>' +
        '<div class="ag-bar">' +
          '<input class="ag-in" type="search" id="pa-q" placeholder="Buscar por correo, nombre o empresa" value="' + esc(state.q) + '" style="flex:1 1 260px" aria-label="Buscar cuentas">' +
          '<select class="ag-in" id="pa-sort" aria-label="Ordenar">' + SORTS.map(function (o) {
            return '<option value="' + o[0] + '"' + (o[0] === state.sort ? ' selected' : '') + '>' + esc(o[1]) + '</option>';
          }).join('') + '</select>' +
          '<button class="btn btn-ghost btn-sm" id="pa-csv"' + (d && d.total ? '' : ' disabled') + '>Exportar CSV</button>' +
        '</div>';
    if (state.error) {
      html += '<div class="ag-empty">No se pudieron cargar las cuentas: ' + esc(state.error) + '</div>';
    } else if (!d) {
      html += '<div class="ag-empty">Cargando…</div>';
    } else if (!d.rows.length) {
      html += '<div class="ag-empty">' + (state.q || state.segment !== 'all' ? 'Ninguna cuenta coincide con el filtro.' : 'Todavía no hay cuentas registradas.') + '</div>';
    } else {
      html += '<div class="ag-tw' + (state.loading ? ' pa-loading' : '') + '"><table class="ag-t pa-t"><thead><tr>' +
        '<th>Cuenta</th><th>Plan</th><th class="ag-num">Créditos</th><th class="ag-num">Consumo 30 días</th><th>Renovación</th><th>Último acceso</th><th></th>' +
        '</tr></thead><tbody>' + d.rows.map(rowHtml).join('') + '</tbody></table></div>' +
        pagerHtml(d.total || 0);
    }
    html += '<div style="font-size:11.5px;color:var(--ink-3);margin-top:10px">El MRR suma solo Starter por Stripe a precio de lista (97 USD/mes o 924 USD/año); Growth es un servicio a medida y se cuenta sin monto. «Saldo bajo» = menos de 100 créditos.</div>' +
      '</section></div>';
    root.innerHTML = html;
    bind();
    if (hadFocus) {
      var q = root.querySelector('#pa-q');
      if (q) { if (typed != null) q.value = typed; q.focus(); q.setSelectionRange(q.value.length, q.value.length); }
    }
  }

  function bind() {
    var root = state.root;
    root.querySelectorAll('[data-pa-seg]').forEach(function (b) {
      b.addEventListener('click', function () {
        state.segment = b.getAttribute('data-pa-seg');
        state.page = 0; state.open = {};
        load();
      });
    });
    var q = root.querySelector('#pa-q');
    if (q) q.addEventListener('input', function () {
      clearTimeout(searchTimer);
      var v = q.value.trim();
      searchTimer = setTimeout(function () {
        if (v === state.q) return;
        state.q = v; state.page = 0; state.open = {};
        load();
      }, 350);
    });
    var sort = root.querySelector('#pa-sort');
    if (sort) sort.addEventListener('change', function () { state.sort = sort.value; state.page = 0; state.open = {}; load(); });
    var lim = root.querySelector('#pa-limit');
    if (lim) lim.addEventListener('change', function () { state.limit = parseInt(lim.value, 10) || 25; state.page = 0; state.open = {}; load(); });
    root.querySelectorAll('[data-pa-page]').forEach(function (b) {
      b.addEventListener('click', function () {
        state.page = parseInt(b.getAttribute('data-pa-page'), 10) || 0;
        state.open = {};
        load();
        var top = root.querySelector('.ag-card');
        if (top && top.scrollIntoView) top.scrollIntoView({ block: 'start', behavior: 'smooth' });
      });
    });
    root.querySelectorAll('[data-pa-detail]').forEach(function (b) {
      b.addEventListener('click', function () {
        var id = b.getAttribute('data-pa-detail');
        if (state.open[id]) { delete state.open[id]; render(); return; }
        loadActivity(id);
      });
    });
    root.querySelectorAll('[data-pa-grant]').forEach(function (b) {
      b.addEventListener('click', function () {
        var id = b.getAttribute('data-pa-grant');
        var a = ((state.data && state.data.rows) || []).find(function (x) { return x.user_id === id; });
        if (!a) return;
        openGrant({ user_id: a.user_id, name: a.company || a.full_name || a.email, email: a.email, balance: a.balance }, function (res) {
          a.balance = res.balance;
          if (state.open[id]) loadActivity(id); else render();
        });
      });
    });
    root.querySelectorAll('[data-pa-copy]').forEach(function (b) {
      b.addEventListener('click', function () {
        var email = b.getAttribute('data-pa-copy');
        if (!email) return;
        var done = function () { toast('Correo copiado.', 'success'); };
        if (navigator.clipboard && navigator.clipboard.writeText) navigator.clipboard.writeText(email).then(done, function () { toast(email); });
        else toast(email);
      });
    });
    root.querySelectorAll('[data-pa-enter]').forEach(function (b) {
      b.addEventListener('click', async function () {
        if (!global.Workspace || !global.Workspace.enterAccount) return;
        var label = b.textContent;
        b.disabled = true;
        b.textContent = 'Abriendo…';
        try {
          await global.Workspace.enterAccount({ user_id: b.getAttribute('data-pa-enter') });
        } catch (e) {
          b.disabled = false;
          b.textContent = label;
          toast('No se pudo entrar a la cuenta: ' + (e.message || e), 'error');
        }
      });
    });
    var csv = root.querySelector('#pa-csv');
    if (csv) csv.addEventListener('click', function () { exportCsv(csv); });
  }

  // ── CSV del filtro actual ──────────────────────────────────────────────
  function csvCell(v) {
    var s = v == null ? '' : String(v);
    if (/^[=+\-@\t\r]/.test(s)) s = "'" + s;
    return /[",;\n\r]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s;
  }
  async function exportCsv(btn) {
    btn.disabled = true;
    var label = btn.textContent;
    btn.textContent = 'Preparando…';
    try {
      var rows = [], offset = 0, total = Infinity;
      while (offset < total && offset < 10000) {
        var d = await fetchPage(offset, 1000);
        total = d.total || 0;
        rows = rows.concat(d.rows || []);
        if (!d.rows || !d.rows.length) break;
        offset += d.rows.length;
      }
      var head = ['Correo', 'Nombre', 'Empresa', 'Plan', 'Facturación', 'Estado de la suscripción', 'Cancela al renovar',
        'Créditos', 'Créditos del plan', 'Ilimitada', 'Consumo 30 días', 'Renovación', 'Prueba vence', 'Agencia', 'Espacios',
        'Registro', 'Último acceso', 'Correo confirmado'];
      var lines = [head.map(csvCell).join(',')];
      rows.forEach(function (a) {
        lines.push([a.email, a.full_name, a.company, (PLAN[a.plan] || PLAN.free).label,
          a.billing_interval === 'year' ? 'Anual' : (a.billing_interval === 'month' ? 'Mensual' : ''),
          a.sub_status ? (SUB_STATUS[a.sub_status] || a.sub_status) : '', a.cancel_at_period_end ? 'Sí' : '',
          a.unlimited ? '' : a.balance, a.unlimited ? '' : a.plan_balance, a.unlimited ? 'Sí' : '',
          a.spent_30d || 0, a.current_period_end ? a.current_period_end.slice(0, 10) : '',
          a.trial_expires_at ? a.trial_expires_at.slice(0, 10) : '', a.is_agency ? 'Sí' : '', a.workspaces || 0,
          a.created_at ? a.created_at.slice(0, 10) : '', a.last_sign_in_at ? a.last_sign_in_at.slice(0, 10) : '',
          a.email_confirmed ? 'Sí' : 'No'].map(csvCell).join(','));
      });
      var blob = new Blob(['﻿' + lines.join('\r\n') + '\r\n'], { type: 'text/csv;charset=utf-8' });
      var link = document.createElement('a');
      link.href = URL.createObjectURL(blob);
      link.download = 'cuentas-predictable_' + new Date().toISOString().slice(0, 10) + '.csv';
      document.body.appendChild(link);
      link.click();
      setTimeout(function () { URL.revokeObjectURL(link.href); link.remove(); }, 1000);
      if (total > 10000) toast('Se exportaron las primeras 10.000 cuentas. Afina el filtro para el resto.', 'info');
    } catch (e) {
      toast('No se pudo exportar: ' + (e.message || e), 'error');
    }
    btn.disabled = false;
    btn.textContent = label;
  }

  // ── Sumar créditos ─────────────────────────────────────────────────────
  // Diálogo propio (montado en <body>): saldo actual, cantidad con atajos,
  // nota opcional y el saldo resultante antes de confirmar. El servidor
  // revalida que quien suma sea del equipo y que la cuenta no sea ilimitada.
  var GRANT_PRESETS = [100, 500, 1000, 5000];
  var GRANT_MAX = 1000000;
  function el(tag, attrs, text) {
    var n = document.createElement(tag);
    Object.keys(attrs || {}).forEach(function (k) {
      if (k === 'style') n.style.cssText = attrs[k]; else n.setAttribute(k, attrs[k]);
    });
    if (text != null) n.textContent = text;
    return n;
  }
  function openGrant(target, onDone) {
    if (!target || !target.user_id || !sb()) return;
    var prev = document.getElementById('pa-grant-dlg');
    if (prev) prev.remove();
    var lastFocus = document.activeElement;
    var balance = Number(target.balance || 0);

    var overlay = el('div', { id: 'pa-grant-dlg', style: 'position:fixed;inset:0;z-index:10000;display:flex;align-items:center;justify-content:center;background:rgba(0,0,0,.45);padding:16px' });
    var box = el('div', { role: 'dialog', 'aria-modal': 'true', 'aria-labelledby': 'pa-grant-h', class: 'ag-card', style: 'width:100%;max-width:420px;background:var(--surface);border:1px solid var(--border);border-radius:16px;padding:20px;box-shadow:0 20px 60px rgba(0,0,0,.35)' });
    box.appendChild(el('h3', { id: 'pa-grant-h', class: 'ag-h', style: 'margin:0 0 4px' }, 'Sumar créditos'));
    box.appendChild(el('div', { style: 'font-weight:600' }, target.name || target.email || ''));
    if (target.email && target.email !== target.name) box.appendChild(el('div', { class: 'pa-sub' }, target.email));
    box.appendChild(el('div', { style: 'margin:12px 0 10px;font-size:13px' }, 'Saldo actual: ' + fmt(balance) + ' créditos'));

    var presets = el('div', { style: 'display:flex;gap:6px;flex-wrap:wrap;margin-bottom:8px' });
    var amount = el('input', { type: 'number', min: '1', max: String(GRANT_MAX), step: '1', class: 'ag-in', placeholder: 'Cantidad', 'aria-label': 'Créditos a sumar', style: 'width:100%' });
    GRANT_PRESETS.forEach(function (n) {
      var b = el('button', { type: 'button', class: 'btn btn-ghost btn-sm' }, '+' + fmt(n));
      b.addEventListener('click', function () { amount.value = String(n); update(); amount.focus(); });
      presets.appendChild(b);
    });
    box.appendChild(presets);
    box.appendChild(amount);
    var note = el('input', { type: 'text', maxlength: '300', class: 'ag-in', placeholder: 'Nota (opcional): motivo o acuerdo', 'aria-label': 'Nota', style: 'width:100%;margin-top:8px' });
    box.appendChild(note);
    var after = el('div', { class: 'pa-sub', style: 'margin-top:10px', 'aria-live': 'polite' }, '');
    box.appendChild(after);
    box.appendChild(el('div', { class: 'pa-sub', style: 'margin-top:4px' }, 'Son créditos que no vencen y quedan en los movimientos de la cuenta.'));
    var err = el('div', { role: 'alert', style: 'color:var(--red);font-size:12.5px;margin-top:8px' }, '');
    box.appendChild(err);
    var acts = el('div', { class: 'ag-acts', style: 'justify-content:flex-end;margin-top:14px' });
    var cancel = el('button', { type: 'button', class: 'btn btn-ghost btn-sm' }, 'Cancelar');
    var ok = el('button', { type: 'button', class: 'btn btn-primary btn-sm', disabled: 'disabled' }, 'Sumar créditos');
    acts.appendChild(cancel);
    acts.appendChild(ok);
    box.appendChild(acts);
    overlay.appendChild(box);
    document.body.appendChild(overlay);

    function value() {
      var v = Math.floor(Number(amount.value));
      return isFinite(v) && v > 0 && v <= GRANT_MAX ? v : 0;
    }
    function update() {
      var v = value();
      ok.disabled = !v;
      after.textContent = v ? 'Nuevo saldo: ' + fmt(balance + v) + ' créditos' : '';
      err.textContent = '';
    }
    function close() {
      overlay.remove();
      document.removeEventListener('keydown', onKey);
      if (lastFocus && lastFocus.focus) lastFocus.focus();
    }
    function onKey(ev) {
      if (ev.key === 'Escape') close();
      if (ev.key === 'Enter' && document.activeElement !== cancel && value()) submit();
    }
    async function submit() {
      var v = value();
      if (!v || ok.disabled) return;
      ok.disabled = true;
      ok.textContent = 'Sumando…';
      var r = await sb().rpc('platform_grant_credits', { p_user_id: target.user_id, p_amount: v, p_note: note.value.trim() || null });
      if (r.error) {
        var m = r.error.message || '';
        err.textContent = /unlimited/.test(m) ? 'Esta cuenta tiene créditos ilimitados.'
          : /42501|autorizado/i.test(m) ? 'Solo el equipo de predictable.ai puede sumar créditos.'
          : /invalid_amount/.test(m) ? 'La cantidad debe estar entre 1 y ' + fmt(GRANT_MAX) + '.'
          : /PGRST202|Could not find the function/i.test(m) ? 'Falta aplicar la migración de créditos en la base.'
          : 'No se pudieron sumar los créditos: ' + m;
        ok.disabled = false;
        ok.textContent = 'Sumar créditos';
        return;
      }
      var res = r.data || {};
      close();
      toast('Se sumaron ' + fmt(v) + ' créditos. Nuevo saldo: ' + fmt(res.balance) + '.', 'success');
      if (onDone) onDone({ granted: v, balance: Number(res.balance) });
    }
    amount.addEventListener('input', update);
    cancel.addEventListener('click', close);
    ok.addEventListener('click', submit);
    overlay.addEventListener('click', function (ev) { if (ev.target === overlay) close(); });
    document.addEventListener('keydown', onKey);
    setTimeout(function () { amount.focus(); }, 30);
  }

  // ── Entrada ────────────────────────────────────────────────────────────
  function show() {
    if (!global.currentUser) {
      document.addEventListener('predictable:profile-ready', show, { once: true });
      return;
    }
    state.root = document.getElementById('accounts-shell');
    if (!state.root || !sb()) return;
    injectCss();
    load();
  }

  global.PlatformAccounts = { show: show, openGrant: openGrant };
})(window);
