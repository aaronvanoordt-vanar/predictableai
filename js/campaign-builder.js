/**
 * js/campaign-builder.js — el builder gráfico de campañas (Entrega 2)
 * ─────────────────────────────────────────────────────────────────────────────
 * Asistente de cuatro pasos para crear o editar una campaña:
 *
 *   1. Base     — nombre, lista de leads (con cuántos tienen teléfono / email /
 *                 LinkedIn) y punto de partida: cadencia recomendada por la IA
 *                 (edge function generate-campaign), plantilla fija, plantilla
 *                 de Eleva por vertical y país (tabla campaign_templates, la
 *                 carga js/campaigns.js con `loadTemplates`; vacía hasta que el
 *                 dueño cargue las reales, y sin plantillas no se muestra),
 *                 clonar otra campaña o desde cero.
 *   2. Cadencia — línea de tiempo vertical sobre el grafo `campaigns.flow`
 *                 (js/campaign-flow.js): tarjetas por canal, chip de espera,
 *                 "+" entre tarjetas para WhatsApp / Email / LinkedIn /
 *                 Condición (rombo con ramas Sí y No que se vuelven a unir),
 *                 panel lateral por nodo y validación en vivo.
 *   3. Mensajes — por cada envío: IA personalizada (ángulo + instrucciones),
 *                 texto propio o plantilla de WhatsApp; vista previa con un
 *                 lead real (generate-outreach en modo step, 2 créditos) y la
 *                 casilla "revisar cada mensaje IA antes de enviarlo".
 *   4. Revisar y lanzar — resumen, datos faltantes por canal, créditos
 *                 estimados, ajustes avanzados y "Lanzar campaña" (guarda,
 *                 enrola toda la lista y activa) o "Guardar borrador".
 *
 * No toca la base de datos: devuelve el borrador a js/campaigns.js por
 * `onSave(draft, { launch })`. La misma línea de tiempo se exporta en solo
 * lectura (`renderTimeline`) para el detalle de la campaña, con contadores
 * por nodo.
 *
 * Public API (global `CampaignBuilder`):
 *   mount(container, opts)            → { destroy }
 *   renderTimeline(flow, opts)        → HTMLElement (solo lectura)
 *
 * Convenciones: todo string dinámico entra al DOM como textContent o pasa
 * por esc(); copy en español neutro (tú); sin datos de demo.
 */
(function (global) {
  'use strict';

  var TIMEZONES = [
    'America/Lima', 'America/Bogota', 'America/Mexico_City', 'America/Santiago',
    'America/Argentina/Buenos_Aires', 'America/Sao_Paulo', 'America/Guayaquil', 'America/La_Paz',
    'America/Caracas', 'America/Panama', 'America/Costa_Rica', 'America/Guatemala',
    'America/Montevideo', 'America/Asuncion', 'America/Santo_Domingo', 'America/New_York',
    'America/Los_Angeles', 'Europe/Madrid',
  ];
  var DAYS = [
    { value: 1, label: 'Lu' }, { value: 2, label: 'Ma' }, { value: 3, label: 'Mi' }, { value: 4, label: 'Ju' },
    { value: 5, label: 'Vi' }, { value: 6, label: 'Sá' }, { value: 7, label: 'Do' },
  ];
  var STEPS = [
    { n: 1, label: 'Base' },
    { n: 2, label: 'Cadencia' },
    { n: 3, label: 'Mensajes' },
    { n: 4, label: 'Revisar y lanzar' },
  ];
  // Estados de los que Meta no vuelve. Espejo de TEMPLATE_DEAD en el motor
  // (supabase/functions/_shared/) y js/campaigns.js.
  var TEMPLATE_DEAD = /reject|error|paused|disabled|delet|archiv/i;
  var NEED_KEY = { dripify: 'linkedin', apollo: 'email' };  // necesidad del nodo → canal de la UI
  var ICONS = {
    whatsapp: '<svg width="18" height="18" viewBox="0 0 20 20" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"><path d="M3.5 16.5l1-3.2A6.5 6.5 0 1 1 7 15.6z"/><path d="M7.8 7.8c0 2.4 2 4.4 4.4 4.4l.9-1.2-1.6-.8-.7.6a3.3 3.3 0 0 1-1.6-1.6l.6-.7-.8-1.6z"/></svg>',
    email: '<svg width="18" height="18" viewBox="0 0 20 20" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"><rect x="2.5" y="4.5" width="15" height="11" rx="2"/><path d="M3 6l7 5 7-5"/></svg>',
    linkedin_connect: '<svg width="18" height="18" viewBox="0 0 20 20" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="3" width="14" height="14" rx="2"/><path d="M7 9v5M7 6.5v.1M10.5 14v-3a2 2 0 0 1 4 0v3M10.5 9v5"/></svg>',
    linkedin_message: '<svg width="18" height="18" viewBox="0 0 20 20" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"><path d="M3 5.5A2 2 0 0 1 5 3.5h10a2 2 0 0 1 2 2v6a2 2 0 0 1-2 2H8l-4 3z"/><path d="M7 7v3M7 5.6v.1M10 10.5V9a1.6 1.6 0 0 1 3.2 0v1.5"/></svg>',
    call: '<svg width="18" height="18" viewBox="0 0 20 20" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"><path d="M4.5 3.5h3l1.5 4-2 1.2a8.5 8.5 0 0 0 4.3 4.3l1.2-2 4 1.5v3a1.5 1.5 0 0 1-1.6 1.5A13 13 0 0 1 3 5.1 1.5 1.5 0 0 1 4.5 3.5z"/></svg>',
    condition: '<svg width="18" height="18" viewBox="0 0 20 20" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"><path d="M10 3v4M10 7l-4 4M10 7l4 4M6 11v3M14 11v3"/></svg>',
    stop: '<svg width="18" height="18" viewBox="0 0 20 20" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"><circle cx="10" cy="10" r="7"/><rect x="7.5" y="7.5" width="5" height="5" rx="1"/></svg>',
    ai: '<svg width="18" height="18" viewBox="0 0 20 20" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"><path d="M10 3l1.6 3.9L15.5 8.5l-3.9 1.6L10 14l-1.6-3.9L4.5 8.5l3.9-1.6z"/><path d="M15.5 13.5l.6 1.4 1.4.6-1.4.6-.6 1.4-.6-1.4-1.4-.6 1.4-.6z"/></svg>',
    plus: '<svg width="18" height="18" viewBox="0 0 20 20" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><path d="M10 5v10M5 10h10"/></svg>',
  };

  // ── Helpers ──────────────────────────────────────────────────────────────
  function lib() {
    if (!global.CampaignFlow) throw new Error('js/campaign-flow.js no está cargado.');
    return global.CampaignFlow;
  }
  function esc(s) { return global.escHtml ? global.escHtml(s) : String(s == null ? '' : s).replace(/[&<>"']/g, function (c) { return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]; }); }
  function h(tag, attrs) {
    var node = document.createElement(tag);
    var a = attrs || {};
    Object.keys(a).forEach(function (k) {
      var v = a[k];
      if (v == null || v === false) return;
      if (k === 'class') node.className = v;
      else if (k === 'text') node.textContent = v;
      else if (k === 'html') node.innerHTML = v;
      else if (k === 'style') node.style.cssText = v;
      else if (k === 'value') node.value = v;
      else if (k === 'checked' || k === 'disabled' || k === 'selected') node[k] = !!v;
      else if (k.indexOf('on') === 0 && typeof v === 'function') node.addEventListener(k.slice(2).toLowerCase(), v);
      else node.setAttribute(k, v === true ? '' : v);
    });
    for (var i = 2; i < arguments.length; i++) append(node, arguments[i]);
    return node;
  }
  function append(node, child) {
    if (child == null || child === false) return;
    if (Array.isArray(child)) { child.forEach(function (c) { append(node, c); }); return; }
    node.appendChild(typeof child === 'string' ? document.createTextNode(child) : child);
  }
  function icon(name, cls) { return h('span', { class: 'cb-ico' + (cls ? ' ' + cls : ''), html: ICONS[name] || '' }); }
  function pill(label, kind) { return h('span', { class: 'pill pill-' + (kind || 'gray'), text: label }); }
  function excerpt(s, n) { var t = String(s || '').replace(/\s+/g, ' ').trim(); return t.length > n ? t.slice(0, n - 1) + '…' : t; }
  function memberName(m) { return (m && (m.name || ((m.first_name || '') + ' ' + (m.last_name || '')).trim())) || '—'; }
  function hasPhone(m) { return !!(m && String(m.phone || '').replace(/\D/g, '').length >= 8); }
  function hasEmail(m) { return !!(m && m.email && !/email_not_unlocked/.test(String(m.email))); }
  function hasLinkedin(m) { return !!(m && m.linkedin_url); }
  function browserTz() { try { return Intl.DateTimeFormat().resolvedOptions().timeZone || 'America/Lima'; } catch (e) { return 'America/Lima'; } }
  function clone(o) { return JSON.parse(JSON.stringify(o)); }
  // Horario por defecto de campañas nuevas: profiles.send_window (Ajustes);
  // sin él, 9–18 de lunes a viernes en la zona del navegador. Valida cada campo.
  function defaultWindow() {
    var w = (window.currentProfile && window.currentProfile.send_window) || {};
    var start = Number.isInteger(w.start_hour) && w.start_hour >= 0 && w.start_hour <= 23 ? w.start_hour : 9;
    var end = Number.isInteger(w.end_hour) && w.end_hour >= 1 && w.end_hour <= 24 ? w.end_hour : 18;
    if (end <= start) { start = 9; end = 18; }
    var days = Array.isArray(w.days) ? w.days.map(Number).filter(function (d) { return d >= 1 && d <= 7; }) : [];
    return {
      timezone: (typeof w.timezone === 'string' && w.timezone) || browserTz(),
      start_hour: start,
      end_hour: end,
      days: days.length ? days.slice().sort() : [1, 2, 3, 4, 5],
    };
  }
  function dayLabel(v) { for (var i = 0; i < DAYS.length; i++) if (DAYS[i].value === Number(v)) return DAYS[i].label; return String(v); }
  // Variables de "Mi texto" (las resuelve el motor: campaign-run fill()).
  var TEXT_VARS = [
    { key: '{{nombre}}', label: 'Nombre del lead' },
    { key: '{{empresa}}', label: 'Empresa del lead' },
    { key: '{{cargo}}', label: 'Cargo del lead' },
    { key: '{{remitente}}', label: 'Tu nombre (firma)' },
    { key: '{{mi_empresa}}', label: 'Tu empresa' },
    // Enlace a tu agenda (Ventas → Agenda) con la referencia del lead: si
    // agenda, la cadencia se detiene y pasa a «reunión agendada».
    { key: '{{link_agenda}}', label: 'Enlace a tu agenda' },
  ].filter(function (v) {
    // Agenda oculta (js/config.js HIDDEN_PAGES): sin la página no se puede activar.
    return !(v.key === '{{link_agenda}}' && window.isHiddenPage && window.isHiddenPage('agenda'));
  });
  function insertAtCursor(input, text) {
    if (!input) return;
    var start = typeof input.selectionStart === 'number' ? input.selectionStart : input.value.length;
    var end = typeof input.selectionEnd === 'number' ? input.selectionEnd : start;
    var before = input.value.slice(0, start);
    var after = input.value.slice(end);
    var pad = before && !/\s$/.test(before) ? ' ' : '';
    input.value = before + pad + text + after;
    var pos = (before + pad + text).length;
    try { input.setSelectionRange(pos, pos); } catch (e) { /* no-op */ }
    input.focus();
    input.dispatchEvent(new Event('input', { bubbles: true }));
  }
  /** Fila de botones con las variables: inserta en el último campo enfocado de `fields` (por defecto el último). */
  function varChips(fields) {
    var target = fields[fields.length - 1];
    fields.forEach(function (f) { f.addEventListener('focus', function () { target = f; }); });
    var row = h('div', { class: 'cb-vars' });
    row.appendChild(h('span', { class: 'cb-hint', text: 'Variables:' }));
    TEXT_VARS.forEach(function (v) {
      row.appendChild(h('button', { type: 'button', class: 'cb-var', title: v.label, text: v.key, onmousedown: function (e) { e.preventDefault(); }, onclick: function () { insertAtCursor(target, v.key); } }));
    });
    return row;
  }

  // ── Estilos ──────────────────────────────────────────────────────────────
  function injectStyles() {
    if (document.getElementById('campaign-builder-styles')) return;
    var css = [
      '.cb-root { display:flex; flex-direction:column; gap:14px; }',
      '.cb-head { display:flex; justify-content:space-between; align-items:center; gap:12px; flex-wrap:wrap; }',
      '.cb-steps { display:flex; gap:6px; flex-wrap:wrap; }',
      '.cb-step { display:inline-flex; align-items:center; gap:7px; padding:5px 11px; border-radius:999px; border:1px solid var(--hair); font-size:12px; color:var(--text3); background:var(--surface); cursor:default; }',
      '.cb-step b { display:inline-flex; width:18px; height:18px; border-radius:50%; align-items:center; justify-content:center; font-size:11px; background:var(--surface3); color:var(--text2); }',
      '.cb-step.done { cursor:pointer; color:var(--text2); }',
      '.cb-step.done b { background:var(--green-soft); color:var(--green); }',
      '.cb-step.current { border-color:var(--accent-2); color:var(--text); background:var(--accent-soft); }',
      '.cb-step.current b { background:var(--accent); color:#fff; }',
      '.cb-foot { display:flex; justify-content:space-between; align-items:center; gap:10px; flex-wrap:wrap; padding-top:12px; border-top:1px solid var(--hair); }',
      '.cb-foot-msg { font-size:12px; color:var(--text3); flex:1; min-width:200px; }',
      '.cb-foot-msg.err { color:var(--red); }',
      '.cb-grid2 { display:grid; grid-template-columns:repeat(auto-fit,minmax(220px,1fr)); gap:12px; }',
      '.cb-cards { display:grid; grid-template-columns:repeat(auto-fit,minmax(200px,1fr)); gap:10px; }',
      '.cb-start { text-align:left; padding:14px; border-radius:var(--r-md); border:1px solid var(--hair); background:var(--surface); cursor:pointer; display:flex; flex-direction:column; gap:6px; font:inherit; color:var(--text); }',
      '.cb-start:hover { border-color:var(--accent-2); }',
      '.cb-start.on { border-color:var(--accent-2); background:var(--accent-soft); }',
      '.cb-start:disabled { opacity:.55; cursor:not-allowed; }',
      '.cb-start > .credit-badge { align-self:flex-start; margin-top:2px; }',
      '.cb-vars { display:flex; gap:5px; flex-wrap:wrap; align-items:center; }',
      '.cb-var { font:inherit; font-size:11px; padding:2px 8px; border-radius:999px; border:1px solid var(--hair); background:var(--surface2); color:var(--text2); cursor:pointer; font-family:var(--font-mono); }',
      '.cb-var:hover { border-color:var(--accent-2); color:var(--text); }',
      '.cb-li-row { display:flex; gap:6px; flex-wrap:wrap; align-items:center; }',
      '.cb-li-row select { flex:1; min-width:180px; width:auto; }',
      '.cb-start-title { font-weight:700; font-size:13.5px; display:flex; align-items:center; gap:8px; }',
      '.cb-start-sub { font-size:12px; color:var(--text2); line-height:1.4; }',
      '.cb-mini { display:flex; gap:4px; flex-wrap:wrap; margin-top:4px; }',
      '.cb-mini span { width:14px; height:14px; border-radius:4px; display:inline-block; }',
      '.cb-mini .green { background:var(--green); } .cb-mini .blue { background:var(--accent); } .cb-mini .teal { background:var(--teal); } .cb-mini .purple { background:var(--purple); }',
      '.cb-counts { display:flex; gap:10px; flex-wrap:wrap; font-size:12px; color:var(--text2); margin-top:6px; }',
      '.cb-counts b { color:var(--text); }',
      '.cb-lbl { font-size:11.5px; font-weight:600; color:var(--text2); margin-bottom:5px; text-transform:uppercase; letter-spacing:.03em; }',
      '.cb-hint { font-size:12px; color:var(--text3); line-height:1.45; }',
      '.cb-warn { font-size:12px; color:var(--amber); }',
      '.cb-root input.cb-input-err { border-color:var(--red, #e5484d); box-shadow:0 0 0 3px color-mix(in srgb, var(--red, #e5484d) 18%, transparent); }',
      '.cb-err { font-size:12px; color:var(--red); }',
      '.cb-note { padding:10px 12px; border-radius:var(--r-md); background:var(--surface2); border:1px solid var(--hair); font-size:12.5px; color:var(--text2); line-height:1.45; }',
      '.cb-note.amber { border-color:var(--amber); background:var(--amber-soft); color:var(--text); }',
      '.cb-note.red { border-color:var(--red); background:var(--red-soft); color:var(--text); }',
      '.cb-note.accent { border-color:var(--accent-2); background:var(--accent-soft); color:var(--text); }',
      '.cb-root input[type=text], .cb-root input[type=number], .cb-root select, .cb-root textarea { width:100%; min-width:0; }',
      '.cb-root textarea { min-height:80px; resize:vertical; }',
      '.cb-row { display:flex; gap:8px; align-items:center; flex-wrap:wrap; }',
      // Paso 2: cadencia
      '.cb-cad { display:grid; grid-template-columns:minmax(0,1fr) 340px; gap:16px; align-items:start; }',
      '@media (max-width:1000px) { .cb-cad { grid-template-columns:1fr; } }',
      '.cb-tl { display:flex; flex-direction:column; align-items:stretch; position:relative; }',
      '.cb-tl.compact .cb-card { padding:6px 10px; }',
      '.cb-tl.compact .cb-card-sub, .cb-tl.compact .cb-plus-wrap { display:none; }',
      '.cb-item { display:grid; grid-template-columns:96px 1fr; gap:10px; align-items:start; }',
      '.cb-when { display:flex; justify-content:flex-end; padding-top:10px; }',
      '.cb-chip { font-family:var(--font-mono); font-size:10.5px; padding:3px 8px; border-radius:999px; background:var(--surface3); color:var(--text2); border:1px solid transparent; white-space:nowrap; cursor:pointer; }',
      '.cb-chip:hover { border-color:var(--accent-2); }',
      '.cb-chip.static { cursor:default; }',
      '.cb-chip.static:hover { border-color:transparent; }',
      '.cb-card { position:relative; display:flex; gap:10px; align-items:flex-start; padding:10px 12px; border-radius:var(--r-md); border:1px solid var(--hair); background:var(--surface); border-left-width:4px; cursor:pointer; text-align:left; font:inherit; color:var(--text); width:100%; }',
      '.cb-card:hover { border-color:var(--accent-2); }',
      '.cb-card.on { box-shadow:0 0 0 2px var(--accent-2); }',
      '.cb-card.static { cursor:default; }',
      '.cb-card.tone-green { border-left-color:var(--green); } .cb-card.tone-blue { border-left-color:var(--accent); } .cb-card.tone-teal { border-left-color:var(--teal); } .cb-card.tone-gray { border-left-color:var(--text3); } .cb-card.tone-purple { border-left-color:var(--purple); } .cb-card.tone-red { border-left-color:var(--red); }',
      '.cb-ico { width:18px; height:18px; flex:0 0 18px; display:inline-flex; margin-top:1px; }',
      '.cb-ico svg { width:18px; height:18px; }',
      '.cb-ico.green { color:var(--green); } .cb-ico.blue { color:var(--accent); } .cb-ico.teal { color:var(--teal); } .cb-ico.gray { color:var(--text3); } .cb-ico.purple { color:var(--purple); } .cb-ico.red { color:var(--red); }',
      '.cb-card-main { flex:1; min-width:0; display:flex; flex-direction:column; gap:3px; }',
      '.cb-card-title { font-weight:600; font-size:13px; display:flex; gap:8px; align-items:center; flex-wrap:wrap; }',
      '.cb-card-sub { font-size:12px; color:var(--text3); line-height:1.4; overflow:hidden; text-overflow:ellipsis; }',
      '.cb-badges { display:flex; gap:5px; flex-wrap:wrap; margin-top:2px; }',
      '.cb-badge { font-size:10.5px; padding:2px 7px; border-radius:999px; background:var(--red-soft); color:var(--red); }',
      '.cb-badge.amber { background:var(--amber-soft); color:var(--amber); }',
      '.cb-stats { display:flex; gap:6px; flex-wrap:wrap; margin-top:4px; }',
      '.cb-stat { font-family:var(--font-mono); font-size:10.5px; padding:2px 7px; border-radius:6px; background:var(--surface3); color:var(--text2); }',
      '.cb-stat b { color:var(--text); }',
      '.cb-stat-paused { background:var(--amber-soft); color:var(--amber); }',
      '.cb-stat-works { background:var(--green-soft); color:var(--green); }',
      '.cb-stat-fails { background:var(--red-soft); color:var(--red); }',
      '.cb-plus-wrap { display:grid; grid-template-columns:96px 1fr; gap:10px; }',
      '.cb-plus-line { position:relative; min-height:26px; display:flex; align-items:center; }',
      '.cb-plus-line:before { content:""; position:absolute; left:20px; top:0; bottom:0; width:2px; background:var(--hair); }',
      '.cb-plus { position:relative; z-index:1; width:22px; height:22px; border-radius:50%; border:1px solid var(--hair); background:var(--surface); color:var(--text3); display:inline-flex; align-items:center; justify-content:center; cursor:pointer; margin-left:10px; padding:0; }',
      '.cb-plus svg { width:12px; height:12px; }',
      '.cb-plus:hover, .cb-plus.on { border-color:var(--accent-2); color:var(--accent); background:var(--accent-soft); }',
      '.cb-picker { display:flex; gap:6px; flex-wrap:wrap; margin-left:8px; }',
      '.cb-pick { display:inline-flex; align-items:center; gap:6px; padding:4px 10px; border-radius:999px; border:1px solid var(--hair); background:var(--surface); font:inherit; font-size:12px; color:var(--text); cursor:pointer; }',
      '.cb-pick:hover { border-color:var(--accent-2); }',
      '.cb-pick:disabled { opacity:.5; cursor:not-allowed; }',
      '.cb-pick .cb-ico, .cb-pick .cb-ico svg { width:14px; height:14px; flex-basis:14px; }',
      '.cb-cond { grid-column:1 / -1; }',
      '.cb-cond .cb-item { margin-bottom:0; }',
      '.cb-card.cond { border-left-width:1px; border-color:var(--purple-dim, var(--hair)); background:var(--surface); }',
      '.cb-card.cond:before { content:""; position:absolute; left:-7px; top:50%; width:12px; height:12px; transform:translateY(-50%) rotate(45deg); background:var(--purple); border-radius:2px; }',
      '.cb-branches { display:grid; grid-template-columns:1fr 1fr; gap:12px; margin:6px 0 0 96px; padding-left:10px; }',
      '@media (max-width:700px) { .cb-branches { grid-template-columns:1fr; margin-left:0; padding-left:0; } }',
      '.cb-branch { border:1px dashed var(--hair); border-radius:var(--r-md); padding:8px; display:flex; flex-direction:column; }',
      '.cb-branch .cb-item { grid-template-columns:80px 1fr; }',
      '.cb-branch .cb-plus-wrap { grid-template-columns:80px 1fr; }',
      '.cb-branch .cb-branches { grid-template-columns:1fr; margin-left:40px; padding-left:0; }',
      '.cb-branch-lbl { font-size:11px; font-weight:700; letter-spacing:.04em; text-transform:uppercase; padding:2px 8px; border-radius:6px; align-self:flex-start; margin-bottom:4px; }',
      '.cb-branch-lbl.yes { background:var(--green-soft); color:var(--green); }',
      '.cb-branch-lbl.no { background:var(--amber-soft); color:var(--amber); }',
      '.cb-branch-empty { font-size:11.5px; color:var(--text3); padding:4px 0 0 4px; }',
      // Arrastrar y soltar: paleta de canales + tarjetas que se mueven entre ramas
      '.cb-palette { display:flex; gap:6px; flex-wrap:wrap; align-items:center; padding:8px 10px; border:1px dashed var(--hair); border-radius:var(--r-md); background:var(--surface2); }',
      '.cb-palette-lbl { font-size:12px; color:var(--text3); margin-right:4px; }',
      '.cb-palette .cb-pick { cursor:grab; }',
      '.cb-palette .cb-pick:active { cursor:grabbing; }',
      '.cb-item[draggable="true"] .cb-card { cursor:grab; }',
      '.cb-item.cb-dragging { opacity:.4; }',
      '.cb-tl.cb-drag-on .cb-plus-line { min-height:34px; }',
      '.cb-tl.cb-drag-on .cb-plus-line:after { content:""; position:absolute; left:34px; right:0; top:50%; height:0; border-top:2px dashed transparent; transition:border-color .12s; }',
      '.cb-tl.cb-drag-on .cb-plus-line.cb-drop-hot:after { border-top-color:var(--accent-2); }',
      '.cb-tl.cb-drag-on .cb-plus-line.cb-drop-hot .cb-plus { border-color:var(--accent-2); color:var(--accent); background:var(--accent-soft); }',
      '.cb-tl.cb-drag-on .cb-plus-line.cb-drop-no { opacity:.35; }',
      '.cb-join { height:14px; margin-left:106px; border-left:2px solid var(--hair); border-bottom:2px solid var(--hair); border-bottom-left-radius:8px; width:40px; }',
      '.cb-branch .cb-item .cb-when { padding-top:8px; }',
      // Panel lateral
      '.cb-panel { position:sticky; top:12px; border:1px solid var(--hair); border-radius:var(--r-md); background:var(--surface); padding:14px; display:flex; flex-direction:column; gap:12px; }',
      '@media (max-width:1000px) { .cb-panel { position:static; } }',
      '.cb-panel-title { font-weight:700; font-size:13.5px; display:flex; align-items:center; gap:8px; }',
      '.cb-seg { display:flex; gap:6px; flex-wrap:wrap; }',
      '.cb-seg button { flex:1; min-width:90px; padding:7px 8px; border-radius:var(--r-sm); border:1px solid var(--hair); background:var(--surface); font:inherit; font-size:12px; color:var(--text2); cursor:pointer; text-align:left; }',
      '.cb-seg button.on { border-color:var(--accent-2); background:var(--accent-soft); color:var(--text); font-weight:600; }',
      '.cb-seg button:disabled { opacity:.5; cursor:not-allowed; }',
      '.cb-seg button small { display:block; font-weight:400; color:var(--text3); font-size:11px; margin-top:2px; }',
      '.cb-delay { display:grid; grid-template-columns:1fr 1fr; gap:8px; }',
      '.cb-radio { display:flex; align-items:flex-start; gap:8px; font-size:12.5px; cursor:pointer; }',
      '.cb-radio input { margin-top:3px; }',
      '.cb-radio small { display:block; color:var(--text3); font-size:11px; }',
      // Paso 3: mensajes
      '.cb-msg { border:1px solid var(--hair); border-radius:var(--r-md); background:var(--surface); padding:12px 14px; display:flex; flex-direction:column; gap:10px; border-left-width:4px; }',
      '.cb-msg-head { display:flex; justify-content:space-between; gap:10px; align-items:center; flex-wrap:wrap; }',
      '.cb-msg-body { display:grid; grid-template-columns:minmax(0,1fr) minmax(0,1fr); gap:14px; }',
      '@media (max-width:900px) { .cb-msg-body { grid-template-columns:1fr; } }',
      '.cb-preview { border:1px dashed var(--hair); border-radius:var(--r-md); padding:10px 12px; background:var(--surface2); display:flex; flex-direction:column; gap:8px; min-height:80px; }',
      '.cb-preview-text { white-space:pre-wrap; font-size:12.5px; line-height:1.5; color:var(--text); }',
      '.cb-preview-text b { display:block; margin-bottom:4px; }',
      '.cb-substeps { display:flex; flex-direction:column; gap:4px; font-size:12px; color:var(--text2); padding-left:8px; border-left:2px solid var(--hair); }',
      // Paso 4
      '.cb-review { display:grid; grid-template-columns:minmax(0,1fr) minmax(0,1fr); gap:16px; align-items:start; }',
      '@media (max-width:900px) { .cb-review { grid-template-columns:1fr; } }',
      '.cb-kv { display:grid; grid-template-columns:auto 1fr; gap:4px 12px; font-size:12.5px; }',
      '.cb-kv dt { color:var(--text3); } .cb-kv dd { margin:0; color:var(--text); }',
      '.cb-adv { border:1px solid var(--hair); border-radius:var(--r-md); }',
      '.cb-adv-head { width:100%; display:flex; justify-content:space-between; align-items:center; padding:10px 12px; background:none; border:0; font:inherit; font-weight:600; font-size:13px; color:var(--text); cursor:pointer; }',
      '.cb-adv-body { padding:0 12px 12px; display:grid; grid-template-columns:repeat(auto-fit,minmax(170px,1fr)); gap:10px; }',
      '.cb-days { display:flex; gap:6px; flex-wrap:wrap; }',
      '.cb-days label { display:inline-flex; align-items:center; gap:4px; font-size:12px; padding:4px 8px; border:1px solid var(--hair); border-radius:999px; cursor:pointer; }',
      '.cb-stopcard { display:flex; gap:10px; align-items:flex-start; padding:10px 12px; border-radius:var(--r-md); border:1px dashed var(--hair); color:var(--text3); font-size:12px; line-height:1.4; }',
      '.cb-stopcard .cb-ico { color:var(--text3); }',
    ].join('\n');
    var s = document.createElement('style');
    s.id = 'campaign-builder-styles';
    s.textContent = css;
    document.head.appendChild(s);
  }

  // ── Línea de tiempo (compartida: editable y solo lectura) ────────────────
  /**
   * opts: { readOnly, compact, selectedId, picker:{list,condId,index}, errors:{nodeId:[msg]},
   *         warnings:{nodeId:[msg]}, counters:{nodeId:{...}}, subtitle(node), onCard(nodeId) }
   */
  function renderTimeline(flow, opts) {
    injectStyles();
    var L = lib();
    var o = opts || {};
    var f = L.normalize(flow);
    var tl = h('div', { class: 'cb-tl' + (o.compact ? ' compact' : '') });
    var errors = o.errors || {};
    var warnings = o.warnings || {};
    var counters = o.counters || {};
    function add(parent, child) { if (child) parent.appendChild(child); }

    function plus(listKey, condId, index) {
      if (o.readOnly) return null;
      var on = o.picker && o.picker.list === listKey && String(o.picker.condId || '') === String(condId || '') && o.picker.index === index;
      var wrap = h('div', { class: 'cb-plus-wrap' });
      wrap.appendChild(h('div'));
      var line = h('div', { class: 'cb-plus-line', 'data-drop-list': listKey, 'data-drop-cond': condId || '', 'data-drop-index': String(index) });
      line.appendChild(h('button', { type: 'button', class: 'cb-plus' + (on ? ' on' : ''), title: 'Agregar paso aquí', 'data-action': 'cb-insert', 'data-list': listKey, 'data-cond': condId || '', 'data-index': String(index), html: ICONS.plus }));
      if (on) line.appendChild(renderPicker(listDepth(f, listKey, condId) < L.MAX_CONDITION_DEPTH, o.pickerDisabled || {}));
      wrap.appendChild(line);
      return wrap;
    }

    function card(node, isFirst, inBranch) {
      var isCond = node.type === 'condition';
      var meta = isCond ? { tone: 'purple' } : (L.CHANNEL_META[node.channel] || { tone: 'gray' });
      var item = h('div', { class: 'cb-item', draggable: o.readOnly ? null : 'true', 'data-drag-id': o.readOnly ? null : node.id, 'data-drag-cond': isCond ? '1' : null });
      var chip = h('span', { class: 'cb-chip' + (o.readOnly ? ' static' : ''), text: L.delayLabel(node, isFirst && !inBranch), 'data-action': o.readOnly ? null : 'cb-select', 'data-id': node.id, 'data-focus': 'delay' });
      item.appendChild(h('div', { class: 'cb-when' }, chip));
      var c = h(o.readOnly ? 'div' : 'button', {
        type: o.readOnly ? null : 'button',
        class: 'cb-card tone-' + meta.tone + (isCond ? ' cond' : '') + (o.selectedId === node.id ? ' on' : '') + (o.readOnly && !o.onCard ? ' static' : ''),
        'data-action': (o.readOnly && !o.onCard) ? null : 'cb-select', 'data-id': node.id,
      });
      c.appendChild(icon(isCond ? 'condition' : node.channel, meta.tone));
      var main = h('div', { class: 'cb-card-main' });
      main.appendChild(h('div', { class: 'cb-card-title', text: L.nodeTitle(node) }));
      var sub = o.subtitle ? o.subtitle(node) : defaultSubtitle(node);
      if (sub) main.appendChild(h('div', { class: 'cb-card-sub', text: sub }));
      var errs = errors[node.id] || [];
      var warns = warnings[node.id] || [];
      if (errs.length || warns.length) {
        var b = h('div', { class: 'cb-badges' });
        errs.forEach(function (m) { b.appendChild(h('span', { class: 'cb-badge', text: m })); });
        warns.forEach(function (m) { b.appendChild(h('span', { class: 'cb-badge amber', text: m })); });
        main.appendChild(b);
      }
      var st = counters[node.id];
      if (st) main.appendChild(renderStats(node, st));
      c.appendChild(main);
      item.appendChild(c);
      return item;
    }

    function branch(cond, key) {
      var box = h('div', { class: 'cb-branch' });
      box.appendChild(h('div', { class: 'cb-branch-lbl ' + key, text: key === 'yes' ? 'Sí' : 'No' }));
      var list = cond[key];
      if (!list.length && o.readOnly) box.appendChild(h('div', { class: 'cb-branch-empty', text: 'Sigue con el paso que viene después de la condición.' }));
      renderList(box, list, key, cond.id, true);
      return box;
    }

    // Una lista (la cadencia principal o una rama): las ramas admiten
    // condiciones anidadas (2026-11-06), así que se pinta recursivamente.
    function renderList(container, list, listKey, condId, inBranch) {
      add(container, plus(listKey, condId, 0));
      list.forEach(function (n, i) {
        if (n.type === 'condition') {
          var wrap = h('div', { class: 'cb-cond' });
          wrap.appendChild(card(n, i === 0, inBranch));
          var br = h('div', { class: 'cb-branches' });
          br.appendChild(branch(n, 'yes'));
          br.appendChild(branch(n, 'no'));
          wrap.appendChild(br);
          wrap.appendChild(h('div', { class: 'cb-join' }));
          container.appendChild(wrap);
        } else {
          container.appendChild(card(n, i === 0, inBranch));
        }
        add(container, plus(listKey, condId, i + 1));
      });
    }

    renderList(tl, f.nodes, 'root', null, false);
    if (!f.nodes.length && o.readOnly) tl.appendChild(h('div', { class: 'cb-hint', text: 'La cadencia está vacía.' }));
    var stop = h('div', { class: 'cb-item' }, h('div', { class: 'cb-when' }, h('span', { class: 'cb-chip static', text: 'Siempre' })),
      h('div', { class: 'cb-stopcard' }, icon('stop'), h('div', { text: 'La cadencia se detiene cuando el lead responde por cualquier canal, se da de baja o lo detienes tú.' })));
    tl.appendChild(stop);
    return tl;
  }

  /** Niveles de condición sobre una lista: 0 = cadencia principal, 1 = rama de una condición principal, … */
  function listDepth(flow, listKey, condId) {
    if (listKey === 'root' || !condId) return 0;
    return lib().depthOf(flow, condId) + 1;
  }
  /** Niveles de condición que ocupa un nodo con todo lo que tiene dentro (acción = 0). */
  function condHeight(node) {
    if (!node || node.type !== 'condition') return 0;
    var m = 0;
    node.yes.concat(node.no).forEach(function (n) { m = Math.max(m, condHeight(n)); });
    return 1 + m;
  }

  function renderPicker(allowCondition, disabled) {
    var L = lib();
    var p = h('div', { class: 'cb-picker' });
    ['whatsapp', 'email', 'linkedin_connect', 'linkedin_message', 'call'].forEach(function (ch) {
      var m = L.CHANNEL_META[ch];
      p.appendChild(h('button', { type: 'button', class: 'cb-pick', 'data-action': 'cb-pick', 'data-kind': ch, title: disabled[ch] || '' }, icon(ch, m.tone), m.short === 'WA' ? 'WhatsApp' : m.short));
    });
    var condDisabled = !allowCondition ? 'Ya hay ' + lib().MAX_CONDITION_DEPTH + ' condiciones una dentro de otra: agrega esta más afuera.' : '';
    p.appendChild(h('button', { type: 'button', class: 'cb-pick', 'data-action': 'cb-pick', 'data-kind': 'condition', disabled: !!condDisabled, title: condDisabled }, icon('condition', 'purple'), 'Condición'));
    p.appendChild(h('button', { type: 'button', class: 'cb-pick', 'data-action': 'cb-pick-close', title: 'Cerrar', text: '✕' }));
    return p;
  }

  function defaultSubtitle(node) {
    var L = lib();
    if (node.type === 'condition') {
      if (node.check === 'ai_column') return 'Sí: la columna IA tiene esa respuesta, con evidencia. No: otra respuesta, «No encontrado» o sin responder.';
      var c = L.CONDITION_LABELS[node.check];
      return c ? c.hint : '';
    }
    var k = node.content.kind;
    if (L.isNativeLinkedin(node)) {
      if (node.channel === 'linkedin_connect') return 'Solo la solicitud de conexión desde tu cuenta de LinkedIn, sin nota.';
      if (k === 'custom') return node.content.body ? excerpt(node.content.body, 110) : 'Sin texto todavía.';
      return 'Mensaje desde tu cuenta de LinkedIn, escrito por la IA para cada lead. Sale cuando acepta tu conexión.';
    }
    if (L.isLinkedin(node.channel)) {
      var chosen = node.settings && (node.settings.dripify_campaign_name || node.settings.linkedin_campaign_name);
      if (!chosen) return node.channel === 'linkedin_message' ? 'Elige la campaña de LinkedIn de solo mensaje.' : 'Elige la campaña de LinkedIn de solo conexión.';
      return node.channel === 'linkedin_message'
        ? 'Sube al lead a esa campaña, que manda ese único mensaje. Solo si ya aceptó tu conexión.'
        : 'Sube al lead a esa campaña, que manda solo la solicitud de conexión.';
    }
    if (k === 'ai') return (node.content.instructions ? 'Instrucciones: ' + excerpt(node.content.instructions, 90) : 'Mensaje escrito por la IA para cada lead con tu contexto de empresa.');
    if (k === 'custom') return node.content.body ? excerpt((node.content.subject ? node.content.subject + ' · ' : '') + node.content.body, 110) : 'Sin texto todavía.';
    if (k === 'template') {
      if (L.templateName(node)) return L.templateName(node) + ' (plantilla de WhatsApp)';
      if (node.settings && node.settings.template_slot) return (L.LEGACY_SLOT_LABELS[node.settings.template_slot] || 'Plantilla') + ' (plantilla de WhatsApp)';
      return 'Elige qué plantilla de WhatsApp se envía en este paso.';
    }
    return L.KIND_LABELS[k] || k;
  }

  var STAT_LABELS = [
    ['waiting', 'en espera'], ['sent', 'enviados'], ['delivered', 'entregados'], ['read', 'leídos'], ['opened', 'abiertos'],
    ['replied', 'respondieron'], ['skipped', 'omitidos'], ['failed', 'fallaron'], ['yes', 'Sí'], ['no', 'No'], ['queued', 'enrolados en Dripify'],
    ['connection_accepted', 'aceptaron'],
  ];
  function renderStats(node, st) {
    var box = h('div', { class: 'cb-stats' });
    var any = false;
    var L = node.settings && node.settings.learning;
    if (L && L.paused) {
      any = true;
      box.appendChild(h('span', { class: 'cb-stat cb-stat-paused', title: L.reason || '', text: '⏸ pausado por aprendizaje' }));
    } else if (L && (L.verdict === 'works' || L.verdict === 'fails')) {
      any = true;
      box.appendChild(h('span', { class: 'cb-stat ' + (L.verdict === 'works' ? 'cb-stat-works' : 'cb-stat-fails'), title: (L.replies || 0) + ' respuestas en ' + (L.sent || 0) + ' envíos', text: L.verdict === 'works' ? '✓ funciona' : '✗ sin respuestas' }));
    }
    STAT_LABELS.forEach(function (p) {
      var v = st[p[0]];
      if (!v) return;
      any = true;
      var el = h('span', { class: 'cb-stat' });
      el.appendChild(h('b', { text: String(v) }));
      el.appendChild(document.createTextNode(' ' + p[1]));
      box.appendChild(el);
    });
    if (!any) box.appendChild(h('span', { class: 'cb-stat', text: 'sin actividad' }));
    return box;
  }

  // ── Builder ──────────────────────────────────────────────────────────────
  function mount(container, opts) {
    injectStyles();
    var L = lib();
    var o = opts || {};
    var toast = o.toast || function (m) { console.log('[campaign-builder]', m); };
    var confirmModal = o.confirm || function (c) { if (global.confirm(c.message)) return Promise.resolve(c.onConfirm()); return Promise.resolve(); };

    var existing = o.campaign || null;
    var senderInfo = o.senderInfo || { name: '', role: '', company: '' };
    var waSender = o.whatsapp && o.whatsapp.config && o.whatsapp.config.sender;
    var draft = existing ? clone(existing) : {
      id: null,
      name: '',
      list_id: o.listId || (o.lists && o.lists[0] && o.lists[0].id) || null,
      flow: L.emptyFlow(),
      origin: null,
      review_required: false,
      timezone: defaultWindow().timezone,
      send_start_hour: defaultWindow().start_hour,
      send_end_hour: defaultWindow().end_hour,
      send_days: defaultWindow().days,
      daily_caps: { whatsapp: 50, email: 80 },
      sender: {
        name: (waSender && waSender.name) || senderInfo.name || '',
        role: (waSender && waSender.role) || senderInfo.role || '',
        company: (waSender && waSender.company) || senderInfo.company || '',
        email_account_id: (o.defaultEmailAccount && o.defaultEmailAccount.id) || '', email: (o.defaultEmailAccount && o.defaultEmailAccount.email) || '',
      },
    };
    draft.flow = L.normalize(draft.flow);
    // Pasos de WhatsApp que aún apuntan a una ranura vieja (Saludo 1 /
    // Recordatorio / Último intento): se reescriben con el nombre de la
    // plantilla que esa ranura enviaba, así el usuario ve cuál es y la cambia.
    // Una ranura sin plantilla detrás queda sin elegir: la validación la pide.
    (function () {
      var items = (o.whatsapp && o.whatsapp.config && o.whatsapp.config.templates && o.whatsapp.config.templates.items) || {};
      L.actions(draft.flow).forEach(function (a) {
        var slot = a.settings && a.settings.template_slot;
        if (!slot || a.content.kind !== 'template') return;
        var it = items[slot];
        var next = Object.assign({}, a.settings);
        delete next.template_slot;
        if (it && it.name) next.template_name = it.name;
        if (Object.keys(next).length) a.settings = next; else delete a.settings;
      });
    })();
    draft.sender = draft.sender || {};
    if (!draft.sender.email_account_id && o.defaultEmailAccount) { draft.sender.email_account_id = o.defaultEmailAccount.id; draft.sender.email = o.defaultEmailAccount.email || ''; }
    draft.daily_caps = Object.assign({ whatsapp: 50, email: 80 }, draft.daily_caps || {});
    draft.send_days = (draft.send_days || [1, 2, 3, 4, 5]).map(Number);
    delete draft.steps; delete draft.counts;

    var st = {
      step: 1,
      draft: draft,
      isNew: !existing,
      hasLeads: !!(existing && existing.total),
      startKind: existing && draft.flow.nodes.length ? 'current' : null,
      selectedId: null,
      picker: null,
      members: [],
      membersListId: null,
      membersLoading: false,
      aiLoading: false,
      rationale: null,
      cloneFrom: '',
      previews: {},       // nodeId → { memberId, loading, result, error }
      sampleId: null,
      advanced: false,
      saving: false,
      emailAccounts: o.emailAccounts || null,
      eleva: [],          // plantillas de Eleva publicadas (campaign_templates)
      elevaVertical: '',
      elevaCountry: '',
      elevaPick: '',
    };

    // Foto del borrador al abrir: al cancelar con cambios se pregunta antes de perderlos.
    var initialSnapshot = JSON.stringify(st.draft);
    function isDirty() { return JSON.stringify(st.draft) !== initialSnapshot; }
    /** El borrador se puede guardar a medias en cualquier paso (solo pide el nombre) mientras la campaña sea nueva o siga en borrador. */
    function canSaveDraftAnyStep() { return st.isNew || st.draft.status === 'draft'; }

    var root = h('div', { class: 'cb-root' });
    container.innerHTML = '';
    container.appendChild(root);
    root.addEventListener('click', onClick);
    root.addEventListener('dragstart', onDragStart);
    root.addEventListener('dragover', onDragOver);
    root.addEventListener('dragleave', onDragLeave);
    root.addEventListener('drop', onDrop);
    root.addEventListener('dragend', onDragEnd);

    if (st.emailAccounts === null && o.loadEmailAccounts) {
      o.loadEmailAccounts().then(function (list) {
        st.emailAccounts = list || [];
        var s = st.draft.sender;
        if (!s.email_account_id && st.emailAccounts.length) {
          var def = st.emailAccounts.find(function (a) { return a.default || a.is_default; }) || st.emailAccounts[0];
          s.email_account_id = def.id; s.email = def.email || '';
        }
        if (st.step >= 2) render();
      }).catch(function () { st.emailAccounts = []; });
    }
    if (o.loadTemplates) {
      Promise.resolve(o.loadTemplates()).then(function (list) {
        st.eleva = (Array.isArray(list) ? list : []).filter(function (t) { return t && t.id && L.validate(t.flow).ok; });
        if (st.eleva.length && st.step === 1) render();
      }).catch(function () { st.eleva = []; });
    }
    loadMembers();
    render();

    // ── datos ──
    // Columnas IA de la lista elegida (para la condición «Columna IA»), con
    // cuántos leads ya tienen respuesta. Solo lectura; sin la migración, vacío.
    function loadAiColumns() {
      var id = st.draft.list_id;
      if (st.aiColumnsListId === id) return Promise.resolve();
      st.aiColumnsListId = id;
      st.aiColumns = [];
      st.aiColumnsReady = false;
      var sb = global.supabaseClient;
      if (!id || !sb) return Promise.resolve();
      return Promise.resolve(sb.from('list_ai_columns').select('id, name, answer_type, options').eq('list_id', id).order('position', { ascending: true }))
        .then(function (r) {
          if (r.error || st.aiColumnsListId !== id) return;
          var cols = r.data || [];
          return Promise.all(cols.map(function (c) {
            return Promise.resolve(sb.from('list_ai_cells').select('id', { count: 'exact', head: true }).eq('column_id', c.id).eq('status', 'done'))
              .then(function (cr) { c.answered = cr && !cr.error && typeof cr.count === 'number' ? cr.count : null; return c; });
          })).then(function (withCounts) {
            if (st.aiColumnsListId !== id) return;
            st.aiColumns = withCounts;
            st.aiColumnsReady = true;
            render();
          });
        })
        .catch(function () { /* sin columnas IA: la condición lo dice */ });
    }

    function loadMembers() {
      loadAiColumns();
      var id = st.draft.list_id;
      if (!id || !o.fetchMembers) { st.members = []; st.membersListId = id; return Promise.resolve(); }
      if (st.membersListId === id && !st.membersLoading) return Promise.resolve();
      st.membersLoading = true;
      st.membersListId = id;
      return o.fetchMembers(id).then(function (rows) {
        if (st.membersListId !== id) return;
        st.members = rows || [];
        if (!st.sampleId || !st.members.some(function (m) { return String(m.id) === String(st.sampleId); })) st.sampleId = st.members.length ? st.members[0].id : null;
      }).catch(function (e) { st.members = []; toast(e.message || String(e), 'error'); })
        .then(function () { st.membersLoading = false; render(); });
    }

    // ── disponibilidad de canales ──
    function waOk() { return o.channelConnected ? !!o.channelConnected('whatsapp') : !!(o.whatsapp && o.whatsapp.status === 'connected'); }
    function dripifyOk() { return o.channelConnected ? !!o.channelConnected('linkedin') : !!(o.dripify && o.dripify.status === 'connected'); }
    function dripifyCampaigns() { return (o.dripify && o.dripify.config && o.dripify.config.campaigns) || []; }
    // LinkedIn nativo (Unipile): la cuenta de LinkedIn propia conectada.
    /**
     * Con qué cuentas de LinkedIn sale esta campaña. Escribe en
     * sender.linkedin_account_ids (campaign-run lo lee): ninguna marcada = la
     * cuenta principal; con varias, cada lead queda con una al azar, en partes
     * iguales, y sigue con ella toda la cadencia.
     */
    function linkedinAccountPicker(accs) {
      var sender = st.draft.sender || (st.draft.sender = {});
      var known = accs.map(function (a) { return String(a.id); });
      var chosen = (Array.isArray(sender.linkedin_account_ids) ? sender.linkedin_account_ids.map(String) : []).filter(function (id) { return known.indexOf(id) !== -1; });
      var card = h('div', { class: 'chart-card' });
      card.appendChild(h('div', { class: 'cb-lbl', text: 'Cuentas de LinkedIn de esta campaña' }));
      var boxes = h('div', { class: 'cmp-check', style: 'margin-top:6px' });
      accs.forEach(function (a) {
        var cb = h('input', { type: 'checkbox', value: a.id });
        cb.checked = chosen.indexOf(String(a.id)) !== -1;
        cb.addEventListener('change', function () {
          sender.linkedin_account_ids = Array.prototype.slice.call(boxes.querySelectorAll('input[type=checkbox]:checked')).map(function (x) { return x.value; });
          render();
        });
        boxes.appendChild(h('label', { style: 'display:flex;gap:8px;align-items:center;font:inherit;text-transform:none;letter-spacing:0;color:inherit;padding:3px 0;cursor:pointer' }, cb,
          h('span', { class: 'notranslate', 'data-no-i18n': '1', text: a.name }), a.ok ? null : h('span', { class: 'cb-hint', text: '(necesita atención)' })));
      });
      card.appendChild(boxes);
      var hint = !chosen.length
        ? 'Ninguna marcada: sale todo desde tu cuenta principal (' + accs[0].name + ').'
        : chosen.length === 1
          ? 'Todos los leads de esta campaña salen desde esa cuenta.'
          : 'Prueba A/B: los leads se reparten al azar en partes iguales entre las ' + chosen.length + ' cuentas y cada lead sigue siempre con la misma. Compara el resultado en el detalle de la campaña con el filtro «Cuenta de LinkedIn».';
      card.appendChild(h('div', { class: 'cb-hint', style: 'margin-top:6px', text: hint }));
      return card;
    }
    function nativeOk() { return typeof o.linkedinNative === 'function' ? !!o.linkedinNative() : !!o.linkedinNative; }
    function dripifyConnected() { return !!(o.dripify && o.dripify.status === 'connected'); }
    function ownLinkedinCampaigns() { return (typeof o.linkedinCampaigns === 'function' ? o.linkedinCampaigns() : o.linkedinCampaigns) || []; }
    function linkedinSettings(row) {
      if (global.LinkedinCampaigns) return global.LinkedinCampaigns.settingsFor(row);
      var sst = { linkedin_campaign_id: row.id, linkedin_campaign_name: row.name };
      if (row.dripify_campaign_id) { sst.dripify_campaign_id = row.dripify_campaign_id; sst.dripify_campaign_name = row.dripify_campaign_name || row.name; }
      return sst;
    }
    /**
     * Campaña por defecto de un paso de LinkedIn: solo se elige sola si el
     * usuario tiene UNA campaña propia de ese propósito. Las campañas que ya
     * existen en Dripify no se pueden clasificar por API (la Open API no
     * expone la secuencia), así que esas siempre las elige el usuario.
     */
    function defaultLinkedinSettings(channel) {
      // Con la cuenta propia conectada, el paso sale desde ahí por defecto.
      if (nativeOk()) return { linkedin_via: 'unipile' };
      var want = channel === 'linkedin_message' ? 'message' : 'connect';
      var own = ownLinkedinCampaigns().filter(function (x) { return (x.purpose || 'connect') === want; });
      return own.length === 1 ? linkedinSettings(own[0]) : {};
    }
    /** Un paso que apunta a una campaña de Predictable ya vinculada recibe el id de Dripify (por si se vinculó después). */
    function syncLinkedinSettings() {
      var own = ownLinkedinCampaigns();
      L.actions(st.draft.flow).forEach(function (a) {
        if (!L.isLinkedin(a.channel) || !(a.settings && a.settings.linkedin_campaign_id)) return;
        var lc = own.find(function (x) { return String(x.id) === String(a.settings.linkedin_campaign_id); });
        if (lc) a.settings = linkedinSettings(lc);
      });
    }
    // Catálogo completo del tenant (lo sincroniza channel-connect `sync_templates`).
    // No hay plantillas predeterminadas: cada paso elige la suya.
    function waCatalogue() { return (o.whatsapp && o.whatsapp.config && o.whatsapp.config.templates && o.whatsapp.config.templates.all) || []; }
    /** Plantilla elegida para un paso (settings.template_name), o null si no hay o ya no existe. */
    function stepTemplate(a) {
      var nm = L.templateName(a);
      if (!nm) return null;
      return waCatalogue().find(function (t) { return t.name === nm; }) || null;
    }
    /** ¿Los emails de esta campaña salen por buzones propios (no por Apollo)? */
    function usesMailboxes() { return !!(o.usesMailboxes && o.usesMailboxes(st.draft.sender || {})); }
    function apolloOk() {
      if (o.channelConnected) return !!o.channelConnected('email');
      return st.emailAccounts === null ? true : st.emailAccounts.length > 0;
    }
    function needOk(need) {
      if (!need) return true;
      if (o.channelConnected) return !!o.channelConnected(NEED_KEY[need] || need);
      if (need === 'whatsapp') return waOk();
      if (need === 'dripify') return dripifyOk();
      if (need === 'apollo') return apolloOk();
      return true;
    }
    function needLabel(need) {
      var k = NEED_KEY[need] || need;
      if (o.channelLabel) return o.channelLabel(k);
      return k === 'whatsapp' ? 'WhatsApp' : k === 'linkedin' ? 'LinkedIn' : k === 'email' ? 'Email' : k === 'call' ? 'llamada' : need;
    }

    // ── validación ──
    function flowErrors() {
      var v = L.validate(st.draft.flow);
      var byNode = {};
      v.errors.forEach(function (e) { (byNode[e.nodeId || '_'] = byNode[e.nodeId || '_'] || []).push(e.message.replace(/^(Paso \d+|Rama (Sí|No), paso \d+): /, '')); });
      return { ok: v.ok, byNode: byNode, list: v.errors };
    }
    function flowWarnings() {
      var w = {};
      L.actions(st.draft.flow).forEach(function (a) {
        var list = [];
        if (a.channel === 'whatsapp') {
          if (!waOk()) list.push('WhatsApp sin conectar');
          else if (a.content.kind === 'template') {
            var t = stepTemplate(a);
            // Sin plantilla elegida ya lo marca la validación ("elige una plantilla").
            if (!t) { if (L.templateName(a)) list.push('la plantilla ya no está en tu WhatsApp'); }
            else if (!/approved/i.test(String(t.status || ''))) {
              var tst = String(t.status || 'pendiente').toLowerCase();
              list.push(TEMPLATE_DEAD.test(tst) ? 'plantilla ' + tst + ': el paso se omite' : 'plantilla ' + tst);
            }
          } else list.push('solo con sesión de 24 h abierta');
        }
        if (L.isLinkedin(a.channel)) {
          if (L.isNativeLinkedin(a) ? !nativeOk() : !dripifyConnected()) list.push('LinkedIn sin conectar');
          else if (a.settings && a.settings.linkedin_campaign_id && !a.settings.dripify_campaign_id) list.push('campaña sin crear en Dripify');
          // Un mensaje de LinkedIn solo sale si el lead aceptó la conexión:
          // si no hay un paso de conexión antes, el motor lo omite siempre.
          if (a.channel === 'linkedin_message' && !hasChannelBefore(a.id, 'linkedin_connect')) list.push('no hay una conexión de LinkedIn antes: se omitiría');
        }
        if (a.channel === 'email' && !apolloOk()) list.push('Email sin conectar');
        if (list.length) w[a.id] = list;
      });
      allConditions(st.draft.flow.nodes).forEach(function (n) {
        if (n.check === 'ai_column') {
          var r = n.settings && n.settings.ai_column;
          if (r && st.aiColumnsReady && st.aiColumnsListId === st.draft.list_id && !(st.aiColumns || []).some(function (c) { return String(c.id) === String(r.column_id); })) {
            w[n.id] = ['la columna «' + (r.column_name || 'IA') + '» no es de la lista elegida: siempre dará "No"'];
          }
          return;
        }
        var c = L.CONDITION_LABELS[n.check];
        if (c && c.needs && !needOk(c.needs)) w[n.id] = ['necesita ' + needLabel(c.needs)];
        // Preguntar "¿leyó el WhatsApp?" sin haber mandado ninguno responde
        // siempre que no: la rama Sí quedaría muerta.
        if (c && c.after && !hasChannelBefore(n.id, c.after)) {
          (w[n.id] = w[n.id] || []).push('no hay un paso de ' + needLabel(c.after) + ' antes: siempre dará "No"');
        }
      });
      return w;
    }
    /**
     * ¿Hay un paso de ese canal ANTES de este nodo en el camino principal?
     * `want` puede ser un canal del grafo (linkedin_connect) o el canal de la
     * UI (linkedin / whatsapp / email), que cubre los dos pasos de LinkedIn.
     */
    function hasChannelBefore(nodeId, want) {
      var match = function (a) {
        if (want === 'linkedin') return L.isLinkedin(a.channel);
        return a.channel === want;
      };
      // Recorre en orden. Dentro de una condición, el nodo puede estar en una
      // de sus ramas (a cualquier profundidad): solo cuenta lo que hay ANTES
      // en ese camino (lo de la otra rama no lo recorre este lead). Una
      // condición que no lo contiene cuenta entera, como antes.
      function walk(list, found) {
        for (var i = 0; i < list.length; i++) {
          var x = list[i];
          if (x.id === nodeId) return { hit: true, found: found };
          if (x.type === 'action') { if (match(x)) found = true; continue; }
          var y = walk(x.yes, found);
          if (y.hit) return y;
          var n = walk(x.no, found);
          if (n.hit) return n;
          found = y.found || n.found;
        }
        return { hit: false, found: found };
      }
      return walk(st.draft.flow.nodes, false).found;
    }
    function allConditions(list) {
      var out = [];
      (list || []).forEach(function (n) {
        if (n.type !== 'condition') return;
        out.push(n);
        out.push.apply(out, allConditions(n.yes));
        out.push.apply(out, allConditions(n.no));
      });
      return out;
    }
    /**
     * ¿Se puede poner esta condición (id existente o null = una nueva) en esa
     * lista? No dentro de sí misma y sin pasar MAX_CONDITION_DEPTH niveles.
     */
    function conditionFits(id, listKey, condId) {
      var height = 1;
      if (id) {
        var loc = locate(id);
        if (!loc) return false;
        height = condHeight(loc.node);
        for (var c = condId; c; ) {
          if (c === id) return false;
          var up = locate(c);
          c = up && up.parent ? up.parent.id : null;
        }
      }
      return listDepth(st.draft.flow, listKey, condId) + height <= L.MAX_CONDITION_DEPTH;
    }
    function stepBlockers(step) {
      var msgs = [];
      if (step === 1) {
        if (!String(st.draft.name || '').trim()) msgs.push('Escribe un nombre para la campaña.');
        if (!st.draft.flow.nodes.length) msgs.push('Elige un punto de partida para la cadencia.');
      }
      if (step === 2 || step === 3) {
        var fe = flowErrors();
        if (!fe.ok) msgs.push(fe.list.length === 1 ? fe.list[0].message : fe.list.length + ' pasos tienen errores: corrígelos en la línea de tiempo.');
      }
      if (step === 4) {
        var s = st.draft.sender || {};
        var hasEmailStep = L.actions(st.draft.flow).some(function (a) { return a.channel === 'email'; });
        if (hasEmailStep && !usesMailboxes() && !s.email_account_id && !(st.emailAccounts && st.emailAccounts.length)) msgs.push('La cadencia tiene emails: conecta el canal Email (o elige la cuenta remitente en Ajustes avanzados).');
        if (Number(st.draft.send_end_hour) <= Number(st.draft.send_start_hour)) msgs.push('La hora de fin debe ser mayor que la de inicio.');
        if (!(st.draft.send_days || []).length) msgs.push('Elige al menos un día de envío.');
      }
      return msgs;
    }
    function canReach(step) {
      for (var s = 1; s < step; s++) if (stepBlockers(s).length) return false;
      return true;
    }

    // ── operaciones sobre el grafo ──
    function locate(id) { return L.find(st.draft.flow, id); }
    function listFor(listKey, condId) {
      if (listKey === 'root') return st.draft.flow.nodes;
      var loc = locate(condId);
      return loc && loc.node.type === 'condition' ? loc.node[listKey] : null;
    }
    function nextAngle(channel) {
      var order = ['apertura', 'valor', 'prueba_social', 'objecion', 'ultima_carta'];
      var used = {};
      L.actions(st.draft.flow).forEach(function (a) { if (a.channel === channel && a.content.kind === 'ai') used[a.content.angle] = true; });
      for (var i = 0; i < order.length; i++) if (!used[order[i]]) return order[i];
      return 'libre';
    }
    function newAction(channel, first) {
      var node = { id: L.newId(), type: 'action', channel: channel, delay: { mode: 'after_prev', days: first ? 0 : 2, hours: 0 }, content: { kind: 'ai', angle: 'apertura' } };
      // WhatsApp: sin plantilla elegida; el usuario la escoge en el panel del paso.
      if (channel === 'whatsapp') node.content = { kind: 'template' };
      else if (channel === 'email') node.content = { kind: 'ai', angle: nextAngle('email') };
      else if (L.isLinkedin(channel)) {
        node.content = { kind: 'ai', angle: 'apertura' };
        node.settings = defaultLinkedinSettings(channel);
      }
      else if (channel === 'call') node.content = { kind: 'ai', angle: nextAngle('call') };
      return node;
    }
    function newCondition() {
      var check = 'has_email';
      var hasLi = L.actions(st.draft.flow).some(function (a) { return a.channel === 'linkedin_connect'; });
      if (hasLi && dripifyOk()) check = 'linkedin_connected';
      else if (L.actions(st.draft.flow).some(function (a) { return a.channel === 'email'; }) && apolloOk()) check = 'email_opened';
      else if (L.actions(st.draft.flow).some(function (a) { return a.channel === 'whatsapp'; }) && waOk()) check = 'whatsapp_read';
      return { id: L.newId(), type: 'condition', check: check, delay: { mode: 'after_prev', days: 2, hours: 0 }, yes: [], no: [] };
    }
    function insertNode(kind) {
      var p = st.picker;
      if (!p) return;
      var list = listFor(p.list, p.condId);
      if (!list) return;
      if (kind === 'condition' && !conditionFits(null, p.list, p.condId)) { toast('Ya hay ' + L.MAX_CONDITION_DEPTH + ' condiciones una dentro de otra: agrega esta más afuera.', 'warn'); return; }
      var node = kind === 'condition' ? newCondition() : newAction(kind, p.list === 'root' && p.index === 0);
      list.splice(p.index, 0, node);
      st.draft.flow = L.normalize(st.draft.flow);
      st.picker = null;
      st.selectedId = node.id;
      markCustom();
    }
    function removeNode(id) {
      var loc = locate(id);
      if (!loc) return;
      loc.list.splice(loc.index, 1);
      if (st.selectedId === id) st.selectedId = null;
      delete st.previews[id];
      markCustom();
    }
    function moveNode(id, dir) {
      var loc = locate(id);
      if (!loc) return;
      var j = loc.index + dir;
      if (j < 0 || j >= loc.list.length) return;
      loc.list.splice(loc.index, 1);
      loc.list.splice(j, 0, loc.node);
      st.draft.flow = L.normalize(st.draft.flow);
      markCustom();
    }
    /** Mueve un paso (o una condición con sus ramas) a otra posición o rama. */
    function moveNodeTo(id, listKey, condId, index) {
      var loc = locate(id);
      if (!loc) return false;
      if (loc.node.type === 'condition' && !conditionFits(id, listKey, condId)) { toast(condId === id || listKey === 'root' ? 'Una condición no puede ir dentro de sus propias ramas.' : 'Ahí quedaría más de ' + L.MAX_CONDITION_DEPTH + ' condiciones una dentro de otra.', 'warn'); return false; }
      var target = listFor(listKey, condId);
      if (!target) return false;
      var at = index;
      if (target === loc.list && at > loc.index) at -= 1;
      if (target === loc.list && at === loc.index) return false;
      loc.list.splice(loc.index, 1);
      target.splice(Math.max(0, Math.min(at, target.length)), 0, loc.node);
      st.draft.flow = L.normalize(st.draft.flow);
      st.selectedId = id;
      st.picker = null;
      markCustom();
      return true;
    }
    function markCustom() {
      if (st.draft.origin && st.draft.origin !== 'custom' && !/^(ai|template:|clone:|eleva:)/.test(st.draft.origin)) st.draft.origin = 'custom';
    }
    function setFlow(flow, origin) {
      st.draft.flow = L.normalize(flow);
      st.draft.origin = origin;
      st.selectedId = null;
      st.picker = null;
      st.previews = {};
      // LinkedIn: si solo hay una campaña activa en Dripify, se preselecciona.
      // Con la cuenta propia conectada, los pasos de LinkedIn sin campaña
      // elegida salen desde ahí.
      var dcs = dripifyCampaigns().filter(function (d) { return d.active !== false; });
      L.actions(st.draft.flow).forEach(function (a) {
        if (!L.isLinkedin(a.channel) || (a.settings && (a.settings.dripify_campaign_id || a.settings.linkedin_campaign_id || a.settings.linkedin_via))) return;
        if (nativeOk()) a.settings = { linkedin_via: 'unipile' };
        else if (dcs.length === 1 && a.channel === 'linkedin_connect') a.settings = { dripify_campaign_id: dcs[0].id, dripify_campaign_name: dcs[0].name };
      });
      st.draft.flow = L.normalize(st.draft.flow);
    }

    // ── render ──
    function render() {
      syncLinkedinSettings();
      var focus = document.activeElement;
      var focusKey = focus && root.contains(focus) && focus.getAttribute('data-key');
      var selStart = focusKey && typeof focus.selectionStart === 'number' ? focus.selectionStart : null;
      root.innerHTML = '';
      root.appendChild(renderHeader());
      var body = h('div');
      if (st.step === 1) body.appendChild(renderBase());
      else if (st.step === 2) body.appendChild(renderCadence());
      else if (st.step === 3) body.appendChild(renderMessages());
      else body.appendChild(renderReview());
      root.appendChild(body);
      root.appendChild(renderFooter());
      if (focusKey) {
        var again = root.querySelector('[data-key="' + focusKey + '"]');
        if (again) { again.focus(); if (selStart != null && typeof again.setSelectionRange === 'function') { try { again.setSelectionRange(selStart, selStart); } catch (e) { /* no-op */ } } }
      }
    }

    function renderHeader() {
      var head = h('div', { class: 'cb-head' });
      var left = h('div');
      left.appendChild(h('div', { class: 'chart-title', text: st.isNew ? 'Nueva campaña' : 'Editar campaña' + (st.draft.name ? ' · ' + st.draft.name : '') }));
      var steps = h('div', { class: 'cb-steps', style: 'margin-top:8px' });
      STEPS.forEach(function (s) {
        var cls = 'cb-step' + (s.n === st.step ? ' current' : (s.n < st.step || canReach(s.n) ? ' done' : ''));
        var el = h('button', { type: 'button', class: cls, 'data-action': 'cb-goto', 'data-step': String(s.n), disabled: !(s.n === st.step || s.n < st.step || canReach(s.n)) }, h('b', { text: String(s.n) }), s.label);
        steps.appendChild(el);
      });
      left.appendChild(steps);
      head.appendChild(left);
      head.appendChild(h('button', { type: 'button', class: 'btn btn-ghost btn-sm', 'data-action': 'cb-cancel', text: 'Cancelar' }));
      return head;
    }

    function renderFooter() {
      var foot = h('div', { class: 'cb-foot' });
      var blockers = stepBlockers(st.step);
      var msg = h('div', { class: 'cb-foot-msg' + (blockers.length ? ' err' : '') });
      msg.textContent = blockers.length ? blockers[0] : (st.step === 2 ? 'Duración aproximada: ' + L.durationDays(st.draft.flow) + ' días · ' + L.actions(st.draft.flow).length + ' envíos por lead.' : '');
      foot.appendChild(msg);
      var right = h('div', { class: 'pros-actions' });
      if (st.step > 1) right.appendChild(h('button', { type: 'button', class: 'btn btn-ghost btn-sm', 'data-action': 'cb-back', text: '← Atrás' }));
      if (st.step < 4 && canSaveDraftAnyStep()) right.appendChild(h('button', { type: 'button', class: 'btn btn-ghost btn-sm', 'data-action': 'cb-save-draft', disabled: st.saving, title: 'Guárdala como está y termínala después desde «Editar».', text: 'Guardar borrador' }));
      if (st.step < 4) right.appendChild(h('button', { type: 'button', class: 'btn btn-primary btn-sm', 'data-action': 'cb-next', disabled: !!blockers.length, text: 'Siguiente →' }));
      else {
        right.appendChild(h('button', { type: 'button', class: 'btn btn-ghost btn-sm', 'data-action': 'cb-save-draft', disabled: st.saving, text: st.isNew ? 'Guardar borrador' : 'Guardar cambios' }));
        if (st.isNew || st.draft.status !== 'active') {
          var launch = h('button', { type: 'button', class: 'btn btn-primary btn-sm', 'data-action': 'cb-launch', disabled: !!blockers.length || st.saving || !st.draft.list_id, text: st.isNew ? 'Lanzar campaña' : 'Guardar y activar', 'data-credit-cost': 'campaign_send', 'data-credit-muted': '' });
          right.appendChild(launch);
        }
      }
      foot.appendChild(right);
      return foot;
    }

    // ── Paso 1 · Base ──
    function renderBase() {
      var box = h('div', { style: 'display:flex;flex-direction:column;gap:16px' });
      var nameI = h('input', { type: 'text', placeholder: 'Ej. CFOs retail Perú · septiembre', value: st.draft.name || '', 'data-key': 'name', maxlength: '120', required: 'required', 'aria-required': 'true', oninput: function () {
        var had = !!String(st.draft.name || '').trim();
        st.draft.name = nameI.value;
        var has = !!String(st.draft.name || '').trim();
        if (has) { st.nameMissing = false; nameI.classList.remove('cb-input-err'); var hint = root.querySelector('.cb-name-hint'); if (hint) hint.remove(); }
        // Con o sin nombre cambian los pasos habilitados y el botón «Siguiente».
        if (had !== has) refresh();
      } });
      if (st.nameMissing) nameI.classList.add('cb-input-err');
      var listSel = h('select', { onchange: function () { st.draft.list_id = listSel.value || null; loadMembers(); render(); } });
      listSel.appendChild(h('option', { value: '', text: 'Sin lista (enrolas después)', selected: !st.draft.list_id }));
      (o.lists || []).forEach(function (l) {
        listSel.appendChild(h('option', { value: l.id, text: l.name + ' (' + (l.member_count || 0) + ')', selected: String(l.id) === String(st.draft.list_id) }));
      });
      var listBox = h('div', { class: 'form-group' }, h('div', { class: 'cb-lbl', text: 'Lista de leads' }), listSel);
      if (st.draft.list_id) {
        if (st.membersLoading) listBox.appendChild(h('div', { class: 'cb-hint', style: 'margin-top:6px', text: 'Contando teléfonos, emails y perfiles…' }));
        else {
          var ms = st.members;
          var c = h('div', { class: 'cb-counts' });
          c.appendChild(h('span', {}, h('b', { text: String(ms.length) }), ' leads'));
          c.appendChild(h('span', {}, h('b', { text: String(ms.filter(hasPhone).length) }), ' con teléfono'));
          c.appendChild(h('span', {}, h('b', { text: String(ms.filter(hasEmail).length) }), ' con email'));
          c.appendChild(h('span', {}, h('b', { text: String(ms.filter(hasLinkedin).length) }), ' con LinkedIn'));
          listBox.appendChild(c);
          if (!ms.length) listBox.appendChild(h('div', { class: 'cb-warn', style: 'margin-top:4px', text: 'La lista está vacía: agrega leads desde Búsqueda antes de lanzar.' }));
        }
      } else if (!(o.lists || []).length) {
        listBox.appendChild(h('div', { class: 'cb-hint', style: 'margin-top:6px', text: 'Aún no tienes listas. Puedes guardar la campaña y enrolar leads después.' }));
      }
      var nameBox = h('div', { class: 'form-group' }, h('div', { class: 'cb-lbl', text: 'Nombre de la campaña *' }), nameI);
      if (!String(st.draft.name || '').trim()) nameBox.appendChild(h('div', { class: 'cb-name-hint ' + (st.nameMissing ? 'cb-warn' : 'cb-hint'), style: 'margin-top:6px', text: 'Obligatorio: ponle nombre antes de elegir el punto de partida.' }));
      box.appendChild(h('div', { class: 'cb-grid2' }, nameBox, listBox));

      // Con qué se entrenaron los mensajes y la cadencia IA de esta cuenta
      // (js/ai-training.js lo pinta; sin ese módulo queda vacío).
      box.appendChild(h('div', { 'data-ai-training-badge': 'campaigns' }));
      // Con una cadencia ya armada (también en una campaña nueva, al volver
      // del paso 2 para corregir el nombre o la lista) se muestra primero y
      // marcada: volver a pulsar la plantilla de origen ya no la rearma sin preguntar.
      var hasFlow = st.draft.flow.nodes.length > 0;
      var picked = hasFlow ? 'current' : st.startKind;
      box.appendChild(h('div', { class: 'cb-lbl', style: 'margin-bottom:0', text: hasFlow ? 'Cadencia' : 'Punto de partida' }));
      var cards = h('div', { class: 'cb-cards' });
      if (hasFlow) {
        var cur = h('button', { type: 'button', class: 'cb-start on', 'data-action': 'cb-start', 'data-kind': 'current' });
        cur.appendChild(h('div', { class: 'cb-start-title', text: st.isNew ? 'Tu cadencia · seguir editando' : 'Cadencia actual' }));
        cur.appendChild(h('div', { class: 'cb-start-sub', text: L.actions(st.draft.flow).length + ' envíos · ' + L.durationDays(st.draft.flow) + ' días' + (st.hasLeads ? ' · hay leads en curso: al editar, siguen desde su paso.' : '') }));
        cur.appendChild(miniFlow(st.draft.flow));
        cards.appendChild(cur);
      }
      // IA
      // data-credit-pos="inside": credit-costs.js coloca el badge DENTRO de la
      // tarjeta. Como hermano caía en el grid de tarjetas y se estiraba en un
      // círculo azul gigante (border-radius:999px sobre una celda de 200 px).
      var ai = h('button', { type: 'button', class: 'cb-start' + (picked === 'ai' ? ' on' : ''), 'data-action': 'cb-start', 'data-kind': 'ai', disabled: st.aiLoading, 'data-credit-cost': 'campaign_recommendation', 'data-credit-pos': 'inside' });
      ai.appendChild(h('div', { class: 'cb-start-title' }, icon('ai', 'purple'), st.aiLoading ? 'Armando la cadencia…' : 'Recomendada por la IA'));
      ai.appendChild(h('div', { class: 'cb-start-sub', text: 'Arma la cadencia con tu contexto de empresa, el ICP y el brief, y con los canales que tienes conectados: ' + channelSummary() + '. Después la ajustas paso a paso.' }));
      cards.appendChild(ai);
      // Plantillas
      L.templates().forEach(function (t) {
        var missing = t.needs.filter(function (n) { return !needOk(n); });
        var b = h('button', { type: 'button', class: 'cb-start' + (picked === 'template:' + t.key ? ' on' : ''), 'data-action': 'cb-start', 'data-kind': 'template:' + t.key });
        b.appendChild(h('div', { class: 'cb-start-title', text: 'Plantilla · ' + t.label }));
        b.appendChild(h('div', { class: 'cb-start-sub', text: t.summary }));
        b.appendChild(miniFlow(t.build()));
        if (missing.length) b.appendChild(h('div', { class: 'cb-warn', text: 'Necesita ' + joinAnd(missing.map(needLabel)) + '. Puedes empezar igual y conectar después.' }));
        cards.appendChild(b);
      });
      // Plantillas de Eleva (por vertical y país)
      if (st.eleva.length) cards.appendChild(elevaCard());
      // Clonar
      var sources = (o.campaigns || []).filter(function (c) { return c.flow && L.normalize(c.flow).nodes.length && String(c.id) !== String(st.draft.id || ''); });
      if (sources.length) {
        var cl = h('div', { class: 'cb-start' + (picked && picked.indexOf('clone:') === 0 ? ' on' : '') });
        cl.appendChild(h('div', { class: 'cb-start-title', text: 'Clonar otra campaña' }));
        var sel = h('select', { onchange: function () { st.cloneFrom = sel.value; } });
        sel.appendChild(h('option', { value: '', text: 'Elige la campaña…' }));
        sources.forEach(function (c) { sel.appendChild(h('option', { value: c.id, text: c.name, selected: String(c.id) === String(st.cloneFrom) })); });
        cl.appendChild(sel);
        cl.appendChild(h('button', { type: 'button', class: 'btn btn-ghost btn-sm', 'data-action': 'cb-start', 'data-kind': 'clone', text: 'Usar su cadencia' }));
        cards.appendChild(cl);
      }
      // Desde cero
      var z = h('button', { type: 'button', class: 'cb-start' + (picked === 'scratch' ? ' on' : ''), 'data-action': 'cb-start', 'data-kind': 'scratch' });
      z.appendChild(h('div', { class: 'cb-start-title', text: 'Desde cero' }));
      z.appendChild(h('div', { class: 'cb-start-sub', text: 'Línea de tiempo vacía: agrega los pasos y las condiciones uno a uno.' }));
      cards.appendChild(z);
      box.appendChild(cards);
      if (st.rationale && st.startKind === 'ai') box.appendChild(h('div', { class: 'cb-note accent' }, h('b', { text: 'Por qué esta cadencia: ' }), st.rationale));
      return box;
    }
    function elevaCard() {
      var verticals = [], countries = [];
      st.eleva.forEach(function (t) {
        if (verticals.indexOf(t.vertical) === -1) verticals.push(t.vertical);
        var c = t.country || '';
        if (countries.indexOf(c) === -1) countries.push(c);
      });
      var matches = st.eleva.filter(function (t) {
        return (!st.elevaVertical || t.vertical === st.elevaVertical) && (!st.elevaCountry || (t.country || '') === st.elevaCountry);
      });
      if (!matches.some(function (t) { return t.id === st.elevaPick; })) st.elevaPick = matches.length ? matches[0].id : '';
      var pick = st.eleva.find(function (t) { return t.id === st.elevaPick; }) || null;
      var card = h('div', { class: 'cb-start' + (picked && picked.indexOf('eleva:') === 0 ? ' on' : '') });
      card.appendChild(h('div', { class: 'cb-start-title', text: 'Plantilla de Eleva' }));
      card.appendChild(h('div', { class: 'cb-start-sub', text: 'Cadencias que Eleva usa por vertical y país. Al usarla eliges tus plantillas de WhatsApp y tus campañas de LinkedIn.' }));
      var vSel = h('select', { 'aria-label': 'Vertical', onchange: function () { st.elevaVertical = vSel.value; render(); } });
      vSel.appendChild(h('option', { value: '', text: 'Todas las verticales' }));
      verticals.forEach(function (v) { vSel.appendChild(h('option', { value: v, text: v, selected: v === st.elevaVertical })); });
      var cSel = h('select', { 'aria-label': 'País', onchange: function () { st.elevaCountry = cSel.value; render(); } });
      cSel.appendChild(h('option', { value: '', text: 'Todos los países' }));
      countries.forEach(function (c) { if (c) cSel.appendChild(h('option', { value: c, text: c, selected: c === st.elevaCountry })); });
      card.appendChild(h('div', { style: 'display:flex;gap:6px;flex-wrap:wrap' }, vSel, cSel));
      if (matches.length) {
        var tSel = h('select', { 'aria-label': 'Plantilla', onchange: function () { st.elevaPick = tSel.value; render(); } });
        matches.forEach(function (t) { tSel.appendChild(h('option', { value: t.id, text: t.name + (t.country ? ' · ' + t.country : ''), selected: t.id === st.elevaPick })); });
        card.appendChild(tSel);
      } else {
        card.appendChild(h('div', { class: 'cb-hint', text: 'No hay plantillas para esa combinación.' }));
      }
      if (pick) {
        if (pick.summary) card.appendChild(h('div', { class: 'cb-start-sub', text: pick.summary }));
        if (pick.results_note) card.appendChild(h('div', { class: 'cb-hint', text: pick.results_note }));
        card.appendChild(miniFlow(pick.flow));
        card.appendChild(h('button', { type: 'button', class: 'btn btn-ghost btn-sm', 'data-action': 'cb-start', 'data-kind': 'eleva', text: 'Usar esta plantilla' }));
      }
      return card;
    }
    /** Copia de la plantilla sin lo que es de otra cuenta: plantilla de WhatsApp, campaña de Dripify. */
    function elevaFlow(t) {
      var f = L.cloneWithNewIds(t.flow);
      L.actions(f).forEach(function (a) {
        var set = a.settings || {};
        ['template_name', 'template_slot', 'linkedin_campaign_id', 'dripify_campaign_id', 'linkedin_campaign_name', 'dripify_campaign_name'].forEach(function (k) { delete set[k]; });
        a.settings = set;
      });
      return f;
    }
    // «A y B» en el idioma de la interfaz (js/i18n.js); sin i18n, en español.
    function joinAnd(arr) { return global.i18n && global.i18n.list ? global.i18n.list(arr) : arr.join(' y '); }
    function channelSummary() {
      var parts = [];
      parts.push('WhatsApp ' + (waOk() ? 'sí' : 'no'));
      parts.push('email ' + (apolloOk() ? 'sí' : 'no'));
      parts.push('LinkedIn ' + (dripifyOk() ? 'sí' : 'no'));
      return parts.join(', ');
    }
    function miniFlow(flow) {
      var f = L.normalize(flow);
      var m = h('div', { class: 'cb-mini' });
      (function dots(list) {
        list.forEach(function (n) {
          if (n.type === 'condition') { m.appendChild(h('span', { class: 'purple', title: L.nodeTitle(n) })); dots(n.yes); dots(n.no); }
          else m.appendChild(h('span', { class: (L.CHANNEL_META[n.channel] || {}).tone || 'gray', title: L.nodeTitle(n) }));
        });
      })(f.nodes);
      return m;
    }

    function startWith(kind) {
      if (kind === 'current') { st.step = 2; st.picker = null; return render(); }
      // El nombre va primero: sin él no se arma la cadencia (antes se podía
      // seguir sin nombre y al lanzar había que volver al paso 1).
      if (!String(st.draft.name || '').trim()) {
        st.nameMissing = true;
        render();
        var ni = root.querySelector('[data-key="name"]');
        if (ni) { ni.focus(); if (ni.scrollIntoView) ni.scrollIntoView({ block: 'center', behavior: 'smooth' }); }
        return toast('Primero escribe el nombre de la campaña.', 'warn');
      }
      var replace = function () {
        if (kind === 'ai') return startAi();
        if (kind === 'scratch') { setFlow(L.emptyFlow(), 'custom'); st.startKind = 'scratch'; st.step = 2; st.picker = { list: 'root', condId: null, index: 0 }; return render(); }
        if (kind === 'clone') {
          var src = (o.campaigns || []).find(function (c) { return String(c.id) === String(st.cloneFrom); });
          if (!src) return toast('Elige la campaña que quieres clonar.', 'warn');
          setFlow(L.cloneWithNewIds(src.flow), 'clone:' + src.id);
          if (!st.draft.name) st.draft.name = src.name + ' (copia)';
          st.startKind = 'clone:' + src.id;
          st.step = 2;
          return render();
        }
        if (kind === 'eleva') {
          var et = st.eleva.find(function (x) { return x.id === st.elevaPick; });
          if (!et) return toast('Elige una plantilla de Eleva.', 'warn');
          setFlow(elevaFlow(et), 'eleva:' + et.id);
          if (!st.draft.name) st.draft.name = String(et.name || '').slice(0, 120);
          st.startKind = 'eleva:' + et.id;
          st.step = 2;
          return render();
        }
        if (kind.indexOf('template:') === 0) {
          var t = L.templates().find(function (x) { return 'template:' + x.key === kind; });
          if (!t) return;
          setFlow(t.build(), kind);
          st.startKind = kind;
          st.step = 2;
          return render();
        }
      };
      if (st.draft.flow.nodes.length) {
        return confirmModal({
          title: 'Reemplazar la cadencia', confirmLabel: 'Reemplazar',
          message: st.hasLeads ? 'Esta campaña tiene leads en curso. Si reemplazas la cadencia, el motor los sigue por el orden de los pasos nuevos; los pasos ya enviados no se repiten.' : 'Se descartan los pasos que tienes en la línea de tiempo.',
          onConfirm: replace,
        });
      }
      return replace();
    }
    function startAi() {
      if (!o.edgeFetch) return toast('No hay conexión con el servidor.', 'error');
      st.aiLoading = true;
      render();
      return o.edgeFetch('generate-campaign', { list_id: st.draft.list_id || null, name: st.draft.name || '' }).then(function (r) {
        var v = L.validate(r && r.flow);
        if (!v.ok) throw new Error('La cadencia que devolvió la IA no es válida: ' + v.errors.map(function (e) { return e.message; }).join(' '));
        setFlow(r.flow, 'ai');
        if (!st.draft.name && r.name) st.draft.name = String(r.name).slice(0, 120);
        st.rationale = r.rationale ? String(r.rationale) : null;
        if (st.rationale && Array.isArray(r.knowledge) && r.knowledge.length) st.rationale += ' (Basada en tu base de entrenamiento: ' + r.knowledge.map(function (k) { return k.title; }).join(' · ') + '.)';
        st.startKind = 'ai';
        st.step = 2;
        toast('Cadencia recomendada lista. Revísala paso a paso.', 'success');
      }).catch(function (e) {
        var msg = e && e.message ? e.message : String(e);
        if (e && e.status === 402) msg = 'No tienes créditos suficientes para la cadencia recomendada (6 créditos).';
        toast(msg, 'error');
      }).then(function () { st.aiLoading = false; render(); });
    }

    // ── Paso 2 · Cadencia ──
    function renderCadence() {
      var wrap = h('div', { style: 'display:flex;flex-direction:column;gap:12px' });
      if (st.rationale && st.startKind === 'ai') {
        var note = h('div', { class: 'cb-note accent', style: 'display:flex;gap:10px;align-items:flex-start' });
        note.appendChild(h('div', { style: 'flex:1' }, h('b', { text: 'Por qué esta cadencia: ' }), st.rationale));
        note.appendChild(h('button', { type: 'button', class: 'btn btn-ghost btn-sm', 'data-action': 'cb-dismiss-rationale', text: '✕' }));
        wrap.appendChild(note);
      }
      wrap.appendChild(h('div', { class: 'cb-hint', text: 'Cada tarjeta es un envío. La espera cuenta desde el paso anterior; "junto con el anterior" sale a la misma hora. El "+" agrega WhatsApp, email, LinkedIn o una condición con ramas Sí / No que se vuelven a unir al final.' }));
      wrap.appendChild(renderPalette());
      var grid = h('div', { class: 'cb-cad' });
      var fe = flowErrors();
      var pickerDisabled = {};
      grid.appendChild(renderTimeline(st.draft.flow, { selectedId: st.selectedId, picker: st.picker, errors: fe.byNode, warnings: flowWarnings(), pickerDisabled: pickerDisabled }));
      grid.appendChild(renderPanel(fe));
      wrap.appendChild(grid);
      return wrap;
    }

    /** Paleta arrastrable: un canal o una condición se suelta en cualquier "+" (clic = al final). */
    function renderPalette() {
      var p = h('div', { class: 'cb-palette', title: 'Arrastra un canal a la cadencia o a una rama Sí / No. Con un clic se agrega al final.' });
      p.appendChild(h('span', { class: 'cb-palette-lbl', text: 'Arrastra a la cadencia:' }));
      ['whatsapp', 'email', 'linkedin_connect', 'linkedin_message', 'call'].forEach(function (ch) {
        var m = L.CHANNEL_META[ch];
        p.appendChild(h('button', { type: 'button', class: 'cb-pick', draggable: 'true', 'data-drag-kind': ch, 'data-action': 'cb-palette-add', 'data-kind': ch }, icon(ch, m.tone), m.short === 'WA' ? 'WhatsApp' : m.short));
      });
      p.appendChild(h('button', { type: 'button', class: 'cb-pick', draggable: 'true', 'data-drag-kind': 'condition', 'data-action': 'cb-palette-add', 'data-kind': 'condition' }, icon('condition', 'purple'), 'Condición'));
      p.appendChild(h('span', { class: 'cb-hint', text: 'También puedes arrastrar una tarjeta para moverla, incluso a otra rama.' }));
      return p;
    }

    function renderPanel(fe) {
      var panel = h('div', { class: 'cb-panel' });
      var loc = st.selectedId ? locate(st.selectedId) : null;
      if (!loc) {
        panel.appendChild(h('div', { class: 'cb-panel-title', text: 'Selecciona un paso' }));
        panel.appendChild(h('div', { class: 'cb-hint', text: 'Toca una tarjeta para cambiar su canal, su espera y su contenido, o el "+" para agregar un paso.' }));
        if (!st.draft.flow.nodes.length) panel.appendChild(h('div', { class: 'cb-hint', text: 'La línea de tiempo está vacía: empieza con el "+" de arriba.' }));
        var errsAll = fe.list.filter(function (e) { return !e.nodeId; });
        errsAll.forEach(function (e) { panel.appendChild(h('div', { class: 'cb-err', text: e.message })); });
        return panel;
      }
      var node = loc.node;
      var label = loc.parent ? ('Rama ' + (loc.branch === 'yes' ? 'Sí' : 'No') + ' · paso ' + (loc.index + 1)) : 'Paso ' + (loc.index + 1);
      var title = h('div', { class: 'cb-panel-title' }, icon(node.type === 'condition' ? 'condition' : node.channel, node.type === 'condition' ? 'purple' : (L.CHANNEL_META[node.channel] || {}).tone), label);
      panel.appendChild(title);
      (fe.byNode[node.id] || []).forEach(function (m) { panel.appendChild(h('div', { class: 'cb-err', text: '⚠ ' + m })); });
      (flowWarnings()[node.id] || []).forEach(function (m) { panel.appendChild(h('div', { class: 'cb-warn', text: '⚠ ' + m })); });

      if (node.type === 'condition') renderConditionFields(panel, node, loc);
      else renderActionFields(panel, node, loc);

      var acts = h('div', { class: 'pros-actions', style: 'margin-top:4px' });
      acts.appendChild(h('button', { type: 'button', class: 'btn btn-ghost btn-sm', 'data-action': 'cb-move', 'data-id': node.id, 'data-dir': '-1', disabled: loc.index === 0, title: 'Subir', text: '↑' }));
      acts.appendChild(h('button', { type: 'button', class: 'btn btn-ghost btn-sm', 'data-action': 'cb-move', 'data-id': node.id, 'data-dir': '1', disabled: loc.index >= loc.list.length - 1, title: 'Bajar', text: '↓' }));
      acts.appendChild(h('button', { type: 'button', class: 'btn btn-ghost btn-sm', 'data-action': 'cb-del', 'data-id': node.id, text: 'Eliminar' }));
      panel.appendChild(acts);
      return panel;
    }

    function delayFields(node, loc) {
      var box = h('div', { class: 'form-group' });
      box.appendChild(h('div', { class: 'cb-lbl', text: 'Cuándo' }));
      var isFirstRoot = !loc.parent && loc.index === 0;
      var prevIsAction = loc.index > 0 && loc.list[loc.index - 1].type === 'action';
      var canWith = node.type === 'action' && prevIsAction;
      var d = node.delay;
      var grid = h('div', { class: 'cb-delay' });
      var daysI = h('input', { type: 'number', min: '0', max: '365', value: String(d.days), 'data-key': 'delay-days', oninput: function () { d.days = Math.max(0, Math.min(365, Math.round(Number(daysI.value) || 0))); refresh(); } });
      var hoursI = h('input', { type: 'number', min: '0', max: '23', value: String(d.hours), 'data-key': 'delay-hours', oninput: function () { d.hours = Math.max(0, Math.min(23, Math.round(Number(hoursI.value) || 0))); refresh(); } });
      grid.appendChild(h('div', {}, h('div', { class: 'cb-hint', text: 'Días' }), daysI));
      grid.appendChild(h('div', {}, h('div', { class: 'cb-hint', text: 'Horas' }), hoursI));
      if (node.type === 'action') {
        var radios = h('div', { style: 'display:flex;flex-direction:column;gap:6px;margin-bottom:8px' });
        var r1 = h('input', { type: 'radio', name: 'cb-delay-' + node.id, checked: d.mode !== 'with_prev', onchange: function () { d.mode = 'after_prev'; render(); } });
        var r2 = h('input', { type: 'radio', name: 'cb-delay-' + node.id, checked: d.mode === 'with_prev', disabled: !canWith, onchange: function () { d.mode = 'with_prev'; d.days = 0; d.hours = 0; render(); } });
        radios.appendChild(h('label', { class: 'cb-radio' }, r1, h('span', {}, isFirstRoot ? 'Al enrolar (o después de una espera)' : 'Después del paso anterior', h('small', { text: isFirstRoot ? 'Día 0 = sale en cuanto el lead entra, dentro de la ventana horaria.' : 'La espera cuenta desde que salió el paso anterior.' }))));
        radios.appendChild(h('label', { class: 'cb-radio' }, r2, h('span', {}, 'Junto con el anterior', h('small', { text: canWith ? 'Sale a la misma hora que el envío anterior (por ejemplo, el email que refuerza al WhatsApp).' : 'Necesita otro envío justo antes.' }))));
        box.appendChild(radios);
        if (d.mode === 'with_prev') { daysI.disabled = true; hoursI.disabled = true; }
      } else {
        box.appendChild(h('div', { class: 'cb-hint', style: 'margin-bottom:6px', text: 'Cuánto esperar después del paso anterior antes de evaluar la condición (da tiempo a que acepte, lea o abra).' }));
      }
      box.appendChild(grid);
      return box;
    }

    function renderActionFields(panel, node, loc) {
      // Canal
      var chBox = h('div', { class: 'form-group' });
      chBox.appendChild(h('div', { class: 'cb-lbl', text: 'Canal' }));
      var seg = h('div', { class: 'cb-seg' });
      ['whatsapp', 'email', 'linkedin_connect', 'linkedin_message', 'call'].forEach(function (ch) {
        var m = L.CHANNEL_META[ch];
        var b = h('button', { type: 'button', class: node.channel === ch ? 'on' : '', onclick: function () {
          if (node.channel === ch) return;
          node.channel = ch;
          if (ch === 'whatsapp') { node.content = { kind: 'template' }; delete node.settings; }
          else if (ch === 'email') { node.content = { kind: node.content.kind === 'custom' ? 'custom' : 'ai', angle: nextAngle('email'), subject: node.content.subject, body: node.content.body }; delete node.settings; }
          else if (ch === 'call') { node.content = { kind: node.content.kind === 'custom' ? 'custom' : 'ai', angle: nextAngle('call'), body: node.content.body }; delete node.settings; if (node.delay.mode === 'with_prev') node.delay = { mode: 'after_prev', days: 1, hours: 0 }; }
          // Conexión y mensaje son campañas DISTINTAS en Dripify: al cambiar
          // de una a otra la campaña elegida deja de servir.
          else node.settings = defaultLinkedinSettings(ch);
          st.draft.flow = L.normalize(st.draft.flow);
          markCustom();
          render();
        } }, m.short === 'WA' ? 'WhatsApp' : m.short);
        if (!needOk(m.needs)) b.appendChild(h('small', { text: 'sin conectar' }));
        seg.appendChild(b);
      });
      chBox.appendChild(seg);
      panel.appendChild(chBox);
      panel.appendChild(delayFields(node, loc));
      panel.appendChild(contentFields(node, { compact: true }));
    }

    function contentFields(node, fopts) {
      var box = h('div', { style: 'display:flex;flex-direction:column;gap:10px' });
      var liNative = L.isNativeLinkedin(node);
      if (L.isLinkedin(node.channel) && liNative && !nativeOk()) {
        box.appendChild(h('div', { class: 'cb-hint', text: 'Conecta tu cuenta de LinkedIn en Canales → LinkedIn para que este paso salga.' }));
      }
      // Dripify ya no se ofrece para pasos nuevos: solo se muestra el selector
      // en un paso que ya lo usaba, para pasarlo a la cuenta propia.
      if (L.isLinkedin(node.channel) && !liNative && nativeOk()) {
        // Cómo sale el paso: desde la cuenta propia (Unipile) o por Dripify (heredado).
        var via = h('div', { class: 'cb-seg' });
        var viaBtn = function (native, label, small) {
          var b = h('button', { type: 'button', class: liNative === native ? 'on' : '', onclick: function () {
            if (native) node.settings = { linkedin_via: 'unipile' };
            else { var keep = node.settings || {}; delete keep.linkedin_via; node.settings = keep; }
            node.content = { kind: 'ai', angle: node.content.angle || nextAngle(node.channel) };
            st.draft.flow = L.normalize(st.draft.flow);
            markCustom(); render();
          } }, label);
          if (small) b.appendChild(h('small', { text: small }));
          return b;
        };
        box.appendChild(h('div', { class: 'cb-lbl', text: 'Cómo sale' }));
        via.appendChild(viaBtn(true, 'Desde mi cuenta de LinkedIn', nativeOk() ? 'Predictable envía el texto de este paso' : 'Conecta tu cuenta en Campañas → LinkedIn'));
        via.appendChild(viaBtn(false, 'Campaña de Dripify (anterior)', 'Dripify envía con sus propias plantillas'));
        box.appendChild(via);
      }
      if (L.isLinkedin(node.channel) && liNative) {
        var isConnect = node.channel === 'linkedin_connect';
        box.appendChild(h('div', { class: 'cb-hint', text: isConnect
          ? 'Envía solo la solicitud de conexión desde tu cuenta, sin nota (la nota en la invitación es de LinkedIn Premium). Lo que quieras decirle va en un paso «LinkedIn · mensaje» después. Si ya son contactos, el paso se omite y la conexión cuenta como aceptada.'
          : 'Envía un mensaje desde tu cuenta en cuanto el lead acepta tu conexión. Si todavía no aceptó, el paso espera (hasta ' + L.LINKEDIN_ACCEPT_WAIT_DAYS + ' días desde la invitación; luego se omite y sigue con el siguiente). Si no se le envió invitación, se omite.' }));
        box.appendChild(h('div', { class: 'cb-note', text: 'Topes por cuenta para cuidar tu LinkedIn: 20 invitaciones por día (100 por semana) y 50 mensajes por día, dentro de la ventana horaria de la campaña y con 2 a 8 minutos entre envíos. Cuesta 1 crédito por envío.' }));
        if (isConnect) return box;
      } else if (L.isLinkedin(node.channel)) {
        var isMsg = node.channel === 'linkedin_message';
        var want = isMsg ? 'message' : 'connect';
        box.appendChild(h('div', { class: 'cb-lbl', text: isMsg ? 'Campaña de LinkedIn (solo mensaje)' : 'Campaña de LinkedIn (solo conexión)' }));
        var dcs = dripifyCampaigns();
        // Solo las del propósito del paso: mezclarlas es justo lo que hace que
        // Dripify siga mandando mensajes por su cuenta.
        var own = ownLinkedinCampaigns().filter(function (x) { return (x.purpose || 'connect') === want; });
        var settings = node.settings || {};
        var current = settings.linkedin_campaign_id ? 'own:' + settings.linkedin_campaign_id : (settings.dripify_campaign_id ? 'dr:' + settings.dripify_campaign_id : '');
        var sel = h('select', { onchange: function () {
          var v = sel.value;
          if (v.indexOf('own:') === 0) {
            var lc = own.find(function (x) { return String(x.id) === v.slice(4); });
            node.settings = lc ? linkedinSettings(lc) : {};
          } else if (v.indexOf('dr:') === 0) {
            var dc = dcs.find(function (x) { return String(x.id) === v.slice(3); });
            node.settings = dc ? { dripify_campaign_id: dc.id, dripify_campaign_name: dc.name } : {};
          } else node.settings = {};
          markCustom();
          render();
        } });
        sel.appendChild(h('option', { value: '', text: (own.length || dcs.length) ? 'Elige la campaña de LinkedIn…' : (dripifyOk() ? 'Sin campañas de LinkedIn: crea una' : 'Conecta LinkedIn primero') }));
        if (settings.linkedin_campaign_id && !own.some(function (x) { return String(x.id) === String(settings.linkedin_campaign_id); })) {
          // La campaña elegida cambió de propósito (o el paso cambió de canal).
          sel.appendChild(h('option', { value: current, text: (settings.linkedin_campaign_name || 'Campaña elegida') + ' (no es ' + (isMsg ? 'de mensaje' : 'de conexión') + ')', selected: true }));
        }
        if (own.length) {
          var g1 = h('optgroup', { label: 'Creadas en Predictable' });
          own.forEach(function (lc) { g1.appendChild(h('option', { value: 'own:' + lc.id, text: lc.name + (lc.dripify_campaign_id ? '' : ' (sin vincular en Dripify)'), selected: current === 'own:' + lc.id })); });
          sel.appendChild(g1);
        }
        if (dcs.length) {
          var g2 = h('optgroup', { label: 'Ya existentes en Dripify' });
          dcs.forEach(function (dc) { g2.appendChild(h('option', { value: 'dr:' + dc.id, text: dc.name + (dc.active === false ? ' (inactiva)' : ''), selected: current === 'dr:' + dc.id })); });
          sel.appendChild(g2);
        }
        var liRow = h('div', { class: 'cb-li-row' });
        liRow.appendChild(sel);
        if (o.openLinkedinDesigner) {
          var ownSel = settings.linkedin_campaign_id ? own.find(function (x) { return String(x.id) === String(settings.linkedin_campaign_id); }) : null;
          liRow.appendChild(h('button', { type: 'button', class: 'btn btn-ghost btn-sm', text: ownSel ? (ownSel.dripify_campaign_id ? 'Editar' : 'Editar / vincular') : '+ Crear campaña', onclick: function () {
            o.openLinkedinDesigner({
              campaign: ownSel || null,
              purpose: want,
              lockPurpose: true, // el paso fija el tipo: una de mensaje no sirve a un paso de conexión
              defaultName: st.draft.name ? st.draft.name + ' · ' + (isMsg ? 'mensaje de LinkedIn' : 'conexión de LinkedIn') : '',
              sampleMemberId: st.members.length ? (sampleMember() || st.members[0]).id : null,
              onSaved: function (row) { node.settings = linkedinSettings(row); markCustom(); render(); },
              onDeleted: function () { node.settings = {}; render(); },
            });
          } }));
        }
        box.appendChild(liRow);
        if (settings.linkedin_campaign_id && !settings.dripify_campaign_id) {
          box.appendChild(h('div', { class: 'cb-note amber', text: 'Esta campaña todavía no existe en Dripify. Créala allá con el mismo nombre (Editar / vincular te da cada texto para copiar): el paso espera y se vincula solo en cuanto exista.' }));
        }
        box.appendChild(h('div', { class: 'cb-hint', text: isMsg
          ? 'Este paso sube al lead a una campaña de Dripify que SOLO manda un mensaje, y solo si ya aceptó tu conexión. El texto se escribe en Dripify (su API no acepta texto por lead). Sale desde tu cuenta de LinkedIn al ritmo que decide Dripify.'
          : 'Este paso sube al lead a una campaña de Dripify que SOLO manda la solicitud de conexión. Sale desde tu cuenta de LinkedIn al ritmo que decide Dripify.' }));
        box.appendChild(h('div', { class: 'cb-note', text: 'Importante: la campaña que elijas en Dripify tiene que tener un único paso. Si trae su propia secuencia de mensajes, Dripify la sigue por su cuenta y seguirá escribiendo aunque el lead ya te haya respondido por WhatsApp o por email — Predictable no puede detener lo que corre allá. Por eso la conexión y cada mensaje son pasos separados aquí.' }));
        return box;
      }
      box.appendChild(h('div', { class: 'cb-lbl', text: 'Contenido' }));
      var seg = h('div', { class: 'cb-seg' });
      function modeBtn(kind, label, small) {
        var b = h('button', { type: 'button', class: node.content.kind === kind ? 'on' : '', onclick: function () {
          if (kind !== 'template' && node.settings) {
            delete node.settings.template_name; delete node.settings.template_slot;
            if (!Object.keys(node.settings).length) delete node.settings;
          }
          if (kind === 'template') { if (node.content.kind !== 'template') node.content = { kind: 'template' }; }
          else if (kind === 'ai') node.content = { kind: 'ai', angle: node.content.angle || nextAngle(node.channel), instructions: node.content.instructions };
          else node.content = { kind: 'custom', subject: node.content.subject || '', body: node.content.body || '' };
          st.draft.flow = L.normalize(st.draft.flow);
          markCustom();
          render();
        } }, label);
        if (small) b.appendChild(h('small', { text: small }));
        return b;
      }
      var isCall = node.channel === 'call';
      seg.appendChild(modeBtn('ai', isCall ? 'Guion IA' : 'IA personalizada', isCall ? 'Recomendado: un guion distinto por lead' : 'Recomendado: un mensaje distinto por lead'));
      seg.appendChild(modeBtn('custom', isCall ? 'Mi guion' : 'Mi texto', 'El mismo texto con variables'));
      if (node.channel === 'whatsapp') seg.appendChild(modeBtn('template', 'Plantilla de WhatsApp', 'Aprobada por Meta: abre conversación'));
      box.appendChild(seg);
      if (isCall) {
        // La llamada la hace una persona: el paso crea una tarea en Llamadas y
        // la cadencia espera su resultado hasta este plazo (call_wait_days).
        var wait = h('input', { type: 'number', min: '1', max: '14', value: String(L.callWaitDays(node)), style: 'width:80px', onchange: function () {
          var v = Math.max(1, Math.min(14, Math.round(Number(wait.value) || 3)));
          node.settings = Object.assign({}, node.settings || {}, { call_wait_days: v });
          wait.value = String(v);
          markCustom(); refresh();
        } });
        box.appendChild(h('div', { class: 'form-group' }, h('div', { class: 'cb-hint', style: 'margin-bottom:4px', text: 'Días que la cadencia espera la llamada' }), wait));
        box.appendChild(h('div', { class: 'cb-hint', text: 'Este paso crea una tarea en Campañas → Llamadas con el guion. Cuando marcas el resultado, la cadencia sigue: «Reunión agendada» y «No interesado» la detienen; «Contestó» y «Buzón» se pueden usar en una condición. Si nadie llama en ese plazo, el paso se omite. Sin teléfono, se omite.' }));
      }

      var kind = node.content.kind;
      if (kind === 'ai') {
        var angSel = h('select', { onchange: function () { node.content.angle = angSel.value; markCustom(); refresh(); } });
        L.ANGLES.forEach(function (a) { angSel.appendChild(h('option', { value: a, text: L.ANGLE_LABELS[a], selected: node.content.angle === a })); });
        box.appendChild(h('div', { class: 'form-group' }, h('div', { class: 'cb-hint', style: 'margin-bottom:4px', text: 'Ángulo' }), angSel));
        var ins = h('textarea', { placeholder: 'Instrucciones para la IA en este paso (opcional). Ej.: menciona el caso de un cliente de retail; no hables de precio.', 'data-key': 'ins-' + node.id, maxlength: '600', oninput: function () { node.content.instructions = ins.value; refresh(); } });
        ins.value = node.content.instructions || '';
        box.appendChild(h('div', { class: 'form-group' }, h('div', { class: 'cb-hint', style: 'margin-bottom:4px', text: 'Instrucciones' }), ins));
        if (node.channel === 'whatsapp') box.appendChild(h('div', { class: 'cb-note amber', text: 'WhatsApp solo permite texto libre dentro de las 24 h siguientes a un mensaje del lead. Si no hay conversación abierta, este paso se omite; para abrir conversación usa una plantilla de WhatsApp.' }));
        else if (isCall) box.appendChild(h('div', { class: 'cb-hint', text: 'La IA escribe el guion de cada lead 24 h antes (apertura, preguntas, objeciones, cierre y mensaje de buzón) con el ángulo de ESTE paso y lo que ya se le envió. Cuesta 2 créditos por guion.' }));
        else box.appendChild(h('div', { class: 'cb-hint', text: 'La IA escribe el mensaje de cada lead 24 h antes del envío, con el ángulo y las instrucciones de ESTE paso, tu contexto de empresa, el brief y lo que ya se le envió. Cuesta 2 créditos por mensaje.' }));
      } else if (kind === 'custom') {
        var fields = [];
        var subj = null;
        if (node.channel === 'email') {
          subj = h('input', { type: 'text', placeholder: 'Asunto', value: node.content.subject || '', 'data-key': 'subj-' + node.id, maxlength: '200', oninput: function () { node.content.subject = subj.value; refresh(); } });
          fields.push(subj);
        }
        var ta = h('textarea', { placeholder: node.channel === 'email' ? 'Hola {{nombre}}, vi que lideras {{cargo}} en {{empresa}}…' : isCall ? 'Hola {{nombre}}, te llamo de… ¿tienes 30 segundos?' : node.channel === 'linkedin_connect' ? 'Nota de la invitación: Hola {{nombre}}, vi que lideras {{cargo}} en {{empresa}}…' : 'Texto del mensaje', 'data-key': 'body-' + node.id, maxlength: node.channel === 'linkedin_connect' ? String(L.LINKEDIN_NOTE_MAX) : '4000', style: fopts && fopts.compact ? '' : 'min-height:140px', oninput: function () { node.content.body = ta.value; refresh(); } });
        ta.value = node.content.body || '';
        fields.push(ta);
        // Los botones de variables insertan en el asunto o en el cuerpo, según cuál se enfocó último.
        box.appendChild(varChips(fields));
        if (subj) box.appendChild(subj);
        box.appendChild(ta);
        box.appendChild(h('div', { class: 'cb-hint', text: isCall ? 'El mismo guion para todos los leads; las variables se reemplazan con los datos de cada uno en la tarea de llamar.' : 'El mismo texto para todos los leads; las variables se reemplazan con los datos de cada uno al enviar.' }));
        if (node.channel === 'whatsapp') box.appendChild(h('div', { class: 'cb-note amber', text: 'WhatsApp solo permite texto libre dentro de las 24 h siguientes a un mensaje del lead. Si no hay conversación abierta, este paso se omite.' }));
      } else {
        var chosen = L.templateName(node);
        var tsel = h('select', { onchange: function () {
          var v = tsel.value;
          var next = Object.assign({}, node.settings || {});
          delete next.template_slot;
          if (v) next.template_name = v; else delete next.template_name;
          node.content = { kind: 'template' };
          if (Object.keys(next).length) node.settings = next; else delete node.settings;
          markCustom(); render();
        } });
        // Todas las plantillas del tenant que se pueden enviar: aprobadas
        // primero y luego las que Meta sigue revisando. Ninguna viene elegida
        // de antemano: cada paso escoge la suya.
        tsel.appendChild(h('option', { value: '', text: 'Elige una plantilla…', selected: !chosen }));
        var cat = waCatalogue().filter(function (t) { return t && t.name; });
        var approved = cat.filter(function (t) { return /approved/i.test(String(t.status || '')); });
        var pending = cat.filter(function (t) { return !/approved/i.test(String(t.status || '')) && !TEMPLATE_DEAD.test(String(t.status || '')); });
        function addGroup(label, list, suffix) {
          if (!list.length) return;
          var grp = h('optgroup', { label: label });
          list.forEach(function (t) {
            grp.appendChild(h('option', { value: t.name, text: t.name + (suffix ? suffix(t) : '') + (t.body ? ' — ' + excerpt(t.body, 60) : ''), selected: chosen === t.name }));
          });
          tsel.appendChild(grp);
        }
        addGroup('Aprobadas', approved);
        addGroup('En revisión de Meta', pending, function (t) { return ' · ' + String(t.status || 'pendiente').toLowerCase(); });
        // La elegida ya no se puede enviar (borrada, rechazada…) o ya no está:
        // se muestra igual para que el usuario vea qué tenía y la cambie.
        if (chosen && !approved.concat(pending).some(function (t) { return t.name === chosen; })) {
          var gone = cat.find(function (t) { return t.name === chosen; });
          tsel.appendChild(h('option', { value: chosen, text: chosen + ' · ' + (gone ? String(gone.status || '').toLowerCase() : 'ya no existe'), selected: true }));
        }
        box.appendChild(tsel);
        var t = stepTemplate(node);
        if (!waOk()) box.appendChild(h('div', { class: 'cb-warn', text: 'Conecta WhatsApp para usar tus plantillas.' }));
        else if (!cat.length) box.appendChild(h('div', { class: 'cb-warn', text: 'No tienes plantillas en WhatsApp todavía. Créalas en Campañas → WhatsApp → "+ Nueva plantilla" y vuelve aquí a elegirla.' }));
        else if (!chosen) box.appendChild(h('div', { class: 'cb-hint', text: 'Elige qué plantilla se envía en este paso. Puedes usar una distinta en cada paso de WhatsApp de la cadencia.' }));
        else if (!t) box.appendChild(h('div', { class: 'cb-warn', text: 'Esta plantilla ya no está en tu cuenta de WhatsApp. Elige otra.' }));
        else {
          var status = String(t.status || 'PENDING');
          var dead = TEMPLATE_DEAD.test(status);
          box.appendChild(h('div', { class: 'cb-row' }, pill(status, /approved/i.test(status) ? 'green' : dead ? 'red' : 'amber'), h('span', { class: 'cb-hint', text: dead ? 'Meta no va a aprobar esta plantilla: el paso se omite y el lead sigue con el canal siguiente. Elige otra plantilla aquí.' : /approved/i.test(status) ? 'Aprobada por Meta.' : 'En revisión de Meta: el paso espera hasta que la aprueben.' })));
          box.appendChild(h('div', { class: 'cb-note', text: t.body || '' }));
          if (t.buttons && t.buttons.length) box.appendChild(h('div', { class: 'cb-hint', text: 'Botones: ' + t.buttons.map(function (x) { return x.text; }).join(' · ') }));
        }
      }
      return box;
    }

    function renderConditionFields(panel, node, loc) {
      var box = h('div', { class: 'form-group' });
      box.appendChild(h('div', { class: 'cb-lbl', text: 'Condición' }));
      var sel = h('select', { onchange: function () {
        node.check = sel.value;
        if (node.check === 'ai_column') node.settings = { ai_column: defaultAiColumnRule() };
        else delete node.settings;
        markCustom(); render();
      } });
      L.CONDITIONS.forEach(function (c) {
        var m = L.CONDITION_LABELS[c];
        var ok = !m.needs || needOk(m.needs);
        sel.appendChild(h('option', { value: c, text: '¿' + m.label + '?' + (ok ? '' : ' · necesita ' + needLabel(m.needs)), disabled: !ok && node.check !== c, selected: node.check === c }));
      });
      box.appendChild(sel);
      var m2 = L.CONDITION_LABELS[node.check];
      if (m2) box.appendChild(h('div', { class: 'cb-hint', style: 'margin-top:6px', text: m2.hint + ' Si se cumple, el lead sigue por la rama Sí; si no, por la rama No. Una rama vacía salta al paso que viene después de la condición.' }));
      if (node.check === 'ai_column') box.appendChild(aiColumnFields(node));
      panel.appendChild(box);
      panel.appendChild(delayFields(node, loc));
    }

    function defaultAiColumnRule() {
      var c = (st.aiColumns || [])[0];
      if (!c) return null;
      return L.normalizeAiColumnRule({ column_id: c.id, column_name: c.name, answer_type: c.answer_type, op: c.answer_type === 'boolean' ? 'yes' : 'answered' });
    }

    // Columna + operador + valor de la condición «Columna IA».
    function aiColumnFields(node) {
      var wrap = h('div', { style: 'display:flex;flex-direction:column;gap:8px;margin-top:10px' });
      var cols = st.aiColumns || [];
      if (!st.draft.list_id) {
        wrap.appendChild(h('div', { class: 'cb-warn', text: 'Elige una lista en el paso Base: las columnas IA son de cada lista.' }));
        return wrap;
      }
      if (!cols.length && !st.aiColumnsReady) {
        wrap.appendChild(h('div', { class: 'cb-hint', text: 'Cargando las columnas IA de la lista…' }));
        return wrap;
      }
      if (!cols.length) {
        wrap.appendChild(h('div', { class: 'cb-warn', text: 'Esta lista no tiene columnas IA. Créalas en Listas → «+ Columna IA» y vuelve aquí.' }));
        return wrap;
      }
      node.settings = node.settings || {};
      var rule = node.settings.ai_column;
      var col = rule && cols.find(function (c) { return String(c.id) === String(rule.column_id); });
      function set(patch) {
        node.settings.ai_column = L.normalizeAiColumnRule(Object.assign({}, node.settings.ai_column || {}, patch));
        markCustom();
        refresh();
      }
      var csel = h('select', { onchange: function () {
        var c = cols.find(function (x) { return String(x.id) === csel.value; });
        if (!c) return;
        set({ column_id: c.id, column_name: c.name, answer_type: c.answer_type, op: c.answer_type === 'boolean' ? 'yes' : 'answered', value: null });
        render();
      } });
      if (!col) csel.appendChild(h('option', { value: '', text: rule ? 'La columna ya no está en esta lista' : 'Elige una columna', selected: true }));
      cols.forEach(function (c) { csel.appendChild(h('option', { value: c.id, text: c.name, selected: !!col && String(col.id) === String(c.id) })); });
      wrap.appendChild(h('label', { class: 'cb-lbl', text: 'Columna IA' }));
      wrap.appendChild(csel);
      if (!col || !rule) return wrap;

      var osel = h('select', { onchange: function () { set({ op: osel.value, value: null }); render(); } });
      (L.AI_COLUMN_OPS[col.answer_type] || ['answered']).forEach(function (op) {
        osel.appendChild(h('option', { value: op, text: L.AI_COLUMN_OP_LABELS[op] || op, selected: rule.op === op }));
      });
      wrap.appendChild(h('label', { class: 'cb-lbl', text: 'Rama Sí cuando la respuesta' }));
      wrap.appendChild(osel);
      if (rule.op === 'is') {
        var vsel = h('select', { onchange: function () { set({ value: vsel.value }); } });
        vsel.appendChild(h('option', { value: '', text: 'Elige una categoría', selected: !rule.value }));
        (col.options || []).forEach(function (opt) { vsel.appendChild(h('option', { value: opt, text: opt, selected: rule.value === opt })); });
        wrap.appendChild(vsel);
      } else if (rule.op === 'gte' || rule.op === 'lte') {
        var num = h('input', { type: 'number', value: rule.value == null ? '' : String(rule.value), oninput: function () { set({ value: num.value }); } });
        wrap.appendChild(num);
      } else if (rule.op === 'contains') {
        var txt = h('input', { type: 'text', maxlength: '200', value: rule.value || '', placeholder: 'Ej.: SAP', oninput: function () { set({ value: txt.value }); } });
        wrap.appendChild(txt);
      }
      var total = st.members.length;
      if (col.answered != null && total) {
        var missing = Math.max(0, total - col.answered);
        wrap.appendChild(h('div', { class: missing ? 'cb-warn' : 'cb-hint', text: missing
          ? col.answered + ' de ' + total + ' leads tienen respuesta en «' + col.name + '». Los ' + missing + ' sin respuesta (o «No encontrado») irán por la rama No; responde la columna en Listas antes de lanzar.'
          : 'Todos los leads de la lista tienen respuesta en «' + col.name + '».' }));
      }
      return wrap;
    }

    /** Vuelve a pintar solo la línea de tiempo y el pie (sin perder el foco del panel). */
    function refresh() {
      var old = root.querySelector('.cb-tl');
      if (old && st.step === 2) {
        var fe = flowErrors();
        old.replaceWith(renderTimeline(st.draft.flow, { selectedId: st.selectedId, picker: st.picker, errors: fe.byNode, warnings: flowWarnings() }));
      }
      var foot = root.querySelector('.cb-foot');
      if (foot) foot.replaceWith(renderFooter());
      var head = root.querySelector('.cb-head');
      if (head) head.replaceWith(renderHeader());
      if (st.step === 3) {
        var cards = root.querySelectorAll('.cb-msg[data-node]');
        Array.prototype.forEach.call(cards, function (card) {
          var loc = locate(card.getAttribute('data-node'));
          var t = card.querySelector('.cb-msg-title');
          if (loc && t) t.textContent = L.nodeTitle(loc.node);
        });
      }
    }

    // ── Paso 3 · Mensajes ──
    function renderMessages() {
      var wrap = h('div', { style: 'display:flex;flex-direction:column;gap:12px' });
      var rv = h('input', { type: 'checkbox', checked: !!st.draft.review_required, onchange: function () { st.draft.review_required = rv.checked; } });
      wrap.appendChild(h('label', { class: 'cb-radio', style: 'align-items:center' }, rv, h('span', {}, 'Revisar cada mensaje IA antes de enviarlo', h('small', { text: 'Los mensajes quedan en borrador en la bandeja de revisión de la campaña hasta que los apruebes. Sin esta casilla salen solos.' }))));
      if (!st.members.length) wrap.appendChild(h('div', { class: 'cb-note', text: st.draft.list_id ? 'La lista no tiene leads: la vista previa necesita un lead real para escribir el mensaje.' : 'Sin lista no hay vista previa: elige una lista en el paso Base para generar un mensaje de muestra con un lead real.' }));
      if (o.aiSettingsNode) wrap.appendChild(o.aiSettingsNode);
      var acts = L.actions(st.draft.flow);
      acts.forEach(function (a, i) {
        var loc = locate(a.id);
        var meta = L.CHANNEL_META[a.channel] || { tone: 'gray' };
        var card = h('div', { class: 'cb-msg tone-' + meta.tone, style: 'border-left-color:var(--' + (meta.tone === 'green' ? 'green' : meta.tone === 'blue' ? 'accent' : meta.tone === 'teal' ? 'teal' : 'text3') + ')', 'data-node': a.id });
        var head = h('div', { class: 'cb-msg-head' });
        var where = loc && loc.parent ? ' · rama ' + (loc.branch === 'yes' ? 'Sí' : 'No') : '';
        head.appendChild(h('div', { class: 'cb-card-title' }, icon(a.channel, meta.tone), h('span', { class: 'cb-msg-title', text: L.nodeTitle(a) }), h('span', { class: 'cb-chip static', text: 'Envío ' + (i + 1) + where + ' · ' + L.delayLabel(a, loc && !loc.parent && loc.index === 0) })));
        card.appendChild(head);
        var body = h('div', { class: 'cb-msg-body' });
        body.appendChild(contentFields(a, { compact: false }));
        body.appendChild(L.hasStepText(a) ? renderPreview(a) : L.isNativeLinkedin(a)
          ? h('div', { class: 'cb-hint', text: 'Solo la solicitud de conexión, sin nota: no hay mensaje que previsualizar.' })
          : renderLinkedinInfo(a));
        card.appendChild(body);
        wrap.appendChild(card);
      });
      return wrap;
    }

    function renderLinkedinInfo(a) {
      var isMsg = a.channel === 'linkedin_message';
      var box = h('div', { class: 'cb-preview' });
      box.appendChild(h('div', { class: 'cb-lbl', text: 'Qué pasa en LinkedIn' }));
      var sub = h('div', { class: 'cb-substeps' });
      var liName = a.settings && (a.settings.dripify_campaign_name || a.settings.linkedin_campaign_name);
      var where = liName ? ' «' + liName + '»' : '';
      if (isMsg) {
        sub.appendChild(h('div', { text: '1. Solo si el lead ya aceptó tu conexión, se sube su perfil a la campaña de mensaje' + where + '.' }));
        sub.appendChild(h('div', { text: '2. Tu cuenta de LinkedIn envía ESE mensaje (el que escribiste en esa campaña) con su propio ritmo.' }));
      } else {
        sub.appendChild(h('div', { text: '1. Se sube el perfil del lead a la campaña de conexión' + where + '.' }));
        sub.appendChild(h('div', { text: '2. Tu cuenta de LinkedIn visita el perfil y envía la solicitud con la nota de esa campaña. Nada más: los mensajes son pasos aparte de esta cadencia.' }));
      }
      sub.appendChild(h('div', { text: '3. Reporta lo que pasa (solicitud enviada, aceptada, respuesta) por sincronización cada 15 min y por webhook. Una respuesta detiene la cadencia y la conversación pasa a tu Bandeja.' }));
      box.appendChild(sub);
      box.appendChild(h('div', { class: 'cb-hint', text: 'El texto de LinkedIn se escribe en la campaña de tu cuenta, no aquí: su API no acepta texto por lead. Para personalizar por lead, usa sus variables ({{first_name}}, {{company}}…) y sube el CSV de leads desde el detalle de la campaña como campos personalizados.' }));
      return box;
    }

    function renderPreview(a) {
      var box = h('div', { class: 'cb-preview' });
      box.appendChild(h('div', { class: 'cb-lbl', text: 'Vista previa con un lead real' }));
      if (a.content.kind === 'template') {
        var t = stepTemplate(a);
        var m = sampleMember();
        var text = t && t.body ? String(t.body) : '';
        if (text && m) text = text.replace(/\{\{\s*(nombre|name|first_name|1)\s*\}\}/gi, (memberName(m).split(' ')[0] || ''));
        box.appendChild(text ? h('div', { class: 'cb-preview-text', text: text }) : h('div', { class: 'cb-hint', text: L.templateName(a) ? 'La plantilla ya no está en tu WhatsApp.' : 'Elige una plantilla para ver la vista previa.' }));
        // Los botones salen de la plantilla real del catálogo, nunca de un texto fijo.
        var labels = ((t && t.buttons) || []).map(function (x) { return x && x.text; }).filter(Boolean);
        if (labels.length) box.appendChild(h('div', { class: 'cb-hint', text: 'Incluye ' + (labels.length > 1 ? 'los botones ' : 'el botón ') + joinAnd(labels.map(function (x) { return '"' + x + '"'; })) + '.' }));
        return box;
      }
      if (a.content.kind === 'custom') {
        var m2 = sampleMember();
        var body = String(a.content.body || '');
        if (m2) body = fillVars(body, m2);
        var subj = a.channel === 'email' ? fillVars(String(a.content.subject || ''), m2) : '';
        box.appendChild(renderSampleSelect());
        box.appendChild(h('div', { class: 'cb-preview-text' }, subj ? h('b', { text: subj }) : null, body || 'Escribe el texto para ver la vista previa.'));
        return box;
      }
      // IA
      var pv = st.previews[a.id] || {};
      box.appendChild(renderSampleSelect());
      var row = h('div', { class: 'cb-row' });
      row.appendChild(h('button', { type: 'button', class: 'btn btn-ghost btn-sm', 'data-action': 'cb-preview', 'data-id': a.id, disabled: !st.members.length || pv.loading, 'data-credit-cost': 'outreach_message', text: pv.loading ? '⏳ Escribiendo…' : (pv.result ? 'Generar otra muestra' : 'Generar muestra') }));
      box.appendChild(row);
      if (pv.error) box.appendChild(h('div', { class: 'cb-err', text: pv.error }));
      if (pv.result) {
        box.appendChild(h('div', { class: 'cb-preview-text' }, pv.result.subject ? h('b', { text: pv.result.subject }) : null, pv.result.body));
        if (pv.result.angle_note) box.appendChild(h('div', { class: 'cb-hint', text: 'Ángulo: ' + pv.result.angle_note }));
        box.appendChild(h('div', { class: 'cb-hint', text: pv.result.knowledge && pv.result.knowledge.length
          ? 'Basado en tu base de entrenamiento: ' + pv.result.knowledge.map(function (r) { return r.title; }).join(' · ')
          : 'No usó tu base de entrenamiento (vacía o sin nada relevante para este paso). Agrégala en Campañas → Entrenar la IA.' }));
        box.appendChild(h('div', { class: 'cb-hint', text: 'Es una muestra: en la campaña cada lead recibe su propio mensaje, escrito 24 h antes del envío.' }));
      } else if (!pv.loading) box.appendChild(h('div', { class: 'cb-hint', text: 'Genera un mensaje real para el lead elegido y ajusta el ángulo o las instrucciones si no te convence. Cuesta 2 créditos.' }));
      return box;
    }
    function sampleMember() { return st.members.find(function (m) { return String(m.id) === String(st.sampleId); }) || st.members[0] || null; }
    function renderSampleSelect() {
      var sel = h('select', { onchange: function () { st.sampleId = sel.value; render(); }, disabled: !st.members.length });
      if (!st.members.length) sel.appendChild(h('option', { value: '', text: 'Sin leads en la lista' }));
      st.members.slice(0, 200).forEach(function (m) { sel.appendChild(h('option', { value: m.id, text: memberName(m) + (m.company ? ' · ' + m.company : ''), selected: String(m.id) === String(st.sampleId) })); });
      return h('div', { class: 'form-group' }, h('div', { class: 'cb-hint', style: 'margin-bottom:4px', text: 'Lead de muestra' }), sel);
    }
    function fillVars(text, m) {
      var s = st.draft.sender || {};
      var map = { nombre: m ? (memberName(m).split(' ')[0] || '') : '', empresa: m ? (m.company || '') : '', cargo: m ? (m.title || '') : '', remitente: s.name || '', mi_empresa: s.company || '' };
      return String(text || '').replace(/\{\{\s*(nombre|empresa|cargo|remitente|mi_empresa)\s*\}\}/g, function (_, k) { return map[k] || ''; });
    }
    function generatePreview(nodeId) {
      var loc = locate(nodeId);
      if (!loc || loc.node.type !== 'action') return;
      var a = loc.node;
      var m = sampleMember();
      if (!m) return toast('Elige una lista con leads para generar la muestra.', 'warn');
      st.previews[nodeId] = { memberId: m.id, loading: true };
      render();
      return o.edgeFetch('generate-outreach', {
        mode: 'step', member_id: m.id,
        channel: a.channel === 'linkedin_connect' ? 'linkedin' : a.channel,
        angle: a.content.angle || 'apertura', instructions: a.content.instructions || '',
        sender: st.draft.sender || {},
      }).then(function (r) {
        st.previews[nodeId] = { memberId: m.id, result: { subject: r.subject || '', body: r.body || '', angle_note: r.angle_note || '', knowledge: Array.isArray(r.knowledge) ? r.knowledge : [] } };
      }).catch(function (e) {
        var msg = e && e.message ? e.message : String(e);
        if (e && e.status === 402) msg = 'No tienes créditos suficientes (2 por muestra).';
        st.previews[nodeId] = { memberId: m.id, error: msg };
      }).then(render);
    }

    // ── Paso 4 · Revisar y lanzar ──
    function renderReview() {
      var wrap = h('div', { style: 'display:flex;flex-direction:column;gap:14px' });
      var grid = h('div', { class: 'cb-review' });
      var left = h('div', { style: 'display:flex;flex-direction:column;gap:10px' });
      left.appendChild(h('div', { class: 'cb-lbl', text: 'Cadencia' }));
      left.appendChild(renderTimeline(st.draft.flow, { readOnly: true, compact: true, warnings: flowWarnings() }));
      grid.appendChild(left);

      var right = h('div', { style: 'display:flex;flex-direction:column;gap:12px' });
      var acts = L.actions(st.draft.flow);
      var needs = { whatsapp: acts.some(function (a) { return a.channel === 'whatsapp'; }), email: acts.some(function (a) { return a.channel === 'email'; }), linkedin: acts.some(function (a) { return a.channel === 'linkedin_connect'; }), call: acts.some(function (a) { return a.channel === 'call'; }) };
      var list = (o.lists || []).find(function (l) { return String(l.id) === String(st.draft.list_id); });
      var n = st.members.length;
      var kv = h('dl', { class: 'cb-kv' });
      function row(k, v) { kv.appendChild(h('dt', { text: k })); kv.appendChild(h('dd', { text: v })); }
      row('Lista', list ? list.name + ' · ' + n + ' leads' : 'Sin lista (enrolas después)');
      row('Envíos por lead', acts.length + ' · ' + L.durationDays(st.draft.flow) + ' días');
      row('Canales', [needs.whatsapp ? 'WhatsApp' : null, needs.email ? 'Email' : null, needs.linkedin ? 'LinkedIn' : null, needs.call ? 'Llamada' : null].filter(Boolean).join(', ') || '—');
      row('Mensajes IA', st.draft.review_required ? 'Los revisas antes de enviar' : 'Salen solos');
      right.appendChild(h('div', { class: 'chart-card' }, h('div', { class: 'cb-lbl', text: 'Resumen' }), kv));

      if (n) {
        var miss = [];
        if (needs.whatsapp || needs.call) { var np = n - st.members.filter(hasPhone).length; if (np) miss.push(np + ' sin teléfono (se omite ' + (needs.whatsapp && needs.call ? 'el WhatsApp y la llamada' : needs.call ? 'la llamada' : 'el WhatsApp') + ')'); }
        if (needs.email) { var ne = n - st.members.filter(hasEmail).length; if (ne) miss.push(ne + ' sin email (se omite el email)'); }
        if (needs.linkedin) { var nl = n - st.members.filter(hasLinkedin).length; if (nl) miss.push(nl + ' sin URL de LinkedIn (se omite el paso)'); }
        if (miss.length) right.appendChild(h('div', { class: 'cb-note amber' }, h('b', { text: 'Datos faltantes: ' }), miss.join(' · ') + '. Revela teléfonos y emails desde Listas → Enriquecer.'));
      }
      var est = L.estimateCredits(st.draft.flow, n || 0);
      var liNativeSends = L.actions(st.draft.flow).filter(function (x) { return L.isNativeLinkedin(x); }).length;
      var cr = h('div', { class: 'chart-card' });
      cr.appendChild(h('div', { class: 'cb-lbl', text: 'Créditos estimados' }));
      cr.appendChild(h('div', { class: 'cb-kv' }, h('dt', { text: 'Mensajes IA' }), h('dd', { text: est.aiMessages + ' × ' + L.AI_MESSAGE_CREDITS }), h('dt', { text: 'Leads en campaña' }), h('dd', { text: (n || 0) + ' × ' + L.LEAD_CREDITS }), liNativeSends ? h('dt', { text: 'Envíos de LinkedIn' }) : null, liNativeSends ? h('dd', { text: liNativeSends * (n || 0) + ' × ' + L.LINKEDIN_SEND_CREDITS }) : null, h('dt', { text: 'Máximo' }), h('dd', { text: est.credits + ' créditos' })));
      cr.appendChild(h('div', { class: 'cb-hint', style: 'margin-top:6px', text: n ? 'Es el tope si todos los leads recorren toda la cadencia; se cobra paso a paso y se detiene con la primera respuesta.' : 'Se calcula con los leads de la lista: sin lista, el costo depende de cuántos enroles.' }));
      right.appendChild(cr);

      if (needs.email) {
        var mb = h('div', { class: 'chart-card' });
        // Buzones propios (js/email-mailboxes.js): con qué sale el email de ESTA campaña.
        var picker = o.mailboxPicker ? o.mailboxPicker(st.draft.sender || (st.draft.sender = {}), function () { render(); }) : null;
        if (picker) mb.appendChild(picker);
        if (!usesMailboxes()) {
          mb.appendChild(h('div', { class: 'cb-lbl', style: picker ? 'margin-top:10px' : '', text: 'Enviar emails desde' }));
          mb.appendChild(mailboxSelect());
          mb.appendChild(h('div', { class: 'cb-hint', style: 'margin-top:6px', text: 'Elige el buzón de Apollo que firma los emails de esta campaña. El predeterminado se cambia en Campañas → Email.' }));
        } else {
          mb.appendChild(h('div', { class: 'cb-hint', style: 'margin-top:6px', text: 'Los emails se reparten entre tus buzones respetando el tope diario de cada uno; los seguimientos salen del mismo buzón, en el mismo hilo.' }));
        }
        right.appendChild(mb);
      }

      // Cuentas de LinkedIn de ESTA campaña (solo con más de una conectada):
      // con varias marcadas, los leads se reparten entre ellas (prueba A/B).
      var liAccs = liNativeSends && typeof o.linkedinAccounts === 'function' ? (o.linkedinAccounts() || []) : [];
      if (liAccs.length > 1) right.appendChild(linkedinAccountPicker(liAccs));

      var warns = [];
      if (needs.whatsapp && !waOk()) warns.push('WhatsApp no está conectado: esos pasos se reintentan cada 6 h hasta que lo conectes.');
      if (needs.linkedin && !dripifyOk() && !nativeOk()) warns.push('LinkedIn no está conectado: ese paso se reintenta cada 6 h hasta que lo conectes.');
      var unlinked = acts.filter(function (a) { return a.channel === 'linkedin_connect' && a.settings && a.settings.linkedin_campaign_id && !a.settings.dripify_campaign_id; });
      if (unlinked.length) warns.push('La campaña de LinkedIn «' + (unlinked[0].settings.linkedin_campaign_name || '') + '» aún no existe en Dripify: el paso espera (reintento cada hora) y se vincula solo cuando la crees allá con ese nombre.');
      if (needs.email && !usesMailboxes() && !(st.draft.sender && st.draft.sender.email_account_id)) warns.push('Elige el buzón desde el que salen los emails.');
      if (needs.email && usesMailboxes() && JSON.stringify(st.draft.flow.nodes || []).indexOf('"email_opened"') !== -1) warns.push('La condición «¿Abrió el email?» no se mide: tus emails salen de tus buzones, sin píxel de apertura, y esos leads siempre van por la rama «No».');
      warns.forEach(function (w) { right.appendChild(h('div', { class: 'cb-note amber', text: '⚠ ' + w })); });
      grid.appendChild(right);
      wrap.appendChild(grid);
      wrap.appendChild(renderAdvanced());
      return wrap;
    }

    /** Selector del buzón que firma los emails de la campaña (st.draft.sender). */
    function mailboxSelect() {
      var s = st.draft.sender || (st.draft.sender = {});
      var emailSel = h('select', { style: 'width:100%', onchange: function () {
        s.email_account_id = emailSel.value || '';
        var a = (st.emailAccounts || []).find(function (x) { return String(x.id) === String(emailSel.value); });
        s.email = a ? a.email : '';
        refresh();
      } });
      emailSel.appendChild(h('option', { value: '', text: st.emailAccounts ? (st.emailAccounts.length ? 'Elige la cuenta de email…' : 'Sin cuentas de email conectadas') : 'Cargando cuentas de email…' }));
      (st.emailAccounts || []).forEach(function (a) { emailSel.appendChild(h('option', { value: a.id, text: (a.email || a.id) + (a.default || a.is_default ? ' (predeterminado)' : ''), selected: String(a.id) === String(s.email_account_id) })); });
      return emailSel;
    }

    function renderAdvanced() {
      var d = st.draft;
      var box = h('div', { class: 'cb-adv' });
      box.appendChild(h('button', { type: 'button', class: 'cb-adv-head', 'data-action': 'cb-adv-toggle' }, 'Ajustes avanzados', h('span', { class: 'cb-hint', text: st.advanced ? 'ocultar' : 'remitente · cuenta de email · ventana horaria · topes' })));
      if (!st.advanced) return box;
      var s = d.sender || (d.sender = {});
      var body = h('div', { class: 'cb-adv-body' });
      function field(label, input) { return h('div', { class: 'form-group' }, h('div', { class: 'cb-lbl', text: label }), input); }
      body.appendChild(field('Nombre (firma)', h('input', { type: 'text', value: s.name || '', 'data-key': 's-name', oninput: function (e) { s.name = e.target.value; } })));
      body.appendChild(field('Cargo', h('input', { type: 'text', value: s.role || '', 'data-key': 's-role', oninput: function (e) { s.role = e.target.value; } })));
      body.appendChild(field('Empresa', h('input', { type: 'text', value: s.company || '', 'data-key': 's-comp', oninput: function (e) { s.company = e.target.value; } })));
      var emailSel = mailboxSelect();
      body.appendChild(field('Cuenta de email', emailSel));
      var tzSel = h('select', { onchange: function () { d.timezone = tzSel.value; } });
      var tzs = TIMEZONES.slice();
      if (d.timezone && tzs.indexOf(d.timezone) === -1) tzs.unshift(d.timezone);
      tzs.forEach(function (tz) { tzSel.appendChild(h('option', { value: tz, text: tz.replace(/_/g, ' '), selected: tz === d.timezone })); });
      body.appendChild(field('Zona horaria del lead', tzSel));
      body.appendChild(field('Desde (hora)', h('input', { type: 'number', min: '0', max: '23', value: String(d.send_start_hour), 'data-key': 'h-start', oninput: function (e) { d.send_start_hour = Number(e.target.value); refresh(); } })));
      body.appendChild(field('Hasta (hora)', h('input', { type: 'number', min: '1', max: '24', value: String(d.send_end_hour), 'data-key': 'h-end', oninput: function (e) { d.send_end_hour = Number(e.target.value); refresh(); } })));
      var days = h('div', { class: 'cb-days' });
      DAYS.forEach(function (dd) {
        var cb = h('input', { type: 'checkbox', checked: d.send_days.indexOf(dd.value) !== -1, onchange: function () {
          var set = new Set(d.send_days);
          if (cb.checked) set.add(dd.value); else set.delete(dd.value);
          d.send_days = Array.from(set).sort();
          refresh();
        } });
        days.appendChild(h('label', {}, cb, dd.label));
      });
      body.appendChild(field('Días', days));
      var caps = d.daily_caps;
      body.appendChild(field('Máx. WhatsApp / día', h('input', { type: 'number', min: '0', value: String(caps.whatsapp), 'data-key': 'cap-wa', oninput: function (e) { caps.whatsapp = Number(e.target.value) || 0; } })));
      body.appendChild(field('Máx. emails / día', h('input', { type: 'number', min: '0', value: String(caps.email), 'data-key': 'cap-em', oninput: function (e) { caps.email = Number(e.target.value) || 0; } })));
      box.appendChild(body);
      box.appendChild(h('div', { class: 'cb-hint', style: 'padding:0 12px 12px', text: 'Los WhatsApp salen del número conectado; los emails, de la cuenta elegida. LinkedIn no lleva tope: el ritmo lo decide tu cuenta de LinkedIn. La ventana horaria y los días se aplican en la zona horaria indicada. A los leads de Colombia, además, solo se les envía de lunes a viernes de 7:00 a 19:00 y sábados de 8:00 a 15:00 (hora de Colombia), nunca domingos ni festivos, y un envío por día (Ley 2300).' }));
      return box;
    }

    // ── eventos ──
    function onClick(e) {
      var el = e.target.closest ? e.target.closest('[data-action]') : null;
      if (!el || !root.contains(el)) return;
      var action = el.getAttribute('data-action');
      var id = el.getAttribute('data-id');
      try {
        if (action === 'cb-cancel') {
          e.stopPropagation();
          if (!isDirty()) return o.onCancel && o.onCancel();
          return confirmModal({
            title: 'Salir sin guardar', danger: true, confirmLabel: 'Salir sin guardar',
            message: canSaveDraftAnyStep()
              ? 'Se pierde lo que armaste. Si quieres terminarla después, cierra este aviso y pulsa «Guardar borrador».'
              : 'Se pierden los cambios que hiciste a esta campaña.',
            onConfirm: function () { return o.onCancel && o.onCancel(); },
          });
        }
        if (action === 'cb-goto') { e.stopPropagation(); var n = Number(el.getAttribute('data-step')); if (n <= st.step || canReach(n)) { st.step = n; st.picker = null; render(); } return; }
        if (action === 'cb-back') { e.stopPropagation(); st.step = Math.max(1, st.step - 1); st.picker = null; return render(); }
        if (action === 'cb-next') { e.stopPropagation(); if (stepBlockers(st.step).length) return; st.step = Math.min(4, st.step + 1); st.picker = null; return render(); }
        if (action === 'cb-start') { e.stopPropagation(); return startWith(el.getAttribute('data-kind')); }
        if (action === 'cb-dismiss-rationale') { e.stopPropagation(); st.rationale = null; return render(); }
        if (action === 'cb-select') { e.stopPropagation(); st.selectedId = id; st.picker = null; render(); if (el.getAttribute('data-focus') === 'delay') { var di = root.querySelector('[data-key="delay-days"]'); if (di && !di.disabled) di.focus(); } return; }
        if (action === 'cb-insert') {
          e.stopPropagation();
          var p = { list: el.getAttribute('data-list'), condId: el.getAttribute('data-cond') || null, index: Number(el.getAttribute('data-index')) };
          st.picker = (st.picker && st.picker.list === p.list && String(st.picker.condId || '') === String(p.condId || '') && st.picker.index === p.index) ? null : p;
          return render();
        }
        if (action === 'cb-pick') { e.stopPropagation(); insertNode(el.getAttribute('data-kind')); return render(); }
        if (action === 'cb-palette-add') { e.stopPropagation(); st.picker = { list: 'root', condId: null, index: st.draft.flow.nodes.length }; insertNode(el.getAttribute('data-kind')); return render(); }
        if (action === 'cb-pick-close') { e.stopPropagation(); st.picker = null; return render(); }
        if (action === 'cb-move') { e.stopPropagation(); moveNode(id, Number(el.getAttribute('data-dir'))); return render(); }
        if (action === 'cb-del') {
          e.stopPropagation();
          var loc = locate(id);
          if (!loc) return;
          var isCond = loc.node.type === 'condition';
          var inner = isCond ? L.actions({ nodes: [loc.node] }).length + allConditions(loc.node.yes.concat(loc.node.no)).length : 0;
          var heavy = (isCond && inner > 0) || st.hasLeads || (loc.node.type === 'action' && loc.node.content.kind === 'custom' && loc.node.content.body);
          if (!heavy) { removeNode(id); return render(); }
          return confirmModal({
            title: isCond ? 'Eliminar la condición' : 'Eliminar el paso', danger: true, confirmLabel: 'Eliminar',
            message: isCond ? 'Se eliminan también los ' + inner + ' pasos de sus ramas.' : (st.hasLeads ? 'Los leads que estaban por recibir este paso pasan al siguiente.' : 'Se pierde el texto que escribiste en este paso.'),
            onConfirm: function () { removeNode(id); render(); },
          });
        }
        if (action === 'cb-preview') { e.stopPropagation(); return generatePreview(id); }
        if (action === 'cb-adv-toggle') { e.stopPropagation(); st.advanced = !st.advanced; return render(); }
        if (action === 'cb-save-draft' || action === 'cb-launch') {
          e.stopPropagation();
          var launch = action === 'cb-launch';
          var blockers = stepBlockers(4).concat(stepBlockers(2)).concat(stepBlockers(1));
          if (launch && blockers.length) return toast(blockers[0], 'warn');
          if (!launch && (!String(st.draft.name || '').trim())) {
            if (st.step !== 1) { st.step = 1; st.picker = null; }
            st.nameMissing = true;
            render();
            var nIn = root.querySelector('[data-key="name"]');
            if (nIn) nIn.focus();
            return toast('Escribe un nombre para la campaña.', 'warn');
          }
          if (launch && !st.members.length) return toast('La lista no tiene leads: no hay a quién enrolar.', 'warn');
          var run = function () {
            st.saving = true;
            render();
            return Promise.resolve(o.onSave(clone(st.draft), { launch: launch, members: st.members, asDraft: !launch && canSaveDraftAnyStep() })).catch(function (err) {
              st.saving = false;
              render();
              throw err;
            });
          };
          if (launch) {
            var est = L.estimateCredits(st.draft.flow, st.members.length);
            return confirmModal({
              title: st.isNew ? 'Lanzar campaña' : 'Guardar y activar',
              confirmLabel: 'Lanzar',
              message: 'Se enrolan ' + st.members.length + ' leads de la lista y la campaña queda activa: el motor empieza a enviar dentro de la ventana horaria. Costo máximo estimado: ' + est.credits + ' créditos.',
              onConfirm: run,
            });
          }
          return run();
        }
      } catch (err) {
        console.error('[campaign-builder]', err);
        toast(err && err.message ? err.message : String(err), 'error');
      }
    }

    // ── arrastrar y soltar (los botones ↑ ↓ y el "+" siguen siendo la vía con teclado) ──
    var drag = null; // { id, cond } al mover una tarjeta · { kind } al soltar un canal de la paleta
    function dropZone(e) { var z = e.target.closest ? e.target.closest('.cb-plus-line[data-drop-list]') : null; return z && root.contains(z) ? z : null; }
    function dropAllowed(z) {
      if (!drag) return false;
      var isCond = drag.kind === 'condition' || drag.cond;
      if (!isCond) return true;
      return conditionFits(drag.id || null, z.getAttribute('data-drop-list'), z.getAttribute('data-drop-cond') || null);
    }
    function clearHot() { Array.prototype.forEach.call(root.querySelectorAll('.cb-drop-hot'), function (z) { z.classList.remove('cb-drop-hot'); }); }
    function onDragStart(e) {
      if (st.step !== 2) return;
      var src = e.target.closest ? e.target.closest('[data-drag-id],[data-drag-kind]') : null;
      if (!src || !root.contains(src)) return;
      drag = src.hasAttribute('data-drag-id') ? { id: src.getAttribute('data-drag-id'), cond: src.getAttribute('data-drag-cond') === '1' } : { kind: src.getAttribute('data-drag-kind') };
      try { e.dataTransfer.effectAllowed = drag.id ? 'move' : 'copy'; e.dataTransfer.setData('text/plain', drag.id || drag.kind); } catch (err) { /* navegador sin dataTransfer */ }
      // Cambiar el layout dentro de dragstart cancela el arrastre en Chrome: va en el siguiente tick.
      setTimeout(function () {
        if (!drag) return;
        if (drag.id) src.classList.add('cb-dragging');
        var tl = root.querySelector('.cb-tl');
        if (!tl) return;
        tl.classList.add('cb-drag-on');
        Array.prototype.forEach.call(tl.querySelectorAll('.cb-plus-line[data-drop-list]'), function (z) { z.classList.toggle('cb-drop-no', !dropAllowed(z)); });
      }, 0);
    }
    function onDragOver(e) {
      var z = drag && dropZone(e);
      if (!z || !dropAllowed(z)) return;
      e.preventDefault();
      try { e.dataTransfer.dropEffect = drag.id ? 'move' : 'copy'; } catch (err) { /* idem */ }
      if (!z.classList.contains('cb-drop-hot')) { clearHot(); z.classList.add('cb-drop-hot'); }
    }
    function onDragLeave(e) { var z = dropZone(e); if (z && !z.contains(e.relatedTarget)) z.classList.remove('cb-drop-hot'); }
    function onDrop(e) {
      var z = drag && dropZone(e);
      if (!z || !dropAllowed(z)) return;
      e.preventDefault();
      var listKey = z.getAttribute('data-drop-list');
      var condId = z.getAttribute('data-drop-cond') || null;
      var index = Number(z.getAttribute('data-drop-index'));
      var d = drag;
      drag = null;
      try {
        if (d.id) { if (moveNodeTo(d.id, listKey, condId, index)) render(); else onDragEnd(); }
        else { st.picker = { list: listKey, condId: condId, index: index }; insertNode(d.kind); render(); }
      } catch (err) {
        console.error('[campaign-builder]', err);
        toast(err && err.message ? err.message : String(err), 'error');
      }
    }
    function onDragEnd() {
      drag = null;
      clearHot();
      Array.prototype.forEach.call(root.querySelectorAll('.cb-dragging'), function (x) { x.classList.remove('cb-dragging'); });
      var tl = root.querySelector('.cb-tl');
      if (tl) tl.classList.remove('cb-drag-on');
    }

    return {
      destroy: function () { root.removeEventListener('click', onClick); if (root.parentNode) root.parentNode.removeChild(root); },
      getDraft: function () { return clone(st.draft); },
    };
  }

  global.CampaignBuilder = { mount: mount, renderTimeline: renderTimeline, injectStyles: injectStyles, renderStats: renderStats };
  console.log('[campaign-builder] module loaded');
})(window);
