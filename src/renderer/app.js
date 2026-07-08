'use strict';

const $ = (sel) => document.querySelector(sel);
const PROV_LABEL = { claude: 'CC', codex: 'CX', opencode: 'OC', cursor: 'CU' };
const STATE_LABEL = { Working: '运行中', Waiting: '等待确认', Done: '完成', Idle: '空闲', Error: '报错' };

let settings = null;
const PRIO = { Error: 0, Waiting: 1, Done: 2, Working: 3, Idle: 4 };
const statePrio = (s) => PRIO[s.status] ?? 9;

function cardHtml(s) {
  const io = s.tokensIo >= 1000 ? `${Math.round(s.tokensIo / 1000)}k` : s.tokensIo;
  const cost = s.costUsd > 0 ? `$${s.costUsd.toFixed(2)}` : '';
  const branch = s.gitBranch ? `⑂${esc(s.gitBranch)}` : '';
  return `
      <div class="card st-${s.status} ${s.attention ? 'attn' : ''}" data-key="${esc(s.key)}">
        <div class="card-row1">
          <span class="dot ${s.status}"></span>
          <span class="badge ${s.provider}">${PROV_LABEL[s.provider] || '?'}</span>
          <span class="proj">${esc(s.projectName)}</span>
          <span class="state-label ${s.inferred ? 'inferred' : ''}">${STATE_LABEL[s.status] || s.status}</span>
        </div>
        <div class="card-row2">
          <span>${humanize(s.silentSec)}前</span>
          ${io ? `<span>${io} tok</span>` : ''}
          ${cost ? `<span>${cost}</span>` : ''}
          ${branch ? `<span>${branch}</span>` : ''}
        </div>
        ${s.summary ? `<div class="summary-txt">${esc(s.summary)}</div>` : ''}
      </div>`;
}

function humanize(sec) {
  if (sec == null) return '';
  if (sec < 60) return `${sec}s`;
  if (sec < 3600) return `${Math.floor(sec / 60)}m`;
  if (sec < 86400) return `${Math.floor(sec / 3600)}h`;
  return `${Math.floor(sec / 86400)}d`;
}

function esc(s) {
  return String(s || '').replace(/[&<>]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;' }[c]));
}

// —— 渲染会话列表 ——
function renderSessions(data) {
  const { sessions, summary } = data;
  const sinceMs = (settings?.sinceMin || 120) * 60000;
  const now = Date.now();
  const visible = sessions.filter((s) => !s.lastActivityAt || now - s.lastActivityAt <= sinceMs);

  // 顶部汇总
  $('#summary').textContent =
    `⚠${summary.attention || 0} ●${summary.working || 0} · $${(summary.todayCost || 0).toFixed(2)}`;

  // 迷你条
  $('#mini-attn').textContent = `⚠ ${summary.attention || 0}`;
  $('#mini-work').textContent = `● ${summary.working || 0}`;
  $('#mini-cost').textContent = `$${(summary.todayCost || 0).toFixed(2)}`;
  updateOrb(summary);

  const list = $('#list');
  if (!visible.length) {
    list.innerHTML = '<div class="empty">近期无活跃会话<br/>启动一个 Claude Code / Codex 会话试试</div>';
    return;
  }
  if (settings?.groupByProject) {
    const groups = {};
    for (const s of visible) (groups[s.projectName] = groups[s.projectName] || []).push(s);
    list.innerHTML = Object.entries(groups)
      .sort((a, b) => statePrio(a[1][0]) - statePrio(b[1][0]))
      .map(
        ([proj, arr]) =>
          `<div class="grp-header">${esc(proj)}<span>${arr.length}</span></div>` + arr.map(cardHtml).join('')
      )
      .join('');
  } else {
    list.innerHTML = visible.map(cardHtml).join('');
  }

  list.querySelectorAll('.card').forEach((el) => {
    el.addEventListener('click', () => window.am.focus(el.dataset.key));
    el.addEventListener('contextmenu', (e) => {
      e.preventDefault();
      window.am.openTranscript(el.dataset.key);
    });
  });
}

// —— 设置面板 ——
function applyTheme(theme) {
  let t = theme;
  if (t === 'system') {
    t = window.matchMedia('(prefers-color-scheme: light)').matches ? 'light' : 'dark';
  }
  document.body.dataset.theme = t;
}

function loadSettingsUI() {
  document.querySelectorAll('[data-prov]').forEach((el) => {
    el.checked = !!settings.enabled[el.dataset.prov];
  });
  $('#set-notify').checked = settings.notifications;
  $('#set-sound').checked = settings.sound;
  $('#set-ontop').checked = settings.alwaysOnTop;
  $('#set-desktop').checked = settings.desktopLevel;
  $('#set-group').checked = settings.groupByProject;
  $('#set-theme').value = settings.theme;
  $('#set-idle').value = settings.idleSec;
  $('#set-since').value = settings.sinceMin;
  applyTheme(settings.theme);
  refreshHookStatus();
  refreshHistory();
}

async function refreshHookStatus() {
  const st = await window.am.hooksStatus();
  const el = $('#hook-status');
  el.textContent = st.installed ? '✓ 已安装（Waiting 状态精确捕获中）' : '未安装（Waiting 为推断值）';
  el.className = 'hook-status ' + (st.installed ? 'on' : 'off');
}

async function refreshHistory() {
  const h = await window.am.getHistory();
  const asc = Object.entries(h.dailyCost || {}).sort((a, b) => (a[0] < b[0] ? -1 : 1));
  const recent = asc.slice(-7);
  const max = Math.max(0.01, ...recent.map((x) => x[1]));
  const spark = recent.length
    ? `<div class="spark">${recent
        .map(([d, c]) => `<div class="spark-bar" style="height:${Math.max(4, Math.round((c / max) * 100))}%" title="${d}: $${c.toFixed(2)}"></div>`)
        .join('')}</div>`
    : '';
  const days = [...asc].reverse().slice(0, 5);
  let html = spark + days.map(([d, c]) => `<div class="hist-row"><span>${d}</span><span>$${c.toFixed(2)}</span></div>`).join('');
  if ((h.ended || []).length) {
    html += '<div class="group-title" style="margin-top:10px">最近结束</div>';
    html += h.ended
      .slice(0, 5)
      .map((e) => `<div class="hist-row"><span>${esc(e.projectName)}</span><span>$${(e.costUsd || 0).toFixed(2)}</span></div>`)
      .join('');
  }
  $('#history').innerHTML = html || '暂无数据';
}

async function save(patch) {
  settings = await window.am.setSettings(patch);
}

function wireSettings() {
  document.querySelectorAll('[data-prov]').forEach((el) => {
    el.addEventListener('change', () => save({ enabled: { [el.dataset.prov]: el.checked } }));
  });
  $('#set-notify').addEventListener('change', (e) => save({ notifications: e.target.checked }));
  $('#set-sound').addEventListener('change', (e) => save({ sound: e.target.checked }));
  $('#set-ontop').addEventListener('change', (e) => save({ alwaysOnTop: e.target.checked }));
  $('#set-desktop').addEventListener('change', (e) => save({ desktopLevel: e.target.checked }));
  $('#set-group').addEventListener('change', (e) => save({ groupByProject: e.target.checked }));
  $('#set-theme').addEventListener('change', (e) => {
    save({ theme: e.target.value });
    applyTheme(e.target.value);
  });
  $('#set-idle').addEventListener('change', (e) => save({ idleSec: Number(e.target.value) }));
  $('#set-since').addEventListener('change', (e) => save({ sinceMin: Number(e.target.value) }));
  $('#btn-hook-install').addEventListener('click', async () => {
    await window.am.installHooks();
    refreshHookStatus();
  });
  $('#btn-hook-uninstall').addEventListener('click', async () => {
    await window.am.uninstallHooks();
    refreshHookStatus();
  });
}

// —— 形态（panel / island / orb）——
function applyMode(mode) {
  document.body.classList.remove('island', 'orb', 'island-expanded');
  // island 模式下主窗口是 hover 弹出的完整面板（药丸由原生 helper 画在刘海），用 panel 布局，不加 island class
  if (mode === 'orb') document.body.classList.add('orb');
}
async function setMode(mode) {
  await save({ mode });
  applyMode(mode);
}

// 圆球：波动=有 Agent 在跑，角标=待处理数
function updateOrb(summary) {
  const orb = $('#orb');
  if (!orb) return;
  orb.classList.toggle('running', (summary.working || 0) > 0);
  orb.classList.toggle('attn', (summary.attention || 0) > 0);
  const badge = $('#orb-badge');
  const n = summary.attention || 0;
  badge.textContent = n > 0 ? n : '';
  badge.style.display = n > 0 ? 'flex' : 'none';
}

// 圆球拖动：拖动移动窗口，无位移的单击则展开为面板
function initOrb() {
  const orb = $('#orb');
  let dragging = false;
  let moved = 0;
  let lastX = 0;
  let lastY = 0;
  orb.addEventListener('mousedown', (e) => {
    dragging = true;
    moved = 0;
    lastX = e.screenX;
    lastY = e.screenY;
    e.preventDefault();
  });
  window.addEventListener('mousemove', (e) => {
    if (!dragging) return;
    const dx = e.screenX - lastX;
    const dy = e.screenY - lastY;
    if (dx || dy) {
      moved += Math.abs(dx) + Math.abs(dy);
      window.am.moveOrb(dx, dy);
      lastX = e.screenX;
      lastY = e.screenY;
    }
  });
  window.addEventListener('mouseup', () => {
    if (dragging && moved < 5) setMode('panel'); // 无位移=点击→展开
    dragging = false;
  });
}

// 灵动岛 hover → 下拉展开完整面板 / 移开收回药丸
function wireIslandHover() {
  const hud = document.querySelector('.hud');
  if (!hud) return;
  // island 模式下主窗口是 hover 弹出的完整面板：鼠标在面板上保持，离开则通知主进程收起
  hud.addEventListener('mouseenter', () => {
    if (settings && settings.mode === 'island') window.am.islandPanelHover(true);
  });
  hud.addEventListener('mouseleave', () => {
    if (settings && settings.mode === 'island') window.am.islandPanelHover(false);
  });
}

// —— 顶部按钮 ——
function wireTopbar() {
  $('#btn-settings').addEventListener('click', () => $('#settings').classList.remove('hidden'));
  $('#btn-settings-close').addEventListener('click', () => $('#settings').classList.add('hidden'));
  $('#btn-hide').addEventListener('click', () => window.am.hide());
  $('#btn-orb').addEventListener('click', () => setMode('orb'));
  $('#btn-compact').addEventListener('click', () => setMode('island'));
  $('#mini').addEventListener('click', () => setMode('panel'));
}

// —— 启动 ——
async function init() {
  settings = await window.am.getSettings();
  applyMode(settings.mode);
  loadSettingsUI();
  wireSettings();
  wireTopbar();
  initOrb();
  wireIslandHover();
  window.am.onSessions(renderSessions);
  window.am.onSettings((s) => {
    settings = s;
    applyMode(s.mode);
    applyTheme(s.theme);
  });
  window.matchMedia('(prefers-color-scheme: light)').addEventListener('change', () => {
    if (settings.theme === 'system') applyTheme('system');
  });
}

init();
