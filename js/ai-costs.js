/**
 * js/ai-costs.js — «Costos de IA» (pestaña de Clientes, solo el equipo).
 * ─────────────────────────────────────────────────────────────────────────────
 * Control de costos (2026-12-08, pedido del dueño): cuánto le cuesta de verdad
 * a la plataforma cada función con IA y cada cuenta, en USD, junto a los
 * créditos que esa cuenta gastó. Los datos salen de public.llm_usage (una fila
 * por llamada a Claude / OpenAI / Perplexity que escribe _shared/llm.ts con
 * los tokens y las búsquedas que informó el proveedor) por la RPC
 * llm_usage_report, que valida que quien la pide sea del equipo.
 *
 * El «ingreso estimado» de una cuenta es lo que valen sus créditos gastados al
 * precio de Starter (97 USD / 1.500 créditos): sirve para ver si una función o
 * una cuenta cuesta más de lo que cobra. No es facturación real.
 */
(function (global) {
  'use strict';

  var CREDIT_USD = 97 / 1500;
  var esc = global.escHtml || function (v) {
    return String(v == null ? '' : v).replace(/[&<>"']/g, function (c) { return ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]; });
  };
  function sb() { return global.supabaseClient; }
  function locale() { return global.i18n ? global.i18n.locale() : 'es-MX'; }
  function fmt(n) { return Number(n || 0).toLocaleString(locale()); }
  function usd(n, digits) {
    var v = Number(n || 0);
    var d = digits != null ? digits : (Math.abs(v) < 1 ? 3 : 2);
    return 'US$ ' + v.toLocaleString(locale(), { minimumFractionDigits: d, maximumFractionDigits: d });
  }

  var RANGES = [
    ['1', 'Hoy'], ['7', 'Últimos 7 días'], ['30', 'Últimos 30 días'], ['90', 'Últimos 90 días'],
  ];

  var state = { root: null, days: '7', data: null, error: null, loading: false, seq: 0 };

  function injectCss() {
    if (global.Agency && global.Agency.ensureCss) global.Agency.ensureCss();
    if (document.getElementById('aic-css')) return;
    var s = document.createElement('style');
    s.id = 'aic-css';
    s.textContent =
      '.aic-kpis{display:grid;grid-template-columns:repeat(auto-fit,minmax(160px,1fr));gap:10px;margin:12px 0}' +
      '.aic-kpi{border:1px solid var(--border);border-radius:12px;padding:10px 12px;background:var(--surface)}' +
      '.aic-kpi b{display:block;font-size:20px;font-weight:700;color:var(--ink)}' +
      '.aic-kpi span{font-size:12px;color:var(--ink-3)}' +
      '.aic-bad{color:var(--danger,#d64545);font-weight:600}' +
      '.aic-ok{color:var(--success,#1f9d55)}' +
      '.aic-note{font-size:12px;color:var(--ink-3);margin-top:8px}' +
      '.aic-days{display:flex;align-items:flex-end;gap:3px;height:70px;margin:8px 0 2px}' +
      '.aic-day{flex:1;min-width:3px;background:var(--accent,var(--ink-3));border-radius:3px 3px 0 0;opacity:.8}';
    document.head.appendChild(s);
  }

  async function load() {
    var seq = ++state.seq;
    state.loading = true; state.error = null;
    render();
    try {
      var since = new Date();
      if (state.days === '1') since.setHours(0, 0, 0, 0);
      else since = new Date(Date.now() - Number(state.days) * 86400000);
      var r = await sb().rpc('llm_usage_report', { p_since: since.toISOString(), p_until: new Date().toISOString() });
      if (seq !== state.seq) return;
      if (r.error) {
        state.error = /forbidden|42501/i.test(r.error.message || '') ? 'forbidden' : (r.error.message || 'error');
        state.data = null;
      } else {
        state.data = r.data || null;
      }
    } catch (e) {
      if (seq === state.seq) state.error = e.message || String(e);
    } finally {
      if (seq === state.seq) { state.loading = false; render(); }
    }
  }

  function fnLabel(row) {
    return row.function_name + (row.label ? ' · ' + row.label : '');
  }

  function render() {
    var root = state.root;
    if (!root) return;
    if (state.error === 'forbidden') {
      root.innerHTML = '<div class="ag-wrap"><div class="ag-card"><div class="ag-empty">Solo el equipo de predictable.ai puede ver los costos de IA.</div></div></div>';
      return;
    }
    var d = state.data;
    var t = (d && d.totals) || {};
    var html = '<div class="ag-wrap"><section class="ag-card">' +
      '<h3 class="ag-h">Costos de IA</h3>' +
      '<p class="ag-sub">Lo que cuesta de verdad cada llamada a Claude, OpenAI y Perplexity, según los tokens y las búsquedas que informa cada proveedor. Se registra desde el 8 de diciembre de 2026; lo anterior solo está en la consola de cada proveedor.</p>' +
      '<div class="ag-bar"><select class="ag-in" id="aic-days" aria-label="Período">' + RANGES.map(function (o) {
        return '<option value="' + o[0] + '"' + (o[0] === state.days ? ' selected' : '') + '>' + esc(o[1]) + '</option>';
      }).join('') + '</select>' +
      '<button class="btn btn-ghost btn-sm" id="aic-reload"' + (state.loading ? ' disabled' : '') + '>Actualizar</button></div>';

    if (state.error) {
      html += '<div class="ag-empty">No se pudieron cargar los costos: ' + esc(state.error) + '</div>';
    } else if (!d) {
      html += '<div class="ag-empty">Cargando…</div>';
    } else if (!t.calls) {
      html += '<div class="ag-empty">Todavía no hay llamadas registradas en este período.</div>';
    } else {
      var calls = Number(t.calls) || 0;
      html += '<div class="aic-kpis">' +
        '<div class="aic-kpi"><b>' + esc(usd(t.cost_usd, 2)) + '</b><span>Costo total</span></div>' +
        '<div class="aic-kpi"><b>' + esc(fmt(calls)) + '</b><span>Llamadas</span></div>' +
        '<div class="aic-kpi"><b>' + esc(usd(calls ? t.cost_usd / calls : 0, 3)) + '</b><span>Costo por llamada</span></div>' +
        '<div class="aic-kpi"><b>' + esc(fmt(t.web_searches)) + '</b><span>Búsquedas web</span></div>' +
        '</div>';
      var days = Array.isArray(d.by_day) ? d.by_day : [];
      if (days.length > 1) {
        var max = Math.max.apply(null, days.map(function (x) { return Number(x.cost_usd) || 0; })) || 1;
        html += '<div class="aic-days" role="img" aria-label="Costo por día">' + days.map(function (x) {
          var h = Math.max(2, Math.round((Number(x.cost_usd) || 0) / max * 70));
          return '<div class="aic-day" style="height:' + h + 'px" title="' + esc(x.day + ': ' + usd(x.cost_usd, 2)) + '"></div>';
        }).join('') + '</div>';
      }

      html += '<h4 class="ag-h" style="margin-top:16px">Por función</h4>' +
        '<div class="ag-tw"><table class="ag-t"><thead><tr>' +
        '<th>Función</th><th>Motor</th><th class="ag-num">Llamadas</th><th class="ag-num">Costo por llamada</th><th class="ag-num">Búsquedas</th><th class="ag-num">Cuentas</th><th class="ag-num">Total</th>' +
        '</tr></thead><tbody>' + (d.by_function || []).map(function (f) {
          var n = Number(f.calls) || 0;
          return '<tr><td class="notranslate">' + esc(fnLabel(f)) + '</td><td class="notranslate">' + esc(f.engine + ' · ' + f.model) + '</td>' +
            '<td class="ag-num">' + esc(fmt(n)) + '</td>' +
            '<td class="ag-num">' + esc(usd(n ? f.cost_usd / n : 0, 3)) + '</td>' +
            '<td class="ag-num">' + esc(fmt(f.web_searches)) + '</td>' +
            '<td class="ag-num">' + esc(fmt(f.accounts)) + '</td>' +
            '<td class="ag-num"><b>' + esc(usd(f.cost_usd, 2)) + '</b></td></tr>';
        }).join('') + '</tbody></table></div>';

      html += '<h4 class="ag-h" style="margin-top:16px">Por cuenta</h4>' +
        '<div class="ag-tw"><table class="ag-t"><thead><tr>' +
        '<th>Cuenta</th><th>Plan</th><th class="ag-num">Costo de IA</th><th class="ag-num">Créditos gastados</th><th class="ag-num">Ingreso estimado</th><th class="ag-num">Margen</th>' +
        '</tr></thead><tbody>' + (d.by_account || []).map(function (a) {
          var cost = Number(a.cost_usd) || 0;
          var rev = (Number(a.credits_used) || 0) * CREDIT_USD;
          var margin = rev - cost;
          var who = a.email || (a.user_id ? String(a.user_id).slice(0, 8) : 'Sin cuenta (procesos internos)');
          var plan = a.unlimited ? 'Ilimitada' : (a.plan === 'starter' ? 'Starter' : a.plan === 'growth' ? 'Growth' : 'Sin plan');
          return '<tr><td' + (a.email ? ' class="notranslate"' : '') + '>' + esc(who) + '</td><td>' + esc(plan) + '</td>' +
            '<td class="ag-num">' + esc(usd(cost, 2)) + '</td>' +
            '<td class="ag-num">' + esc(fmt(a.credits_used)) + '</td>' +
            '<td class="ag-num">' + esc(usd(rev, 2)) + '</td>' +
            '<td class="ag-num ' + (margin < 0 ? 'aic-bad' : 'aic-ok') + '">' + esc(usd(margin, 2)) + '</td></tr>';
        }).join('') + '</tbody></table></div>' +
        '<p class="aic-note">Ingreso estimado = créditos gastados × 0,065 USD (precio de Starter: 97 USD por 1.500 créditos). Una cuenta ilimitada o un espacio de cliente gasta sin pagar: todo su costo es de la plataforma.</p>';
    }
    html += '</section></div>';
    root.innerHTML = html;
    var sel = root.querySelector('#aic-days');
    if (sel) sel.addEventListener('change', function () { state.days = sel.value; load(); });
    var btn = root.querySelector('#aic-reload');
    if (btn) btn.addEventListener('click', load);
  }

  function show() {
    injectCss();
    state.root = document.getElementById('aicosts-shell');
    if (!state.root) return;
    render();
    load();
  }

  global.AICosts = { show: show };
})(window);
