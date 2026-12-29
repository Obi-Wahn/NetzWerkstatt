/* NetzWerkstatt – Schüleransicht */
(function () {
  'use strict';
  const { store, api, esc, toast, openModal, closeModal, confirmBox, showNetwork, goalsHTML } = NWCommon;
  const T = NW.TYPES;
  const $ = id => document.getElementById(id);

  // Hinweis im leeren Paket-Protokoll
  // Solange keine Pakete unterwegs waren, ist der Bereich nur eine Zeile hoch
  const LOG_EMPTY = '<div class="log-empty">Noch keine Pakete unterwegs. Sie erscheinen hier, sobald du z. B. einen Ping sendest: Gerät antippen und bei „Testen“ auf „Ping“.</div>';
  // Symbole der Bereichsüberschriften (24×24)
  const AREA_ICO = {
    geraete: '<rect x="3" y="4" width="7" height="6" rx="1"/><rect x="14" y="4" width="7" height="6" rx="1"/><rect x="3" y="14" width="7" height="6" rx="1"/><path d="M14 17h7M17.5 13.5v7"/>',
    einstellen: '<circle cx="12" cy="12" r="3"/><path d="M12 2v3M12 19v3M2 12h3M19 12h3M4.9 4.9l2.1 2.1M17 17l2.1 2.1M4.9 19.1L7 17M17 7l2.1-2.1"/>',
  };
  const areaHead = (k, text) => `<h3 class="area-head"><svg viewBox="0 0 24 24" class="area-ico" aria-hidden="true">${AREA_ICO[k]}</svg><span>${text}</span></h3>`;

  const S = {
    token: store.get('nw_token'),
    me: null,
    task: null,
    net: null,
    selected: null,
    tool: 'move',
    pending: null,
    submitted: false,
    busy: false,
    saveTimer: null,
    drag: null,
    v6: false,   // Arbeitsfläche zeigt IPv6- statt IPv4-Adressen
    tcp: store.get('nw_tcp') === '1', // TCP genau zeigen (Verbindungsaufbau, Bestätigungen)
  };

  // ---------------------------------------------------------------- Bildschirme
  function show(name) {
    for (const s of document.querySelectorAll('.screen')) s.hidden = s.id !== 'screen-' + name;
  }

  // Raumcode aus dem QR-Code übernehmen (…/?raum=1234)
  const roomParam = new URLSearchParams(location.search).get('raum');
  if (roomParam) {
    $('login-room').value = roomParam;
    history.replaceState(null, '', location.pathname);
  }

  // Über die Schulapp-Zentrale geöffnet (…/#zentrale=Einmal-Schlüssel)
  const zMatch = /(?:^#|&)zentrale=([^&]+)/.exec(location.hash);
  const zKey = zMatch ? decodeURIComponent(zMatch[1]) : '';
  if (zKey) history.replaceState(null, '', location.pathname + location.search);
  // Klassen-Zugang der Zentrale: ersetzt den Raumcode (gilt einen Schultag)
  function setTicket(ticket, className) {
    if (ticket) { store.set('nw_ticket', ticket); store.set('nw_ticket_klasse', className || ''); } else { store.del('nw_ticket'); store.del('nw_ticket_klasse'); }
    const on = !!ticket;
    $('login-room').required = !on;
    $('login-room').closest('label').hidden = on;
    $('login-klasse').hidden = !on;
    $('login-klasse').textContent = on ? 'Klasse ' + (className || '') : '';
  }
  setTicket(store.get('nw_ticket'), store.get('nw_ticket_klasse'));

  // Lehrkraft springt aus ihrer Ansicht direkt ins freie Bauen (…/?frei=1)
  const freeParam = new URLSearchParams(location.search).has('frei');
  if (freeParam) history.replaceState(null, '', location.pathname);
  // Aus einer Vorführung direkt zur passenden Aufgabe (…/?aufgabe=webseite)
  const taskParam = new URLSearchParams(location.search).get('aufgabe');
  if (taskParam) history.replaceState(null, '', location.pathname);

  // Geteilte iPads: Wer das Gerät länger nicht benutzt hat, wird beim nächsten Öffnen gefragt,
  // ob noch dieselbe Person davor sitzt. Sonst arbeitet der Nächste im fremden Konto weiter.
  const AWAY = 20 * 60 * 1000;
  let lastMark = 0;
  function markActive() {
    const now = Date.now();
    if (now - lastMark < 30000) return;
    lastMark = now; store.set('nw_last', String(now));
  }
  document.addEventListener('pointerdown', markActive, { passive: true });
  document.addEventListener('keydown', markActive);
  function stillMe(name) {
    return new Promise(resolve => {
      const body = openModal(`<h2 class="modal-title">Bist du ${esc(name)}?</h2>
        <p>Auf diesem Gerät ist <b>${esc(name)}</b> angemeldet. Wenn du jemand anderes bist, melde dich bitte mit deinem eigenen Namen an.</p>
        <div class="row end"><button class="btn ghost" data-r="0">Nein, ich bin jemand anderes</button><button class="btn primary" data-r="1">Ja, ich bin ${esc(name)}</button></div>`);
      document.getElementById('modal-close').hidden = true;
      body.querySelectorAll('button[data-r]').forEach(b => b.addEventListener('click', () => {
        document.getElementById('modal-close').hidden = false;
        closeModal(); resolve(b.dataset.r === '1');
      }));
    });
  }

  async function zentraleLogin() {
    try {
      const r = await api('POST', '/api/zentrale/login', { key: zKey });
      if (r.rolle === 'kind') {
        S.token = r.token; store.set('nw_token', r.token);
        lastMark = 0; markActive(); // gerade in der Zentrale angemeldet: nicht nachfragen
      } else if (r.rolle === 'klasse') {
        setTicket(r.ticket, r.className);
        // Eine Anmeldung aus einer anderen Klasse gilt hier nicht.
        if (S.token && !S.token.startsWith(r.klasse + '.')) { store.del('nw_token'); S.token = null; }
      }
    } catch (e) {
      $('login-error').textContent = e.message;
    }
  }

  async function start() {
    if (zKey) await zentraleLogin();
    if (!S.token) { show('login'); if (roomParam) setTimeout(() => $('login-name').focus(), 50); return; }
    try {
      const me = await api('GET', '/api/me', undefined, S.token);
      const last = Number(store.get('nw_last')) || 0;
      if (!me.preview && Date.now() - last > AWAY && (show('login'), !(await stillMe(me.name)))) {
        store.del('nw_token'); S.token = null;
        show('login');
        return;
      }
      markActive();
      setMe(me);
      const free = NWTasks.all().find(t => t.free);
      const wanted = taskParam && NWTasks.byId(taskParam);
      if (freeParam && free && visible(free)) openTask(free.id);
      else if (wanted && visible(wanted)) openTask(wanted.id);
      else showTasks();
    } catch (e) {
      if (e.status === 401) { store.del('nw_token'); S.token = null; }
      show('login');
      if (e.offline) $('login-error').textContent = e.message;
    }
  }

  $('login-form').addEventListener('submit', async ev => {
    ev.preventDefault();
    $('login-error').textContent = '';
    try {
      const r = await api('POST', '/api/login', { name: $('login-name').value, room: $('login-room').value, code: $('login-code').value, ticket: store.get('nw_ticket') || undefined });
      S.token = r.token;
      store.set('nw_token', r.token);
      lastMark = 0; markActive();
      setMe(await api('GET', '/api/me', undefined, S.token));
      $('login-code').value = '';
      if (r.newCode) toast(`Dein Code ist gespeichert, ${r.name}. Merke ihn dir gut!`, 'ok');
      else if (r.returning) toast(`Willkommen zurück, ${r.name}!`);
      const wanted = taskParam && NWTasks.byId(taskParam);
      if (wanted && visible(wanted)) openTask(wanted.id); else showTasks();
    } catch (e) {
      if (e.status === 410) setTicket(null); // Klassen-Zugang abgelaufen
      $('login-error').textContent = e.message;
    }
  });

  $('btn-logout').addEventListener('click', async () => {
    if (!(await confirmBox('Wirklich abmelden? Deine Arbeit bleibt gespeichert. Du kannst dich mit demselben Namen und deinem Code wieder anmelden.', 'Abmelden'))) return;
    store.del('nw_token');
    S.token = null; S.me = null;
    $('login-name').value = ''; $('login-room').value = ''; $('login-code').value = '';
    show('login');
  });

  async function refreshMe() {
    try { setMe(await api('GET', '/api/me', undefined, S.token)); } catch (e) { /* später erneut */ }
  }

  /** Eigenen Stand übernehmen: freigeschaltete und eigene Aufgaben der Lehrkraft. */
  function setMe(me) {
    S.me = me;
    // Im Baukasten der Lehrkraft führt ein Knopf zurück zur Lehreransicht
    $('btn-teacher').hidden = $('btn-teacher-tasks').hidden = !(me && me.preview);
    NWEigene.install(me.customTasks || []);
  }
  // Nur Aufgaben, die die Lehrkraft freigeschaltet hat (im Baukasten der Lehrkraft alle)
  const visible = t => !!(S.me && (S.me.preview || (S.me.unlocked && S.me.unlocked[t.id])));

  // Die Übersicht fragt regelmäßig nach, damit neu freigeschaltete Aufgaben ohne Neuladen erscheinen.
  let listSig = '';
  setInterval(async () => {
    if (document.hidden || $('screen-tasks').hidden || !S.token) return;
    await refreshMe();
    const sig = JSON.stringify(S.me);
    if (sig !== listSig) showTasks();
  }, 6000);

  function showTasks() {
    show('tasks');
    listSig = JSON.stringify(S.me);
    $('who').textContent = S.me ? S.me.name + (S.me.className ? ' · ' + S.me.className : '') : '';
    $('preview-note').hidden = !(S.me && S.me.preview);
    // Vorführungen erst, wenn die Lehrkraft mindestens eine freigegeben hat
    $('btn-demos').hidden = !(S.me && (S.me.allDemos || Object.keys(S.me.demos || {}).length));
    const list = $('task-list');
    list.innerHTML = '';
    let shown = 0;
    for (const g of NWTasks.GROUPS) {
      const items = NWTasks.all().filter(t => t.group === g.id && visible(t));
      shown += items.length;
      if (!items.length) continue;
      const sec = document.createElement('section');
      sec.className = 'task-group';
      const graded = items.filter(t => !t.free);
      const done = graded.filter(t => S.me && S.me.works[t.id] && S.me.works[t.id].submitted).length;
      sec.innerHTML = `<h3 class="group-title">${esc(g.title)}${graded.length ? `<span class="group-count ${done === graded.length ? 'all' : ''}">${done} von ${graded.length} abgegeben</span>` : ''}</h3><div class="task-grid"></div>`;
      const grid = sec.querySelector('.task-grid');
      for (const t of items) {
        const w = S.me && S.me.works[t.id];
        const status = w ? (w.submitted ? '<span class="badge ok">abgegeben ✓</span>' : '<span class="badge">angefangen</span>') : '<span class="badge new">neu</span>';
        const sol = S.me && S.me.released[t.id] ? '<span class="badge sol">Musterlösung</span>' : '';
        const b = document.createElement('button');
        b.className = 'task-tile' + (t.free ? ' free' : '') + (t.custom ? ' custom' : '') + (w && w.submitted ? ' done' : '');
        b.innerHTML = `<div class="tile-num">${t.free ? '∞' : t.num}</div><div class="tile-body"><h4>${esc(t.title)}</h4><p>${esc(t.intro)}</p><div class="tile-meta">${NWStufen.stars(t) ? `<span class="stars" title="Anspruch: ${t.level} von 3">${NWStufen.stars(t)}</span>` : ''}${t.free ? '' : status}${sol}${t.goals.length ? `<span class="muted small">${t.goals.length} Ziele</span>` : ''}</div></div>`;
        b.addEventListener('click', () => openTask(t.id));
        grid.appendChild(b);
      }
      list.appendChild(sec);
    }
    $('no-tasks').hidden = shown > 0;
  }

  // ---------------------------------------------------------------- Aufgabe öffnen
  async function openTask(id) {
    NWView.resetZoom($('canvas'));
    const task = NWTasks.byId(id);
    if (!task) { toast('Diese Aufgabe gibt es nicht mehr.', 'error'); showTasks(); return; }
    let saved = null;
    try { saved = await api('GET', '/api/work/' + encodeURIComponent(id), undefined, S.token); } catch (e) {
      if (e.status === 401) { show('login'); return; }
      toast(e.message, 'error');
    }
    S.task = task;
    S.net = saved && saved.network ? saved.network : task.start();
    if (!S.net.events) S.net.events = [];
    S.submitted = !!(saved && saved.submitted);
    S.onServer = !!(saved && saved.network);
    S.selected = null; S.pending = null; S.netKind = null; S.goalPrev = null;
    setTool('move');
    document.querySelector('.side').classList.remove('task-open');
    $('task-title').textContent = task.title;
    $('task-intro').textContent = task.intro;
    $('task-tip').textContent = task.tip || '';
    // Schwierigkeitsgrad: neue Aufgaben beginnen mit der zuletzt gewählten Stufe
    if (!task.free && !saved) { const last = store.get('nw_stufe'); if (NWStufen.valid(last)) S.net.level = last; }
    applyLevel(true);
    $('task-think').textContent = task.think || '';
    $('task-think-wrap').hidden = !task.think;
    $('btn-submit').hidden = !!task.free;
    resetLog();
    $('save-state').textContent = '';
    show('editor');
    updateSolutionButton();
    renderAll();
    // Neue Aufgabe: Aufgabentext von oben an zeigen (nicht dort, wo die letzte Aufgabe gerollt war)
    document.querySelector('.side').scrollTop = 0;
  }

  $('btn-teacher').addEventListener('click', async ev => {
    // Erst speichern, dann zur Lehreransicht wechseln
    ev.preventDefault();
    await flushSave();
    // Zurück zu derselben Aufgabe in der Lehreransicht
    location.href = S.task && !S.task.free ? 'lehrer.html?aufgabe=' + encodeURIComponent(S.task.id) : 'lehrer.html';
  });

  $('btn-back2').addEventListener('click', () => $('btn-back').click());
  $('btn-back').addEventListener('click', async () => {
    await flushSave();
    await refreshMe();
    showTasks();
  });

  function updateSolutionButton() {
    // Die Lehrkraft (Baukasten, Ausprobieren) kann jede Musterlösung ansehen
    $('btn-solution').hidden = !(S.task && S.task.solution && S.me && (S.me.preview || S.me.released[S.task.id]));
  }

  $('btn-solution').addEventListener('click', () => {
    const sol = S.task.solution();
    NWDetails.open('Musterlösung: ' + S.task.title, S.task, sol, { solution: true, intro: '<p class="muted">Vergleiche mit deinem Netzwerk. Es gibt oft mehrere richtige Lösungen!</p>' });
  });

  // ---------------------------------------------------------------- Neu anfangen
  $('btn-reset').addEventListener('click', async () => {
    if (readOnly()) return;
    const text = S.task.free
      ? 'Willst du wirklich neu anfangen? Alle Geräte und Verbindungen auf der Arbeitsfläche werden gelöscht.'
      : 'Willst du die Aufgabe wirklich neu anfangen? Alles, was du gebaut und eingestellt hast, wird gelöscht und die Aufgabe beginnt wieder wie am Anfang.';
    if (!(await confirmBox(text, 'Ja, neu anfangen', true))) return;
    if (readOnly() || $('screen-editor').hidden) return;
    const before = NW.clone(S.net), task = S.task;
    S.net = task.start();
    if (!S.net.events) S.net.events = [];
    if (before.level) S.net.level = before.level; // Neu anfangen behält den Schwierigkeitsgrad
    S.selected = null; S.pending = null; S.netKind = null;
    setTool('move');
    resetLog();
    renderAll(); scheduleSave();
    toast('Die Aufgabe beginnt wieder von vorn.', 'ok', { label: 'Rückgängig', run: () => {
      if (readOnly() || S.task !== task || $('screen-editor').hidden) return;
      S.net = before; S.selected = null; S.goalPrev = null; renderAll(); scheduleSave();
      toast('Dein altes Netzwerk ist wieder da.', 'ok');
    } });
  });

  // ---------------------------------------------------------------- Speichern
  function scheduleSave() {
    if (S.task && S.task.free && !S.token) return;
    if (readOnly()) return; // abgegeben: Tests nach der Abgabe ändern die Abgabe nicht
    $('save-state').textContent = 'Speichert …';
    $('save-state').className = 'save-state';
    clearTimeout(S.saveTimer);
    S.saveTimer = setTimeout(save, 700);
  }
  async function save(leaving) {
    S.saveTimer = null;
    try {
      await api('PUT', '/api/work/' + encodeURIComponent(S.task.id), { network: S.net }, S.token, leaving ? { keepalive: true } : undefined);
      S.onServer = true; S.savedAt = Date.now();
      $('save-state').textContent = 'Gespeichert ✓';
      $('save-state').className = 'save-state ok';
    } catch (e) {
      $('save-state').textContent = e.offline ? 'Nicht gespeichert – keine Verbindung' : 'Nicht gespeichert';
      $('save-state').className = 'save-state bad';
      if (e.status === 401) toast('Du bist nicht mehr angemeldet. Bitte melde dich neu an.', 'error');
    }
  }
  async function flushSave() {
    if (S.saveTimer) { clearTimeout(S.saveTimer); await save(); }
  }
  // Beim Verlassen sofort speichern: Tab schließen, App wechseln oder iPad sperren.
  // Das iPad meldet nur „pagehide“ und „visibilitychange“, nicht „beforeunload“.
  function saveOnLeave() { if (S.saveTimer) { clearTimeout(S.saveTimer); save(true); } }
  window.addEventListener('pagehide', saveOnLeave);
  window.addEventListener('beforeunload', saveOnLeave);
  document.addEventListener('visibilitychange', () => { if (document.hidden) saveOnLeave(); });

  // ---------------------------------------------------------------- Abgeben
  $('btn-submit').addEventListener('click', async () => {
    const res = NWTasks.evaluate(S.task, S.net);
    const open = res.filter(x => !x).length;
    if (open && !(await confirmBox(`Es ${open === 1 ? 'ist noch 1 Ziel' : `sind noch ${open} Ziele`} offen. Trotzdem abgeben?`, 'Trotzdem abgeben'))) return;
    try {
      await api('PUT', '/api/work/' + encodeURIComponent(S.task.id), { network: S.net, submitted: true }, S.token);
      S.onServer = true; S.savedAt = Date.now();
      S.submitted = true;
      S.selected = null;
      toast('Abgegeben! Deine Lehrkraft kann dein Netzwerk jetzt sehen.', 'ok');
      renderAll();
    } catch (e) { toast(e.message, 'error'); }
  });

  $('btn-unsubmit').addEventListener('click', async () => {
    try {
      await api('PUT', '/api/work/' + encodeURIComponent(S.task.id), { submitted: false }, S.token);
      S.submitted = false;
      renderAll();
    } catch (e) { toast(e.message, 'error'); }
  });

  // ---------------------------------------------------------------- Palette und Werkzeuge
  // Geräteleiste nach Art sortiert; [Typ, Name, Funktion, ohne die der Eintrag ausgeblendet ist]
  // Einträge mit „tool:“ sind Verbindungswerkzeuge, alle anderen legen ein Gerät an.
  const PALETTE = [
    ['endgeraete', 'Endgeräte', [['pc', 'PC'], ['laptop', 'Laptop', 'wlan'], ['tablet', 'Tablet'], ['smartphone', 'Smart\u00adphone'], ['headset', 'Kopf\u00adhörer', 'pan']]],
    ['aktiv', 'Aktive Komponenten', [['switch', 'Switch'], ['ap', 'Access Point', 'wlan'], ['router', 'Router']]],
    ['verbindungen', 'Verbindungen (passiv)', [['tool:kabel', 'Netz\u00adwerk\u00adkabel'], ['tool:glasfaser', 'Glas\u00adfaser', 'netzarten'], ['tool:wlan', 'WLAN', 'wlan'], ['tool:bluetooth', 'Blue\u00adtooth', 'pan'], ['bus', 'Bus-Kabel', 'topologie']]],
    ['server', 'Server', [['server', 'Server'], ['server:web', 'Web\u00adserver', 'web'], ['server:dns', 'DNS-Server', 'web'], ['server:mail', 'Mail\u00adserver', 'dienste'], ['server:video', 'Video\u00adserver', 'dienste'], ['server:call', 'Telefonie-Server', 'dienste'], ['server:game', 'Spiele-Server', 'dienste']]],
    ['internet', 'Internet', [['isp', 'Internet\u00adanbieter', 'internet'], ['rz', 'Rechen\u00adzentrum', 'internet']]],
  ];
  // Server mit eingeschaltetem Dienst (Name und Dienst ab Werk)
  const SERVER_PRESETS = {
    web: { name: 'Webserver', title: 'Willkommen!' },
    dns: { name: 'DNS-Server' },
    mail: { name: 'Mailserver' },
    video: { name: 'Videoserver' },
    call: { name: 'Telefonie-Server' },
    game: { name: 'Spiele-Server' },
  };
  // Symbole der Verbindungswerkzeuge (24×24)
  const TOOL_ICONS = {
    kabel: '<path d="M4 20c4 0 4-8 8-8s4-8 8-8"/><rect x="2" y="17" width="5" height="5" rx="1"/><rect x="17" y="2" width="5" height="5" rx="1"/>',
    glasfaser: '<path d="M3 18c5 0 5-6 9-6s4-6 9-6"/><circle cx="3" cy="18" r="1.6"/><circle cx="21" cy="6" r="1.6"/><path d="M12 3v2M7.5 5l1 1.6M16.5 5l-1 1.6"/>',
    wlan: '<path d="M2 9a15 15 0 0 1 20 0M5.5 12.5a10 10 0 0 1 13 0M9 16a5 5 0 0 1 6 0"/><circle cx="12" cy="19.5" r="1.2"/>',
    bluetooth: '<path d="M7 7l10 10-5 4V3l5 4L7 17"/>',
  };
  const TOOL_TITLES = {
    kabel: 'Zwei Geräte mit einem Netzwerkkabel verbinden',
    glasfaser: 'Zwei Gebäude mit einer Glasfaserleitung quer durch die Stadt verbinden',
    wlan: 'Gerät per WLAN mit einem Access Point oder Router verbinden',
    bluetooth: 'Gerät per Bluetooth mit Kopfhörern koppeln',
  };
  // Eingeklappte Kategorien merkt sich der Browser (nur Bequemlichkeit, darf fehlen)
  const palClosed = new Set();
  try { (JSON.parse(store.get('nw_palette_zu') || '[]') || []).forEach(k => palClosed.add(k)); } catch (e) { /* ohne Speicher */ }
  const palette = $('palette');
  function renderPalette() {
    const groups = PALETTE.map(([id, title, items]) => [id, title, items.filter(([, , f]) => !f || has(f))]).filter(g => g[2].length);
    const btn = ([t, l]) => {
      const plain = esc(l.replace(/\u00ad/g, ''));
      if (t.startsWith('tool:')) {
        const tool = t.slice(5);
        return `<button class="pal-btn pal-tool${S.tool === tool ? ' active' : ''}" data-tool="${tool}" aria-pressed="${S.tool === tool}" title="${esc(TOOL_TITLES[tool])}"><svg viewBox="0 0 24 24" class="ti" aria-hidden="true">${TOOL_ICONS[tool]}</svg><span>${esc(l)}</span></button>`;
      }
      return `<button class="pal-btn" data-type="${t}" title="${plain} hinzufügen">${NWView.iconSVG(t.split(':')[0], 30)}<span>${esc(l)}</span></button>`;
    };
    const html = areaHead('geraete', 'Geräte und Kabel') + groups.map(([id, title, items]) => {
      const zu = palClosed.has(id);
      return `<section class="pal-group${zu ? ' zu' : ''}" data-group="${id}"><button class="palette-title" data-group="${id}" aria-expanded="${!zu}" title="${zu ? 'Aufklappen' : 'Einklappen'}"><span>${esc(title)}</span><svg viewBox="0 0 24 24" class="chev" aria-hidden="true"><path d="M6 9l6 6 6-6"/></svg></button>` +
        `<div class="pal-items">${items.map(btn).join('')}</div></section>`;
    }).join('');
    if (palette.dataset.sig !== html) { palette.innerHTML = html; palette.dataset.sig = html; }
  }
  /** Werkzeuge, Geräte und Anzeigen passend zur Aufgabe ein- und ausblenden. */
  function applyFeatures() {
    S.feat = NWTasks.featuresFor(S.task, S.net);
    renderPalette();
    document.querySelector('.addr-switch').hidden = !has('v6');
    if (!has('v6') && S.v6) document.querySelector('[data-addr="v4"]').click();
    if ((S.tool === 'glasfaser' && !has('netzarten')) || (S.tool === 'wlan' && !has('wlan')) || (S.tool === 'bluetooth' && !has('pan'))) setTool('move');
    $('netkinds').hidden = !has('netzarten');
  }
  palette.addEventListener('click', ev => {
    const head = ev.target.closest('.palette-title');
    if (head) {
      const id = head.dataset.group;
      if (palClosed.has(id)) palClosed.delete(id); else palClosed.add(id);
      store.set('nw_palette_zu', JSON.stringify([...palClosed]));
      renderPalette();
      return;
    }
    const b = ev.target.closest('.pal-btn');
    if (!b || readOnly()) return;
    // Verbindungswerkzeug: noch einmal antippen schaltet zurück auf „Auswählen“
    if (b.dataset.tool) { setTool(S.tool === b.dataset.tool ? 'move' : b.dataset.tool); return; }
    // Gerade aus der Leiste gezogen: das Gerät liegt schon auf der Arbeitsfläche
    if (palDragDone && ev.timeStamp - palDragDone < 600) { palDragDone = 0; return; }
    addFromPalette(b.dataset.type);
  });
  /** Gerät aus der Geräteleiste anlegen – an einer freien Stelle oder dort, wo es hingezogen wurde. */
  function addFromPalette(spec, at) {
    const [type, preset] = spec.split(':');
    const p = at ? NWView.clampPos(at.x, at.y, type) : NWView.freeSpot(S.net, type, $('canvas'));
    const d = NW.createDevice(S.net, type, p.x, p.y);
    if (preset && SERVER_PRESETS[preset]) {
      const names = new Set(S.net.devices.map(o => o.name));
      let k = 1;
      while (names.has(SERVER_PRESETS[preset].name + ' ' + k)) k++;
      d.name = SERVER_PRESETS[preset].name + ' ' + k;
      d.services[preset].on = true;
    }
    // In Aufgaben, in denen Adressen von Hand vergeben werden, ist DHCP aus
    if (S.task.manual) NWTasks.manualize({ devices: [d] });
    S.selected = d.id;
    setTool('move');
    renderAll();
    scheduleSave();
  }

  // Geräte aus der Leiste auf die Arbeitsfläche ziehen (Maus und Finger), zusätzlich zum Antippen.
  // Maus: sofort ziehen. Finger: seitlich wegziehen oder kurz gedrückt halten und dann ziehen –
  // so bleiben Leiste und Seite mit dem Finger weiter rollbar.
  let palDrag = null, palDragDone = 0;
  const HOLD_MS = 250;
  function palDragEnd(ev, drop) {
    const g = palDrag;
    if (!g) return;
    palDrag = null;
    clearTimeout(g.timer);
    if (g.ghost) g.ghost.remove();
    $('canvas').classList.remove('drop-ok');
    if (!g.active) return;
    palDragDone = ev.timeStamp || 1;
    if (drop && overCanvas(ev) && S.net && !readOnly()) addFromPalette(g.type, NWView.toWorld($('canvas'), ev));
  }
  function overCanvas(ev) {
    const r = $('canvas').getBoundingClientRect();
    return ev.clientX >= r.left && ev.clientX <= r.right && ev.clientY >= r.top && ev.clientY <= r.bottom;
  }
  function palDragStart(ev) {
    const g = palDrag;
    g.active = true;
    clearTimeout(g.timer);
    try { g.btn.setPointerCapture(g.pid); } catch (e) { /* schon beendet */ }
    const gh = document.createElement('div');
    gh.className = 'pal-ghost';
    gh.setAttribute('aria-hidden', 'true');
    gh.innerHTML = NWView.iconSVG(g.type.split(':')[0], 40);
    document.body.appendChild(gh);
    g.ghost = gh;
    palDragMove(ev);
  }
  function palDragMove(ev) {
    const g = palDrag;
    g.ghost.style.transform = `translate(${ev.clientX}px, ${ev.clientY}px)`;
    $('canvas').classList.toggle('drop-ok', overCanvas(ev));
  }
  palette.addEventListener('pointerdown', ev => {
    const b = ev.target.closest('.pal-btn[data-type]');
    if (palDrag) palDragEnd(ev, false);
    if (!b || readOnly() || !ev.isPrimary || (ev.pointerType === 'mouse' && ev.button !== 0)) return;
    palDrag = { btn: b, type: b.dataset.type, pid: ev.pointerId, x: ev.clientX, y: ev.clientY, touch: ev.pointerType !== 'mouse', active: false, last: ev };
    if (palDrag.touch) palDrag.timer = setTimeout(() => { if (palDrag && !palDrag.active) palDragStart(palDrag.last); }, HOLD_MS);
  });
  palette.addEventListener('pointermove', ev => {
    const g = palDrag;
    if (!g || ev.pointerId !== g.pid) return;
    g.last = ev;
    if (g.active) { palDragMove(ev); return; }
    const dx = ev.clientX - g.x, dy = ev.clientY - g.y;
    if (Math.hypot(dx, dy) < 8) return;
    // Mit dem Finger: seitlich ziehen startet das Ziehen, senkrecht rollt die Seite (dann bricht der Browser ab)
    if (!g.touch || Math.abs(dx) > Math.abs(dy)) palDragStart(ev);
    else { clearTimeout(g.timer); palDrag = null; }
  });
  palette.addEventListener('pointerup', ev => { if (palDrag && ev.pointerId === palDrag.pid) palDragEnd(ev, true); });
  palette.addEventListener('pointercancel', ev => { if (palDrag && ev.pointerId === palDrag.pid) palDragEnd(ev, false); });
  // Während des Ziehens darf die Seite nicht mitrollen (iPad)
  palette.addEventListener('touchmove', ev => { if (palDrag && palDrag.active) ev.preventDefault(); }, { passive: false });
  // Langes Drücken soll kein Kontextmenü öffnen
  palette.addEventListener('contextmenu', ev => { if (ev.target.closest('.pal-btn[data-type]')) ev.preventDefault(); });

  const HINTS = {
    move: 'Tippe ein Gerät oder eine Verbindung an, um es einzustellen und zu testen (z. B. Ping). Geräte kannst du auch verschieben oder aus der Geräteleiste auf die Fläche ziehen. Zum Verbinden tippe in der Geräteleiste z. B. auf „Netzwerkkabel“.',
    kabel: 'Tippe nacheinander auf die zwei Geräte, die du mit einem Kabel verbinden willst.',
    glasfaser: 'Tippe nacheinander auf die zwei Geräte (z. B. Switches in verschiedenen Gebäuden), die eine Glasfaserleitung quer durch die Stadt verbinden soll.',
    wlan: 'Tippe auf einen Access Point oder Router und dann auf ein Tablet, Smartphone oder einen Laptop.',
    bluetooth: 'Tippe auf ein Smartphone, Tablet, einen Laptop oder PC und dann auf die Kopfhörer.',
    delete: 'Tippe auf ein Gerät oder eine Verbindung, um es zu löschen.',
  };
  // Alle Hinweise liegen übereinander in derselben Zeile; nur einer ist sichtbar.
  // So ist die Zeile immer so hoch wie der längste Hinweis, und die Arbeitsfläche
  // springt beim Wechsel des Werkzeugs nicht nach oben oder unten.
  const hintBox = $('tool-hint');
  for (const k of [...Object.keys(HINTS), 'live']) {
    const sp = document.createElement('span');
    sp.dataset.k = k;
    if (k !== 'live') sp.textContent = HINTS[k];
    hintBox.appendChild(sp);
  }
  // Platzhalter für den Hinweis beim zweiten Gerät (mit einem langen Gerätenamen)
  const pendingText = name => `${name} gewählt – tippe jetzt auf das zweite Gerät. Noch einmal antippen öffnet die Einstellungen.`;
  const sizer = document.createElement('span');
  sizer.dataset.k = 'sizer';
  sizer.textContent = pendingText('Webserver Rechenzentrum 1');
  hintBox.appendChild(sizer);
  function showHint(k, text) {
    if (k === 'live') hintBox.querySelector('[data-k="live"]').textContent = text;
    hintBox.querySelectorAll('span').forEach(sp => {
      const on = sp.dataset.k === k;
      sp.classList.toggle('on', on);
      sp.setAttribute('aria-hidden', String(!on));
    });
  }
  function setTool(t) {
    if (!HINTS[t]) t = 'move'; // unbekanntes Werkzeug: lieber Auswählen als gar nichts
    S.tool = t; S.pending = null;
    // Beim Verbinden oder Löschen stört das Einstellungsfenster nur
    if (t !== 'move' && S.selected && S.net) { S.selected = null; renderInspector(); }
    document.querySelectorAll('.tool').forEach(b => b.classList.toggle('active', b.dataset.tool === t));
    renderPalette();
    showHint(t);
    showMode(t);
    if (S.net) renderCanvas();
  }
  // Verbinden und Löschen sind „Modi“: Ein farbiger Rahmen um die Arbeitsfläche und ein Knopf „Fertig“
  // zeigen, dass man gerade nicht einstellt – und wie man wieder zum Einstellen kommt.
  const MODE_NAMES = { kabel: 'Verbinden mit Netzwerkkabel', glasfaser: 'Verbinden mit Glasfaser', wlan: 'Verbinden per WLAN', bluetooth: 'Koppeln per Bluetooth', delete: 'Löschen' };
  function showMode(t) {
    const m = MODE_NAMES[t];
    const wrap = document.querySelector('.canvas-wrap');
    wrap.classList.toggle('mode-connect', !!m && t !== 'delete');
    wrap.classList.toggle('mode-delete', t === 'delete');
    $('mode-chip').hidden = !m;
    $('mode-chip').textContent = m ? 'Modus: ' + m : '';
    $('tool-done').hidden = !m;
    $('tool-done-lbl').textContent = t === 'delete' ? 'Fertig mit Löschen' : 'Fertig mit Verbinden';
    $('tool-done').title = 'Zurück zu „Auswählen“: Geräte antippen, einstellen und testen';
    if (!S.selected) renderInspectorBody();
  }
  $('tool-done').addEventListener('click', () => setTool('move'));
  // Nur die Werkzeugknöpfe (der Knopf „Fertig“ hat kein data-tool und schaltet selbst zurück)
  document.querySelectorAll('.tool[data-tool]').forEach(b => b.addEventListener('click', () => {
    if (readOnly() && b.dataset.tool !== 'move') return;
    setTool(b.dataset.tool);
  }));

  // Umschalter: Adressen auf der Arbeitsfläche als IPv4 oder IPv6 anzeigen
  document.querySelectorAll('[data-addr]').forEach(b => b.addEventListener('click', () => {
    S.v6 = b.dataset.addr === 'v6';
    document.querySelectorAll('[data-addr]').forEach(x => { x.classList.toggle('on', x === b); x.setAttribute('aria-pressed', String(x === b)); });
    if (S.net) renderCanvas();
  }));

  function readOnly() { return S.submitted && !S.task.free; }

  // ---------------------------------------------------------------- Zeichnen
  function renderCanvas() {
    const kinds = NW.netKinds(S.net);
    if (S.netKind && !kinds.some(k => k.kind === S.netKind)) S.netKind = null;
    const highlight = new Set();
    kinds.filter(k => k.kind === S.netKind).forEach(k => k.devices.forEach(id => highlight.add(id)));
    NWView.render($('canvas'), S.net, { selected: S.selected, pending: S.pending, highlight, v6: S.v6, fit: true });
    renderNetKinds(kinds);
    positionInspector();
  }

  /** Anzeige unten auf der Arbeitsfläche: Welche Netzarten (PAN, LAN, MAN, WAN) stecken im Aufbau? */
  function renderNetKinds(kinds) {
    const box = $('netkinds');
    const order = ['PAN', 'LAN', 'MAN', 'WAN'].filter(k => kinds.some(x => x.kind === k));
    let h = '<span class="nk-title">Netzarten:</span>';
    if (!order.length) h += '<span class="nk-none">noch keine – verbinde Geräte miteinander</span>';
    h += order.map(k => {
      const n = kinds.filter(x => x.kind === k).length;
      return `<button class="nk-chip nk-${k}${S.netKind === k ? ' on' : ''}" data-kind="${k}" aria-pressed="${S.netKind === k}">${k}${n > 1 ? ' ×' + n : ''}</button>`;
    }).join('');
    if (S.netKind) {
      const info = NW.NET_KINDS[S.netKind];
      const why = kinds.filter(x => x.kind === S.netKind).map(x => esc(x.why)).join('<br>');
      h += `<div class="nk-info"><b>${S.netKind} – ${esc(info.name)}</b><br>${esc(info.text)}<br><span class="nk-why">${why}</span></div>`;
    }
    const sig = h;
    if (box.dataset.sig !== sig) { box.innerHTML = h; box.dataset.sig = sig; }
  }
  $('netkinds').addEventListener('click', ev => {
    const b = ev.target.closest('[data-kind]');
    if (!b) return;
    S.netKind = S.netKind === b.dataset.kind ? null : b.dataset.kind;
    renderCanvas();
  });

  function renderAll() {
    applyFeatures();
    applyLevel();
    renderCanvas();
    renderGoals();
    renderInspector();
    $('readonly-banner').hidden = !readOnly();
    $('btn-submit').disabled = readOnly();
    $('btn-reset').disabled = readOnly();
    updateNextStep();
    document.body.classList.toggle('is-readonly', readOnly());
    updatePalUp();
  }

  // ---------------------------------------------------------------- Schwierigkeitsgrad
  const level = () => (S.task && !S.task.free ? NWStufen.of(S.net) : 'mittel');
  /** Stufe anzeigen: Auswahl, Tipp und 💡-Vorschläge (über die Klasse am body). */
  function applyLevel(changed) {
    const lv = level();
    const pick = $('level-pick');
    $('level-wrap').hidden = !!S.task.free;
    $('level-text').textContent = (NWStufen.LEVELS.find(l => l.id === lv) || {}).text || '';
    pick.innerHTML = NWStufen.LEVELS.map(l => `<button data-level="${l.id}" class="${l.id === lv ? 'on' : ''}" aria-pressed="${l.id === lv}" title="${esc(l.text)}" ${readOnly() ? 'disabled' : ''}>${esc(l.label)}</button>`).join('');
    for (const l of NWStufen.LEVELS) document.body.classList.toggle('stufe-' + l.id, l.id === lv);
    $('task-tip-wrap').hidden = !S.task.tip || lv === 'schwer';
    if (changed) $('task-tip-wrap').open = lv === 'leicht';
  }
  $('level-pick').addEventListener('click', ev => {
    const b = ev.target.closest('button[data-level]');
    if (!b || readOnly() || !S.task || S.task.free) return;
    S.net.level = b.dataset.level;
    store.set('nw_stufe', b.dataset.level);
    applyLevel(true);
    renderAll();
    scheduleSave();
  });

  function renderGoals() {
    const res = NWTasks.evaluate(S.task, S.net);
    const next = level() === 'leicht' ? res.findIndex(x => !x) : -1;
    const now = res.findIndex(x => !x); // das Ziel, das jetzt dran ist (auf jeder Stufe)
    const done = res.filter(Boolean).length;
    // Gerade erreichte Ziele erkennen, um den Wechsel zum nächsten Ziel deutlich zu zeigen
    const prev = S.goalPrev;
    const fresh = prev && prev.length === res.length && !readOnly() ? res.map((x, i) => x && !prev[i]) : res.map(() => false);
    S.goalPrev = res;
    // Kompakt (Gerät gewählt): erreichte Ziele als eine Zeile zusammengefasst, offene ausgeschrieben
    const sum = done && done < res.length ? `<li class="sum">✓ ${done} von ${res.length} Zielen erreicht</li>` : '';
    const anyFresh = fresh.some(Boolean);
    $('goals').innerHTML = sum + S.task.goals.map((g, i) => {
      const h = i === next ? NWStufen.help(S.task, i) : '';
      const cls = [res[i] ? 'done' : '', i === next ? 'next' : '', i === now ? 'now' : '', fresh[i] ? 'fresh' : '', anyFresh && i === now ? 'fresh-now' : ''].filter(Boolean).join(' ');
      const tag = i === now ? '<span class="goal-tag">Jetzt dran</span>' : '';
      return `<li class="${cls}">${tag}${esc(g.text)}${h ? `<span class="goal-help">👉 ${esc(h)}</span>` : ''}</li>`;
    }).join('');
    S.allDone = !!(S.task.goals.length && res.every(Boolean));
    $('all-done').hidden = !S.allDone || readOnly();
    // Kurzfassung, solange ein Gerät eingestellt wird: Fortschritt und das nächste offene Ziel
    const open = S.task.goals[now];
    const bar = `<span class="mini-bar" aria-hidden="true">${res.map((x, i) => `<i class="${x ? 'done' : ''}${i === now ? ' now' : ''}"></i>`).join('')}</span>`;
    $('task-mini').innerHTML = !S.task.goals.length ? '' : `<span class="mini-prog${open ? '' : ' ok'}">${open ? `${done} von ${res.length} Zielen geschafft` : '✓ Alle Ziele erreicht'}${bar}</span>`
      + (open ? `<span class="mini-next${anyFresh ? ' fresh-now' : ''}"><b class="mini-label">Als Nächstes${S.task.goals.length > 1 ? ` (Ziel ${now + 1})` : ''}:</b> ${esc(open.text)}${next >= 0 && NWStufen.help(S.task, next) ? `<span class="goal-help">👉 ${esc(NWStufen.help(S.task, next))}</span>` : ''}</span>` : '')
      + `<button type="button" class="mini-open" data-act-task="open"><span class="when-zu">Ganze Aufgabe zeigen ▾</span><span class="when-auf">Aufgabe wieder kürzen ▴</span></button>`;
    // Ziel geschafft: kurze Meldung mit dem nächsten Ziel (beim Erreichen aller Ziele übernimmt „Jetzt abgeben“)
    if (anyFresh && open) toast(`✓ Ziel geschafft! Als Nächstes: ${open.text}`, 'ok goal');
    else if (anyFresh && S.allDone && !S.task.free) toast('✓ Alle Ziele erreicht! Du kannst jetzt abgeben.', 'ok goal');
    renderQuiz();
    updateCardMore();
    updateNextStep();
  }

  // Alle Ziele erreicht: „Abgeben“ hervorheben; nach dem Abgeben ist „Zurück zu den Aufgaben“ der nächste Schritt
  function updateNextStep() {
    const ready = !readOnly() && !S.task.free && S.allDone;
    $('btn-submit').textContent = readOnly() ? 'Abgegeben ✓' : ready ? '✓ Jetzt abgeben' : 'Abgeben';
    $('btn-submit').classList.toggle('ready', ready);
    $('btn-submit').classList.toggle('sent', readOnly());
    $('btn-back').classList.toggle('next', readOnly());
  }

  // Ist die Aufgabe kompakt und passt nicht ganz hinein, zeigt ein Hinweis unten, dass es weitergeht
  function updateCardMore() {
    const card = $('task-card'), more = $('card-more');
    more.hidden = true;
    if (!document.querySelector('.side.has-sel') || getComputedStyle(card).overflowY !== 'auto') return;
    more.hidden = card.scrollTop + card.clientHeight >= card.scrollHeight - 4;
  }
  $('task-card').addEventListener('scroll', updateCardMore, { passive: true });
  window.addEventListener('resize', updateCardMore);
  $('card-more').addEventListener('click', () => {
    const card = $('task-card');
    card.scrollTo({ top: card.scrollHeight, behavior: 'smooth' });
  });

  // ---------------------------------------------------------------- Zuordnungsaufgabe (z. B. TCP oder UDP?)
  function renderQuiz() {
    const q = S.task.quiz, box = $('quiz');
    box.hidden = !q;
    if (!q) return;
    const ans = S.net.quiz || {};
    const ro = readOnly();
    let h = `<h4>${esc(q.title)}</h4>`;
    for (const it of q.items) {
      h += `<div class="quiz-row"><span>${esc(it.text)}</span><div class="seg" role="group" aria-label="${esc(it.text)}">` +
        q.options.map(o => `<button class="${ans[it.id] === o ? 'on' : ''}" data-quiz="${esc(it.id)}" data-opt="${esc(o)}" aria-pressed="${ans[it.id] === o}" ${ro ? 'disabled' : ''}>${esc(o)}</button>`).join('') +
        '</div></div>';
    }
    const done = q.items.filter(it => ans[it.id]).length;
    const right = q.items.filter(it => ans[it.id] === it.answer).length;
    if (done === q.items.length) h += right === done
      ? '<div class="quiz-result ok">Alles richtig zugeordnet!</div>'
      : `<div class="quiz-result">${right} von ${done} richtig. Überlege noch einmal: Was ist hier wichtiger – dass alles vollständig ankommt oder dass es schnell geht?</div>`;
    else h += `<p class="muted small">${done} von ${q.items.length} zugeordnet.</p>`;
    box.innerHTML = h;
  }

  $('quiz').addEventListener('click', ev => {
    const b = ev.target.closest('[data-quiz]');
    if (!b || readOnly()) return;
    if (!S.net.quiz) S.net.quiz = {};
    S.net.quiz[b.dataset.quiz] = b.dataset.opt;
    renderGoals(); scheduleSave();
  });

  // ---------------------------------------------------------------- Zeiger (Maus, Finger, Stift)
  const canvas = $('canvas');
  // Vergrößern: Knöpfe auf der Fläche, zwei Finger oder Strg + Mausrad; vergrößert verschiebt ein Finger auf freier Fläche
  NWView.enableZoom(canvas, { buttons: document.querySelector('.canvas-wrap') });
  // Antippen der freien Fläche bei Zoom: erst beim Loslassen auswerten, denn es könnte ein Verschieben werden
  let bgTap = null;
  // Löschen erst beim Loslassen: Beginnt auf einem Gerät ein Zwei-Finger-Zoom, wird nichts gelöscht
  let delTap = null;
  // Erstes Gerät beim Verbinden: Wird daraus gleich ein Zwei-Finger-Zoom, gilt es nicht als gewählt
  let pendingTap = null;
  canvas.addEventListener('pointerup', ev => {
    const t = bgTap; bgTap = null;
    const del = delTap; delTap = null;
    if (NWView.pinching(canvas)) return;
    if (del && del.pid === ev.pointerId) { del.run(); return; }
    if (!t || NWView.panMoved(canvas)) return;
    if (t === 'pending') { S.pending = null; showHint(S.tool); renderCanvas(); }
    else { S.selected = null; renderCanvas(); renderInspector(); }
  });
  canvas.addEventListener('pointerdown', ev => {
    if (NWView.pinching(canvas)) {
      cancelDrag(); bgTap = null; delTap = null;
      if (pendingTap && S.pending === pendingTap.id && ev.timeStamp - pendingTap.t < 400) { S.pending = null; showHint(S.tool); renderCanvas(); }
      pendingTap = null;
      return;
    }
    bgTap = null; delTap = null;
    if (S.busy) return;
    if (ev.target.closest('[data-topo]')) { showTopoInfo(); return; }
    const devEl = ev.target.closest('[data-dev]');
    const linkEl = ev.target.closest('[data-link]');
    const p = NWView.toWorld(canvas, ev);

    if (S.tool === 'move' || readOnly()) {
      if (devEl) {
        const d = NW.dev(S.net, devEl.dataset.dev);
        S.drag = { id: d.id, sx: p.x, sy: p.y, ox: d.x, oy: d.y, moved: false, pid: ev.pointerId };
        canvas.setPointerCapture(ev.pointerId);
      } else if (linkEl) {
        S.selected = linkEl.dataset.link; renderCanvas(); renderInspector();
      } else if (NWView.zoomLevel(canvas) > 1) {
        bgTap = 'select';
      } else {
        S.selected = null; renderCanvas(); renderInspector();
      }
      return;
    }
    if (S.tool === 'kabel' || S.tool === 'glasfaser' || S.tool === 'wlan' || S.tool === 'bluetooth') {
      // Eine vorhandene Verbindung antippen: direkt einstellen, ohne erst „Auswählen“ zu wählen
      if (!devEl && linkEl && !S.pending) {
        setTool('move');
        S.selected = linkEl.dataset.link; renderCanvas(); renderInspector();
        return;
      }
      if (!devEl && NWView.zoomLevel(canvas) > 1) { bgTap = 'pending'; return; }
      if (!devEl) { S.pending = null; showHint(S.tool); renderCanvas(); return; }
      const id = devEl.dataset.dev;
      if (!S.pending) {
        S.pending = id;
        pendingTap = { id, t: ev.timeStamp };
        showHint('live', pendingText(NW.dev(S.net, id).name));
      } else if (S.pending === id) {
        // Zweimal dasselbe Gerät: Schüler will es einstellen, nicht verbinden
        setTool('move');
        S.selected = id; renderCanvas(); renderInspector();
        return;
      } else {
        const r = NW.addLink(S.net, S.pending, id, S.tool === 'glasfaser' ? 'kabel' : S.tool);
        if (r.ok && S.tool === 'glasfaser') r.link.stadt = true;
        if (!r.ok) toast(r.reason, 'error');
        else {
          const fiberHint = S.tool === 'kabel' && has('netzarten') ? ' Für eine Glasfaserleitung tippe das Kabel an – oder nimm gleich das Werkzeug „Glasfaser“.' : '';
          toast({ kabel: 'Kabel verbunden.', glasfaser: 'Glasfaserleitung quer durch die Stadt verlegt.', wlan: 'WLAN verbunden.', bluetooth: 'Per Bluetooth gekoppelt.' }[S.tool] + fiberHint, 'ok'); scheduleSave();
        }
        S.pending = null; showHint(S.tool);
        renderGoals(); renderInspector();
        if (r.ok) { renderCanvas(); autoDhcp(); return; }
      }
      renderCanvas();
      return;
    }
    if (S.tool === 'delete') {
      let run = null;
      if (devEl) {
        const d = NW.dev(S.net, devEl.dataset.dev);
        run = d.locked ? () => toast(`${d.name} gehört zur Aufgabe und kann nicht gelöscht werden.`, 'error')
          : () => removeWithUndo(d.name, () => NW.removeDevice(S.net, d.id));
      } else if (linkEl) {
        const l = S.net.links.find(x => x.id === linkEl.dataset.link);
        run = l.locked ? () => toast('Diese Verbindung gehört zur Aufgabe und kann nicht gelöscht werden.', 'error')
          : () => removeWithUndo('Verbindung', () => NW.removeLink(S.net, l.id));
      }
      if (run) { delTap = { pid: ev.pointerId, run }; try { canvas.setPointerCapture(ev.pointerId); } catch (e) { /* egal */ } }
    }
  });
  canvas.addEventListener('pointermove', ev => {
    const dr = S.drag;
    if (!dr || dr.pid !== ev.pointerId) return;
    if (NWView.pinching(canvas)) { cancelDrag(); return; }
    const p = NWView.toWorld(canvas, ev);
    if (!dr.moved && Math.hypot(p.x - dr.sx, p.y - dr.sy) < 6) return;
    if (readOnly()) return;
    dr.moved = true;
    const d = NW.dev(S.net, dr.id);
    const c = NWView.clampPos(dr.ox + p.x - dr.sx, dr.oy + p.y - dr.sy, d.type);
    d.x = Math.round(c.x); d.y = Math.round(c.y);
    renderCanvas();
  });
  // Zweiter Finger kommt dazu: Gerät nicht weiter verschieben, sondern zurück an seinen Platz
  function cancelDrag() {
    const dr = S.drag; if (!dr) return;
    S.drag = null;
    const d = NW.dev(S.net, dr.id);
    if (d && dr.moved) { d.x = dr.ox; d.y = dr.oy; renderCanvas(); }
  }
  function endDrag(ev) {
    const dr = S.drag;
    if (!dr || dr.pid !== ev.pointerId) return;
    if (NWView.pinching(canvas)) { cancelDrag(); return; }
    S.drag = null;
    if (dr.moved) scheduleSave();
    else { S.selected = dr.id; renderCanvas(); renderInspector(); }
  }
  canvas.addEventListener('pointerup', endDrag);
  canvas.addEventListener('pointercancel', endDrag);

  // ---------------------------------------------------------------- Topologie erklären
  function showTopoInfo() {
    const list = NW.topologies(S.net);
    const kinds = ['stern', 'bus', 'ring'].filter(k => list.some(t => t.kind === k));
    const li = a => a.map(x => `<li>${esc(x)}</li>`).join('');
    const parts = kinds.map(k => {
      const info = NW.TOPOLOGY_INFO[k];
      const probs = list.filter(t => t.kind === k && !t.ok).map(t => t.problem);
      return `<div class="topo-card"><h3>${esc(info.name)}</h3><p>${esc(info.text)}</p>
        ${probs.length ? `<p class="fault-note">⚡ Gerade gestört: ${esc(probs.join(', '))}</p>` : ''}
        <div class="topo-pc"><div><h4>Vorteile</h4><ul>${li(info.pro)}</ul></div><div><h4>Nachteile</h4><ul>${li(info.con)}</ul></div></div>
        <p class="small"><b>Probiere aus:</b> ${esc(info.try)}</p></div>`;
    });
    openModal(`<h2 class="modal-title">Erkannte Topologie</h2>${parts.join('')}`, { wide: true });
  }

  // ---------------------------------------------------------------- Einstellungen (Spalte unter der Aufgabe)
  const insp = $('inspector');

  function field(label, path, value, check, opts) {
    opts = opts || {};
    return `<label class="field">${esc(label)}
      <input data-path="${path}" data-check="${check || ''}" value="${esc(value)}" placeholder="${esc(opts.placeholder || '')}" ${opts.disabled ? 'disabled' : ''}
        autocomplete="off" autocapitalize="off" autocorrect="off" spellcheck="false">
      <span class="fhint" data-for="${path}"></span></label>`;
  }

  /** Aufklappbare Erklärung zu Netz, Subnetzmaske und Gateway. */
  function netHelpHTML(d, withGw) {
    return `<details class="desc"><summary>Was bedeuten Netz, Subnetzmaske und Gateway?</summary>
      <p><b>Netz:</b> Geräte im selben Netz haben gleiche Anfangszahlen in der IP-Adresse, z. B. 192.168.1.x. Das <b>x</b> steht für die Zahl, die bei jedem Gerät anders ist (meist 1 bis 254). Geräte im selben Netz erreichen sich direkt über Kabel, Switch oder WLAN.</p>
      <p><b>Subnetzmaske:</b> In echten Netzen legt sie fest, welche Zahlen das Netz sind, meist 255.255.255.0 (die ersten drei). Hier in der NetzWerkstatt ist sie fest eingestellt, du musst sie nicht eintragen.</p>
      ${withGw ? `<p><b>Gateway:</b> das „Tor nach draußen“. Liegt das Ziel in einem anderen Netz, z. B. im Internet, schickt ${esc(d.name)} das Paket an das Gateway. Das ist der Router, genauer: seine Adresse in diesem Netz. Der Router leitet das Paket dann weiter. Für Geräte im eigenen Netz braucht man kein Gateway.</p>` : ''}
    </details>`;
  }

  const KIND_LABEL = { kabel: 'Kabel', wlan: 'WLAN', bluetooth: 'Bluetooth' };
  function kindLabel(l) { return l.kind === 'kabel' && l.stadt ? 'Glasfaser' : KIND_LABEL[l.kind] || l.kind; }

  function connectionsHTML(d) {
    const ls = NW.allLinksOf(S.net, d.id);
    if (!ls.length) return '<p class="muted small">Noch mit nichts verbunden.</p>';
    return '<ul class="conn">' + ls.map(l => {
      const o = NW.dev(S.net, l.a === d.id ? l.b : l.a);
      return `<li><span class="kind ${l.kind}${l.stadt ? ' stadt' : ''}">${kindLabel(l)}</span> ${esc(o.name)}</li>`;
    }).join('') + '</ul>';
  }

  /** Kabel eines Geräts, die man in der Fehlersuche mit dem Kabeltester prüfen kann. */
  function testableCables(d) {
    if (readOnly() || !has('fehler')) return [];
    return NW.allLinksOf(S.net, d.id).filter(l => l.kind === 'kabel');
  }
  /** Abschnitt „Kabel prüfen“: jedes Kabel des Geräts mit einem Knopf für den Kabeltester. */
  function cableCheckHTML(d) {
    const ls = testableCables(d);
    if (!ls.length) return '';
    return `<p class="muted small">Der Kabeltester zeigt, ob ein Kabel in Ordnung ist. Einem kaputten Kabel sieht man von außen nichts an.</p>
      <ul class="conn router-conn">${ls.map(l => {
        const o = NW.dev(S.net, l.a === d.id ? l.b : l.a);
        return `<li><span class="kind kabel">Kabel</span> zu ${esc(o.name)} <button class="btn small replug-btn" data-act="test-link" data-link="${esc(l.id)}">🔍 Kabeltester</button></li>`;
      }).join('')}</ul>`;
  }

  /** Knöpfe, die die IP-Adresse eines Partners für den Dateitausch eintragen. */
  function fileChips(d) {
    // Nur Geräte vorschlagen, die beim Dateitausch mitmachen (Dateiablage oder Peer-to-Peer an)
    const chips = S.net.devices.filter(o => o !== d && NW.fileReady(o) && NW.parseIP(o.ip) !== null)
      .map(o => `<button class="chip" data-fill="file" data-val="${esc(o.ip.trim())}">${esc(o.name)}${T[o.type].services ? ' (Server)' : ''}</button>`);
    if (chips.length) return `<div class="chips">${chips.join('')}</div>`;
    return '<p class="muted small">Noch macht kein anderes Gerät mit. Tippe ein anderes Endgerät an und schalte „Dateien direkt tauschen (Peer-to-Peer)“ ein – oder schalte bei einem Server die Dateiablage ein.</p>';
  }
  /** Welcher Knopf passt zum Partner im Feld? 'send', 'get', beide oder keiner. */
  function fileMatches(d) {
    const inp = $('file-target');
    const ip = NW.parseIP(inp ? inp.value : '');
    const o = ip === null ? null : S.net.devices.find(x => x !== d && NW.parseIP(x.ip || '') === ip);
    if (!o || !NW.fileReady(o)) return [];
    const mine = NW.filesOf(d), theirs = T[o.type].services ? NW.fileStore(o).files : NW.filesOf(o);
    const m = [];
    if (mine.length) m.push('send');
    if (theirs.length) m.push('get');
    return m;
  }
  function markFileButtons() {
    const d = NW.dev(S.net, S.selected);
    if (!d) return;
    const m = fileMatches(d);
    insp.querySelectorAll('[data-act="send-file"], [data-act="get-files"]').forEach(b => b.classList.toggle('match', m.includes(b.dataset.act === 'send-file' ? 'send' : 'get')));
  }

  function fileListHTML(list) {
    return list.length ? `<ul class="files">${list.map(f => `<li>📄 ${esc(f)}</li>`).join('')}</ul>` : '<p class="muted small">Noch keine Dateien.</p>';
  }

  function otherHostChips(d) {
    const chips = S.net.devices.filter(o => o !== d && T[o.type].host && NW.parseIP(o.ip) !== null)
      .map(o => `<button class="chip" data-fill="ping" data-val="${esc(o.ip.trim())}">${esc(o.name)}</button>`);
    return chips.length ? `<div class="chips">${chips.join('')}</div>` : '';
  }

  /** Knöpfe zum Übernehmen von IPv6-Zieladressen: im eigenen Netz die Link-Local-, sonst die globale Adresse. */
  function v6Chips(d) {
    const mine = NW.ip6Of(S.net, d, 0);
    const near = new Set(NW.linksOf(S.net, d.id).length ? NW.l2Endpoints(S.net, d.id, 0).map(e => e.dev.id) : []);
    const chips = [];
    for (const o of S.net.devices) {
      if (o === d || !T[o.type].host) continue;
      const a = NW.ip6Of(S.net, o, 0);
      if (near.has(o.id)) chips.push(`<button class="chip v6" data-fill="ping" data-val="${esc(a.ll)}">${esc(o.name)} · fe80::</button>`);
      if (a.gua && mine && mine.gua) chips.push(`<button class="chip v6" data-fill="ping" data-val="${esc(a.gua)}">${esc(o.name)} · global</button>`);
    }
    return chips.length ? `<div class="chips"><span class="chips-label">IPv6:</span>${chips.join('')}</div>` : '';
  }

  /** Vergleich IPv4 und IPv6 (aufklappbar). */
  function compareHTML() {
    return `<details class="desc"><summary>IPv4 und IPv6 im Vergleich</summary>
      <table class="cmp"><colgroup><col class="k"><col><col></colgroup><thead><tr><th></th><th>IPv4</th><th>IPv6</th></tr></thead><tbody>
        <tr><th>Länge</th><td>32 Bit</td><td>128 Bit (viermal so lang)</td></tr>
        <tr><th>Schreib&shy;weise</th><td>4 Zahlen von 0 bis 255 mit Punkten, z. B. 192.168.0.10</td><td>8 Blöcke mit je 4 Hexadezimalziffern (0–9, a–f) und Doppelpunkten. Führende Nullen dürfen weg, „::" ersetzt einmal mehrere Null-Blöcke: 2001:db8:0:0:0:0:0:1 = 2001:db8::1</td></tr>
        <tr><th>Anzahl Adres&shy;sen</th><td>rund 4,3 Milliarden – zu wenig für alle Geräte der Welt</td><td>rund 340 Sextillionen (eine Zahl mit 39 Stellen)</td></tr>
        <tr><th>Nur im eigenen Netz</th><td>lokale Adressen wie 192.168.…, Notfall-Adresse 169.254.…</td><td>Link-Local-Adresse fe80::… (hat jedes Gerät automatisch)</td></tr>
        <tr><th>Adresse bekommen</th><td>von Hand oder per DHCP</td><td>automatisch: Der Router gibt das Netz bekannt, das Gerät bildet seine Adresse selbst (SLAAC)</td></tr>
        <tr><th>NAT</th><td>nötig: Das Heimnetz teilt sich eine externe Adresse</td><td>nicht nötig: Jedes Gerät hat eine eigene weltweite Adresse</td></tr>
      </tbody></table>
      <p class="muted small">Adressen, die mit 2001:db8: beginnen, sind für Beispiele reserviert. Echte globale IPv6-Adressen beginnen meist mit 2 oder 3.</p></details>`;
  }

  /** IPv6-Adressen eines Endgeräts. */
  function v6HostHTML(d) {
    const a = NW.ip6Of(S.net, d, 0);
    if (!a) return '';
    let h = `<p class="v6-row"><span class="v6-kind">Link-Local</span><code>${esc(a.ll)}</code></p>`;
    if (a.gua) h += `<p class="v6-row"><span class="v6-kind">Global</span><code>${esc(a.gua)}</code></p>
      <p class="muted small">Die ersten vier Blöcke (${esc(a.net)}) sind das Netz – es kommt ${a.fromRouter ? 'vom Router' : 'vom Internetanbieter'}. Die letzten vier Blöcke hat ${esc(d.name)} selbst gebildet.</p>`;
    else h += `<p class="muted small">Noch keine globale Adresse. Mit der Link-Local-Adresse erreicht ${esc(d.name)} nur Geräte im eigenen Netz. Eine globale Adresse gibt es automatisch, sobald ein Router mit Internetanbieter angeschlossen ist.</p>`;
    return h + compareHTML();
  }

  function urlChips() {
    const names = new Set();
    // Nur Namen vorschlagen, hinter denen ein Webserver steht (oder ein unbekanntes Gerät) –
    // sonst landet z. B. video.… im Browser statt bei „Video ansehen".
    const webby = ip => { const o = S.net.devices.find(x => x.services && (x.ip || '').trim() === (ip || '').trim()); return !o || NW.svcOn(o, 'web') || !['mail', 'video', 'call', 'game'].some(k => NW.svcOn(o, k)); };
    S.net.devices.forEach(o => o.services && o.services.dns && o.services.dns.on && (o.services.dns.entries || []).forEach(e => e.name && webby(e.ip) && names.add(e.name.trim())));
    return names.size ? `<div class="chips">${[...names].map(n => `<button class="chip" data-fill="url" data-val="http://${esc(n)}">${esc(n)}</button>`).join('')}</div>` : '';
  }

  /** Namen aus DNS-Einträgen und Server mit Diensten als Vorschläge für das Dienst-Ziel. */
  function serverChips() {
    const vals = new Set();
    // Nur Namen, hinter denen ein Server mit einem dieser Dienste steht (reine Webserver gehören in den Browser)
    S.net.devices.forEach(o => o.services && o.services.dns && o.services.dns.on && (o.services.dns.entries || []).forEach(e => e.name && svcMatches(e.name).length && vals.add(e.name.trim())));
    S.net.devices.forEach(o => { if (o.services && ['mail', 'video', 'call', 'game'].some(k => NW.svcOn(o, k)) && NW.parseIP(o.ip) !== null) vals.add(o.ip.trim()); });
    return vals.size ? `<div class="chips">${[...vals].map(n => `<button class="chip" data-fill="svc" data-val="${esc(n)}">${esc(n)}</button>`).join('')}</div>` : '';
  }

  // ---------------------------------------------------------------- Internetdienste: passender Knopf
  const SVC_ACTIONS = ['mail', 'mailget', 'video', 'call', 'game'];
  /** Einfache Strich-Symbole für die Dienst-Knöpfe. */
  const SVC_ICONS = {
    mail: '<rect x="3" y="5" width="18" height="14" rx="2"/><path d="m3 7 9 6 9-6"/>',
    mailget: '<path d="M4 13v5a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2v-5"/><path d="M12 3v11m-4-4 4 4 4-4"/>',
    video: '<rect x="3" y="5" width="18" height="14" rx="2"/><path d="m10 9 5 3-5 3z" fill="currentColor"/>',
    call: '<rect x="3" y="7" width="12" height="10" rx="2"/><path d="m15 11 6-3v8l-6-3"/>',
    game: '<rect x="2" y="8" width="20" height="10" rx="5"/><path d="M7 11v4M5 13h4"/><circle cx="16" cy="12" r="1" fill="currentColor"/><circle cx="18" cy="14" r="1" fill="currentColor"/>',
  };
  /** Symbole für die übrigen Aktionsknöpfe (alles, was etwas losschickt). */
  const ACT_ICONS = {
    ping: '<path d="M4 12h4l2-5 4 10 2-5h4"/>',
    browse: '<circle cx="12" cy="12" r="9"/><path d="M3 12h18M12 3c2.5 2.5 3.5 5.5 3.5 9s-1 6.5-3.5 9c-2.5-2.5-3.5-5.5-3.5-9s1-6.5 3.5-9z"/>',
    send: '<path d="M12 20V5m-6 6 6-6 6 6"/><path d="M5 20h14"/>',
    get: '<path d="M12 4v15m-6-6 6 6 6-6"/><path d="M5 4h14"/>',
    music: '<path d="M9 18V6l10-2v12"/><circle cx="6.5" cy="18" r="2.5"/><circle cx="16.5" cy="16" r="2.5"/>',
    dhcp: '<path d="M20 12a8 8 0 1 1-2.3-5.6"/><path d="M20 4v5h-5"/>',
    svc: '<rect x="3" y="3" width="7" height="7" rx="1.5"/><rect x="14" y="3" width="7" height="7" rx="1.5"/><rect x="3" y="14" width="7" height="7" rx="1.5"/><rect x="14" y="14" width="7" height="7" rx="1.5"/>',
    files: '<path d="M6 3h8l4 4v14H6z"/><path d="M14 3v4h4"/>',
    kabel: '<circle cx="10.5" cy="10.5" r="6.5"/><path d="m15.5 15.5 5 5"/>',
  };
  /** Hervorgehobener Aktionsknopf mit Symbol. */
  function actBtn(act, icon, label, extra) {
    return `<button class="btn primary act${extra && extra.cls ? ' ' + extra.cls : ''}" data-act="${act}"${extra && extra.attrs ? ' ' + extra.attrs : ''}><svg class="act-ico" viewBox="0 0 24 24" aria-hidden="true">${ACT_ICONS[icon]}</svg><span>${esc(label)}</span></button>`;
  }
  /** Welcher Server steckt hinter dem eingetippten Namen bzw. der IP-Adresse? (nur als Hilfe für die Anzeige) */
  function svcServer(val) {
    val = (val || '').trim().toLowerCase();
    if (!val) return null;
    const byIp = ip => S.net.devices.find(o => o.services && (o.ip || '').trim() === (ip || '').trim());
    let srv = byIp(val);
    if (!srv) S.net.devices.forEach(o => o.services && o.services.dns && o.services.dns.on && (o.services.dns.entries || []).forEach(e => {
      if (!srv && (e.name || '').trim().toLowerCase() === val) srv = byIp(e.ip);
    }));
    return srv || null;
  }
  /** Knöpfe, die zum Server im Feld passen. */
  function svcMatches(val) {
    const srv = svcServer(val);
    return srv ? SVC_ACTIONS.filter(a => NW.svcOn(srv, NW.ACTIONS[a].svc)) : [];
  }
  function svcHintText(val) {
    const srv = svcServer(val), m = svcMatches(val);
    if (srv && m.length) return `${esc(srv.name)} bietet das an – tippe auf ${m.map(a => '<b>„' + esc(NW.ACTIONS[a].label) + '“</b>').join(' oder ')}:`;
    return 'Wähle zuerst einen Server. Dann tippst du auf einen dieser Knöpfe – er schickt die Anfrage los:';
  }
  /** Hebt die passenden Knöpfe hervor, sobald ein Server im Feld steht. */
  function markSvcButtons() {
    const inp = $('svc-target');
    if (!inp) return;
    const m = svcMatches(inp.value);
    insp.querySelectorAll('[data-act="svc"]').forEach(b => b.classList.toggle('match', m.includes(b.dataset.svc)));
    const h = $('svc-hint');
    if (h) h.innerHTML = svcHintText(inp.value);
  }

  // ---------------------------------------------------------------- Sichtbare Funktionen und Abschnitte
  /** Ist diese Funktion in der aktuellen Aufgabe eingeblendet? */
  const has = k => !!(S.feat && S.feat.has(k));
  /** Geöffnete und geschlossene Abschnitte im Einstellungsbereich (bleiben beim Gerätewechsel erhalten). */
  let openSecs = {};
  try { openSecs = JSON.parse(store.get('nw-open') || '{}') || {}; } catch (e) { openSecs = {}; }
  /**
   * Einklappbarer Abschnitt. Grundfunktionen (feat leer) sind anfangs offen, ebenso
   * Abschnitte zum Thema der Aufgabe. Im freien Bauen sind Zusatzthemen anfangs zu.
   */
  /** Vorschläge für die Weiterleitung eines DNS-Servers: DNS-Server des Anbieters und andere DNS-Server. */
  function dnsForwardChips(d) {
    const own = NW.parseIP(d.ip || '');
    const vals = new Map();
    for (const o of S.net.devices) {
      if (o === d) continue;
      if (T[o.type].isp && NW.parseIP(o.dns || '') !== null) vals.set(o.dns.trim(), `DNS-Server von ${o.name}`);
      else if (NW.svcOn(o, 'dns') && NW.parseIP(o.ip || '') !== null) vals.set(o.ip.trim(), o.name);
    }
    const list = [...vals].filter(([ip]) => NW.parseIP(ip) !== own).slice(0, 3);
    return list.length ? `<div class="chips">${list.map(([ip, who]) => `<button class="chip suggest" data-act="dns-forward" data-val="${esc(ip)}">💡 ${esc(who)} (${esc(ip)}) fragen</button>`).join('')}</div>` : '';
  }

  // Beispielnamen für die Dienste eines Servers
  const HOST_EXAMPLE = { web: 'www.meineseite.de', mail: 'mail.meineseite.de', video: 'video.meineseite.de', call: 'call.meineseite.de', game: 'spiel.meineseite.de' };

  /** Stand des Namens im DNS mit Knöpfen zum Eintragen (wird beim Tippen neu gezeichnet). */
  function nameStatusHTML(d, k, dis) {
    const st = NW.nameStatus(S.net, d.id, k);
    if (!st.host) return `<p class="muted small">Unter diesem Namen können Geräte den Dienst aufrufen, sobald er bei einem DNS-Server eingetragen ist.</p>`;
    if (!st.valid) return `<p class="fhint bad">Kein gültiger Name. Ein Name besteht aus Teilen mit Buchstaben, Ziffern oder Bindestrichen, getrennt durch Punkte, z. B. ${esc(HOST_EXAMPLE[k])}.</p>`;
    if (st.ip === null) return `<p class="fhint warn">${esc(d.name)} hat noch keine IP-Adresse. Erst dann kann ein DNS-Server den Namen in eine Adresse übersetzen.</p>`;
    const nm = id => esc(NW.dev(S.net, id).name);
    let h = '';
    if (st.at.length) h += `<p class="fhint ok">✓ Eingetragen bei ${st.at.map(nm).join(', ')}: ${esc(st.host)} → ${esc(NW.ipStr(st.ip))}</p>`;
    if (st.stale.length) h += `<p class="fhint warn">Bei ${st.stale.map(nm).join(', ')} zeigt ${esc(st.host)} auf eine andere IP-Adresse.</p>`;
    if (!st.servers.length) return h + `<p class="fhint warn">Noch gibt es keinen DNS-Server, der den Namen kennt. Stelle einen DNS-Server ins Netz und trage den Namen dort ein.</p>`;
    if (!st.at.length && !st.stale.length) h += `<p class="fhint warn">Noch kennt kein DNS-Server diesen Namen. Ohne DNS-Eintrag finden die Geräte ${esc(d.name)} nur über die IP-Adresse.</p>`;
    const todo = st.servers.filter(id => !st.at.includes(id));
    if (!dis && todo.length) h += `<div class="chips">${todo.slice(0, 4).map(id => `<button class="chip suggest" data-act="name-dns" data-svc="${k}" data-dns="${id}">💡 ${st.stale.includes(id) ? 'Eintrag bei ' + nm(id) + ' anpassen' : 'Bei ' + nm(id) + ' eintragen'}</button>`).join('')}</div>`;
    return h;
  }
  /** Feld „Name im Internet“ für einen Dienst des Servers. */
  function nameBlock(d, k, dis) {
    if (!has('web') || (dis && !NW.svcHost(d, k))) return '';
    return `<div class="svc-name">${field('Name im Internet', `services.${k}.host`, d.services[k].host || '', '', { disabled: dis, placeholder: 'z. B. ' + HOST_EXAMPLE[k] })}
      <div class="name-dns" data-svc="${k}">${nameStatusHTML(d, k, dis)}</div></div>`;
  }

  /**
   * Leiste ganz oben bei Endgeräten und Servern: Knöpfe zu Ping, Browser, Diensten und Dateien.
   * Ein Tipp öffnet den Abschnitt, rollt ihn ins Bild und setzt den Cursor ins Eingabefeld.
   */
  function jumpBar(d) {
    const items = [['ping', 'ping', 'Ping']];
    if (has('web')) items.push(['browser', 'browse', 'Browser']);
    if (has('dienste')) items.push(['svc-use', 'svc', 'Dienste']);
    if (!T[d.type].services && has('dateien')) items.push(['files', 'files', 'Dateien']);
    if (NW.btPartners(S.net, d.id).some(o => T[o.type].btOnly)) items.push(['bt', 'music', 'Musik']);
    if (testableCables(d).length) items.push(['kabel', 'kabel', 'Kabel']);
    return `<div class="jump" role="group" aria-label="Testen"><span class="jump-label">Testen:</span>${items.map(([k, ico, label]) =>
      `<button class="jump-btn" data-jump="${k}"><svg class="act-ico" viewBox="0 0 24 24" aria-hidden="true">${ACT_ICONS[ico]}</svg><span>${label}</span></button>`).join('')}</div>`;
  }
  function jumpTo(key) {
    const el = insp.querySelector(`[data-sec$=":${key}"]`);
    if (!el) return;
    el.open = true;
    if (wide.matches) {
      // Spalte mit Aufgabe und Einstellungen: Abschnitt direkt unter die oben stehende Aufgabe rollen
      const side = document.querySelector('.side');
      const top = el.getBoundingClientRect().top - $('task-card').getBoundingClientRect().bottom - 8;
      side.scrollBy({ top, behavior: 'smooth' });
    } else el.scrollIntoView({ behavior: 'smooth', block: 'start' });
    const inp = el.querySelector('input:not([type="checkbox"]):not([disabled])');
    if (inp) setTimeout(() => inp.focus({ preventScroll: true }), 350);
    el.classList.remove('flash'); void el.offsetWidth; el.classList.add('flash');
  }

  function sec(key, title, body, feat, cls) {
    if (!body) return '';
    let open = feat ? !S.task.free && NWTasks.showOf(S.task).includes(feat) : true;
    if (key === 'conn' || key === 'ports') open = false;
    const k = (S.task.free ? 'frei:' : 'aufgabe:') + key;
    if (k in openSecs) open = openSecs[k];
    return `<details class="group sec${cls ? ' ' + cls : ''}" data-sec="${k}" ${open ? 'open' : ''}><summary><h4>${title}</h4></summary>${body}</details>`;
  }
  insp.addEventListener('toggle', ev => {
    const d = ev.target;
    if (!d.dataset || !d.dataset.sec) return;
    openSecs[d.dataset.sec] = d.open;
    store.set('nw-open', JSON.stringify(openSecs));
  }, true);

  // ---------------------------------------------------------------- Einstellungen neben der Arbeitsfläche
  // Auf großen Bildschirmen stehen die Einstellungen in der linken Spalte unter der Aufgabe, die Aufgabe
  // rückt kompakt darunter. So verdecken sie nie Geräte oder Verbindungen auf der Arbeitsfläche.
  // Auf schmalen Bildschirmen (Tablet hochkant) sind sie eine Leiste unten; die Seite rollt dann
  // so, dass die Arbeitsfläche darüber frei bleibt.
  const wide = window.matchMedia('(min-width: 861px)');
  let lastSel = null;
  // Tablet hochkant: so weit hat die Seite für die Einstellungsleiste gerollt (null = nicht gerollt)
  let sheetScroll = null;
  function positionInspector() {
    const sel = S.selected;
    if (!sel && lastSel && sheetScroll !== null && !wide.matches) {
      // Leiste geschlossen: zurückrollen, damit Geräteleiste und Werkzeuge wieder zu sehen sind
      if (Math.abs(window.scrollY - sheetScroll) < 40) window.scrollTo({ top: 0, behavior: 'smooth' });
      sheetScroll = null;
    }
    if (!sel || sel === lastSel) { lastSel = sel; return; }
    lastSel = sel;
    if (wide.matches) { document.querySelector('.side').scrollTop = 0; return; }
    // Tablet hochkant: Arbeitsfläche über die Leiste schieben
    requestAnimationFrame(() => {
      const wrap = document.querySelector('.canvas-wrap').getBoundingClientRect();
      const free = window.innerHeight - insp.offsetHeight;
      const y = wrap.height <= free ? wrap.bottom - free : wrap.top;
      if (Math.abs(y) > 4) { window.scrollBy({ top: y, behavior: 'smooth' }); sheetScroll = Math.max(0, Math.min(window.scrollY + y, document.documentElement.scrollHeight - window.innerHeight)); }
    });
  }
  wide.addEventListener('change', () => { lastSel = null; renderInspector(); updatePalUp(); });
  // Tablet hochkant: Ist die Geräteleiste nach oben weggerollt, zeigt ein Knopf oben, wo sie ist
  const palUp = $('btn-palette-up');
  let palSeen = true;
  function updatePalUp() {
    palUp.hidden = palSeen || wide.matches || $('screen-editor').hidden || readOnly();
  }
  if ('IntersectionObserver' in window) {
    new IntersectionObserver(es => { palSeen = es[es.length - 1].isIntersecting; updatePalUp(); }).observe(palette);
  }
  palUp.addEventListener('click', () => window.scrollTo({ top: 0, behavior: 'smooth' }));
  // Aufgabentext ist bei gewähltem Gerät auf zwei Zeilen gekürzt – antippen zeigt ihn ganz
  const toggleIntro = () => {
    const full = $('task-intro').classList.toggle('full');
    $('task-more').textContent = full ? 'Aufgabentext kürzen' : 'Ganzen Aufgabentext lesen';
  };
  $('task-intro').addEventListener('click', () => { if (document.querySelector('.side.has-sel')) toggleIntro(); });
  $('task-more').addEventListener('click', toggleIntro);
  // Gerät gewählt: Die Aufgabe ist nur eine Kurzfassung oben; „Aufgabe ganz zeigen“ klappt sie auf
  $('task-card').addEventListener('click', ev => {
    const b = ev.target.closest('[data-act-task]');
    if (!b) return;
    document.querySelector('.side').classList.toggle('task-open');
    updateCardMore();
  });

  function renderInspector() {
    renderInspectorBody();
    if (!S.selected) return;
    const isLink = S.net.links.some(l => l.id === S.selected);
    insp.insertAdjacentHTML('afterbegin', areaHead('einstellen', isLink ? 'Verbindung einstellen' : 'Gerät einstellen') + '<button class="insp-close btn ghost" data-act="close-insp" aria-label="Einstellungen schließen" title="Schließen">✕</button>');
    document.querySelector('.side').classList.remove('task-open');
    positionInspector();
  }

  function renderInspectorBody() {
    const side = document.querySelector('.side');
    // Einstellungen geschlossen: Die Aufgabe ist wieder ganz zu sehen – also oben anfangen
    if (side.classList.contains('has-sel') && !S.selected && wide.matches) side.scrollTop = 0;
    side.classList.toggle('has-sel', !!S.selected);
    updateCardMore();
    insp.hidden = false;
    insp.classList.toggle('empty', !S.selected);
    insp.classList.toggle('sheet', !!S.selected && !wide.matches);
    document.body.classList.toggle('has-sheet', !!S.selected && !wide.matches);
    const ro = readOnly();
    if (!S.selected) {
      insp.innerHTML = areaHead('einstellen', 'Gerät einstellen') + (S.tool !== 'move' && !ro
        ? `<p class="insp-empty">Du bist gerade im Modus <b>${esc(MODE_NAMES[S.tool] || '')}</b>. Zum Einstellen tippe über der Arbeitsfläche auf <b>„✓ ${S.tool === 'delete' ? 'Fertig mit Löschen' : 'Fertig mit Verbinden'}“</b>.</p>`
        : `<p class="insp-empty">Tippe auf der Arbeitsfläche ein Gerät oder ein Kabel an. Dann kannst du es <b>hier</b> einstellen (z. B. die IP-Adresse) und testen (z. B. Ping).</p>`);
      insp.style.left = insp.style.top = '';
      return;
    }
    const link = S.net.links.find(l => l.id === S.selected);
    if (link) {
      const a = NW.dev(S.net, link.a), b = NW.dev(S.net, link.b);
      let plug = '';
      for (const [r, port] of [[a, link.aPort], [b, link.bPort]]) {
        if (!T[r.type].router || port === undefined) continue;
        const isWan = NW.iface(port) === NW.WAN;
        plug += `<p class="small">Steckt bei <b>${esc(r.name)}</b> ${link.kind === 'wlan' ? 'im WLAN des Heimnetzes' : isWan ? 'im Internet-Anschluss (WAN)' : `im Anschluss ${esc(NW.portName(S.net, r, link))} (Heimnetz)`}.</p>`;
        const toIsp = T[(r === a ? b : a).type].isp;
        if (toIsp) plug += '<p class="muted small">Das ist die Leitung zum Internetanbieter (z. B. DSL oder Kabel). Sie gehört immer in den Internet-Anschluss.</p>';
        if (link.kind === 'kabel' && !ro && !link.locked && !toIsp) plug += `<button class="btn small" data-act="replug" data-dev="${esc(r.id)}">Umstecken: ${isWan ? 'in einen LAN-Anschluss' : 'in den Internet-Anschluss (WAN)'}</button>`;
      }
      for (const sw of [a, b]) if (sw.type === 'switch' && link.kind === 'kabel') plug += `<p class="small">Steckt bei <b>${esc(sw.name)}</b> im Anschluss ${esc(NW.portName(S.net, sw, link))}.</p>`;
      const brk = link.kind !== 'kabel' ? '' : (link.broken ? '<p class="fault-note">⚡ Kabelbruch: Dieses Kabel überträgt keine Daten mehr.</p>' : '')
        + (ro || !has('ausfall') ? '' : `<div class="group"><h4>Ausfall testen</h4><button class="btn small ${link.broken ? 'primary' : ''}" data-act="fault">${link.broken ? 'Kabel reparieren' : '⚡ Kabelbruch simulieren'}</button></div>`);
      const title = { kabel: link.stadt ? 'Glasfaserleitung' : 'Netzwerkkabel', wlan: 'WLAN-Verbindung', bluetooth: 'Bluetooth-Kopplung' }[link.kind];
      const about = {
        kabel: link.stadt
          ? 'Eine Glasfaserleitung (passive Netzwerkkomponente) überträgt die Daten als Lichtsignale – auch über viele Kilometer, z. B. quer durch die Stadt.'
          : 'Ein Kabel (passive Netzwerkkomponente) überträgt die Daten als elektrische Signale.',
        wlan: 'Per WLAN werden die Daten als Funkwellen übertragen.',
        bluetooth: 'Bluetooth ist Funk für kurze Strecken (etwa 10 Meter). Damit verbinden sich die Geräte einer Person, z. B. Smartphone und Kopfhörer, zu einem persönlichen Netz (PAN). Über Bluetooth laufen hier keine IP-Pakete.',
      }[link.kind];
      const fiber = link.kind === 'kabel' && has('netzarten')
        ? `<div class="group"><h4>Art der Leitung</h4><div class="seg" role="group" aria-label="Art der Leitung">
            <button class="${link.stadt ? '' : 'on'}" data-act="stadt" data-val="0" ${ro || link.locked ? 'disabled' : ''} aria-pressed="${!link.stadt}">Netzwerkkabel<br><span class="seg-sub">im Gebäude</span></button>
            <button class="${link.stadt ? 'on' : ''}" data-act="stadt" data-val="1" ${ro || link.locked ? 'disabled' : ''} aria-pressed="${!!link.stadt}">Glasfaser<br><span class="seg-sub">quer durch die Stadt</span></button>
          </div></div>`
        : '';
      insp.innerHTML = `<h3>${title}</h3>
        <p>zwischen <b>${esc(a.name)}</b> und <b>${esc(b.name)}</b></p>${plug}${fiber}
        <p class="muted small">${about}</p>
        ${has('dienste') && link.kind !== 'bluetooth' ? `<label class="toggle"><input type="checkbox" data-act="loss" ${link.loss ? 'checked' : ''} ${ro ? 'disabled' : ''}> Gestörte Verbindung</label>
        <p class="${link.loss ? 'loss-note' : 'muted small'}">${link.loss
          ? 'Hier gehen Pakete verloren – wie bei schwachem WLAN oder einem Wackelkontakt. Vergleiche: Was machen TCP und UDP mit einem verlorenen Paket?'
          : 'Schalte die Störung ein, um zu sehen, was mit verlorenen Paketen passiert.'}</p>` : ''}${brk}
${faultFinderHTML(link, ro)}
        ${!ro && !link.locked ? '<button class="btn danger" data-act="del-link">Verbindung löschen</button>' : ''}`;
      return;
    }
    const d = NW.dev(S.net, S.selected);
    if (!d) { S.selected = null; renderInspectorBody(); return; }
    const t = T[d.type];
    const dis = ro || d.locked;
    let h = `<div class="insp-head">${NWView.iconSVG(d.cloud ? 'switch' : d.type, 30)}<div><div class="insp-type">${esc(d.cloud ? 'Internet (vereinfacht)' : t.label)}</div>
      <input class="insp-name" data-path="name" value="${esc(d.name)}" ${dis ? 'disabled' : ''} maxlength="24" aria-label="Name"></div></div>`;
    h += `<details class="desc"><summary>Wozu dient dieses Gerät?</summary><p>${esc(d.cloud ? 'Hier vereinfacht: Das Internet ist ein riesiger Zusammenschluss vieler Netze. Viele Router leiten die Pakete Schritt für Schritt weiter.' : NW.DESCRIPTIONS[d.type])}</p></details>`;
    if (t.host) h += jumpBar(d);
    if (d.locked) h += '<p class="locked-note">🔒 Dieses Gerät gehört zur Aufgabe. Du kannst es ansehen und benutzen, aber nicht ändern.</p>';
    if (d.off) h += `<p class="fault-note">✕ ${esc(d.name)} ist ausgefallen. Es sendet, empfängt und leitet nichts weiter.</p>`;
    if (t.bus && d.broken) h += '<p class="fault-note">⚡ Kabelbruch im Bus-Kabel: Das ganze Busnetz ist gestört.</p>';

    if (t.host && t.wlan && (has('fehler') || d.wlanOff)) {
      h += sec('wlan-dev', 'WLAN', `<label class="toggle"><input type="checkbox" data-act="dev-wlan" ${d.wlanOff ? '' : 'checked'} ${ro ? 'disabled' : ''}> WLAN eingeschaltet</label>
        <p class="${d.wlanOff ? 'fault-note' : 'muted small'}">${d.wlanOff ? `Das WLAN von ${esc(d.name)} ist ausgeschaltet. Es kann keine Funkverbindung aufbauen.` : 'Ist das WLAN aus, sendet und empfängt das Gerät keine Funkwellen – zum Beispiel im Flugmodus.'}</p>`, 'fehler');
    }

    // ---- Endgeräte und Server: Adressen
    if (t.host) {
      const auto = !!d.dhcp;
      let b = '';
      if (has('dhcp') || auto) {
        b += `<div class="seg" role="group" aria-label="Art der Einstellung">
          <button class="${auto ? '' : 'on'}" data-act="mode-manual" ${dis ? 'disabled' : ''} aria-pressed="${!auto}">Von Hand</button>
          <button class="${auto ? 'on' : ''}" data-act="mode-dhcp" ${dis ? 'disabled' : ''} aria-pressed="${auto}">Automatisch (DHCP)</button>
        </div>`;
        if (auto) {
          b += `<p class="muted small">Diese Einstellungen bekommt ${esc(d.name)} vom DHCP-Server (meist im Router).</p>`;
          if (!dis) b += actBtn('dhcp', 'dhcp', 'Adresse per DHCP anfordern', { cls: 'wide' });
        }
      }
      const sg = auto || dis ? {} : NW.suggest(S.net, d.id);
      const chip = (act, txt) => `<div class="chips"><button class="chip suggest" data-act="${act}">💡 ${esc(txt)}</button></div>`;
      const fdis = dis || auto;
      b += field('IP-Adresse', 'ip', d.ip, 'ip', { disabled: fdis, placeholder: auto ? 'kommt per DHCP' : 'z. B. 192.168.1.10' });
      if (sg.ip) b += chip('suggest-ip', `Vorschlag: ${sg.ip} übernehmen`);
      if (has('gateway') || (d.gw || '').trim()) {
        b += field('Gateway (Router)', 'gw', d.gw, 'gw', { disabled: fdis, placeholder: auto ? 'kommt per DHCP' : 'nur nötig für andere Netze' });
        if (sg.gw) b += chip('suggest-gw', `Router ${sg.gw} als Gateway übernehmen`);
      }
      if (has('web') || (d.dns || '').trim()) {
        b += field('DNS-Server', 'dns', d.dns, 'dns', { disabled: fdis, placeholder: auto ? 'kommt per DHCP' : 'nur nötig für Namen wie www…' });
        if (sg.dns) b += chip('suggest-dns', `DNS-Server ${sg.dns} übernehmen`);
      }
      b += netHelpHTML(d, has('gateway') || (d.gw || '').trim());
      h += sec('net', 'Netzwerk-Einstellungen', b);
    }

    // ---- Server: Dienste
    if (t.services) {
      // Ältere Netzwerke kennen noch nicht alle Dienste
      const def = NW.defaultServices();
      for (const k in def) if (!d.services[k]) d.services[k] = def[k];
      const w = d.services.web, n = d.services.dns;
      const info = k => { const sv = NW.SERVICES[k]; return `<p class="svc-info"><span class="proto-tag ${sv.proto.toLowerCase()}">${sv.proto} · Port ${sv.port}</span> ${esc(sv.why)}</p>`; };
      const toggle = (k, label) => `<label class="toggle"><input type="checkbox" data-path="services.${k}.on" ${d.services[k].on ? 'checked' : ''} ${dis ? 'disabled' : ''}> ${esc(label)}</label>` + (d.services[k].on && has('dienste') ? info(k) : '');
      let b = '<p class="muted small">Ein Server kann mehrere Dienste gleichzeitig anbieten. Die Endgeräte sind die Clients, die sie nutzen (Client-Server-Modell).</p>';
      if (has('web')) {
        b += toggle('web', 'Webserver (HTTP)');
        if (w.on) {
          b += nameBlock(d, 'web', dis);
          b += field('Titel der Webseite', 'services.web.title', w.title, '', { disabled: dis });
          b += field('Text der Webseite', 'services.web.text', w.text, '', { disabled: dis });
        }
      }
      if (has('dateien')) {
        const fs = NW.fileStore(d);
        b += `<label class="toggle"><input type="checkbox" data-path="services.files.on" ${fs.on ? 'checked' : ''} ${dis ? 'disabled' : ''}> Dateiablage (Cloud-Speicher)</label>`;
        if (fs.on) b += `<p class="muted small">Endgeräte laden hier Dateien hoch und holen sie später wieder ab (Client-Server).</p>${fileListHTML(fs.files)}`;
      }
      if (has('web')) {
        b += toggle('dns', 'DNS-Server');
        if (n.on) {
          b += '<div class="dns-table"><div class="dns-row head"><span>Name</span><span>IP-Adresse</span><span></span></div>';
          n.entries.forEach((e, i) => {
            b += `<div class="dns-row"><input data-path="services.dns.entries.${i}.name" value="${esc(e.name)}" placeholder="www.beispiel.de" ${dis ? 'disabled' : ''} autocapitalize="off" spellcheck="false">
              <input data-path="services.dns.entries.${i}.ip" data-check="dnsip" value="${esc(e.ip)}" placeholder="IP" ${dis ? 'disabled' : ''} autocapitalize="off" spellcheck="false">
              ${dis ? '<span></span>' : `<button class="btn ghost small" data-act="dns-del" data-i="${i}" aria-label="Eintrag löschen">✕</button>`}</div>`;
          });
          b += '</div>';
          if (!dis) b += '<button class="btn small" data-act="dns-add">+ Eintrag</button>';
          b += field('Unbekannte Namen weiterfragen bei (DNS-Server)', 'services.dns.forward', n.forward || '', 'dnsfwd', { disabled: dis, placeholder: 'leer = nicht weiterfragen' });
          b += `<p class="muted small">${(n.forward || '').trim()
            ? `Kennt ${esc(d.name)} einen Namen nicht selbst, fragt er beim DNS-Server ${esc(n.forward.trim())} nach und reicht die Antwort weiter – wie die DNS-Server im echten Internet.`
            : 'Kennt dieser DNS-Server einen Namen nicht, antwortet er „kenne ich nicht“. Mit einer Weiterleitung fragt er stattdessen bei einem anderen DNS-Server nach.'}</p>`;
          if (!dis && !(n.forward || '').trim()) b += dnsForwardChips(d);
        }
      }
      if (has('dienste')) {
        b += toggle('mail', 'E-Mail-Server (SMTP, IMAP)');
        if (d.services.mail.on) {
          const nb = (d.services.mail.box || []).length;
          b += `<p class="svc-info">Postfach: <b>${nb === 1 ? '1 E-Mail' : nb + ' E-Mails'}</b></p>`;
          b += nameBlock(d, 'mail', dis);
        }
        b += toggle('video', 'Video-Streaming');
        if (d.services.video.on) b += nameBlock(d, 'video', dis);
        b += toggle('call', 'Video- und Audio-Telefonie');
        if (d.services.call.on) b += nameBlock(d, 'call', dis);
        b += toggle('game', 'Spiele-Server (Online-Spiel)');
        if (d.services.game.on) b += nameBlock(d, 'game', dis);
      }
      if (has('web') || has('dateien') || has('dienste')) {
        const feat = ['dienste', 'web', 'dateien'].find(k => NWTasks.showOf(S.task).includes(k)) || 'dienste';
        h += sec('services', 'Dienste des Servers', b, feat);
      }
    }

    // ---- Endgeräte und Server: Testen
    if (t.host) {
      h += sec('ping', 'Ping', `<label class="field">Ping senden an (${has('v6') ? 'IPv4- oder IPv6-Adresse' : 'IP-Adresse'})
          <div class="inline"><input id="ping-target" placeholder="${has('v6') ? 'z. B. 192.168.1.2 oder fe80::…' : 'z. B. 192.168.1.2'}" autocomplete="off" autocapitalize="off" spellcheck="false">${actBtn('ping', 'ping', 'Ping')}</div></label>
        ${otherHostChips(d)}${has('v6') ? v6Chips(d) : ''}`, null, 'test');
      h += sec('kabel', 'Kabel prüfen', cableCheckHTML(d), 'fehler', 'test');
      if (has('web')) h += sec('browser', 'Browser', `<label class="field">Adresse (URL)
          <div class="inline"><input id="url-target" placeholder="http://www.beispiel.de" autocomplete="off" autocapitalize="off" spellcheck="false">${actBtn('browse', 'browse', 'Öffnen')}</div></label>
        ${urlChips()}`, 'web', 'test');
      if (has('dienste')) h += sec('svc-use', 'Internetdienste nutzen', `<label class="field">Server (Name oder IP-Adresse)
          <input id="svc-target" placeholder="z. B. mail.beispiel.de" autocomplete="off" autocapitalize="off" spellcheck="false"></label>
        ${serverChips()}
        <div class="svc-box"><p class="svc-ask" id="svc-hint">${svcHintText()}</p>
        <div class="svc-btns">${SVC_ACTIONS.map(a => `<button class="svc-act" data-act="svc" data-svc="${a}"><svg class="svc-ico" viewBox="0 0 24 24" aria-hidden="true">${SVC_ICONS[a]}</svg><span>${esc(NW.ACTIONS[a].label)}</span></button>`).join('')}</div></div>
        <label class="toggle"><input type="checkbox" data-act="tcp-details" ${S.tcp ? 'checked' : ''}> TCP genau zeigen (Verbindungsaufbau und Bestätigungen)</label>`, 'dienste', 'test');
      const bt = NW.btPartners(S.net, d.id);
      if (bt.length) {
        let b = `<p class="small">Gekoppelt mit ${bt.map(o => '<b>' + esc(o.name) + '</b>').join(', ')}</p>`;
        if (bt.some(o => T[o.type].btOnly)) b += actBtn('music', 'music', 'Musik abspielen');
        h += sec('bt', 'Bluetooth (PAN)', b, 'pan');
      }
      if (!t.services && has('dateien')) {
        const files = NW.filesOf(d);
        let b = fileListHTML(files);
        if (!ro) b += '<button class="btn small" data-act="new-file">+ Neue Datei</button>';
        b += `<label class="toggle"><input type="checkbox" data-path="share" ${d.share ? 'checked' : ''} ${dis ? 'disabled' : ''}> Dateien direkt tauschen (Peer-to-Peer)</label>
          <p class="muted small">${d.share ? `Andere Endgeräte können ${esc(d.name)} direkt Dateien schicken und seine Dateien holen. ${esc(d.name)} ist damit Client und Server zugleich.` : 'Aus: Andere Endgeräte können mit diesem Gerät keine Dateien direkt tauschen.'}</p>`;
        if (!ro) {
          b += `<label class="field">Partner (IP-Adresse eines Endgeräts oder Servers)
            <input id="file-target" placeholder="z. B. 192.168.1.12" autocomplete="off" autocapitalize="off" spellcheck="false"></label>
            ${fileChips(d)}`;
          if (files.length) b += `<label class="field">Datei<select id="file-pick">${files.map(f => `<option>${esc(f)}</option>`).join('')}</select></label>`;
          b += `<div class="act-row">${files.length ? actBtn('send-file', 'send', 'Datei senden') : ''}${actBtn('get-files', 'get', 'Dateien holen')}</div>`;
        }
        h += sec('files', 'Dateien', b, 'dateien');
      }
    }

    // ---- Router
    if (t.router) {
      // Angeschlossene Geräte; Kabel lassen sich hier direkt in den anderen Anschluss umstecken
      const conns = which => NW.linksOf(S.net, d.id).filter(l => NW.iface(NW.portOf(l, d.id)) === which)
        .map(l => {
          const o = NW.dev(S.net, l.a === d.id ? l.b : l.a);
          const can = l.kind === 'kabel' && !ro && !l.locked && !T[o.type].isp;
          const btn = can ? ` <button class="btn small replug-btn" data-act="replug" data-dev="${esc(d.id)}" data-link="${esc(l.id)}" title="${which === NW.WAN ? 'In einen LAN-Anschluss (Heimnetz) umstecken' : 'In den Internet-Anschluss (WAN) umstecken'}">Umstecken → ${which === NW.WAN ? 'LAN' : 'WAN'}</button>` : '';
          const pn = l.kind === 'kabel' ? `<span class="port-name${which === NW.WAN ? ' wan' : ''}">${esc(NW.portName(S.net, d, l))}</span> ` : '';
          return `<li>${pn}<span class="kind ${l.kind}">${l.kind === 'kabel' ? 'Kabel' : 'WLAN'}</span> ${esc(o.name)}${btn}</li>`;
        });
      const connList = (list, empty) => list.length ? `<ul class="conn router-conn">${list.join('')}</ul>` : `<p class="small"><span class="muted">${empty}</span></p>`;
      const lanConns = conns(NW.LAN), wanConns = conns(NW.WAN);
      const p = d.ports[NW.LAN], i = NW.LAN;
      // Heimnetz (LAN)
      let b = `<p class="muted small">Drei LAN-Anschlüsse${has('wlan') ? ' und das WLAN des Routers' : ''} gehören zum selben Heimnetz – wie ein eingebauter Switch. Hier hat der Router eine feste Adresse; Endgeräte tragen sie als Gateway ein.</p>
        ${connList(lanConns, 'Noch nichts angeschlossen.')}
        ${(fl => fl.length ? `<p class="muted small">Frei: ${fl.map(x => esc(x.name)).join(', ')}</p>` : '<p class="muted small">Alle LAN-Anschlüsse sind belegt. Für mehr Geräte schließe einen Switch an.</p>')(NW.portList(S.net, d).filter(x => !x.wan && !x.link))}
        <div class="port-fields">${field('IP-Adresse des Routers', `ports.${i}.ip`, p.ip, 'portip', { disabled: dis })}</div>`;
      if (has('wlan')) b += `<label class="toggle"><input type="checkbox" data-path="wlan" ${d.wlan ? 'checked' : ''} ${dis ? 'disabled' : ''}> WLAN (eingebauter Access Point)</label>`;
      const dh = NW.dhcpOf(p);
      if (has('dhcp')) b += `<label class="toggle"><input type="checkbox" data-path="ports.${i}.dhcp.on" ${dh.on ? 'checked' : ''} ${dis ? 'disabled' : ''}> DHCP-Server (verteilt IP-Adressen)</label>`;
      if (dh.on && has('dhcp')) {
        const rg = NW.dhcpRange(d, i);
        if (!rg) b += `<p class="fhint warn">Der Router braucht im Heimnetz selbst eine feste IP-Adresse, damit er Adressen verteilen kann.</p>${dis ? '' : `<div class="chips"><button class="chip suggest" data-act="port-auto" data-i="${i}">💡 Adresse für den Router eintragen</button></div>`}`;
        else {
          b += `<p class="dhcp-info">Der Router selbst hat die feste Adresse <b>${esc(p.ip.trim())}</b>. Geräte auf „Automatisch (DHCP)" bekommen von ihm eine freie Adresse von ${esc(NW.ipStr(rg.from))} bis ${esc(NW.ipStr(rg.to))} und ${esc(p.ip.trim())} als Gateway.</p>`;
          b += `<details class="desc"><summary>DHCP genauer einstellen</summary>
            <div class="port-fields">${field('Adressen von', `ports.${i}.dhcp.from`, dh.from, 'range', { disabled: dis, placeholder: NW.ipStr(rg.from) })}${field('bis', `ports.${i}.dhcp.to`, dh.to, 'range', { disabled: dis, placeholder: NW.ipStr(rg.to) })}</div>
            ${has('web') ? '' : field('DNS-Server für die Geräte', `ports.${i}.dhcp.dns`, dh.dns, 'dns', { disabled: dis, placeholder: 'leer = kein DNS-Server' })}</details>`;
        }
      }
      h += sec('lan', 'Heimnetz (LAN)', b);
      // Namensauflösung (DNS)
      if (has('web')) {
        const lanIP = (p.ip || '').trim(), up = (d.ports[NW.WAN].dns || '').trim();
        b = `<label class="toggle"><input type="checkbox" data-path="dnsRelay" ${d.dnsRelay ? 'checked' : ''} ${dis ? 'disabled' : ''}> DNS-Anfragen weiterleiten (Router als DNS-Server)</label>
          <p class="muted small">${d.dnsRelay
            ? `Geräte im Heimnetz fragen den Router${lanIP ? ` (${esc(lanIP)})` : ''} nach Namen. Er fragt beim DNS-Server ${up ? esc(up) : 'des Anbieters'} nach und reicht die Antwort weiter – so machen es die meisten Heimrouter.`
            : 'Aus: Die Geräte im Heimnetz fragen selbst direkt einen DNS-Server, z. B. den des Internetanbieters oder einen eigenen Server.'}</p>`;
        if (d.dnsRelay && !up) b += '<p class="fhint warn">Der Router kennt noch keinen DNS-Server, bei dem er nachfragen kann. Er bekommt ihn mit seiner Adresse vom Internetanbieter, oder du trägst ihn unten ein.</p>';
        b += field('DNS-Server, den der Router fragt', `ports.${NW.WAN}.dns`, d.ports[NW.WAN].dns || '', 'dns', { disabled: dis, placeholder: 'kommt vom Internetanbieter' });
        if (dh.on && has('dhcp')) b += field('DNS-Server, den der DHCP-Server verteilt', `ports.${i}.dhcp.dns`, dh.dns, 'dns', { disabled: dis,
          placeholder: d.dnsRelay && lanIP ? 'leer = der Router selbst' : up ? `leer = ${up}` : 'leer = kein DNS-Server' });
        h += sec('dns', 'Namensauflösung (DNS)', b, 'web');
      }
      // Internet (WAN)
      if (has('internet') || wanConns.length) {
        const w = d.ports[NW.WAN];
        b = `<label class="toggle"><input type="checkbox" data-path="modem" ${d.modem ? 'checked' : ''} ${dis ? 'disabled' : ''}> Eingebautes Internet-Modem (DSL/Kabel)</label>
        <p class="muted small">${d.modem
          ? 'Das Modem verbindet den Router über die Telefon- oder Kabelleitung mit dem Internetanbieter. Dort bekommt der Router seine externe (öffentliche) Adresse.'
          : 'Ohne eingebautes Modem wird hier ein externes Modem oder ein anderer Router per Kabel angeschlossen.'}</p>
        ${connList(wanConns, 'Nichts angeschlossen.')}
        <div class="port-fields">${field('Externe IP-Adresse', `ports.${NW.WAN}.ip`, w.ip, 'portip', { disabled: dis, placeholder: d.modem ? 'vom Internetanbieter' : 'z. B. 192.168.100.2' })}</div>
        ${field('Gateway ins Internet', `ports.${NW.WAN}.gw`, w.gw || '', 'gw', { disabled: dis, placeholder: 'vom Internetanbieter' })}`;
        const isp = NW.ispOf(S.net, d);
        if (isp && !dis) b += actBtn('dhcp', 'dhcp', `Adresse von ${isp.name} anfordern`, { cls: 'wide' });
        const wa = NW.ifaceAddr(d, NW.WAN);
        if (wa && wanConns.length) b += `<p class="nat-info"><b>NAT${has('v6') ? ' (nur bei IPv4)' : ''}:</b> Alle Geräte im Heimnetz gehen mit der externen Adresse <b>${esc(NW.ipStr(wa.ip))}</b> ins Internet. Ihre lokalen Adressen sieht dort niemand. Antworten verteilt der Router wieder an das richtige Gerät.</p>`;
        h += sec('wan', 'Internet-Anschluss (WAN)', b, 'internet');
      }
    }

    // ---- Internetanbieter
    if (t.isp) {
      const a = NW.ifaceAddr(d, 0);
      let b = `<p class="muted small">${t.rz
        ? 'Das Rechenzentrum hat ein eigenes öffentliches Netz. Server, die hier angeschlossen werden, bekommen automatisch per DHCP eine Adresse daraus. Verbinde das Rechenzentrum per Kabel mit einem Internetanbieter, damit seine Server im Internet erreichbar sind.'
        : 'Der Internetanbieter verteilt öffentliche (externe) IP-Adressen an alle Router und Server, die an seine Leitung angeschlossen werden – automatisch per DHCP.'}</p>
        <div class="port-fields">${field(t.rz ? 'IP-Adresse des Rechenzentrums' : 'IP-Adresse des Anbieters', 'ip', d.ip, 'ip', { disabled: dis })}</div>`;
      if (a) { const rg = NW.dhcpDefaultRange(a.ip, a.prefix); b += `<p class="small">Angeschlossene Geräte bekommen eine Adresse von ${esc(NW.ipStr(rg.from))} bis ${esc(NW.ipStr(rg.to))} und ${esc(d.ip.trim())} als Gateway.</p>`; }
      if (has('web') || (d.dns || '').trim()) {
        b += field(t.rz ? 'DNS-Server für die Server' : 'DNS-Server für die Kunden', 'dns', d.dns || '', 'dns', { disabled: dis, placeholder: 'leer = kein DNS-Server' });
        if (!dis && !(d.dns || '').trim()) {
          const ds = S.net.devices.find(o => o.services && o.services.dns && o.services.dns.on && NW.parseIP(o.ip) !== null && !NW.isPrivate(NW.parseIP(o.ip)));
          if (ds) b += `<div class="chips"><button class="chip suggest" data-act="isp-dns" data-val="${esc(ds.ip.trim())}">💡 ${esc(ds.name)} (${esc(ds.ip.trim())}) als DNS-Server übernehmen</button></div>`;
        }
      }
      const cust = NW.l2Endpoints(S.net, d.id, 0).map(e => {
        const x = NW.ifaceAddr(e.dev, e.port);
        return `<li>${esc(e.dev.name)}${T[e.dev.type].isp ? ` <span class="muted">(${T[e.dev.type].rz ? 'Rechenzentrum' : 'anderer Internetanbieter'})</span>` : ''} – ${x ? esc(NW.ipStr(x.ip)) : '<span class="muted">noch keine Adresse</span>'}</li>`;
      });
      b += `<h4>Angeschlossen</h4>${cust.length ? `<ul class="conn">${cust.join('')}</ul>` : `<p class="muted small">${t.rz ? 'Noch nichts. Verbinde Server und einen Internetanbieter per Kabel.' : 'Noch nichts. Verbinde einen Router (Internet-Anschluss), ein Rechenzentrum oder einen Server per Kabel.'}</p>`}`;
      h += sec('isp', 'Öffentliche Adressen', b);
    }

    // ---- IPv6 (für alle Geräte mit Adressen)
    if (has('v6')) {
      let b = '';
      if (t.host) b = v6HostHTML(d);
      else if (t.router) {
        const v6l = NW.ip6Of(S.net, d, NW.LAN), v6w = NW.ip6Of(S.net, d, NW.WAN);
        if (v6l.lanNet) b += `<p class="small">Vom Internetanbieter bekommt ${esc(d.name)} ein eigenes Netz für das Heimnetz: <code>${esc(v6l.lanNet)}</code>. Das gibt der Router im Heimnetz bekannt; jedes Gerät bildet daraus selbst seine globale Adresse – ohne DHCP und ohne NAT.</p>
          <p class="v6-row"><span class="v6-kind">Heimnetz</span><code>${esc(v6l.gua)}</code></p>
          <p class="v6-row"><span class="v6-kind">Internet</span><code>${esc(v6w.gua)}</code></p>`;
        else b += '<p class="muted small">Sobald der Internet-Anschluss mit einem Internetanbieter verbunden ist, bekommt der Router von ihm ein IPv6-Netz für das Heimnetz.</p>';
        b += `<p class="v6-row"><span class="v6-kind">Link-Local</span><code>${esc(v6l.ll)}</code></p>${compareHTML()}`;
      } else if (t.isp) {
        const v6 = NW.ip6Of(S.net, d, 0);
        b = `<p class="small">IPv6-Adressbereich: <code>${esc(v6.net.replace('::/64', '::/48'))}</code>. Jeder angeschlossene Router bekommt daraus ein eigenes Netz für sein Heimnetz, Server direkt beim Anbieter liegen in <code>${esc(v6.net)}</code>. Der Anbieter selbst hat <code>${esc(v6.gua)}</code>.</p>`;
      }
      h += sec('v6', 'IPv6 (automatisch)', b, 'v6', 'v6');
    }

    if (t.bus) h += '<p class="muted small">Das Bus-Kabel braucht keine IP-Adresse. Schließe alle Geräte mit einem Kabel daran an.</p>';
    else if (t.l2) h += `<p class="muted small">Ein ${esc(t.label)} braucht keine IP-Adresse – er leitet die Pakete nur weiter.</p>`;
    if (d.type === 'switch') {
      // Anschlüsse des Switches mit Belegung
      const ports = NW.portList(S.net, d);
      const free = ports.filter(p => !p.link).length;
      h += sec('ports', 'Anschlüsse (Ports)', `<p class="muted small">${ports.length} Anschlüsse, davon ${free} frei. Alle Anschlüsse gehören zum selben Netz – es gibt keinen besonderen Internet-Anschluss wie beim Router.</p>
        <ul class="conn router-conn">${ports.map(p => `<li><span class="port-name">${esc(p.name)}</span> ${p.other ? esc(p.other.name) : '<span class="muted">frei</span>'}</li>`).join('')}</ul>`);
    }
    if (t.btOnly) h += '<p class="muted small">Kopfhörer brauchen keine IP-Adresse. Sie werden per Bluetooth mit einem Gerät in der Nähe gekoppelt (Werkzeug „Bluetooth“).</p>';

    if (!ro && has('ausfall')) {
      const on = t.bus ? !!d.broken : !!d.off;
      const label = t.bus ? (on ? 'Bus-Kabel reparieren' : '⚡ Kabelbruch im Bus-Kabel simulieren') : (on ? 'Wieder einschalten' : '✕ Ausfall simulieren (ausschalten)');
      h += sec('fault', 'Ausfall testen', `<button class="btn small ${on ? 'primary' : ''}" data-act="fault">${label}</button>`, 'ausfall');
    }

    if (!t.host) h += sec('kabel', 'Kabel prüfen', cableCheckHTML(d), 'fehler');
    h += sec('conn', 'Verbindungen', connectionsHTML(d));

    if (!dis) h += '<button class="btn danger" data-act="del-dev">Gerät löschen</button>';
    insp.innerHTML = h;
    updateHints();
  }

  /**
   * Fehlersuche an einem Kabel: Stecker ansehen, Kabeltester, Kabel austauschen.
   * Im freien Bauen lassen sich hier auch Fehler einbauen (z. B. für eigene Aufgaben).
   */
  function faultFinderHTML(link, ro) {
    if (link.kind !== 'kabel' || !(has('fehler') || link.unplugged || link.defekt)) return '';
    let b = '';
    if (link.unplugged) {
      const end = NW.dev(S.net, link.unplugged === 'a' ? link.a : link.b);
      b += `<p class="fault-note">🔌 Der Stecker bei ${esc(end ? end.name : '')} steckt nicht richtig im Anschluss.</p>`;
      if (!ro) b += '<button class="btn small primary" data-act="fix-plug">Kabel richtig einstecken</button>';
    }
    if (S.cableTest === link.id) {
      const r = NW.testCable(S.net, link);
      b += `<p class="${r.ok ? 'fhint ok' : 'fault-note'}">${r.ok ? '✓ ' : ''}${esc(r.text)}</p>`;
      if (!ro && link.defekt && !link.unplugged) b += '<button class="btn small primary" data-act="fix-swap">Kabel austauschen</button>';
    } else if (!ro) b += '<button class="btn small" data-act="cable-test">🔍 Mit dem Kabeltester prüfen</button>';
    if (S.task.free && !ro && !link.locked) {
      b += `<details class="desc"><summary>Fehler einbauen (für die Fehlersuche)</summary>
        <label class="toggle"><input type="checkbox" data-act="inject-unplug" ${link.unplugged ? 'checked' : ''}> Stecker herausziehen</label>
        <label class="toggle"><input type="checkbox" data-act="inject-defekt" ${link.defekt ? 'checked' : ''}> Kabel kaputt (man sieht es nicht, nur der Kabeltester zeigt es)</label></details>`;
    }
    return `<div class="group"><h4>Fehlersuche</h4>${b}</div>`;
  }

  /** Löschen mit „Rückgängig“: Vorher wird das ganze Netzwerk gemerkt. */
  function removeWithUndo(what, fn) {
    const before = NW.clone(S.net), task = S.task;
    fn();
    if (S.selected && !NW.dev(S.net, S.selected) && !S.net.links.some(l => l.id === S.selected)) S.selected = null;
    renderAll(); scheduleSave();
    toast(`${what} gelöscht.`, '', { label: 'Rückgängig', run: () => {
      if (readOnly() || S.task !== task || $('screen-editor').hidden) return;
      S.net = before; S.goalPrev = null; renderAll(); scheduleSave();
      toast(`${what} ist wieder da.`, 'ok');
    } });
  }

  function setPath(obj, path, value) {
    const parts = path.split('.');
    let o = obj;
    for (let i = 0; i < parts.length - 1; i++) o = o[parts[i]];
    o[parts[parts.length - 1]] = value;
  }

  function hintFor(d, check, value, path) {
    const v = (value || '').trim();
    switch (check) {
      case 'range': {
        if (!v) return ['', ''];
        const x = NW.parseIP(v);
        if (x === null) return ['bad', 'Keine gültige IPv4-Adresse.'];
        const i = Number(path.split('.')[1]);
        const a = NW.ifaceAddr(d, i);
        if (a && !NW.sameNet(x, a.ip, a.prefix)) return ['bad', 'Die Adresse muss im Netz dieses Anschlusses liegen. Sonst gilt der Standardbereich.'];
        if (a && NW.ipProblem(v)) return ['bad', NW.ipProblem(v)];
        return ['', ''];
      }
      case 'ip':
      case 'portip':
        if (!v) return check === 'ip' ? ['warn', 'Noch keine IP-Adresse.'] : ['', ''];
        if (NW.parseIP(v) === null) return ['bad', 'Keine gültige IPv4-Adresse: vier Zahlen von 0 bis 255, getrennt durch Punkte.'];
        {
          const pr = NW.ipProblem(v);
          if (pr) return ['bad', pr];
          if (NW.isApipa(NW.parseIP(v))) return ['warn', 'Notfall-Adresse (APIPA): Es wurde kein DHCP-Server gefunden. Sie funktioniert nur direkt im selben Netz.'];
          const ah = check === 'ip' && !d.locked && !d.dhcp ? NW.addrHint(S.net, d.id) : '';
          if (ah) return ['warn', ah];
          return ['ok', NW.isPrivate(NW.parseIP(v)) ? 'lokale (private) Adresse' : 'öffentliche (externe) Adresse'];
        }
      case 'gw': {
        if (!v) return ['', ''];
        const g = NW.parseIP(v);
        if (g === null) return ['bad', 'Keine gültige IPv4-Adresse.'];
        const a = NW.ifaceAddr(d, 0);
        if (a && !NW.sameNet(g, a.ip, a.prefix) && !d.locked && !d.dhcp && NW.addrHint(S.net, d.id)) return ['warn', 'Gateway und IP-Adresse liegen in verschiedenen Netzen. Prüfe zuerst die IP-Adresse oben.'];
        if (a && !NW.sameNet(g, a.ip, a.prefix)) return ['bad', `Das Gateway muss im selben Netz liegen wie das Gerät, hier also ${NW.netName(a.ip, a.prefix)}.`];
        if (a && g === a.ip) return ['bad', 'Das ist die eigene Adresse – hier gehört die Adresse des Routers hin.'];
        return ['', ''];
      }
      case 'dnsfwd':
        if (v && NW.parseIP(v) !== null && NW.parseIP(v) === NW.parseIP(d.ip || '')) return ['bad', 'Das ist die eigene Adresse. Trage einen anderen DNS-Server ein.'];
        // weiter wie bei 'dns'
      case 'dns':
      case 'dnsip':
        if (!v) return ['', ''];
        return NW.parseIP(v) === null ? ['bad', 'Keine gültige IPv4-Adresse.'] : ['', ''];
      default: return ['', ''];
    }
  }

  function updateHints() {
    const d = NW.dev(S.net, S.selected);
    if (!d) return;
    insp.querySelectorAll('input[data-check]').forEach(inp => {
      const check = inp.dataset.check;
      if (!check) return;
      const [cls, txt] = hintFor(d, check, inp.value, inp.dataset.path);
      const hEl = insp.querySelector(`.fhint[data-for="${CSS.escape(inp.dataset.path)}"]`);
      inp.classList.toggle('invalid', cls === 'bad');
      if (hEl) { hEl.textContent = txt; hEl.className = 'fhint ' + cls; }
    });
  }

  insp.addEventListener('input', ev => {
    const inp = ev.target;
    if (inp.id === 'svc-target') { markSvcButtons(); return; }
    if (inp.id === 'file-target') { markFileButtons(); return; }
    if (!inp.dataset.path || readOnly()) return;
    const d = NW.dev(S.net, S.selected);
    if (!d || d.locked) return;
    const val = inp.type === 'checkbox' ? inp.checked : inp.value;
    setPath(d, inp.dataset.path, val);
    // Die Subnetzmaske ist fest (kein Eingabefeld) und folgt der IP-Adresse
    const mp = inp.dataset.path.match(/^(ports\.\d+\.)?ip$/);
    if (mp && typeof val === 'string') { const n = NW.parseIP(val.trim()); setPath(d, (mp[1] || '') + 'mask', n === null ? NW.MASK : NW.maskFor(n)); }
    // DHCP am Router einschalten: Hat der Anschluss noch keine Adresse, bekommt er automatisch eine
    const dm = inp.dataset.path.match(/^ports\.(\d+)\.dhcp\.on$/);
    if (dm && val && !NW.ifaceAddr(d, Number(dm[1]))) setPortAuto(d, Number(dm[1]));
    if (inp.dataset.path === 'modem' && !val) {
      const n = NW.setModem(S.net, d, false);
      if (n) toast('Modem aus: Die Leitung zum Internetanbieter wurde getrennt.');
    }
    if (inp.dataset.path === 'wlan' && !val) {
      const n = NW.setRouterWlan(S.net, d, false);
      if (n) toast(`WLAN aus: ${n === 1 ? 'Ein Gerät wurde' : n + ' Geräte wurden'} getrennt.`);
    }
    if (T[d.type].isp && inp.dataset.path === 'dns' && (NW.parseIP(val) !== null || !val.trim())) NW.refreshDns(S.net);
    // Router: geänderter DNS-Server im Heimnetz → Geräte mit DHCP übernehmen ihn (wie bei einer Verlängerung)
    if (T[d.type].router && (inp.dataset.path === 'dnsRelay' || /^ports\.\d+\.(dhcp\.)?dns$/.test(inp.dataset.path)) && (typeof val === 'boolean' || NW.parseIP(val) !== null || !val.trim())) {
      const n = NW.refreshDns(S.net, true);
      if (n) toast(`${n === 1 ? 'Ein Gerät hat' : n + ' Geräte haben'} den neuen DNS-Server per DHCP übernommen.`, 'ok');
    }
    if (inp.type === 'checkbox') renderInspector(); else updateHints();
    refreshNameStatus(d);
    renderCanvas(); renderGoals(); scheduleSave();
    if (dm && val) autoDhcp();
  });

  /** Namen der Dienste: Stand im DNS neu anzeigen (z. B. nach Tippen des Namens oder einer neuen IP-Adresse). */
  function refreshNameStatus(d) {
    const dis = readOnly() || d.locked;
    insp.querySelectorAll('.name-dns[data-svc]').forEach(el => { el.innerHTML = nameStatusHTML(d, el.dataset.svc, dis); });
  }

  function setPortAuto(d, i) {
    const sg = NW.suggestPortIP(S.net, d, i);
    d.ports[i].ip = sg.ip; d.ports[i].mask = sg.mask;
    toast(`${d.name} hat im Heimnetz die feste Adresse ${sg.ip} bekommen. Du kannst sie ändern.`, 'ok');
  }

  /** Geräte auf „Automatisch (DHCP)" ohne Adresse fragen nach, sobald ein DHCP-Server erreichbar ist – wie in echt. */
  async function autoDhcp() {
    for (let k = 0; k < 20; k++) {
      if (S.busy) return;
      // ohne Adresse: fragen (notfalls APIPA); mit Notfall-Adresse: erneut fragen, sobald ein DHCP-Server da ist
      const h = S.net.devices.find(x => {
        // Router: externe Adresse holen, sobald der Internet-Anschluss angeschlossen ist
        if (T[x.type].router) return !x.off && NW.parseIP(x.ports[NW.WAN].ip || '') === null && !!NW.ispOf(S.net, x) && NW.dhcp(S.net, x.id).ok;
        if (!T[x.type].host || !x.dhcp || x.off || !NW.linksOf(S.net, x.id).length) return false;
        const ip = NW.parseIP(x.ip);
        if (ip === null) return true;
        return NW.isApipa(ip) && NW.dhcp(S.net, x.id).ok;
      });
      if (!h) return;
      await doDhcp(h);
    }
  }

  insp.addEventListener('keydown', ev => {
    if (ev.key !== 'Enter') return;
    if (ev.target.id === 'ping-target') { ev.preventDefault(); doPing(); }
    if (ev.target.id === 'url-target') { ev.preventDefault(); doBrowse(); }
    if (ev.target.id === 'svc-target') {
      ev.preventDefault();
      // Eingabetaste: Bietet der Server genau einen passenden Dienst an, wird er benutzt
      const m = svcMatches(ev.target.value);
      if (m.length === 1 || (m.length === 2 && m.includes('mail') && m.includes('mailget'))) doService(m[0]);
      else toast('Tippe auf einen der Knöpfe unter dem Feld, z. B. „Video ansehen“.', 'error');
    }
    if (ev.target.id === 'file-target') {
      ev.preventDefault();
      // Eingabetaste: Passt nur einer der beiden Knöpfe, wird er benutzt
      const d = NW.dev(S.net, S.selected), m = fileMatches(d);
      if (m.length === 1) doFile(d, m[0]);
      else toast('Tippe auf „Datei senden“ oder „Dateien holen“.', 'error');
    }
    const hm = (ev.target.dataset.path || '').match(/^services\.(\w+)\.host$/);
    if (hm) {
      ev.preventDefault();
      // Eingabetaste im Feld „Name im Internet“: Gibt es genau einen Knopf zum Eintragen, wird er benutzt
      const btns = [...insp.querySelectorAll(`.name-dns[data-svc="${hm[1]}"] [data-act="name-dns"]`)];
      if (btns.length === 1) btns[0].click();
      else if (btns.length > 1) toast('Tippe auf einen der Knöpfe „Bei … eintragen“ unter dem Feld.', 'error');
      else ev.target.blur();
    }
  });

  insp.addEventListener('click', async ev => {
    const b = ev.target.closest('[data-act], [data-fill], [data-jump]');
    if (!b) return;
    if (b.dataset.jump) { jumpTo(b.dataset.jump); return; }
    if (b.dataset.fill) {
      const target = $({ ping: 'ping-target', url: 'url-target', file: 'file-target', svc: 'svc-target' }[b.dataset.fill]);
      target.value = b.dataset.val;
      if (b.dataset.fill === 'svc') markSvcButtons();
      if (b.dataset.fill === 'file') markFileButtons();
      return;
    }
    if (b.dataset.act === 'stadt') {
      const l = S.net.links.find(x => x.id === S.selected);
      if (!l || l.locked || readOnly()) return;
      const want = b.dataset.val === '1';
      if (!!l.stadt === want) return;
      if (want) l.stadt = true; else delete l.stadt;
      toast(want ? 'Aus dem Kabel ist eine Glasfaserleitung quer durch die Stadt geworden.' : 'Die Leitung ist wieder ein normales Netzwerkkabel.', 'ok');
      renderAll(); scheduleSave();
      return;
    }
    const d = NW.dev(S.net, S.selected);
    switch (b.dataset.act) {
      case 'ping': doPing(); break;
      case 'fault': {
        const id = S.selected;
        const l = S.net.links.find(x => x.id === id);
        const was = l ? !!l.broken : T[d.type].bus ? !!d.broken : !!d.off;
        NW.setFault(S.net, id, !was);
        renderAll(); scheduleSave();
        if (was) autoDhcp();
        break;
      }
      case 'cable-test': S.cableTest = S.selected; renderInspector(); break;
      case 'test-link': {
        // Vom Gerät aus: Kabel auswählen und gleich mit dem Kabeltester prüfen
        if (!S.net.links.some(l => l.id === b.dataset.link)) break;
        S.selected = S.cableTest = b.dataset.link;
        renderCanvas(); renderInspector(); break;
      }
      case 'fix-plug': case 'fix-swap': case 'dev-wlan': {
        if (readOnly()) break;
        const id = S.selected;
        if (b.dataset.act === 'dev-wlan' && !b.checked) d.wlanOff = true;
        else NW.fixFault(S.net, id, { 'fix-plug': 'plug', 'fix-swap': 'swap', 'dev-wlan': 'wlan' }[b.dataset.act]);
        toast({ 'fix-plug': 'Der Stecker sitzt jetzt richtig.', 'fix-swap': 'Das kaputte Kabel ist gegen ein neues ausgetauscht.', 'dev-wlan': d && d.wlanOff ? 'WLAN ausgeschaltet.' : 'WLAN eingeschaltet.' }[b.dataset.act], 'ok');
        renderAll(); scheduleSave();
        if (!(d && d.wlanOff)) autoDhcp();
        break;
      }
      case 'inject-unplug': case 'inject-defekt': {
        const l = S.net.links.find(x => x.id === S.selected);
        if (!l || l.locked || readOnly()) break;
        if (b.dataset.act === 'inject-unplug') { if (b.checked) l.unplugged = 'b'; else delete l.unplugged; }
        else if (b.checked) l.defekt = true; else delete l.defekt;
        S.cableTest = null;
        renderAll(); scheduleSave(); break;
      }
      case 'music': doMusic(d); break;
      case 'new-file': {
        const f = NW.newFile(d);
        toast(`Neue Datei „${f}“ angelegt.`, 'ok');
        renderInspector(); scheduleSave(); break;
      }
      case 'send-file': doFile(d, 'send'); break;
      case 'get-files': doFile(d, 'get'); break;
      case 'browse': doBrowse(); break;
      case 'svc': doService(b.dataset.svc); break;
      case 'tcp-details':
        S.tcp = b.checked; store.set('nw_tcp', S.tcp ? '1' : '0');
        toast(S.tcp ? 'Bei TCP siehst du jetzt auch Verbindungsaufbau, Bestätigungen und Verbindungsabbau.' : 'TCP wird wieder kurz gezeigt.');
        break;
      case 'loss': {
        const l = S.net.links.find(x => x.id === S.selected);
        if (!l || readOnly()) break;
        l.loss = b.checked;
        if (!l.loss) delete l.loss;
        renderAll(); scheduleSave(); break;
      }
      case 'close-insp':
        S.selected = null; renderCanvas(); renderInspector(); break;
      case 'del-dev':
        S.selected = null; removeWithUndo(d.name, () => NW.removeDevice(S.net, d.id)); break;
      case 'del-link': {
        const id = S.selected;
        S.selected = null; removeWithUndo('Verbindung', () => NW.removeLink(S.net, id)); break;
      }
      case 'mode-manual':
        if (!d.dhcp) break;
        d.dhcp = false; renderAll(); scheduleSave(); break;
      case 'mode-dhcp':
        if (d.dhcp) break;
        d.dhcp = true; d.ip = ''; d.gw = ''; d.dns = '';
        renderAll(); scheduleSave(); doDhcp(d); break;
      case 'dhcp': doDhcp(d); break;
      case 'replug': {
        const r = NW.replug(S.net, b.dataset.link || S.selected, b.dataset.dev);
        if (!r.ok) toast(r.reason, 'error');
        else toast(r.iface === NW.WAN ? 'Das Kabel steckt jetzt im Internet-Anschluss (WAN).' : 'Das Kabel steckt jetzt in einem LAN-Anschluss (Heimnetz).', 'ok');
        renderAll(); scheduleSave();
        if (r.ok) autoDhcp();
        break;
      }
      case 'port-auto':
        setPortAuto(d, Number(b.dataset.i)); renderAll(); scheduleSave(); break;
      case 'suggest-ip': {
        const sg = NW.suggest(S.net, d.id);
        if (sg.ip) { d.ip = sg.ip; d.mask = sg.mask; }
        renderAll(); scheduleSave(); break;
      }
      case 'suggest-gw': {
        const sg = NW.suggest(S.net, d.id);
        if (sg.gw) d.gw = sg.gw;
        renderAll(); scheduleSave(); break;
      }
      case 'suggest-dns': {
        const sg = NW.suggest(S.net, d.id);
        if (sg.dns) d.dns = sg.dns;
        renderAll(); scheduleSave(); break;
      }
      case 'isp-dns':
        d.dns = b.dataset.val;
        { const n = NW.refreshDns(S.net); if (n) toast(`${n === 1 ? 'Ein Gerät hat' : n + ' Geräte haben'} den neuen DNS-Server per DHCP übernommen.`, 'ok'); }
        renderAll(); scheduleSave(); break;
      case 'dns-forward':
        d.services.dns.forward = b.dataset.val; renderInspector(); renderGoals(); scheduleSave(); break;
      case 'name-dns': {
        if (readOnly() || d.locked) break;
        const r = NW.registerName(S.net, d.id, b.dataset.svc, b.dataset.dns);
        if (r.ok) toast(`${NW.dev(S.net, b.dataset.dns).name} übersetzt jetzt ${r.host} in ${r.ip}.`, 'ok');
        else toast(r.error, 'error');
        renderInspector(); renderGoals(); scheduleSave(); break;
      }
      case 'dns-add':
        d.services.dns.entries.push({ name: '', ip: '' }); renderInspector(); scheduleSave(); break;
      case 'dns-del':
        d.services.dns.entries.splice(Number(b.dataset.i), 1); renderInspector(); renderGoals(); scheduleSave(); break;
    }
  });

  // ---------------------------------------------------------------- Protokoll (Paket-Log)
  // Bereich „Datenpakete“: leer nur eine Zeile, mit Paketen größer; über die Überschrift ein- und ausklappbar
  const logWrap = $('log-wrap');
  function updateLog() {
    const n = $('log').querySelectorAll('.log-entry').length;
    logWrap.classList.toggle('empty', !n);
    $('log-count').textContent = n ? `(${n})` : '';
    $('log-toggle').setAttribute('aria-expanded', String(!logWrap.classList.contains('zu')));
  }
  function resetLog() { $('log').innerHTML = LOG_EMPTY; logWrap.classList.remove('zu'); updateLog(); }
  $('log-toggle').addEventListener('click', () => { logWrap.classList.toggle('zu'); updateLog(); });
  function logStep(step) {
    const log = $('log');
    const empty = log.querySelector('.log-empty');
    if (empty) empty.remove();
    logWrap.classList.remove('zu');
    const div = document.createElement('div');
    div.className = 'log-entry ' + (step.kind || '') + (step.ok === false ? ' failed' : '') + (step.tcp ? ' tcp' : '');
    const pc = /^TCP/.test(step.proto || '') ? ' tcp' : /^UDP/.test(step.proto || '') ? ' udp' : '';
    div.innerHTML = `<span class="log-label">${esc(step.label)}</span>${step.proto ? `<span class="log-proto${pc}">${esc(step.proto)}</span>` : ''}<span class="log-text">${esc(step.text || '')}</span>${step.note ? `<span class="log-note">↔ ${esc(step.note)}</span>` : ''}`;
    log.prepend(div);
    while (log.children.length > 40) log.lastChild.remove();
    updateLog();
  }
  function logResult(ok, text, hint) {
    const log = $('log');
    const div = document.createElement('div');
    div.className = 'log-entry result ' + (ok ? 'ok' : 'bad');
    // Nach der Abgabe ist nichts mehr änderbar: Tipps zum Ändern gehen erst nach dem Zurücknehmen
    if (!ok && hint && readOnly()) hint = 'Du hast schon abgegeben. Nimm die Abgabe zurück, um etwas zu ändern. ' + hint;
    div.innerHTML = `<span class="log-label">${ok ? '✓ Erfolg' : '✕ Problem'}</span><span class="log-text">${esc(text)}${hint ? `<br><span class="log-hint">Tipp: ${esc(hint)}</span>` : ''}</span>`;
    const empty = log.querySelector('.log-empty');
    if (empty) empty.remove();
    log.prepend(div);
    logWrap.classList.remove('zu');
    updateLog();
  }

  async function runSteps(steps) {
    S.busy = true;
    document.body.classList.add('busy');
    try { await NWView.animate(canvas, S.net, steps, step => logStep(step)); }
    finally { S.busy = false; document.body.classList.remove('busy'); }
  }

  async function doPing() {
    if (S.busy) return;
    const d = NW.dev(S.net, S.selected);
    const target = $('ping-target').value.trim();
    const res = NW.ping(S.net, d.id, target);
    if (!res.steps.length) { logResult(false, res.error, res.hint); return; }
    await runSteps(res.steps);
    if (res.ok) {
      const t = NW.dev(S.net, res.target);
      if (res.v6) logResult(true, `Ping per IPv6 erfolgreich: ${t.name} (${target}) hat geantwortet.` + (res.linkLocal ? ' Link-Local-Adressen funktionieren nur im eigenen Netz.' : res.viaRouter ? ` Kein NAT: ${t.name} hat die echte Adresse ${res.seenSrc} von ${d.name} gesehen.` : ''));
      else logResult(true, `Ping erfolgreich: ${t.name} (${target}) hat geantwortet.` + natText(res.nat));
    } else logResult(false, res.error, res.hint);
    NW.logEvent(S.net, Object.assign({ type: 'ping', src: d.id, target: res.target, ok: !!res.ok, to: target, error: res.ok ? '' : res.error || '', fault: res.fault || '', faults: NW.activeFaults(S.net) }, res.v6 ? { v6: true, ll: !!res.linkLocal } : {}));
    renderGoals(); scheduleSave();
  }

  async function doDhcp(d) {
    if (S.busy || !d) return;
    const res = NW.dhcp(S.net, d.id);
    if (res.steps.length) await runSteps(res.steps);
    if (res.ok) {
      NW.applyLease(d, res.lease);
      const srv = NW.dev(S.net, res.server);
      if (T[d.type].router) {
        logResult(true, `${d.name} hat von ${srv ? srv.name : 'dem Internetanbieter'} die externe (öffentliche) Adresse ${res.lease.ip} bekommen. Damit ist das Heimnetz mit dem Internet verbunden.`);
        NW.refreshDns(S.net); // Geräte im Heimnetz erfahren beim Verlängern den DNS-Server des Anbieters
      }
      else logResult(true, `${d.name} hat von ${srv ? srv.name : 'dem DHCP-Server'} die Adresse ${res.lease.ip} bekommen.`);
    } else if (res.apipa) {
      NW.applyLease(d, res.apipa);
      logResult(false, `${res.error} ${d.name} gibt sich deshalb selbst die Notfall-Adresse ${res.apipa.ip} (APIPA). Damit erreicht es nur Geräte, die direkt im selben Netz auch eine 169.254-Adresse haben – ohne Gateway, also nicht das Internet.`, res.hint);
    } else logResult(false, res.error, res.hint);
    NW.logEvent(S.net, { type: 'dhcp', src: d.id, ok: !!res.ok });
    renderAll(); scheduleSave();
  }

  async function doMusic(d) {
    if (S.busy || !d) return;
    const res = NW.playMusic(S.net, d.id);
    if (res.steps.length) await runSteps(res.steps);
    if (res.ok) logResult(true, `${NW.dev(S.net, res.target).name} spielen die Musik von ${d.name}. Die Töne kommen per Bluetooth – ohne IP-Adresse, ohne Router, nur über wenige Meter (PAN).`);
    else logResult(false, res.error, res.hint);
    NW.logEvent(S.net, { type: 'music', src: d.id, target: res.target || null, ok: !!res.ok, error: res.ok ? '' : res.error || '' });
    renderGoals(); scheduleSave();
  }

  async function doFile(d, dir) {
    if (S.busy || !d) return;
    const target = ($('file-target') || {}).value || '';
    const file = ($('file-pick') || {}).value || '';
    const res = dir === 'send' ? NW.sendFile(S.net, d.id, target.trim(), file) : NW.getFiles(S.net, d.id, target.trim());
    if (res.steps.length) await runSteps(res.steps);
    const t = res.target ? NW.dev(S.net, res.target) : null;
    if (res.ok) {
      const how = res.mode === 'server'
        ? `Client-Server: ${d.name} ist der Client, ${t.name} der Server. Die Datei liegt zentral auf dem Server und kann dort jederzeit abgeholt werden – auch wenn der Absender nicht mehr da ist.`
        : `Peer-to-Peer: ${d.name} und ${t.name} tauschen direkt, ohne Server. Beide sind gleichberechtigt – jedes Gerät kann Dateien anbieten und holen. Dafür müssen beide gleichzeitig erreichbar sein.`;
      logResult(true, (dir === 'send' ? `„${res.files[0]}“ ist bei ${t.name} angekommen. ` : `${d.name} hat ${res.files.map(f => '„' + f + '“').join(', ')} von ${t.name} bekommen. `) + how);
    } else logResult(false, res.error, res.hint);
    NW.logEvent(S.net, { type: 'file', src: d.id, target: res.target || null, mode: res.mode || null, dir, files: res.files || [], ok: !!res.ok, error: res.ok ? '' : res.error || '' });
    renderAll(); scheduleSave();
  }

  function natText(n) {
    return n ? ` ${n.target} hat als Absender nur ${n.outside} gesehen – die externe Adresse von ${n.router}. Die lokale Adresse ${n.inside} bleibt im Heimnetz (NAT).` : '';
  }

  async function doBrowse() {
    if (S.busy) return;
    const d = NW.dev(S.net, S.selected);
    const url = $('url-target').value.trim();
    const res = NW.browse(S.net, d.id, url, { tcp: S.tcp && has('dienste') });
    if (res.steps.length) await runSteps(res.steps);
    const u = NW.parseURL(url);
    NW.logEvent(S.net, { type: 'web', src: d.id, host: u ? u.host : url, ok: !!res.ok, lost: !!res.lost, tcp: !!res.tcp, error: res.ok ? '' : res.error || '' });
    if (res.ok) {
      logResult(true, res.message + natText(res.nat));
      openModal(`<div class="browser"><div class="browser-bar"><span class="dots"><i></i><i></i><i></i></span><span class="browser-url">http://${esc(res.page.host)}/</span></div>
        <div class="browser-page"><h1>${esc(res.page.title || '(ohne Titel)')}</h1><p>${esc(res.page.text)}</p></div>
        <p class="muted small">Geladen auf ${esc(d.name)} · Server-IP ${esc(res.page.ip)} · über HTTP-Request und HTTP-Response</p></div>`);
    } else logResult(false, res.error, res.hint);
    renderGoals(); scheduleSave();
  }

  /** Internetdienst nutzen: E-Mail senden/abrufen, Video, Videoanruf, Online-Spiel. */
  async function doService(action) {
    if (S.busy) return;
    const d = NW.dev(S.net, S.selected);
    const target = $('svc-target').value.trim();
    const res = NW.useService(S.net, d.id, action, target, { tcp: S.tcp && has('dienste') });
    if (res.steps.length) await runSteps(res.steps);
    const u = NW.parseURL(target);
    NW.logEvent(S.net, { type: 'svc', action, src: d.id, host: u ? u.host : target, ok: !!res.ok, lost: !!res.lost, tcp: !!res.tcp, error: res.ok ? '' : res.error || '' });
    if (res.ok) {
      const srv = NW.dev(S.net, res.target);
      if (action === 'mail') {
        const box = srv.services.mail.box || (srv.services.mail.box = []);
        box.push(res.mail);
        if (box.length > 20) box.splice(0, box.length - 20);
      }
      logResult(true, res.message + natText(res.nat));
      if (action === 'mailget') {
        openModal(`<h2 class="modal-title">Postfach auf ${esc(srv.name)}</h2>
          ${res.mails.length ? `<ul class="mail-list">${res.mails.map(m => `<li><b>Von: ${esc(m.from)}</b><br>${esc(m.text)}</li>`).join('')}</ul>` : '<p>Das Postfach ist leer. Schicke zuerst von einem Gerät eine E-Mail an diesen Server.</p>'}
          <p class="muted small">Abgerufen auf ${esc(d.name)} über IMAP (TCP · Port 143). Die E-Mails lagen auf dem Server, bis sie abgerufen wurden.</p>`);
      }
    } else logResult(false, res.error, res.hint);
    renderGoals(); scheduleSave();
  }

  // Musterlösungen können während der Stunde freigegeben werden
  setInterval(async () => {
    if (!S.token || document.hidden) return;
    const asked = Date.now();
    await refreshMe();
    if ($('screen-editor').hidden) return;
    // Hat die Lehrkraft die Arbeit gelöscht, nicht stillschweigend weiterspeichern, sondern neu beginnen
    if (S.task && !S.task.free && S.onServer && !S.saveTimer && (S.savedAt || 0) < asked
      && S.me && S.me.works && !S.me.works[S.task.id]) {
      S.onServer = false;
      toast('Deine Lehrkraft hat deine Arbeit zu dieser Aufgabe gelöscht. Du fängst neu an.', 'error');
      openTask(S.task.id);
      return;
    }
    // Hat die Lehrkraft die Abgabe zurückgegeben, gleich weiterarbeiten lassen
    const w = S.task && !S.task.free && S.me && S.me.works && S.me.works[S.task.id];
    if (w && S.submitted && !w.submitted && (S.savedAt || 0) < asked) {
      S.submitted = false;
      renderAll();
      toast('Deine Lehrkraft hat dir die Abgabe zurückgegeben. Du kannst weiterarbeiten.', 'ok');
    }
    updateSolutionButton();
  }, 15000);

  start();
})();
