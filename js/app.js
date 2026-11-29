/* =====================================================================
   Robotics Club store ledger (11th Committee)
   All data lives in Supabase. Every write goes through a database function
   that re-checks the rules, so the browser can never corrupt the ledger.
   ===================================================================== */
(() => {
  'use strict';

  const cfg = window.ROBOSTORE_CONFIG;
  const CACHE_KEY = 'robostore-cache-v1';
  const PAGE = 1000; // PostgREST returns at most 1000 rows per request

  if (!window.supabase || !cfg) {
    document.getElementById('boot').innerHTML =
      '<p class="p-8 text-center font-bold text-red-700">The app failed to load. Refresh the page.</p>';
    return;
  }

  const sb = window.supabase.createClient(cfg.supabaseUrl, cfg.supabaseKey, {
    auth: { persistSession: true, autoRefreshToken: true, storageKey: 'robostore-auth' },
  });

  // ─────────────────────────── State ───────────────────────────
  const state = {
    components: [],   // rows of component_stock
    issues: [],       // rows of issues
    stock: [],        // rows of stock_entries (each time stock was added)
    search: '',
    fresh: false,     // true once data has come from the server (not just the offline cache)
    online: true,     // false => showing cached data, writes disabled
    lastSync: null,
    session: null,
    channel: null,
  };

  // ─────────────────────────── DOM helpers ───────────────────────────
  const $ = (sel, root = document) => root.querySelector(sel);
  const $$ = (sel, root = document) => Array.from(root.querySelectorAll(sel));
  const show = (el, on = true) => el.classList.toggle('hidden-section', !on);

  /** Build an element safely: text is always set via textContent (no HTML injection). */
  function el(tag, props = {}, ...children) {
    const node = document.createElement(tag);
    for (const [k, v] of Object.entries(props)) {
      if (v == null || v === false) continue;
      if (k === 'class') node.className = v;
      else if (k === 'dataset') Object.assign(node.dataset, v);
      else if (k === 'text') node.textContent = v;
      else if (k.startsWith('on')) node.addEventListener(k.slice(2), v);
      else node.setAttribute(k, v === true ? '' : v);
    }
    for (const c of children.flat()) {
      if (c == null || c === false) continue;
      node.append(c instanceof Node ? c : document.createTextNode(String(c)));
    }
    return node;
  }

  /** Unique id per form submit (randomUUID needs https; fall back to getRandomValues). */
  function newRequestId() {
    if (crypto.randomUUID) return crypto.randomUUID();
    const b = crypto.getRandomValues(new Uint8Array(16));
    b[6] = (b[6] & 0x0f) | 0x40; b[8] = (b[8] & 0x3f) | 0x80;
    const h = [...b].map((x) => x.toString(16).padStart(2, '0')).join('');
    return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`;
  }

  function readPref(key, fallback) {
    try { return localStorage.getItem(key) || fallback; } catch { return fallback; }
  }
  function writePref(key, value) {
    try { localStorage.setItem(key, value); } catch { /* storage unavailable */ }
  }

  // ─────────────────────────── Dates ───────────────────────────
  const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
  function todayStr() {
    const d = new Date();
    return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
  }
  /** '2026-11-05' -> '05 Nov 2026' (no timezone shifting) */
  function fmtDate(s) {
    if (!s) return '';
    const [y, m, d] = s.slice(0, 10).split('-').map(Number);
    return `${String(d).padStart(2, '0')} ${MONTHS[m - 1]} ${y}`;
  }
  function fmtDateTime(iso) {
    if (!iso) return '';
    const d = new Date(iso);
    return `${String(d.getDate()).padStart(2, '0')} ${MONTHS[d.getMonth()]} ${d.getFullYear()}, ${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
  }

  // ─────────────────────────── Toasts & errors ───────────────────────────
  function toast(msg, type = 'ok', ms = 4000) {
    const t = el('div', { class: `toast toast-${type}`, role: type === 'error' ? 'alert' : 'status', text: msg });
    const box = $('#toasts');
    box.append(t);
    while (box.children.length > 3) box.firstElementChild.remove();
    setTimeout(() => t.remove(), type === 'error' ? Math.max(ms, 7000) : ms);
  }

  function isNetworkError(e) {
    const m = String(e?.message || e || '');
    return e instanceof TypeError || /Failed to fetch|NetworkError|Load failed|network|fetch failed/i.test(m);
  }

  function errMsg(e) {
    if (!e) return 'Something went wrong.';
    if (isNetworkError(e)) return "Couldn't reach the server. Nothing was saved. Check your connection and try again.";
    const m = String(e.message || e);
    if (/JWT|token is expired|PGRST30[0-3]/i.test(m + (e.code || ''))) return 'Your session expired. Please log in again.';
    if (e.code === '23505') return 'That already exists.';
    if (e.code === '57014') return 'The server took too long. Nothing was saved, try again.';
    if (e.code === '55P03' || /lock timeout/i.test(m)) return 'Someone else is updating this item right now. Try again in a moment.';
    return m;
  }

  // ─────────────────────────── Data loading ───────────────────────────
  async function fetchAll(makeQuery) {
    const rows = [];
    for (let from = 0; ; from += PAGE) {
      const { data, error } = await makeQuery().range(from, from + PAGE - 1);
      if (error) throw error;
      rows.push(...data);
      if (data.length < PAGE) return rows;
    }
  }

  let loading = null;
  let reloadAgain = false;
  async function load() {
    if (loading) { reloadAgain = true; return loading; }
    loading = (async () => {
      try {
        const [components, issues, stock] = await Promise.all([
          fetchAll(() => sb.from('component_stock').select('*').order('name').order('id')),
          fetchAll(() => sb.from('issues')
            .select('id, component_id, units, borrower_name, roll_number, lent_by, issued_on, returned_on, binned_at, created_at')
            .order('issued_on', { ascending: false }).order('id', { ascending: false })),
          fetchAll(() => sb.from('stock_entries')
            .select('id, component_id, units, added_on, created_at')
            .order('added_on', { ascending: false }).order('id', { ascending: false })),
        ]);
        if (!state.session) return; // logged out while this was loading: keep nothing
        state.components = components;
        state.issues = issues;
        state.stock = stock;
        state.fresh = true;
        state.lastSync = new Date();
        setOnline(true);
        saveCache();
      } catch (e) {
        if (!state.session) return;
        if (!isNetworkError(e) && /JWT|PGRST30/i.test(String(e.message) + (e.code || ''))) {
          toast('Your session expired. Please log in again.', 'error');
          await sb.auth.signOut();
          return;
        }
        if (!restoreCache()) toast(errMsg(e), 'error');
        setOnline(false);
      } finally {
        if (state.session) render();
      }
    })();
    try { await loading; } finally {
      loading = null;
      if (reloadAgain) { reloadAgain = false; load(); }
    }
  }

  let reloadTimer = null;
  function scheduleReload(delay = 250) {
    clearTimeout(reloadTimer);
    reloadTimer = setTimeout(load, delay);
  }

  function saveCache() {
    writePref(CACHE_KEY, JSON.stringify({ at: state.lastSync.toISOString(), components: state.components, issues: state.issues, stock: state.stock }));
  }
  function restoreCache() {
    try {
      const c = JSON.parse(localStorage.getItem(CACHE_KEY) || 'null');
      if (!c) return false;
      state.components = c.components || [];
      state.issues = c.issues || [];
      state.stock = c.stock || [];
      state.lastSync = new Date(c.at);
      return true;
    } catch { return false; }
  }
  function clearCache() {
    try { localStorage.removeItem(CACHE_KEY); } catch { /* ignore */ }
  }

  function setOnline(on) {
    state.online = on;
    document.body.classList.toggle('read-only', !on);
    const banner = $('#conn-banner');
    if (on) { show(banner, false); return; }
    banner.textContent = state.lastSync
      ? `You're offline. Showing data from ${fmtDateTime(state.lastSync)}. Changes are turned off until the connection is back.`
      : "You're offline. Changes are turned off until the connection is back.";
    show(banner, true);
    setLive('offline');
  }

  // ─────────────────────────── Realtime ───────────────────────────
  // Realtime state is kept on <body data-realtime="…"> (no visible indicator).
  function setLive(status) { document.body.dataset.realtime = status; }

  function subscribe() {
    unsubscribe();
    state.channel = sb.channel('robostore-db')
      .on('postgres_changes', { event: '*', schema: 'public', table: 'components' }, () => scheduleReload())
      .on('postgres_changes', { event: '*', schema: 'public', table: 'stock_entries' }, () => scheduleReload())
      .on('postgres_changes', { event: '*', schema: 'public', table: 'issues' }, () => scheduleReload())
      .subscribe((status) => {
        if (status === 'SUBSCRIBED') { setLive(state.online ? 'live' : 'offline'); scheduleReload(0); }
        else if (status === 'CHANNEL_ERROR' || status === 'TIMED_OUT' || status === 'CLOSED') setLive('reconnecting');
      });
  }
  function unsubscribe() {
    if (state.channel) { sb.removeChannel(state.channel); state.channel = null; }
  }

  // Fallbacks in case a realtime message is missed.
  setInterval(() => { if (state.session && document.visibilityState === 'visible') load(); }, 60_000);
  document.addEventListener('visibilitychange', () => { if (state.session && document.visibilityState === 'visible') load(); });
  window.addEventListener('online', () => { if (state.session) load(); });
  window.addEventListener('offline', () => { if (state.session) setOnline(false); });

  // ─────────────────────────── Auth ───────────────────────────
  function showScreen(name) {
    show($('#boot'), name === 'boot');
    show($('#login-page'), name === 'login');
    show($('#app'), name === 'app');
  }

  async function enterApp(session) {
    state.session = session;
    showScreen('app');
    restoreCache() && render();
    await load();
    subscribe();
  }

  function leaveApp() {
    state.session = null;
    unsubscribe();
    clearCache();
    state.components = [];
    state.issues = [];
    state.stock = [];
    state.fresh = false;
    closeAllModals();
    showScreen('login');
    $('#password').value = '';
    $('#username').focus();
  }

  sb.auth.onAuthStateChange((event, session) => {
    // Never await Supabase calls inside this callback (supabase-js deadlock); defer instead.
    setTimeout(() => {
      if (event === 'INITIAL_SESSION') session ? enterApp(session) : leaveApp();
      else if (event === 'SIGNED_OUT') leaveApp();
      else if (event === 'TOKEN_REFRESHED' && session) state.session = session;
    }, 0);
  });

  $('#login-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    const err = $('#login-error');
    const btn = $('#login-submit');
    const username = $('#username').value.trim().toLowerCase();
    const password = $('#password').value;
    show(err, false);
    if (!username || !password) { err.textContent = 'Enter your username and password.'; show(err); return; }

    btn.disabled = true; btn.textContent = 'Logging in…';
    try {
      const { data, error } = await sb.auth.signInWithPassword({ email: `${username}@${cfg.loginDomain}`, password });
      if (error) throw error;
      const { data: staff, error: sErr } = await sb.from('staff').select('user_id').eq('user_id', data.user.id).maybeSingle();
      if (sErr) throw sErr;
      if (!staff) {
        await sb.auth.signOut();
        throw new Error('This account does not have access to the store.');
      }
      enterApp(data.session);
    } catch (ex) {
      err.textContent = /invalid login credentials/i.test(ex.message || '')
        ? 'Incorrect username or password.'
        : errMsg(ex);
      show(err);
    } finally {
      btn.disabled = false; btn.textContent = 'Log in';
    }
  });

  $('#toggle-password').addEventListener('click', (e) => {
    const p = $('#password');
    p.type = p.type === 'password' ? 'text' : 'password';
    e.currentTarget.textContent = p.type === 'password' ? 'Show' : 'Hide';
  });

  $('#logout-btn').addEventListener('click', async () => {
    const { error } = await sb.auth.signOut();
    if (error) { await sb.auth.signOut({ scope: 'local' }); }
    leaveApp();
  });

  // ─────────────────────────── Screens (URL hash) ───────────────────────────
  //   ''        home: list of components
  //   #c/<id>   one component: numbers, who has it, history
  //   #bin      the bin
  function parseRoute() {
    const m = location.hash.match(/^#c\/(\d+)$/);
    if (m) return { name: 'component', id: Number(m[1]) };
    if (location.hash === '#bin') return { name: 'bin' };
    return { name: 'home' };
  }
  function go(hash) {
    if ((location.hash || '#') === hash) { render(); return; }
    location.hash = hash;
  }
  window.addEventListener('hashchange', () => {
    for (const m of $$('.modal')) show(m, false);
    document.body.classList.remove('overflow-hidden');
    render();
    window.scrollTo(0, 0);
  });
  for (const b of $$('[data-go-home]')) b.addEventListener('click', () => go('#'));
  $('#open-bin').addEventListener('click', () => go('#bin'));

  const currentComponent = () => {
    const r = parseRoute();
    return r.name === 'component' ? state.components.find((c) => c.id === r.id && !c.binned_at) : null;
  };

  // ─────────────────────────── Rendering ───────────────────────────
  const componentById = () => new Map(state.components.map((c) => [c.id, c]));
  const matches = (q, ...fields) => !q || fields.some((f) => String(f || '').toLowerCase().includes(q));
  const plural = (n, word) => `${n} ${word}${n === 1 ? '' : 's'}`;
  const chevron = () => el('span', { class: 'row-chevron', 'aria-hidden': 'true', text: '›' });

  function daysSince(dateStr) {
    const [y, m, d] = dateStr.split('-').map(Number);
    const now = new Date();
    return Math.max(0, Math.round((Date.UTC(now.getFullYear(), now.getMonth(), now.getDate()) - Date.UTC(y, m - 1, d)) / 86400000));
  }

  function render() {
    const route = parseRoute();
    const byId = componentById();
    const active = state.components.filter((c) => !c.binned_at);
    const binTotal = state.components.filter((c) => c.binned_at).length + state.issues.filter((i) => i.binned_at).length;
    $('#bin-count').textContent = binTotal;
    show($('#bin-count'), binTotal > 0);

    let screen = route.name;
    let comp = null;
    if (screen === 'component') {
      comp = byId.get(route.id);
      if (!comp || comp.binned_at) {
        screen = 'home';
        // Component was binned or deleted (maybe on another device): drop the stale link.
        if (state.fresh) history.replaceState(null, '', location.pathname + location.search);
      }
    }
    show($('#screen-home'), screen === 'home');
    show($('#screen-component'), screen === 'component');
    show($('#screen-bin'), screen === 'bin');

    if (screen === 'home') renderHome(active, byId);
    if (screen === 'component') renderComponent(comp);
    if (screen === 'bin') renderBin(byId);
    if (!$('#modal-loan').classList.contains('hidden-section')) renderLoan();

    $('#component-names').replaceChildren(...active.map((c) => el('option', { value: c.name })));
    const lenders = [...new Set(state.issues.map((i) => i.lent_by).filter(Boolean))].sort();
    $('#lender-names').replaceChildren(...lenders.map((n) => el('option', { value: n })));
    $('#last-sync').textContent = state.lastSync ? `Updated ${fmtDateTime(state.lastSync)}` : '';
  }

  function renderHome(active, byId) {
    const q = state.search.trim().toLowerCase();
    const rows = active.filter((c) => matches(q, c.name));
    const out = active.reduce((s, c) => s + c.loaned_units, 0);
    $('#home-summary').textContent = active.length ? `${active.length} in the list · ${plural(out, 'unit')} taken` : '';

    $('#comp-list').replaceChildren(...rows.map((c) => el('li', {},
      el('button', { class: 'row', onclick: () => go(`#c/${c.id}`) },
        el('span', { class: 'row-main' }, el('span', { class: 'row-title', text: c.name })),
        el('span', { class: `chip ${c.available_units > 0 ? 'chip-ok' : 'chip-none'}`, text: `${c.available_units} of ${c.total_units} in store` }),
        chevron()))));
    const empty = $('#comp-empty');
    empty.textContent = active.length === 0 ? 'No components yet. Tap "+ Add component" to add the first one.' : `No component called "${state.search.trim()}".`;
    show(empty, rows.length === 0);
    show($('.hint-line', $('#screen-home')), rows.length > 0);

    // Searching a person's name or roll number shows what they have borrowed.
    const people = q ? state.issues.filter((i) => !i.binned_at && !byId.get(i.component_id)?.binned_at
      && matches(q, i.borrower_name, i.roll_number, i.lent_by)) : [];
    people.sort((a, b) => (!a.returned_on === !b.returned_on ? 0 : a.returned_on ? 1 : -1));
    $('#people-list').replaceChildren(...people.map((i) => loanRow(i, byId, true)));
    show($('#people-panel'), people.length > 0);
    if (people.length && !rows.length) show(empty, false);
  }

  function loanRow(i, byId, withComponent) {
    const c = byId.get(i.component_id);
    const out = !i.returned_on;
    const sub = [
      i.roll_number,
      withComponent ? (c ? c.name : 'Unknown component') : null,
      out ? `taken ${fmtDate(i.issued_on)}` : `returned ${fmtDate(i.returned_on)}`,
    ].filter(Boolean).join(' · ');
    return el('li', {},
      el('button', { class: 'row', onclick: () => openLoan(i.id) },
        el('span', { class: 'row-main' },
          el('span', { class: 'row-title', text: i.borrower_name }),
          el('span', { class: 'row-sub', text: sub })),
        el('span', { class: `chip ${out ? 'chip-out' : 'chip-muted'}`, text: plural(i.units, 'unit') }),
        chevron()));
  }

  function renderComponent(c) {
    const byId = componentById();
    $('#c-name').textContent = c.name;
    $('#c-added').textContent = `In the list since ${fmtDate(c.date_added)}`;
    $('#c-total').textContent = c.total_units;
    $('#c-available').textContent = c.available_units;
    $('#c-loaned').textContent = c.loaned_units;
    $('#c-lend').disabled = c.available_units < 1;
    show($('#c-none-left'), state.online && c.available_units < 1);

    const loans = state.issues.filter((i) => i.component_id === c.id && !i.binned_at);
    const out = loans.filter((i) => !i.returned_on);
    const back = loans.filter((i) => i.returned_on)
      .sort((a, b) => b.returned_on.localeCompare(a.returned_on) || b.id - a.id);
    $('#c-out-count').textContent = out.length ? String(out.length) : '';
    $('#c-ret-count').textContent = back.length ? String(back.length) : '';
    $('#c-out-list').replaceChildren(...out.map((i) => loanRow(i, byId, false)));
    $('#c-ret-list').replaceChildren(...back.map((i) => loanRow(i, byId, false)));
    show($('#c-out-empty'), out.length === 0);
    show($('#c-ret-empty'), back.length === 0);

    const entries = state.stock.filter((s) => s.component_id === c.id);
    $('#c-stock-list').replaceChildren(...entries.map((s) => el('li', { class: 'row row-static' },
      el('span', { class: 'row-main' }, el('span', { class: 'row-sub text-base', text: `Added on ${fmtDate(s.added_on)}` })),
      el('span', { class: 'chip chip-muted', text: `+${s.units}` }))));
    if (!entries.length) {
      $('#c-stock-list').replaceChildren(el('li', { class: 'row row-static' },
        el('span', { class: 'row-sub', text: `${plural(c.total_units, 'unit')} in total` })));
    }
  }

  // Must match the interval in purge_bin() (migration 0004).
  const BIN_RETENTION_DAYS = 60;
  function purgeNote(iso) {
    const purge = new Date(new Date(iso).getTime() + BIN_RETENTION_DAYS * 86400000);
    return `deleted for good on ${String(purge.getDate()).padStart(2, '0')} ${MONTHS[purge.getMonth()]} ${purge.getFullYear()}`;
  }
  const actBtn = (cls, text, onclick) => el('button', { class: `act ${cls}`, text, onclick });

  function renderBin(byId) {
    const comps = state.components.filter((c) => c.binned_at);
    const loans = state.issues.filter((i) => i.binned_at);
    $('#bin-comp-list').replaceChildren(...comps.map((c) => el('li', { class: 'row row-static' },
      el('span', { class: 'row-main' },
        el('span', { class: 'row-title', text: c.name }),
        el('span', { class: 'row-sub', text: `${plural(c.total_units, 'unit')} · ${purgeNote(c.binned_at)}` })),
      el('span', { class: 'actions write-only' },
        actBtn('act-restore', 'Put back', (e) => restore('component', c.id, c.name, e.currentTarget)),
        actBtn('act-delete', 'Delete', () => deleteComponent(c))))));
    show($('#bin-comp-empty'), comps.length === 0);

    $('#bin-loan-list').replaceChildren(...loans.map((i) => {
      const c = byId.get(i.component_id);
      return el('li', { class: 'row row-static' },
        el('span', { class: 'row-main' },
          el('span', { class: 'row-title', text: `${i.borrower_name} · ${i.units} × ${c ? c.name : 'component'}` }),
          el('span', { class: 'row-sub', text: `${i.roll_number} · taken ${fmtDate(i.issued_on)} · ${purgeNote(i.binned_at)}` })),
        el('span', { class: 'actions write-only' },
          actBtn('act-restore', 'Put back', (e) => restore('issue', i.id, `${i.borrower_name}'s loan`, e.currentTarget)),
          actBtn('act-delete', 'Delete', () => deleteIssue(i, byId))));
    }));
    show($('#bin-loan-empty'), loans.length === 0);
  }

  // ─── One loan (details sheet) ───
  let loanId = null;
  function openLoan(id) {
    loanId = id;
    renderLoan();
    openModal('modal-loan');
  }
  function renderLoan() {
    const i = state.issues.find((x) => x.id === loanId && !x.binned_at);
    if (!i) { closeModal('modal-loan'); return; }
    const c = state.components.find((x) => x.id === i.component_id);
    const out = !i.returned_on;
    const days = daysSince(out ? i.issued_on : i.returned_on);
    const rows = [
      ['Component', c ? c.name : 'Unknown component'],
      ['How many', plural(i.units, 'unit')],
      ['Taken by', i.borrower_name],
      ['Roll number', i.roll_number],
      ['Given by', i.lent_by || 'Not recorded'],
      ['Date taken', fmtDate(i.issued_on)],
      ['Status', out
        ? el('span', { class: 'chip chip-out', text: days === 0 ? 'Still out · taken today' : `Still out · ${plural(days, 'day')}` })
        : el('span', { class: 'chip chip-muted', text: `Returned ${fmtDate(i.returned_on)}` })],
    ];
    $('#loan-details').replaceChildren(...rows.flatMap(([k, v]) => [
      el('dt', { text: k }),
      el('dd', { class: k === 'Roll number' ? 'num' : '' }, v),
    ]));
    show($('#loan-return'), out);
  }
  const currentLoan = () => state.issues.find((x) => x.id === loanId);
  $('#loan-return').addEventListener('click', () => {
    const i = currentLoan(); if (!i) return;
    closeModal('modal-loan'); openReturn(i);
  });
  $('#loan-bin').addEventListener('click', () => {
    const i = currentLoan(); if (!i) return;
    closeModal('modal-loan'); binIssue(i, componentById());
  });
  $('#loan-delete').addEventListener('click', () => {
    const i = currentLoan(); if (!i) return;
    closeModal('modal-loan'); deleteIssue(i, componentById());
  });

  // ─── Search ───
  let searchTimer;
  $('#search').addEventListener('input', (e) => {
    clearTimeout(searchTimer);
    searchTimer = setTimeout(() => { state.search = e.target.value; render(); }, 120);
  });
  // ─────────────────────────── Modals ───────────────────────────
  let lastFocus = null;
  function openModal(id) {
    lastFocus = document.activeElement;
    const m = $(`#${id}`);
    show(m, true);
    document.body.classList.add('overflow-hidden');
    const first = m.querySelector('input:not([type=hidden]):not(.hidden-section), select, textarea');
    setTimeout(() => (first || m.querySelector('button'))?.focus(), 30);
  }
  function closeModal(id) {
    show($(`#${id}`), false);
    if (!$$('.modal').some((m) => !m.classList.contains('hidden-section'))) document.body.classList.remove('overflow-hidden');
    lastFocus?.focus?.();
  }
  function closeAllModals() { for (const m of $$('.modal')) closeModal(m.id); }

  for (const m of $$('.modal')) {
    m.addEventListener('mousedown', (e) => { if (e.target === m) m.dataset.downOnBackdrop = '1'; });
    m.addEventListener('click', (e) => {
      if (e.target === m && m.dataset.downOnBackdrop === '1') closeModal(m.id);
      delete m.dataset.downOnBackdrop;
    });
    for (const b of $$('[data-close]', m)) b.addEventListener('click', () => closeModal(m.id));
  }
  document.addEventListener('keydown', (e) => {
    if (e.key !== 'Escape') return;
    const open = $$('.modal').filter((m) => !m.classList.contains('hidden-section')).pop();
    if (open) closeModal(open.id);
    else show($('#export-menu'), false);
  });

  function formError(form, msg) {
    const p = $('.form-error', form);
    p.textContent = msg || '';
    show(p, !!msg);
  }

  /** Runs a write. Disables the button, shows errors, refreshes data on success. Returns the response, or null on failure. */
  async function mutate(button, fn, { form, success } = {}) {
    if (!state.online) { toast("You're offline. Changes are turned off until the connection is back.", 'error'); return false; }
    const label = button?.textContent;
    if (button) { button.disabled = true; button.textContent = 'Saving…'; }
    if (form) formError(form, '');
    try {
      const res = await fn();
      if (res.error) throw res.error;
      if (success) toast(success);
      await load();
      return res;
    } catch (e) {
      const msg = errMsg(e);
      if (form) formError(form, msg); else toast(msg, 'error');
      return null;
    } finally {
      if (button) { button.disabled = false; button.textContent = label; }
    }
  }

  // ─── Date fields: "today" quick button or a custom date ───
  function dateField(name) {
    const root = $(`[data-date-field="${name}"]`);
    const input = $('input[type=date]', root);
    const preview = $('.date-preview', root);
    let mode = 'today';
    const api = {
      reset() { input.value = ''; api.setMode('today'); },
      setMode(m) {
        mode = m;
        for (const b of $$('.date-mode', root)) b.classList.toggle('active', b.dataset.mode === m);
        show(input, m === 'custom');
        input.max = todayStr();
        if (m === 'custom') { if (!input.value) input.value = todayStr(); input.focus(); }
        api.update();
      },
      update() { preview.textContent = api.value() ? fmtDate(api.value()) : ''; },
      value() { return mode === 'today' ? todayStr() : input.value; },
      setMin(min) { input.min = min || ''; },
    };
    for (const b of $$('.date-mode', root)) b.addEventListener('click', () => api.setMode(b.dataset.mode));
    input.addEventListener('input', api.update);
    return api;
  }
  const addDate = dateField('add');
  const issueDate = dateField('issue');
  const returnDate = dateField('return');

  function checkDate(value, label, min) {
    if (!value) return `${label} is required.`;
    if (value > todayStr()) return `${label} can't be in the future.`;
    if (min && value < min) return `${label} can't be before ${fmtDate(min)}.`;
    return null;
  }

  // ─── Add a component / add more of one ───
  let addRequestId = null;
  let addingTo = null; // component id for "Add more", null for a new component
  function openAdd(c) {
    const f = $('#form-add');
    f.reset(); formError(f, ''); addDate.reset();
    addingTo = c ? c.id : null;
    $('#modal-add-title').textContent = c ? `Add more ${c.name}` : 'Add component';
    $('button[type=submit]', f).textContent = 'Add';
    show($('#add-name-block'), !c);
    $('#add-name').value = c ? c.name : '';
    updateAddHint();
    addRequestId = newRequestId();
    openModal('modal-add');
  }
  $('#open-add').addEventListener('click', () => openAdd(null));
  $('#c-add').addEventListener('click', () => { const c = currentComponent(); if (c) openAdd(c); });

  function updateAddHint() {
    const name = $('#add-name').value.trim().replace(/\s+/g, ' ').toLowerCase();
    const existing = state.components.find((c) => c.name.toLowerCase() === name && !c.binned_at)
      || state.components.find((c) => c.name.toLowerCase() === name);
    $('#add-name-hint').textContent = !name ? '' : existing
      ? existing.binned_at
        ? `"${existing.name}" is in the bin. Put it back from the Bin instead.`
        : `Already in the list. This adds to "${existing.name}" (${existing.total_units} now).`
      : 'New component.';
  }
  $('#add-name').addEventListener('input', updateAddHint);

  $('#form-add').addEventListener('submit', async (e) => {
    e.preventDefault();
    const f = e.currentTarget;
    const name = $('#add-name').value.trim().replace(/\s+/g, ' ');
    const units = Number($('#add-units').value);
    const date = addDate.value();
    if (!name) return formError(f, 'Component name is required.');
    if (!Number.isInteger(units) || units < 1) return formError(f, 'Enter a whole number of at least 1.');
    if (units > 100000) return formError(f, 'That is too many. Enter 100000 or less.');
    const dErr = checkDate(date, 'Date'); if (dErr) return formError(f, dErr);

    const existing = state.components.find((c) => !c.binned_at && c.name.toLowerCase() === name.toLowerCase());
    const res = await mutate($('button[type=submit]', f),
      () => sb.rpc('add_stock', { p_name: name, p_units: units, p_added_on: date, p_request_id: addRequestId }),
      { form: f, success: `Added ${units} × ${existing ? existing.name : name}` });
    if (!res) return;
    addRequestId = null;
    closeModal('modal-add');
    if (!addingTo && res.data) go(`#c/${res.data}`); // show the component that was just added
  });

  // ─── Lend ───
  const LENDER_KEY = 'robostore-lender';
  let issueRequestId = null;
  let lendingId = null;
  function openIssue(c) {
    if (!c) return;
    const f = $('#form-issue');
    f.reset(); formError(f, ''); issueDate.reset();
    lendingId = c.id;
    $('#modal-issue-title').textContent = `Lend ${c.name}`;
    $('#issue-units').max = c.available_units;
    $('#issue-units-hint').textContent = `${c.available_units} in store`;
    $('#issue-roll-hint').textContent = '';
    $('#issue-lender').value = readPref(LENDER_KEY, '');
    delete f.dataset.rollConfirmed;
    issueRequestId = newRequestId();
    openModal('modal-issue');
  }
  $('#c-lend').addEventListener('click', () => openIssue(currentComponent()));
  $('#issue-roll').addEventListener('input', () => { delete $('#form-issue').dataset.rollConfirmed; $('#issue-roll-hint').textContent = ''; });

  const ROLL_RE = /^\d{3}[A-Z]{3}\d{3}$/;
  $('#form-issue').addEventListener('submit', async (e) => {
    e.preventDefault();
    const f = e.currentTarget;
    const c = state.components.find((x) => x.id === lendingId && !x.binned_at);
    const units = Number($('#issue-units').value);
    const name = $('#issue-name').value.trim().replace(/\s+/g, ' ');
    const roll = $('#issue-roll').value.replace(/\s+/g, '').toUpperCase();
    const lender = $('#issue-lender').value.trim().replace(/\s+/g, ' ');
    const date = issueDate.value();

    if (!c) return formError(f, 'This component is no longer in the list.');
    if (!Number.isInteger(units) || units < 1) return formError(f, 'Enter a whole number of at least 1.');
    if (units > c.available_units) return formError(f, `Only ${c.available_units} in store.`);
    if (!name) return formError(f, 'Enter the full name of the person taking it.');
    if (!roll) return formError(f, 'Enter their roll number.');
    if (!lender) return formError(f, 'Enter your name in "Given by".');
    const dErr = checkDate(date, 'Date'); if (dErr) return formError(f, dErr);
    if (!ROLL_RE.test(roll) && !f.dataset.rollConfirmed) {
      $('#issue-roll-hint').textContent = `"${roll}" doesn't look like a roll number (e.g. 080BEI013). Press "Lend" again to save it anyway.`;
      f.dataset.rollConfirmed = '1';
      return;
    }

    const res = await mutate($('button[type=submit]', f),
      () => sb.rpc('issue_component', {
        p_component_id: c.id, p_units: units, p_borrower_name: name,
        p_roll_number: roll, p_issued_on: date, p_request_id: issueRequestId, p_lent_by: lender,
      }),
      { form: f, success: `Lent ${units} × ${c.name} to ${name}` });
    if (res) { writePref(LENDER_KEY, lender); issueRequestId = null; closeModal('modal-issue'); }
  });

  // ─── Return ───
  let returning = null;
  function openReturn(issue) {
    returning = issue;
    const c = state.components.find((x) => x.id === issue.component_id);
    const f = $('#form-return');
    formError(f, ''); returnDate.reset(); returnDate.setMin(issue.issued_on);
    $('#return-summary').replaceChildren(
      el('strong', { text: issue.borrower_name }), ` (${issue.roll_number}) is giving back `,
      el('strong', { text: `${issue.units} × ${c ? c.name : 'component'}` }),
      `, taken on ${fmtDate(issue.issued_on)}.`);
    openModal('modal-return');
  }
  $('#form-return').addEventListener('submit', async (e) => {
    e.preventDefault();
    const f = e.currentTarget;
    const date = returnDate.value();
    const dErr = checkDate(date, 'Return date', returning.issued_on); if (dErr) return formError(f, dErr);
    const res = await mutate($('button[type=submit]', f),
      () => sb.rpc('return_issue', { p_issue_id: returning.id, p_returned_on: date }),
      { form: f, success: `Returned: ${returning.borrower_name}` });
    if (res) closeModal('modal-return');
  });
  // ─── Confirm dialog ───
  function confirmDialog({ title, body, ok, danger }) {
    return new Promise((resolve) => {
      const m = $('#modal-confirm');
      $('#confirm-title').textContent = title;
      $('#confirm-body').replaceChildren(...[].concat(body).map((b) => (b instanceof Node ? b : el('p', { text: b }))));
      const btn = $('#confirm-ok');
      btn.textContent = ok;
      btn.className = `btn ${danger ? 'btn-danger' : 'btn-primary'}`;
      const done = (v) => {
        btn.removeEventListener('click', onOk);
        observer.disconnect();
        resolve(v);
      };
      const onOk = () => { done(true); closeModal('modal-confirm'); };
      const observer = new MutationObserver(() => { if (m.classList.contains('hidden-section')) done(false); });
      btn.addEventListener('click', onOk);
      openModal('modal-confirm');
      observer.observe(m, { attributes: true, attributeFilter: ['class'] });
      setTimeout(() => $('[data-close].btn', m)?.focus(), 40);
    });
  }

  // ─── Bin / restore / delete ───
  async function binComponent(c) {
    if (c.loaned_units > 0) {
      toast(`"${c.name}" has ${plural(c.loaned_units, 'unit')} on loan. Mark them returned first.`, 'error');
      return;
    }
    if (!await confirmDialog({
      title: 'Move to bin?',
      body: [`"${c.name}" (${plural(c.total_units, 'unit')}) will be taken off the list. You can put it back from the Bin within 60 days.`],
      ok: 'Move to bin',
    })) return;
    await mutate(null, () => sb.rpc('move_to_bin', { p_kind: 'component', p_id: c.id }), { success: `Moved "${c.name}" to the bin` });
  }

  async function binIssue(i, byId) {
    const c = byId.get(i.component_id);
    if (!await confirmDialog({
      title: 'Move this loan to the bin?',
      body: [
        `${i.borrower_name}'s loan (${i.units} × ${c ? c.name : 'component'}, ${fmtDate(i.issued_on)}) will be hidden. You can put it back from the Bin within 60 days.`,
        i.returned_on ? '' : "It hasn't been returned yet. Binning it counts the units as back in the store.",
      ].filter(Boolean),
      ok: 'Move to bin',
    })) return;
    await mutate(null, () => sb.rpc('move_to_bin', { p_kind: 'issue', p_id: i.id }), { success: 'Loan moved to the bin' });
  }

  $('#c-bin').addEventListener('click', () => { const c = currentComponent(); if (c) binComponent(c); });
  $('#c-delete').addEventListener('click', () => { const c = currentComponent(); if (c) deleteComponent(c); });

  async function restore(kind, id, label, button) {
    await mutate(button, () => sb.rpc('restore_from_bin', { p_kind: kind, p_id: id }), { success: `Put back ${label}` });
  }

  async function deleteComponent(c) {
    if (c.loaned_units > 0) {
      toast(`"${c.name}" has ${plural(c.loaned_units, 'unit')} on loan. Mark them returned first.`, 'error');
      return;
    }
    const records = state.issues.filter((i) => i.component_id === c.id).length;
    if (!await confirmDialog({
      title: 'Delete permanently?',
      body: [
        el('p', {}, 'This permanently deletes ', el('strong', { text: `"${c.name}"` }),
          records ? ` and its ${plural(records, 'loan record')}.` : '.'),
        "This can't be undone from the site.",
      ],
      ok: 'Delete permanently', danger: true,
    })) return;
    await mutate(null, () => sb.rpc('delete_permanently', { p_kind: 'component', p_id: c.id }), { success: `Deleted "${c.name}"` });
  }

  async function deleteIssue(i, byId) {
    const c = byId.get(i.component_id);
    if (!await confirmDialog({
      title: 'Delete this loan permanently?',
      body: [
        `${i.borrower_name} (${i.roll_number}): ${i.units} × ${c ? c.name : 'component'}, issued ${fmtDate(i.issued_on)}.`,
        i.returned_on || i.binned_at ? '' : "It hasn't been returned yet. Deleting it counts the units as back in the store.",
        "This can't be undone from the site.",
      ].filter(Boolean),
      ok: 'Delete permanently', danger: true,
    })) return;
    await mutate(null, () => sb.rpc('delete_permanently', { p_kind: 'issue', p_id: i.id }), { success: 'Loan deleted' });
  }

  // ─────────────────────────── Export ───────────────────────────
  $('#export-btn').addEventListener('click', (e) => {
    e.stopPropagation();
    const menu = $('#export-menu');
    show(menu, menu.classList.contains('hidden-section'));
    e.currentTarget.setAttribute('aria-expanded', String(!menu.classList.contains('hidden-section')));
  });
  document.addEventListener('click', () => show($('#export-menu'), false));
  for (const b of $$('[data-export]')) b.addEventListener('click', () => exportData(b.dataset.export));

  function download(blob, filename) {
    const a = el('a', { href: URL.createObjectURL(blob), download: filename });
    document.body.append(a); a.click(); a.remove();
    setTimeout(() => URL.revokeObjectURL(a.href), 5000);
  }

  function loadScript(src) {
    return new Promise((resolve, reject) => {
      const s = el('script', { src });
      s.onload = resolve; s.onerror = () => reject(new Error('Could not load the Excel exporter.'));
      document.head.append(s);
    });
  }

  async function exportData(kind) {
    show($('#export-menu'), false);
    const stamp = todayStr();
    const byId = componentById();
    if (kind === 'json') {
      const payload = { exported_at: new Date().toISOString(), components: state.components, issues: state.issues, stock_entries: state.stock };
      download(new Blob([JSON.stringify(payload, null, 2)], { type: 'application/json' }), `robostore-${stamp}.json`);
      return;
    }
    try {
      if (!window.XLSX) await loadScript('vendor/xlsx-0.18.5.full.min.js');
      const X = window.XLSX;
      const stock = state.components.filter((c) => !c.binned_at).map((c) => ({
        Component: c.name, 'Date added': c.date_added, Total: c.total_units, Available: c.available_units, 'On loan': c.loaned_units,
      }));
      const log = state.issues.filter((i) => !i.binned_at).map((i) => ({
        'Issued on': i.issued_on, Borrower: i.borrower_name, 'Roll number': i.roll_number,
        Component: byId.get(i.component_id)?.name || '', Units: i.units, 'Given by': i.lent_by || '',
        Status: i.returned_on ? 'Returned' : 'On loan', 'Returned on': i.returned_on || '',
      }));
      const bin = [
        ...state.components.filter((c) => c.binned_at).map((c) => ({ Type: 'Component', Detail: c.name, Units: c.total_units, 'Moved to bin': c.binned_at })),
        ...state.issues.filter((i) => i.binned_at).map((i) => ({
          Type: 'Loan', Detail: `${i.borrower_name} (${i.roll_number}), ${byId.get(i.component_id)?.name || ''}, issued ${i.issued_on}`,
          Units: i.units, 'Moved to bin': i.binned_at,
        })),
      ];
      const wb = X.utils.book_new();
      const add = (rows, name, header) => {
        const ws = X.utils.json_to_sheet(rows, { header });
        ws['!cols'] = header.map((h) => ({ wch: Math.max(h.length, ...rows.map((r) => String(r[h] ?? '').length)) + 2 }));
        X.utils.book_append_sheet(wb, ws, name);
      };
      add(stock, 'Stock', ['Component', 'Date added', 'Total', 'Available', 'On loan']);
      add(log, 'Loans', ['Issued on', 'Borrower', 'Roll number', 'Component', 'Units', 'Given by', 'Status', 'Returned on']);
      add(bin, 'Bin', ['Type', 'Detail', 'Units', 'Moved to bin']);
      X.writeFile(wb, `robostore-${stamp}.xlsx`);
    } catch (e) {
      toast(errMsg(e), 'error');
    }
  }
})();
