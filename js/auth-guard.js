/**
 * auth-guard.js — Drop-in para proteger el app principal
 *
 * v2: usa getUser() (valida contra el servidor) en lugar de solo
 *     getSession() (que solo lee localStorage). Auto-repara profile
 *     si fue borrado manualmente.
 * v3 (2026-09-25): dispara `predictable:profile-ready` (cinco módulos lo
 *     escuchaban y nadie lo emitía), borra solo la sesión al salir (no todas
 *     las preferencias) y pinta los errores con textContent.
 */
(function () {
  'use strict';

  const isAuthPage = /\/(auth|onboarding|auth-callback|auth-reset)\.html$/.test(location.pathname);
  if (isAuthPage) return;

  document.documentElement.style.visibility = 'hidden';

  function clearLocalSession() {
    if (window.supabaseHelpers && window.supabaseHelpers.clearLocalSession) {
      window.supabaseHelpers.clearLocalSession();
      return;
    }
    try { localStorage.clear(); } catch (e) {}
  }

  function announceProfile() {
    try { document.dispatchEvent(new CustomEvent('predictable:profile-ready')); } catch (e) {}
  }

  async function guard() {
    try {
      if (!window.supabaseClient) {
        console.error('[auth-guard] supabaseClient no inicializado.');
        return showError('Error de configuración. Recarga la página.');
      }

      // 1. Validar user contra el servidor (no solo localStorage)
      //    getUser() hace una llamada real; si el user fue borrado en auth.users
      //    devuelve null aunque el token siga en localStorage.
      const { data: userData, error: uErr } = await window.supabaseClient.auth.getUser();
      const user = userData && userData.user;
      if (!user || uErr) {
        // Token stale → limpiar y mandar a login
        await window.supabaseClient.auth.signOut().catch(() => {});
        clearLocalSession();
        window.location.replace('./auth.html');
        return;
      }

      // 2. Obtener profile
      let { data: profile } = await window.supabaseClient
        .from('profiles').select('*').eq('id', user.id).maybeSingle();

      // 3. Auto-reparar: si profile no existe, crearlo (la row pudo haber sido borrada)
      if (!profile) {
        console.warn('[auth-guard] profile missing, auto-creating');
        const { data: created } = await window.supabaseClient
          .from('profiles')
          .insert({ id: user.id, email: user.email })
          .select()
          .single();
        profile = created;
      }

      // 4. Onboarding gate
      if (!profile || !profile.onboarded || !(profile.linkedin_company_url || profile.company_website)) {
        window.location.replace('./onboarding.html');
        return;
      }

      // 5. OK — exponer
      window.currentUser = user;
      window.currentProfile = profile;

      // La entrada «Clientes» (Clientes + Agencia, 2026-12-04) nace oculta en
      // index.html y la muestra js/clients-hub.js según my_workspace_access:
      // el equipo ve sus tres pestañas, una agencia aprobada Mis clientes y
      // Agencia, cualquier otra cuenta solo Agencia. El acceso real a los
      // datos lo siguen decidiendo las políticas RLS de `clients`.

      document.documentElement.style.visibility = '';
      announceProfile();

      // 6. Listener de cambios de auth en otros tabs
      window.supabaseClient.auth.onAuthStateChange((event) => {
        if (event === 'SIGNED_OUT') {
          clearLocalSession();
          window.location.replace('./auth.html');
        }
      });

      // 7. Refresh periódico del profile (cada 5 min)
      setInterval(async () => {
        const { data } = await window.supabaseClient.from('profiles').select('*').eq('id', user.id).maybeSingle();
        if (data) { window.currentProfile = data; announceProfile(); }
      }, 5 * 60 * 1000);

    } catch (e) {
      console.error('[auth-guard]', e);
      showError('Error: ' + (e && e.message ? e.message : e));
    }
  }

  function showError(msg) {
    document.documentElement.style.visibility = '';
    // Sin innerHTML: el mensaje puede traer texto de Auth/PostgREST.
    const wrap = document.createElement('div');
    wrap.style.cssText = 'display:flex;align-items:center;justify-content:center;min-height:100vh;background:#F7F8FA;color:#D64545;font-family:sans-serif;text-align:center;padding:20px';
    const box = document.createElement('div');
    const p = document.createElement('p');
    p.textContent = msg;
    const p2 = document.createElement('p');
    p2.style.marginTop = '14px';
    const a = document.createElement('a');
    a.href = '#';
    a.style.color = '#1F4BFF';
    a.textContent = 'Limpiar sesión y volver a iniciar';
    a.addEventListener('click', async function (ev) {
      ev.preventDefault();
      if (window.supabaseClient) await window.supabaseClient.auth.signOut().catch(() => {});
      clearLocalSession();
      location.href = './auth.html';
    });
    p2.appendChild(a);
    box.appendChild(p);
    box.appendChild(p2);
    wrap.appendChild(box);
    document.body.replaceChildren(wrap);
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', guard);
  } else {
    guard();
  }
})();
