/**
 * js/crm-metrics.js — métricas del CRM (2026-12-04). Puro: sin DOM ni red.
 *
 * Lo usan js/crm.js (Resumen, Pronóstico, «Requiere atención») y
 * js/crm-home.js (tarjeta del dashboard). `supabase/functions/_shared/
 * crm-metrics.test.ts` carga ESTE archivo y fija cada cálculo.
 *
 * Reglas de la casa:
 *   · Los montos nunca se mezclan entre monedas ni se convierten: todo lo que
 *     suma dinero recibe una moneda y solo cuenta las oportunidades en ella.
 *   · Las tasas solo con volumen: sin oportunidades cerradas no hay tasa de
 *     cierre (null), nunca un 0 % inventado.
 *   · Probabilidad = la propia de la oportunidad si la tiene, si no la de su
 *     etapa; ganada = 100, perdida = 0.
 *
 * Forma esperada de una oportunidad: { id, stage_id, amount, currency,
 * close_date 'YYYY-MM-DD', closed_at, created_at, stage_changed_at,
 * last_activity_at, next_step, next_step_at, forecast_category, probability,
 * owner_id, user_id, owner_name, lost_reason }. Etapas: { id, kind, probability,
 * position, name }.
 */
(function (global) {
  'use strict';

  var DAY = 86400000;
  var FORECAST_CATEGORIES = ['commit', 'best_case', 'pipeline', 'omitted'];

  function num(v) { var n = Number(v); return v == null || v === '' || !isFinite(n) ? null : n; }
  function d10(v) { return v ? String(v).slice(0, 10) : ''; }
  function ms(v) { var t = v ? new Date(v).getTime() : NaN; return isFinite(t) ? t : null; }
  function median(arr) {
    if (!arr.length) return null;
    var a = arr.slice().sort(function (x, y) { return x - y; });
    var m = Math.floor(a.length / 2);
    return a.length % 2 ? a[m] : (a[m - 1] + a[m]) / 2;
  }
  function round1(n) { return n == null ? null : Math.round(n * 10) / 10; }
  function ratio(a, b) { return b > 0 ? a / b : null; }

  function stageMap(stages) {
    var m = {};
    (stages || []).forEach(function (s) { m[s.id] = s; });
    return m;
  }
  function kindOf(o, sm) { var s = sm[o.stage_id]; return s ? s.kind : 'open'; }

  /** Probabilidad efectiva (0–100). */
  function probability(o, sm) {
    var s = sm[o.stage_id];
    if (s && s.kind === 'won') return 100;
    if (s && s.kind === 'lost') return 0;
    var p = num(o.probability);
    if (p != null) return Math.max(0, Math.min(100, p));
    return s ? Math.max(0, Math.min(100, Number(s.probability) || 0)) : 0;
  }

  /**
   * Moneda principal: la de más oportunidades abiertas con monto (luego, de
   * todas). Nunca se comparan montos entre monedas: 500.000 MXN no es «más»
   * que 12.000 USD. A igualdad gana `fallback` (la última que usó la persona).
   */
  function primaryCurrency(opps, stages, fallback) {
    var sm = stageMap(stages);
    var open = {}, cnt = {};
    (opps || []).forEach(function (o) {
      var c = o.currency || 'USD';
      cnt[c] = (cnt[c] || 0) + 1;
      if (kindOf(o, sm) === 'open' && num(o.amount) != null) open[c] = (open[c] || 0) + 1;
    });
    var keys = Object.keys(cnt);
    if (!keys.length) return fallback || 'USD';
    keys.sort(function (a, b) { return (open[b] || 0) - (open[a] || 0) || cnt[b] - cnt[a] || (b === fallback) - (a === fallback) || a.localeCompare(b); });
    return keys[0];
  }
  function currencies(opps) {
    var seen = {};
    (opps || []).forEach(function (o) { seen[o.currency || 'USD'] = 1; });
    return Object.keys(seen).sort();
  }

  function inRange(iso, from, to) {
    var t = ms(iso);
    if (t == null) return false;
    if (from && t < ms(from)) return false;
    if (to && t >= ms(to)) return false;
    return true;
  }

  /**
   * KPIs de un período [from, to) en una moneda.
   * opts: { from, to, currency, now }
   */
  function summary(opps, stages, opts) {
    opts = opts || {};
    var sm = stageMap(stages);
    var cur = opts.currency || primaryCurrency(opps, stages);
    var now = opts.now ? ms(opts.now) : Date.now();
    var r = {
      currency: cur,
      open_count: 0, open_amount: 0, weighted_amount: 0, open_without_amount: 0,
      won_count: 0, won_amount: 0, lost_count: 0, created_count: 0,
      win_rate: null, avg_deal: null, cycle_days: null, velocity_month: null, avg_age_days: null,
    };
    var cycles = [], ages = [];
    (opps || []).forEach(function (o) {
      var k = kindOf(o, sm);
      var sameCur = (o.currency || 'USD') === cur;
      var a = num(o.amount);
      if (inRange(o.created_at, opts.from, opts.to)) r.created_count++;
      if (k === 'open') {
        r.open_count++;
        var c = ms(o.created_at);
        if (c != null) ages.push((now - c) / DAY);
        if (sameCur && a != null) {
          r.open_amount += a;
          r.weighted_amount += a * probability(o, sm) / 100;
        } else if (a == null) r.open_without_amount++;
        return;
      }
      if (!inRange(o.closed_at, opts.from, opts.to)) return;
      if (k === 'won') {
        r.won_count++;
        if (sameCur && a != null) r.won_amount += a;
        var c0 = ms(o.created_at), c1 = ms(o.closed_at);
        if (c0 != null && c1 != null && c1 >= c0) cycles.push((c1 - c0) / DAY);
      } else if (k === 'lost') r.lost_count++;
    });
    var wonCur = (opps || []).filter(function (o) {
      return kindOf(o, sm) === 'won' && (o.currency || 'USD') === cur && num(o.amount) != null && inRange(o.closed_at, opts.from, opts.to);
    });
    r.win_rate = round1(ratio(r.won_count, r.won_count + r.lost_count) == null ? null : ratio(r.won_count, r.won_count + r.lost_count) * 100);
    r.avg_deal = wonCur.length ? r.won_amount / wonCur.length : null;
    r.cycle_days = cycles.length ? Math.round(median(cycles)) : null;
    r.avg_age_days = ages.length ? Math.round(median(ages)) : null;
    // Velocidad del pipeline (fórmula clásica): oportunidades × tasa × ticket / ciclo, por mes.
    if (r.win_rate != null && r.avg_deal != null && r.cycle_days) {
      r.velocity_month = Math.round(r.open_count * (r.win_rate / 100) * r.avg_deal / Math.max(1, r.cycle_days) * 30);
    }
    r.open_amount = Math.round(r.open_amount * 100) / 100;
    r.weighted_amount = Math.round(r.weighted_amount * 100) / 100;
    r.won_amount = Math.round(r.won_amount * 100) / 100;
    return r;
  }

  /** Oportunidades abiertas por etapa (en orden), con monto en una moneda. */
  function byStage(opps, stages, currency) {
    var sm = stageMap(stages);
    return (stages || []).slice().sort(function (a, b) { return a.position - b.position; }).map(function (s) {
      var list = (opps || []).filter(function (o) { return o.stage_id === s.id; });
      var amount = 0;
      list.forEach(function (o) { if ((o.currency || 'USD') === currency && num(o.amount) != null) amount += num(o.amount); });
      return { id: s.id, name: s.name, kind: s.kind, count: list.length, amount: Math.round(amount * 100) / 100, weighted: Math.round(amount * probability({ stage_id: s.id }, sm)) / 100 };
    });
  }

  /**
   * Conversión entre etapas abiertas con el historial: cuántas oportunidades
   * llegaron a cada etapa (o más allá, o se ganaron) y qué parte pasó a la
   * siguiente. history: [{ opportunity_id, to_stage_id }].
   */
  function conversion(opps, stages, history) {
    var sorted = (stages || []).slice().sort(function (a, b) { return a.position - b.position; });
    var open = sorted.filter(function (s) { return s.kind === 'open'; });
    var pos = {};
    sorted.forEach(function (s) { pos[s.id] = s.position; });
    var sm = stageMap(stages);
    var maxPos = {};
    var won = {};
    (opps || []).forEach(function (o) {
      var k = kindOf(o, sm);
      if (k === 'won') won[o.id] = 1;
      if (k === 'open' && pos[o.stage_id] != null) maxPos[o.id] = Math.max(maxPos[o.id] || -Infinity, pos[o.stage_id]);
      else if (!(o.id in maxPos)) maxPos[o.id] = -Infinity;
    });
    (history || []).forEach(function (h) {
      var s = sm[h.to_stage_id];
      if (!s || s.kind !== 'open' || !(h.opportunity_id in maxPos)) return;
      maxPos[h.opportunity_id] = Math.max(maxPos[h.opportunity_id], s.position);
    });
    var ids = Object.keys(maxPos);
    var rows = open.map(function (s) {
      var reached = ids.filter(function (id) { return won[id] || maxPos[id] >= s.position; }).length;
      return { id: s.id, name: s.name, reached: reached };
    });
    var wonCount = ids.filter(function (id) { return won[id]; }).length;
    rows.forEach(function (r, i) {
      var next = i + 1 < rows.length ? rows[i + 1].reached : wonCount;
      r.to_next = r.reached ? round1(next / r.reached * 100) : null;
    });
    return { stages: rows, won: wonCount };
  }

  /** 'YYYY-MM' de los próximos n meses empezando en el de `from`. */
  function monthKeys(fromIso, n) {
    var d = new Date(d10(fromIso) + 'T12:00:00');
    var out = [];
    for (var i = 0; i < n; i++) {
      var x = new Date(d.getFullYear(), d.getMonth() + i, 1);
      out.push(x.getFullYear() + '-' + String(x.getMonth() + 1).padStart(2, '0'));
    }
    return out;
  }

  /**
   * Pronóstico por mes de cierre, en una moneda: ganado (closed_at) y lo
   * abierto por categoría (close_date). Lo «omitido» y lo sin fecha no entra.
   */
  function forecast(opps, stages, opts) {
    opts = opts || {};
    var sm = stageMap(stages);
    var cur = opts.currency || 'USD';
    var months = opts.months || monthKeys(opts.from || new Date().toISOString(), 3);
    var rows = {};
    months.forEach(function (m) { rows[m] = { month: m, won: 0, commit: 0, best_case: 0, pipeline: 0, weighted: 0, count: 0 }; });
    var noDate = 0;
    (opps || []).forEach(function (o) {
      if ((o.currency || 'USD') !== cur) return;
      var a = num(o.amount);
      if (a == null) return;
      var k = kindOf(o, sm);
      if (k === 'won') {
        var m = d10(o.closed_at).slice(0, 7);
        if (rows[m]) { rows[m].won += a; rows[m].count++; }
        return;
      }
      if (k !== 'open') return;
      var cat = FORECAST_CATEGORIES.indexOf(o.forecast_category) >= 0 ? o.forecast_category : 'pipeline';
      if (cat === 'omitted') return;
      if (!o.close_date) { noDate++; return; }
      var mk = d10(o.close_date).slice(0, 7);
      if (!rows[mk]) return;
      rows[mk][cat] += a;
      rows[mk].weighted += a * probability(o, sm) / 100;
      rows[mk].count++;
    });
    return { currency: cur, months: months.map(function (m) { var r = rows[m]; r.weighted = Math.round(r.weighted * 100) / 100; return r; }), no_date: noDate };
  }

  /** Clave del responsable: owner_id, o el creador si no hay. */
  function ownerKey(o) { return o.owner_id || o.user_id || ''; }

  /** Tabla por responsable (ranking del pipeline). */
  function byOwner(opps, stages, opts) {
    opts = opts || {};
    var sm = stageMap(stages);
    var cur = opts.currency || 'USD';
    var today = opts.today || d10(new Date().toISOString());
    var map = {};
    (opps || []).forEach(function (o) {
      var key = ownerKey(o);
      var r = map[key] || (map[key] = { owner_id: key, owner_name: o.owner_name || '', open_count: 0, open_amount: 0, weighted: 0, won_count: 0, won_amount: 0, lost_count: 0, overdue_steps: 0, win_rate: null });
      if (!r.owner_name && o.owner_name) r.owner_name = o.owner_name;
      var k = kindOf(o, sm);
      var a = (o.currency || 'USD') === cur ? num(o.amount) : null;
      if (k === 'open') {
        r.open_count++;
        if (a != null) { r.open_amount += a; r.weighted += a * probability(o, sm) / 100; }
        if (o.next_step_at && d10(o.next_step_at) < today) r.overdue_steps++;
      } else if (inRange(o.closed_at, opts.from, opts.to)) {
        if (k === 'won') { r.won_count++; if (a != null) r.won_amount += a; } else if (k === 'lost') r.lost_count++;
      }
    });
    return Object.keys(map).map(function (k) {
      var r = map[k];
      var closed = r.won_count + r.lost_count;
      r.win_rate = closed ? round1(r.won_count / closed * 100) : null;
      r.weighted = Math.round(r.weighted * 100) / 100;
      return r;
    }).sort(function (a, b) { return b.won_amount - a.won_amount || b.weighted - a.weighted || b.open_count - a.open_count; });
  }

  /** Motivos de pérdida en el período, de más a menos. */
  function lostReasons(opps, stages, opts) {
    opts = opts || {};
    var sm = stageMap(stages);
    var map = {};
    var total = 0;
    (opps || []).forEach(function (o) {
      if (kindOf(o, sm) !== 'lost' || !inRange(o.closed_at, opts.from, opts.to)) return;
      var k = o.lost_reason || 'otro';
      map[k] = (map[k] || 0) + 1;
      total++;
    });
    return Object.keys(map).map(function (k) { return { key: k, count: map[k], share: round1(map[k] / total * 100) }; })
      .sort(function (a, b) { return b.count - a.count || a.key.localeCompare(b.key); });
  }

  /** Ganado y creado por mes (últimos n meses hasta el de `to`), en una moneda. */
  function trend(opps, stages, opts) {
    opts = opts || {};
    var sm = stageMap(stages);
    var n = opts.months || 6;
    var end = new Date(d10(opts.to || new Date().toISOString()) + 'T12:00:00');
    var start = new Date(end.getFullYear(), end.getMonth() - (n - 1), 1);
    var keys = monthKeys(start.toISOString(), n);
    var rows = {};
    keys.forEach(function (k) { rows[k] = { month: k, won_amount: 0, won_count: 0, created: 0 }; });
    (opps || []).forEach(function (o) {
      var c = d10(o.created_at).slice(0, 7);
      if (rows[c]) rows[c].created++;
      if (kindOf(o, sm) !== 'won') return;
      var w = d10(o.closed_at).slice(0, 7);
      if (!rows[w]) return;
      rows[w].won_count++;
      if ((o.currency || 'USD') === (opts.currency || 'USD') && num(o.amount) != null) rows[w].won_amount += num(o.amount);
    });
    return keys.map(function (k) { return rows[k]; });
  }

  /** Días desde el último movimiento (actividad o cambio de etapa). */
  function idleDays(o, now) {
    var t = Math.max(ms(o.last_activity_at) || 0, ms(o.stage_changed_at) || 0, ms(o.created_at) || 0);
    return t ? Math.floor(((now ? ms(now) : Date.now()) - t) / DAY) : null;
  }

  /**
   * Lo que requiere atención (solo abiertas): próximo paso vencido, sin próximo
   * paso, cierre vencido y estancadas (sin movimiento en staleDays).
   */
  function attention(opps, stages, opts) {
    opts = opts || {};
    var sm = stageMap(stages);
    var today = opts.today || d10(new Date().toISOString());
    var stale = opts.staleDays || 14;
    var out = { overdue_step: [], no_step: [], past_close: [], stale: [], due_today: [] };
    (opps || []).forEach(function (o) {
      if (kindOf(o, sm) !== 'open') return;
      var ns = d10(o.next_step_at);
      if (ns && ns < today) out.overdue_step.push(o);
      else if (ns && ns === today) out.due_today.push(o);
      if (!o.next_step && !ns) out.no_step.push(o);
      if (o.close_date && d10(o.close_date) < today) out.past_close.push(o);
      var idle = idleDays(o, opts.now);
      if (idle != null && idle >= stale) out.stale.push(o);
    });
    out.overdue_step.sort(function (a, b) { return d10(a.next_step_at).localeCompare(d10(b.next_step_at)); });
    out.stale.sort(function (a, b) { return (idleDays(b, opts.now) || 0) - (idleDays(a, opts.now) || 0); });
    return out;
  }

  /** Próximos pasos de los próximos `days` días (vencidos primero). */
  function upcomingSteps(opps, stages, opts) {
    opts = opts || {};
    var sm = stageMap(stages);
    var today = opts.today || d10(new Date().toISOString());
    var limit = new Date(today + 'T12:00:00');
    limit.setDate(limit.getDate() + (opts.days == null ? 7 : opts.days));
    var lim = d10(limit.toISOString());
    return (opps || []).filter(function (o) {
      return kindOf(o, sm) === 'open' && o.next_step_at && d10(o.next_step_at) <= lim;
    }).sort(function (a, b) { return d10(a.next_step_at).localeCompare(d10(b.next_step_at)) || String(a.name || '').localeCompare(String(b.name || '')); });
  }

  /** Inicio y fin [from, to) de un período con nombre. */
  function periodBounds(key, nowIso) {
    var n = new Date(nowIso || Date.now());
    var y = n.getFullYear(), m = n.getMonth();
    var from, to;
    if (key === 'quarter') { var q = Math.floor(m / 3) * 3; from = new Date(y, q, 1); to = new Date(y, q + 3, 1); }
    else if (key === 'year') { from = new Date(y, 0, 1); to = new Date(y + 1, 0, 1); }
    else if (key === 'last_month') { from = new Date(y, m - 1, 1); to = new Date(y, m, 1); }
    else if (key === '90d') { to = new Date(y, m, n.getDate() + 1); from = new Date(to.getTime() - 90 * DAY); }
    else { from = new Date(y, m, 1); to = new Date(y, m + 1, 1); }
    return { from: from.toISOString(), to: to.toISOString() };
  }

  /**
   * Reuniones conseguidas: los leads marcados «Reunión agendada / tomada» más
   * las cuentas con una reunión o visita registrada en el CRM. Una cuenta cuenta
   * una vez, y no se suma si uno de sus leads ya está marcado.
   */
  function meetingsWon(leads, activities) {
    var seen = {}, extra = {};
    (leads || []).forEach(function (m) { seen['m' + m.id] = 1; if (m.company_id) seen['c' + m.company_id] = 1; });
    (activities || []).forEach(function (a) {
      if (a.kind !== 'meeting' && a.kind !== 'visit') return;
      if (a.member_id && seen['m' + a.member_id]) return;
      var k = a.company_id ? 'c' + a.company_id : a.member_id ? 'm' + a.member_id : a.opportunity_id ? 'o' + a.opportunity_id : null;
      if (k && !seen[k]) extra[k] = 1;
    });
    return Object.keys(extra).length + (leads || []).length;
  }

  global.CRMMetrics = {
    FORECAST_CATEGORIES: FORECAST_CATEGORIES,
    probability: function (o, stages) { return probability(o, stageMap(stages)); },
    primaryCurrency: primaryCurrency,
    currencies: currencies,
    summary: summary,
    byStage: byStage,
    conversion: conversion,
    forecast: forecast,
    byOwner: byOwner,
    lostReasons: lostReasons,
    trend: trend,
    attention: attention,
    upcomingSteps: upcomingSteps,
    meetingsWon: meetingsWon,
    idleDays: idleDays,
    monthKeys: monthKeys,
    periodBounds: periodBounds,
    ownerKey: ownerKey,
  };
})(typeof window !== 'undefined' ? window : globalThis);
