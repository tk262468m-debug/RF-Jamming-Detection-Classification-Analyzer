/* Shell behaviour: toasts, notifications, search, settings and sidebar. */

function savePref(key, value) {
  try { localStorage.setItem('jam.' + key, value); } catch (_) {}
}
function loadPref(key) {
  try { return localStorage.getItem('jam.' + key); } catch (_) { return null; }
}

function toast(message, level = 'good') {
  const box = document.getElementById('toasts');
  const el = document.createElement('div');
  el.className = 'toast ' + level;
  el.textContent = message;
  box.appendChild(el);
  while (box.children.length > 3) box.firstChild.remove();
  setTimeout(() => el.remove(), 4000);
}

const notifications = [];
let unread = 0;
let lastTier = null;

function renderNotifications() {
  const list = document.getElementById('notifList');
  list.textContent = '';
  if (!notifications.length) {
    const empty = document.createElement('div');
    empty.className = 'empty-state';
    empty.textContent = 'No notifications';
    list.appendChild(empty);
  }
  notifications.forEach(n => {
    const item = document.createElement('div');
    item.className = 'notif-item ' + n.level;
    item.textContent = n.message;
    const time = document.createElement('time');
    time.textContent = n.time;
    item.appendChild(time);
    list.appendChild(item);
  });
  const badge = document.getElementById('notifCount');
  badge.hidden = unread === 0;
  badge.textContent = unread > 9 ? '9+' : String(unread);
}

function notify(message, level = 'good') {
  if (notifications[0] && notifications[0].message === message) return;
  notifications.unshift({ message, level, time: new Date().toLocaleTimeString() });
  if (notifications.length > 30) notifications.pop();
  if (document.getElementById('notifPanel').hidden) unread += 1;
  renderNotifications();
}

/* Only changes in channel status are logged, so live streaming does not flood the list. */
function reportTier(tier, d) {
  if (tier !== lastTier) {
    if (tier === 'jammed') notify(`Jamming detected: ${d.ml_display}`, 'bad');
    else if (tier === 'warning') notify(d.ml_prediction !== 'clean' ? `Interference warning: ${d.ml_display}` : 'Interference warning: close to the detection threshold', 'warn');
    else if (lastTier) notify('Channel is clean again', 'good');
    lastTier = tier;
  }
}

function showError(message) {
  document.getElementById('errText').textContent = message;
  document.getElementById('errBanner').style.display = 'flex';
  notify(message, 'bad');
}

/* ---------------- Search ---------------- */
function searchEntries() {
  const pages = Array.from(document.querySelectorAll('.nav-item')).map(b => ({
    label: b.querySelector('.nav-label').textContent, kind: 'Page', run: () => navigate(b.dataset.page, b)
  }));
  const jammers = Array.from(document.getElementById('jammerSel').options).map(o => ({
    label: 'Simulate: ' + o.textContent.replace(/^\d+\.\s*/, ''), kind: 'Scenario', run: () => {
      if (mode !== 'sim') switchToSimMode(false);
      document.getElementById('jammerSel').value = o.value;
      runIteration();
    }
  }));
  const actions = [
    { label: 'Analyze frame', run: runIteration },
    { label: 'Export analysis as JSON', run: exportSnapshot },
    { label: 'Switch light or dark mode', run: toggleTheme },
    { label: 'Compare bit error rate across hosts', run: () => { navigate('performance'); compareHosts(); } }
  ].map(a => ({ ...a, kind: 'Action' }));
  return [...pages, ...actions, ...jammers];
}

let searchHits = [];
let searchSel = 0;

function renderSearch() {
  const q = document.getElementById('searchInput').value.trim().toLowerCase();
  searchHits = searchEntries().filter(e => (e.label + ' ' + e.kind).toLowerCase().includes(q));
  searchSel = Math.min(searchSel, Math.max(searchHits.length - 1, 0));
  const box = document.getElementById('searchResults');
  box.textContent = '';
  if (!searchHits.length) {
    box.innerHTML = '<div class="empty-state">No matches</div>';
    return;
  }
  searchHits.forEach((e, i) => {
    const btn = document.createElement('button');
    btn.className = 'search-item' + (i === searchSel ? ' sel' : '');
    const name = document.createElement('span'); name.textContent = e.label;
    const kind = document.createElement('span'); kind.textContent = e.kind;
    btn.append(name, kind);
    btn.onclick = () => { closeSearch(); e.run(); };
    box.appendChild(btn);
  });
  box.children[searchSel].scrollIntoView({ block: 'nearest' });
}

function openSearch() {
  closePanels();
  document.getElementById('searchOverlay').hidden = false;
  const input = document.getElementById('searchInput');
  input.value = '';
  searchSel = 0;
  renderSearch();
  input.focus();
}
function closeSearch() {
  document.getElementById('searchOverlay').hidden = true;
}

/* ---------------- Panels, sidebar, keyboard ---------------- */
function closePanels() {
  [['notifPanel', 'notifBtn'], ['settingsPanel', 'settingsBtn']].forEach(([panel, btn]) => {
    document.getElementById(panel).hidden = true;
    document.getElementById(btn).setAttribute('aria-expanded', 'false');
  });
}

function togglePanel(panelId, btn) {
  const panel = document.getElementById(panelId);
  const open = panel.hidden;
  closePanels();
  panel.hidden = !open;
  btn.setAttribute('aria-expanded', String(open));
}

window.addEventListener('DOMContentLoaded', () => {
  if (loadPref('theme') === 'dark') toggleTheme();
  if (loadPref('collapsed') === '1') document.body.classList.add('collapsed');
  renderNotifications();

  document.getElementById('collapseBtn').onclick = () => {
    const collapsed = document.body.classList.toggle('collapsed');
    savePref('collapsed', collapsed ? '1' : '0');
    setTimeout(renderActivePageVisuals, 220);
    setTimeout(() => window.dispatchEvent(new Event('resize')), 220);
  };
  document.getElementById('notifBtn').onclick = e => {
    togglePanel('notifPanel', e.currentTarget);
    unread = 0;
    renderNotifications();
  };
  document.getElementById('notifClear').onclick = () => { notifications.length = 0; unread = 0; renderNotifications(); };
  document.getElementById('settingsBtn').onclick = e => togglePanel('settingsPanel', e.currentTarget);
  document.getElementById('searchBtn').onclick = openSearch;
  document.getElementById('searchInput').oninput = () => { searchSel = 0; renderSearch(); };
  document.getElementById('searchOverlay').onclick = e => { if (e.target.id === 'searchOverlay') closeSearch(); };

  document.addEventListener('click', e => {
    if (!e.target.closest('#notifPanel, #settingsPanel, #notifBtn, #settingsBtn')) closePanels();
  });
  document.addEventListener('keydown', e => {
    if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'k') { e.preventDefault(); openSearch(); return; }
    if (e.key === 'Escape') {
      closeSearch(); closePanels();
      document.getElementById('figModal').classList.remove('open');
      document.getElementById('navDrawer').classList.remove('open');
    }
    if (document.getElementById('searchOverlay').hidden) return;
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      e.preventDefault();
      const n = searchHits.length || 1;
      searchSel = (searchSel + (e.key === 'ArrowDown' ? 1 : n - 1)) % n;
      renderSearch();
    }
    if (e.key === 'Enter' && searchHits[searchSel]) {
      e.preventDefault();
      const hit = searchHits[searchSel];
      closeSearch();
      hit.run();
    }
  });
});
