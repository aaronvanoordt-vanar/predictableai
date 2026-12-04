/**
 * js/crm-import.js — Importar un CSV al CRM (2026-12-04).
 *
 * Tres tipos: cuentas, oportunidades y contactos. Reconoce los encabezados de
 * las exportaciones de HubSpot, Salesforce y Pipedrive y de una hoja propia en
 * español, inglés o portugués (ALIASES); el usuario revisa el mapeo y la vista
 * previa antes de importar. Nunca inventa un dato: una fila sin nombre se
 * omite con su motivo; una etapa que no existe cae en la primera etapa abierta
 * y la vista previa lo dice. Las cuentas se reutilizan por dominio o nombre;
 * los contactos van a la lista «Contactos del CRM» (como el alta a mano).
 * El estado vive en state.modal de js/crm.js; aquí solo se pinta y se procesa.
 */
(function (global) {
  'use strict';

  var MAX_ROWS = 2000;
  var FIELDS = {
    companies: [
      ['name', 'Nombre de la cuenta', true], ['domain', 'Dominio'], ['website', 'Sitio web'], ['industry', 'Industria'], ['employee_count', 'Empleados'],
      ['annual_revenue', 'Facturación anual'], ['country', 'País'], ['city', 'Ciudad'], ['phone', 'Teléfono'], ['linkedin_url', 'LinkedIn'], ['notes', 'Notas'],
    ],
    opps: [
      ['name', 'Nombre de la oportunidad', true], ['company', 'Cuenta'], ['domain', 'Dominio de la cuenta'], ['stage', 'Etapa'], ['amount', 'Monto'], ['currency', 'Moneda'],
      ['close_date', 'Fecha de cierre'], ['next_step', 'Próximo paso'], ['probability', 'Probabilidad'], ['notes', 'Notas'],
    ],
    contacts: [
      ['first_name', 'Nombre'], ['last_name', 'Apellido'], ['full_name', 'Nombre completo'], ['email', 'Email'], ['phone', 'Teléfono'], ['title', 'Cargo'],
      ['company', 'Empresa'], ['domain', 'Dominio de la empresa'], ['country', 'País'], ['linkedin_url', 'LinkedIn'],
    ],
  };
  // Encabezados conocidos (normalizados: minúsculas, sin acentos ni signos).
  var ALIASES = {
    name: ['name', 'nombre', 'nome', 'companyname', 'accountname', 'nombredelacuenta', 'nombredelaempresa', 'empresa', 'cuenta', 'organization', 'organizacion', 'organizationname', 'dealname', 'opportunityname', 'oportunidad', 'negocio', 'nomedonegocio', 'title', 'deal', 'dealtitle', 'titulo', 'nombredelnegocio', 'nombredelaoportunidad'],
    domain: ['domain', 'dominio', 'companydomainname', 'companydomain', 'website domain', 'websitedomain', 'dominiodelaempresa', 'dominiodacompanhia', 'dominiodaempresa'],
    website: ['website', 'websiteurl', 'sitioweb', 'web', 'site', 'url', 'paginaweb'],
    industry: ['industry', 'industria', 'industrIa', 'sector', 'setor', 'segmento'],
    employee_count: ['employees', 'numberofemployees', 'empleados', 'funcionarios', 'numerodeempleados', 'tamano', 'companysize', 'size'],
    annual_revenue: ['annualrevenue', 'revenue', 'facturacion', 'ingresos', 'faturamento', 'receitaanual', 'facturacionanual'],
    country: ['country', 'pais', 'countryregion', 'billingcountry', 'mailingcountry'],
    city: ['city', 'ciudad', 'cidade', 'billingcity', 'mailingcity'],
    phone: ['phone', 'phonenumber', 'telefono', 'telefone', 'mobilephone', 'celular', 'movil', 'whatsapp', 'workphone'],
    linkedin_url: ['linkedin', 'linkedinurl', 'linkedinprofile', 'linkedincompanypage', 'personlinkedinurl', 'companylinkedinurl'],
    notes: ['notes', 'notas', 'description', 'descripcion', 'descricao', 'observaciones', 'observacoes', 'comentarios'],
    company: ['company', 'empresa', 'cuenta', 'account', 'accountname', 'companyname', 'organization', 'organizacion', 'organizacao', 'associatedcompany', 'organizationname', 'nombredelaempresa'],
    stage: ['stage', 'etapa', 'dealstage', 'stagename', 'fase', 'estado', 'status', 'pipelinestage', 'etapadonegocio', 'etapadelnegocio'],
    amount: ['amount', 'monto', 'valor', 'value', 'dealvalue', 'importe', 'valordonegocio', 'total', 'precio'],
    currency: ['currency', 'moneda', 'moeda', 'currencycode', 'dealcurrencycode', 'valuecurrency', 'divisa'],
    close_date: ['closedate', 'fechadecierre', 'datadefechamento', 'expectedclosedate', 'cierre', 'fechacierre', 'fechaestimadadecierre', 'datadefechamentoesperada'],
    next_step: ['nextstep', 'proximopaso', 'proximopasso', 'siguientepaso', 'nextactivity', 'nextactivitysubject'],
    probability: ['probability', 'probabilidad', 'probabilidade', 'dealprobability', 'probabilitypercent'],
    first_name: ['firstname', 'nombre', 'nome', 'primeironome', 'givenname', 'nombres'],
    last_name: ['lastname', 'apellido', 'apellidos', 'sobrenome', 'surname', 'familyname', 'ultimonome'],
    full_name: ['fullname', 'name', 'nombrecompleto', 'nomecompleto', 'contactname', 'person', 'persona', 'contacto', 'contato'],
    email: ['email', 'emailaddress', 'correo', 'correoelectronico', 'mail', 'workemail', 'emailwork', 'email1'],
    title: ['title', 'jobtitle', 'cargo', 'puesto', 'position', 'role', 'rol'],
  };
  var CUR_RE = /^[A-Z]{3}$/;

  function norm(s) { return String(s || '').toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g, '').replace(/[^a-z0-9]/g, ''); }

  /** CSV con comillas, separador , ; o tabulador (detectado en la primera línea). */
  function parseCsv(text) {
    text = String(text || '').replace(/^﻿/, '');
    var first = text.split(/\r?\n/, 1)[0] || '';
    var counts = { ',': (first.match(/,/g) || []).length, ';': (first.match(/;/g) || []).length, '\t': (first.match(/\t/g) || []).length };
    var sep = Object.keys(counts).sort(function (a, b) { return counts[b] - counts[a]; })[0] || ',';
    var rows = [], row = [], cell = '', q = false;
    for (var i = 0; i < text.length; i++) {
      var ch = text[i];
      if (q) {
        if (ch === '"') { if (text[i + 1] === '"') { cell += '"'; i++; } else q = false; }
        else cell += ch;
      } else if (ch === '"') q = true;
      else if (ch === sep) { row.push(cell); cell = ''; }
      else if (ch === '\n' || ch === '\r') {
        if (ch === '\r' && text[i + 1] === '\n') i++;
        row.push(cell); cell = '';
        if (row.some(function (c) { return c.trim() !== ''; })) rows.push(row);
        row = [];
      } else cell += ch;
    }
    row.push(cell);
    if (row.some(function (c) { return c.trim() !== ''; })) rows.push(row);
    return rows;
  }

  function autoMap(kind, headers) {
    var map = {};
    var used = {};
    FIELDS[kind].forEach(function (f) {
      var key = f[0];
      var al = ALIASES[key] || [key];
      for (var i = 0; i < headers.length; i++) {
        if (used[i]) continue;
        if (al.indexOf(norm(headers[i])) >= 0) { map[key] = String(i); used[i] = 1; return; }
      }
    });
    // Contactos: «name» suelto = nombre completo, no el nombre de pila, si no hay apellido.
    if (kind === 'contacts' && map.first_name != null && map.last_name == null && map.full_name == null && norm(headers[+map.first_name]) === 'name') {
      map.full_name = map.first_name; delete map.first_name;
    }
    return map;
  }

  function cleanAmount(v) {
    var s = String(v || '').replace(/[^\d.,-]/g, '');
    if (!s) return null;
    // 1.234,56 → 1234.56 ; 1,234.56 → 1234.56 ; 1234,5 → 1234.5
    if (s.indexOf(',') >= 0 && s.indexOf('.') >= 0) s = s.lastIndexOf(',') > s.lastIndexOf('.') ? s.replace(/\./g, '').replace(',', '.') : s.replace(/,/g, '');
    else if (s.indexOf(',') >= 0) s = /,\d{1,2}$/.test(s) ? s.replace(/\./g, '').replace(',', '.') : s.replace(/,/g, '');
    var n = Number(s);
    return isFinite(n) && n >= 0 ? Math.round(n * 100) / 100 : null;
  }
  function cleanDate(v) {
    var s = String(v || '').trim();
    if (!s) return null;
    var m = s.match(/^(\d{4})-(\d{1,2})-(\d{1,2})/);
    if (m) return m[1] + '-' + m[2].padStart(2, '0') + '-' + m[3].padStart(2, '0');
    m = s.match(/^(\d{1,2})[/.-](\d{1,2})[/.-](\d{4})/);
    if (m) {
      var a = +m[1], b = +m[2];
      // Latam: día/mes; si el primero no puede ser día, mes/día (exportación en inglés).
      var day = a, mon = b;
      if (a <= 12 && b > 12) { day = b; mon = a; }
      if (mon < 1 || mon > 12 || day < 1 || day > 31) return null;
      return m[3] + '-' + String(mon).padStart(2, '0') + '-' + String(day).padStart(2, '0');
    }
    var t = new Date(s);
    return isNaN(t.getTime()) ? null : t.toISOString().slice(0, 10);
  }
  function cleanDomain(v) {
    var s = String(v || '').trim().toLowerCase().replace(/^https?:\/\//, '').replace(/^www\./, '').split(/[/?#]/)[0];
    return /^[a-z0-9.-]+\.[a-z]{2,}$/.test(s) ? s : null;
  }

  /** Filas listas para insertar, con lo omitido y sus motivos. */
  function build(ctx) {
    var m = ctx.modal;
    var kind = m.kind;
    var rows = m.rows || [];
    var map = m.map || {};
    var get = function (r, k) { return map[k] != null && map[k] !== '' ? String(r[+map[k]] || '').trim() : ''; };
    var out = [], skipped = [], notes = { unknownStage: 0 };
    var stageBy = {};
    ctx.stages.forEach(function (s) { stageBy[norm(s.name)] = s; });
    var firstOpen = ctx.stages.find(function (s) { return s.kind === 'open'; }) || ctx.stages[0];
    rows.forEach(function (r, i) {
      if (kind === 'companies') {
        var name = get(r, 'name');
        if (!name) { skipped.push({ row: i + 2, why: 'Sin nombre' }); return; }
        out.push({ name: name.slice(0, 240), domain: cleanDomain(get(r, 'domain') || get(r, 'website')), website: get(r, 'website') || null, industry: get(r, 'industry') || null,
          employee_count: get(r, 'employee_count') || null, annual_revenue: get(r, 'annual_revenue') || null, country: get(r, 'country') || null, city: get(r, 'city') || null,
          phone: get(r, 'phone') || null, linkedin_url: get(r, 'linkedin_url') || null, notes: get(r, 'notes') || null });
      } else if (kind === 'opps') {
        var on = get(r, 'name');
        if (!on) { skipped.push({ row: i + 2, why: 'Sin nombre' }); return; }
        var stName = get(r, 'stage');
        var st = stName ? stageBy[norm(stName)] : null;
        if (!st) {
          var ns = norm(stName);
          if (/won|ganad|ganho|fechadoganho|closedwon/.test(ns)) st = ctx.stages.find(function (s) { return s.kind === 'won'; });
          else if (stName) notes.unknownStage++;
        }
        if (st && st.kind === 'lost') { st = null; notes.unknownStage++; } // perder exige motivo: no se importa como perdida
        var cur = get(r, 'currency').toUpperCase();
        var prob = get(r, 'probability').replace('%', '');
        out.push({ name: on.slice(0, 200), company: get(r, 'company'), domain: cleanDomain(get(r, 'domain')), stage_id: (st || firstOpen).id,
          amount: cleanAmount(get(r, 'amount')), currency: CUR_RE.test(cur) && ctx.CURRENCIES.indexOf(cur) >= 0 ? cur : (m.currency || ctx.defaultCurrency || 'USD'),
          close_date: cleanDate(get(r, 'close_date')), next_step: get(r, 'next_step').slice(0, 500) || null,
          probability: prob !== '' && isFinite(Number(prob)) ? Math.max(0, Math.min(100, Math.round(Number(prob) <= 1 && prob.indexOf('.') >= 0 ? Number(prob) * 100 : Number(prob)))) : null,
          notes: get(r, 'notes') || null });
      } else {
        var first = get(r, 'first_name'), last = get(r, 'last_name'), full = get(r, 'full_name');
        if (!first && !last && full) { var parts = full.split(/\s+/); first = parts.shift(); last = parts.join(' '); }
        var email = get(r, 'email').toLowerCase();
        if (email && !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) email = '';
        if (!first && !last && !email) { skipped.push({ row: i + 2, why: 'Sin nombre ni email' }); return; }
        var dom = cleanDomain(get(r, 'domain')) || (email ? cleanDomain(email.split('@')[1]) : null);
        out.push({ first_name: first || null, last_name: last || null, name: [first, last].filter(Boolean).join(' ') || null, email: email || null,
          phone: get(r, 'phone') || null, title: get(r, 'title') || null, company: get(r, 'company') || null, company_domain: dom, country: get(r, 'country') || null,
          linkedin_url: get(r, 'linkedin_url') || null });
      }
    });
    return { rows: out, skipped: skipped, notes: notes };
  }

  function html(ctx) {
    var m = ctx.modal, esc = ctx.esc;
    var kinds = [['opps', 'Oportunidades'], ['companies', 'Cuentas'], ['contacts', 'Contactos']];
    var h = '<form data-form="import"><h2 id="crm-modal-t">Importar al CRM</h2>';
    h += '<div class="crm-seg" role="group" aria-label="Qué importar">' + kinds.map(function (k) {
      return '<button type="button" class="' + (m.kind === k[0] ? 'on' : '') + '" data-imp="kind" data-kind="' + k[0] + '"' + (m.step === 'done' || m.running ? ' disabled' : '') + '>' + esc(k[1]) + '</button>';
    }).join('') + '</div>';
    if (m.step === 'pick') {
      h += '<p class="crm-muted">Sube un CSV exportado de HubSpot, Salesforce, Pipedrive, Excel o Google Sheets (hasta ' + MAX_ROWS + ' filas). Reconocemos los encabezados en español, inglés y portugués; podrás revisar cada columna antes de importar.</p>' +
        '<label class="crm-drop"><input type="file" accept=".csv,text/csv,text/plain" data-imp-change="file"><span><b>Elige un archivo CSV</b><br><span class="crm-muted">o arrástralo aquí</span></span></label>' +
        (m.error ? '<p class="crm-error">' + esc(m.error) + '</p>' : '') +
        '<div class="crm-modal-f"><span class="crm-grow"></span><button type="button" class="btn btn-ghost btn-sm" data-act="close-modal">Cancelar</button></div></form>';
      return h;
    }
    if (m.step === 'done') {
      var r = m.result || {};
      h += '<div class="crm-imp-done"><p><b>' + esc(r.created || 0) + '</b> creadas' + (r.reused ? ' · <b>' + esc(r.reused) + '</b> ya existían y se reutilizaron' : '') + (r.failed ? ' · <b class="crm-late">' + esc(r.failed) + '</b> con error' : '') + '.</p>' +
        (r.errors && r.errors.length ? '<ul class="crm-muted">' + r.errors.slice(0, 8).map(function (e) { return '<li>' + esc(e) + '</li>'; }).join('') + '</ul>' : '') + '</div>' +
        '<div class="crm-modal-f"><span class="crm-grow"></span><button type="button" class="btn btn-primary btn-sm" data-imp="finish">Listo</button></div></form>';
      return h;
    }
    var b = build(ctx);
    h += '<p class="crm-muted">«' + esc(m.fileName || 'archivo') + '»: ' + esc(m.rows.length) + ' filas. Revisa a qué campo va cada columna.</p>';
    h += '<div class="crm-imp-map">';
    FIELDS[m.kind].forEach(function (f) {
      h += '<label class="crm-field"><span>' + esc(f[1]) + (f[2] ? ' *' : '') + '</span><select class="crm-input crm-select-sm" data-imp-change="map" data-key="' + f[0] + '"><option value="">— No importar —</option>' +
        m.headers.map(function (hd, i) { return '<option value="' + i + '"' + (String(m.map[f[0]]) === String(i) ? ' selected' : '') + '>' + esc(hd || ('Columna ' + (i + 1))) + '</option>'; }).join('') + '</select></label>';
    });
    if (m.kind === 'opps') {
      h += '<label class="crm-field"><span>Moneda si la fila no trae</span><select class="crm-input crm-select-sm" data-imp-change="currency">' + ctx.CURRENCIES.map(function (c) { return '<option' + (c === (m.currency || ctx.defaultCurrency) ? ' selected' : '') + '>' + c + '</option>'; }).join('') + '</select></label>';
    }
    h += '</div>';
    var cols = m.kind === 'opps' ? [['name', 'Oportunidad'], ['company', 'Cuenta'], ['amount', 'Monto'], ['currency', 'Moneda'], ['close_date', 'Cierre']] :
      m.kind === 'companies' ? [['name', 'Cuenta'], ['domain', 'Dominio'], ['industry', 'Industria'], ['country', 'País']] :
      [['name', 'Nombre'], ['email', 'Email'], ['company', 'Empresa'], ['title', 'Cargo']];
    h += '<h3>Vista previa <span class="crm-muted">' + b.rows.length + ' para importar' + (b.skipped.length ? ' · ' + b.skipped.length + ' omitidas' : '') + '</span></h3>';
    h += '<div class="crm-table-wrap"><table class="crm-table"><thead><tr>' + cols.map(function (c) { return '<th>' + esc(c[1]) + '</th>'; }).join('') + (m.kind === 'opps' ? '<th>Etapa</th>' : '') + '</tr></thead><tbody>' +
      b.rows.slice(0, 6).map(function (r) {
        return '<tr>' + cols.map(function (c) { return '<td class="notranslate">' + esc(r[c[0]] == null ? '' : r[c[0]]) + '</td>'; }).join('') +
          (m.kind === 'opps' ? '<td>' + esc((ctx.stages.find(function (s) { return s.id === r.stage_id; }) || {}).name || '') + '</td>' : '') + '</tr>';
      }).join('') + '</tbody></table></div>';
    if (b.notes.unknownStage) h += '<p class="crm-muted">' + (b.notes.unknownStage === 1 ? '1 fila trae una etapa que no está en tu pipeline (o «perdida», que exige motivo): entra en la primera etapa abierta.' : b.notes.unknownStage + ' filas traen una etapa que no está en tu pipeline (o «perdida», que exige motivo): entran en la primera etapa abierta.') + '</p>';
    if (b.skipped.length) h += '<p class="crm-muted">Omitidas: ' + esc(b.skipped.slice(0, 6).map(function (s) { return 'fila ' + s.row + ' (' + s.why + ')'; }).join(', ')) + (b.skipped.length > 6 ? '…' : '') + '</p>';
    if (m.kind === 'contacts') h += '<p class="crm-muted">Los contactos se guardan en tu lista «Contactos del CRM» y se enlazan solos a su cuenta por el dominio.</p>';
    h += '<div class="crm-modal-f"><button type="button" class="btn btn-ghost btn-sm" data-imp="restart">Elegir otro archivo</button><span class="crm-grow"></span><button type="button" class="btn btn-ghost btn-sm" data-act="close-modal">Cancelar</button>' +
      '<button type="submit" class="btn btn-primary btn-sm"' + (m.running || !b.rows.length ? ' disabled' : '') + '>' + (m.running ? 'Importando… ' + esc(m.progress || '') : (b.rows.length === 1 ? 'Importar 1 fila' : 'Importar ' + b.rows.length + ' filas')) + '</button></div></form>';
    return h;
  }

  function onAction(ctx, act, el) {
    var m = ctx.modal;
    if (act === 'kind') {
      m.kind = el.getAttribute('data-kind');
      if (m.headers) m.map = autoMap(m.kind, m.headers);
      ctx.rerender();
    } else if (act === 'restart') { m.step = 'pick'; m.rows = null; m.headers = null; m.error = ''; ctx.rerender(); }
    else if (act === 'finish') ctx.done();
  }

  function onChange(ctx, el) {
    var m = ctx.modal;
    var what = el.getAttribute('data-imp-change');
    if (what === 'map') { m.map[el.getAttribute('data-key')] = el.value; ctx.rerender(); return; }
    if (what === 'currency') { m.currency = el.value; ctx.rerender(); return; }
    if (what === 'file') {
      var file = el.files && el.files[0];
      if (!file) return;
      if (file.size > 10 * 1024 * 1024) { m.error = 'El archivo pesa más de 10 MB.'; ctx.rerender(); return; }
      var reader = new FileReader();
      reader.onload = function () {
        var rows = parseCsv(reader.result);
        if (rows.length < 2) { m.error = 'El archivo no tiene filas de datos (la primera fila deben ser los encabezados).'; ctx.rerender(); return; }
        m.headers = rows[0].map(function (h) { return String(h || '').trim(); });
        m.rows = rows.slice(1, MAX_ROWS + 1);
        m.fileName = file.name;
        m.map = autoMap(m.kind, m.headers);
        m.step = 'map';
        m.error = rows.length - 1 > MAX_ROWS ? 'Solo se importan las primeras ' + MAX_ROWS + ' filas.' : '';
        ctx.rerender();
      };
      reader.onerror = function () { m.error = 'No se pudo leer el archivo.'; ctx.rerender(); };
      reader.readAsText(file);
    }
  }

  async function companyIdFor(ctx, cache, name, domain) {
    var sb = ctx.supabase;
    var key = domain ? 'd:' + domain : name ? 'n:' + norm(name) : '';
    if (!key) return null;
    if (cache[key] !== undefined) return cache[key];
    var hit = ctx.companies.find(function (c) { return (!c.user_id || c.user_id === ctx.me.id) && ((domain && c.domain === domain) || (name && norm(c.name) === norm(name))); });
    if (hit) return (cache[key] = hit.id);
    var r = await sb.from('crm_companies').insert({ user_id: ctx.me.id, name: (name || domain).slice(0, 240), domain: domain, source: 'manual' }).select('id').single();
    if (r.error) {
      if (domain) { var ex = await sb.from('crm_companies').select('id').eq('user_id', ctx.me.id).eq('domain', domain).maybeSingle(); if (ex.data) return (cache[key] = ex.data.id); }
      cache[key] = null; return null;
    }
    return (cache[key] = r.data.id);
  }

  async function onSubmit(ctx, form) {
    var m = ctx.modal;
    if (m.running) return;
    var b = build(ctx);
    if (!b.rows.length) return;
    m.running = true; m.progress = '';
    ctx.rerender();
    var sb = ctx.supabase;
    var res = { created: 0, reused: 0, failed: 0, errors: [] };
    var fail = function (msg) { res.failed++; if (res.errors.length < 20) res.errors.push(msg); };
    try {
      if (m.kind === 'companies') {
        for (var i = 0; i < b.rows.length; i += 200) {
          var chunk = b.rows.slice(i, i + 200);
          var fresh = [];
          chunk.forEach(function (r) {
            var dup = ctx.companies.find(function (c) { return (!c.user_id || c.user_id === ctx.me.id) && ((r.domain && c.domain === r.domain) || norm(c.name) === norm(r.name)); });
            if (dup) res.reused++; else fresh.push(Object.assign({ user_id: ctx.me.id, source: 'manual', firmographics_source: 'manual' }, r));
          });
          if (fresh.length) {
            var ins = await sb.from('crm_companies').insert(fresh);
            if (ins.error) {
              for (var k = 0; k < fresh.length; k++) {
                var one = await sb.from('crm_companies').insert(fresh[k]);
                if (one.error) { if (/duplicate/.test(one.error.message || '')) res.reused++; else fail(fresh[k].name + ': ' + one.error.message); } else res.created++;
              }
            } else res.created += fresh.length;
          }
          m.progress = Math.min(b.rows.length, i + 200) + '/' + b.rows.length; ctx.rerender();
        }
      } else if (m.kind === 'opps') {
        var cache = {};
        for (var j = 0; j < b.rows.length; j++) {
          var r = b.rows[j];
          var coId = await companyIdFor(ctx, cache, r.company, r.domain);
          var row = { user_id: ctx.me.id, source: 'manual', name: r.name, company_id: coId, stage_id: r.stage_id, amount: r.amount, currency: r.currency, close_date: r.close_date, notes: r.notes };
          if (ctx.pro) { row.next_step = r.next_step; row.probability = r.probability; }
          var o = await sb.from('crm_opportunities').insert(row);
          if (o.error) fail(r.name + ': ' + o.error.message); else res.created++;
          if (j % 10 === 9) { m.progress = (j + 1) + '/' + b.rows.length; ctx.rerender(); }
        }
      } else {
        var listId = await ctx.crmListId();
        for (var x = 0; x < b.rows.length; x += 200) {
          var part = b.rows.slice(x, x + 200).map(function (r) { return Object.assign({ list_id: listId, user_id: ctx.me.id, source: { kind: 'import', via: 'crm' } }, r); });
          var ins2 = await sb.from('prospect_list_members').insert(part);
          if (ins2.error && /source/.test(ins2.error.message || '')) { part.forEach(function (p) { delete p.source; }); ins2 = await sb.from('prospect_list_members').insert(part); }
          if (ins2.error) {
            for (var y = 0; y < part.length; y++) {
              var one2 = await sb.from('prospect_list_members').insert(part[y]);
              if (one2.error) { if (/duplicate/.test(one2.error.message || '')) res.reused++; else fail((part[y].name || part[y].email || '') + ': ' + one2.error.message); } else res.created++;
            }
          } else res.created += part.length;
          m.progress = Math.min(b.rows.length, x + 200) + '/' + b.rows.length; ctx.rerender();
        }
      }
    } catch (e) {
      fail(String((e && e.message) || e));
    }
    m.running = false;
    m.step = 'done';
    m.result = res;
    ctx.toast(res.created === 1 ? '1 registro importado' : res.created + ' registros importados', res.failed ? 'error' : 'success');
    ctx.rerender();
  }

  global.CRMImport = { html: html, onAction: onAction, onChange: onChange, onSubmit: onSubmit, parseCsv: parseCsv, autoMap: autoMap, cleanAmount: cleanAmount, cleanDate: cleanDate };
})(window);
