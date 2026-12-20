#!/usr/bin/env node
/* IMT Scheduler -- shared data server.
 *
 * One small program that:
 *   - stores the scheduler's data as JSON documents in a folder on this computer,
 *   - lets people in with one of two access codes (an EDITOR code that can change data, a VIEWER code that can only read),
 *   - serves the scheduler page itself, so every desktop app / browser always gets the current version,
 *   - keeps a snapshot of the data for each day it is changed (the last 14 days).
 *
 * No dependencies: needs only Node.js 18 or newer.   Run:  node server.js [--port 8787] [--data ./data] [--public ./public]
 */
"use strict";
const http = require("http");
const https = require("https");
const fs = require("fs");
const path = require("path");
const crypto = require("crypto");
const os = require("os");

const VERSION = "1.0.0";
const MAX_DOC_BYTES = 256 * 1024;       // the same cap the scheduler's chunking is designed for
const MAX_BODY_BYTES = 300 * 1024;
const KEEP_BACKUP_DAYS = 14;
const SEG_OK = /^[A-Za-z0-9_\-.~:@+]+$/;
const MIME = { ".html": "text/html; charset=utf-8", ".js": "text/javascript; charset=utf-8", ".css": "text/css; charset=utf-8", ".json": "application/json; charset=utf-8", ".svg": "image/svg+xml", ".png": "image/png", ".ico": "image/x-icon", ".txt": "text/plain; charset=utf-8", ".webmanifest": "application/manifest+json; charset=utf-8" };

function makeCode() {                   // 12 characters, no look-alikes (no 0/O, 1/I/L): easy to read out over the phone
  const alphabet = "ABCDEFGHJKMNPQRSTUVWXYZ23456789";
  const bytes = crypto.randomBytes(12);
  let s = "";
  for (let i = 0; i < 12; i++) { s += alphabet[bytes[i] % alphabet.length]; if (i % 4 === 3 && i < 11) s += "-"; }
  return s;
}
function safeEqual(a, b) {
  const ba = Buffer.from(String(a)), bb = Buffer.from(String(b));
  if (ba.length !== bb.length) { crypto.timingSafeEqual(ba, ba); return false; }
  return crypto.timingSafeEqual(ba, bb);
}
const normCode = (c) => String(c || "").toUpperCase().replace(/[^A-Z0-9]/g, "");

function validatePath(p, wantDoc) {
  if (typeof p !== "string" || !p) return null;
  const parts = p.split("/");
  if (parts.length > 16 || Buffer.byteLength(p) > 1000) return null;
  for (const s of parts) if (!SEG_OK.test(s) || s === "." || s === ".." || Buffer.byteLength(s) > 200) return null;
  if (wantDoc && parts.length % 2 !== 0) return null;      // a document has an even number of segments
  if (!wantDoc && parts.length % 2 !== 1) return null;     // a collection has an odd number
  return parts;
}
// file names must be valid on Windows too (no ":" etc.), so segments are percent-encoded on disk
const enc = (s) => encodeURIComponent(s).replace(/\./g, "%2E");
const dec = (s) => decodeURIComponent(s);

function copyDir(src, dst) {
  fs.mkdirSync(dst, { recursive: true });
  for (const e of fs.readdirSync(src, { withFileTypes: true })) {
    const a = path.join(src, e.name), b = path.join(dst, e.name);
    if (e.isDirectory()) copyDir(a, b); else fs.copyFileSync(a, b);
  }
}

function createServer(options) {
  const dataDir = path.resolve(options.dataDir || process.env.DATA_DIR || path.join(process.cwd(), "data"));
  const publicDir = options.publicDir ? path.resolve(options.publicDir) : null;
  const host = options.host || "0.0.0.0";
  const trustProxy = !!process.env.TRUST_PROXY;          // set behind a host/proxy that terminates HTTPS (Render, Railway, nginx...)
  const log = options.log || ((m) => console.log(new Date().toISOString().replace("T", " ").slice(0, 19) + "  " + m));
  const storeDir = path.join(dataDir, "store"), backupDir = path.join(dataDir, "backups"), configFile = path.join(dataDir, "config.json");
  fs.mkdirSync(storeDir, { recursive: true });

  // ---- access codes (created on first start; edit config.json to choose your own) ----
  let config = {};
  try { config = JSON.parse(fs.readFileSync(configFile, "utf8")); } catch (e) { config = {}; }
  let changed = false;
  if (process.env.EDITOR_CODE) config.editorCode = process.env.EDITOR_CODE;
  if (process.env.VIEWER_CODE) config.viewerCode = process.env.VIEWER_CODE;
  if (!config.editorCode) { config.editorCode = makeCode(); changed = true; }
  if (!config.viewerCode) { config.viewerCode = makeCode(); changed = true; }
  // departments: each looks after its own lists and can change nothing else (codes are created on first start)
  const DEFAULT_DEPTS = [
    { id: "research", name: "Research office", keys: ["publications", "facultyEvents"], note: "Publications and faculty activities" },
    { id: "placement", name: "Placement cell", keys: ["placements", "placementReports"], note: "Company visits and placement reports" },
    { id: "student", name: "Student affairs", keys: ["studentAchievements"], note: "Student achievements" },
    { id: "alumni", name: "Alumni relations committee", keys: ["alumni"], note: "Alumni activities" },
    { id: "mdp", name: "Executive education (MDPs)", keys: ["mdps"], note: "Management development programmes" },
  ];
  if (!Array.isArray(config.departments)) { config.departments = []; changed = true; }
  for (const d of DEFAULT_DEPTS) { if (!config.departments.find((x) => x.id === d.id)) { config.departments.push({ ...d, code: makeCode() }); changed = true; } }
  if (!config.tokenSecret) { config.tokenSecret = crypto.randomBytes(32).toString("hex"); changed = true; }
  if (options.port && !config.port) { config.port = options.port; changed = true; }
  if (changed) fs.writeFileSync(configFile, JSON.stringify(config, null, 2));
  // an explicit port wins (0 = let the system pick a free one); otherwise the saved one; otherwise 8787
  const port = options.port !== undefined ? options.port : (config.port || 8787);
  let actualPort = port;

  function roleOf(req) {
    const h = req.headers["authorization"] || "";
    const m = /^Bearer\s+(.+)$/i.exec(h);
    if (!m) return null;
    const code = normCode(m[1]);
    if (code && safeEqual(code, normCode(config.editorCode))) return "editor";
    if (code && safeEqual(code, normCode(config.viewerCode))) return "viewer";
    if (code) for (const d of config.departments || []) if (d.code && safeEqual(code, normCode(d.code))) return "dept:" + d.id;
    return null;
  }

  // ---- slowing down guessing: 8 wrong codes from one address in a minute, then a minute's pause ----
  const fails = new Map();
  function throttled(ip) { const f = fails.get(ip); return !!f && f.n >= 8 && Date.now() - f.t < 60000; }
  function noteFail(ip) { const f = fails.get(ip); if (!f || Date.now() - f.t > 60000) fails.set(ip, { n: 1, t: Date.now() }); else { f.n++; f.t = Date.now(); } }

  // ---- documents on disk ----
  const locks = new Map();
  function withLock(key, fn) {
    const prev = locks.get(key) || Promise.resolve();
    const next = prev.then(fn, fn);
    locks.set(key, next.catch(() => {}));
    return next;
  }
  const fileFor = (parts) => path.join(storeDir, ...parts.slice(0, -1).map(enc), enc(parts[parts.length - 1]) + ".json");
  let backupDone = "";
  function dailyBackup() {
    const d = new Date(), p2 = (n) => String(n).padStart(2, "0");
    const day = d.getFullYear() + "-" + p2(d.getMonth() + 1) + "-" + p2(d.getDate());   // the computer's own calendar day
    if (backupDone === day) return;
    backupDone = day;
    try {
      const target = path.join(backupDir, day);
      if (!fs.existsSync(target) && fs.existsSync(storeDir) && fs.readdirSync(storeDir).length) { copyDir(storeDir, target); log("backup written: backups/" + day); }
      const days = fs.existsSync(backupDir) ? fs.readdirSync(backupDir).filter((d) => /^\d{4}-\d\d-\d\d$/.test(d)).sort() : [];
      for (const d of days.slice(0, Math.max(0, days.length - KEEP_BACKUP_DAYS))) fs.rmSync(path.join(backupDir, d), { recursive: true, force: true });
    } catch (e) { log("backup problem: " + e.message); }
  }
  async function readDoc(parts) {
    try { return JSON.parse(await fs.promises.readFile(fileFor(parts), "utf8")); } catch (e) { if (e.code === "ENOENT") return undefined; throw e; }
  }
  async function writeDoc(parts, body) {
    dailyBackup();                                         // snapshot BEFORE the first change of the day
    const file = fileFor(parts);
    await fs.promises.mkdir(path.dirname(file), { recursive: true });
    const tmp = file + ".tmp-" + crypto.randomBytes(4).toString("hex");
    await fs.promises.writeFile(tmp, JSON.stringify(body));
    await fs.promises.rename(tmp, file);                   // atomic: a reader never sees half a document
  }
  async function deleteDoc(parts) {
    dailyBackup();
    try { await fs.promises.unlink(fileFor(parts)); } catch (e) { if (e.code !== "ENOENT") throw e; }
  }
  async function listCollection(parts, limit) {
    const dir = path.join(storeDir, ...parts.map(enc));
    let names = [];
    try { names = await fs.promises.readdir(dir); } catch (e) { if (e.code !== "ENOENT") throw e; }
    names = names.filter((n) => n.endsWith(".json")).map((n) => dec(n.slice(0, -5))).sort().slice(0, limit);
    const docs = [];
    for (const id of names) { const data = await readDoc([...parts, id]); if (data !== undefined) docs.push({ id, data }); }
    return docs;
  }


  // ---- faculty access: each faculty member signs in at /faculty with their name and a personal PIN from the program office ----
  const facFile = path.join(dataDir, "faculty-access.json");
  let facAccess = {};                       // name -> { salt, hash, issued }
  try { facAccess = JSON.parse(fs.readFileSync(facFile, "utf8")); } catch (e) { facAccess = {}; }
  const saveFac = () => { const tmp = facFile + ".tmp"; fs.writeFileSync(tmp, JSON.stringify(facAccess, null, 2)); fs.renameSync(tmp, facFile); };
  const pinHash = (pin, salt) => crypto.scryptSync(String(pin), salt, 32).toString("hex");
  const makePin = () => String(crypto.randomInt(0, 1000000)).padStart(6, "0");
  const TOKEN_DAYS = 30;
  function signToken(name) {
    const exp = Date.now() + TOKEN_DAYS * 86400000;
    const body = Buffer.from(JSON.stringify({ n: name, e: exp, g: (facAccess[name] && facAccess[name].issued) || "" })).toString("base64url");
    const sig = crypto.createHmac("sha256", config.tokenSecret).update(body).digest("base64url");
    return "fac." + body + "." + sig;
  }
  function facFromReq(req) {
    const m = /^Bearer\s+fac\.([\w-]+)\.([\w-]+)$/.exec(req.headers["authorization"] || "");
    if (!m) return null;
    const sig = crypto.createHmac("sha256", config.tokenSecret).update(m[1]).digest("base64url");
    if (!safeEqual(sig, m[2])) return null;
    try {
      const t = JSON.parse(Buffer.from(m[1], "base64url").toString("utf8"));
      const acc = facAccess[t.n];
      if (!acc || t.e < Date.now() || t.g !== acc.issued) return null;        // revoked or PIN re-issued => old sessions end
      return t.n;
    } catch (e) { return null; }
  }

  // ---- optional ERP sign-in: the faculty member types their ERP email + password; the server checks them against the ERP's own
  //      login endpoint and throws the password away. Which ERP / endpoint is set in config.json ("erp") or env ERP_LOGIN_URL.
  //      An email list (Name, email) maps a verified ERP email to the faculty member's name in the scheduler.
  const erpCfg = () => {
    const c = config.erp || {};
    const url = process.env.ERP_LOGIN_URL || c.url;
    if (!url) return null;
    return { url, method: (c.method || "POST").toUpperCase(), type: c.type || "form", emailField: c.emailField || "email", passwordField: c.passwordField || "password",
      extra: c.extraFields || {}, okStatus: c.successStatus || [200, 302], bodyIncludes: c.successBodyIncludes || "", bodyExcludes: c.failureBodyIncludes || "", redirectIncludes: c.successRedirectIncludes || "", timeoutMs: c.timeoutMs || 10000 };
  };
  const emailFile = path.join(dataDir, "faculty-emails.json");
  let emailMap = {};                        // lower-case email -> faculty name
  try { emailMap = JSON.parse(fs.readFileSync(emailFile, "utf8")); } catch (e) { emailMap = {}; }
  const saveEmails = () => { const tmp = emailFile + ".tmp"; fs.writeFileSync(tmp, JSON.stringify(emailMap, null, 2)); fs.renameSync(tmp, emailFile); };
  async function verifyErp(email, password) {
    const c = erpCfg(); if (!c) return false;
    const fields = { ...c.extra, [c.emailField]: email, [c.passwordField]: password };
    const init = { method: c.method, redirect: "manual", signal: AbortSignal.timeout(c.timeoutMs), headers: {} };
    let target = c.url;
    if (c.method === "GET") { const u = new URL(c.url); for (const [k, v] of Object.entries(fields)) u.searchParams.set(k, v); target = u.toString(); }
    else if (c.type === "json") { init.headers["Content-Type"] = "application/json"; init.body = JSON.stringify(fields); }
    else { init.headers["Content-Type"] = "application/x-www-form-urlencoded"; init.body = new URLSearchParams(fields).toString(); }
    const r = await fetch(target, init);
    const body = await r.text().catch(() => "");
    if (!c.okStatus.includes(r.status)) return false;
    if (c.redirectIncludes && !String(r.headers.get("location") || "").includes(c.redirectIncludes)) return false;
    if (c.bodyIncludes && !body.includes(c.bodyIncludes)) return false;
    if (c.bodyExcludes && body.includes(c.bodyExcludes)) return false;
    return true;
  }

  // ---- one-time password (OTP) sign-in: the faculty member types their mobile number, gets a 6-digit code by SMS ----
  //   config.json  "sms": { "provider": "console" }  -> demo mode: the code is printed in the server window (and shown on the page)
  //                "sms": { "provider": "http", "url": "...", "method": "POST", "headers": {...}, "body": "{...{phone}...{message}...}", "contentType": "application/json" }
  //                       -> any SMS gateway with an HTTP API (MSG91, Fast2SMS, Twilio ...): {phone} = 10-digit number, {phone91} = 91XXXXXXXXXX, {message}, {otp}
  const smsCfg = () => {
    let c = config.sms || {};
    if (process.env.SMS_CONFIG) { try { c = JSON.parse(process.env.SMS_CONFIG); } catch (e) { /* ignore bad JSON */ } }
    const out = { provider: c.provider || "console", ...c };
    // On a public (HTTPS-proxied) address never put the code on the sign-in page unless DEMO_OTP=1 is set on purpose:
    // anyone could otherwise sign in as any faculty member whose number they know.
    if (out.provider === "console" && trustProxy && process.env.DEMO_OTP !== "1") out.showOnPage = false;
    return out;
  };
  const phoneFile = path.join(dataDir, "faculty-phones.json");
  let phoneMap = {};                        // 10-digit mobile -> faculty name
  try { phoneMap = JSON.parse(fs.readFileSync(phoneFile, "utf8")); } catch (e) { phoneMap = {}; }
  const savePhones = () => { const tmp = phoneFile + ".tmp"; fs.writeFileSync(tmp, JSON.stringify(phoneMap, null, 2)); fs.renameSync(tmp, phoneFile); };
  const normPhone = (p) => { const d = String(p || "").replace(/\D/g, ""); return d.length >= 10 ? d.slice(-10) : ""; };
  const otpStore = new Map();               // phone -> { hash, salt, exp, tries, sentAt, sends:[times] }
  async function sendSms(phone, otp) {
    const c = smsCfg();
    const message = (c.template || "{otp} is your IMT Ghaziabad faculty portal code. It is valid for 5 minutes. Do not share it.").replace("{otp}", otp);
    if (c.provider === "console") { log(`OTP for ${phone.slice(0, 2)}XXXXXX${phone.slice(-2)} (${phoneMap[phone]}): ${otp}   [demo mode - no SMS sent]`); return { demo: true }; }
    const fill = (t) => String(t).replace(/\{phone91\}/g, "91" + phone).replace(/\{phone\}/g, phone).replace(/\{message\}/g, message).replace(/\{otp\}/g, otp);
    const init = { method: (c.method || "POST").toUpperCase(), headers: Object.fromEntries(Object.entries(c.headers || {}).map(([k, x]) => [k, fill(x)])), signal: AbortSignal.timeout(10000) };
    let target = fill(c.url || "");
    if (init.method !== "GET" && c.body) { init.body = fill(c.body); init.headers["Content-Type"] = init.headers["Content-Type"] || c.contentType || "application/json"; }
    const r = await fetch(target, init);
    if (!r.ok) throw new Error("SMS gateway answered " + r.status);
    return {};
  }
  const nameFails = new Map();              // per-name lock: 10 wrong PINs => 15 minutes
  const normName = (t) => String(t || "").toLowerCase().replace(/[^a-z0-9]/g, "");
  const namesOf = (t) => String(t || "").split(" / ").map((x) => x.trim()).filter(Boolean);

  // the live schedule, read from the same documents the scheduler writes (cached for a few seconds)
  let liveCache = { t: 0, v: null };
  async function liveData() {
    if (liveCache.v && Date.now() - liveCache.t < 8000) return liveCache.v;
    const meta = await readDoc(["sched", "meta"]);
    if (!meta) return null;
    const sessions = [], changes = [];
    for (const d of await listCollection(["sched_sessions"], 1000)) sessions.push(...((d.data && d.data.items) || []));
    for (const d of await listCollection(["sched_changes"], 1000)) changes.push(...((d.data && d.data.items) || []));
    const rest = { ...(meta.rest || {}) };
    for (const d of await listCollection(["sched_content"], 1000)) { const k = d.data && d.data.k; if (k) rest[k] = (rest[k] || []).concat((d.data.items) || []); }   // chunks come back in name order
    const v = { rest, savedAt: meta.savedAt || "", sessions, changes };
    liveCache = { t: Date.now(), v };
    return v;
  }
  function facultyView(name, live) {
    const me = normName(name);
    const mine = (f) => namesOf(f).some((n) => normName(n) === me);
    const lite = (s) => ({ id: s.id, program: s.program, date: s.date, slot: s.slot, room: s.room || "", code: s.code, subject: s.subject, section: s.section, sessionNum: s.sessionNum || "", faculty: s.faculty });
    const sessions = live.sessions.filter((s) => mine(s.faculty)).map(lite).sort((a, b) => (a.date + a.slot).localeCompare(b.date + b.slot));
    const myPrograms = new Set(sessions.map((s) => s.program));
    const cutoff = new Date(Date.now() - 21 * 86400000).toISOString();
    const changes = live.changes.filter((c) => (c.ts || "") >= cutoff && ((c.before && mine(c.before.faculty)) || (c.after && mine(c.after.faculty)) || (c.beforeFull && mine(c.beforeFull.faculty))))
      .map((c) => ({ id: c.id, ts: c.ts, type: c.type, reason: c.reason, program: c.program, code: c.code, subject: c.subject, section: c.section, sessionNum: c.sessionNum, sessionId: c.sessionId,
        before: c.before ? { date: c.before.date, slot: c.before.slot, room: c.before.room, faculty: c.before.faculty } : null, after: c.after ? { date: c.after.date, slot: c.after.slot, room: c.after.room, faculty: c.after.faculty } : null }));
    const events = (live.rest.events || []).filter((e) => {
      const a = e.audience || { type: "all" };
      if (a.type === "all") return true;
      if (a.type === "faculty") return (a.names || []).some((n) => normName(n) === me);
      if (a.type === "program") return (a.programs || []).some((p) => myPrograms.has(p));
      return false;
    }).map((e) => ({ id: e.id, kind: e.kind, title: e.title, date: e.date, endDate: e.endDate || "", start: e.start || "", end: e.end || "", venue: e.venue || "", notes: e.notes || "", audience: (e.audience && e.audience.type) || "all", updatedAt: e.updatedAt || "" }))
      .sort((a, b) => (a.date + a.start).localeCompare(b.date + b.start));
    const cl = (x, n) => String(x == null ? "" : x).slice(0, n || 400);
    const pick = (list, keys) => (Array.isArray(list) ? list : []).slice(0, 1000).map((r) => { const o = { id: cl(r.id, 40), updatedAt: cl(r.updatedAt, 40) }; for (const k of keys) o[k] = cl(r[k], (k === "notes" || k === "presence" || k === "attendance" || k === "industryNote") ? 3000 : 600); return o; });
    const FIELDS = {
      placements: ["company", "date", "stage", "start", "end", "venue", "roles", "programs", "notes"],
      placementReports: ["batch", "kind", "programme", "asOf", "total", "eligible", "ppo", "offers", "placed", "pct", "avg", "median", "highest"],
      mdps: ["title", "kind", "client", "startDate", "endDate", "mode", "status", "venue", "coordinator", "enrollments", "duration", "fee", "link", "notes"],
      publications: ["title", "authors", "kind", "year", "date", "venue", "link", "notes", "industryNote"],
      facultyEvents: ["title", "faculty", "kind", "scope", "startDate", "endDate", "event", "organiser", "venue", "notes"],
      studentAchievements: ["title", "org", "entry", "result", "students", "ppi", "period", "notes"],
      alumni: ["title", "kind", "date", "venue", "attendance", "presence", "notes"],
    };
    const content = {};
    for (const [key, keys] of Object.entries(FIELDS)) content[key] = pick(live.rest[key], keys);
    return { name, now: new Date().toISOString(), savedAt: live.savedAt, programs: live.rest.programs || [], sessions, changes, events, content };
  }

  // ---- HTTP ----
  const send = (res, status, obj, extra) => {
    const body = Buffer.from(JSON.stringify(obj));
    res.writeHead(status, Object.assign({ "Content-Type": "application/json; charset=utf-8", "Content-Length": body.length, "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff" }, extra || {}));
    res.end(body);
  };
  function readBody(req) {
    // too big: answer 413 properly (keep draining a little so the client can read the answer), but never take more than 5 MB
    return new Promise((resolve, reject) => {
      const chunks = []; let n = 0, rejected = false;
      req.on("data", (c) => {
        n += c.length;
        if (n > 5 * 1024 * 1024) { req.destroy(); return; }
        if (n > MAX_BODY_BYTES) { if (!rejected) { rejected = true; reject(Object.assign(new Error("too large"), { status: 413 })); } return; }
        chunks.push(c);
      });
      req.on("end", () => { if (!rejected) resolve(Buffer.concat(chunks).toString("utf8")); });
      req.on("error", (e) => { if (!rejected) reject(e); });
    });
  }
  // On a public address the staff page (which carries the whole schedule and the student rosters inside it) is not handed out
  // to the world: visitors get a small sign-in page and receive the real page only after a valid access code.
  let relevanceHits = [];
  const protectStaff = process.env.PROTECT_STAFF_PAGE !== "0";
  const GATE_HTML = `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="robots" content="noindex"><title>IMT Scheduler</title>
<style>body{margin:0;min-height:100vh;display:flex;align-items:center;justify-content:center;background:#0c1220;font-family:system-ui,Segoe UI,sans-serif;color:#e8edf6}.c{width:calc(100% - 32px);max-width:380px;background:#151d2e;border:1px solid #243049;border-radius:20px;padding:28px}h1{font-size:20px;margin:0 0 6px}p{color:#93a0b8;font-size:14px;margin:0 0 16px}input{width:100%;box-sizing:border-box;padding:13px 14px;border-radius:12px;border:1px solid #2e3c5a;background:#0c1220;color:#fff;font-size:16px;letter-spacing:1px}button{margin-top:12px;width:100%;padding:13px;border:0;border-radius:12px;background:#d4a52a;color:#08304c;font-weight:800;font-size:15px;cursor:pointer}#m{color:#ff9b9b;font-size:13px;min-height:18px;margin-top:10px}</style></head><body><div class="c"><h1>IMT Scheduler</h1><p>Enter your access code. Faculty should use the faculty page instead.</p><input id="k" autocomplete="off" autocapitalize="characters" placeholder="XXXX-XXXX-XXXX"><button id="b">Open</button><div id="m"></div></div>
<script>(function(){var K="imt_scheduler_access_code",m=document.getElementById("m"),i=document.getElementById("k");function go(code){m.textContent="";return fetch("/api/staff-app",{headers:{Authorization:"Bearer "+code},cache:"no-store"}).then(function(r){if(r.status===200)return r.text().then(function(t){try{localStorage.setItem(K,code)}catch(e){}document.open();document.write(t);document.close();});m.textContent=r.status===429?"Too many tries. Wait a minute.":"That code isn\u2019t right.";try{localStorage.removeItem(K)}catch(e){}}).catch(function(){m.textContent="Cannot reach the server."});}
document.getElementById("b").onclick=function(){go(i.value.trim())};i.onkeydown=function(e){if(e.key==="Enter")go(i.value.trim())};var s="";try{s=localStorage.getItem(K)||""}catch(e){}if(s)go(s);})();</script></body></html>`;
  function serveStatic(req, res, pathname) {
    if (!publicDir) { res.writeHead(404); return res.end("No page configured"); }
    let rel = decodeURIComponent(pathname);
    if (rel.endsWith("/")) rel += "index.html";
    if (protectStaff && rel === "/index-dept.html") { res.writeHead(404); return res.end("Not found"); }
    if (protectStaff && (rel === "/index.html" || rel === "/")) {
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store", "X-Frame-Options": "DENY", "X-Content-Type-Options": "nosniff" });
      return res.end(req.method === "HEAD" ? undefined : GATE_HTML);
    }
    const file = path.normalize(path.join(publicDir, rel));
    if (file !== publicDir && !file.startsWith(publicDir + path.sep)) { res.writeHead(403); return res.end("Forbidden"); }
    fs.readFile(file, (err, buf) => {
      if (err) { res.writeHead(404, { "Content-Type": "text/plain" }); return res.end("Not found"); }
      res.writeHead(200, { "Content-Type": MIME[path.extname(file).toLowerCase()] || "application/octet-stream", "Content-Length": buf.length, "Cache-Control": "no-cache", "X-Content-Type-Options": "nosniff", "X-Frame-Options": "DENY", "Referrer-Policy": "no-referrer", ...(trustProxy ? { "Strict-Transport-Security": "max-age=31536000" } : {}) });
      res.end(req.method === "HEAD" ? undefined : buf);
    });
  }
  async function handle(req, res) {
    const url = new URL(req.url, "http://x");
    const ip = (trustProxy && String(req.headers["x-forwarded-for"] || "").split(",")[0].trim()) || req.socket.remoteAddress || "?";
    if (!url.pathname.startsWith("/api/")) {
      if (req.method !== "GET" && req.method !== "HEAD") { res.writeHead(405); return res.end(); }
      if (url.pathname === "/faculty") { res.writeHead(302, { Location: "/faculty/" }); return res.end(); }
      return serveStatic(req, res, url.pathname);
    }

    // ---- faculty-facing API (own sign-in: name + PIN; never exposes the rest of the schedule) ----
    if (url.pathname.startsWith("/api/faculty/")) {
      try {
        if (url.pathname === "/api/faculty/config" && req.method === "GET") return send(res, 200, { otp: true, demo: smsCfg().provider === "console", erp: !!erpCfg(), pin: true });
        if (url.pathname === "/api/faculty/otp/request" && req.method === "POST") {
          if (throttled(ip)) return send(res, 429, { error: "too_many_attempts" }, { "Retry-After": "60" });
          let b; try { b = JSON.parse(await readBody(req)); } catch (e) { return send(res, 400, { error: "bad_json" }); }
          const phone = normPhone(b && b.phone);
          if (!phone) return send(res, 400, { error: "bad_phone" });
          const now = Date.now(), cur = otpStore.get(phone) || { sends: [] };
          cur.sends = cur.sends.filter((t) => now - t < 3600000);
          if (cur.sends.length && now - cur.sends[cur.sends.length - 1] < 30000) return send(res, 429, { error: "wait", resendIn: Math.ceil((30000 - (now - cur.sends[cur.sends.length - 1])) / 1000) });
          if (cur.sends.length >= 5) return send(res, 429, { error: "hourly_limit" });
          noteFail(ip);                                              // every request counts toward the per-address limit, so numbers cannot be probed in bulk
          cur.sends.push(now);
          const out = { sent: true, resendIn: 30 };
          if (phoneMap[phone]) {                                     // unknown numbers get the same answer, nothing is sent
            const otp = String(crypto.randomInt(0, 1000000)).padStart(6, "0"), salt = crypto.randomBytes(8).toString("hex");
            cur.hash = pinHash(otp, salt); cur.salt = salt; cur.exp = now + 5 * 60000; cur.tries = 0;
            try { const r = await sendSms(phone, otp); if (r.demo && smsCfg().showOnPage !== false) out.demoOtp = otp; }
            catch (e) { log("SMS failed: " + e.message); otpStore.delete(phone); return send(res, 502, { error: "sms_failed" }); }
          }
          otpStore.set(phone, cur);
          return send(res, 200, out);
        }
        if (url.pathname === "/api/faculty/otp/verify" && req.method === "POST") {
          if (throttled(ip)) return send(res, 429, { error: "too_many_attempts" }, { "Retry-After": "60" });
          let b; try { b = JSON.parse(await readBody(req)); } catch (e) { return send(res, 400, { error: "bad_json" }); }
          const phone = normPhone(b && b.phone), code = String((b && b.code) || "").replace(/\D/g, "");
          const cur = otpStore.get(phone);
          if (!cur || !cur.hash || Date.now() > cur.exp || cur.tries >= 5) { noteFail(ip); return send(res, 401, { error: "expired" }); }
          cur.tries++;
          if (!safeEqual(pinHash(code, cur.salt), cur.hash)) { noteFail(ip); return send(res, 401, { error: "wrong_code", left: 5 - cur.tries }); }
          cur.hash = null;
          const who = phoneMap[phone];
          if (!who) return send(res, 401, { error: "expired" });
          if (!facAccess[who]) { facAccess[who] = { salt: "", hash: "", issued: new Date().toISOString(), erpOnly: true }; saveFac(); }
          return send(res, 200, { token: signToken(who), name: who });
        }

        if (url.pathname === "/api/faculty/names" && req.method === "GET") return send(res, 200, { names: Object.keys(facAccess).filter((n) => !facAccess[n].erpOnly).sort() });
        if (url.pathname === "/api/faculty/login" && req.method === "POST") {
          if (throttled(ip)) return send(res, 429, { error: "too_many_attempts" }, { "Retry-After": "60" });
          let b; try { b = JSON.parse(await readBody(req)); } catch (e) { return send(res, 400, { error: "bad_json" }); }
          if (b && b.email !== undefined) {                                   // ---- ERP sign-in ----
            if (!erpCfg()) return send(res, 400, { error: "erp_not_configured" });
            const email = String(b.email || "").trim().toLowerCase(), password = String(b.password || "");
            if (!email || !password || email.length > 200 || password.length > 200) return send(res, 400, { error: "missing" });
            const ef = nameFails.get("@" + email);
            if (ef && ef.n >= 10 && Date.now() - ef.t < 15 * 60000) return send(res, 429, { error: "locked" });
            let ok = false;
            try { ok = await verifyErp(email, password); } catch (e) { log("ERP check failed: " + e.message); return send(res, 502, { error: "erp_unreachable" }); }
            if (!ok) { noteFail(ip); nameFails.set("@" + email, { n: ((ef && Date.now() - ef.t < 15 * 60000 ? ef.n : 0) + 1), t: Date.now() }); return send(res, 401, { error: "wrong_login" }); }
            nameFails.delete("@" + email);
            const who = emailMap[email];
            if (!who) return send(res, 403, { error: "not_listed" });          // valid ERP login, but not linked to a faculty member yet
            if (!facAccess[who]) { facAccess[who] = { salt: "", hash: "", issued: new Date().toISOString(), erpOnly: true }; saveFac(); }
            return send(res, 200, { token: signToken(who), name: who });
          }
          const name = String((b && b.name) || ""), pin = String((b && b.pin) || "").replace(/\D/g, "");
          const acc = facAccess[name];
          const nf = nameFails.get(name);
          if (nf && nf.n >= 10 && Date.now() - nf.t < 15 * 60000) return send(res, 429, { error: "locked" });
          if (!acc || acc.erpOnly || !safeEqual(pinHash(pin, acc.salt), acc.hash)) { noteFail(ip); nameFails.set(name, { n: ((nf && Date.now() - nf.t < 15 * 60000 ? nf.n : 0) + 1), t: Date.now() }); return send(res, 401, { error: "wrong_pin" }); }
          nameFails.delete(name);
          return send(res, 200, { token: signToken(name), name });
        }
        if (url.pathname === "/api/faculty/me" && req.method === "GET") {
          const who = facFromReq(req);
          if (!who) return send(res, 401, { error: "unauthorized" });
          const live = await liveData();
          if (!live) return send(res, 200, { name: who, now: new Date().toISOString(), savedAt: "", programs: [], sessions: [], changes: [], events: [], empty: true });
          return send(res, 200, facultyView(who, live));
        }
        return send(res, 404, { error: "not_found" });
      } catch (e) { log("ERROR faculty api: " + e.message); return send(res, 500, { error: "server_error" }); }
    }
    if (url.pathname === "/api/ping") return send(res, 200, { ok: true, app: "imt-scheduler", version: VERSION });
    if (throttled(ip)) return send(res, 429, { error: "too_many_attempts" }, { "Retry-After": "60" });
    const role = roleOf(req);
    if (!role) { noteFail(ip); return send(res, 401, { error: "unauthorized" }); }
    const dept = role.startsWith("dept:") ? (config.departments || []).find((d) => "dept:" + d.id === role) : null;
    if (url.pathname === "/api/whoami") return send(res, 200, dept ? { role: "dept", dept: { id: dept.id, name: dept.name, keys: dept.keys } } : { role });
    if (url.pathname === "/api/relevance" && req.method === "POST") {
      // "Industry relevance" note for a publication, written by Claude from the title / abstract the office supplied
      if (!(role === "editor" || (dept && dept.keys.includes("publications")))) return send(res, 403, { error: "not_allowed" });
      const key = process.env.ANTHROPIC_API_KEY || (config.ai && config.ai.apiKey) || "";
      if (!key) return send(res, 503, { error: "no_key" });
      let b; try { b = JSON.parse(await readBody(req)); } catch (e) { return send(res, 400, { error: "bad_json" }); }
      const t = (x, n) => String(x == null ? "" : x).slice(0, n);
      const title = t(b.title, 400).trim(); if (!title) return send(res, 400, { error: "need_title" });
      const abstract = t(b.abstract, 6000).trim();
      const now = Date.now(); relevanceHits = relevanceHits.filter((x) => now - x < 3600000);
      if (relevanceHits.length >= 60) return send(res, 429, { error: "slow_down" });
      relevanceHits.push(now);
      const prompt = `Publication from IMT Ghaziabad faculty.\nTitle: ${title}\nAuthors: ${t(b.authors, 300)}\nType: ${t(b.kind, 60)}\nPublished in: ${t(b.venue, 200)} ${t(b.year, 10)}\n` + (abstract ? `Abstract:\n${abstract}` : "Abstract: (not supplied - work from the title only and say that the note is based on the title)");
      const body = JSON.stringify({
        model: process.env.RELEVANCE_MODEL || "claude-sonnet-5-5", max_tokens: 700,
        system: "You write a short 'Industry relevance' note (110-160 words, plain prose, no headings, no bullet points) for a business school's faculty portal. Explain (1) which present-day business or industry problem the research speaks to, (2) how managers, firms or policymakers could use it, and (3) in which sectors or functions it is most relevant. Use only what the title and abstract support: do not invent findings, numbers, data, sample sizes or named companies, and use measured wording such as 'can help' or 'suggests' where the evidence is not stated. If only a title is given, keep the note shorter and hedged. Write in British English for a general business audience.",
        messages: [{ role: "user", content: prompt }],
      });
      const out = await new Promise((resolve) => {
        const base = new URL(process.env.ANTHROPIC_BASE_URL || "https://api.anthropic.com");
        const lib = base.protocol === "http:" ? http : https;
        const rq = lib.request({ hostname: base.hostname, port: base.port || undefined, path: "/v1/messages", method: "POST", timeout: 45000,
          headers: { "content-type": "application/json", "x-api-key": key, "anthropic-version": "2023-06-01", "content-length": Buffer.byteLength(body) } }, (rs) => {
          let d = ""; rs.on("data", (c) => (d += c)); rs.on("end", () => { try { resolve({ status: rs.statusCode, json: JSON.parse(d) }); } catch (e) { resolve({ status: rs.statusCode, json: null }); } });
        });
        rq.on("timeout", () => { rq.destroy(); resolve({ status: 0, json: null }); }); rq.on("error", () => resolve({ status: 0, json: null }));
        rq.end(body);
      });
      const text = out.json && Array.isArray(out.json.content) ? out.json.content.filter((c) => c.type === "text").map((c) => c.text).join("\n").trim() : "";
      if (out.status !== 200 || !text) { log("relevance note failed, status " + out.status); return send(res, 502, { error: "ai_failed" }); }
      return send(res, 200, { note: text, basedOn: abstract ? "abstract" : "title" });
    }
    if (url.pathname === "/api/staff-app") {
      return fs.readFile(path.join(publicDir, dept ? "index-dept.html" : "index.html"), (err, buf) => {
        if (err) return send(res, 404, { error: "no_page" });
        res.writeHead(200, { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store", "X-Frame-Options": "DENY" }); res.end(buf);
      });
    }
    if (url.pathname === "/api/departments") {
      if (role !== "editor") return send(res, 403, { error: "editor_only" });
      if (req.method === "GET") return send(res, 200, { departments: (config.departments || []).map((d) => ({ id: d.id, name: d.name, note: d.note, keys: d.keys, code: d.code })) });
      if (req.method === "POST") {
        let b; try { b = JSON.parse(await readBody(req)); } catch (e) { return send(res, 400, { error: "bad_json" }); }
        const d = (config.departments || []).find((x) => x.id === b.id);
        if (!d || b.action !== "newcode") return send(res, 400, { error: "bad_action" });
        d.code = makeCode(); fs.writeFileSync(configFile, JSON.stringify(config, null, 2)); log("new code for department " + d.id);
        return send(res, 200, { ok: true, code: d.code });
      }
      return send(res, 405, { error: "method" });
    }
    // a department may read the lists, but never the student roster or the session grid
    if (dept && req.method === "GET" && url.pathname === "/api/collection") {
      const pp = validatePath(url.searchParams.get("path"), false);
      if (pp && /^sched_(sessions|students|changes)$/.test(pp[0])) return send(res, 200, { docs: [] });
    }
    const p = url.searchParams.get("path");
    try {

      if (url.pathname === "/api/faculty-access") {
        if (role !== "editor") return send(res, 403, { error: "editor_only" });
        if (req.method === "GET") {
          const live = await readDoc(["sched", "meta"]);
          const all = ((live && live.rest && live.rest.faculty) || []).filter((n) => !/^(tba|tbd|to be|visiting|guest|-)/i.test(n));
          const names = [...new Set([...all, ...Object.keys(facAccess)])].sort();
          return send(res, 200, { erp: !!erpCfg(), sms: smsCfg().provider, phones: Object.entries(phoneMap).map(([phone, name]) => ({ phone, name })), emails: Object.entries(emailMap).map(([email, name]) => ({ email, name })), faculty: names.map((n) => ({ name: n, hasPin: !!(facAccess[n] && !facAccess[n].erpOnly), issued: (facAccess[n] && !facAccess[n].erpOnly && facAccess[n].issued) || null, email: Object.keys(emailMap).find((k) => emailMap[k] === n) || "" })) });
        }
        if (req.method === "POST") {
          let b; try { b = JSON.parse(await readBody(req)); } catch (e) { return send(res, 400, { error: "bad_json" }); }
          const names = Array.isArray(b && b.names) ? b.names.map(String).slice(0, 500) : [];
          if (b.action === "issue") {
            const out = [];
            for (const n of names) { const pin = makePin(), salt = crypto.randomBytes(8).toString("hex"); facAccess[n] = { salt, hash: pinHash(pin, salt), issued: new Date().toISOString() }; out.push({ name: n, pin }); }
            saveFac(); log("faculty PINs issued: " + out.length);
            return send(res, 200, { issued: out });
          }
          if (b.action === "phones") {                       // rows: [{ name, phone }]  -- replaces the whole list
            const rows = Array.isArray(b.rows) ? b.rows.slice(0, 2000) : [];
            const m = {};
            for (const r of rows) { const p = normPhone(r && r.phone), n = String(r && r.name || "").trim(); if (p && n) m[p] = n; }
            phoneMap = m; savePhones(); log("faculty phone list saved: " + Object.keys(m).length);
            return send(res, 200, { ok: true, count: Object.keys(m).length });
          }
          if (b.action === "emails") {                       // rows: [{ name, email }]  -- replaces the whole list
            const rows = Array.isArray(b.rows) ? b.rows.slice(0, 2000) : [];
            const m = {};
            for (const r of rows) { const e = String(r && r.email || "").trim().toLowerCase(), n = String(r && r.name || "").trim(); if (/^[^@\s]+@[^@\s]+$/.test(e) && n) m[e] = n; }
            emailMap = m; saveEmails(); log("faculty email list saved: " + Object.keys(m).length);
            return send(res, 200, { ok: true, count: Object.keys(m).length });
          }
          if (b.action === "revoke") { for (const n of names) delete facAccess[n]; saveFac(); log("faculty PINs revoked: " + names.length); return send(res, 200, { ok: true }); }
          return send(res, 400, { error: "bad_action" });
        }
        return send(res, 405, { error: "method" });
      }
      if (url.pathname === "/api/doc") {
        const parts = validatePath(p, true);
        if (!parts) return send(res, 400, { error: "bad_path" });
        if (req.method === "GET") { if (dept && /^sched_(sessions|students|changes)$/.test(parts[0])) return send(res, 403, { error: "outside_your_area" }); const data = await readDoc(parts); return send(res, 200, data === undefined ? { exists: false } : { exists: true, data }); }
        if (dept) {
          // may touch only the content chunks of its own lists; the shared settings document is left alone
          if (parts.join("/") === "sched/meta" && req.method === "PUT") { await readBody(req).catch(() => ""); return send(res, 200, { ok: true, ignored: true }); }
          const okId = parts.length === 2 && parts[0] === "sched_content" && dept.keys.some((k) => parts[1].startsWith(k + "_"));
          if (!okId) { if (req.method === "PUT") await readBody(req).catch(() => ""); log(req.method + " " + parts.join("/") + " ignored (outside " + dept.name + ")"); return send(res, 200, { ok: true, ignored: true }); }
          if (req.method === "PUT") {
            let b2; try { b2 = JSON.parse(await readBody(req)); } catch (e) { return send(res, 400, { error: "bad_json" }); }
            if (!b2 || !dept.keys.includes(b2.k) || !parts[1].startsWith(b2.k + "_")) return send(res, 200, { ok: true, ignored: true });
            if (Buffer.byteLength(JSON.stringify(b2)) > MAX_DOC_BYTES) return send(res, 413, { error: "too_large" });
            await withLock(parts.join("/"), () => writeDoc(parts, b2)); log(`PUT ${parts.join("/")}  by ${dept.name}`);
            return send(res, 200, { ok: true });
          }
          if (req.method === "DELETE") { await withLock(parts.join("/"), () => deleteDoc(parts)); log(`DELETE ${parts.join("/")}  by ${dept.name}`); return send(res, 200, { ok: true }); }
          return send(res, 405, { error: "method" });
        }
        if (role !== "editor") return send(res, 403, { error: "read_only" });
        if (req.method === "PUT") {
          let body; try { body = JSON.parse(await readBody(req)); } catch (e) { if (e.status === 413) return send(res, 413, { error: "too_large" }, { Connection: "close" }); return send(res, 400, { error: "bad_json" }); }
          if (!body || typeof body !== "object" || Array.isArray(body)) return send(res, 400, { error: "body_must_be_object" });
          if (Buffer.byteLength(JSON.stringify(body)) > MAX_DOC_BYTES) return send(res, 413, { error: "too_large" });
          await withLock(parts.join("/"), () => writeDoc(parts, body));
          log(`PUT ${parts.join("/")}  (${(Buffer.byteLength(JSON.stringify(body)) / 1024).toFixed(0)} KB)`);
          return send(res, 200, { ok: true });
        }
        if (req.method === "DELETE") { await withLock(parts.join("/"), () => deleteDoc(parts)); log(`DELETE ${parts.join("/")}`); return send(res, 200, { ok: true }); }
        return send(res, 405, { error: "method" });
      }
      if (url.pathname === "/api/collection" && req.method === "GET") {
        const parts = validatePath(p, false);
        if (!parts) return send(res, 400, { error: "bad_path" });
        const limit = Math.min(1000, Math.max(1, parseInt(url.searchParams.get("limit") || "1000", 10) || 1000));
        return send(res, 200, { docs: await listCollection(parts, limit) });
      }
      return send(res, 404, { error: "not_found" });
    } catch (e) {
      log("ERROR " + req.method + " " + req.url + " : " + e.message);
      return send(res, 500, { error: "server_error" });
    }
  }

  const server = http.createServer((req, res) => { handle(req, res).catch((e) => { try { send(res, 500, { error: "server_error" }); } catch (x) {} log("ERROR " + e.message); }); });
  const lanAddresses = () => Object.values(os.networkInterfaces()).flat().filter((i) => i && i.family === "IPv4" && !i.internal).map((i) => i.address);
  return {
    config: () => ({ ...config }),
    dataDir, backupDir, get port() { return actualPort; },
    info: () => ({ port: actualPort, addresses: lanAddresses(), hostname: os.hostname(), editorCode: config.editorCode, viewerCode: config.viewerCode, departments: config.departments || [], dataDir, backupDir }),
    start: () => new Promise((resolve, reject) => { server.once("error", reject); server.listen(port, host, () => { server.removeListener("error", reject); actualPort = server.address().port; resolve(actualPort); }); }),
    stop: () => new Promise((resolve) => server.close(() => resolve())),
    _server: server,
  };
}
module.exports = { createServer, makeCode, VERSION };

if (require.main === module) {
  const arg = (name, dflt) => { const i = process.argv.indexOf("--" + name); return i > -1 && process.argv[i + 1] ? process.argv[i + 1] : dflt; };
  const here = __dirname;
  const s = createServer({ dataDir: arg("data", path.join(here, "data")), publicDir: arg("public", path.join(here, "public")), port: parseInt(arg("port", process.env.PORT || "0"), 10) || undefined });
  s.start().then((p) => {
    const i = s.info();
    console.log("\n  IMT Scheduler server is running\n  ------------------------------");
    console.log("  Open on this computer :  http://localhost:" + p);
    for (const a of i.addresses) console.log("  Others on the network :  http://" + a + ":" + p + "     (or http://" + i.hostname + ":" + p + ")");
    console.log("\n  Access codes (give the EDITOR code to program managers, the VIEWER code to the director):");
    console.log("     EDITOR code : " + i.editorCode + "     (can change the schedule)");
    console.log("     VIEWER code : " + i.viewerCode + "     (can only look)");
    console.log("\n  Department codes (each can update only its own lists):");
    for (const d of i.departments) console.log("     " + (d.name + "                              ").slice(0, 30) + d.code + "     (" + d.note + ")");
    console.log("\n  Data folder : " + i.dataDir + "\n  Keep this window open. Press Ctrl+C to stop.\n");
  }).catch((e) => { console.error(e.code === "EADDRINUSE" ? "\n  That port is already in use. Is the server already running? Try --port 8788\n" : e); process.exit(1); });
}
