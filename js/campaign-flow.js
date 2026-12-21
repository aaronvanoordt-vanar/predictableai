/**
 * js/campaign-flow.js — la cadencia de una campaña como grafo (`campaigns.flow`).
 * ─────────────────────────────────────────────────────────────────────────────
 * ⚠ ESPEJO EXACTO de supabase/functions/_shared/campaign-flow.ts. Cualquier
 *   cambio de esquema, validación o recorrido se hace en los dos archivos en
 *   el mismo PR (mismo criterio que apollo-enums.js ↔ icp-taxonomy.ts).
 *
 * Forma (v1):
 *   { v: 1, nodes: Node[] }
 *   Action    = { id, type: 'action', channel, delay, content, settings? }
 *   Condition = { id, type: 'condition', check, delay, settings?, yes: Node[], no: Node[] }  (delay siempre after_prev)
 *               Las ramas admiten condiciones anidadas (2026-11-06) hasta
 *               MAX_CONDITION_DEPTH niveles; más hondo se descartan.
 *               check 'ai_column' (2026-10-17) = respuesta de una Columna IA
 *               de Listas: settings.ai_column = { column_id, column_name,
 *               answer_type, op, value } (normalizeAiColumnRule).
 *   delay     = { mode: 'after_prev' | 'with_prev', days, hours }
 *   content   = { kind: template|ai|custom, angle?, instructions?, subject?, body? }
 *               template = plantilla aprobada de WhatsApp elegida a mano para
 *               ESE paso (settings.template_name). Los viejos template_a/b/c
 *               se leen como template + settings.template_slot (2026-10-02).
 *
 * Los dos canales de LinkedIn (linkedin_connect / linkedin_message) suben el
 * lead a una campaña de Dripify de UN SOLO paso: la conexión y el mensaje son
 * pasos distintos a propósito, para que la cadencia la decida Predictable y
 * una respuesta por otro canal la detenga de verdad. No hay condición
 * "¿respondió?": una respuesta cierra el enrolamiento y pasa a la Bandeja.
 *
 * Public API (global `CampaignFlow`): constantes, newId, emptyFlow, normalize,
 * validate, actions, ordinal, find, firstNode, nextAfter, enterBranch, delayMs,
 * legacyKind, fromLegacySteps, estimateCredits, labels para la UI.
 */
(function (global) {
  'use strict';

  var FLOW_VERSION = 1;
  var CHANNELS = ['whatsapp', 'email', 'linkedin_connect', 'linkedin_message', 'call'];
  var CONTENT_KINDS = ['template', 'ai', 'custom'];
  /** Las tres ranuras fijas de antes (2026-10-02): se leen como `template`. */
  var LEGACY_TEMPLATE_KINDS = ['template_a', 'template_b', 'template_c'];
  var ANGLES = ['apertura', 'valor', 'prueba_social', 'objecion', 'ultima_carta', 'libre'];
  var CONDITIONS = [
    'linkedin_connection_sent', 'linkedin_connected',
    'whatsapp_delivered', 'whatsapp_read',
    'email_delivered', 'email_opened', 'email_bounced',
    'engaged_any',
    'has_phone', 'has_email', 'has_linkedin',
    'call_answered', 'call_voicemail',
    'ai_column',
  ];
  // Operadores de la condición `ai_column` por tipo de respuesta de la columna.
  var AI_COLUMN_TYPES = ['boolean', 'number', 'text', 'category'];
  var AI_COLUMN_OPS = {
    boolean: ['yes', 'no', 'answered'],
    number: ['gte', 'lte', 'answered'],
    text: ['contains', 'answered'],
    category: ['is', 'answered'],
  };
  var AI_COLUMN_OP_LABELS = {
    yes: 'Sí', no: 'No', answered: 'Tiene respuesta (cualquiera)',
    gte: 'Mayor o igual a', lte: 'Menor o igual a', contains: 'Contiene', is: 'Es',
  };
  var DELAY_MODES = ['after_prev', 'with_prev'];
  var AI_MESSAGE_CREDITS = 2; // espejo de _shared/campaign-flow.ts y js/credit-costs.js
  var LEAD_CREDITS = 1;       // por lead que entra a la campaña (cubre todos sus envíos)
  var LINKEDIN_SEND_CREDITS = 1; // por invitación o mensaje de LinkedIn desde la cuenta propia (Unipile)

  // Copy para la UI (solo en el espejo JS).
  var CHANNEL_META = {
    whatsapp:         { label: 'WhatsApp',            short: 'WA',       tone: 'green',  needs: 'whatsapp' },
    email:            { label: 'Email',               short: 'Email',    tone: 'blue',   needs: 'apollo' },
    linkedin_connect: { label: 'LinkedIn · conexión', short: 'Conexión', tone: 'teal',   needs: 'dripify' },
    linkedin_message: { label: 'LinkedIn · mensaje',  short: 'Mensaje LI', tone: 'teal',  needs: 'dripify' },
    // La llamada no necesita un canal conectado: el dialer de Predictable está
    // siempre, y CloudTalk/Aircall/Ringover son opcionales (docs/TELEFONIA.md).
    call:             { label: 'Llamada',             short: 'Llamada',  tone: 'amber',  needs: null },
  };
  var KIND_LABELS = {
    template: 'Plantilla de WhatsApp',
    ai: 'IA personalizada',
    custom: 'Mi texto',
  };
  // Nombre visible de una ranura vieja mientras el paso no tenga plantilla elegida.
  var LEGACY_SLOT_LABELS = { a: 'Saludo 1', b: 'Recordatorio', c: 'Último intento' };
  var ANGLE_LABELS = {
    apertura: 'Apertura (primer contacto)',
    valor: 'Seguimiento de valor',
    prueba_social: 'Prueba social',
    objecion: 'Objeción preventiva',
    ultima_carta: 'Última carta',
    libre: 'Libre (según tus instrucciones)',
  };
  // `needs` = canal que hay que tener conectado para que la señal llegue.
  // `after` = canal que tiene que haber salido antes para que la pregunta
  // tenga sentido (el builder avisa si no hay un paso de ese canal arriba).
  var CONDITION_LABELS = {
    linkedin_connection_sent: { label: 'LinkedIn ya envió la solicitud', hint: 'Dripify confirmó que la invitación salió de tu cuenta. Útil para esperar a que salga antes de contar los días.', needs: 'dripify', after: 'linkedin' },
    linkedin_connected: { label: 'Aceptó la conexión de LinkedIn', hint: 'Lo reporta tu cuenta de LinkedIn vía Dripify. Necesita un paso de conexión antes.', needs: 'dripify', after: 'linkedin' },
    whatsapp_delivered: { label: 'Le llegó el WhatsApp', hint: 'Doble check gris: WhatsApp entregó el mensaje. Si no llegó, ese número no tiene WhatsApp.', needs: 'whatsapp', after: 'whatsapp' },
    whatsapp_read: { label: 'Leyó el WhatsApp', hint: 'Doble check azul del WhatsApp.', needs: 'whatsapp', after: 'whatsapp' },
    email_delivered: { label: 'El email salió y no rebotó', hint: 'Se envió y el proveedor no reportó rebote ni bloqueo. (Nadie confirma la entrega real de un correo: solo el rebote.)', needs: 'apollo', after: 'email' },
    email_opened: { label: 'Abrió el email', hint: 'Apertura registrada por el proveedor de email. Ojo: los filtros corporativos pueden abrirlo solos o bloquear el píxel.', needs: 'apollo', after: 'email' },
    email_bounced: { label: 'El email rebotó', hint: 'Rebote duro, rebote o bloqueo por spam. Sirve para saltar al teléfono en cuanto el correo muere.', needs: 'apollo', after: 'email' },
    engaged_any: { label: 'Dio alguna señal (abrió, leyó o aceptó)', hint: 'Cualquier señal de interés en cualquier canal: abrió un email, leyó un WhatsApp o aceptó la conexión.', needs: null },
    has_phone: { label: 'Tiene teléfono', hint: 'El lead tiene un número revelado.', needs: null },
    has_email: { label: 'Tiene email', hint: 'El lead tiene un email revelado.', needs: null },
    has_linkedin: { label: 'Tiene LinkedIn', hint: 'El lead tiene URL de perfil.', needs: null },
    call_answered: { label: 'Contestó la llamada', hint: 'El SDR marcó «Contestó» en la llamada de esta cadencia. «Reunión agendada» y «No interesado» detienen la campaña solos.', needs: null, after: 'call' },
    call_voicemail: { label: 'La llamada cayó en buzón', hint: 'La llamada de esta cadencia terminó en buzón de voz (lo marca el SDR o el proveedor).', needs: null, after: 'call' },
    ai_column: { label: 'Columna IA de la lista', hint: 'Usa la respuesta de una Columna IA de Listas («¿vende en Mercado Libre?», «¿cuántas sucursales?»). Solo va por Sí si la celda tiene respuesta con evidencia y cumple la regla; «No encontrado» o sin responder va por No. Si la celda sigue en cola, el lead espera a que termine.', needs: null },
  };

  /** Los dos pasos de LinkedIn (Dripify o la cuenta propia vía Unipile). */
  function isLinkedin(channel) { return channel === 'linkedin_connect' || channel === 'linkedin_message'; }
  /** Paso de LinkedIn que sale desde la cuenta propia conectada (Unipile). */
  function isNativeLinkedin(node) { return !!node && isLinkedin(node.channel) && !!node.settings && node.settings.linkedin_via === 'unipile'; }
  /** Espejo de hasStepText: la invitación de LinkedIn desde la cuenta propia sale siempre sin nota. */
  function hasStepText(node) { return !!node && (!isLinkedin(node.channel) || (isNativeLinkedin(node) && node.channel === 'linkedin_message')); }
  var LINKEDIN_NOTE_MAX = 300;
  var LINKEDIN_ACCEPT_WAIT_DAYS = 21; // espejo de campaign-flow.ts

  function isObj(v) { return !!v && typeof v === 'object' && !Array.isArray(v); }
  function clampInt(v, min, max) {
    var n = Math.round(Number(v));
    if (!isFinite(n)) return min;
    return Math.min(max, Math.max(min, n));
  }

  function newId() {
    var s = '';
    while (s.length < 8) s += Math.random().toString(36).slice(2);
    return 'n' + s.slice(0, 8);
  }

  function emptyFlow() { return { v: FLOW_VERSION, nodes: [] }; }

  function normalizeDelay(raw, allowWithPrev) {
    if (allowWithPrev === undefined) allowWithPrev = true;
    var d = isObj(raw) ? raw : {};
    var mode = allowWithPrev && d.mode === 'with_prev' ? 'with_prev' : 'after_prev';
    return { mode: mode, days: mode === 'with_prev' ? 0 : clampInt(d.days, 0, 365), hours: mode === 'with_prev' ? 0 : clampInt(d.hours, 0, 23) };
  }

  function normalizeContent(raw, channel, native) {
    var c = isObj(raw) ? raw : {};
    var kind = String(c.kind == null ? '' : c.kind);
    if (kind === 'ai_personalized') kind = 'ai';
    if (LEGACY_TEMPLATE_KINDS.indexOf(kind) !== -1) kind = 'template';
    if (CONTENT_KINDS.indexOf(kind) === -1) kind = channel === 'whatsapp' ? 'template' : 'ai';
    // El texto de un paso de LinkedIn por Dripify vive en la campaña de Dripify
    // (su API no acepta texto por lead): el ángulo solo alimenta el CSV de
    // Custom Lead Fields, así que nunca es "mi texto" ni plantilla de WhatsApp.
    // Desde la cuenta propia (Unipile) el texto sí sale del paso: IA o propio.
    if (isLinkedin(channel) && (native ? kind === 'template' : kind !== 'ai')) kind = 'ai';
    // Una llamada lleva guion IA o el guion propio, nunca una plantilla.
    if (channel === 'call' && kind === 'template') kind = 'ai';
    var out = { kind: kind };
    if (kind === 'ai') {
      var angle = String(c.angle == null ? '' : c.angle);
      out.angle = ANGLES.indexOf(angle) !== -1 ? angle : 'apertura';
      if (typeof c.instructions === 'string' && c.instructions.trim()) out.instructions = c.instructions.trim().slice(0, 600);
    }
    if (kind === 'custom') {
      if (typeof c.subject === 'string') out.subject = c.subject.trim().slice(0, 200);
      if (typeof c.body === 'string') out.body = c.body.trim().slice(0, 4000);
    }
    return out;
  }

  function normalizeAction(raw, allowWithPrev) {
    var channel = raw && CHANNELS.indexOf(raw.channel) !== -1 ? raw.channel : 'email';
    var node = {
      id: raw && typeof raw.id === 'string' && raw.id.trim() ? raw.id.trim().slice(0, 40) : newId(),
      type: 'action',
      channel: channel,
      delay: normalizeDelay(raw && raw.delay, allowWithPrev),
      content: normalizeContent(raw && raw.content, channel, !!(raw && isObj(raw.settings) && raw.settings.linkedin_via === 'unipile')),
    };
    if (raw && isObj(raw.settings) && Object.keys(raw.settings).length) node.settings = raw.settings;
    legacySlot(node, raw && raw.content && raw.content.kind);
    return node;
  }

  /**
   * Un paso guardado con una de las tres ranuras viejas y sin plantilla
   * elegida conserva cuál era (settings.template_slot) para que el motor siga
   * enviando lo mismo hasta que el usuario elija una.
   */
  function legacySlot(node, rawKind) {
    var k = String(rawKind == null ? '' : rawKind);
    if (node.content.kind !== 'template' || LEGACY_TEMPLATE_KINDS.indexOf(k) === -1) return;
    if (templateName(node)) return;
    node.settings = Object.assign({}, node.settings || {}, { template_slot: k.slice(-1) });
  }

  var UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

  /** Regla de la condición `ai_column` (espejo de normalizeAiColumnRule en el TS). */
  function normalizeAiColumnRule(raw) {
    if (!isObj(raw)) return null;
    var id = typeof raw.column_id === 'string' ? raw.column_id.trim() : '';
    var type = String(raw.answer_type == null ? '' : raw.answer_type);
    if (!UUID_RE.test(id) || AI_COLUMN_TYPES.indexOf(type) === -1) return null;
    var op = AI_COLUMN_OPS[type].indexOf(String(raw.op)) !== -1 ? String(raw.op) : 'answered';
    var value = null;
    if (op === 'gte' || op === 'lte') {
      var n = Number(raw.value);
      value = raw.value === '' || raw.value == null || !isFinite(n) ? null : n;
    } else if (op === 'is' || op === 'contains') {
      var v = typeof raw.value === 'string' ? raw.value.trim().slice(0, 200) : '';
      value = v || null;
    }
    var name = typeof raw.column_name === 'string' ? raw.column_name.trim().slice(0, 40) : '';
    return { column_id: id, column_name: name, answer_type: type, op: op, value: value };
  }

  /** Nombre de la plantilla de WhatsApp elegida para un paso ('' si no hay). */
  function templateName(node) {
    var n = node && node.settings && node.settings.template_name;
    return typeof n === 'string' ? n.trim() : '';
  }

  /** Niveles de condiciones: 1 = solo en la cadencia principal; 4 = hasta tres anidadas. */
  var MAX_CONDITION_DEPTH = 4;

  /** Profundidad de condición de un nodo: 0 en la cadencia principal, 1 dentro de una rama, … */
  function depthOf(flow, nodeId) {
    var d = 0;
    var loc = find(flow, nodeId);
    while (loc && loc.parent) { d++; loc = find(flow, loc.parent.id); }
    return d;
  }

  function normalizeList(raw, depth) {
    var list = Array.isArray(raw) ? raw : [];
    var out = [];
    list.forEach(function (n) {
      if (!isObj(n)) return;
      if (n.type === 'condition') {
        if (depth >= MAX_CONDITION_DEPTH) return; // demasiado anidada: se descarta
        var check = CONDITIONS.indexOf(n.check) !== -1 ? n.check : 'linkedin_connected';
        var cond = {
          id: typeof n.id === 'string' && n.id.trim() ? n.id.trim().slice(0, 40) : newId(),
          type: 'condition',
          check: check,
          delay: normalizeDelay(n.delay, false),
          yes: normalizeList(n.yes, depth + 1),
          no: normalizeList(n.no, depth + 1),
        };
        if (check === 'ai_column') cond.settings = { ai_column: normalizeAiColumnRule(n.settings && n.settings.ai_column) };
        out.push(cond);
        return;
      }
      // with_prev se conserva tal cual: validate() avisa si no tiene una acción
      // antes y el motor lo trata como espera 0.
      out.push(normalizeAction(n, true));
    });
    return out;
  }

  function normalize(raw) {
    var f = isObj(raw) ? raw : {};
    return { v: FLOW_VERSION, nodes: normalizeList(f.nodes, 0) };
  }

  function validate(raw) {
    var errors = [];
    var f = normalize(raw);
    var ids = Object.create(null); // como el Set del espejo TS: "constructor" no es un id repetido
    function seen(id) {
      if (ids[id]) errors.push({ nodeId: id, message: 'Hay dos pasos con el mismo id.' });
      ids[id] = true;
    }
    function checkAction(a, list, idx, label) {
      seen(a.id);
      if (a.delay.mode === 'with_prev' && !(idx > 0 && list[idx - 1].type === 'action')) {
        errors.push({ nodeId: a.id, message: label + ': "junto con el anterior" necesita otro envío justo antes.' });
      }
      if (isLinkedin(a.channel) && !isNativeLinkedin(a) && !(a.settings && (a.settings.dripify_campaign_id || a.settings.linkedin_campaign_id))) {
        var what = a.channel === 'linkedin_connect' ? 'de solo conexión' : 'de solo mensaje';
        errors.push({ nodeId: a.id, message: label + ': el paso de LinkedIn necesita una campaña de Dripify ' + what + ' (elige una o crea la tuya).' });
      }
      if (a.content.kind === 'template' && a.channel !== 'whatsapp') {
        errors.push({ nodeId: a.id, message: label + ': las plantillas son solo de WhatsApp.' });
      }
      if (a.content.kind === 'template' && a.channel === 'whatsapp' && !templateName(a) && !(a.settings && a.settings.template_slot)) {
        errors.push({ nodeId: a.id, message: label + ': elige una plantilla de WhatsApp.' });
      }
      if (a.content.kind === 'custom' && hasStepText(a)) {
        if (!a.content.body) errors.push({ nodeId: a.id, message: label + ': el texto propio está vacío.' });
        if (a.channel === 'email' && !a.content.subject) errors.push({ nodeId: a.id, message: label + ': el email necesita asunto.' });
        if (a.channel === 'linkedin_connect' && (a.content.body || '').length > LINKEDIN_NOTE_MAX) {
          errors.push({ nodeId: a.id, message: label + ': la nota de conexión de LinkedIn admite hasta ' + LINKEDIN_NOTE_MAX + ' caracteres.' });
        }
      }
      if (a.channel === 'call' && a.delay.mode === 'with_prev') {
        errors.push({ nodeId: a.id, message: label + ': una llamada no puede salir "junto con el anterior": la hace una persona.' });
      }
    }
    var count = 0;
    function walk(list, prefix) {
      list.forEach(function (n, i) {
        if (n.type === 'condition') {
          seen(n.id);
          if (!n.yes.length && !n.no.length) errors.push({ nodeId: n.id, message: 'La condición no tiene pasos en ninguna rama.' });
          if (n.check === 'ai_column') {
            var r = n.settings && n.settings.ai_column;
            if (!r) errors.push({ nodeId: n.id, message: 'La condición de columna IA necesita una columna de la lista.' });
            else if (['gte', 'lte', 'is', 'contains'].indexOf(r.op) !== -1 && r.value === null) errors.push({ nodeId: n.id, message: 'La condición «' + (r.column_name || 'columna IA') + '» necesita un valor.' });
          }
          walk(n.yes, prefix + 'Rama Sí, ');
          walk(n.no, prefix + 'Rama No, ');
          return;
        }
        count++;
        checkAction(n, list, i, prefix ? prefix + 'paso ' + (i + 1) : 'Paso ' + (i + 1));
      });
    }
    walk(f.nodes, '');
    if (!count) errors.push({ nodeId: null, message: 'Agrega al menos un paso a la cadencia.' });
    return { ok: !errors.length, errors: errors };
  }

  function actions(flow) {
    var out = [];
    function walk(list) {
      list.forEach(function (n) {
        if (n.type === 'action') out.push(n);
        else { walk(n.yes); walk(n.no); }
      });
    }
    walk(flow && flow.nodes || []);
    return out;
  }

  function ordinal(flow, nodeId) {
    var list = actions(flow);
    for (var i = 0; i < list.length; i++) if (list[i].id === nodeId) return i;
    return -1;
  }

  function find(flow, nodeId) {
    if (!nodeId || !flow) return null;
    function search(list, parent, branch) {
      for (var i = 0; i < list.length; i++) {
        var n = list[i];
        if (n.id === nodeId) return { node: n, list: list, index: i, parent: parent, branch: branch };
        if (n.type === 'condition') {
          var hit = search(n.yes, n, 'yes') || search(n.no, n, 'no');
          if (hit) return hit;
        }
      }
      return null;
    }
    return search(flow.nodes || [], null, null);
  }

  function firstNode(flow) { return (flow && flow.nodes && flow.nodes[0]) || null; }

  function nextAfter(flow, nodeId) {
    var loc = find(flow, nodeId);
    if (!loc) return null;
    if (loc.index + 1 < loc.list.length) return loc.list[loc.index + 1];
    if (loc.parent) return nextAfter(flow, loc.parent.id);
    return null;
  }

  function enterBranch(flow, conditionId, branch) {
    var loc = find(flow, conditionId);
    if (!loc || loc.node.type !== 'condition') return null;
    return loc.node[branch][0] || nextAfter(flow, conditionId);
  }

  function delayMs(node) {
    if (!node) return 0;
    return (node.delay.days * 24 + node.delay.hours) * 60 * 60 * 1000;
  }

  /** Días que la tarea de llamar espera al SDR antes de omitirse (settings.call_wait_days, 1-14). */
  function callWaitDays(node) {
    var n = Number(node.settings && node.settings.call_wait_days);
    return isFinite(n) && n >= 1 ? Math.min(14, Math.round(n)) : 3;
  }

  function legacyKind(node) { return node.content.kind === 'ai' ? 'ai_personalized' : node.content.kind; }

  function fromLegacySteps(rows) {
    var steps = (Array.isArray(rows) ? rows : []).slice().sort(function (a, b) {
      return (Number(a.position || 0) - Number(b.position || 0)) || (Number(a.offset_hours || 0) - Number(b.offset_hours || 0));
    });
    var flow = emptyFlow();
    var prevOffset = 0;
    var aiSeen = {};
    var openCond = null;
    steps.forEach(function (s, i) {
      var offset = Math.max(0, Number(s.offset_hours || 0));
      var channel = CHANNELS.indexOf(s.channel) !== -1 ? s.channel : 'email';
      var kindRaw = String(s.content_kind == null ? '' : s.content_kind);
      var kind = kindRaw === 'ai_personalized' ? 'ai'
        : LEGACY_TEMPLATE_KINDS.indexOf(kindRaw) !== -1 ? 'template'
        : (CONTENT_KINDS.indexOf(kindRaw) !== -1 ? kindRaw : 'ai');
      var content = { kind: kind };
      if (kind === 'ai') {
        var chKey = channel.indexOf('linkedin') === 0 ? 'linkedin' : channel;
        content.angle = aiSeen[chKey] ? 'valor' : 'apertura';
        aiSeen[chKey] = true;
      }
      if (kind === 'custom') { content.subject = String(s.subject == null ? '' : s.subject).trim(); content.body = String(s.body == null ? '' : s.body).trim(); }
      var cond = s.condition === 'if_connected';
      var startsBranch = cond && !openCond;
      var withPrev = i > 0 && offset === prevOffset && !startsBranch && !(openCond && !cond);
      var delta = Math.max(0, offset - prevOffset);
      var node = {
        id: typeof s.node_id === 'string' && s.node_id.trim() ? s.node_id.trim() : newId(),
        type: 'action',
        channel: channel,
        delay: withPrev ? { mode: 'with_prev', days: 0, hours: 0 } : { mode: 'after_prev', days: Math.floor(delta / 24), hours: delta % 24 },
        content: content,
      };
      if (isObj(s.settings) && Object.keys(s.settings).length) node.settings = Object.assign({}, s.settings);
      legacySlot(node, kindRaw);
      if (cond) {
        if (!openCond) {
          openCond = { id: typeof s.condition_node_id === 'string' && s.condition_node_id ? s.condition_node_id : newId(), type: 'condition', check: 'linkedin_connected', delay: { mode: 'after_prev', days: 0, hours: 0 }, yes: [], no: [] };
          flow.nodes.push(openCond);
        }
        openCond.yes.push(node);
      } else {
        openCond = null;
        flow.nodes.push(node);
      }
      prevOffset = offset;
    });
    return flow;
  }

  function estimateCredits(flow, leads) {
    var n = Math.max(0, Number(leads) || 0);
    var ai = 0, sends = 0, native = 0;
    actions(flow).forEach(function (a) {
      sends++;
      if (isNativeLinkedin(a)) native++;
      // LinkedIn por Dripify: el mensaje lo escribe el usuario en Dripify, no la IA.
      if (a.content.kind === 'ai' && hasStepText(a)) ai++;
    });
    return { aiMessages: ai * n, sends: sends * n, credits: (ai * AI_MESSAGE_CREDITS + native * LINKEDIN_SEND_CREDITS + (sends ? LEAD_CREDITS : 0)) * n };
  }

  /** Título corto de un nodo para tarjetas y tablas. */
  function nodeTitle(node) {
    if (!node) return '';
    if (node.type === 'condition') {
      if (node.check === 'ai_column') return aiColumnRuleLabel(node.settings && node.settings.ai_column);
      var c = CONDITION_LABELS[node.check];
      return c ? '¿' + c.label + '?' : node.check;
    }
    var ch = CHANNEL_META[node.channel] || { label: node.channel };
    if (isNativeLinkedin(node) && node.channel === 'linkedin_connect') return ch.label + ' · Sin nota';
    if (isNativeLinkedin(node)) {
      var nk = node.content.kind;
      return ch.label + ' · ' + (nk === 'custom' ? 'Mi texto' : 'IA: ' + (ANGLE_LABELS[node.content.angle] || node.content.angle || 'apertura').replace(/\s*\(.*\)$/, ''));
    }
    if (isLinkedin(node.channel)) {
      var dc = node.settings && (node.settings.dripify_campaign_name || node.settings.linkedin_campaign_name);
      return ch.label + (dc ? ' · ' + dc : '');
    }
    var k = node.content.kind;
    if (node.channel === 'call') return ch.label + (k === 'custom' ? ' · Mi guion' : ' · Guion IA: ' + (ANGLE_LABELS[node.content.angle] || node.content.angle || 'apertura').replace(/\s*\(.*\)$/, ''));
    if (k === 'ai') return ch.label + ' · IA: ' + (ANGLE_LABELS[node.content.angle] || node.content.angle || 'apertura').replace(/\s*\(.*\)$/, '');
    if (k === 'custom') return ch.label + ' · Mi texto';
    if (k === 'template') {
      if (templateName(node)) return ch.label + ' · ' + templateName(node);
      if (node.settings && node.settings.template_slot) return ch.label + ' · ' + (LEGACY_SLOT_LABELS[node.settings.template_slot] || 'Plantilla');
      return ch.label + ' · Elige una plantilla';
    }
    return ch.label + ' · ' + (KIND_LABELS[k] || k).replace(/\s*\(.*\)$/, '');
  }

  /** «¿Vende en Mercado Libre: Sí?» — título de una condición de columna IA. */
  function aiColumnRuleLabel(r) {
    if (!r) return '¿Columna IA? · elige la columna';
    var name = r.column_name || 'Columna IA';
    if (r.op === 'answered') return '¿' + name + ' tiene respuesta?';
    if (r.op === 'yes' || r.op === 'no') return '¿' + name + ': ' + AI_COLUMN_OP_LABELS[r.op] + '?';
    var val = r.value === null ? '…' : String(r.value);
    if (r.op === 'gte') return '¿' + name + ' ≥ ' + val + '?';
    if (r.op === 'lte') return '¿' + name + ' ≤ ' + val + '?';
    if (r.op === 'contains') return '¿' + name + ' contiene «' + val + '»?';
    return '¿' + name + ' = ' + val + '?';
  }

  /** Copia profunda con ids nuevos (clonar una campaña). */
  function cloneWithNewIds(flow) {
    var f = normalize(flow);
    function act(a) { var c = JSON.parse(JSON.stringify(a)); c.id = newId(); return c; }
    function node(n) {
      if (n.type === 'condition') {
        var c = { id: newId(), type: 'condition', check: n.check, delay: n.delay, yes: n.yes.map(node), no: n.no.map(node) };
        if (n.settings) c.settings = JSON.parse(JSON.stringify(n.settings));
        return c;
      }
      return act(n);
    }
    return { v: FLOW_VERSION, nodes: f.nodes.map(node) };
  }

  /** Duración aproximada en días: suma de esperas por el camino más largo. */
  function durationDays(flow) {
    var f = normalize(flow);
    function len(list) {
      var t = 0;
      list.forEach(function (n) {
        if (n.type === 'condition') t += n.delay.days + n.delay.hours / 24 + Math.max(len(n.yes), len(n.no));
        else if (n.delay.mode === 'after_prev') t += n.delay.days + n.delay.hours / 24;
      });
      return t;
    }
    return Math.round(len(f.nodes) * 10) / 10;
  }

  var A = function (channel, delay, content, extra) {
    var n = { id: newId(), type: 'action', channel: channel, delay: delay, content: content };
    if (extra) n.settings = extra;
    return n;
  };
  var D = function (days, hours) { return { mode: 'after_prev', days: days || 0, hours: hours || 0 }; };
  var W = { mode: 'with_prev', days: 0, hours: 0 };
  var C = function (check, delay, yes, no) { return { id: newId(), type: 'condition', check: check, delay: delay, yes: yes, no: no }; };

  /**
   * Cadencias fijas. Los pasos de LinkedIn salen sin campaña de LinkedIn y
   * los de WhatsApp sin plantilla: la validación pide elegir una de Dripify
   * (o crear la propia) y una plantilla aprobada de WhatsApp para cada paso.
   * Cada llamada genera ids nuevos.
   */
  function templates() {
    return [
      {
        key: 'omnicanal', label: 'Omnicanal completo', needs: ['dripify', 'whatsapp', 'apollo'],
        summary: 'Conexión por LinkedIn; si la acepta, mensaje por LinkedIn; si no, WhatsApp. Según lea o no el WhatsApp, recordatorio o email de apertura; después valor, y según abra o no, prueba social o último WhatsApp. Cierra con la última carta. En cuanto responda por cualquier canal, la cadencia se detiene y la conversación pasa a tu Bandeja.',
        build: function () { return { v: FLOW_VERSION, nodes: [
          A('linkedin_connect', D(0), { kind: 'ai', angle: 'apertura' }, {}),
          C('linkedin_connected', D(3),
            [A('linkedin_message', D(0), { kind: 'ai', angle: 'apertura' }, {})],
            [A('whatsapp', D(0), { kind: 'template' })]),
          C('whatsapp_read', D(2),
            [A('whatsapp', D(1), { kind: 'template' })],
            [A('email', D(0), { kind: 'ai', angle: 'apertura' })]),
          A('email', D(3), { kind: 'ai', angle: 'valor' }),
          C('email_opened', D(2),
            [A('email', D(1), { kind: 'ai', angle: 'prueba_social' })],
            [A('whatsapp', D(0), { kind: 'template' })]),
          A('email', D(3), { kind: 'ai', angle: 'ultima_carta' }),
        ] }; },
      },
      {
        key: 'whatsapp_first', label: 'WhatsApp primero', needs: ['whatsapp', 'apollo'],
        summary: 'WhatsApp con el email de refuerzo el mismo día; si lo leyó, otro WhatsApp; si no, un email de valor. Cierra con un último WhatsApp y la última carta. Tú eliges la plantilla de cada WhatsApp.',
        build: function () { return { v: FLOW_VERSION, nodes: [
          A('whatsapp', D(0), { kind: 'template' }),
          A('email', W, { kind: 'ai', angle: 'apertura' }),
          C('whatsapp_read', D(2),
            [A('whatsapp', D(1), { kind: 'template' })],
            [A('email', D(1), { kind: 'ai', angle: 'valor' })]),
          A('whatsapp', D(3), { kind: 'template' }),
          A('email', D(3), { kind: 'ai', angle: 'ultima_carta' }),
        ] }; },
      },
      {
        key: 'email_first', label: 'Email primero', needs: ['apollo'],
        summary: 'Apertura por email; si lo abrió, seguimiento de valor; si no, WhatsApp. Luego prueba social, objeción preventiva y última carta.',
        build: function () { return { v: FLOW_VERSION, nodes: [
          A('email', D(0), { kind: 'ai', angle: 'apertura' }),
          C('email_opened', D(2),
            [A('email', D(1), { kind: 'ai', angle: 'valor' })],
            [A('whatsapp', D(1), { kind: 'template' })]),
          A('email', D(3), { kind: 'ai', angle: 'prueba_social' }),
          A('email', D(3), { kind: 'ai', angle: 'objecion' }),
          A('email', D(4), { kind: 'ai', angle: 'ultima_carta' }),
        ] }; },
      },
      {
        key: 'linkedin_first', label: 'LinkedIn primero', needs: ['dripify', 'apollo'],
        summary: 'Conexión por LinkedIn; a los 3 días, si aceptó, email de apertura; si no, WhatsApp y email en paralelo. Luego valor, recordatorio y última carta.',
        build: function () { return { v: FLOW_VERSION, nodes: [
          A('linkedin_connect', D(0), { kind: 'ai', angle: 'apertura' }, {}),
          C('linkedin_connected', D(3),
            [A('email', D(0), { kind: 'ai', angle: 'apertura' })],
            [A('whatsapp', D(0), { kind: 'template' }), A('email', W, { kind: 'ai', angle: 'apertura' })]),
          A('email', D(3), { kind: 'ai', angle: 'valor' }),
          A('whatsapp', D(3), { kind: 'template' }),
          A('email', D(4), { kind: 'ai', angle: 'ultima_carta' }),
        ] }; },
      },
    ];
  }

  /** "Día 0", "+2 días", "+6 h", "junto con el anterior" */
  function delayLabel(node, isFirst) {
    if (!node) return '';
    var d = node.delay;
    if (d.mode === 'with_prev') return 'junto con el anterior';
    var parts = [];
    if (d.days) parts.push(d.days + (d.days === 1 ? ' día' : ' días'));
    if (d.hours) parts.push(d.hours + ' h');
    if (!parts.length) return isFirst ? 'Al enrolar' : 'Enseguida';
    return (isFirst ? '' : '+') + parts.join(' ');
  }

  global.CampaignFlow = {
    FLOW_VERSION: FLOW_VERSION,
    CHANNELS: CHANNELS, CONTENT_KINDS: CONTENT_KINDS, ANGLES: ANGLES, CONDITIONS: CONDITIONS, DELAY_MODES: DELAY_MODES,
    AI_MESSAGE_CREDITS: AI_MESSAGE_CREDITS, LINKEDIN_SEND_CREDITS: LINKEDIN_SEND_CREDITS, LEAD_CREDITS: LEAD_CREDITS,
    AI_COLUMN_TYPES: AI_COLUMN_TYPES, AI_COLUMN_OPS: AI_COLUMN_OPS, AI_COLUMN_OP_LABELS: AI_COLUMN_OP_LABELS,
    normalizeAiColumnRule: normalizeAiColumnRule, aiColumnRuleLabel: aiColumnRuleLabel,
    ANGLE_LABELS: ANGLE_LABELS, CONDITION_LABELS: CONDITION_LABELS, CHANNEL_META: CHANNEL_META, KIND_LABELS: KIND_LABELS,
    nodeTitle: nodeTitle, cloneWithNewIds: cloneWithNewIds, durationDays: durationDays, templates: templates, isLinkedin: isLinkedin, isNativeLinkedin: isNativeLinkedin, hasStepText: hasStepText, LINKEDIN_NOTE_MAX: LINKEDIN_NOTE_MAX, LINKEDIN_ACCEPT_WAIT_DAYS: LINKEDIN_ACCEPT_WAIT_DAYS,
    MAX_CONDITION_DEPTH: MAX_CONDITION_DEPTH, depthOf: depthOf,
    newId: newId, emptyFlow: emptyFlow, normalize: normalize, validate: validate,
    actions: actions, ordinal: ordinal, find: find, firstNode: firstNode, nextAfter: nextAfter, enterBranch: enterBranch,
    delayMs: delayMs, legacyKind: legacyKind, callWaitDays: callWaitDays, templateName: templateName, LEGACY_TEMPLATE_KINDS: LEGACY_TEMPLATE_KINDS, LEGACY_SLOT_LABELS: LEGACY_SLOT_LABELS, fromLegacySteps: fromLegacySteps, estimateCredits: estimateCredits, delayLabel: delayLabel,
  };
})(typeof window !== 'undefined' ? window : globalThis);
