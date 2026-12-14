/**
 * js/clients.js — Sección "Clients" (workspace estilo Notion)
 * ─────────────────────────────────────────────────────────────────────────────
 * Vista de cuadrícula de clientes (con foto) + dashboard editable por cliente:
 * status, links (brief / campañas / matriz / kick off), CRM (métricas críticas,
 * incl. follow ups pendientes), material de apoyo
 * (PDFs en Supabase Storage), notas, ICP, industrias y países objetivo
 * (multiselect Latam).
 *
 * Renderiza en #clients-shell (dentro de #page-clients). Lazy: el primer
 * window.clientsModule.show() construye el shell. Autosave con debounce al
 * editar campos (patrón Notion: sin botón "guardar" salvo indicador).
 *
 * Cada cliente tiene un share_token: el botón "Copiar link del portal" genera
 * client.html?token=… — ese link abre el portal SIN login y deja que el cliente
 * final mantenga su propio contexto (ICP, industrias, notas, países, logo y sus
 * PDFs). Lo que edita entra por la edge function `client-portal`; las métricas
 * del CRM, el status, las fechas y los links de trabajo siguen siendo de este
 * lado. El interruptor "Portal editable" (clients.portal_can_edit) lo deja en
 * solo lectura sin romper el link.
 *
 * Data: Supabase directo (tabla clients / client_materials, bucket privado
 * client-assets con signed URLs). Todo string dinámico pasa por escHtml y
 * todo href por safeUrl. Sin datos demo.
 */
(function () {
  'use strict';

  // «Entrar al espacio» + la píldora «Volver a mi cuenta» viven en
  // js/workspace.js. Se carga desde aquí porque este módulo está en toda la
  // app (también dentro del espacio del cliente, donde Clientes no se ve).
  if (!window.Workspace && !document.querySelector('script[data-workspace-js]')) {
    var wsScript = document.createElement('script');
    wsScript.src = 'js/workspace.js';
    wsScript.setAttribute('data-workspace-js', '1');
    (document.head || document.documentElement).appendChild(wsScript);
  }

  // Reporte semanal + calidad de reunión de la ficha (js/client-reports.js).
  if (!window.ClientReports && !document.querySelector('script[data-client-reports-js]')) {
    var crScript = document.createElement('script');
    crScript.src = 'js/client-reports.js';
    crScript.setAttribute('data-client-reports-js', '1');
    (document.head || document.documentElement).appendChild(crScript);
  }

  var BUCKET = 'client-assets';

  var LATAM = [
    { flag: '🇦🇷', name: 'Argentina' },
    { flag: '🇧🇴', name: 'Bolivia' },
    { flag: '🇧🇷', name: 'Brasil' },
    { flag: '🇨🇱', name: 'Chile' },
    { flag: '🇨🇴', name: 'Colombia' },
    { flag: '🇨🇷', name: 'Costa Rica' },
    { flag: '🇨🇺', name: 'Cuba' },
    { flag: '🇪🇨', name: 'Ecuador' },
    { flag: '🇸🇻', name: 'El Salvador' },
    { flag: '🇬🇹', name: 'Guatemala' },
    { flag: '🇭🇳', name: 'Honduras' },
    { flag: '🇲🇽', name: 'México' },
    { flag: '🇳🇮', name: 'Nicaragua' },
    { flag: '🇵🇦', name: 'Panamá' },
    { flag: '🇵🇾', name: 'Paraguay' },
    { flag: '🇵🇪', name: 'Perú' },
    { flag: '🇵🇷', name: 'Puerto Rico' },
    { flag: '🇩🇴', name: 'República Dominicana' },
    { flag: '🇺🇾', name: 'Uruguay' },
    { flag: '🇻🇪', name: 'Venezuela' },
  ];

  var STATUS_OPTS = [
    { v: 'onboarding', label: 'Onboarding', cls: 'cl-st-amber' },
    { v: 'activo',     label: 'Activo',     cls: 'cl-st-green' },
    { v: 'pausado',    label: 'Pausado',    cls: 'cl-st-gray'  },
    { v: 'finalizado', label: 'Finalizado', cls: 'cl-st-blue'  },
  ];

  var META_OPTS = [
    '5 reuniones/mes', '10 reuniones/mes', '15 reuniones/mes',
    '20 reuniones/mes', '30+ reuniones/mes',
  ];

  var LINKEDIN_OPTS = [
    { v: 'activo',      label: 'Activo' },
    { v: 'pausado',     label: 'Pausado' },
    { v: 'no_incluido', label: 'No incluido' },
  ];

  var METRIC_FIELDS = [
    { k: 'contacted',          label: 'Contactos contactados' },
    { k: 'opened',             label: 'Mensajes leídos' },
    { k: 'replied',            label: 'Mensajes respondidos' },
    { k: 'meetings_scheduled', label: 'Reuniones agendadas' },
    { k: 'meetings_held',      label: 'Reuniones tomadas' },
    { k: 'no_shows',           label: 'No shows' },
    { k: 'disqualified',       label: 'Descalificadas' },
    { k: 'follow_ups_pending', label: 'Follow ups pendientes' },
  ];

  var LINK_FIELDS = [
    { k: 'website',               label: 'Sitio web del cliente' },
    { k: 'prospecting_brief_url', label: 'Prospecting Brief' },
    { k: 'campaigns_url',         label: 'Campañas' },
    { k: 'matriz_url',            label: 'Matriz' },
    { k: 'kickoff_url',           label: 'Kick Off' },
  ];

  // Cada ratio se calcula sobre el dato anterior del embudo (no siempre sobre
  // "contactados"): reply rate es de los que leyeron, conversion rate es de
  // los que respondieron. type/target son el umbral mínimo aceptable —
  // 'min' quiere decir "al menos", 'max' quiere decir "cuando mucho".
  var THRESHOLDS = [
    { key: 'open',         label: 'Open rate',         hint: 'leídos / contactados',        type: 'min', target: 50,
      n: function (m) { return num(m.opened); },            d: function (m) { return num(m.contacted); } },
    { key: 'reply',        label: 'Reply rate',        hint: 'respondidos / leídos',        type: 'min', target: 30,
      n: function (m) { return num(m.replied); },           d: function (m) { return num(m.opened); } },
    { key: 'conversion',   label: 'Conversion rate',   hint: 'agendadas / respondidos',     type: 'min', target: 5,
      n: function (m) { return num(m.meetings_scheduled); }, d: function (m) { return num(m.replied); } },
    { key: 'no_show',      label: 'No-show rate',      hint: 'no shows / agendadas',        type: 'max', target: 25,
      n: function (m) { return num(m.no_shows); },          d: function (m) { return num(m.meetings_scheduled); } },
    { key: 'disqualified', label: 'Disqualified rate', hint: 'descalificadas / agendadas',  type: 'max', target: 20,
      n: function (m) { return num(m.disqualified); },      d: function (m) { return num(m.meetings_scheduled); } },
    { key: 'follow_up',    label: 'Follow-up rate',    hint: 'pendientes / tomadas',        type: 'max', target: 20,
      n: function (m) { return num(m.follow_ups_pending); }, d: function (m) { return num(m.meetings_held); } },
  ];

  // ── Module state ───────────────────────────────────────────────────────
  var state = {
    built: false,
    shell: null,
    body: null,
    view: 'grid',
    clients: [],
    loading: false,
    error: null,
    current: null,          // client row being viewed
    materials: [],
    photoUrl: null,         // signed url of current client photo
    gridPhotoUrls: {},      // path -> signed url
    linkLogos: {},          // link id -> { src, site } (empresas vinculadas)
    linkLogosKey: '',       // ids vinculados ya consultados
    saveTimer: null,
    pendingPatch: null,
    saveSeq: 0,
  };

  function sb() { return window.supabaseClient; }
  function esc(s) { return window.escHtml ? window.escHtml(s) : String(s == null ? '' : s); }
  function su(u) { return window.safeUrl ? window.safeUrl(u) : '#'; }
  function toast(msg, type) {
    if (window.uiHelpers && window.uiHelpers.toast) window.uiHelpers.toast(msg, type || 'info');
  }

  // ── Data layer ─────────────────────────────────────────────────────────

  async function fetchClients() {
    var res = await sb().from('clients')
      .select('id,name,photo_path,status,country,start_date,created_at,website')
      .order('created_at', { ascending: false });
    if (res.error) throw res.error;
    return res.data || [];
  }

  async function fetchClient(id) {
    var res = await sb().from('clients').select('*').eq('id', id).maybeSingle();
    if (res.error) throw res.error;
    return res.data;
  }

  async function createClient(name) {
    var res = await sb().from('clients')
      .insert({ name: name })
      .select().single();
    if (res.error) throw res.error;
    return res.data;
  }

  async function patchClient(id, patch) {
    var res = await sb().from('clients').update(patch).eq('id', id).select().single();
    if (res.error) throw res.error;
    return res.data;
  }

  async function removeClient(id) {
    var res = await sb().from('clients').delete().eq('id', id);
    if (res.error) throw res.error;
  }

  async function fetchMaterials(clientId) {
    var res = await sb().from('client_materials')
      .select('*').eq('client_id', clientId)
      .order('created_at', { ascending: false });
    if (res.error) throw res.error;
    return res.data || [];
  }

  async function signPath(path, seconds) {
    if (!path) return null;
    var res = await sb().storage.from(BUCKET).createSignedUrl(path, seconds || 3600);
    if (res.error) return null;
    return res.data && res.data.signedUrl;
  }

  async function signPaths(paths) {
    if (!paths.length) return {};
    var res = await sb().storage.from(BUCKET).createSignedUrls(paths, 3600);
    var out = {};
    if (!res.error && res.data) {
      res.data.forEach(function (r) { if (r.signedUrl && r.path) out[r.path] = r.signedUrl; });
    }
    return out;
  }

  function fileExt(name) {
    var m = /\.([A-Za-z0-9]{1,8})$/.exec(name || '');
    return m ? m[1].toLowerCase() : 'bin';
  }

  async function uploadPhoto(client, file) {
    var path = client.id + '/photo-' + Date.now() + '.' + fileExt(file.name);
    var up = await sb().storage.from(BUCKET).upload(path, file, { upsert: false });
    if (up.error) throw up.error;
    var old = client.photo_path;
    await patchClient(client.id, { photo_path: path });
    client.photo_path = path;
    if (old) sb().storage.from(BUCKET).remove([old]).catch(function () {});
    return path;
  }

  async function uploadMaterial(client, file) {
    var safeName = String(file.name || 'documento.pdf').replace(/[^\w.\-() ]+/g, '_').slice(0, 120);
    var path = client.id + '/material-' + Date.now() + '-' + safeName;
    var up = await sb().storage.from(BUCKET).upload(path, file, { upsert: false });
    if (up.error) throw up.error;
    var res = await sb().from('client_materials').insert({
      client_id: client.id,
      uploaded_by: window.currentUser.id,
      file_name: file.name,
      file_path: path,
      file_size: file.size,
      source: 'team',
    }).select().single();
    if (res.error) throw res.error;
    return res.data;
  }

  async function deleteMaterial(mat) {
    var res = await sb().from('client_materials').delete().eq('id', mat.id);
    if (res.error) throw res.error;
    sb().storage.from(BUCKET).remove([mat.file_path]).catch(function () {});
  }

  // ── Ratios ─────────────────────────────────────────────────────────────

  function num(v) { var n = parseInt(v, 10); return isNaN(n) || n < 0 ? 0 : n; }

  function rawPct(numr, den) {
    if (!den) return null;
    return Math.round((numr / den) * 1000) / 10;
  }

  function fmtPct(raw) {
    return raw == null ? '—' : (raw.toFixed(1).replace(/\.0$/, '') + '%');
  }

  // status: 'ok' (cumple el umbral) / 'bad' (por debajo) / 'na' (sin dato).
  // pct: qué tan lejos está del umbral, 0..1, para el degradado de color.
  function ratioStatus(raw, type, target) {
    if (raw == null) return { status: 'na', pct: 0 };
    var good = type === 'min' ? raw >= target : raw <= target;
    var dist = target > 0 ? Math.abs((type === 'min' ? raw - target : target - raw)) / target : 0;
    return { status: good ? 'ok' : 'bad', pct: Math.max(0, Math.min(1, dist)) };
  }

  function targetLabel(t) {
    return (t.type === 'min' ? '≥ ' : '≤ ') + t.target + '%';
  }

  function computeRatios(m) {
    m = m || {};
    return THRESHOLDS.map(function (t) {
      var raw = rawPct(t.n(m), t.d(m));
      var st = ratioStatus(raw, t.type, t.target);
      return {
        key: t.key, label: t.label, hint: t.hint, val: fmtPct(raw), raw: raw,
        type: t.type, target: t.target, status: st.status, pct: st.pct,
      };
    });
  }

  function portalLink(client) {
    var base = location.origin + location.pathname.replace(/[^/]*$/, '');
    return base + 'client.html?token=' + client.share_token;
  }

  function statusMeta(v) {
    for (var i = 0; i < STATUS_OPTS.length; i++) if (STATUS_OPTS[i].v === v) return STATUS_OPTS[i];
    return STATUS_OPTS[0];
  }

  function fmtDate(d) {
    if (!d) return '—';
    try {
      return new Date(d + 'T00:00:00').toLocaleDateString((window.i18n ? i18n.locale() : 'es-MX'), { day: 'numeric', month: 'short', year: 'numeric' });
    } catch (e) { return d; }
  }

  function initials(name) {
    return String(name || '?').trim().split(/\s+/).slice(0, 2).map(function (w) { return w[0] || ''; }).join('').toUpperCase();
  }

  // ── Logos de las tarjetas ─────────────────────────────────────────────
  // Sin servicios de terceros: el logo subido (cliente o marca de la empresa
  // vinculada) o, si no hay, el ícono que publica el propio sitio web
  // (apple-touch-icon). Si el sitio no lo tiene, quedan las iniciales.
  function siteHost(url) {
    var raw = String(url || '').trim();
    if (!raw) return '';
    try {
      var u = new URL(/^https?:\/\//i.test(raw) ? raw : 'https://' + raw);
      var h = u.hostname.toLowerCase();
      return /^[a-z0-9.-]+\.[a-z]{2,}$/.test(h) ? h : '';
    } catch (e) { return ''; }
  }

  function photoHtml(name, src, site) {
    if (src) return '<img class="cl-logo" src="' + esc(src) + '" alt="">';
    var host = siteHost(site);
    if (host) {
      return '<img class="cl-logo" data-site-icon="1" src="' + esc('https://' + host + '/apple-touch-icon.png') +
        '" alt="" referrerpolicy="no-referrer" data-initials="' + esc(initials(name)) + '">';
    }
    return '<div class="cl-avatar">' + esc(initials(name)) + '</div>';
  }

  // Un ícono que no existe o es diminuto vuelve a las iniciales.
  function wireSiteIcons(root) {
    root.querySelectorAll('img[data-site-icon]').forEach(function (img) {
      function fallback() {
        var box = img.parentNode;
        if (!box) return;
        box.classList.remove('cl-card-photo-logo');
        box.innerHTML = '<div class="cl-avatar">' + esc(img.getAttribute('data-initials') || '?') + '</div>';
      }
      img.addEventListener('error', fallback, { once: true });
      img.addEventListener('load', function () { if (img.naturalWidth < 48) fallback(); }, { once: true });
      if (img.complete && img.naturalWidth < 48) fallback();
    });
  }

  async function loadLinkLogos(linked) {
    var ids = linked.filter(function (l) { return l.status === 'active' || l.status === 'pending'; })
      .map(function (l) { return l.id; }).sort().join(',');
    if (ids === state.linkLogosKey) return false;
    state.linkLogosKey = ids;
    var out = {};
    if (ids) {
      var r = await sb().rpc('agency_linked_logos');
      var rows = r.error ? [] : (r.data || []);
      var paths = [];
      rows.forEach(function (x) {
        if (x.agency_logo_path) paths.push(x.agency_logo_path);
        if (x.brand_logo_path) paths.push(x.brand_logo_path);
      });
      var urls = {};
      if (paths.length) {
        var su = await sb().storage.from('brand-assets').createSignedUrls(paths, 3600);
        if (!su.error && su.data) su.data.forEach(function (u) { if (u.signedUrl && u.path) urls[u.path] = u.signedUrl; });
      }
      rows.forEach(function (x) {
        out[x.id] = {
          // El logo que subió la agencia manda: lo eligió para esta tarjeta.
          src: urls[x.agency_logo_path] || urls[x.brand_logo_path] || null,
          site: x.website || '',
          own: !!x.agency_logo_path,
          ownPath: x.agency_logo_path || null,
        };
      });
    }
    state.linkLogos = out;
    return true;
  }

  async function uploadLinkLogo(linkId, file, btn) {
    if (!/^image\/(png|jpeg|webp)$/.test(file.type)) { toast('Usa una imagen PNG, JPG o WebP.', 'error'); return; }
    if (file.size > 2 * 1024 * 1024) { toast('La imagen pesa más de 2 MB.', 'error'); return; }
    var label = btn.textContent;
    btn.disabled = true; btn.textContent = 'Subiendo…';
    try {
      var path = window.currentUser.id + '/linked-' + linkId + '-' + Date.now() + '.' + fileExt(file.name);
      var up = await sb().storage.from('brand-assets').upload(path, file, { upsert: false, contentType: file.type });
      if (up.error) throw up.error;
      var old = (state.linkLogos[linkId] || {}).ownPath;
      var r = await sb().rpc('agency_link_set_logo', { p_id: linkId, p_path: path });
      if (r.error) {
        sb().storage.from('brand-assets').remove([path]).catch(function () {});
        throw r.error;
      }
      if (old) sb().storage.from('brand-assets').remove([old]).catch(function () {});
      state.linkLogosKey = '';
      await loadLinkLogos((agencyData().linked || []));
      toast('Logo actualizado', 'success');
      renderGrid();
    } catch (e) {
      btn.disabled = false; btn.textContent = label;
      toast('No se pudo subir el logo: ' + (e.message || e), 'error');
    }
  }

  // Marca de tiempo completa (la usa el aviso de "el cliente editó su portal").
  function fmtDateTime(ts) {
    if (!ts) return '';
    try {
      return new Date(ts).toLocaleString((window.i18n ? i18n.locale() : 'es-MX'), { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' });
    } catch (e) { return String(ts); }
  }

  // ── Styles ─────────────────────────────────────────────────────────────

  function injectStyles() {
    if (document.getElementById('clients-css')) return;
    var css = document.createElement('style');
    css.id = 'clients-css';
    css.textContent = [
      '#clients-shell{display:flex;flex-direction:column;gap:20px;min-width:0;padding:0 24px 32px}',
      // Toolbar de la vista de detalle (← Clients, guardar, portal, borrar).
      // El título "Clientes" vive ahora en el topbar estático de index.html.
      '.cl-head{display:flex;align-items:center;justify-content:space-between;gap:12px;flex-wrap:wrap}',
      '.cl-grid{display:grid;grid-template-columns:repeat(auto-fill,minmax(210px,1fr));gap:14px}',
      '.cl-card{background:var(--surface);border:1px solid var(--hair-3);border-radius:var(--r-lg);overflow:hidden;cursor:pointer;transition:box-shadow .15s,transform .15s;box-shadow:var(--shadow-1)}',
      '.cl-card:hover{box-shadow:var(--shadow-2);transform:translateY(-2px)}',
      '.cl-card-photo{height:120px;background:var(--surface2);display:flex;align-items:center;justify-content:center;overflow:hidden}',
      '.cl-card-photo img{width:100%;height:100%;object-fit:contain;padding:14px 16px;box-sizing:border-box}',
      '.cl-card-photo-logo{background:#fff}',
      '.cl-avatar{width:52px;height:52px;border-radius:50%;background:var(--accent-soft);color:var(--accent-ink);display:flex;align-items:center;justify-content:center;font-weight:800;font-size:18px}',
      '.cl-card-body{padding:12px 14px;display:flex;flex-direction:column;gap:6px}',
      '.cl-card-enter{align-self:flex-start;margin-top:4px;border:1px solid var(--hair-3);background:transparent;color:var(--accent);border-radius:999px;padding:4px 10px;font:inherit;font-size:12px;font-weight:600;cursor:pointer}',
      '.cl-card-enter:hover{background:var(--surface2)}',
      '.cl-card-acts{display:flex;flex-wrap:wrap;gap:6px;margin-top:4px}',
      '.cl-card-acts .cl-card-enter{margin-top:0}',
      '.cl-card-sec{border:1px solid var(--hair-3);background:transparent;color:var(--ink-2);border-radius:999px;padding:4px 10px;font:inherit;font-size:12px;font-weight:600;cursor:pointer}',
      '.cl-card-sec:hover{background:var(--surface2)}',
      '.cl-card-sec[disabled]{opacity:.6;cursor:default}',
      '.cl-card-del{color:var(--red)}',
      '.cl-card-credit{font-size:11.5px;color:var(--ink-3);display:flex;flex-wrap:wrap;gap:4px 10px;align-items:center}',
      '.cl-card-linked{cursor:default}',
      '.cl-card-linked:hover{transform:none}',
      '.cl-card-sel{outline:2px solid var(--accent);outline-offset:-2px}',
      '.cl-card-enter[disabled]{opacity:.6;cursor:default}',
      '.cl-card-name{font-weight:700;font-size:14px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}',
      '.cl-card-meta{font-size:12px;color:var(--ink-3);display:flex;align-items:center;gap:8px;flex-wrap:wrap}',
      '.cl-chip{display:inline-flex;align-items:center;gap:5px;padding:2px 9px;border-radius:999px;font-size:11px;font-weight:700}',
      '.cl-st-green{background:var(--green-soft);color:var(--green)}',
      '.cl-st-amber{background:var(--amber-soft);color:var(--amber)}',
      '.cl-st-gray{background:var(--surface3);color:var(--ink-3)}',
      '.cl-st-blue{background:var(--accent-soft);color:var(--accent-ink)}',
      '.cl-st-red{background:var(--red-soft);color:var(--red)}',
      '.cl-new-card{display:flex;flex-direction:column;align-items:center;justify-content:center;gap:8px;min-height:186px;border:1.5px dashed var(--hair-3);border-radius:var(--r-lg);color:var(--ink-3);cursor:pointer;font-size:13px;font-weight:600;background:transparent;transition:border-color .15s,color .15s}',
      '.cl-new-card:hover{border-color:var(--accent);color:var(--accent-ink)}',
      '.cl-detail{display:flex;flex-direction:column;gap:18px;min-width:0}',
      '.cl-det-head{display:flex;align-items:flex-start;gap:16px;flex-wrap:wrap}',
      '.cl-det-photo{position:relative;width:84px;height:84px;border-radius:var(--r-lg);overflow:hidden;background:var(--surface2);flex:none;display:flex;align-items:center;justify-content:center;cursor:pointer;border:1px solid var(--hair-3)}',
      '.cl-det-photo img{width:100%;height:100%;object-fit:cover}',
      '.cl-det-photo .cl-photo-hint{position:absolute;inset:auto 0 0 0;background:rgba(10,10,15,.55);color:#fff;font-size:10px;text-align:center;padding:3px 0;opacity:0;transition:opacity .15s}',
      '.cl-det-photo:hover .cl-photo-hint{opacity:1}',
      '.cl-name-input{font-size:22px;font-weight:800;letter-spacing:-.02em;border:none;background:transparent;color:var(--ink);width:100%;min-width:200px;padding:2px 4px;border-radius:6px}',
      '.cl-name-input:hover,.cl-name-input:focus{background:var(--surface2);outline:none}',
      '.cl-sections{display:grid;grid-template-columns:repeat(auto-fit,minmax(320px,1fr));gap:16px;align-items:start}',
      '.cl-sec{background:var(--surface);border:1px solid var(--hair);border-radius:var(--r-lg);padding:16px 18px;box-shadow:var(--shadow-1);display:flex;flex-direction:column;gap:12px;min-width:0}',
      '.cl-sec.cl-span2{grid-column:1/-1}',
      '.cl-sec-title{font-size:13px;font-weight:800;letter-spacing:.01em;display:flex;align-items:center;justify-content:space-between;gap:8px}',
      '.cl-field{display:flex;flex-direction:column;gap:5px;min-width:0}',
      '.cl-lbl{font-size:11px;font-weight:700;color:var(--ink-3);text-transform:uppercase;letter-spacing:.05em}',
      '.cl-inp,.cl-sel,.cl-ta{width:100%;background:var(--surface2);border:1px solid var(--hair);border-radius:var(--r-sm);padding:8px 10px;font-size:13px;color:var(--ink);font-family:inherit}',
      '.cl-inp:focus,.cl-sel:focus,.cl-ta:focus{outline:none;border-color:var(--accent);background:var(--surface)}',
      '.cl-ta{min-height:88px;resize:vertical;line-height:1.5}',
      '.cl-row2{display:grid;grid-template-columns:1fr 1fr;gap:10px}',
      '.cl-linkrow{display:flex;gap:8px;align-items:center}',
      '.cl-linkrow .cl-inp{flex:1}',
      '.cl-open-a{flex:none;font-size:12px;font-weight:700;color:var(--accent-ink);text-decoration:none;padding:7px 10px;border:1px solid var(--hair-3);border-radius:var(--r-sm);background:var(--surface)}',
      '.cl-open-a:hover{background:var(--accent-soft-2)}',
      '.cl-metrics{display:grid;grid-template-columns:repeat(auto-fill,minmax(150px,1fr));gap:10px}',
      '.cl-metric{background:var(--surface2);border:1px solid var(--hair);border-radius:var(--r);padding:10px 12px;display:flex;flex-direction:column;gap:4px}',
      '.cl-metric input{border:none;background:transparent;font-size:20px;font-weight:800;color:var(--ink);width:100%;padding:0;font-family:inherit}',
      '.cl-metric input:focus{outline:none}',
      '.cl-metric-lbl{font-size:10.5px;font-weight:700;color:var(--ink-3);text-transform:uppercase;letter-spacing:.04em}',
      '.cl-ratios{display:flex;gap:8px;flex-wrap:wrap}',
      '.cl-ratio{background:var(--accent-soft-2);border:1px solid var(--hair);border-radius:var(--r);padding:8px 12px;display:flex;flex-direction:column;gap:2px;min-width:110px}',
      '.cl-ratio b{font-size:16px;font-weight:800;color:var(--accent-ink)}',
      '.cl-ratio span{font-size:10.5px;color:var(--ink-3);font-weight:600}',
      '.cl-thr-grid{display:grid;grid-template-columns:repeat(auto-fill,minmax(190px,1fr));gap:10px}',
      '.cl-thr{border:1px solid var(--hair);border-radius:var(--r);padding:10px 12px;display:flex;flex-direction:column;gap:5px;min-width:0;transition:background .2s,border-color .2s}',
      '.cl-thr-top{display:flex;align-items:center;justify-content:space-between;gap:8px}',
      '.cl-thr-lbl{font-size:11.5px;font-weight:700;color:var(--ink-2)}',
      '.cl-thr-badge{font-size:9.5px;font-weight:800;padding:1px 7px;border-radius:999px;letter-spacing:.03em;color:#fff;flex:none}',
      '.cl-thr-val{font-size:17px;font-weight:800;color:var(--ink)}',
      '.cl-thr-target{font-size:10.5px;color:var(--ink-3);font-weight:600}',
      '.cl-thr-strategy{margin-top:4px;display:flex;flex-direction:column;gap:4px}',
      '.cl-thr-strategy label{font-size:9.5px;font-weight:800;color:var(--red);text-transform:uppercase;letter-spacing:.04em}',
      '.cl-thr-strategy textarea{width:100%;min-height:64px;resize:vertical;background:var(--surface);border:1px solid var(--hair-3);border-radius:var(--r-sm);padding:6px 8px;font-size:12px;line-height:1.4;font-family:inherit;color:var(--ink)}',
      '.cl-thr-strategy textarea:focus{outline:none;border-color:var(--accent)}',
      '.cl-countries{display:flex;flex-wrap:wrap;gap:6px}',
      '.cl-cty{display:inline-flex;align-items:center;gap:6px;padding:5px 10px;border-radius:999px;border:1px solid var(--hair-3);background:var(--surface);font-size:12px;font-weight:600;cursor:pointer;color:var(--ink-2);font-family:inherit}',
      '.cl-cty.on{background:var(--accent-soft);border-color:var(--accent);color:var(--accent-ink)}',
      '.cl-mats{display:flex;flex-direction:column;gap:8px}',
      '.cl-mat{display:flex;align-items:center;gap:10px;padding:9px 12px;border:1px solid var(--hair);border-radius:var(--r);background:var(--surface2);font-size:13px}',
      '.cl-mat .nm{flex:1;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;font-weight:600}',
      '.cl-mat .sz{font-size:11px;color:var(--ink-4);flex:none}',
      '.cl-mat a{color:var(--accent-ink);font-weight:700;font-size:12px;text-decoration:none;flex:none}',
      '.cl-mat button{border:none;background:transparent;color:var(--red);cursor:pointer;font-size:12px;font-weight:700;flex:none;font-family:inherit}',
      '.cl-save-ind{font-size:12px;color:var(--ink-3);font-weight:600;min-width:90px;text-align:right}',
      '.cl-save-ind.ok{color:var(--green)}',
      '.cl-empty{padding:40px;text-align:center;color:var(--ink-3);font-size:13px;border:1.5px dashed var(--hair-3);border-radius:var(--r-lg)}',
      '.cl-portal-tgl{display:inline-flex;align-items:center;gap:6px;font-size:12px;font-weight:600;color:var(--ink-3);cursor:pointer;user-select:none}',
      '.cl-portal-tgl input{accent-color:var(--accent);cursor:pointer;margin:0}',
      '.cl-mat-src{flex:none;padding:2px 7px;border-radius:999px;background:var(--accent-soft);color:var(--accent-ink);font-size:10px;font-weight:700}',
      '.cl-accounts{display:flex;flex-direction:column;gap:12px;margin-top:8px}',
      '.cl-acc-head{display:flex;align-items:flex-end;justify-content:space-between;gap:12px;flex-wrap:wrap}',
      '.cl-acc-title{font-size:15px;font-weight:700;color:var(--ink)}',
      '.cl-acc-sub{font-size:12px;color:var(--ink-3);margin-top:2px}',
      '.cl-acc-search{min-width:240px;padding:8px 11px;border-radius:var(--r-sm);border:1px solid var(--hair-3);background:var(--surface);color:var(--ink);font-size:13px}',
      '.cl-acc-wrap{overflow-x:auto;background:var(--surface);border:1px solid var(--hair-3);border-radius:var(--r-lg)}',
      '.cl-acc-table{width:100%;border-collapse:collapse;font-size:12.5px}',
      '.cl-acc-table th{text-align:left;font-weight:600;color:var(--ink-3);padding:10px 12px;border-bottom:1px solid var(--hair-3);white-space:nowrap}',
      '.cl-acc-table td{padding:9px 12px;border-bottom:1px solid var(--hair-3);color:var(--ink-2);white-space:nowrap}',
      '.cl-acc-table tr:last-child td{border-bottom:none}',
      '.cl-acc-email{color:var(--ink)!important;font-weight:600}',
      '.cl-acc-num{font-family:var(--font-mono);text-align:right}',
      '.cl-acc-none{text-align:center;color:var(--ink-3)!important;padding:18px!important}',
      '@media (max-width:760px){.cl-sections{grid-template-columns:1fr}.cl-row2{grid-template-columns:1fr}}',
    ].join('\n');
    document.head.appendChild(css);
  }

  // ── Shell ──────────────────────────────────────────────────────────────

  function ensureBuilt() {
    if (state.built) return;
    var shell = document.getElementById('clients-shell');
    if (!shell) return;
    injectStyles();
    state.shell = shell;
    shell.innerHTML = '<div id="clients-body"></div>';
    state.body = shell.querySelector('#clients-body');
    state.built = true;
  }

  // Título vive en el <div class="topbar"> estático de index.html (cabecera
  // única, igual que Intelligence Hub y Contexto); solo el subtítulo y las
  // acciones cambian según la vista (grid vs. dashboard de un cliente).
  var DEFAULT_SUB = 'Gestiona tus clientes: status, materiales y métricas de CRM.';
  // Clientes tiene pestañas (js/clients-hub.js): la cabecera solo es de este
  // módulo mientras «Mis clientes» está a la vista.
  function mineVisible() {
    var pane = document.getElementById('clients-pane-mine');
    return !pane || !pane.hidden;
  }
  // El bloque de créditos/consumo de la agencia va debajo de la cuadrícula,
  // no dentro del dashboard de un cliente.
  function toggleAgencyBlock(on) {
    var el = document.getElementById('agency-spaces-shell');
    if (el) el.hidden = !on;
  }
  var lastSub = null;
  function setTopbarSub(text) {
    lastSub = text || DEFAULT_SUB;
    if (!mineVisible()) return;
    var el = document.getElementById('clients-topbar-sub');
    if (el) el.textContent = lastSub;
  }
  // Las acciones se escriben siempre; js/clients-hub.js las oculta en las
  // otras pestañas.
  function setTopbarActions(html) {
    var el = document.getElementById('clients-topbar-actions');
    if (el) el.innerHTML = html || '';
    return el;
  }

  // ── Grid view ──────────────────────────────────────────────────────────

  async function showGrid() {
    state.view = 'grid';
    state.current = null;
    toggleAgencyBlock(true);
    renderGridSkeleton();
    try {
      state.clients = await fetchClients();
      var paths = state.clients.map(function (c) { return c.photo_path; }).filter(Boolean);
      state.gridPhotoUrls = await signPaths(paths);
      renderGrid();
      loadLinkLogos(agencyData().linked || []).then(function (changed) {
        if (changed && state.view === 'grid') renderGrid();
      }).catch(function () { /* sin logos: quedan las iniciales */ });
    } catch (e) {
      state.body.innerHTML = '<div class="cl-empty">⚠ No se pudieron cargar los clientes: ' + esc(e.message || e) + '</div>';
    }
  }

  function renderGridSkeleton() {
    setTopbarSub('Cargando clientes…');
    setTopbarActions('');
    state.body.innerHTML = '';
  }

  // Una sola lista (2026-12-04, pedido del dueño): cada tarjeta trae el saldo
  // de su espacio y abre sus créditos, y las empresas vinculadas por correo
  // (js/agency.js) son tarjetas de la misma cuadrícula. Los datos de agencia
  // llegan después (evento predictable:agency-data) y la cuadrícula se repinta.
  function agencyData() {
    return (window.Agency && window.Agency.data) ? window.Agency.data() : { access: {}, spaces: [], linked: [] };
  }
  function fmtN(n) { return Number(n || 0).toLocaleString((window.i18n ? i18n.locale() : 'es-MX')); }

  function creditLine(c, ag) {
    var w = (ag.spaces || []).find(function (x) { return x.client_id === c.id; });
    if (!w) return ag.access && ag.access.can_open && ag.loaded ? '<div class="cl-card-credit">Sin espacio todavía</div>' : '';
    var low = !w.unlimited && w.low_balance_alert != null && Number(w.balance) <= Number(w.low_balance_alert);
    var capped = w.monthly_cap != null && Number(w.spent_this_month) >= Number(w.monthly_cap);
    return '<div class="cl-card-credit">' +
      '<span>' + esc(w.unlimited ? 'Créditos ilimitados' : fmtN(w.balance) + ' créditos') + '</span>' +
      '<span>' + esc('Este mes: ' + fmtN(w.spent_this_month) + (w.monthly_cap != null ? ' / ' + fmtN(w.monthly_cap) : '')) + '</span>' +
      (low ? '<span class="cl-chip cl-st-amber">Saldo bajo</span>' : '') +
      (capped ? '<span class="cl-chip cl-st-red">Llegó al tope</span>' : '') +
    '</div>';
  }

  // Saldo de la cuenta propia de una empresa vinculada (solo activas).
  function linkedCreditLine(l) {
    if (l.status !== 'active') return '';
    if (l.unlimited) return '<div class="cl-card-credit"><span>Créditos ilimitados</span></div>';
    if (l.balance == null) return '';
    var low = Number(l.balance) < 100;
    return '<div class="cl-card-credit"><span>' + esc(fmtN(l.balance) + ' créditos') + '</span>' +
      (Number(l.plan_balance) > 0 ? '<span>' + esc(fmtN(l.plan_balance) + ' del plan') + '</span>' : '') +
      (low ? '<span class="cl-chip cl-st-amber">Saldo bajo</span>' : '') + '</div>';
  }
  // Sumar créditos a una cuenta = solo el equipo de predictable.ai (el
  // servidor lo revalida en platform_grant_credits).
  function isTeamUser() {
    var u = window.currentUser;
    var acc = agencyData().access || {};
    return !!(u && /@vanarsi\.com$/i.test(u.email || '') && !acc.inside_workspace && window.PlatformAccounts && window.PlatformAccounts.openGrant);
  }

  var LINK_LABEL = { pending: ['Invitación pendiente', 'cl-st-amber'], active: ['Cuenta vinculada', 'cl-st-green'], declined: ['Rechazó la invitación', 'cl-st-gray'] };
  function linkedCard(l) {
    var st = LINK_LABEL[l.status] || [l.status, 'cl-st-gray'];
    var name = l.member_name || l.label || l.invited_email;
    var logo = state.linkLogos[l.id] || {};
    var acts = '';
    if (l.status === 'active') acts += '<button type="button" class="cl-card-enter" data-link-enter="' + esc(l.id) + '">Entrar a su cuenta →</button>';
    if (l.status === 'active' && l.member_user_id && !l.unlimited && l.balance != null && isTeamUser()) {
      acts += '<button type="button" class="cl-card-sec" data-link-grant="' + esc(l.id) + '" title="Sumar créditos a la cuenta de esta empresa">+ Créditos</button>';
    }
    if (l.status === 'active' || l.status === 'pending') {
      acts += '<button type="button" class="cl-card-sec" data-link-revoke="' + esc(l.id) + '" data-active="' + (l.status === 'active' ? '1' : '') + '">' +
        (l.status === 'active' ? 'Desvincular' : 'Cancelar invitación') + '</button>';
      acts += '<button type="button" class="cl-card-sec" data-link-logo="' + esc(l.id) + '" title="Sube el logo de esta empresa (PNG, JPG o WebP)">' +
        (logo.own ? 'Cambiar logo' : 'Subir logo') + '</button>';
    }
    var hasImg = !!(logo.src || siteHost(logo.site));
    return '<div class="cl-card cl-card-linked">' +
      '<div class="cl-card-photo' + (hasImg ? ' cl-card-photo-logo' : '') + '">' + photoHtml(name, logo.src, logo.site) + '</div>' +
      '<div class="cl-card-body">' +
        '<div class="cl-card-name">' + esc(name) + '</div>' +
        '<div class="cl-card-meta"><span class="cl-chip ' + st[1] + '">' + esc(st[0]) + '</span></div>' +
        '<div class="cl-card-credit"><span>' + esc(l.invited_email || '') + '</span></div>' +
        linkedCreditLine(l) +
        '<div class="cl-card-acts">' + acts + '</div>' +
      '</div></div>';
  }

  function renderGrid() {
    var ag = agencyData();
    var spaceIds = {};
    (ag.spaces || []).forEach(function (w) { spaceIds[w.client_id] = true; });
    var cards = state.clients.map(function (c) {
      var st = statusMeta(c.status);
      var url = c.photo_path ? state.gridPhotoUrls[c.photo_path] : null;
      var hasImg = !!(url || siteHost(c.website));
      return '<div class="cl-card' + (ag.open && ag.open.id === c.id ? ' cl-card-sel' : '') + '" data-id="' + esc(c.id) + '">' +
        '<div class="cl-card-photo' + (hasImg ? ' cl-card-photo-logo' : '') + '">' + photoHtml(c.name, url, c.website) + '</div>' +
        '<div class="cl-card-body">' +
          '<div class="cl-card-name">' + esc(c.name) + '</div>' +
          '<div class="cl-card-meta">' +
            '<span class="cl-chip ' + st.cls + '">' + esc(st.label) + '</span>' +
            (c.country ? '<span>' + esc(c.country) + '</span>' : '') +
          '</div>' +
          creditLine(c, ag) +
          '<div class="cl-card-acts">' +
            '<button type="button" class="cl-card-enter" data-enter="' + esc(c.id) + '" title="Abre el Predictable de este cliente para preparar la reunión">Entrar al espacio →</button>' +
            (spaceIds[c.id] ? '<button type="button" class="cl-card-sec" data-credits="' + esc(c.id) + '">Créditos</button>' : '') +
            '<button type="button" class="cl-card-sec cl-card-del" data-delete="' + esc(c.id) + '">Eliminar</button>' +
          '</div>' +
        '</div></div>';
    }).join('');
    var linked = (ag.linked || []).filter(function (l) { return l.status !== 'declined'; });
    cards += linked.map(linkedCard).join('');
    var canLink = ag.access && ag.access.can_open;

    var nLinked = linked.length;
    setTopbarSub(state.clients.length + ' cliente' + (state.clients.length === 1 ? '' : 's') +
      (nLinked ? ' · ' + nLinked + (nLinked === 1 ? ' cuenta vinculada' : ' cuentas vinculadas') : '') +
      ' · haz click en una tarjeta para abrir su dashboard');
    var actionsEl = setTopbarActions('<button class="btn btn-primary btn-sm" id="cl-new-btn">+ Nuevo cliente</button>');

    state.body.innerHTML =
      '<div class="cl-grid" id="cl-grid">' + cards +
        '<button class="cl-new-card" id="cl-new-card">' +
          '<span style="font-size:22px">＋</span>Agregar cliente</button>' +
        (canLink ? '<button class="cl-new-card" id="cl-link-card" title="Una empresa que ya tiene su propia cuenta de Predictable">' +
          '<span style="font-size:22px">✉</span>Vincular empresa por correo</button>' : '') +
      '</div>' +
      (state.clients.length === 0 && !nLinked
        ? '<div class="cl-empty">Aún no hay clientes. Crea el primero con "+ Nuevo cliente".</div>'
        : '');

    state.body.querySelectorAll('.cl-card[data-id]').forEach(function (el) {
      el.addEventListener('click', function () { openClient(el.getAttribute('data-id')); });
    });
    state.body.querySelectorAll('[data-enter]').forEach(function (btn) {
      btn.addEventListener('click', function (ev) {
        ev.stopPropagation();
        enterWorkspace(btn.getAttribute('data-enter'), btn);
      });
    });
    state.body.querySelectorAll('[data-credits]').forEach(function (btn) {
      btn.addEventListener('click', function (ev) {
        ev.stopPropagation();
        if (window.Agency && window.Agency.openCredits) window.Agency.openCredits(btn.getAttribute('data-credits'));
      });
    });
    state.body.querySelectorAll('[data-delete]').forEach(function (btn) {
      btn.addEventListener('click', function (ev) {
        ev.stopPropagation();
        var id = btn.getAttribute('data-delete');
        var c = state.clients.find(function (x) { return x.id === id; });
        if (c) deleteClient(c, btn);
      });
    });
    wireSiteIcons(state.body);
    state.body.querySelectorAll('[data-link-logo]').forEach(function (btn) {
      btn.addEventListener('click', function () {
        var input = document.createElement('input');
        input.type = 'file';
        input.accept = 'image/png,image/jpeg,image/webp';
        input.addEventListener('change', function () {
          if (input.files && input.files[0]) uploadLinkLogo(btn.getAttribute('data-link-logo'), input.files[0], btn);
        });
        input.click();
      });
    });
    state.body.querySelectorAll('[data-link-enter]').forEach(function (btn) {
      btn.addEventListener('click', function () { window.Agency.enterLinked(btn, btn.getAttribute('data-link-enter')); });
    });
    state.body.querySelectorAll('[data-link-grant]').forEach(function (btn) {
      btn.addEventListener('click', function (ev) {
        ev.stopPropagation();
        var id = btn.getAttribute('data-link-grant');
        var l = (agencyData().linked || []).find(function (x) { return x.id === id; });
        if (!l) return;
        window.PlatformAccounts.openGrant({ user_id: l.member_user_id, name: l.member_name || l.label || l.invited_email, email: l.invited_email, balance: l.balance }, function (res) {
          l.balance = res.balance;
          if (state.view === 'grid') renderGrid();
        });
      });
    });
    state.body.querySelectorAll('[data-link-revoke]').forEach(function (btn) {
      btn.addEventListener('click', function () { window.Agency.revokeLink(btn, btn.getAttribute('data-link-revoke'), btn.getAttribute('data-active') === '1'); });
    });
    var linkCard = state.body.querySelector('#cl-link-card');
    if (linkCard) linkCard.addEventListener('click', function () { if (window.Agency) window.Agency.openInvite(); });
    [actionsEl && actionsEl.querySelector('#cl-new-btn'), state.body.querySelector('#cl-new-card')].forEach(function (btn) {
      if (btn) btn.addEventListener('click', onNewClient);
    });
  }

  document.addEventListener('predictable:agency-data', function () {
    if (!(state.view === 'grid' && state.body && state.clients)) return;
    renderGrid();
    loadLinkLogos(agencyData().linked || []).then(function (changed) {
      if (changed && state.view === 'grid') renderGrid();
    }).catch(function () { /* sin logos: quedan las iniciales */ });
  });

  // Borra el cliente (tarjeta o ficha). La fila de su espacio cae en cascada
  // (se pierde el acceso) y el saldo vuelve a la cuenta que lo creó (trigger).
  async function deleteClient(c, btn) {
    var hasSpace = (agencyData().spaces || []).some(function (w) { return w.client_id === c.id; });
    var msg = '¿Eliminar a "' + c.name + '"? Se borrará su dashboard, materiales y accesos' +
      (hasSpace ? ', y ya no podrás entrar a su espacio. Su saldo de créditos vuelve a tu cuenta' : '') +
      '. Esta acción no se puede deshacer.';
    if (!confirm(msg)) return;
    if (btn) btn.disabled = true;
    try {
      await removeClient(c.id);
      toast('Cliente eliminado', 'success');
      showGrid();
      if (hasSpace && window.Agency && window.Agency.show) window.Agency.show();
    } catch (e) {
      if (btn) btn.disabled = false;
      toast('No se pudo eliminar: ' + (e.message || e), 'error');
    }
  }

  // ── Entrar al espacio del cliente (js/workspace.js) ───────────────────

  async function enterWorkspace(clientId, btn, website) {
    if (!window.Workspace) { toast('Todavía se está cargando. Intenta de nuevo en un segundo.', 'error'); return; }
    var label = btn ? btn.textContent : '';
    if (btn) { btn.disabled = true; btn.textContent = 'Abriendo espacio…'; }
    try {
      try {
        await window.Workspace.enter(clientId, { website: website || undefined });
      } catch (e) {
        if (e.code !== 'website_required') throw e;
        var url = prompt('¿Cuál es el sitio web del cliente? (ej. https://empresa.com)\nDe ahí sale su contexto, su Intelligence Hub y su Radar.');
        if (!url || !url.trim()) throw null;
        await window.Workspace.enter(clientId, { website: url.trim() });
      }
      // enter() recarga la app como el cliente.
    } catch (e) {
      if (btn) { btn.disabled = false; btn.textContent = label; }
      if (e) toast('No se pudo entrar al espacio: ' + (e.message || e), 'error');
    }
  }

  async function onNewClient() {
    var name = prompt('Nombre del cliente:');
    if (!name || !name.trim()) return;
    try {
      var row = await createClient(name.trim());
      toast('Cliente creado', 'success');
      openClient(row.id);
    } catch (e) {
      toast('No se pudo crear el cliente: ' + (e.message || e), 'error');
    }
  }

  // ── Detail (dashboard) view ────────────────────────────────────────────

  async function openClient(id) {
    state.view = 'detail';
    toggleAgencyBlock(false);
    setTopbarSub('Cargando dashboard…');
    setTopbarActions('');
    state.body.innerHTML = '';
    try {
      var rows = await Promise.all([fetchClient(id), fetchMaterials(id)]);
      state.current = rows[0];
      state.materials = rows[1];
      if (!state.current) throw new Error('Cliente no encontrado');
      state.photoUrl = state.current.photo_path ? await signPath(state.current.photo_path) : null;
      renderDetail();
    } catch (e) {
      state.body.innerHTML = '<div class="cl-empty">⚠ ' + esc(e.message || e) +
        ' <div style="margin-top:12px"><button class="btn btn-ghost btn-sm" id="cl-back-err">← Volver</button></div></div>';
      var b = state.body.querySelector('#cl-back-err');
      if (b) b.addEventListener('click', showGrid);
    }
  }

  // Autosave: acumula un patch y lo envía con debounce.
  function queueSave(patch) {
    var c = state.current;
    if (!c) return;
    state.pendingPatch = Object.assign(state.pendingPatch || {}, patch);
    setSaveInd('Guardando…', false);
    if (state.saveTimer) clearTimeout(state.saveTimer);
    state.saveTimer = setTimeout(flushSave, 700);
  }

  async function flushSave() {
    var c = state.current, patch = state.pendingPatch;
    state.pendingPatch = null;
    if (!c || !patch) return;
    var seq = ++state.saveSeq;
    try {
      var updated = await patchClient(c.id, patch);
      if (state.current && state.current.id === updated.id) {
        Object.assign(state.current, updated);
      }
      if (seq === state.saveSeq) setSaveInd('Guardado ✓', true);
    } catch (e) {
      setSaveInd('Error al guardar', false);
      toast('No se pudo guardar: ' + (e.message || e), 'error');
    }
  }

  function setSaveInd(txt, ok) {
    var el = document.getElementById('cl-save-ind');
    if (el) { el.textContent = txt; el.classList.toggle('ok', !!ok); }
  }

  function renderDetail() {
    var c = state.current;
    var m = c.crm_metrics || {};
    var st = statusMeta(c.status);
    setTopbarSub(DEFAULT_SUB);

    var statusSel = '<select class="cl-sel" id="cl-status" style="width:auto;font-weight:700">' +
      STATUS_OPTS.map(function (o) {
        return '<option value="' + o.v + '"' + (c.status === o.v ? ' selected' : '') + '>' + o.label + '</option>';
      }).join('') + '</select>';

    var metaSel = '<select class="cl-sel" id="cl-meta"><option value="">— Selecciona la meta —</option>' +
      META_OPTS.map(function (o) {
        return '<option value="' + esc(o) + '"' + (c.meta === o ? ' selected' : '') + '>' + esc(o) + '</option>';
      }).join('') +
      (c.meta && META_OPTS.indexOf(c.meta) === -1
        ? '<option value="' + esc(c.meta) + '" selected>' + esc(c.meta) + '</option>' : '') +
      '</select>';

    var liSel = '<select class="cl-sel" id="cl-linkedin"><option value="">— Selecciona —</option>' +
      LINKEDIN_OPTS.map(function (o) {
        return '<option value="' + o.v + '"' + (c.linkedin_status === o.v ? ' selected' : '') + '>' + o.label + '</option>';
      }).join('') + '</select>';

    var countryDatalist = '<datalist id="cl-country-list">' +
      LATAM.map(function (x) { return '<option value="' + esc(x.name) + '">'; }).join('') +
      '<option value="España"><option value="Estados Unidos">' +
      '</datalist>';

    var linkRows = LINK_FIELDS.map(function (f) {
      var v = c[f.k] || '';
      return '<div class="cl-field"><span class="cl-lbl">' + f.label + '</span>' +
        '<div class="cl-linkrow">' +
          '<input class="cl-inp" data-field="' + f.k + '" type="url" placeholder="https://…" value="' + esc(v) + '">' +
          '<a class="cl-open-a" data-open="' + f.k + '" href="' + esc(su(v)) + '" target="_blank" rel="noopener"' + (v ? '' : ' style="display:none"') + '>Abrir ↗</a>' +
        '</div></div>';
    }).join('');

    var metricCells = METRIC_FIELDS.map(function (f) {
      var v = m[f.k];
      return '<div class="cl-metric"><span class="cl-metric-lbl">' + f.label + '</span>' +
        '<input type="number" min="0" step="1" data-metric="' + f.k + '" value="' + (v == null ? '' : esc(v)) + '" placeholder="0"></div>';
    }).join('');

    var countryChips = LATAM.map(function (x) {
      var on = (c.target_countries || []).indexOf(x.name) !== -1;
      return '<button type="button" class="cl-cty' + (on ? ' on' : '') + '" data-cty="' + esc(x.name) + '">' +
        x.flag + ' ' + esc(x.name) + '</button>';
    }).join('');

    state.body.innerHTML =
      '<div class="cl-detail">' +
        '<div class="cl-head">' +
          '<button class="btn btn-ghost btn-sm" id="cl-back">← Clients</button>' +
          '<div style="display:flex;align-items:center;gap:10px">' +
            '<span class="cl-save-ind" id="cl-save-ind"></span>' +
            '<label class="cl-portal-tgl" title="Si lo apagas, el link del portal sigue funcionando pero queda en solo lectura.">' +
              '<input type="checkbox" id="cl-portal-edit"' + (c.portal_can_edit === false ? '' : ' checked') + '>Portal editable</label>' +
            '<button class="btn btn-ghost btn-sm" id="cl-share">🔗 Copiar link del portal</button>' +
            '<button class="btn btn-primary btn-sm" id="cl-enter-ws" title="Abre el Predictable de este cliente: Contexto, Intelligence Hub, Radar y todo lo demás con sus datos">Entrar al espacio →</button>' +
            '<button class="btn btn-ghost btn-sm" id="cl-delete" style="color:var(--red)">Eliminar</button>' +
          '</div>' +
        '</div>' +

        '<div class="cl-det-head">' +
          '<div class="cl-det-photo" id="cl-photo" title="Cambiar foto">' +
            (state.photoUrl
              ? '<img src="' + esc(state.photoUrl) + '" alt="">'
              : '<div class="cl-avatar" style="width:100%;height:100%;border-radius:0;font-size:26px">' + esc(initials(c.name)) + '</div>') +
            '<div class="cl-photo-hint">Cambiar foto</div>' +
          '</div>' +
          '<input type="file" id="cl-photo-file" accept="image/png,image/jpeg,image/webp,image/gif" style="display:none">' +
          '<div style="flex:1;min-width:220px;display:flex;flex-direction:column;gap:8px">' +
            '<input class="cl-name-input" id="cl-name" value="' + esc(c.name) + '" maxlength="160">' +
            '<div style="display:flex;align-items:center;gap:10px;flex-wrap:wrap">' +
              statusSel +
              '<span class="cl-chip ' + st.cls + '" id="cl-status-chip">' + esc(st.label) + '</span>' +
              '<span style="font-size:12px;color:var(--ink-4)">Inicio: ' + esc(fmtDate(c.start_date)) + '</span>' +
              (c.portal_updated_at
                ? '<span style="font-size:12px;color:var(--ink-4)">El cliente editó su portal el ' + esc(fmtDateTime(c.portal_updated_at)) + '</span>'
                : '') +
            '</div>' +
          '</div>' +
        '</div>' +

        '<div class="cl-sections">' +

          '<div class="cl-sec">' +
            '<div class="cl-sec-title">Datos generales</div>' +
            '<div class="cl-row2">' +
              '<div class="cl-field"><span class="cl-lbl">País</span>' +
                '<input class="cl-inp" data-field="country" list="cl-country-list" placeholder="País del cliente" value="' + esc(c.country || '') + '">' + countryDatalist + '</div>' +
              '<div class="cl-field"><span class="cl-lbl">Start date</span>' +
                '<input class="cl-inp" data-field="start_date" type="date" value="' + esc(c.start_date || '') + '"></div>' +
            '</div>' +
            '<div class="cl-row2">' +
              '<div class="cl-field"><span class="cl-lbl">Meta</span>' + metaSel + '</div>' +
              '<div class="cl-field"><span class="cl-lbl">LinkedIn</span>' + liSel + '</div>' +
            '</div>' +
          '</div>' +

          '<div class="cl-sec">' +
            '<div class="cl-sec-title">Links de trabajo</div>' +
            linkRows +
          '</div>' +

          '<div class="cl-sec cl-span2">' +
            '<div class="cl-sec-title">CRM</div>' +
            '<div class="cl-lbl" style="margin-top:4px">Datos críticos</div>' +
            '<div class="cl-metrics">' + metricCells + '</div>' +
            '<div class="cl-ratios" id="cl-ratios"></div>' +
            '<div class="cl-lbl" style="margin-top:6px">Umbrales mínimos aceptables</div>' +
            '<div class="cl-thr-grid" id="cl-thresholds"></div>' +
          '</div>' +

          '<div class="cl-sec cl-span2" id="cl-weekly"></div>' +

          '<div class="cl-sec">' +
            '<div class="cl-sec-title">Material de apoyo' +
              '<button class="btn btn-ghost btn-sm" id="cl-mat-btn">+ Subir PDF</button>' +
            '</div>' +
            '<input type="file" id="cl-mat-file" accept="application/pdf" style="display:none">' +
            '<div class="cl-mats" id="cl-mats"></div>' +
          '</div>' +

          '<div class="cl-sec">' +
            '<div class="cl-sec-title">Países a los que apunta</div>' +
            '<div class="cl-countries" id="cl-countries">' + countryChips + '</div>' +
          '</div>' +

          '<div class="cl-sec">' +
            '<div class="cl-sec-title">ICP</div>' +
            '<textarea class="cl-ta" data-field="icp" placeholder="Describe el perfil de cliente ideal…">' + esc(c.icp || '') + '</textarea>' +
          '</div>' +

          '<div class="cl-sec">' +
            '<div class="cl-sec-title">Industrias</div>' +
            '<textarea class="cl-ta" data-field="industries" placeholder="Industrias objetivo…">' + esc(c.industries || '') + '</textarea>' +
          '</div>' +

          '<div class="cl-sec cl-span2">' +
            '<div class="cl-sec-title">Notas históricas</div>' +
            '<textarea class="cl-ta" data-field="historical_notes" style="min-height:130px" placeholder="Registro histórico de la cuenta: acuerdos, cambios de alcance, aprendizajes…">' + esc(c.historical_notes || '') + '</textarea>' +
          '</div>' +

        '</div>' +
      '</div>';

    bindDetail();
    renderRatios();
    renderThresholds();
    renderMaterials();
    var weekly = state.body.querySelector('#cl-weekly');
    if (weekly && window.ClientReports) window.ClientReports.mount(weekly, c, { esc: esc, toast: toast, patchClient: patchClient });
    else if (weekly) weekly.remove();
  }

  function bindDetail() {
    var body = state.body;
    var c = state.current;

    body.querySelector('#cl-back').addEventListener('click', showGrid);

    body.querySelector('#cl-enter-ws').addEventListener('click', async function (ev) {
      var btn = ev.currentTarget;
      await flushSave(); // el sitio web recién escrito tiene que llegar antes
      enterWorkspace(c.id, btn, c.website);
    });

    // Nombre
    var nameInp = body.querySelector('#cl-name');
    nameInp.addEventListener('change', function () {
      var v = nameInp.value.trim();
      if (!v) { nameInp.value = c.name; return; }
      queueSave({ name: v });
    });

    // Status
    var stSel = body.querySelector('#cl-status');
    stSel.addEventListener('change', function () {
      queueSave({ status: stSel.value });
      var meta = statusMeta(stSel.value);
      var chip = body.querySelector('#cl-status-chip');
      chip.className = 'cl-chip ' + meta.cls;
      chip.textContent = meta.label;
    });

    // Meta / LinkedIn
    body.querySelector('#cl-meta').addEventListener('change', function (e) {
      queueSave({ meta: e.target.value || null });
    });
    body.querySelector('#cl-linkedin').addEventListener('change', function (e) {
      queueSave({ linkedin_status: e.target.value || null });
    });

    // Campos de texto genéricos (data-field)
    body.querySelectorAll('[data-field]').forEach(function (el) {
      el.addEventListener('change', function () {
        var patch = {};
        patch[el.getAttribute('data-field')] = el.value.trim() || null;
        queueSave(patch);
        // refresca botones "Abrir" y embed si aplica
        var f = el.getAttribute('data-field');
        var openA = body.querySelector('[data-open="' + f + '"]');
        if (openA) {
          openA.href = su(el.value.trim());
          openA.style.display = el.value.trim() ? '' : 'none';
        }
      });
    });

    // Métricas CRM
    body.querySelectorAll('[data-metric]').forEach(function (el) {
      el.addEventListener('input', function () {
        var metrics = Object.assign({}, state.current.crm_metrics || {});
        var k = el.getAttribute('data-metric');
        var v = el.value === '' ? null : num(el.value);
        if (v == null) delete metrics[k]; else metrics[k] = v;
        state.current.crm_metrics = metrics;
        queueSave({ crm_metrics: metrics });
        renderRatios();
        renderThresholds();
      });
    });

    // Países objetivo
    body.querySelectorAll('.cl-cty').forEach(function (btn) {
      btn.addEventListener('click', function () {
        var name = btn.getAttribute('data-cty');
        var list = (state.current.target_countries || []).slice();
        var i = list.indexOf(name);
        if (i === -1) list.push(name); else list.splice(i, 1);
        state.current.target_countries = list;
        btn.classList.toggle('on', i === -1);
        queueSave({ target_countries: list });
      });
    });

    // Foto
    var photoBox = body.querySelector('#cl-photo');
    var photoFile = body.querySelector('#cl-photo-file');
    photoBox.addEventListener('click', function () { photoFile.click(); });
    photoFile.addEventListener('change', async function () {
      var file = photoFile.files && photoFile.files[0];
      if (!file) return;
      setSaveInd('Subiendo foto…', false);
      try {
        var path = await uploadPhoto(state.current, file);
        state.photoUrl = await signPath(path);
        photoBox.innerHTML = '<img src="' + esc(state.photoUrl) + '" alt=""><div class="cl-photo-hint">Cambiar foto</div>';
        setSaveInd('Guardado ✓', true);
      } catch (e) {
        setSaveInd('Error al subir', false);
        toast('No se pudo subir la foto: ' + (e.message || e), 'error');
      }
      photoFile.value = '';
    });

    // Material de apoyo
    var matBtn = body.querySelector('#cl-mat-btn');
    var matFile = body.querySelector('#cl-mat-file');
    matBtn.addEventListener('click', function () { matFile.click(); });
    matFile.addEventListener('change', async function () {
      var file = matFile.files && matFile.files[0];
      if (!file) return;
      if (file.type !== 'application/pdf') { toast('Solo se aceptan PDFs.', 'warn'); matFile.value = ''; return; }
      var restore = window.uiHelpers.setButtonLoading(matBtn, 'Subiendo…');
      try {
        var mat = await uploadMaterial(state.current, file);
        state.materials.unshift(mat);
        renderMaterials();
        toast('Material subido', 'success');
      } catch (e) {
        toast('No se pudo subir el archivo: ' + (e.message || e), 'error');
      }
      restore();
      matFile.value = '';
    });

    // Portal editable (interruptor)
    var portalTgl = body.querySelector('#cl-portal-edit');
    portalTgl.addEventListener('change', function () {
      state.current.portal_can_edit = portalTgl.checked;
      queueSave({ portal_can_edit: portalTgl.checked });
      toast(portalTgl.checked
        ? 'El cliente puede editar su contexto desde el portal.'
        : 'El portal queda en solo lectura (el link sigue funcionando).', 'info');
    });

    // Compartir portal
    body.querySelector('#cl-share').addEventListener('click', async function () {
      var link = portalLink(state.current);
      var msg = state.current.portal_can_edit === false
        ? 'Link del portal copiado. Tu cliente lo abre sin login y verá este dashboard en solo lectura.'
        : 'Link del portal copiado. Tu cliente lo abre sin login y podrá mantener su ICP, industrias, notas, países y materiales. Cualquiera con el link puede editar: compártelo solo con quien corresponda.';
      try {
        await navigator.clipboard.writeText(link);
        toast(msg, 'success');
      } catch (e) {
        prompt('Copia el link del portal:', link);
      }
    });

    // Eliminar
    body.querySelector('#cl-delete').addEventListener('click', function () {
      deleteClient(state.current, this);
    });
  }

  function renderRatios() {
    var host = document.getElementById('cl-ratios');
    if (!host || !state.current) return;
    host.innerHTML = computeRatios(state.current.crm_metrics).map(function (r) {
      return '<div class="cl-ratio"><b>' + esc(r.val) + '</b><span>' + esc(r.label) + '</span>' +
        '<span style="opacity:.7">' + esc(r.hint) + '</span></div>';
    }).join('');
  }

  // Umbrales mínimos aceptables por ratio: verde/rojo en degradado según qué
  // tan lejos está el valor del umbral, y un textarea de estrategia de
  // remediación cuando el ratio está en rojo (se guarda en metric_strategies,
  // por eso también la ve el cliente en su portal, en solo lectura).
  function renderThresholds() {
    var host = document.getElementById('cl-thresholds');
    if (!host || !state.current) return;
    var strategies = state.current.metric_strategies || {};

    host.innerHTML = computeRatios(state.current.crm_metrics).map(function (r) {
      var color = r.status === 'ok' ? 'green' : (r.status === 'bad' ? 'red' : null);
      var boxStyle = color
        ? 'background:color-mix(in srgb, var(--' + color + ') ' + (14 + Math.round(r.pct * 56)) + '%, var(--surface2));' +
          'border-color:color-mix(in srgb, var(--' + color + ') 55%, var(--hair))'
        : 'background:var(--surface2)';
      var badge = color
        ? '<span class="cl-thr-badge" style="background:var(--' + color + ')">' + (r.status === 'ok' ? 'OK' : 'BAJO') + '</span>'
        : '';
      var strategy = r.status === 'bad'
        ? '<div class="cl-thr-strategy"><label>Estrategia de remediación</label>' +
          '<textarea data-strategy="' + r.key + '" placeholder="¿Qué harás para mejorar esta métrica?">' + esc(strategies[r.key] || '') + '</textarea></div>'
        : '';
      return '<div class="cl-thr" style="' + boxStyle + '">' +
        '<div class="cl-thr-top"><span class="cl-thr-lbl">' + esc(r.label) + '</span>' + badge + '</div>' +
        '<span class="cl-thr-val">' + esc(r.val) + '</span>' +
        '<span class="cl-thr-target">Mínimo aceptable: ' + esc(targetLabel(r)) + '</span>' +
        strategy +
        '</div>';
    }).join('');

    host.querySelectorAll('[data-strategy]').forEach(function (ta) {
      ta.addEventListener('input', function () {
        var next = Object.assign({}, state.current.metric_strategies || {});
        var key = ta.getAttribute('data-strategy');
        var v = ta.value.trim();
        if (v) next[key] = v; else delete next[key];
        state.current.metric_strategies = next;
        queueSave({ metric_strategies: next });
      });
    });
  }

  function fmtSize(bytes) {
    if (!bytes) return '';
    if (bytes < 1024 * 1024) return Math.round(bytes / 1024) + ' KB';
    return (Math.round((bytes / 1048576) * 10) / 10) + ' MB';
  }

  async function renderMaterials() {
    var host = document.getElementById('cl-mats');
    if (!host) return;
    if (!state.materials.length) {
      host.innerHTML = '<div class="cl-empty" style="padding:16px">Sin materiales aún. Sube presentaciones ejecutivas, one pagers y otros PDFs.</div>';
      return;
    }
    var urls = await signPaths(state.materials.map(function (m) { return m.file_path; }));
    host.innerHTML = state.materials.map(function (mat) {
      var url = urls[mat.file_path];
      return '<div class="cl-mat" data-mid="' + esc(mat.id) + '">' +
        '<span>📄</span><span class="nm" title="' + esc(mat.file_name) + '">' + esc(mat.file_name) + '</span>' +
        (mat.source === 'portal' ? '<span class="cl-mat-src">Del cliente</span>' : '') +
        '<span class="sz">' + esc(fmtSize(mat.file_size)) + '</span>' +
        (url ? '<a href="' + esc(url) + '" target="_blank" rel="noopener">Ver ↗</a>' : '') +
        '<button type="button" data-del="' + esc(mat.id) + '">Borrar</button>' +
      '</div>';
    }).join('');
    host.querySelectorAll('[data-del]').forEach(function (btn) {
      btn.addEventListener('click', async function () {
        var id = btn.getAttribute('data-del');
        var mat = state.materials.find(function (x) { return x.id === id; });
        if (!mat || !confirm('¿Borrar "' + mat.file_name + '"?')) return;
        try {
          await deleteMaterial(mat);
          state.materials = state.materials.filter(function (x) { return x.id !== id; });
          renderMaterials();
        } catch (e) {
          toast('No se pudo borrar: ' + (e.message || e), 'error');
        }
      });
    });
  }

  // ── Public API ─────────────────────────────────────────────────────────

  window.clientsModule = {
    show: function () {
      ensureBuilt();
      if (!state.built) return;
      // siempre re-carga la cuadrícula al entrar (estado fresco)
      if (state.view !== 'detail' || !state.current) showGrid();
      else setTopbarSub(lastSub);
    },
  };
})();
