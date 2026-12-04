/**
 * js/crm-home.js — El CRM en el dashboard (2026-12-04, pedido del dueño:
 * «next steps que se reflejan en el dashboard»).
 *
 * Tarjeta #dashboard-crm-shell debajo del flujo del dashboard: mi pipeline
 * abierto y ponderado, lo ganado este mes contra mi cuota, mis próximos pasos
 * (vencidos primero) y mis tareas de hoy. Lee con el RLS del usuario y cuenta
 * con js/crm-metrics.js; si el CRM no está o una consulta falla, la tarjeta no
 * se muestra (nunca un cero inventado). Cada fila abre la ficha en el CRM.
 */
(function (global) {
  'use strict';

  var esc = global.escHtml || function (v) {
    return String(v == null ? '' : v).replace(/[&<>"']/g, function (c) { return ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]; });
  };
  var loading = false, lastAt = 0;

  function sb() { return global.supabaseClient; }
  function loc() { return global.i18n ? global.i18n.locale() : 'es-MX'; }
  function money(n, cur) {
    try { return new Intl.NumberFormat(loc(), { style: 'currency', currency: cur || 'USD', notation: Math.abs(n) >= 10000 ? 'compact' : 'standard', maximumFractionDigits: Math.abs(n) >= 10000 ? 1 : 0 }).format(n || 0); }
    catch (e) { return (cur || '') + ' ' + Math.round(n || 0); }
  }
  function today() { var d = new Date(); return d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0') + '-' + String(d.getDate()).padStart(2, '0'); }
  function fmtDate(d) { var t = new Date(d + 'T12:00:00'); return isNaN(t.getTime()) ? '' : t.toLocaleDateString(loc(), { day: 'numeric', month: 'short' }); }

  async function load() {
    var host = document.getElementById('dashboard-crm-shell');
    var M = global.CRMMetrics;
    if (!host || !sb() || !M || loading) return;
    if (Date.now() - lastAt < 20000 && host.innerHTML) return;
    loading = true;
    try {
      var s = await sb().auth.getSession();
      var uid = s && s.data && s.data.session && s.data.session.user && s.data.session.user.id;
      if (!uid) return;
      var end = new Date(); end.setHours(23, 59, 59, 999);
      var res = await Promise.all([
        sb().from('crm_stages').select('id, user_id, name, kind, probability, position').limit(2000),
        sb().from('crm_opportunities').select('id, user_id, owner_id, name, stage_id, amount, currency, close_date, closed_at, created_at, probability, next_step, next_step_at, company:crm_companies(name)')
          .or('owner_id.eq.' + uid + ',and(owner_id.is.null,user_id.eq.' + uid + ')').order('updated_at', { ascending: false }).limit(1000),
        sb().from('crm_tasks').select('id, title, due_at').is('done_at', null).lte('due_at', end.toISOString())
          .or('assignee_id.eq.' + uid + ',and(assignee_id.is.null,user_id.eq.' + uid + ')').order('due_at', { ascending: true }).limit(20),
        sb().from('crm_quotas').select('month, currency, amount').eq('user_id', uid).eq('month', today().slice(0, 8) + '01').maybeSingle(),
      ]);
      if (res[0].error || res[1].error) { host.innerHTML = ''; return; } // sin CRM Pro todavía: no se muestra
      var stages = res[0].data || [];
      var opps = res[1].data || [];
      var tasks = (!res[2].error && res[2].data) || [];
      var quota = !res[3].error ? res[3].data : null;
      if (!opps.length && !tasks.length) { host.innerHTML = ''; return; }
      var cur = M.primaryCurrency(opps, stages, quota ? quota.currency : 'USD');
      var b = M.periodBounds('month');
      var sum = M.summary(opps, stages, { from: b.from, to: b.to, currency: cur });
      var steps = M.upcomingSteps(opps, stages, { today: today(), days: 7 });
      var t = today();
      var lateSteps = steps.filter(function (o) { return o.next_step_at < t; }).length;
      var qa = quota && quota.currency === cur ? Number(quota.amount) : null;
      var att = qa ? Math.round(sum.won_amount / qa * 100) : null;

      var h = '<section class="dcrm"><header class="dcrm-h"><div><div class="dcrm-t">Tu CRM</div><div class="dcrm-s">Tus oportunidades, próximos pasos y tareas de hoy</div></div>' +
        '<button type="button" class="btn btn-ghost btn-sm" data-dcrm="open">Abrir el CRM</button></header>' +
        '<div class="dcrm-kpis">' +
        '<div class="dcrm-kpi"><span>Pipeline abierto</span><b>' + esc(money(sum.open_amount, cur)) + '</b><small>' + esc(sum.open_count === 1 ? '1 oportunidad' : sum.open_count + ' oportunidades') + '</small></div>' +
        '<div class="dcrm-kpi"><span>Ponderado</span><b>' + esc(money(sum.weighted_amount, cur)) + '</b><small>Por probabilidad de etapa</small></div>' +
        '<div class="dcrm-kpi"><span>Ganado este mes</span><b>' + esc(money(sum.won_amount, cur)) + '</b><small>' + (att != null ? '<span class="dcrm-meter" aria-hidden="true"><i style="width:' + Math.min(100, att) + '%"></i></span> ' + esc(att + ' % de tu cuota') : esc(sum.won_count === 1 ? '1 ganada' : sum.won_count + ' ganadas')) + '</small></div>' +
        '<div class="dcrm-kpi"><span>Pendiente hoy</span><b' + (lateSteps ? ' class="dcrm-late"' : '') + '>' + esc(String(lateSteps + tasks.length)) + '</b><small>' + esc((lateSteps === 1 ? '1 paso vencido' : lateSteps + ' pasos vencidos') + ' · ' + (tasks.length === 1 ? '1 tarea' : tasks.length + ' tareas')) + '</small></div>' +
        '</div><div class="dcrm-cols"><div><div class="dcrm-sub">Próximos pasos</div>';
      if (!steps.length) h += '<p class="dcrm-empty">Sin próximos pasos en los próximos 7 días. Agrégalos en la ficha de cada oportunidad.</p>';
      else {
        h += '<ul class="dcrm-list">' + steps.slice(0, 6).map(function (o) {
          var late = o.next_step_at < t, isToday = o.next_step_at === t;
          return '<li><button type="button" data-dcrm="opp" data-id="' + esc(o.id) + '"><span class="dcrm-date' + (late ? ' dcrm-late' : isToday ? ' dcrm-today' : '') + '">' + esc(late ? 'Vencido' : isToday ? 'Hoy' : fmtDate(o.next_step_at)) + '</span>' +
            '<span class="dcrm-what"><b>' + esc(o.next_step || 'Próximo paso sin descripción') + '</b><small>' + esc(o.name + (o.company && o.company.name ? ' · ' + o.company.name : '')) + '</small></span></button></li>';
        }).join('') + '</ul>';
      }
      h += '</div><div><div class="dcrm-sub">Tareas de hoy</div>';
      if (!tasks.length) h += '<p class="dcrm-empty">Nada vencido ni para hoy.</p>';
      else {
        h += '<ul class="dcrm-list">' + tasks.slice(0, 6).map(function (x) {
          var late = new Date(x.due_at) < new Date() && new Date(x.due_at).toDateString() !== new Date().toDateString();
          return '<li><button type="button" data-dcrm="tasks"><span class="dcrm-date' + (late ? ' dcrm-late' : ' dcrm-today') + '">' + esc(late ? 'Vencida' : 'Hoy') + '</span><span class="dcrm-what"><b>' + esc(x.title) + '</b></span></button></li>';
        }).join('') + '</ul>';
      }
      h += '</div></div></section>';
      host.innerHTML = h;
      lastAt = Date.now();
    } catch (e) {
      host.innerHTML = '';
    } finally { loading = false; }
  }

  function onClick(e) {
    var b = e.target.closest('[data-dcrm]');
    if (!b || !global.crm) return;
    var k = b.getAttribute('data-dcrm');
    if (k === 'opp') global.crm.openOpportunity(b.getAttribute('data-id'));
    else if (k === 'tasks') global.crm.goTo('tasks');
    else global.crm.goTo('home');
  }

  function ensureStyle() {
    if (document.getElementById('dcrm-style')) return;
    var st = document.createElement('style');
    st.id = 'dcrm-style';
    st.textContent = [
      '#dashboard-crm-shell:empty{display:none}',
      '.dcrm{background:var(--surface);border:1px solid var(--hair);border-radius:var(--r-lg);padding:16px 18px;display:flex;flex-direction:column;gap:12px}',
      '.dcrm-h{display:flex;justify-content:space-between;gap:12px;align-items:flex-start}',
      '.dcrm-t{font-size:15px;font-weight:700;color:var(--ink)}.dcrm-s{font-size:12px;color:var(--ink-3)}',
      '.dcrm-kpis{display:grid;grid-template-columns:repeat(4,minmax(0,1fr));gap:10px}',
      '.dcrm-kpi{display:flex;flex-direction:column;gap:2px;padding:10px 12px;border-radius:var(--r-md);background:var(--surface2);min-width:0}',
      '.dcrm-kpi span{font-size:11.5px;color:var(--ink-3);font-weight:600}.dcrm-kpi b{font-size:19px;color:var(--ink);font-variant-numeric:tabular-nums}',
      '.dcrm-kpi small{font-size:11.5px;color:var(--ink-3);display:flex;gap:6px;align-items:center}',
      '.dcrm-meter{display:inline-block;width:44px;height:5px;border-radius:999px;background:var(--surface3);overflow:hidden}.dcrm-meter i{display:block;height:100%;background:var(--accent);border-radius:999px}',
      '.dcrm-cols{display:grid;grid-template-columns:minmax(0,1.4fr) minmax(0,1fr);gap:14px}',
      '.dcrm-sub{font-size:12px;font-weight:700;color:var(--ink-2);margin-bottom:6px}',
      '.dcrm-list{list-style:none;margin:0;padding:0;display:flex;flex-direction:column;gap:4px}',
      '.dcrm-list button{display:flex;gap:10px;align-items:flex-start;width:100%;text-align:left;border:0;background:transparent;font:inherit;color:var(--ink);padding:6px 8px;border-radius:var(--r-sm);cursor:pointer}',
      '.dcrm-list button:hover,.dcrm-list button:focus-visible{background:var(--surface2)}',
      '.dcrm-date{flex:0 0 64px;font-size:11.5px;font-weight:700;color:var(--ink-3);padding-top:1px}',
      '.dcrm-what{display:flex;flex-direction:column;min-width:0}.dcrm-what b{font-size:13px;font-weight:600}.dcrm-what small{font-size:11.5px;color:var(--ink-3)}',
      '.dcrm-late{color:var(--red)!important}.dcrm-today{color:var(--accent)!important}',
      '.dcrm-empty{font-size:12.5px;color:var(--ink-3);margin:0}',
      '@media (max-width:840px){.dcrm-kpis{grid-template-columns:repeat(2,minmax(0,1fr))}.dcrm-cols{grid-template-columns:1fr}}',
    ].join('\n');
    document.head.appendChild(st);
  }

  function boot() {
    var host = document.getElementById('dashboard-crm-shell');
    if (!host) return;
    ensureStyle();
    host.addEventListener('click', onClick);
    var page = document.getElementById('page-dashboard');
    var run = function () { if (!page || page.classList.contains('active')) load(); };
    setTimeout(run, 1200);
    if (page) new MutationObserver(function () { if (page.classList.contains('active')) { lastAt = 0; load(); } }).observe(page, { attributes: true, attributeFilter: ['class'] });
  }

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', boot);
  else boot();
  global.crmHome = { refresh: function () { lastAt = 0; return load(); } };
})(window);
