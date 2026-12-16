/**
 * js/campaign-stages.js — Etapa de cada lead de una campaña y «continuar con
 * pasos nuevos» (2026-12-16, pedido del usuario: ver en qué etapa va cada lead,
 * escribirles en bloque y seguir la cadencia aunque ya haya terminado).
 * ─────────────────────────────────────────────────────────────────────────────
 * Puro (sin DOM ni red): lo usa js/campaigns.js en el detalle de la campaña y
 * lo fija supabase/functions/_shared/campaign-stages.test.ts cargando este
 * mismo archivo.
 *
 *  • stageOf(enrollment, events) → la etapa MÁS AVANZADA que el lead alcanzó,
 *    leída de campaign_enrollments + campaign_events (nunca inventada):
 *    pending → invited → connected → messaged → seen → replied (u optout).
 *    Un envío cuyo provider_message_id tiene un `failed` no cuenta.
 *  • continueTarget(enrollment, flow, L) → el nodo desde el que sigue un lead
 *    que terminó sin responder: si la cadencia terminó sola, el que sigue a su
 *    último paso (lo que el usuario agregó al final); si se detuvo a mano, el
 *    paso en el que estaba. null = no hay desde dónde seguir.
 *  • fillVars(text, member) → { text, missing }: {{nombre}}, {{empresa}},
 *    {{cargo}} (y first_name / company / title). Un dato que falta NO se deja
 *    en blanco: se informa en `missing` y ese lead no se envía.
 */
(function (global) {
  'use strict';

  var STAGES = [
    { key: 'pending',   label: 'Sin contactar todavía' },
    { key: 'invited',   label: 'Invitación enviada' },
    { key: 'connected', label: 'Aceptó la conexión' },
    { key: 'messaged',  label: 'Mensaje enviado, sin respuesta' },
    { key: 'seen',      label: 'Visto, sin respuesta' },
    { key: 'replied',   label: 'Respondió' },
    { key: 'optout',    label: 'Se dio de baja' },
  ];

  var NATURAL_END = 'Cadencia completada.';

  function stageOf(e, events) {
    var evs = Array.isArray(events) ? events : [];
    if (!e) return 'pending';
    if (e.status === 'unsubscribed' || evs.some(function (x) { return x.type === 'opted_out'; })) return 'optout';
    if (e.replied_at || e.status === 'replied' || evs.some(function (x) { return x.type === 'replied'; })) return 'replied';
    var failed = {};
    evs.forEach(function (x) { if (x.type === 'failed' && x.payload && x.payload.provider_message_id) failed[x.payload.provider_message_id] = true; });
    evs.forEach(function (x) { if (x.type === 'failed' && x.provider_message_id) failed[x.provider_message_id] = true; });
    function ok(x) {
      var id = x.provider_message_id || (x.payload && x.payload.provider_message_id);
      return !id || !failed[id];
    }
    var sent = evs.some(function (x) { return x.type === 'sent' && ok(x); });
    if (sent) return evs.some(function (x) { return x.type === 'read' || x.type === 'opened'; }) ? 'seen' : 'messaged';
    if (e.linkedin_connected_at || evs.some(function (x) { return x.type === 'connection_accepted'; })) return 'connected';
    if (evs.some(function (x) { return x.type === 'connection_sent' && ok(x); })) return 'invited';
    return 'pending';
  }

  /** En curso (el motor todavía lo mueve) o terminó. */
  function phaseOf(e) {
    if (!e) return 'ended';
    return (e.status === 'active' || e.status === 'processing' || e.status === 'paused') ? 'running' : 'ended';
  }

  function continueTarget(e, flow, L) {
    if (!e || e.status !== 'completed' || e.replied_at || !e.next_node_id || !L) return null;
    var loc = L.find(flow, e.next_node_id);
    if (!loc) return null;
    if (String(e.stop_reason || '') === NATURAL_END) return L.nextAfter(flow, e.next_node_id);
    return loc.node;
  }

  /** true = el lead terminó solo y después se agregaron pasos al final. */
  function hasNewSteps(e, flow, L) {
    return !!(e && String(e.stop_reason || '') === NATURAL_END && continueTarget(e, flow, L));
  }

  function firstName(m) {
    if (!m) return '';
    if (m.first_name) return String(m.first_name).trim();
    return String(m.name || '').trim().split(/\s+/)[0] || '';
  }
  var VARS = {
    nombre: firstName, first_name: firstName,
    empresa: function (m) { return String((m && m.company) || '').trim(); },
    company: function (m) { return String((m && m.company) || '').trim(); },
    cargo: function (m) { return String((m && m.title) || '').trim(); },
    title: function (m) { return String((m && m.title) || '').trim(); },
  };
  function fillVars(text, m) {
    var missing = [];
    var out = String(text || '').replace(/\{\{\s*([a-z_]+)\s*\}\}/gi, function (all, k) {
      var fn = VARS[k.toLowerCase()];
      if (!fn) return all;
      var v = fn(m);
      if (!v && missing.indexOf(k.toLowerCase()) === -1) missing.push(k.toLowerCase());
      return v;
    });
    return { text: out, missing: missing };
  }

  global.campaignStages = {
    STAGES: STAGES,
    NATURAL_END: NATURAL_END,
    stageOf: stageOf,
    phaseOf: phaseOf,
    continueTarget: continueTarget,
    hasNewSteps: hasNewSteps,
    fillVars: fillVars,
  };
})(typeof window !== 'undefined' ? window : globalThis);
