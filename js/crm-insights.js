/**
 * js/crm-insights.js — «Resumen» y «Pronóstico» del CRM (2026-12-04).
 *
 * Solo pinta: los números salen de js/crm-metrics.js (cubierto por
 * _shared/crm-metrics.test.ts) y el estado lo pasa js/crm.js con ctx().
 * Reglas: montos por moneda (nunca mezclados ni convertidos), sin tasa ni
 * ticket sin oportunidades cerradas («—», nunca un 0 inventado), barras de un
 * solo tono con la tabla de datos al lado para quien no ve el gráfico.
 */
(function (global) {
  'use strict';

  var PERIODS = [
    ['month', 'Este mes'], ['last_month', 'Mes pasado'], ['quarter', 'Este trimestre'], ['90d', 'Últimos 90 días'], ['year', 'Este año'],
  ];

  function M() { return global.CRMMetrics; }
  function monthLabel(key) {
    var d = new Date(key + '-15T12:00:00');
    var loc = global.i18n ? global.i18n.locale() : 'es-MX';
    return d.toLocaleDateString(loc, { month: 'short', year: '2-digit' });
  }
  function pct(v) { return v == null ? '—' : String(v).replace('.', global.i18n && global.i18n.locale() === 'en-US' ? '.' : ',') + ' %'; }

  /** Moneda del tablero: la elegida o la de más dinero abierto. */
  function pickCurrency(c, opps) {
    var s = c.state;
    var list = M().currencies(opps);
    var cur = s.currency && list.indexOf(s.currency) >= 0 ? s.currency : M().primaryCurrency(opps, s.allStages, s.lastCurrency || 'USD');
    return { cur: cur, list: list.length ? list : [cur] };
  }

  function toolbar(c, opts) {
    var s = c.state, esc = c.esc;
    var h = '<div class="crm-toolbar crm-ins-bar">';
    if (opts.period) {
      h += '<div class="crm-seg" role="group" aria-label="Período">' + PERIODS.map(function (p) {
        return '<button type="button" class="' + (s.period === p[0] ? 'on' : '') + '" data-act="set-period" data-period="' + p[0] + '" aria-pressed="' + (s.period === p[0]) + '">' + esc(p[1]) + '</button>';
      }).join('') + '</div>';
    }
    if (opts.currencies.length > 1) {
      h += '<label class="crm-muted crm-ins-cur">Moneda <select class="crm-input crm-select-sm" data-field="currency">' + opts.currencies.map(function (k) {
        return '<option' + (k === opts.cur ? ' selected' : '') + '>' + esc(k) + '</option>';
      }).join('') + '</select></label>';
    }
    return h + '</div>';
  }

  function tile(c, label, value, sub, act) {
    var esc = c.esc;
    var inner = '<span class="crm-kpi-l">' + esc(label) + '</span><span class="crm-kpi-v">' + esc(value) + '</span>' + (sub ? '<span class="crm-kpi-s">' + esc(sub) + '</span>' : '');
    return act ? '<button type="button" class="crm-kpi crm-kpi-btn" ' + act + '>' + inner + '</button>' : '<div class="crm-kpi">' + inner + '</div>';
  }

  /** Cuota del período (solo meses completos) para el filtro de responsable, en la moneda elegida. */
  function quotaInfo(c, monthKeys, cur) {
    var s = c.state;
    var ids;
    if (s.owner === 'me') ids = [s.me.id];
    else if (s.owner) ids = [s.owner];
    else ids = s.people.length ? s.people.map(function (p) { return p.user_id; }) : [s.me.id];
    var total = 0, found = 0, otherCur = false;
    monthKeys.forEach(function (mk) {
      ids.forEach(function (id) {
        var q = c.quotaFor(id, mk);
        if (!q) return;
        if (q.currency !== cur) { otherCur = true; return; }
        total += Number(q.amount) || 0; found++;
      });
    });
    return { amount: found ? total : null, otherCur: otherCur && !found };
  }
  function periodMonths(key) {
    var now = new Date();
    var y = now.getFullYear(), m = now.getMonth();
    var mk = function (yy, mm) { var d = new Date(yy, mm, 1); return d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0'); };
    if (key === 'month') return [mk(y, m)];
    if (key === 'last_month') return [mk(y, m - 1)];
    if (key === 'quarter') { var q = Math.floor(m / 3) * 3; return [mk(y, q), mk(y, q + 1), mk(y, q + 2)]; }
    if (key === 'year') { var out = []; for (var i = 0; i < 12; i++) out.push(mk(y, i)); return out; }
    return null; // 90 días: no calza con meses de cuota
  }

  function oppLine(c, o, extra) {
    var esc = c.esc;
    return '<li><button type="button" class="crm-link" data-act="open-opp" data-id="' + esc(o.id) + '">' + esc(o.name) + '</button>' +
      (o.company ? '<span class="crm-muted"> · ' + esc(o.company.name) + '</span>' : '') +
      (extra ? '<span class="crm-ins-extra">' + extra + '</span>' : '') + '</li>';
  }

  function attentionHtml(c, opps) {
    var esc = c.esc;
    var a = M().attention(opps, c.state.allStages, { today: c.todayStr(), staleDays: 14 });
    var groups = [
      ['overdue_step', 'Próximo paso vencido', 'step_overdue', function (o) { return '<span class="crm-late">' + esc(c.fmtDate(o.next_step_at)) + '</span>'; }],
      ['past_close', 'Fecha de cierre vencida', 'overdue', function (o) { return '<span class="crm-late">' + esc(c.fmtDate(o.close_date)) + '</span>'; }],
      ['stale', 'Sin movimiento hace 14 días o más', '', function (o) { var d = M().idleDays(o); return d != null ? esc(d === 1 ? '1 día' : d + ' días') : ''; }],
      ['no_step', 'Sin próximo paso', 'no_step', function () { return ''; }],
    ];
    var total = groups.reduce(function (n, g) { return n + a[g[0]].length; }, 0);
    var h = '<section class="crm-panel crm-ins-att"><h3>Requiere atención <span class="crm-muted">' + total + '</span></h3>';
    if (!total) return h + '<p class="crm-muted">Todo al día: cada oportunidad abierta tiene su próximo paso y nada está vencido.</p></section>';
    groups.forEach(function (g) {
      var list = a[g[0]];
      if (!list.length) return;
      h += '<div class="crm-ins-grp"><div class="crm-ins-grp-h"><b>' + esc(g[1]) + '</b> <span class="crm-muted">' + list.length + '</span>' +
        (g[2] ? '<button type="button" class="crm-link crm-add" data-act="filter-opps" data-closing="' + g[2] + '">Ver todas</button>' : '') + '</div><ul class="crm-mini crm-ins-list">' +
        list.slice(0, 5).map(function (o) { return oppLine(c, o, g[3](o) + (c.hasTeam() ? ' · ' + esc(c.ownerLabel(o)) : '')); }).join('') + '</ul></div>';
    });
    return h + '</section>';
  }

  function stepsHtml(c, opps) {
    var esc = c.esc;
    var today = c.todayStr();
    var list = M().upcomingSteps(opps, c.state.allStages, { today: today, days: 7 });
    var h = '<section class="crm-panel"><h3>Próximos pasos (7 días) <span class="crm-muted">' + list.length + '</span></h3>';
    if (!list.length) return h + '<p class="crm-muted">No hay próximos pasos con fecha en los próximos 7 días. Agrégalos en la ficha de cada oportunidad: aparecen aquí y en tu dashboard.</p></section>';
    h += '<ul class="crm-steps">';
    list.slice(0, 12).forEach(function (o) {
      var late = o.next_step_at < today, isToday = o.next_step_at === today;
      h += '<li><span class="crm-step-date' + (late ? ' crm-late' : isToday ? ' crm-today' : '') + '">' + esc(late ? 'Vencido · ' + c.fmtDate(o.next_step_at) : isToday ? 'Hoy' : c.fmtDate(o.next_step_at)) + '</span>' +
        '<div class="crm-grow"><button type="button" class="crm-link" data-act="open-opp" data-id="' + esc(o.id) + '">' + esc(o.next_step || 'Próximo paso sin descripción') + '</button>' +
        '<div class="crm-muted">' + esc(o.name) + (o.company ? ' · ' + esc(o.company.name) : '') + (c.hasTeam() ? ' · ' + esc(c.ownerLabel(o)) : '') + '</div></div></li>';
    });
    h += '</ul>';
    if (list.length > 12) h += '<button type="button" class="crm-link crm-add" data-act="filter-opps" data-closing="step_overdue">Ver todos en la tabla</button>';
    return h + '</section>';
  }

  function barRow(c, label, value, max, display, title, sub) {
    var esc = c.esc;
    var w = max > 0 ? Math.max(value > 0 ? 2 : 0, Math.round(value / max * 100)) : 0;
    return '<div class="crm-bar-row" title="' + esc(title || (label + ': ' + display)) + '"><span class="crm-bar-l">' + esc(label) + '</span>' +
      '<span class="crm-bar-track"><span class="crm-bar" style="width:' + w + '%"></span></span><span class="crm-bar-v">' + esc(display) + (sub ? ' <span class="crm-muted">' + esc(sub) + '</span>' : '') + '</span></div>';
  }

  function funnelHtml(c, mine, cur) {
    var s = c.state, esc = c.esc;
    var rows = M().byStage(mine, s.stages, cur).filter(function (r) { return r.kind === 'open'; });
    var conv = M().conversion(mine, s.stages, s.history || []);
    var convBy = {};
    conv.stages.forEach(function (r) { convBy[r.id] = r; });
    var max = Math.max.apply(null, rows.map(function (r) { return r.amount; }).concat([0]));
    var byCount = max === 0;
    if (byCount) max = Math.max.apply(null, rows.map(function (r) { return r.count; }).concat([0]));
    var h = '<section class="crm-panel"><h3>Pipeline por etapa</h3>';
    if (!rows.some(function (r) { return r.count; })) return h + '<p class="crm-muted">Sin oportunidades abiertas.</p></section>';
    rows.forEach(function (r) {
      var cv = convBy[r.id];
      h += barRow(c, r.name, byCount ? r.count : r.amount, max, byCount ? String(r.count) : c.money(r.amount, cur, true),
        r.name + ': ' + r.count + ' · ' + c.money(r.amount, cur) + ' · ponderado ' + c.money(r.weighted, cur),
        (byCount ? '' : r.count + ' ') + (cv && cv.to_next != null ? '· ' + pct(cv.to_next) + ' avanza' : ''));
    });
    h += '<p class="crm-muted crm-ins-note">«Avanza» = de las oportunidades que llegaron a la etapa, cuántas pasaron a la siguiente o se ganaron (historial de 12 meses).' + (s.history == null ? ' Cargando historial…' : '') + '</p>';
    return h + '</section>';
  }

  function trendHtml(c, opps, cur) {
    var esc = c.esc;
    var t = M().trend(opps, c.state.allStages, { to: c.todayStr(), months: 6, currency: cur });
    var max = Math.max.apply(null, t.map(function (r) { return r.won_amount; }).concat([0]));
    var h = '<section class="crm-panel"><h3>Ganado por mes <span class="crm-muted">' + esc(cur) + '</span></h3>';
    if (!max) h += '<p class="crm-muted">Todavía no hay oportunidades ganadas en ' + esc(cur) + ' en los últimos 6 meses.</p>';
    else {
      h += '<div class="crm-cols" role="img" aria-label="Ganado por mes, últimos 6 meses">';
      t.forEach(function (r) {
        var hgt = Math.max(r.won_amount > 0 ? 3 : 0, Math.round(r.won_amount / max * 100));
        h += '<div class="crm-colbar" title="' + esc(monthLabel(r.month) + ': ' + c.money(r.won_amount, cur) + ' · ' + r.won_count + ' ganadas · ' + r.created + ' creadas') + '">' +
          '<span class="crm-colbar-v">' + esc(r.won_amount ? c.money(r.won_amount, cur, true) : '') + '</span><span class="crm-colbar-track"><span class="crm-colbar-fill" style="height:' + hgt + '%"></span></span>' +
          '<span class="crm-colbar-l">' + esc(monthLabel(r.month)) + '</span></div>';
      });
      h += '</div>';
    }
    h += '<details class="crm-ins-table"><summary>Ver como tabla</summary><table class="crm-table"><thead><tr><th>Mes</th><th class="num">Ganado</th><th class="num">Ganadas</th><th class="num">Creadas</th></tr></thead><tbody>' +
      t.map(function (r) { return '<tr><td>' + esc(monthLabel(r.month)) + '</td><td class="num">' + esc(c.money(r.won_amount, cur)) + '</td><td class="num">' + r.won_count + '</td><td class="num">' + r.created + '</td></tr>'; }).join('') +
      '</tbody></table></details>';
    return h + '</section>';
  }

  function lostHtml(c, opps, b) {
    var lr = M().lostReasons(opps, c.state.allStages, b);
    var h = '<section class="crm-panel"><h3>Motivos de pérdida</h3>';
    if (!lr.length) return h + '<p class="crm-muted">No se perdieron oportunidades en el período.</p></section>';
    var max = lr[0].count;
    lr.forEach(function (r) { h += barRow(c, c.lostLabel(r.key), r.count, max, String(r.count), null, pct(r.share)); });
    return h + '<p class="crm-muted crm-ins-note">Estos motivos alimentan el aprendizaje de la plataforma: tus campañas y mensajes los tienen en cuenta.</p></section>';
  }

  function ownersHtml(c, opps, b, cur) {
    var s = c.state, esc = c.esc;
    if (!c.hasTeam()) return '';
    var rows = M().byOwner(opps, s.allStages, { from: b.from, to: b.to, currency: cur, today: c.todayStr() });
    var h = '<section class="crm-panel crm-ins-wide"><h3>Por responsable <span class="crm-muted">' + esc(cur) + '</span></h3>';
    if (!rows.length) return h + '<p class="crm-muted">Sin oportunidades.</p></section>';
    h += '<div class="crm-table-wrap"><table class="crm-table"><thead><tr><th>Responsable</th><th class="num">Abiertas</th><th class="num">Pipeline</th><th class="num">Ponderado</th><th class="num">Ganadas</th><th class="num">Ganado</th><th class="num">Tasa de cierre</th><th class="num">Pasos vencidos</th></tr></thead><tbody>';
    rows.forEach(function (r) {
      var p = c.personById(r.owner_id);
      var name = r.owner_id === s.me.id ? 'Tú' : (p && p.full_name) || r.owner_name || 'Sin responsable';
      h += '<tr><td>' + c.avatar(name === 'Tú' ? (s.me.name || 'Tú') : name, name) + ' ' + esc(name) + '</td><td class="num">' + r.open_count + '</td><td class="num">' + esc(c.money(r.open_amount, cur, true)) +
        '</td><td class="num">' + esc(c.money(r.weighted, cur, true)) + '</td><td class="num">' + r.won_count + '</td><td class="num">' + esc(c.money(r.won_amount, cur, true)) +
        '</td><td class="num">' + esc(pct(r.win_rate)) + '</td><td class="num' + (r.overdue_steps ? ' crm-late' : '') + '">' + r.overdue_steps + '</td></tr>';
    });
    return h + '</tbody></table></div><p class="crm-muted crm-ins-note">Ordenado por lo ganado en el período; la tasa de cierre solo cuenta las oportunidades cerradas en el período.</p></section>';
  }

  function tasksHtml(c) {
    var esc = c.esc;
    var end = new Date(); end.setHours(23, 59, 59, 999);
    var list = c.myOpenTasks().filter(function (t) { return t.due_at && new Date(t.due_at) <= end; })
      .sort(function (a, b) { return String(a.due_at).localeCompare(String(b.due_at)); });
    var h = '<section class="crm-panel"><h3>Mis tareas para hoy <span class="crm-muted">' + list.length + '</span><span class="crm-grow"></span><button type="button" class="crm-link crm-add" data-act="goto-tab" data-tab-target="tasks">Ver todas</button></h3>';
    if (!list.length) return h + '<p class="crm-muted">Nada vencido ni para hoy.</p></section>';
    return h + '<ul class="crm-mini">' + list.slice(0, 8).map(function (t) {
      var late = new Date(t.due_at) < new Date() && new Date(t.due_at).toDateString() !== new Date().toDateString();
      return '<li><label class="crm-check"><input type="checkbox" data-task="' + esc(t.id) + '"><span class="crm-sr">Marcar como hecha</span></label><span class="crm-grow">' + esc(t.title) +
        (t.opportunity && t.opportunity.name ? ' <span class="crm-muted">· ' + esc(t.opportunity.name) + '</span>' : '') + '</span>' +
        '<span class="crm-muted' + (late ? ' crm-late' : '') + '">' + esc(late ? 'Venció' : 'Hoy') + '</span></li>';
    }).join('') + '</ul></section>';
  }

  function home(c) {
    var s = c.state, esc = c.esc;
    var opps = c.scopedOpps();
    if (!s.opps.length) {
      return '<div class="empty"><div class="empty-title">Tu CRM empieza aquí</div><div class="empty-sub">Crea tu primera oportunidad o importa tu pipeline actual (HubSpot, Salesforce, Pipedrive o una hoja de cálculo). Este tablero muestra tu pipeline, lo ganado, la tasa de cierre, el pronóstico y lo que requiere atención, con tus datos reales.</div>' +
        '<div class="crm-row-actions" style="justify-content:center;margin:8px 0 0"><button type="button" class="btn btn-ghost btn-sm" data-act="import">Importar CSV</button><button type="button" class="btn btn-primary btn-sm" data-act="new-opp">Nueva oportunidad</button></div></div>' + tasksHtml(c);
    }
    var pc = pickCurrency(c, opps);
    var cur = pc.cur;
    var b = M().periodBounds(s.period);
    var sum = M().summary(opps, s.allStages, { from: b.from, to: b.to, currency: cur });
    var months = periodMonths(s.period);
    var quota = months ? quotaInfo(c, months, cur) : { amount: null };
    var others = pc.list.filter(function (k) { return k !== cur; });
    var h = toolbar(c, { period: true, cur: cur, currencies: pc.list });
    h += '<div class="crm-kpis">' +
      tile(c, 'Pipeline abierto', c.money(sum.open_amount, cur, true), sum.open_count === 1 ? '1 oportunidad abierta' : sum.open_count + ' oportunidades abiertas', 'data-act="filter-opps" data-closing=""') +
      tile(c, 'Pipeline ponderado', c.money(sum.weighted_amount, cur, true), 'Por la probabilidad de cada etapa') +
      tile(c, 'Ganado', c.money(sum.won_amount, cur, true), quota.amount ? pct(Math.round(sum.won_amount / quota.amount * 1000) / 10) + ' de la cuota de ' + c.money(quota.amount, cur, true) : (sum.won_count === 1 ? '1 ganada' : sum.won_count + ' ganadas')) +
      tile(c, 'Tasa de cierre', pct(sum.win_rate), sum.won_count + sum.lost_count ? sum.won_count + ' ganadas de ' + (sum.won_count + sum.lost_count) + ' cerradas' : 'Sin cerradas en el período') +
      tile(c, 'Ticket promedio', sum.avg_deal != null ? c.money(sum.avg_deal, cur, true) : '—', 'De las ganadas en el período') +
      tile(c, 'Ciclo de venta', sum.cycle_days != null ? (sum.cycle_days === 1 ? '1 día' : sum.cycle_days + ' días') : '—', 'Mediana, de creada a ganada') +
      tile(c, 'Velocidad del pipeline', sum.velocity_month != null ? c.money(sum.velocity_month, cur, true) : '—', 'Ingreso esperado por mes al ritmo actual') +
      tile(c, 'Nuevas en el período', String(sum.created_count), sum.avg_age_days != null ? 'Edad mediana de lo abierto: ' + sum.avg_age_days + ' días' : '') +
      '</div>';
    if (sum.open_without_amount || others.length) {
      h += '<p class="crm-muted crm-ins-note">' + (others.length ? 'Montos en ' + esc(cur) + '; también tienes oportunidades en ' + esc(others.join(', ')) + ' (elige la moneda arriba: no se convierten). ' : '') +
        (sum.open_without_amount ? (sum.open_without_amount === 1 ? '1 oportunidad abierta no tiene monto.' : sum.open_without_amount + ' oportunidades abiertas no tienen monto.') : '') + '</p>';
    }
    h += '<div class="crm-ins-grid">' + attentionHtml(c, opps) + stepsHtml(c, opps) + funnelHtml(c, c.mapToMine(opps), cur) + trendHtml(c, opps, cur) + lostHtml(c, opps, b) + tasksHtml(c) + '</div>';
    h += ownersHtml(c, opps, b, cur);
    return h;
  }

  function forecast(c) {
    var s = c.state, esc = c.esc;
    var opps = c.scopedOpps();
    var pc = pickCurrency(c, opps);
    var cur = pc.cur;
    var months = M().monthKeys(c.todayStr(), 4);
    var f = M().forecast(opps, s.allStages, { currency: cur, months: months });
    var h = toolbar(c, { period: false, cur: cur, currencies: pc.list });
    h += '<p class="crm-muted crm-ins-note">Por mes de cierre esperado, en ' + esc(cur) + ' (cada moneda por separado). <b>Compromiso</b> = lo que el responsable firma que cierra; <b>Mejor caso</b> = puede cerrar; <b>Pipeline</b> = el resto en curso. Cámbialo en cada oportunidad. Lo «fuera del pronóstico» no entra.</p>';
    if (!opps.length) return h + '<div class="empty"><div class="empty-title">Sin oportunidades para pronosticar</div><div class="empty-sub">Crea oportunidades con monto y fecha de cierre.</div></div>';
    var maxV = 0;
    var rows = f.months.map(function (r) {
      var q = quotaInfo(c, [r.month], cur).amount;
      var tot = r.won + r.commit + r.best_case + r.pipeline;
      maxV = Math.max(maxV, tot, q || 0);
      return { r: r, q: q };
    });
    h += '<section class="crm-panel"><h3>Pronóstico de los próximos meses</h3><div class="crm-fc-legend"><span><i class="crm-sw crm-sw-won"></i>Ganado</span><span><i class="crm-sw crm-sw-commit"></i>Compromiso</span><span><i class="crm-sw crm-sw-best"></i>Mejor caso</span><span><i class="crm-sw crm-sw-pipe"></i>Pipeline</span><span><i class="crm-sw crm-sw-quota"></i>Cuota</span></div>';
    rows.forEach(function (x) {
      var r = x.r;
      var seg = function (v, cls, lab) { return v > 0 && maxV > 0 ? '<span class="crm-fc-seg ' + cls + '" style="width:' + (v / maxV * 100) + '%" title="' + esc(lab + ': ' + c.money(v, cur)) + '"></span>' : ''; };
      var att = x.q ? Math.round((r.won + r.commit) / x.q * 1000) / 10 : null;
      h += '<div class="crm-fc-row"><span class="crm-fc-m">' + esc(monthLabel(r.month)) + '</span><div class="crm-fc-track">' +
        seg(r.won, 'crm-sw-won', 'Ganado') + seg(r.commit, 'crm-sw-commit', 'Compromiso') + seg(r.best_case, 'crm-sw-best', 'Mejor caso') + seg(r.pipeline, 'crm-sw-pipe', 'Pipeline') +
        (x.q && maxV ? '<span class="crm-fc-quota" style="left:' + Math.min(100, x.q / maxV * 100) + '%" title="' + esc('Cuota: ' + c.money(x.q, cur)) + '"></span>' : '') + '</div>' +
        '<span class="crm-fc-v">' + esc(c.money(r.won + r.commit, cur, true)) + (att != null ? ' <span class="crm-muted">' + esc(pct(att)) + ' de la cuota</span>' : '') + '</span></div>';
    });
    h += '<div class="crm-table-wrap"><table class="crm-table crm-fc-table"><thead><tr><th>Mes</th><th class="num">Cuota</th><th class="num">Ganado</th><th class="num">Compromiso</th><th class="num">Mejor caso</th><th class="num">Pipeline</th><th class="num">Ponderado</th><th class="num">Ganado + compromiso</th></tr></thead><tbody>';
    rows.forEach(function (x) {
      var r = x.r;
      h += '<tr><td>' + esc(monthLabel(r.month)) + '</td><td class="num">' + (x.q ? esc(c.money(x.q, cur)) : '<span class="crm-muted">—</span>') + '</td><td class="num">' + esc(c.money(r.won, cur)) +
        '</td><td class="num">' + esc(c.money(r.commit, cur)) + '</td><td class="num">' + esc(c.money(r.best_case, cur)) + '</td><td class="num">' + esc(c.money(r.pipeline, cur)) +
        '</td><td class="num">' + esc(c.money(r.weighted, cur)) + '</td><td class="num"><b>' + esc(c.money(r.won + r.commit, cur)) + '</b></td></tr>';
    });
    h += '</tbody></table></div>';
    if (f.no_date) h += '<p class="crm-muted crm-ins-note">' + (f.no_date === 1 ? '1 oportunidad abierta no tiene fecha de cierre y no entra al pronóstico.' : f.no_date + ' oportunidades abiertas no tienen fecha de cierre y no entran al pronóstico.') + ' <button type="button" class="crm-link" data-act="filter-opps" data-closing="no_date">Ponerles fecha</button></p>';
    h += '</section>';

    // Por responsable, mes actual.
    var mk = months[0];
    var people = s.people.length ? s.people : [{ user_id: s.me.id, full_name: s.me.name || 'Tú', is_me: true }];
    if (s.owner === 'me') people = people.filter(function (p) { return p.user_id === s.me.id; });
    else if (s.owner) people = people.filter(function (p) { return p.user_id === s.owner; });
    h += '<section class="crm-panel"><h3>Este mes por persona<span class="crm-grow"></span>' + (s.pro ? '<button type="button" class="crm-link crm-add" data-act="quota">Fijar cuota</button>' : '') + '</h3>';
    h += '<div class="crm-table-wrap"><table class="crm-table"><thead><tr><th>Persona</th><th class="num">Cuota</th><th class="num">Ganado</th><th class="num">Compromiso</th><th class="num">Mejor caso</th><th class="num">Avance</th><th></th></tr></thead><tbody>';
    people.forEach(function (p) {
      var mine = s.opps.filter(function (o) { return c.ownerId(o) === p.user_id; });
      var r = M().forecast(mine, s.allStages, { currency: cur, months: [mk] }).months[0];
      var q = c.quotaFor(p.user_id, mk);
      var qa = q && q.currency === cur ? Number(q.amount) : null;
      var att = qa ? Math.round((r.won + r.commit) / qa * 1000) / 10 : null;
      var canSet = s.pro && (p.user_id === s.me.id || s.isManager);
      h += '<tr><td>' + esc(p.is_me ? (p.full_name ? p.full_name + ' (tú)' : 'Tú') : p.full_name) + '</td><td class="num">' + (qa ? esc(c.money(qa, cur)) : q ? '<span class="crm-muted">' + esc(c.money(q.amount, q.currency)) + '</span>' : '<span class="crm-muted">—</span>') +
        '</td><td class="num">' + esc(c.money(r.won, cur)) + '</td><td class="num">' + esc(c.money(r.commit, cur)) + '</td><td class="num">' + esc(c.money(r.best_case, cur)) +
        '</td><td class="num">' + (att != null ? '<span class="crm-meter" aria-hidden="true"><span style="width:' + Math.min(100, att) + '%"></span></span> ' + esc(pct(att)) : '<span class="crm-muted">Sin cuota</span>') + '</td>' +
        '<td>' + (canSet ? '<button type="button" class="btn btn-ghost btn-sm" data-act="quota" data-user="' + esc(p.user_id) + '" data-month="' + esc(mk) + '">Cuota</button>' : '') + '</td></tr>';
    });
    h += '</tbody></table></div><p class="crm-muted crm-ins-note">Avance = (ganado + compromiso) ÷ cuota. Una cuota en otra moneda se muestra en gris y no se compara.</p></section>';
    return h;
  }

  global.CRMInsights = { home: home, forecast: forecast };
})(window);
