'use strict';

const $ = (id) => document.getElementById(id);
const REPO_URL = 'https://github.com/shadow-artlap/GoGiGi/releases';
const esc = (s) => String(s ?? '').replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
const fmtBytes = (n) => { if (!n && n !== 0) return '-'; const u = ['B','KB','MB','GB','TB']; let i=0,v=n; while(v>=1024&&i<u.length-1){v/=1024;i++;} return `${v.toFixed(v<10&&i>0?1:0)} ${u[i]}`; };
const fmtUptime = (s) => { const d=Math.floor(s/86400),h=Math.floor((s%86400)/3600),m=Math.floor((s%3600)/60); return [d&&`${d}d`,h&&`${h}h`,`${m}m`].filter(Boolean).join(' '); };
const fmtDate = (t) => t ? new Date(t).toLocaleDateString() + ' ' + new Date(t).toLocaleTimeString([], {hour:'2-digit',minute:'2-digit'}) : '-';

// ---- toast ----------------------------------------------------------------
function toast(title, sub, kind) {
  const el = document.createElement('div');
  el.className = 'toast ' + (kind || '');
  el.innerHTML = `<span class="bar-i"></span><div class="tx"><div class="tt"></div>${sub ? '<div class="ts"></div>' : ''}</div>`;
  el.querySelector('.tt').textContent = title;
  if (sub) el.querySelector('.ts').textContent = sub;
  $('toasts').appendChild(el);
  setTimeout(() => { el.style.opacity = '0'; el.style.transform = 'translateY(8px)'; setTimeout(() => el.remove(), 250); }, kind === 'err' || kind === 'warn' ? 6000 : 3400);
}

// ---- nav ------------------------------------------------------------------
const TITLES = { profiles: 'โปรไฟล์', extensions: 'Extensions', settings: 'ตั้งค่า', team: 'ทีม', updates: 'ตั้งค่า', dashboard: 'ตั้งค่า' };
const SETTINGS_SUBS = ['settings', 'team', 'updates', 'dashboard'];
function showView(tab) {
  const sub = SETTINGS_SUBS.includes(tab);
  document.querySelectorAll('.side-nav button').forEach((b) => b.classList.toggle('active', b.dataset.tab === (tab === 'team' ? 'team' : (sub ? 'settings' : tab))));
  document.querySelectorAll('.view').forEach((v) => v.classList.remove('active'));
  $(`view-${tab}`).classList.add('active');
  $('setNav').style.display = sub ? '' : 'none';
  document.querySelectorAll('#setNav button').forEach((b) => b.classList.toggle('active', b.dataset.sub === tab));
  $('pageTitle').textContent = TITLES[tab] || '';
  if (tab === 'profiles') loadProfiles();
  if (tab === 'extensions') loadExtensions();
  if (tab === 'dashboard') loadSystem();
  if (tab === 'team') renderTeam();
}
document.querySelectorAll('.side-nav button').forEach((btn) => btn.addEventListener('click', () => showView(btn.dataset.tab)));
document.querySelectorAll('#setNav button').forEach((btn) => btn.addEventListener('click', () => showView(btn.dataset.sub)));

// ======================= PROFILES =========================================
let allProfiles = [], trashProfiles = [], allGroups = [], allExtensions = [], browsersList = [];
let selected = new Set();
let launching = new Set();
let bulkRun = null; // bulk 'open selected' progress
let lastProxyInfo = null;
let proxyUse = {};
let viewMode = 'all';            // 'all' | 'groups' | 'trash'
let sortKey = 'createdAt', sortDir = -1;
let page = 0, pageSize = 100;
let onlyOpened = false;
let modalSeed = '';

const randomHex = () => [...crypto.getRandomValues(new Uint8Array(6))].map((b) => b.toString(16).padStart(2, '0')).join('');
const shortGpu = (r) => {
  if (!r) return '';
  const m = String(r).match(/ANGLE \([^,]+, (.+?) (Direct3D|OpenGL|Vulkan|\()/);
  return (m ? m[1] : String(r)).replace(/\(R\)|\(TM\)/g, '').trim();
};

const proxySummary = (p) => (!p || !p.host) ? '<span class="muted">ไม่มี</span>'
  : `<span class="mono">${esc(p.host)}:${esc(p.port)}</span>${p.username ? ' 🔒' : ''}`;
// Profiles are "the same identity" only when they leave through the same exit
// IP, or log in to the proxy with identical credentials (same session/IP).
// Same gateway host:port with different usernames = different IPs: fine.
const proxyKeys = (p) => {
  const k = [];
  if (p.proxyInfo && p.proxyInfo.ip) k.push('ip:' + p.proxyInfo.ip);
  if (p.proxy && p.proxy.host) k.push(`login:${p.proxy.host}:${p.proxy.port}:${p.proxy.username || ''}:${p.proxy.password || ''}`);
  return k;
};
const proxyDupes = (p) => {
  let n = 0;
  for (const k of proxyKeys(p)) n = Math.max(n, (proxyUse[k] || 1) - 1);
  return n;
};
const proxyCell = (p) => {
  let h = proxySummary(p.proxy);
  if (p.proxyInfo && p.proxyInfo.ip) {
    h += `<div class="sub"><span class="flag">${p.proxyInfo.flag || ''}</span> <span class="mono">${esc(p.proxyInfo.ip)}</span>${p.proxyInfo.country ? ' · ' + esc(p.proxyInfo.country) : ''}${p.proxyInfo.latency ? ' · ' + p.proxyInfo.latency + 'ms' : ''}</div>`;
  }
  const d = proxyDupes(p);
  if (d) h += `<div class="sub warn" title="โปรไฟล์เหล่านี้ออกเน็ตด้วย IP เดียวกัน เว็บอาจผูกบัญชีเข้าด้วยกันได้ — ใช้ proxy/session คนละตัว">⚠ IP ซ้ำกับอีก ${d} โปรไฟล์</div>`;
  return h;
};
const readProxyForm = () => {
  const host = $('f_phost').value.trim();
  return host ? { scheme: $('f_pscheme').value, host, port: $('f_pport').value.trim(), username: $('f_puser').value.trim(), password: $('f_ppass').value } : null;
};
// What the profile looks like to websites (generated device + user overrides).
const deviceCell = (p) => {
  const d = p.device;
  if (!d) return '<span class="muted">—</span>';
  const top = `<span class="mono">${d.screen ? d.screen.width + '×' + d.screen.height : 'จอจริง'}</span> · ${d.cores || '?'}C · ${d.mem || '?'}GB`;
  const sub = [shortGpu(d.gpu), d.tz].filter(Boolean).map(esc).join(' · ');
  return `${top}${sub ? `<div class="sub">${sub}</div>` : ''}`;
};
const platformSub = (p) => {
  const plat = p.platform;
  if (!plat || (!plat.name && !plat.account)) return '';
  return ` · ${esc(plat.name || '')}${plat.account ? ' ' + esc(plat.account) : ''}`;
};

const PLAT_ICONS = [[/facebook|^fb$/i, 'fb', 'f'], [/instagram|^ig$/i, 'ig', 'ig'], [/tiktok/i, 'tt', 't'], [/google|gmail|youtube/i, 'gg', 'G'], [/twitter|^x$/i, 'x', 'X'], [/shopee/i, 'sh', 'S'], [/amazon/i, 'am', 'a']];
const ipCell = (p) => {
  const i = p.proxyInfo;
  const d = proxyDupes(p);
  const dup = d ? `<span class="dup" title="โปรไฟล์เหล่านี้ออกเน็ตด้วย IP เดียวกัน เว็บอาจผูกบัญชีเข้าด้วยกันได้ — ใช้ proxy/session คนละตัว">⚠ IP ซ้ำ ${d}</span>` : '';
  if (i && i.ip) return `<div class="ipc"><span class="ip"><span class="fl">${i.flag || ''}</span>${esc(i.ip)}</span><span class="cty">${esc([i.city, i.country].filter(Boolean).join(' - '))}</span>${dup}</div>`;
  if (p.proxy && p.proxy.host) return `<div class="ipc"><span class="ip">${esc(p.proxy.host)}</span><span class="cty">ยังไม่ได้ทดสอบ</span>${dup}</div>`;
  return '<span class="muted">IP เครื่อง</span>';
};
const platCell = (p) => {
  const pl = p.platform || {};
  if (!pl.name && !pl.account) return '<span class="muted">—</span>';
  const m = PLAT_ICONS.find(([re]) => re.test(pl.name || '')) || [null, '', (pl.name || '?').slice(0, 1).toUpperCase()];
  return `<div class="plat"><span class="pi ${m[1]}">${esc(m[2])}</span><div><div class="acct-n">${esc(pl.account || pl.name)}</div>${pl.account && pl.name ? `<div class="sub">${esc(pl.name)}</div>` : ''}</div></div>`;
};

function currentFilterGroup() { return $('groupFilter').value; }

function sortList(list) {
  const k = sortKey, d = sortDir;
  return list.slice().sort((a, b) => {
    if (k === 'name' || k === 'group') {
      const x = String(a[k] || ''), y = String(b[k] || '');
      if (!x && y) return 1; if (x && !y) return -1; // empties last
      return x.localeCompare(y, 'th', { numeric: true, sensitivity: 'base' }) * d;
    }
    return ((a[k] || 0) - (b[k] || 0)) * d;
  });
}

function visibleProfiles() {
  const q = ($('searchProfiles').value || '').toLowerCase();
  const g = currentFilterGroup();
  const src = viewMode === 'trash' ? trashProfiles : allProfiles;
  return sortList(src.filter((p) => {
    if (g === '__ungrouped__') { if (p.group) return false; }
    else if (g && g !== '__all__' && p.group !== g) return false;
    if (onlyOpened && viewMode !== 'trash' && !p.running) return false;
    if (!q) return true;
    return [p.name, p.group, (p.tags || []).join(','), p.id, p.remark, p.proxyInfo && p.proxyInfo.ip, p.proxy && p.proxy.host, p.platform && p.platform.account]
      .some((v) => v && String(v).toLowerCase().includes(q));
  }));
}

function renderTable() {
  const trash = viewMode === 'trash';
  const items = visibleProfiles();
  proxyUse = {};
  for (const p of allProfiles) for (const k of proxyKeys(p)) proxyUse[k] = (proxyUse[k] || 0) + 1;

  const total = items.length;
  const pages = Math.max(1, Math.ceil(total / pageSize));
  if (page > pages - 1) page = pages - 1;
  const from = page * pageSize;
  const pageItems = items.slice(from, from + pageSize);

  $('trashCount').textContent = trashProfiles.length ? `(${trashProfiles.length})` : '';
  const srcLen = trash ? trashProfiles.length : allProfiles.length;
  $('tablewrap').style.display = srcLen ? '' : 'none';
  $('pager').style.display = srcLen ? '' : 'none';
  $('profileEmpty').style.display = srcLen ? 'none' : 'block';
  $('profileEmpty').querySelector('.big').textContent = trash ? 'ถังขยะว่าง' : 'ยังไม่มีโปรไฟล์';
  $('profileEmpty').querySelector('p').textContent = trash ? 'โปรไฟล์ที่ย้ายไปถังขยะจะอยู่ที่นี่ และกู้คืนได้' : 'สร้างตัวตนเบราว์เซอร์แรก พร้อม proxy และ fingerprint ของมันเอง';
  $('btnNewProfile2').style.display = trash ? 'none' : '';
  document.querySelector('.ptable th.c-created').firstChild.textContent = trash ? 'วันที่ลบ' : 'วันที่สร้าง';
  document.querySelectorAll('.ptable th.sortable').forEach((th) => {
    th.classList.remove('asc', 'desc');
    if (th.dataset.sort === sortKey) th.classList.add(sortDir > 0 ? 'asc' : 'desc');
  });

  $('pageInfo').textContent = total;
  $('pageCount').textContent = pages;
  if (document.activeElement !== $('pageNum')) $('pageNum').value = String(page + 1);
  $('pagePrev').disabled = page <= 0;
  $('pageNext').disabled = page >= pages - 1;

  const me = cloudSt && cloudSt.displayName;
  $('profileRows').innerHTML = pageItems.map((p, i) => {
    let op;
    if (trash) {
      op = `<button class="obtn ghost" data-act="restore" data-id="${p.id}">กู้คืน</button>
        <button class="kebab" data-act="purge" data-id="${p.id}" title="ลบถาวร" aria-label="ลบถาวร"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8"><path d="M5 7h14M10 7V5h4v2M7 7l1 12h8l1-12"/></svg></button>`;
    } else {
      const primary = launching.has(p.id)
        ? `<button class="obtn wait" disabled>กำลังเปิด…</button>`
        : (p.running
          ? `<button class="obtn stop" data-act="stop" data-id="${p.id}">ปิด</button><button class="kebab" data-act="focus" data-id="${p.id}" title="แสดงหน้าต่าง" aria-label="แสดงหน้าต่าง"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8"><rect x="3" y="4.5" width="18" height="15" rx="2.5"/><path d="M3 9.5h18"/></svg></button>`
          : (p.lock
            ? `<span class="lockchip" title="เปิดได้ทีละเครื่อง — รอให้ปิดก่อน">ใช้งานโดย ${esc(p.lock.holder || 'สมาชิก')}</span>`
            : `<button class="obtn" data-act="launch" data-id="${p.id}">เปิด</button>`));
      op = `${primary}<button class="kebab" data-act="menu" data-id="${p.id}" aria-label="ตัวเลือกเพิ่มเติม" aria-haspopup="menu"><svg viewBox="0 0 24 24" fill="currentColor"><circle cx="12" cy="6" r="1.6"/><circle cx="12" cy="12" r="1.6"/><circle cx="12" cy="18" r="1.6"/></svg></button>`;
    }
    const dot = p.running ? 'on' : (launching.has(p.id) ? 'loading' : '');
    const when = trash ? fmtDate(p.deletedAt) : fmtDate(p.createdAt);
    const owner = p.ownerName && cloudSt && cloudSt.team && p.ownerName !== me ? `<div class="sub">โดย ${esc(p.ownerName)}</div>` : '';
    return `
    <tr class="${trash ? 'trash' : ''}${selected.has(p.id) ? ' sel' : ''}" data-id="${p.id}">
      <td class="c-chk"><input type="checkbox" class="rowchk" data-id="${p.id}" ${selected.has(p.id) ? 'checked' : ''} aria-label="เลือก ${esc(p.name)}" /></td>
      <td class="cell-dim">${from + i + 1}</td>
      <td><span class="mono-s" title="${esc(p.id)}">${esc(p.id.slice(0, 8))}</span></td>
      <td>${p.group ? esc(p.group) : '<span class="muted">ไม่มีกลุ่ม</span>'}</td>
      <td><div class="nm"><span class="dot ${dot}"></span><span>${esc(p.name)}</span></div>${owner}</td>
      <td>${ipCell(p)}</td>
      <td class="cell-dim">${p.lastUsedAt ? fmtDate(p.lastUsedAt) : '—'}</td>
      <td>${platCell(p)}</td>
      <td>${(p.tags || []).map((t) => `<span class="tag">${esc(t)}</span>`).join(' ') || '<span class="muted">—</span>'}</td>
      <td>${p.remark ? `<span class="remark" title="${esc(p.remark)}">${esc(p.remark)}</span>` : '<span class="muted">—</span>'}</td>
      <td class="cell-dim">${when}</td>
      <td class="c-op"><div class="opcell">${op}</div></td>
    </tr>`;
  }).join('');

  $('checkAll').checked = pageItems.length > 0 && pageItems.every((p) => selected.has(p.id));
  updateLive();
  $('profileRows').querySelectorAll('button[data-act]').forEach((b) => b.addEventListener('click', (e) => onAction(b.dataset.act, b.dataset.id, e)));
  $('profileRows').querySelectorAll('.rowchk').forEach((c) => c.addEventListener('change', () => {
    if (c.checked) selected.add(c.dataset.id); else selected.delete(c.dataset.id);
    c.closest('tr').classList.toggle('sel', c.checked);
    updateBulk();
  }));
  updateBulk();
}

function updateBulk() {
  const vis = new Set(visibleProfiles().map((p) => p.id));
  for (const id of [...selected]) if (!vis.has(id)) selected.delete(id);
  const trash = viewMode === 'trash';
  const none = selected.size === 0;
  const show = (id, on) => { $(id).style.display = on ? '' : 'none'; };
  show('bulkOpen', !trash); show('bulkStop', !trash); show('moveGroup', !trash); show('bulkDelete', !trash); show('btnMore', !trash);
  $('onlyOpened').closest('label').style.display = trash ? 'none' : '';
  show('bulkRestore', trash); show('bulkPurge', trash); show('btnEmptyTrash', trash && trashProfiles.length > 0);
  ['bulkStop', 'bulkMove', 'bulkDelete', 'bulkRestore', 'bulkPurge'].forEach((id) => { $(id).disabled = none; });
  $('bulkOpen').disabled = none && !bulkRun;
  $('bulkCount').textContent = none ? '' : `เลือก ${selected.size} รายการ`;
  $('bulkOpenTx').textContent = bulkRun ? `กำลังเปิด ${bulkRun.done}/${bulkRun.total} · ยกเลิก` : 'เปิด';
}

function updateLive() {
  const n = allProfiles.filter((p) => p.running).length;
  $('livePill').classList.toggle('on', n > 0);
  $('liveNum').textContent = n;
  $('openedNum').textContent = n;
  $('livePill').dataset.tip = n > 0 ? `${n} โปรไฟล์กำลังเปิดอยู่` : 'ไม่มีโปรไฟล์ที่เปิดอยู่';
  $('btnCloseAll').style.display = n > 0 && viewMode === 'all' ? '' : 'none';
}

// ---- row "more" menu --------------------------------------------------------
function closeMenu() { $('rowMenu').style.display = 'none'; }
function openMenu(id, anchor) {
  const p = allProfiles.find((x) => x.id === id);
  if (!p) return;
  const m = $('rowMenu');
  m.innerHTML = `
    <button data-mact="iptest" ${p.proxy ? '' : 'disabled'}>ทดสอบ proxy</button>
    <button data-mact="clone">คัดลอกเป็นโปรไฟล์ใหม่</button>
    <hr />
    <button data-mact="ckimport">นำเข้า cookie…</button>
    <button data-mact="ckexport">ส่งออก cookie…</button>
    <button data-mact="dir">เปิดโฟลเดอร์ข้อมูล</button>
    <hr />
    <button data-mact="del" class="danger">ย้ายไปถังขยะ</button>`;
  m.style.display = 'block';
  const r = anchor.getBoundingClientRect();
  const w = m.offsetWidth, h = m.offsetHeight;
  m.style.left = Math.max(8, Math.min(r.right - w, window.innerWidth - w - 8)) + 'px';
  m.style.top = (r.bottom + h + 8 > window.innerHeight ? r.top - h - 4 : r.bottom + 4) + 'px';
  m.querySelectorAll('button[data-mact]').forEach((b) => b.addEventListener('click', () => { closeMenu(); onAction(b.dataset.mact, id); }));
  const first = m.querySelector('button:not([disabled])'); if (first) first.focus();
}

async function onAction(act, id, ev, opt = {}) {
  const p = allProfiles.find((x) => x.id === id) || trashProfiles.find((x) => x.id === id);
  if (act === 'menu') { openMenu(id, ev.currentTarget || ev.target); return; }
  if (act === 'launch') {
    if (launching.has(id)) return;
    launching.add(id); renderTable();
    if (p && p.browser === 'bundled' && !chromiumInstalled) toast('กำลังเตรียม Chromium', 'ครั้งแรกจะดาวน์โหลด ~150MB — ดูความคืบหน้าที่ ตั้งค่า');
    let r;
    try { r = await window.gogigi.profiles.launch(id); }
    catch (e) { r = { ok: false, reason: String((e && e.message) || e) }; }
    finally { launching.delete(id); }
    if (!r.ok) toast('เปิดไม่สำเร็จ', `${p ? p.name + ' — ' : ''}${r.reason}`, 'err');
    else if (!opt.quiet || r.warning) toast('เปิดโปรไฟล์แล้ว', r.warning ? `${p.name} — ${r.warning}` : p.name, r.warning ? 'warn' : 'ok');
    await Promise.all([loadProfiles(), refreshChromium()]);
    return r;
  } else if (act === 'iptest') {
    toast('กำลังทดสอบ proxy', p.name);
    const r = await window.gogigi.proxy.testProfile(id);
    if (!r.ok) toast('ทดสอบ proxy ไม่สำเร็จ', r.reason, 'err');
    else toast(`${r.flag || ''} ${r.ip}`, `${r.country}${r.city ? ' · ' + r.city : ''} · ${r.latency}ms`, 'ok');
    await loadProfiles();
  } else if (act === 'focus') {
    const r = await window.gogigi.profiles.focus(id);
    if (!r.ok) toast('แสดงหน้าต่างไม่ได้', r.reason === 'not-running' ? 'โปรไฟล์นี้ปิดไปแล้ว' : r.reason, 'err');
    if (r.reason === 'not-running') await loadProfiles();
  } else if (act === 'stop') { await window.gogigi.profiles.stop(id); await loadProfiles(); }
  else if (act === 'edit') { openModal(p); }
  else if (act === 'dir') { window.gogigi.profiles.openDir(id); }
  else if (act === 'clone') {
    const r = await window.gogigi.profiles.clone(id);
    if (r.ok) { toast('คัดลอกแล้ว', `${r.profile.name} — เครื่องใหม่ ข้อมูลเบราว์เซอร์ว่าง`, 'ok'); await loadProfiles(); }
    else toast('คัดลอกไม่ได้', r.reason, 'err');
  } else if (act === 'ckimport') {
    toast('นำเข้า cookie', `เลือกไฟล์ JSON หรือ cookies.txt ของ ${p.name}`);
    const r = await window.gogigi.cookies.import(id);
    if (r.ok) toast('นำเข้า cookie แล้ว', `${r.imported}/${r.total} รายการ${r.failed && r.failed.length ? ` · ข้าม ${r.failed.length} ที่ไม่ถูกต้อง` : ''}`, 'ok');
    else if (r.reason !== 'canceled') toast('นำเข้า cookie ไม่ได้', r.reason, 'err');
  } else if (act === 'ckexport') {
    toast('กำลังอ่าน cookie', p.name);
    const r = await window.gogigi.cookies.export(id);
    if (r.ok) toast('ส่งออก cookie แล้ว', `${r.count} รายการ`, 'ok');
    else if (r.reason !== 'canceled') toast('ส่งออก cookie ไม่ได้', r.reason, 'err');
  } else if (act === 'del') {
    if (p.running) { toast('ปิดโปรไฟล์ก่อน', 'ต้องหยุดโปรไฟล์ก่อนจึงจะย้ายไปถังขยะได้', 'err'); return; }
    await window.gogigi.profiles.remove(id); await loadProfiles();
    toast('ย้ายไปถังขยะแล้ว', `${p.name} — กู้คืนได้ที่แท็บถังขยะ`);
  } else if (act === 'restore') {
    await window.gogigi.profiles.restore([id]); await loadProfiles(); toast('กู้คืนแล้ว', p.name, 'ok');
  } else if (act === 'purge') {
    if (!confirm(`ลบ "${p.name}" ถาวร? ข้อมูลเบราว์เซอร์ (cookie, การล็อกอิน) จะหายและกู้คืนไม่ได้`)) return;
    await window.gogigi.profiles.purge([id]); await loadProfiles(); toast('ลบถาวรแล้ว', p.name);
  }
}

async function loadProfiles() {
  [allProfiles, trashProfiles] = await Promise.all([window.gogigi.profiles.list(), window.gogigi.profiles.listTrash()]);
  renderTable();
  if (viewMode === 'groups') renderGroupsPane();
}

// ---- groups ---------------------------------------------------------------
async function loadGroups() {
  allGroups = await window.gogigi.groups.list();
  const opts = (withAll) => {
    let h = '';
    if (withAll) h += `<option value="__all__">ทุกกลุ่ม</option><option value="__ungrouped__">ไม่มีกลุ่ม</option>`;
    h += allGroups.map((g) => `<option value="${esc(g.name)}">${esc(g.name)}</option>`).join('');
    return h;
  };
  const gf = $('groupFilter'); const keep = gf.value; gf.innerHTML = opts(true); gf.value = [...gf.options].some(o=>o.value===keep)?keep:'__all__';
  $('bulkGroup').innerHTML = `<option value="">— ไม่มีกลุ่ม —</option>` + opts(false);
  $('f_group').innerHTML = `<option value="">— ไม่มีกลุ่ม —</option>` + opts(false);
  if (viewMode === 'groups') renderGroupsPane();
}

function renderGroupsPane() {
  const count = {}, live = {};
  for (const p of allProfiles) { const k = p.group || ''; count[k] = (count[k] || 0) + 1; if (p.running) live[k] = (live[k] || 0) + 1; }
  const rows = allGroups.map((g) => `
    <tr>
      <td><input type="text" value="${esc(g.name)}" data-id="${g.id}" class="gname" aria-label="ชื่อกลุ่ม" /></td>
      <td class="c-num"><a href="#" data-gopen="${esc(g.name)}">${count[g.name] || 0}</a></td>
      <td class="c-num cell-dim">${live[g.name] || 0}</td>
      <td class="cell-dim">${g.createdAt ? fmtDate(g.createdAt) : '—'}</td>
      <td class="c-op"><div class="opcell"><button class="obtn ghost" data-gopen="${esc(g.name)}">ดูโปรไฟล์</button><button class="kebab" data-gdel="${g.id}" title="ลบกลุ่ม" aria-label="ลบกลุ่ม"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8"><path d="M5 7h14M10 7V5h4v2M7 7l1 12h8l1-12"/></svg></button></div></td>
    </tr>`).join('');
  const ung = count[''] ? `<tr><td class="cell-dim">ไม่มีกลุ่ม</td><td class="c-num"><a href="#" data-gopen="__ungrouped__">${count['']}</a></td><td class="c-num cell-dim">${live[''] || 0}</td><td class="cell-dim">—</td><td class="c-op"></td></tr>` : '';
  $('g_list').innerHTML = (rows + ung) || '<tr><td colspan="5" class="muted" style="text-align:center;height:80px">ยังไม่มีกลุ่ม — พิมพ์ชื่อด้านบนเพื่อสร้าง</td></tr>';
  $('g_list').querySelectorAll('.gname').forEach((inp) => inp.addEventListener('change', async () => {
    await window.gogigi.groups.rename(inp.dataset.id, inp.value); await loadGroups(); await loadProfiles();
  }));
  $('g_list').querySelectorAll('[data-gdel]').forEach((b) => b.addEventListener('click', async () => {
    const g = allGroups.find((x) => x.id === b.dataset.gdel);
    if (g && count[g.name] && !confirm(`ลบกลุ่ม "${g.name}"? โปรไฟล์ ${count[g.name]} รายการจะกลายเป็น "ไม่มีกลุ่ม" (ไม่ถูกลบ)`)) return;
    await window.gogigi.groups.remove(b.dataset.gdel); await loadGroups(); await loadProfiles();
  }));
  $('g_list').querySelectorAll('[data-gopen]').forEach((b) => b.addEventListener('click', (e) => {
    e.preventDefault(); $('groupFilter').value = b.dataset.gopen; setViewMode('all');
  }));
}
function setViewMode(m) {
  viewMode = m;
  document.querySelectorAll('#viewSeg button').forEach((x) => x.classList.toggle('active', x.dataset.view === m));
  $('profilesPane').style.display = m === 'groups' ? 'none' : '';
  $('groupsPane').style.display = m === 'groups' ? '' : 'none';
  selected.clear(); page = 0; closeMenu();
  if (m === 'groups') renderGroupsPane(); else renderTable();
}
function openMoreMenu(anchor) {
  const m = $('rowMenu');
  const n = selected.size;
  m.innerHTML = `
    <button data-more="iptest" ${n ? '' : 'disabled'}>ทดสอบ proxy ที่เลือก</button>
    <button data-more="copyid" ${n ? '' : 'disabled'}>คัดลอก ID ที่เลือก</button>
    <hr />
    <button data-more="closeall" ${allProfiles.some((p) => p.running) ? '' : 'disabled'}>ปิดโปรไฟล์ที่เปิดอยู่ทั้งหมด</button>`;
  m.style.display = 'block';
  const r = anchor.getBoundingClientRect();
  m.style.left = Math.min(r.left, window.innerWidth - m.offsetWidth - 8) + 'px';
  m.style.top = (r.bottom + 4) + 'px';
  m.querySelectorAll('button[data-more]').forEach((b) => b.addEventListener('click', async () => {
    closeMenu();
    const ids = [...selected];
    if (b.dataset.more === 'closeall') $('btnCloseAll').click();
    else if (b.dataset.more === 'copyid') { await navigator.clipboard.writeText(ids.join('\n')); toast('คัดลอกแล้ว', `${ids.length} ID`, 'ok'); }
    else if (b.dataset.more === 'iptest') {
      let ok = 0;
      for (const id of ids) { const p = allProfiles.find((x) => x.id === id); if (!p || !p.proxy) continue; const t = await window.gogigi.proxy.testProfile(id); if (t.ok) ok++; }
      await loadProfiles(); toast('ทดสอบ proxy เสร็จ', `ผ่าน ${ok}/${ids.length}`, ok === ids.length ? 'ok' : 'warn');
    }
  }));
}

// ---- modal ----------------------------------------------------------------
async function ensureBrowsers() {
  if (browsersList.length) return;
  browsersList = await window.gogigi.browsers.list();
  $('f_browser').innerHTML = browsersList.map((b) => `<option value="${b.id}">${esc(b.name)}</option>`).join('')
    || '<option value="bundled">GoGiGi Chromium</option>';
}
function setWebrtc(mode) {
  document.querySelectorAll('#f_webrtc button').forEach((b) => b.classList.toggle('active', b.dataset.webrtc === mode));
}
function getWebrtc() { const a = document.querySelector('#f_webrtc button.active'); return a ? a.dataset.webrtc : 'proxy-udp'; }

function renderExtPicker(selectedIds) {
  const set = new Set(selectedIds || []);
  $('f_extList').innerHTML = allExtensions.length
    ? allExtensions.map((e) => `<label class="chk"><input type="checkbox" class="extchk" value="${e.id}" ${set.has(e.id)?'checked':''} ${e.exists?'':'disabled'} /> ${esc(e.name)}${e.exists?'':' <span class="muted">(หาย)</span>'}</label>`).join('')
    : '<div class="muted">ยังไม่มี extension — เพิ่มได้ที่แท็บ Extensions</div>';
}

// Show the generated device and use it as placeholders for the empty fields.
async function renderFpPreview() {
  const g = await window.gogigi.profiles.fpPreview(modalSeed);
  if (!g) return;
  $('fpPreview').textContent = `จอจริง · ${g.hardwareConcurrency} cores · ${g.deviceMemory} GB · ${g.webglRenderer ? shortGpu(g.webglRenderer) : 'GPU จริง'} · noise + ชุดฟอนต์เฉพาะโปรไฟล์`;
  $('f_scrw').placeholder = 'จอจริง'; $('f_scrh').placeholder = '(แนะนำ)';
  $('f_hc').placeholder = String(g.hardwareConcurrency); $('f_dm').placeholder = String(g.deviceMemory);
  $('f_glv').placeholder = g.webglVendor || 'GPU จริง (แนะนำ)'; $('f_glr').placeholder = g.webglRenderer || 'GPU จริง (แนะนำ)';
  $('f_uaplat').placeholder = g.uaPlatform;
  $('f_tz').placeholder = 'ตาม proxy อัตโนมัติ'; $('f_locale').placeholder = 'ตาม proxy อัตโนมัติ';
  $('f_ua').placeholder = 'อิงเวอร์ชันเบราว์เซอร์จริง (อัตโนมัติ)';
}

async function openModal(p) {
  await ensureBrowsers();
  const ed = !!p;
  $('modalTitle').textContent = ed ? 'แก้ไขโปรไฟล์' : 'โปรไฟล์ใหม่';
  $('f_id').value = ed ? p.id : '';
  $('f_name').value = ed ? p.name : '';
  $('f_group').value = ed ? (p.group || '') : (['__all__', '__ungrouped__'].includes(currentFilterGroup()) ? '' : currentFilterGroup());
  $('f_browser').value = ed ? p.browser : (browsersList[0] ? browsersList[0].id : 'bundled');
  const pf = (ed && p.platform) || {};
  $('f_pfname').value = pf.name || ''; $('f_pfacct').value = pf.account || ''; $('f_pfpass').value = pf.password || ''; $('f_pf2fa').value = pf.twofa || '';
  $('f_tabs').value = ed ? (p.tabs || []).join('\n') : '';
  const px = (ed && p.proxy) || {};
  $('f_pscheme').value = px.scheme || 'http'; $('f_phost').value = px.host || ''; $('f_pport').value = px.port || '';
  $('f_puser').value = px.username || ''; $('f_ppass').value = px.password || ''; $('f_ppaste').value = '';
  lastProxyInfo = ed ? (p.proxyInfo || null) : null;
  $('f_proxyResult').textContent = lastProxyInfo ? `✓ ${lastProxyInfo.flag || ''} ${lastProxyInfo.ip}${lastProxyInfo.country ? ' · ' + lastProxyInfo.country : ''}` : '';
  $('f_autofp').checked = true;
  const f = (ed && p.fingerprint) || {};
  setWebrtc(f.webrtc || 'proxy-udp');
  $('f_ua').value = f.userAgent || ''; $('f_uaplat').value = f.uaPlatform || '';
  $('f_tz').value = f.timezone || ''; $('f_locale').value = f.locale || '';
  $('f_scrw').value = f.screen ? f.screen.width : ''; $('f_scrh').value = f.screen ? f.screen.height : '';
  $('f_geolat').value = f.geo ? f.geo.lat : ''; $('f_geolon').value = f.geo ? f.geo.lon : '';
  $('f_hc').value = f.hardwareConcurrency || ''; $('f_dm').value = f.deviceMemory || '';
  $('f_glv').value = f.webglVendor || ''; $('f_glr').value = f.webglRenderer || '';
  $('f_canvas').checked = f.canvasNoise !== false;
  renderExtPicker(ed ? (p.extensions || []) : []);
  $('f_tags').value = ed ? (p.tags || []).join(', ') : '';
  $('f_remark').value = ed ? (p.remark || '') : '';
  modalSeed = ed ? (p.fpSeed || p.id) : randomHex();
  await renderFpPreview();
  $('modal').style.display = 'flex';
  $('f_name').focus();
}
function closeModal() { $('modal').style.display = 'none'; }

function readModal() {
  const host = $('f_phost').value.trim();
  const selExt = [...document.querySelectorAll('.extchk:checked')].map((c) => c.value);
  return {
    name: $('f_name').value.trim() || 'New Profile',
    group: $('f_group').value,
    browser: $('f_browser').value,
    platform: { name: $('f_pfname').value.trim(), account: $('f_pfacct').value.trim(), password: $('f_pfpass').value, twofa: $('f_pf2fa').value.trim() },
    tabs: $('f_tabs').value,
    proxy: host ? { scheme: $('f_pscheme').value, host, port: $('f_pport').value.trim(), username: $('f_puser').value.trim(), password: $('f_ppass').value } : null,
    fingerprint: {
      webrtc: getWebrtc(),
      userAgent: $('f_ua').value.trim(), uaPlatform: $('f_uaplat').value.trim(),
      timezone: $('f_tz').value.trim(), locale: $('f_locale').value.trim(),
      screen: $('f_scrw').value.trim() ? { width: $('f_scrw').value.trim(), height: $('f_scrh').value.trim() } : null,
      geo: $('f_geolat').value.trim() ? { lat: $('f_geolat').value.trim(), lon: $('f_geolon').value.trim() } : null,
      hardwareConcurrency: $('f_hc').value.trim(), deviceMemory: $('f_dm').value.trim(),
      webglVendor: $('f_glv').value.trim(), webglRenderer: $('f_glr').value.trim(),
      canvasNoise: $('f_canvas').checked,
    },
    extensions: selExt,
    tags: $('f_tags').value,
    remark: $('f_remark').value.trim(),
    proxyInfo: host ? lastProxyInfo : null,
    fpSeed: modalSeed,
  };
}
async function saveModal() {
  const data = readModal(); const id = $('f_id').value;
  if (id) await window.gogigi.profiles.update(id, data); else await window.gogigi.profiles.create(data);
  closeModal(); await loadProfiles();
  toast(id ? 'บันทึกแล้ว' : 'สร้างโปรไฟล์แล้ว', data.name, 'ok');
}

function initProfilesUI() {
  $('btnNewProfile').addEventListener('click', () => openModal(null));
  $('btnNewProfile2').addEventListener('click', () => openModal(null));
  $('btnCloseAll').addEventListener('click', async () => {
    const run = allProfiles.filter((p) => p.running);
    for (const p of run) await window.gogigi.profiles.stop(p.id);
    toast('ปิดทั้งหมดแล้ว', `${run.length} โปรไฟล์`);
    await loadProfiles();
  });
  $('searchProfiles').addEventListener('input', () => { page = 0; renderTable(); });
  $('groupFilter').addEventListener('change', () => { selected.clear(); page = 0; renderTable(); });
  document.querySelectorAll('.ptable th.sortable').forEach((th) => th.addEventListener('click', () => {
    const k = th.dataset.sort;
    if (sortKey === k) sortDir = -sortDir; else { sortKey = k; sortDir = (k === 'name' || k === 'group') ? 1 : -1; }
    page = 0; renderTable();
  }));
  $('onlyOpened').addEventListener('change', (e) => { onlyOpened = e.target.checked; page = 0; renderTable(); });
  $('pageNum').addEventListener('change', (e) => { const n = parseInt(e.target.value, 10); if (n > 0) page = n - 1; e.target.blur(); renderTable(); });
  $('pageNum').addEventListener('keydown', (e) => { if (e.key === 'Enter') e.target.blur(); });
  $('btnRefresh2').addEventListener('click', async () => { await Promise.all([loadGroups(), loadProfiles()]); toast('รีเฟรชแล้ว', `${allProfiles.length} โปรไฟล์`); });
  $('btnMore').addEventListener('click', (e) => { e.stopPropagation(); openMoreMenu(e.currentTarget); });
  $('pageSize').addEventListener('change', (e) => { pageSize = Number(e.target.value); page = 0; renderTable(); });
  $('pagePrev').addEventListener('click', () => { if (page > 0) { page--; renderTable(); } });
  $('pageNext').addEventListener('click', () => { page++; renderTable(); });
  document.querySelectorAll('#viewSeg button').forEach((b) => b.addEventListener('click', () => setViewMode(b.dataset.view)));
  $('checkAll').addEventListener('change', (e) => {
    const items = visibleProfiles().slice(page * pageSize, page * pageSize + pageSize);
    items.forEach((p) => (e.target.checked ? selected.add(p.id) : selected.delete(p.id)));
    renderTable();
  });
  // Open many: one at a time, a few seconds apart. Opening every account on
  // one IP in the same second is a classic multi-account signal, and 20
  // Chromes starting together freezes the PC.
  $('bulkOpen').addEventListener('click', async () => {
    if (bulkRun) { bulkRun.cancel = true; return; }
    const ids = [...selected].filter((id) => { const p = allProfiles.find((x) => x.id === id); return p && !p.running && !launching.has(id); });
    if (!ids.length) { toast('ไม่มีโปรไฟล์ให้เปิด', 'โปรไฟล์ที่เลือกเปิดอยู่แล้ว'); return; }
    bulkRun = { total: ids.length, done: 0, cancel: false, fail: 0 };
    renderTable();
    for (const id of ids) {
      if (bulkRun.cancel) break;
      await onAction('launch', id, null, { quiet: true }).then((r) => { if (!r || !r.ok) bulkRun.fail++; });
      bulkRun.done++; renderTable();
      if (bulkRun.done < ids.length && !bulkRun.cancel) await new Promise((x) => setTimeout(x, 3000 + Math.random() * 3000));
    }
    const b = bulkRun; bulkRun = null; renderTable();
    toast(b.cancel ? 'หยุดการเปิดแล้ว' : 'เปิดครบแล้ว', `เปิด ${b.done - b.fail}/${b.total} โปรไฟล์${b.fail ? ` · ไม่สำเร็จ ${b.fail}` : ''}`, b.fail ? 'warn' : 'ok');
  });
  $('bulkStop').addEventListener('click', async () => {
    const ids = [...selected].filter((id) => { const p = allProfiles.find((x) => x.id === id); return p && p.running; });
    await Promise.all(ids.map((id) => window.gogigi.profiles.stop(id)));
    await loadProfiles(); toast('หยุดแล้ว', `${ids.length} โปรไฟล์`);
  });
  $('bulkMove').addEventListener('click', async () => {
    const n = selected.size;
    await window.gogigi.profiles.setGroupMany([...selected], $('bulkGroup').value);
    selected.clear(); await loadProfiles(); toast('ย้ายกลุ่มแล้ว', `${n} โปรไฟล์`);
  });
  $('bulkDelete').addEventListener('click', async () => {
    const ids = [...selected];
    const r = await window.gogigi.profiles.removeMany(ids);
    selected.clear(); await loadProfiles();
    if (r.ok) toast('ย้ายไปถังขยะแล้ว', `${r.moved} โปรไฟล์${r.busy ? ` · ข้าม ${r.busy} ที่เปิดอยู่` : ''}`);
    else toast('ย้ายไม่ได้', 'โปรไฟล์ที่เลือกเปิดอยู่ทั้งหมด — ปิดก่อน', 'err');
  });
  $('bulkRestore').addEventListener('click', async () => {
    const n = selected.size; await window.gogigi.profiles.restore([...selected]);
    selected.clear(); await loadProfiles(); toast('กู้คืนแล้ว', `${n} โปรไฟล์`, 'ok');
  });
  $('bulkPurge').addEventListener('click', async () => {
    const n = selected.size;
    if (!confirm(`ลบ ${n} โปรไฟล์ถาวร? ข้อมูลเบราว์เซอร์จะหายและกู้คืนไม่ได้`)) return;
    await window.gogigi.profiles.purge([...selected]); selected.clear(); await loadProfiles(); toast('ลบถาวรแล้ว', `${n} โปรไฟล์`);
  });
  $('btnEmptyTrash').addEventListener('click', async () => {
    const n = trashProfiles.length;
    if (!confirm(`ล้างถังขยะ ${n} โปรไฟล์? ลบถาวรและกู้คืนไม่ได้`)) return;
    await window.gogigi.profiles.emptyTrash(); selected.clear(); await loadProfiles(); toast('ล้างถังขยะแล้ว', `${n} โปรไฟล์`);
  });
  $('btnReroll').addEventListener('click', async () => {
    if ($('f_id').value && !confirm('เปลี่ยนเป็นเครื่องใหม่? บัญชีที่ล็อกอินไว้อาจถูกขอยืนยันตัวตนเพราะอุปกรณ์เปลี่ยน')) return;
    modalSeed = randomHex(); await renderFpPreview();
  });
  // menu dismissal
  document.addEventListener('click', (e) => { if (!e.target.closest('#rowMenu') && !e.target.closest('[data-act="menu"]') && !e.target.closest('#btnMore')) closeMenu(); });
  document.addEventListener('keydown', (e) => { if (e.key === 'Escape') closeMenu(); });
  const scroller = $('tablewrap'); if (scroller) scroller.addEventListener('scroll', closeMenu, { passive: true });
  window.addEventListener('resize', closeMenu);

  $('modalClose').addEventListener('click', closeModal);
  $('modalCancel').addEventListener('click', closeModal);
  $('modalSave').addEventListener('click', saveModal);
  $('modal').addEventListener('click', (e) => { if (e.target.id === 'modal') closeModal(); });
  document.querySelectorAll('#f_webrtc button').forEach((b) => b.addEventListener('click', () => setWebrtc(b.dataset.webrtc)));
  $('f_proxyTest').addEventListener('click', async () => {
    const proxy = readProxyForm();
    if (!proxy) { $('f_proxyResult').textContent = 'ใส่ host/port ก่อน'; return; }
    $('f_proxyResult').textContent = 'กำลังทดสอบ…';
    const r = await window.gogigi.proxy.test(proxy);
    if (!r.ok) { $('f_proxyResult').textContent = '❌ ' + r.reason; lastProxyInfo = null; return; }
    $('f_proxyResult').textContent = `✓ ${r.flag || ''} ${r.ip} · ${r.country} · ${r.latency}ms`;
    lastProxyInfo = { ip: r.ip, country: r.country, countryCode: r.countryCode, flag: r.flag, timezone: r.timezone, lat: r.lat, lon: r.lon, latency: r.latency, testedAt: r.testedAt };
    if ($('f_autofp').checked) {
      if (r.timezone) $('f_tz').value = r.timezone;
      if (r.locale) $('f_locale').value = r.locale;
      if (r.lat != null) { $('f_geolat').value = r.lat; $('f_geolon').value = r.lon; }
    }
  });
  // Paste a whole proxy line (any provider format) -> fill every field.
  const fillProxy = (text) => {
    const px = window.parseProxy(text);
    if (!px) return false;
    if (px.scheme) $('f_pscheme').value = px.scheme;
    $('f_phost').value = px.host; $('f_pport').value = px.port;
    $('f_puser').value = px.username; $('f_ppass').value = px.password;
    lastProxyInfo = null;
    $('f_proxyResult').textContent = `✓ แยกช่องให้แล้ว — ${px.host}:${px.port}${px.username ? ' · มีรหัสผ่าน' : ''}`;
    return true;
  };
  $('f_ppaste').addEventListener('input', () => {
    const v = $('f_ppaste').value.trim();
    if (!v) return;
    if (fillProxy(v)) $('f_ppaste').value = '';
    else $('f_proxyResult').textContent = 'รูปแบบไม่ถูกต้อง — ใช้ host:port:user:pass หรือ user:pass@host:port';
  });
  // Pasting a full line straight into Host works too.
  $('f_phost').addEventListener('paste', (e) => {
    const t = (e.clipboardData || window.clipboardData).getData('text');
    if (/[:@\s]/.test(t.trim()) && fillProxy(t)) e.preventDefault();
  });
  // Editing proxy invalidates the cached IP result.
  ['f_phost', 'f_pport', 'f_pscheme', 'f_puser', 'f_ppass'].forEach((id) => {
    const el = $(id);
    if (el) ['input', 'change'].forEach((ev) => el.addEventListener(ev, () => { lastProxyInfo = null; $('f_proxyResult').textContent = ''; }));
  });
  $('g_newname').addEventListener('keydown', (e) => { if (e.key === 'Enter') $('g_add').click(); });
  $('g_add').addEventListener('click', async () => {
    const r = await window.gogigi.groups.create($('g_newname').value);
    if (!r.ok) { toast('เพิ่มกลุ่มไม่ได้', r.reason === 'duplicate' ? 'มีกลุ่มชื่อนี้แล้ว' : r.reason, 'err'); return; }
    $('g_newname').value = ''; await loadGroups();
  });
  window.gogigi.profiles.onChange(() => loadProfiles());
  window.gogigi.groups.onChange(() => loadGroups());
}

// ======================= EXTENSIONS =======================================
async function loadExtensions() {
  allExtensions = await window.gogigi.extensions.list();
  $('extEmpty').style.display = allExtensions.length ? 'none' : 'block';
  $('extList').innerHTML = allExtensions.map((e) => `
    <div class="row">
      <div style="min-width:0;">
        <div class="label">${esc(e.name)} ${e.exists ? '' : '<span class="muted">(โฟลเดอร์หาย)</span>'}</div>
        <div class="desc">${esc(e.path)}</div>
      </div>
      <div class="grow"></div>
      <button class="btn sm danger" data-extdel="${e.id}">ลบ</button>
    </div>`).join('');
  $('extList').querySelectorAll('[data-extdel]').forEach((b) => b.addEventListener('click', async () => {
    await window.gogigi.extensions.remove(b.dataset.extdel); await loadExtensions();
  }));
}
function initExtensionsUI() {
  $('btnAddExt').addEventListener('click', async () => {
    const r = await window.gogigi.extensions.add();
    if (!r.ok && r.reason !== 'canceled') toast('เพิ่ม extension ไม่ได้', r.reason, 'err');
    else if (r.ok) toast('เพิ่ม extension แล้ว', r.extension.name, 'ok');
    allExtensions = await window.gogigi.extensions.list();
    await loadExtensions();
  });
}

// ======================= DASHBOARD ========================================
async function loadSystem() {
  const info = await window.gogigi.system.getInfo();
  const rows = [
    ['ระบบปฏิบัติการ', `${info.platform} ${info.arch} (${info.osRelease})`], ['ชื่อเครื่อง', info.hostname],
    ['CPU', info.cpuModel], ['จำนวนคอร์', String(info.cpuCores)], ['RAM ทั้งหมด', fmtBytes(info.memTotal)],
    ['เปิดเครื่องมา', fmtUptime(info.uptime)], ['Electron', info.electron], ['Chromium', info.chrome],
    ['Node.js', info.node], ['V8', info.v8],
  ];
  $('sysGrid').innerHTML = rows.map(([k, v]) => `<div class="card"><div class="k">${esc(k)}</div><div class="v">${esc(v)}</div></div>`).join('');
  const used = info.memTotal - info.memFree, pct = Math.round((used / info.memTotal) * 100);
  $('memBar').style.width = pct + '%';
  $('memText').textContent = `${fmtBytes(used)} / ${fmtBytes(info.memTotal)} (${pct}%)`;
  $('refreshedAt').textContent = 'อัปเดตเมื่อ ' + new Date().toLocaleTimeString();
}

// ======================= SETTINGS =========================================
function markTheme(mode) { document.querySelectorAll('#themeSeg button').forEach((b) => b.classList.toggle('active', b.dataset.themeMode === mode)); }
function applyThemeAttr(info) { document.documentElement.setAttribute('data-theme', info.source === 'system' ? (info.dark ? 'dark' : 'light') : info.source); }
async function initSettings() {
  const s = await window.gogigi.settings.getAll();
  markTheme(s.theme || 'system'); $('displayName').value = s.displayName || '';
  applyThemeAttr(await window.gogigi.theme.get());
  document.querySelectorAll('#themeSeg button').forEach((b) => b.addEventListener('click', async () => {
    markTheme(b.dataset.themeMode); await window.gogigi.theme.set(b.dataset.themeMode); applyThemeAttr(await window.gogigi.theme.get());
  }));
  let t = null;
  $('displayName').addEventListener('input', (e) => { clearTimeout(t); const v = e.target.value; t = setTimeout(() => window.gogigi.settings.set('displayName', v), 400); });
  window.gogigi.theme.onChange((d) => applyThemeAttr(d));
  $('btnOpenData').addEventListener('click', () => window.gogigi.system.openPath('userData'));
  $('btnOpenLogs').addEventListener('click', () => window.gogigi.system.openPath('logs'));
  $('themeToggle').addEventListener('click', async () => {
    const cur = await window.gogigi.theme.get();
    const isDark = cur.source === 'dark' || (cur.source === 'system' && cur.dark);
    const next = isDark ? 'light' : 'dark';
    markTheme(next); await window.gogigi.theme.set(next); applyThemeAttr(await window.gogigi.theme.get());
  });
}

// ======================= BUNDLED CHROMIUM =================================
let chromiumInstalled = false;
async function refreshChromium() {
  const s = await window.gogigi.chromium.status(); chromiumInstalled = !!s.installed;
  const btn = $('btnChromium'); btn.disabled = false;
  if (s.installed) { $('chromiumDesc').textContent = `ติดตั้งแล้ว (build ${s.buildId}) · อัปเดตอัตโนมัติตาม Chrome stable`; btn.textContent = 'ลบ'; btn.classList.add('danger'); }
  else { $('chromiumDesc').textContent = 'ยังไม่ได้ดาวน์โหลด (~150MB ครั้งเดียว)'; btn.textContent = 'ดาวน์โหลด'; btn.classList.remove('danger'); }
}
function initChromium() {
  window.gogigi.chromium.onProgress(({ dl, total, update }) => {
    if (total) { const pct = Math.round((dl / total) * 100); $('chrBar').style.display = pct >= 100 ? 'none' : 'block'; $('chrBarFill').style.width = pct + '%'; $('chromiumDesc').textContent = `${update ? 'กำลังอัปเดต Chromium เป็นรุ่นล่าสุด' : 'กำลังดาวน์โหลด Chromium'}… ${pct}%`; }
  });
  $('btnChromium').addEventListener('click', async () => {
    if (chromiumInstalled) { if (confirm('ลบ Chromium ที่ดาวน์โหลดไว้?')) { await window.gogigi.chromium.remove(); await refreshChromium(); } }
    else { $('btnChromium').disabled = true; $('chrBar').style.display = 'block'; $('chromiumDesc').textContent = 'กำลังเริ่มดาวน์โหลด…'; const r = await window.gogigi.chromium.ensure(); $('chrBar').style.display = 'none'; if (!r.ok) $('chromiumDesc').textContent = 'ไม่สำเร็จ: ' + r.reason; await refreshChromium(); }
  });
  window.gogigi.chromium.onUpdated((r) => {
    toast('อัปเดต Chromium แล้ว', `${r.from} → ${r.current} — โปรไฟล์ที่เปิดครั้งถัดไปจะใช้รุ่นใหม่`, 'ok');
    refreshChromium();
  });
  refreshChromium();
}

// ======================= UPDATES ==========================================
const setStatus = (t) => { $('status').textContent = t; };
const showUpBar = (b) => { $('upBar').style.display = b ? 'block' : 'none'; };
function showUpdateNow(v) { const b = $('btnUpdateNow'); b.textContent = v ? `อัปเดตเป็น v${v}` : 'อัปเดตเลย'; b.style.display = ''; b.disabled = false; $('btnCheck').style.display = 'none'; $('btnRetry').style.display = 'none'; }
function resetUpdateButtons() { $('btnUpdateNow').style.display = 'none'; $('btnRetry').style.display = 'none'; $('btnCheck').style.display = ''; $('btnCheck').disabled = false; }
function initUpdates() {
  $('btnRefresh').addEventListener('click', loadSystem);
  $('btnCheck').addEventListener('click', async () => {
    $('btnCheck').disabled = true; setStatus('กำลังตรวจหาอัปเดต…');
    const r = await window.gogigi.update.check();
    if (!r.ok && r.reason === 'dev-mode') { setStatus('โหมด dev: อัปเดตใช้ได้เฉพาะแอปที่ติดตั้งจริง'); $('btnCheck').disabled = false; }
    else if (!r.ok) { setStatus('ตรวจอัปเดตไม่สำเร็จ: ' + r.reason); $('btnCheck').disabled = false; }
  });
  $('btnUpdateNow').addEventListener('click', async () => {
    $('btnUpdateNow').disabled = true; showUpBar(true); setStatus('กำลังดาวน์โหลดอัปเดต…');
    const r = await window.gogigi.update.download();
    if (!r.ok) { showUpBar(false); setStatus('ดาวน์โหลดไม่สำเร็จ: ' + r.reason); $('btnUpdateNow').disabled = false; }
  });
  $('btnRetry').addEventListener('click', () => { resetUpdateButtons(); setStatus('พร้อมใช้งาน'); });
  window.gogigi.update.onStatus((s) => {
    switch (s.state) {
      case 'checking': setStatus('กำลังตรวจหาอัปเดต…'); break;
      case 'up-to-date': resetUpdateButtons(); setStatus(`เป็นเวอร์ชันล่าสุดแล้ว (v${s.version}) ✓`); break;
      case 'available': setStatus(`มีเวอร์ชันใหม่: v${s.version}`); showUpdateNow(s.version); break;
      case 'downloading': showUpBar(true); $('upBarFill').style.width = (s.percent || 0) + '%'; setStatus(`กำลังดาวน์โหลด… ${s.percent || 0}%`); break;
      case 'downloaded': showUpBar(false); setStatus(`ดาวน์โหลดเสร็จ (v${s.version}) — กำลังติดตั้งและรีสตาร์ท…`); setTimeout(() => window.gogigi.update.install(), 800); break;
      case 'error': showUpBar(false); setStatus('ข้อผิดพลาด: ' + s.message); $('btnUpdateNow').style.display = 'none'; $('btnRetry').style.display = ''; $('btnCheck').style.display = ''; $('btnCheck').disabled = false; break;
    }
  });
}

// ======================= CLOUD: sign-in gate + team =========================
let cloudSt = null;
let gateMail = '';
let justCreated = '';
function gateShow(step) {
  $('gate').style.display = step ? 'flex' : 'none';
  document.querySelectorAll('.gstep').forEach((el) => el.classList.toggle('on', el.id === step));
  const focusEl = { g_setup: 'g_url', g_email: 'g_mail', g_otp: 'g_code', g_team: 'g_join', g_unlock: 'g_unlockCode' }[step];
  if (focusEl) setTimeout(() => $(focusEl).focus(), 30);
}
let gateForced = null; // e.g. 'g_team' when the user chose "join another team" from unlock
function applyCloud(st) {
  const prevTeam = cloudSt && cloudSt.team && cloudSt.team.id;
  cloudSt = st;
  let step = null;
  if (!st.ready) step = 'g_loading';
  else if (justCreated) step = 'g_created';
  else if (!st.configured) step = 'g_setup';
  else if (!st.signedIn) step = $('g_otp').classList.contains('on') ? 'g_otp' : 'g_email';
  else if (gateForced) step = gateForced;
  else if (st.needCode) step = 'g_unlock';
  else if (!st.team) step = 'g_team';
  gateShow(step);
  // sync pill
  const pill = $('syncPill');
  pill.classList.remove('ok', 'err', 'busy');
  if (!st.team) { $('syncText').textContent = st.signedIn ? 'ยังไม่มีทีม' : 'ยังไม่เข้าสู่ระบบ'; }
  else if (st.busy) { pill.classList.add('busy'); $('syncText').textContent = 'กำลังซิงค์…'; }
  else if (st.error) { pill.classList.add('err'); $('syncText').textContent = 'ซิงค์ไม่สำเร็จ'; pill.title = st.error; }
  else { pill.classList.add('ok'); $('syncText').textContent = `ซิงค์แล้ว · ${st.team.name}`; pill.title = 'คลิกเพื่อซิงค์ตอนนี้'; }
  const nm = st.displayName || (st.email ? st.email.split('@')[0] : '');
  $('acctAv').textContent = nm ? nm.slice(0, 1).toUpperCase() : '?';
  $('acctName').textContent = nm || 'ยังไม่เข้าสู่ระบบ';
  const mine = (st.members || []).find((m) => m.me);
  $('acctRole').textContent = st.team ? `${st.team.name}${mine && mine.role === 'owner' ? ' · เจ้าของทีม' : ' · สมาชิก'}` : (st.signedIn ? 'ยังไม่มีทีม' : '—');
  if (st.team && st.team.id !== prevTeam) { loadGroups(); loadProfiles(); }
  if ($('view-team').classList.contains('active')) renderTeam();
}
function renderTeam() {
  const st = cloudSt; if (!st) return;
  $('t_email').textContent = st.email ? `${st.email}${st.displayName ? ' · ' + st.displayName : ''}` : 'ยังไม่เข้าสู่ระบบ';
  $('t_name').textContent = st.team ? st.team.name : '—';
  $('t_sync').textContent = st.error ? `⚠ ${st.error}` : (st.lastSync ? `ซิงค์ล่าสุด ${new Date(st.lastSync).toLocaleTimeString()} · ซิงค์อัตโนมัติทุก 15 วินาที` : 'ยังไม่ได้ซิงค์');
  $('t_code').textContent = st.team && $('t_code').dataset.show === '1' ? st.team.code : '••••••••••••••••••';
  $('t_reveal').textContent = $('t_code').dataset.show === '1' ? 'ซ่อน' : 'แสดง';
  $('t_count').textContent = st.members.length ? `(${st.members.length})` : '';
  $('t_members').innerHTML = st.members.map((m) => `
    <div class="member"><div class="av">${esc((m.name || m.email || '?').slice(0, 1).toUpperCase())}</div>
      <div style="min-width:0;"><div>${esc(m.name || '—')}${m.me ? ' <span class="muted">(คุณ)</span>' : ''}${m.role === 'owner' ? ' <span class="tag">ผู้สร้างทีม</span>' : ''}</div><div class="em">${esc(m.email || '')}</div></div>
    </div>`).join('');
}
function busyBtn(btn, on, label) { btn.disabled = on; if (on) { btn.dataset.l = btn.textContent; btn.textContent = label || '…'; } else if (btn.dataset.l) btn.textContent = btn.dataset.l; }
async function initCloud() {
  const c = window.gogigi.cloud;
  $('g_setupSave').addEventListener('click', async () => {
    const r = await c.configure($('g_url').value, $('g_key').value);
    $('g_setupErr').textContent = r.ok ? '' : r.reason;
    if (r.ok) applyCloud(await c.status());
  });
  const send = async () => {
    const btn = $('g_send'); busyBtn(btn, true, 'กำลังส่ง…');
    const r = await c.sendCode($('g_mail').value); busyBtn(btn, false);
    if (!r.ok) { $('g_emailErr').textContent = r.reason; return; }
    $('g_emailErr').textContent = ''; gateMail = $('g_mail').value.trim();
    $('g_mailShow').textContent = gateMail; $('g_code').value = ''; $('g_otpErr').textContent = '';
    gateShow('g_otp');
  };
  $('g_send').addEventListener('click', send);
  $('g_mail').addEventListener('keydown', (e) => { if (e.key === 'Enter') send(); });
  const verify = async () => {
    const btn = $('g_verify'); busyBtn(btn, true, 'กำลังตรวจ…');
    const r = await c.verifyCode(gateMail, $('g_code').value); busyBtn(btn, false);
    if (!r.ok) { $('g_otpErr').textContent = r.reason; return; }
    $('g_otp').classList.remove('on'); applyCloud(await c.status());
  };
  $('g_verify').addEventListener('click', verify);
  $('g_code').addEventListener('keydown', (e) => { if (e.key === 'Enter') verify(); });
  $('g_back').addEventListener('click', (e) => { e.preventDefault(); gateShow('g_email'); });
  $('g_resend').addEventListener('click', async (e) => {
    e.preventDefault(); const r = await c.sendCode(gateMail);
    $('g_otpErr').textContent = r.ok ? 'ส่งรหัสใหม่แล้ว' : r.reason;
  });
  const join = async (inputId, errId, btnId) => {
    const btn = $(btnId); busyBtn(btn, true, 'กำลังตรวจรหัส…');
    const r = await c.joinTeam($(inputId).value); busyBtn(btn, false);
    if (!r.ok) { $(errId).textContent = r.reason; return; }
    $(errId).textContent = ''; $(inputId).value = ''; gateForced = null;
    toast('เข้าทีมแล้ว', 'กำลังซิงค์โปรไฟล์ของทีม…', 'ok');
    applyCloud(await c.status());
  };
  $('g_joinBtn').addEventListener('click', () => join('g_join', 'g_teamErr', 'g_joinBtn'));
  $('g_unlockBtn').addEventListener('click', () => join('g_unlockCode', 'g_unlockErr', 'g_unlockBtn'));
  $('g_unlockCode').addEventListener('keydown', (e) => { if (e.key === 'Enter') join('g_unlockCode', 'g_unlockErr', 'g_unlockBtn'); });
  $('g_unlockOther').addEventListener('click', (e) => { e.preventDefault(); gateForced = 'g_team'; applyCloud(cloudSt); });
  $('g_create').addEventListener('click', async () => {
    const btn = $('g_create'); busyBtn(btn, true, 'กำลังสร้าง…');
    const r = await c.createTeam($('g_tname').value); busyBtn(btn, false);
    if (!r.ok) { $('g_teamErr').textContent = r.reason; return; }
    gateForced = null; justCreated = r.code; $('g_newcode').textContent = r.code;
    applyCloud(await c.status());
  });
  $('g_copyNew').addEventListener('click', () => { navigator.clipboard.writeText(justCreated); toast('คัดลอกรหัสทีมแล้ว', '', 'ok'); });
  $('g_done').addEventListener('click', async () => { justCreated = ''; applyCloud(await c.status()); });
  document.querySelectorAll('.g_out').forEach((a) => a.addEventListener('click', async (e) => {
    e.preventDefault(); const r = await c.signOut(); if (!r.ok) toast('ออกจากระบบไม่ได้', r.reason, 'err');
    gateForced = null; applyCloud(await c.status());
  }));
  // team page
  $('t_signout').addEventListener('click', async () => {
    if (!confirm('ออกจากระบบบนเครื่องนี้?')) return;
    const r = await c.signOut(); if (!r.ok) toast('ออกจากระบบไม่ได้', r.reason, 'err');
    applyCloud(await c.status());
  });
  $('t_syncnow').addEventListener('click', async () => { const r = await c.syncNow(); if (r && r.reason) toast('ซิงค์ไม่สำเร็จ', r.reason, 'err'); });
  $('syncPill').addEventListener('click', () => c.syncNow());
  $('acctChip').addEventListener('click', () => showView('team'));
  $('t_reveal').addEventListener('click', () => { $('t_code').dataset.show = $('t_code').dataset.show === '1' ? '0' : '1'; renderTeam(); });
  $('t_copy').addEventListener('click', () => { if (cloudSt && cloudSt.team) { navigator.clipboard.writeText(cloudSt.team.code); toast('คัดลอกรหัสทีมแล้ว', 'ส่งให้เฉพาะคนในทีม', 'ok'); } });
  $('t_join').addEventListener('click', async () => {
    if (!confirm('ย้ายไปทีมใหม่? โปรไฟล์ของสมาชิกทีมเดิมจะหายจากเครื่องนี้ (โปรไฟล์ที่คุณสร้างจะย้ายไปด้วย)')) return;
    const r = await c.joinTeam($('t_joincode').value);
    if (!r.ok) { toast('เข้าทีมไม่ได้', r.reason, 'err'); return; }
    $('t_joincode').value = ''; toast('ย้ายทีมแล้ว', '', 'ok'); applyCloud(await c.status());
  });
  c.onStatus((st) => applyCloud(st));
  applyCloud(await c.status());
}

// ======================= BOOT =============================================
async function init() {
  try { const v = await window.gogigi.getVersion(); $('version').textContent = v; $('curVer').textContent = v; } catch { $('version').textContent = '?'; }
  initProfilesUI(); initExtensionsUI(); await initSettings(); initChromium(); initUpdates();
  await initCloud();
  document.addEventListener('keydown', (e) => { if (e.key === 'Escape') { closeModal(); } });
  await loadGroups();
  allExtensions = await window.gogigi.extensions.list();
  await loadProfiles();
}
init();
