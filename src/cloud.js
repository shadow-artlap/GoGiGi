'use strict';

// GoGiGi cloud: email login, team sharing and sync (Supabase).
//
// * Sign-in: 6-digit code sent to the user's email (Supabase OTP). The session
//   is kept on this PC encrypted by Windows (safeStorage/DPAPI).
// * Team: every user is in exactly one team. The team code is the shared key:
//     joinHash = scrypt(code, 'join')  -> the only thing the server learns
//     key      = scrypt(code, 'key')   -> AES-256-GCM key, never leaves the PC
//   Profiles (incl. proxy passwords), groups and browser logins are encrypted
//   with `key` before upload, so the database holds ciphertext only.
// * Sync: poll every SYNC_EVERY. Pull rows changed since the last cursor
//   (server clock), apply the ones newer than the local copy, then push local
//   changes (profiles.updatedAt > what was last pushed/pulled).
// * Logins: every cookie-vault snapshot (fingerprint.js) is queued here and
//   uploaded (throttled, and always on stop). Before a launch the newest
//   cloud snapshot is downloaded if someone else saved after us.
// * Lock: a profile is open on one PC at a time (server lock, renewed every
//   minute, expires 3 minutes after a crash).

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

let safeStorage = null;
try { safeStorage = require('electron').safeStorage; } catch (e) { /* not in Electron */ }

const SYNC_EVERY = 15000;
const LOCK_TTL = 180;
const LOCK_RENEW = 60000;
const SESSION_MIN_GAP = 30000;

let D = '';               // userData
let P = null, G = null, F = null; // profiles, groups, fingerprint modules
let notify = () => {};    // (event, payload) -> renderer
let sb = null;            // supabase client
let cfg = null;           // { url, anonKey }
let user = null;          // { id, email }
let team = null;          // { id, name, code, key(Buffer) }
let needCode = null;      // { id, name } : member of a team but this PC lacks the code
let members = [];
let locks = new Map();    // id -> { holder, mine, expiresAt }
let state = null;         // persisted sync cursors
let deviceId = '';
let timer = null, lockTimer = null;
let busy = false, lastSync = 0, lastError = '', ready = false;
const pendingSess = new Map(); // id -> cookies
const sessTimers = new Map();
const sessLastUp = new Map();

// ---- small helpers ---------------------------------------------------------
const file = (n) => path.join(D, n);
const canEnc = () => { try { return !!(safeStorage && safeStorage.isEncryptionAvailable()); } catch (e) { return false; } };
function secRead(name) {
  try {
    const b = fs.readFileSync(file(name));
    return JSON.parse(canEnc() ? safeStorage.decryptString(b) : b.toString('utf8'));
  } catch (e) { return null; }
}
function secWrite(name, obj) {
  const s = JSON.stringify(obj);
  const tmp = file(name + '.tmp');
  fs.writeFileSync(tmp, canEnc() ? safeStorage.encryptString(s) : Buffer.from(s));
  fs.renameSync(tmp, file(name));
}
function secDel(name) { try { fs.unlinkSync(file(name)); } catch (e) {} }
function readJson(name, fb) { try { return JSON.parse(fs.readFileSync(file(name), 'utf8')); } catch (e) { return fb; } }
function writeJson(name, obj) { require('./jsonstore').writeJson(file(name), obj); }

function freshState(teamId) { return { teamId, cursorP: null, cursorG: null, pushedP: {}, pushedG: {}, sess: {} }; }
function saveState() { if (state) writeJson('cloud-state.json', state); }

// ---- crypto ------------------------------------------------------------------
const CODE_ABC = '23456789ABCDEFGHJKLMNPQRSTUVWXYZ'; // no 0/O/1/I
function newCode() {
  const b = crypto.randomBytes(15);
  let s = ''; for (let i = 0; i < 15; i++) s += CODE_ABC[b[i] & 31];
  return `GG-${s.slice(0, 5)}-${s.slice(5, 10)}-${s.slice(10)}`;
}
function normCode(c) {
  let s = String(c || '').toUpperCase().replace(/[^0-9A-Z]/g, '');
  if (s.length === 17 && s.startsWith('GG')) s = s.slice(2);
  return s;
}
function prettyCode(n) { return `GG-${n.slice(0, 5)}-${n.slice(5, 10)}-${n.slice(10)}`; }
const kdf = (code, salt) => crypto.scryptSync(normCode(code), salt, 32, { N: 1 << 15, r: 8, p: 1, maxmem: 96 * 1024 * 1024 });
const joinHashOf = (code) => kdf(code, 'gogigi-join-v1').toString('hex');
const keyOf = (code) => kdf(code, 'gogigi-key-v1');
function enc(obj) {
  const iv = crypto.randomBytes(12);
  const c = crypto.createCipheriv('aes-256-gcm', team.key, iv);
  const ct = Buffer.concat([c.update(JSON.stringify(obj), 'utf8'), c.final()]);
  return 'g1:' + Buffer.concat([iv, c.getAuthTag(), ct]).toString('base64');
}
function dec(s, key = team && team.key) {
  if (typeof s !== 'string' || !s.startsWith('g1:')) throw new Error('bad-blob');
  const b = Buffer.from(s.slice(3), 'base64');
  const d = crypto.createDecipheriv('aes-256-gcm', key, b.subarray(0, 12));
  d.setAuthTag(b.subarray(12, 28));
  return JSON.parse(Buffer.concat([d.update(b.subarray(28)), d.final()]).toString('utf8'));
}

// ---- config / client -----------------------------------------------------------
function loadConfig() {
  let c = null;
  try { c = require('./cloud-config.json'); } catch (e) {}
  if (!c || !c.url || !c.anonKey) c = readJson('cloud-config.json', null);
  if (c && /^https:\/\/[^/]+/.test(c.url || '') && c.anonKey) return { url: String(c.url).replace(/\/+$/, ''), anonKey: String(c.anonKey).trim() };
  return null;
}
function makeClient() {
  const { createClient } = require('@supabase/supabase-js');
  const store = {
    getItem: (k) => { const m = secRead('cloud-auth.bin') || {}; return m[k] ?? null; },
    setItem: (k, v) => { const m = secRead('cloud-auth.bin') || {}; m[k] = v; secWrite('cloud-auth.bin', m); },
    removeItem: (k) => { const m = secRead('cloud-auth.bin') || {}; delete m[k]; secWrite('cloud-auth.bin', m); },
  };
  return createClient(cfg.url, cfg.anonKey, {
    auth: { storage: store, persistSession: true, autoRefreshToken: true, detectSessionInUrl: false, flowType: 'implicit' },
    // Electron 33's Node has no global WebSocket; realtime isn't used but the
    // client builds it eagerly.
    realtime: { transport: require('ws') },
  });
}
function displayName() {
  let n = '';
  try { n = JSON.parse(fs.readFileSync(file('settings.json'), 'utf8')).displayName || ''; } catch (e) {}
  return String(n || (user && user.email ? user.email.split('@')[0] : '') || 'ผู้ใช้').slice(0, 40);
}
function errText(e) {
  const m = String((e && (e.message || e.error_description || e.msg)) || e || '');
  if (/bad_code/.test(m)) return 'รหัสทีมไม่ถูกต้อง';
  if (/error sending|smtp|confirmation email|magic link email|unexpected_failure/i.test(m)) return 'เซิร์ฟเวอร์ส่งอีเมลไม่สำเร็จ — ตรวจ SMTP (Gmail App Password) ใน Supabase → Authentication → Emails';
  if (/signups not allowed|signup.*disabled/i.test(m)) return 'เซิร์ฟเวอร์ปิดการสมัครใหม่ — เปิด Allow new users to sign up ใน Supabase';
  if (/rate|429|security purposes/i.test(m)) return 'ส่งรหัสถี่เกินไป — รอสักครู่แล้วลองใหม่';
  if (/expired|invalid.*otp|token/i.test(m)) return 'รหัสไม่ถูกต้องหรือหมดอายุ — ขอรหัสใหม่';
  if (/fetch failed|ENOTFOUND|ECONN|network|timeout/i.test(m)) return 'เชื่อมต่อเซิร์ฟเวอร์ไม่ได้ — ตรวจอินเทอร์เน็ต';
  return m || 'เกิดข้อผิดพลาด';
}

// ---- status for the UI ---------------------------------------------------------
function status() {
  return {
    ready,
    configured: !!cfg,
    signedIn: !!user,
    email: user ? user.email : '',
    displayName: user ? displayName() : '',
    team: team ? { id: team.id, name: team.name, code: team.code } : null,
    needCode,
    members,
    lastSync, error: lastError, busy,
  };
}
const emit = () => notify('cloud:status', status());

// ---- init ------------------------------------------------------------------
async function init(opts) {
  D = opts.userData; P = opts.profiles; G = opts.groups; F = opts.fingerprint; notify = opts.notify || notify;
  deviceId = readJson('device-id.json', null);
  if (!deviceId) { deviceId = crypto.randomBytes(8).toString('hex'); writeJson('device-id.json', deviceId); }
  F.setCloudHooks({ onCookies, onStopped });
  cfg = opts.client ? { url: 'test', anonKey: 'test' } : loadConfig();
  if (!cfg) { ready = true; emit(); return; }
  try { sb = opts.client || makeClient(); } catch (e) { lastError = errText(e); cfg = null; ready = true; emit(); return; }
  try {
    const { data } = await sb.auth.getSession();
    if (data && data.session) user = { id: data.session.user.id, email: data.session.user.email };
  } catch (e) { /* offline: try later */ }
  // offline start with a saved session still unlocks the app (local data)
  if (!user) {
    const m = secRead('cloud-auth.bin');
    const raw = m && Object.values(m)[0];
    try { const s = JSON.parse(raw); const u = s && (s.user || (s.currentSession && s.currentSession.user)); if (u) user = { id: u.id, email: u.email }; } catch (e) {}
  }
  if (user) await afterSignIn();
  ready = true;
  emit();
}

async function configure(url, anonKey) {
  const c = { url: String(url || '').trim().replace(/\/+$/, ''), anonKey: String(anonKey || '').trim() };
  if (!/^https:\/\/[a-z0-9-]+\.supabase\.(co|in)$/i.test(c.url) && !/^https:\/\//.test(c.url)) return { ok: false, reason: 'URL ไม่ถูกต้อง (ตัวอย่าง https://xxxx.supabase.co)' };
  if (c.anonKey.length < 20) return { ok: false, reason: 'anon key ไม่ถูกต้อง' };
  if (/^sb_secret_/.test(c.anonKey) || /service_role/.test(Buffer.from((c.anonKey.split('.')[1] || ''), 'base64').toString('utf8'))) {
    return { ok: false, reason: 'นี่คือ secret / service_role key (ลับ ห้ามใส่ในแอป) — ใช้ anon หรือ publishable key แทน' };
  }
  try { cfg = c; sb = makeClient(); } catch (e) { cfg = null; sb = null; return { ok: false, reason: 'ตั้งค่าไม่สำเร็จ: ' + (e.message || e) }; }
  writeJson('cloud-config.json', c);
  user = null; emit();
  return { ok: true };
}

// ---- auth -----------------------------------------------------------------
async function sendCode(email) {
  if (!sb) return { ok: false, reason: 'ยังไม่ได้ตั้งค่าเซิร์ฟเวอร์' };
  email = String(email || '').trim().toLowerCase();
  if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) return { ok: false, reason: 'อีเมลไม่ถูกต้อง' };
  const { error } = await sb.auth.signInWithOtp({ email, options: { shouldCreateUser: true } });
  if (error) return { ok: false, reason: errText(error) };
  return { ok: true };
}
async function verifyCode(email, token) {
  if (!sb) return { ok: false, reason: 'ยังไม่ได้ตั้งค่าเซิร์ฟเวอร์' };
  email = String(email || '').trim().toLowerCase();
  token = String(token || '').replace(/\D/g, '');
  let { data, error } = await sb.auth.verifyOtp({ email, token, type: 'email' });
  // first sign-in of a new email: the code came from the "Confirm signup" mail
  if (error || !data || !data.user) {
    const r2 = await sb.auth.verifyOtp({ email, token, type: 'signup' });
    if (!r2.error && r2.data && r2.data.user) ({ data, error } = r2);
  }
  if (error || !data || !data.user) return { ok: false, reason: errText(error) };
  user = { id: data.user.id, email: data.user.email };
  await afterSignIn();
  emit();
  return { ok: true };
}
async function signOut() {
  if (F.anyRunning()) return { ok: false, reason: 'ปิดโปรไฟล์ที่เปิดอยู่ก่อนออกจากระบบ' };
  stopLoops();
  try { await sb.auth.signOut(); } catch (e) {}
  secDel('cloud-auth.bin');
  user = null; team = null; needCode = null; members = []; locks.clear();
  emit();
  return { ok: true };
}

async function afterSignIn() {
  // the team key saved on this PC (by email: a different login never reuses it)
  const saved = secRead('cloud-team.bin');
  if (saved && saved.userId === user.id && saved.code) {
    team = { id: saved.teamId, name: saved.teamName, code: saved.code, key: keyOf(saved.code) };
  }
  state = readJson('cloud-state.json', null);
  await refreshMembership();
  startLoops();
}

async function refreshMembership() {
  try {
    const { data, error } = await sb.from('members').select('team_id, teams(name)').eq('user_id', user.id).maybeSingle();
    if (error) throw error;
    if (!data) { // not in any team (left, or removed)
      if (team) { team = null; secDel('cloud-team.bin'); }
      needCode = null;
    } else if (!team || team.id !== data.team_id) {
      team = null;
      needCode = { id: data.team_id, name: (data.teams && data.teams.name) || 'ทีม' };
    } else {
      needCode = null;
      if (data.teams && data.teams.name) team.name = data.teams.name;
    }
    if (team) {
      const m = await sb.from('members').select('email, name, role, user_id').eq('team_id', team.id).order('joined_at');
      if (!m.error) members = (m.data || []).map((x) => ({ email: x.email, name: x.name, role: x.role, me: x.user_id === user.id }));
    } else members = [];
    lastError = '';
  } catch (e) { lastError = errText(e); }
}

// ---- team -----------------------------------------------------------------
function setTeam(t, code) {
  const oldTeam = state && state.teamId;
  team = { id: t.id, name: t.name, code: prettyCode(normCode(code)), key: keyOf(code) };
  needCode = null;
  secWrite('cloud-team.bin', { userId: user.id, teamId: team.id, teamName: team.name, code: team.code });
  if (!state || state.teamId !== team.id) {
    state = freshState(team.id); saveState();
    adoptLocal(oldTeam);
  }
}
// Move this user's local profiles/groups into the (new) team. Profiles that
// belonged to teammates of a previous team leave this PC's list.
function adoptLocal(oldTeamId) {
  const me = user.id, name = displayName(), now = Date.now();
  P.applyRemote((items) => {
    const keep = [];
    for (const p of items) {
      if (p.teamId && p.teamId !== team.id && p.ownerId && p.ownerId !== me) {
        if (!F.isRunning(p.id)) { P.removeDir(p.id); continue; }
      }
      if (p.teamId !== team.id) {
        p.teamId = team.id;
        if (!p.ownerId || p.ownerId === me || !oldTeamId) { p.ownerId = me; p.ownerName = name; }
        p.updatedAt = now;
      }
      keep.push(p);
    }
    return keep;
  });
  G.applyRemote((items) => items.map((g) => ({ ...g, updatedAt: g.updatedAt || now })));
}
async function createTeam(name) {
  if (!user) return { ok: false, reason: 'ยังไม่ได้เข้าสู่ระบบ' };
  const code = newCode();
  const { data, error } = await sb.rpc('create_team', { p_name: String(name || '').trim().slice(0, 60), p_hash: joinHashOf(code), p_email: user.email, p_display: displayName() });
  if (error) return { ok: false, reason: errText(error) };
  setTeam(data, code);
  await refreshMembership(); emit();
  syncNow().catch(() => {});
  return { ok: true, code: team.code };
}
async function joinTeam(code) {
  if (!user) return { ok: false, reason: 'ยังไม่ได้เข้าสู่ระบบ' };
  if (normCode(code).length !== 15) return { ok: false, reason: 'รหัสทีมต้องเป็นรูปแบบ GG-XXXXX-XXXXX-XXXXX' };
  if (F.anyRunning() && team) return { ok: false, reason: 'ปิดโปรไฟล์ที่เปิดอยู่ก่อนเปลี่ยนทีม' };
  const { data, error } = await sb.rpc('join_team', { p_hash: joinHashOf(code), p_email: user.email, p_display: displayName() });
  if (error) return { ok: false, reason: errText(error) };
  setTeam(data, code);
  await refreshMembership(); emit();
  syncNow().catch(() => {});
  return { ok: true };
}

// ---- sync loop ---------------------------------------------------------------
function startLoops() {
  stopLoops();
  timer = setInterval(() => { syncNow().catch(() => {}); }, SYNC_EVERY);
  lockTimer = setInterval(() => { renewLocks().catch(() => {}); }, LOCK_RENEW);
  setTimeout(() => { syncNow().catch(() => {}); }, 500);
}
function stopLoops() { clearInterval(timer); clearInterval(lockTimer); timer = lockTimer = null; }

// Calls while a sync runs wait for it and then run once more (coalesced), so
// "sync now" after an edit always includes that edit.
let running_ = null, queued = null;
function syncNow() {
  if (!user) return Promise.resolve({ ok: false });
  if (!running_) { running_ = doSync().finally(() => { running_ = null; }); return running_; }
  if (!queued) queued = running_.then(() => { queued = null; return syncNow(); });
  return queued;
}
async function doSync() {
  busy = true;
  try {
    await refreshMembership();
    if (!team) return { ok: false };
    if (!state || state.teamId !== team.id) { state = freshState(team.id); }
    const changedP = await pullTable('profiles_sync', 'cursorP', applyProfileRows);
    const changedG = await pullTable('groups_sync', 'cursorG', applyGroupRows);
    await pushProfiles();
    await pushGroups();
    await fetchLocks();
    await uploadUnsyncedVaults();
    saveState();
    lastSync = Date.now(); lastError = '';
    if (changedP) notify('profiles:changed');
    if (changedG) notify('groups:changed');
    return { ok: true };
  } catch (e) {
    lastError = errText(e);
    return { ok: false, reason: lastError };
  } finally { busy = false; emit(); }
}

async function pullTable(table, cursorKey, apply) {
  let changed = false;
  for (let page = 0; page < 50; page++) {
    let q = sb.from(table).select('id, enc, deleted, updated_at').eq('team_id', team.id).order('updated_at').limit(500);
    // 60s overlap: rows committed slightly out of order are still seen
    if (state[cursorKey]) q = q.gt('updated_at', new Date(Date.parse(state[cursorKey]) - 60000).toISOString());
    const { data, error } = await q;
    if (error) throw error;
    if (!data.length) break;
    const rows = [];
    for (const r of data) {
      try { rows.push({ id: r.id, deleted: r.deleted, data: dec(r.enc) }); }
      catch (e) { throw new Error('ถอดรหัสข้อมูลทีมไม่ได้ — รหัสทีมบนเครื่องนี้ไม่ตรง'); }
    }
    if (apply(rows)) changed = true;
    const last = data[data.length - 1].updated_at;
    if (state[cursorKey] === last) break;
    state[cursorKey] = last;
    if (data.length < 500) break;
  }
  return changed;
}

const SYNC_SKIP = new Set(['running', 'device', 'lock']);
function clean(p) { const o = {}; for (const k of Object.keys(p)) if (!SYNC_SKIP.has(k)) o[k] = p[k]; return o; }
const verOf = (x) => Number(x.updatedAt || x.createdAt || 1);

function applyProfileRows(rows) {
  let changed = false;
  P.applyRemote((items) => {
    const byId = new Map(items.map((p, i) => [p.id, i]));
    const drop = new Set();
    for (const r of rows) {
      const i = byId.get(r.id);
      if (r.deleted) {
        delete state.pushedP[r.id];
        if (i !== undefined && !F.isRunning(r.id)) { drop.add(r.id); P.removeDir(r.id); changed = true; }
        continue;
      }
      const d = { ...r.data, id: r.id, teamId: team.id };
      // deleted here since we last saw this version: don't bring it back
      // (the tombstone goes up in this sync's push)
      if (i === undefined && state.pushedP[r.id] && verOf(d) <= state.pushedP[r.id]) continue;
      if (i === undefined) { items.push(d); byId.set(r.id, items.length - 1); changed = true; }
      else if (verOf(d) > verOf(items[i])) { items[i] = d; changed = true; }
      state.pushedP[r.id] = Math.max(state.pushedP[r.id] || 0, verOf(d));
    }
    return drop.size ? items.filter((p) => !drop.has(p.id)) : items;
  });
  return changed;
}
function applyGroupRows(rows) {
  let changed = false;
  G.applyRemote((items) => {
    const byId = new Map(items.map((g, i) => [g.id, i]));
    const drop = new Set();
    for (const r of rows) {
      const i = byId.get(r.id);
      if (r.deleted) { delete state.pushedG[r.id]; if (i !== undefined) { drop.add(r.id); changed = true; } continue; }
      const d = { ...r.data, id: r.id };
      if (i === undefined && state.pushedG[r.id] && verOf(d) <= state.pushedG[r.id]) continue;
      if (i === undefined) {
        // same name created separately on two PCs: keep one entry
        const dup = items.findIndex((g) => g.name.toLowerCase() === String(d.name || '').toLowerCase());
        if (dup >= 0) { drop.add(items[dup].id); }
        items.push(d); byId.set(r.id, items.length - 1); changed = true;
      } else if (verOf(d) > verOf(items[i])) { items[i] = d; changed = true; }
      state.pushedG[r.id] = Math.max(state.pushedG[r.id] || 0, verOf(d));
    }
    return drop.size ? items.filter((g) => !drop.has(g.id)) : items;
  });
  return changed;
}

async function upsertChunks(table, rows) {
  for (let i = 0; i < rows.length; i += 50) {
    const { error } = await sb.from(table).upsert(rows.slice(i, i + 50), { onConflict: 'team_id,id' });
    if (error) throw error;
  }
}
async function pushProfiles() {
  const all = P.rawList();
  const mine = all.filter((p) => p.teamId === team.id || !p.teamId);
  // profiles created before joining a team / on an older version: adopt
  if (mine.some((p) => !p.teamId)) {
    const me = user.id, name = displayName();
    P.applyRemote((items) => { for (const p of items) if (!p.teamId) { p.teamId = team.id; p.ownerId = p.ownerId || me; p.ownerName = p.ownerName || name; p.updatedAt = Date.now(); } return items; });
    return pushProfiles();
  }
  const dirty = mine.filter((p) => verOf(p) > (state.pushedP[p.id] || 0));
  const present = new Set(all.map((p) => p.id));
  const gone = Object.keys(state.pushedP).filter((id) => !present.has(id)); // purged here
  const rows = dirty.map((p) => ({ team_id: team.id, id: p.id, enc: enc(clean(p)), deleted: false, owner_id: p.ownerId || null }));
  for (const id of gone) rows.push({ team_id: team.id, id, enc: enc({ id, purgedAt: Date.now() }), deleted: true });
  if (!rows.length) return;
  await upsertChunks('profiles_sync', rows);
  for (const p of dirty) state.pushedP[p.id] = verOf(p);
  for (const id of gone) delete state.pushedP[id];
  saveState();
}
async function pushGroups() {
  const all = G.rawList();
  const dirty = all.filter((g) => verOf(g) > (state.pushedG[g.id] || 0));
  const present = new Set(all.map((g) => g.id));
  const gone = Object.keys(state.pushedG).filter((id) => !present.has(id));
  const rows = dirty.map((g) => ({ team_id: team.id, id: g.id, enc: enc(g), deleted: false }));
  for (const id of gone) rows.push({ team_id: team.id, id, enc: enc({ id }), deleted: true });
  if (!rows.length) return;
  await upsertChunks('groups_sync', rows);
  for (const g of dirty) state.pushedG[g.id] = verOf(g);
  for (const id of gone) delete state.pushedG[id];
  saveState();
}

// ---- locks ----------------------------------------------------------------
async function fetchLocks() {
  const { data, error } = await sb.from('locks').select('id, holder, device, user_id, expires_at').eq('team_id', team.id).gt('expires_at', new Date().toISOString());
  if (error) throw error;
  const next = new Map();
  for (const l of data) next.set(l.id, { holder: l.holder, mine: l.user_id === user.id && l.device === deviceId, expiresAt: l.expires_at });
  const changed = JSON.stringify([...next]) !== JSON.stringify([...locks]);
  locks = next;
  if (changed) notify('profiles:changed');
}
function lockFor(id) {
  const l = locks.get(id);
  if (!l || l.mine) return null;
  return { holder: l.holder };
}
async function renewLocks() {
  if (!user || !team) return;
  for (const p of P.rawList()) {
    if (p.teamId === team.id && F.isRunning(p.id)) {
      try { await sb.rpc('acquire_lock', { p_id: p.id, p_device: deviceId, p_holder: displayName(), p_ttl: LOCK_TTL }); } catch (e) {}
    }
  }
}

// ---- before launch: lock + newest login from the cloud ---------------------------
async function beforeLaunch(id) {
  if (!cfg) return { ok: true };
  if (!user) return { ok: false, reason: 'กรุณาเข้าสู่ระบบก่อน' };
  if (!team) return { ok: false, reason: needCode ? 'ใส่รหัสทีมบนเครื่องนี้ก่อน (ตั้งค่า → ทีม)' : 'สร้างหรือเข้าร่วมทีมก่อน' };
  const p = P.get(id);
  if (!p || (p.teamId && p.teamId !== team.id)) return { ok: true };
  try {
    const { data, error } = await sb.rpc('acquire_lock', { p_id: id, p_device: deviceId, p_holder: displayName(), p_ttl: LOCK_TTL });
    if (error) throw error;
    if (!data.ok) return { ok: false, reason: `โปรไฟล์นี้กำลังเปิดอยู่ที่เครื่องของ ${data.holder || 'สมาชิกคนอื่น'} — รอให้ปิดก่อน` };
  } catch (e) {
    return { ok: true, warning: 'ออฟไลน์ — เปิดแบบไม่ล็อก/ไม่ดึงการล็อกอินล่าสุดจากคลาวด์' };
  }
  let cookies = null, tabs = null;
  try {
    const meta = await sb.from('sessions_sync').select('updated_at, device').eq('team_id', team.id).eq('id', id).maybeSingle();
    if (meta.error) throw meta.error;
    const mine = state.sess[id];
    if (meta.data && (!mine || Date.parse(meta.data.updated_at) > Date.parse(mine.at))) {
      const full = await sb.from('sessions_sync').select('enc, updated_at').eq('team_id', team.id).eq('id', id).single();
      if (full.error) throw full.error;
      const blob = dec(full.data.enc);
      cookies = Array.isArray(blob.cookies) ? blob.cookies : null;
      tabs = Array.isArray(blob.tabs) ? blob.tabs.filter((u) => typeof u === 'string' && /^https?:/i.test(u)) : null;
      state.sess[id] = { at: full.data.updated_at, hash: hashCookies(cookies || [], tabs) };
      saveState();
    }
  } catch (e) {
    return { ok: true, warning: 'ดึงการล็อกอินล่าสุดจากคลาวด์ไม่ได้ — ใช้ข้อมูลบนเครื่องนี้', release: () => { onStopped(id).catch(() => {}); } };
  }
  return { ok: true, cookies, tabs, release: () => { onStopped(id).catch(() => {}); } };
}

// ---- login (cookie) upload ------------------------------------------------------
function hashCookies(list, tabs) {
  const k = list.map((c) => `${c.name}\t${c.domain}\t${c.path}\t${c.value}`).sort().join('\n') + '\n#tabs\n' + (tabs || []).join('\n');
  return crypto.createHash('sha256').update(k).digest('hex');
}
function inTeam(id) { const p = P.get(id); return !!(user && team && p && p.teamId === team.id); }
// called by fingerprint.js after every vault snapshot
function onCookies(id, cookies, tabs) {
  if (!inTeam(id) || !Array.isArray(cookies)) return;
  const h = hashCookies(cookies, tabs);
  if (state.sess[id] && state.sess[id].hash === h) { pendingSess.delete(id); return; }
  pendingSess.set(id, { cookies, tabs: tabs || [] });
  if (sessTimers.has(id)) return;
  const wait = Math.max(0, SESSION_MIN_GAP - (Date.now() - (sessLastUp.get(id) || 0)));
  sessTimers.set(id, setTimeout(() => { sessTimers.delete(id); uploadSession(id).catch(() => {}); }, wait));
}
async function uploadSession(id) {
  const pend = pendingSess.get(id);
  if (!pend || !inTeam(id)) return;
  const { cookies, tabs } = pend;
  pendingSess.delete(id);
  sessLastUp.set(id, Date.now());
  try {
    const { data, error } = await sb.from('sessions_sync')
      .upsert({ team_id: team.id, id, enc: enc({ t: Date.now(), cookies, tabs }), device: deviceId }, { onConflict: 'team_id,id' })
      .select('updated_at').single();
    if (error) throw error;
    state.sess[id] = { at: data.updated_at, hash: hashCookies(cookies, tabs) };
    saveState();
  } catch (e) {
    if (!pendingSess.has(id)) pendingSess.set(id, pend); // retry with the next snapshot / on stop
    lastError = 'อัปโหลดการล็อกอินไม่สำเร็จ: ' + errText(e);
  }
}
// called when a profile's browser closes (stop button, window closed, app quit)
async function onStopped(id) {
  const t = sessTimers.get(id); if (t) { clearTimeout(t); sessTimers.delete(id); }
  if (!user || !team) return;
  const work = (async () => {
    if (pendingSess.has(id)) await uploadSession(id);
    try { await sb.rpc('release_lock', { p_id: id, p_device: deviceId }); } catch (e) {}
    locks.delete(id);
  })();
  await Promise.race([work, new Promise((r) => setTimeout(r, 8000))]);
}
// Logged-in profiles from before team mode (or edited offline): upload their
// saved vault so teammates / the other PC get the login without opening it here.
async function uploadUnsyncedVaults() {
  let n = 0;
  for (const p of P.rawList()) {
    if (n >= 5) break;
    if (p.teamId !== team.id || p.deletedAt || state.sess[p.id] || F.isRunning(p.id)) continue;
    const full = F.readVaultFull ? F.readVaultFull(P.dirOf(p.id)) : { cookies: F.readVault(P.dirOf(p.id)), tabs: [] };
    const v = full && full.cookies;
    if (!v || !v.length) { state.sess[p.id] = { at: new Date(0).toISOString(), hash: '' }; continue; }
    // someone else's newer login must not be overwritten by an old local one
    const meta = await sb.from('sessions_sync').select('updated_at').eq('team_id', team.id).eq('id', p.id).maybeSingle();
    if (meta.error) throw meta.error;
    if (meta.data) { state.sess[p.id] = { at: new Date(0).toISOString(), hash: '' }; continue; }
    pendingSess.set(p.id, { cookies: v, tabs: full.tabs || [] });
    await uploadSession(p.id);
    n++;
  }
}

async function releaseStale() {
  // after a crash: locks this PC still holds for profiles that are not open
  if (!user || !team) return;
  for (const [id, l] of locks) if (l.mine && !F.isRunning(id)) { try { await sb.rpc('release_lock', { p_id: id, p_device: deviceId }); } catch (e) {} }
}

module.exports = {
  init, status, configure, sendCode, verifyCode, signOut, createTeam, joinTeam,
  syncNow, beforeLaunch, lockFor, releaseStale,
  _test: { newCode, normCode, joinHashOf, keyOf, enc, dec, hashCookies },
};
