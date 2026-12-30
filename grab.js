#!/usr/bin/env node
'use strict';
/*
 * 同济大学个人选课（第三轮先到先得 / 退课容量集中释放窗口）直连接口抢课脚本
 *
 * 用法:
 *   node grab.js capture    在浏览器控制台里打印取会话的代码
 *   node grab.js status     查看轮次 / 目标课程 / 当前容量（不提交）
 *   node grab.js run        按时间窗自动抢课（默认）
 *   node grab.js once       立即试一轮（用于测试，不等 9:00）
 *
 * 协议来源: 1.tongji.edu.cn 前端 bundle (app.js / chunk 9)
 *   POST /api/electionservice/student/getRounds?projectId=
 *   POST /api/electionservice/student/{roundId}/getDataBk
 *   POST /api/electionservice/student/getTeachClass4Limit?roundId=&courseCode=&studentId=&calendarId=&showCourseCode=
 *   POST /api/electionservice/student/{roundId}/electRes
 *   POST /api/electionservice/student/elect   body {ciphertext, checkCode}
 *   header: X-Token = localStorage.sessionid
 */
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { spawnSync } = require('child_process');
const http = require('http');

const BASE = 'https://1.tongji.edu.cn';
const CFG_PATH = process.env.TJ_CONFIG || path.join(__dirname, 'config.json');
const TZ = 8 * 3600 * 1000;

const sleep = ms => new Promise(r => setTimeout(r, ms));
const pad2 = n => String(n).padStart(2, '0');
const bj = (ms = Date.now()) => new Date(ms + TZ);
const bjStr = (ms = Date.now()) => {
  const d = bj(ms);
  return `${d.getUTCFullYear()}-${pad2(d.getUTCMonth() + 1)}-${pad2(d.getUTCDate())} ${pad2(d.getUTCHours())}:${pad2(d.getUTCMinutes())}:${pad2(d.getUTCSeconds())}`;
};
const ymdB = ms => { const d = bj(ms); return `${d.getUTCFullYear()}-${pad2(d.getUTCMonth() + 1)}-${pad2(d.getUTCDate())}`; };
const jitter = ms => Math.round(ms * (0.75 + Math.random() * 0.5));

function log(...a) {
  const line = `[${bjStr()}] ${a.join(' ')}`;
  console.log(line);
  try { fs.appendFileSync(path.join(__dirname, 'grab.log'), line + '\n'); } catch (_) {}
  UI.logs.push(line); if (UI.logs.length > 400) UI.logs.shift();
}

/* ---------------- 本地控制台 (GUI) ---------------- */
const UI = { phase: '启动中', round: null, targets: [], selected: [], logs: [], startedAt: Date.now() };

function uiSetRow(t, row) {
  if (!t.ui || !row) return;
  const u = t.ui;
  u.teachClassId = row.teachClassId || u.teachClassId;
  u.teachClassCode = row.newTeachClassCode || row.teachClassCode || u.teachClassCode;
  u.courseName = row.courseName || u.courseName;
  u.teacher = row.teacherNameAndCode || row.teacherName || u.teacher;
  u.cap = row.currentNumber + '/' + (row.maxNumber - (row.reserveNumber || 0));
  u.free = freeSeats(row);
}

function uiSyncSelected() {
  UI.selected = (selectedCourses || []).map(x => {
    const c = (x && x.course) || x || {};
    return { code: c.newCourseCode || c.courseCode || '', name: c.courseName || '', teacher: c.teacherNameAndCode || c.teacherName || '' };
  });
}

const UI_HTML = `<!doctype html>
<html lang="zh-CN"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>同济抢课控制台</title>
<style>
:root{color-scheme:dark}
body{margin:0;background:#0b1020;color:#e6edf7;font:14px/1.5 "Microsoft YaHei",system-ui,sans-serif}
.wrap{max-width:1180px;margin:0 auto;padding:18px}
h1{font-size:18px;margin:0 0 4px}
.sub{color:#8b98ad;font-size:12px}
.bar{display:flex;gap:12px;flex-wrap:wrap;align-items:center;margin:14px 0 6px}
.pill{padding:2px 10px;border-radius:999px;background:#1b2740;font-size:12px}
.pill.ok{background:#123d26;color:#5ee6a0}
.pill.bad{background:#4a1b21;color:#ff9aa5}
.pill.run{background:#3a2f12;color:#ffd479}
table{width:100%;border-collapse:collapse;margin-top:6px;background:#111a2e;border-radius:10px;overflow:hidden}
th,td{padding:9px 10px;border-bottom:1px solid #1c2942;text-align:left;vertical-align:top;font-size:13px}
th{background:#16213a;color:#9fb0c8;font-weight:600;font-size:12px}
.code{color:#7f8da3;font-size:11px}
.msg{color:#c7d2e2;font-size:12px}
pre#logs{background:#0a0f1c;border:1px solid #1c2942;border-radius:10px;padding:10px;height:230px;overflow:auto;font:12px/1.55 Consolas,ui-monospace,monospace;color:#9fb0c8;white-space:pre-wrap}
h2{font-size:14px;margin:20px 0 4px;color:#9fb0c8}
.sel{display:flex;flex-wrap:wrap;gap:6px}
.sel span{background:#13253f;border-radius:6px;padding:3px 8px;font-size:12px}
</style></head>
<body><div class="wrap">
<h1>同济抢课控制台 <span class="sub" id="clock"></span></h1>
<div class="sub" id="round">尚未取到轮次</div>
<div class="bar"><span class="pill" id="phase">…</span><span class="pill" id="summary">…</span><span class="pill" id="conn">连接中…</span></div>
<table><thead><tr><th>课程</th><th>教学班</th><th>教师</th><th>容量</th><th>余量</th><th>提交</th><th>状态</th><th>最近信息</th></tr></thead>
<tbody id="tbody"></tbody></table>
<h2>已选上的课</h2><div class="sel" id="sel"></div>
<h2>实时日志</h2><pre id="logs"></pre>
</div>
<script>
function esc(s){ return String(s==null?'':s).replace(/[&<>]/g,function(c){return {'&':'&amp;','<':'&lt;','>':'&gt;'}[c];}); }
function badge(s){ s=String(s||''); var c='pill';
  if(s.indexOf('成功')>=0||s.indexOf('已选上')>=0) c+=' ok';
  else if(s.indexOf('失败')>=0||s.indexOf('停止')>=0) c+=' bad';
  else c+=' run';
  return '<span class="'+c+'">'+esc(s)+'</span>';
}
function draw(s){
  document.getElementById('clock').textContent=s.tzNow;
  document.getElementById('phase').textContent='阶段: '+s.phase;
  var r=s.round;
  document.getElementById('round').textContent=r?('轮次 '+r.name+' (id='+r.id+', calendarId='+r.calendarId+')  '+r.begin+' ~ '+r.end):'尚未取到轮次（未开抢/还没到时间）';
  var h=''; var ts=s.targets||[];
  ts.forEach(function(t){ h+='<tr><td>'+esc(t.courseName||'')+'<br><span class="code">'+esc(t.courseCode)+'</span></td>'+
    '<td>'+esc(t.teachClassCode)+'<br><span class="code">id '+esc(t.teachClassId)+'</span></td>'+
    '<td>'+esc(t.teacher)+'</td><td>'+esc(t.cap)+'</td><td>'+esc(t.free)+'</td><td>'+esc(t.attempts)+'</td>'+
    '<td>'+badge(t.status)+'</td><td class="msg">'+esc(t.lastMsg)+'</td></tr>'; });
  document.getElementById('tbody').innerHTML=h||'<tr><td colspan="8">尚无目标（还在解析/等轮次）</td></tr>';
  var sel=(s.selected||[]).map(function(x){return '<span>'+esc(x.name)+'</span>';}).join('');
  document.getElementById('sel').innerHTML=sel||'<span>暂无</span>';
  var ok=0; ts.forEach(function(t){ if(String(t.status).indexOf('成功')>=0||String(t.status).indexOf('已选上')>=0) ok++; });
  document.getElementById('summary').textContent='已选上 '+ok+'/'+ts.length;
  var lg=document.getElementById('logs'); lg.textContent=(s.logs||[]).join('\\n'); lg.scrollTop=lg.scrollHeight;
}
async function pull(){
  try{
    var r=await fetch('/state',{cache:'no-store'}); var s=await r.json(); draw(s);
    var c=document.getElementById('conn'); c.textContent='● 已连接'; c.className='pill ok';
  }catch(e){ var c2=document.getElementById('conn'); c2.textContent='● 连接中断'; c2.className='pill bad'; }
}
setInterval(pull,700); pull();
</script></body></html>`;

function startUi() {
  if (UI.server) return;
  const port = Number(cfg.uiPort || 8765);
  const srv = http.createServer((req, res) => {
    const u = new URL(req.url, 'http://127.0.0.1');
    if (u.pathname === '/state') {
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
      res.end(JSON.stringify({ now: now(), tzNow: bjStr(now()), phase: UI.phase, round: UI.round, targets: UI.targets, selected: UI.selected, logs: UI.logs.slice(-200) }));
    } else if (u.pathname === '/' || u.pathname === '/index.html') {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(UI_HTML);
    } else { res.writeHead(404); res.end('not found'); }
  });
  srv.on('error', e => log('控制台启动失败: ' + e.message));
  srv.listen(port, '127.0.0.1', () => {
    UI.server = srv;
    log(`控制台已启动: http://127.0.0.1:${port}/  （浏览器打开即可看到实时状态）`);
  });
}

/* ---------------- config ---------------- */
let cfg;
try { cfg = JSON.parse(fs.readFileSync(CFG_PATH, 'utf8').replace(/^\uFEFF/, '')); } catch (e) {
  console.error(`读不到配置 ${CFG_PATH}: ${e.message}`);
  process.exit(1);
}
const timing = Object.assign({ peakIntervalMs: 600, normalIntervalMs: 4000, leadMs: 15000 }, cfg.timing || {});
let clockOffset = 0;                      // 服务器时间 - 本机时间
const now = () => Date.now() + clockOffset;

/* 会话自动续期：从已登录的 Edge 本地存储重新抓 sessionid/aesKey，校验后热替换 */
let lastRefresh = 0;
async function refreshSession(force) {
  const t = Date.now();
  if (!force && t - lastRefresh < 300000) return false;
  lastRefresh = t;
  const r = spawnSync('python', [path.join(__dirname, 'extract.py')], { cwd: __dirname, timeout: 60000, encoding: 'utf8' });
  if (r.error || r.status !== 0) {
    if (force || t - lastRefresh < 1000) log('会话刷新: extract.py 失败 ' + (r.error ? r.error.message : String(r.stderr || '').trim().slice(0, 160)));
    return false;
  }
  let j;
  try { j = JSON.parse(fs.readFileSync(CFG_PATH, 'utf8').replace(/^\uFEFF/, '')); } catch (e) { log('会话刷新: 读配置失败 ' + e.message); return false; }
  const keys = ['token', 'aesKey', 'aesIv', 'studentId'];
  if (!keys.some(k => j[k] && j[k] !== cfg[k])) return false;
  const old = {};
  for (const k of keys) old[k] = cfg[k];
  for (const k of keys) if (j[k]) cfg[k] = j[k];
  try { await fetchRounds(); } catch (e) {
    Object.assign(cfg, old);
    log('会话刷新: 新凭据未通过校验，保留原凭据 (' + e.message + ')');
    return false;
  }
  log('会话刷新: 已采用 Edge 中的新 token / aesKey');
  return true;
}

/* ---------------- crypto (等价于前端 hpw7 模块) ---------------- */
const swapPairs = s => {
  const a = String(s).split('');
  for (let i = 0; i + 1 < a.length; i += 2) { const t = a[i]; a[i] = a[i + 1]; a[i + 1] = t; }
  return a.join('');
};
function encrypt(plain) {
  const key = Buffer.from(swapPairs(cfg.aesKey), 'utf8');
  const iv = Buffer.from(swapPairs(cfg.aesIv), 'utf8');
  if (key.length !== 16 && key.length !== 24 && key.length !== 32) throw new Error('aesKey 长度异常: ' + key.length);
  if (iv.length !== 16) throw new Error('aesIv 长度异常: ' + iv.length);
  const c = crypto.createCipheriv(`aes-${key.length * 8}-cbc`, key, iv);
  const data = Buffer.concat([c.update(Buffer.from(encodeURIComponent(plain), 'utf8')), c.final()]);
  return encodeURIComponent(data.toString('base64'));   // 前端: encodeURIComponent(Base64(ciphertext))
}
const md5 = s => crypto.createHash('md5').update(s, 'utf8').digest('hex');

/* ---------------- HTTP ---------------- */
async function api(method, endpoint, opt = {}) {
  const u = new URL(BASE + endpoint);
  if (opt.query) for (const [k, v] of Object.entries(opt.query)) {
    if (v === undefined || v === null || v === '') continue;
    u.searchParams.set(k, String(v));
  }
  const headers = {
    'X-Token': cfg.token,
    'Accept': 'application/json, text/plain, */*',
    'Origin': BASE,
    'Referer': BASE + '/studentElect',
    'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/143.0.0.0 Safari/537.36 Edg/143.0.0.0'
  };
  let body;
  if (opt.body !== undefined) { headers['Content-Type'] = 'application/json;charset=UTF-8'; body = JSON.stringify(opt.body); }
  const ac = new AbortController();
  const to = setTimeout(() => ac.abort(), opt.timeout || 15000);
  try {
    const res = await fetch(u, { method, headers, body, signal: ac.signal });
    const text = await res.text();
    if (res.status === 401) { const e = new Error('会话失效(401)，请重新登录后更新 config.token / aesKey / aesIv'); e.fatal = true; throw e; }
    let json;
    try { json = JSON.parse(text); } catch (_) { throw new Error(`HTTP ${res.status} 非 JSON: ${text.slice(0, 160)}`); }
    const j = Object.assign({ http: res.status }, json);
    if (j.message && !j.msg) j.msg = j.message;
    if (j.code === 401 || /sessionid is not exist|未登录|登录超时|会话失效|登录失效/i.test(String(j.msg || ''))) {
      const e = new Error('会话已失效: ' + (j.msg || j.code));
      e.fatal = true;
      throw e;
    }
    return j;
  } finally { clearTimeout(to); }
}
const ok = r => r && r.code === 200;

/* ---------------- round / targets ---------------- */
let roundId, roundBegin = 0, roundEnd = 0, calendarId = '', selectedCourses = [];
let stop = false;

function parseTime(v) {
  if (typeof v === 'number' || /^\d{10,13}$/.test(String(v))) {
    let n = Number(v);
    if (String(v).length <= 10) n *= 1000;
    return n;
  }
  let s = String(v).trim();
  if (!/[TZ]/.test(s) && /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}/.test(s)) s = s.replace(' ', 'T') + '+08:00';
  const t = Date.parse(s);
  return isNaN(t) ? 0 : t;
}

async function fetchRounds() {
  const r = await api('POST', '/api/electionservice/student/getRounds', { query: { projectId: cfg.projectId || 1 } });
  if (!ok(r)) throw new Error(`getRounds code=${r.code} msg=${r.msg}`);
  return Array.isArray(r.data) ? r.data : [];
}

function pickRound(rounds) {
  let r;
  if (cfg.roundId) r = rounds.find(x => String(x.id) === String(cfg.roundId));
  else if (cfg.roundTurn !== undefined && cfg.roundTurn !== null && cfg.roundTurn !== '') {
    const list = rounds.filter(x => String(x.turn) === String(cfg.roundTurn));
    if (list.length > 1) log(`注意: 有 ${list.length} 个 turn=${cfg.roundTurn} 的轮次，取 id 最大者`);
    r = list.sort((a, b) => Number(b.id) - Number(a.id))[0];
  } else if (cfg.roundName) {
    r = rounds.find(x => String(x.name || '').includes(String(cfg.roundName)));
  } else {
    r = rounds.find(x => parseTime(x.beginTime) <= now() && now() <= parseTime(x.endTime));
    if (!r) r = rounds.filter(x => parseTime(x.beginTime) > now()).sort((a, b) => parseTime(a.beginTime) - parseTime(b.beginTime))[0];
  }
  if (!r) return null;
  roundId = r.id;
  roundBegin = parseTime(r.beginTime);
  roundEnd = parseTime(r.endTime);
  calendarId = r.calendarId ? String(r.calendarId) : '';
  return r;
}

function printRounds(rounds) {
  log('可选轮次:');
  for (const r of rounds) {
    log(`  id=${r.id} turn=${r.turn} name=${r.name || ''} mode=${r.mode} openFlag=${r.openFlag}  ${bjStr(parseTime(r.beginTime))} ~ ${bjStr(parseTime(r.endTime))}  calendarId=${r.calendarId}`);
  }
}

let catalog = [];   // 可装课程目录: { courseCode(内码), newCourseCode(显示码), courseName }
function collectCatalog(d) {
  const seen = new Set();
  catalog = [];
  const push = c => {
    if (!c || !c.courseCode) return;
    const key = c.courseCode + '|' + (c.newCourseCode || '');
    if (seen.has(key)) return;
    seen.add(key);
    catalog.push({ courseCode: String(c.courseCode), newCourseCode: String(c.newCourseCode || c.courseCode), courseName: String(c.courseName || '') });
  };
  for (const k of ['planCourses', 'onlyCourses', 'selectedCourses', 'completedCourses', 'publicCourses', 'unFinishedCourses', 'applyCourse']) {
    for (const x of (Array.isArray(d[k]) ? d[k] : [])) push(x && x.course ? x.course : x);
  }
}
/** 目标里写的可能是显示码(PSE1218)、内部码(50002810090)或课名，统一成接口要求的内部 courseCode */
function resolveTargetCode(t) {
  if (t.internalCode) return String(t.internalCode).trim();
  const given = String(t.courseCode || '').trim();
  if (given) {
    const upper = given.toUpperCase();
    const m = catalog.find(c => c.newCourseCode.toUpperCase() === upper || c.courseCode === given);
    if (m) return m.courseCode;
  }
  if (t.courseName) {
    const m = catalog.find(c => c.courseName.includes(String(t.courseName)));
    if (m) return m.courseCode;
  }
  return given;
}

async function refreshSelected() {
  let r = await api('POST', `/api/electionservice/student/${roundId}/getDataBk`);
  if (!ok(r)) r = await api('POST', `/api/electionservice/student/${roundId}/getData`);
  if (!ok(r)) return false;
  const d = r.data || {};
  if (d.calendarId) calendarId = String(d.calendarId);
  selectedCourses = d.selectedCourses || [];
  collectCatalog(d);
  uiSyncSelected();
  return true;
}

function rowMatches(row, t) {
  if (t.teachClassId && String(row.teachClassId) !== String(t.teachClassId)) return false;
  if (t.teachClassCode) {
    const codes = [row.teachClassCode, row.newTeachClassCode, row.teachClassName].filter(Boolean).map(String);
    if (!codes.includes(String(t.teachClassCode))) return false;
  }
  if (t.teacher) {
    const name = String(row.teacherNameAndCode || row.teacherName || row.teacherCodeAndNames ||
      (row.practicalClassTimeVo && row.practicalClassTimeVo.teacherCodeAndNames) || '');
    if (!name.includes(String(t.teacher))) return false;
  }
  return true;
}
function pickRow(rows, t) {
  const m = rows.filter(r => rowMatches(r, t));
  if (!m.length) return null;
  if (t.teachClassId || t.teachClassCode || t.teacher) return m[0];
  const free = m.find(r => freeSeats(r) > 0);
  return free || m[0];
}
function freeSeats(r) {
  // 前端显示口径: currentNumber / (maxNumber - reserveNumber)；
  // 第三/四轮服务端把待释放的退课容量 thirdWithdrawNumber 也计入占用（elect 返回“退课容量加上已选人数已达人数上限”），须一并扣除
  return Number(r.maxNumber || 0) - Number(r.reserveNumber || 0) - Number(r.currentNumber || 0) - Number(r.thirdWithdrawNumber || 0);
}
async function teachClasses(courseCode) {
  // 注意: 不能带 isPractical=1（那是实践课的组件），否则接口返回空数组
  const r = await api('POST', '/api/electionservice/student/getTeachClass4Limit', {
    query: { roundId, courseCode, studentId: cfg.studentId, calendarId, showCourseCode: true }
  });
  if (!ok(r)) throw new Error(`getTeachClass4Limit code=${r.code} msg=${r.msg}`);
  return Array.isArray(r.data) ? r.data : [];
}

function containsCourse(obj, courseCode, teachClassId) {
  let hit = false;
  const walk = v => {
    if (hit || !v || typeof v !== 'object') return;
    if (Array.isArray(v)) { for (const x of v) walk(x); return; }
    const cc = v.courseCode !== undefined ? v.courseCode : (v.course && v.course.courseCode);
    const tc = v.teachClassId !== undefined ? v.teachClassId : (v.course && v.course.teachClassId);
    if (String(cc) === String(courseCode) && (teachClassId === undefined || String(tc) === String(teachClassId))) { hit = true; return; }
    for (const k of Object.keys(v)) walk(v[k]);
  };
  walk(obj);
  return hit;
}
function isSelected(t) {
  return containsCourse(selectedCourses, t.courseCode, t.teachClassId);
}

/* ---------------- 选课须知（后端自动签署） ---------------- */
// 前端逻辑: 设置 isOpen=0 跳过；isOpen=1 且 学生 isEdit=0 → 抄写须知后 POST {calendarId,studentId,isEdit:1}；
// isEdit=1 → 只弹"确定"框（纯前端）。抄写/比对文本全在前端做，服务端只存 isEdit，所以直接 POST 即可。
async function ensureCommitment() {
  if (!calendarId) { log('选课须知: 还没有 calendarId，跳过'); return; }
  try {
    const s = await api('GET', `/api/electionservice/elecCommitment/getCommitmentSetting/${calendarId}`);
    if (ok(s) && s.data && String(s.data.isOpen) === '0') { log('选课须知: 本轮无需签（isOpen=0）'); return; }
    const st = await api('GET', `/api/electionservice/elecCommitment/getCommitmentStudent/${calendarId}/${cfg.studentId}`);
    if (ok(st) && st.data && String(st.data.isEdit) === '1') { log(`选课须知: calendarId=${calendarId} 已签（isEdit=1）`); return; }
    const rep = await api('POST', '/api/electionservice/elecCommitment/saveCommitmentStudent', {
      body: { calendarId, studentId: cfg.studentId, isEdit: 1 }
    });
    if (ok(rep)) log(`选课须知: calendarId=${calendarId} 已自动签署（saveCommitmentStudent 200）`);
    else log(`选课须知: 自动签署失败 code=${rep.code} msg=${rep.msg || ''}`);
  } catch (e) { log('选课须知检查失败: ' + e.message); }
}

/* ---------------- elect ---------------- */
function buildPayload(row) {
  const ts = String(Date.now() + clockOffset);
  const order = { roundId, elecClassList: [row], withdrawClassList: [] };
  const j = JSON.stringify(order);
  const sid = String(cfg.studentId), cc = String(row.courseCode), tc = String(row.teachClassId);
  const plain = `${sid}&${cc}&${tc}&${calendarId}&${ts}&${j}`;
  return {
    body: { ciphertext: encrypt(plain), checkCode: md5(`${sid}+${cc}+${tc}+${calendarId}+${ts}+${j}`) },
    plain
  };
}
async function fireElect(row) {
  const { body } = buildPayload(row);
  const r = await api('POST', '/api/electionservice/student/elect', { body });
  return r;
}
const teachIdIn = (list, id) => (Array.isArray(list) ? list : []).some(x =>
  String(x && typeof x === 'object' ? x.teachClassId : x) === String(id));
/** electRes 的 failedReasons 是全轮次共享的（键 = 班号+课名，如 "PSE121806大学物理A1(Ⅱ)"），
 *  多目标并发时必须按自己的班号/课名过滤，否则会把别的目标的结果误认成自己的。 */
function failReasonFor(fr, row) {
  if (!fr || typeof fr !== 'object') return '';
  const needles = [row.teachClassCode, row.newTeachClassCode, row.courseName].filter(Boolean).map(String);
  for (const k of Object.keys(fr)) if (needles.some(n => k.includes(n))) return String(fr[k]);
  return '';
}
/** 提交结果: 同步 Ready 带 successCourses；异步 Processing，需要轮询 electRes 直到 Ready */
async function awaitElectResult(rep, row) {
  const id = row.teachClassId;
  let d = (rep && rep.data) || {};
  if (teachIdIn(d.successCourses, id)) return { success: true, data: d };
  for (let i = 0; i < 8 && d.status !== 'Ready'; i++) {
    await sleep(300);
    const r = await api('POST', `/api/electionservice/student/${roundId}/electRes`);
    if (!ok(r)) break;
    d = r.data || {};
    if (teachIdIn(d.successCourses, id)) return { success: true, data: d };
  }
  if (d.status === 'Ready') return { success: false, failed: failReasonFor(d.failedReasons, row), data: d };
  return { success: null, data: d };   // 仍在 Processing
}
/** 永久性失败（时间冲突、已选、学分/限选等）重试也不会变：停止该目标，不再反复提交。
 *  容量已满、系统繁忙、未开始选课等属于临时性，继续重试。 */
const PERMANENT_RE = /冲突|冲突课程|已选|重复|学分|限选|不允许|不能选|不可选|不在.*范围|已修|无资格|未缴/;
// 容量类/繁忙类消息里也常带“不能选”“已选”，必须先判为临时失败，否则会被误判为永久失败
const TRANSIENT_RE = /人数上限|已达上限|容量已满|人数已满|已满|系统繁忙|请稍后再试|稍后重试|操作过于频繁|请求频繁|尚未开始|未开始选课|退课容量/;
const isPermanentFail = s => { const str = String(s || ''); return !TRANSIENT_RE.test(str) && PERMANENT_RE.test(str); };

/* ---------------- windows ---------------- */
function inPeak(ts) {
  const d = bj(ts), t = d.getUTCHours() * 3600 + d.getUTCMinutes() * 60 + d.getUTCSeconds();
  const win = [[12 * 3600 + 15 * 60, 12 * 3600 + 45 * 60], [18 * 3600, 18 * 3600 + 30 * 60]];
  if (ymdB(ts) === ymdB(roundEnd)) win.push([15 * 3600 + 30 * 60, 15 * 3600 + 50 * 60]);
  // 提前 peakEarlySec 秒进入高峰（默认 300 秒，即 12:10 起）: 退课容量不一定卡点释放
  const early = Number(cfg.timing && cfg.timing.peakEarlySec) || 300;
  if (win.some(([a, b]) => t >= a - early && t < b)) return true;
  // 开抢瞬间 5 分钟也算高峰
  return ts >= roundBegin - 1000 && ts < roundBegin + 5 * 60 * 1000;
}

/* ---------------- status ---------------- */
async function doStatus(rounds) {
  printRounds(rounds);
  const r = cfg.roundId ? pickRound(rounds) : pickRound(rounds);
  if (!r) { log(`没有匹配的轮次（roundId=${cfg.roundId || '-'} roundTurn=${cfg.roundTurn} roundName=${cfg.roundName || '-'}），目标轮次尚未在接口中开放`); return; }
  log(`当前选用轮次 id=${roundId} (${bjStr(roundBegin)} ~ ${bjStr(roundEnd)})`);
  if (!(await refreshSelected())) log('读取已选课表失败，检查 token/日历');
  log(`calendarId=${calendarId}  已选课程数=${selectedCourses.length}`);
  await ensureCommitment();
  for (const t of cfg.targets) {
    try {
      const code = resolveTargetCode(t);
      if (!code) { log(`- ${t.courseCode || t.courseName} 无法解析成课程内码，检查 targets 写法`); continue; }
      if (String(code) !== String(t.courseCode)) log(`- ${t.courseCode} -> 内部课程码 ${code}`);
      const rows = await teachClasses(code);
      const row = pickRow(rows, t);
      if (!row) {
        log(`- ${t.courseCode} 未找到匹配教学班，候选:`);
        for (const x of rows) log(`    id=${x.teachClassId} code=${x.teachClassCode || x.newTeachClassCode} 教师=${x.teacherCodeAndNames || (x.practicalClassTimeVo && x.practicalClassTimeVo.teacherCodeAndNames)} 人数=${x.currentNumber}/${x.maxNumber} reserve=${x.reserveNumber} status=${x.status}`);
        continue;
      }
      log(`- ${t.courseCode} 教学班=${row.teachClassId}/${row.newTeachClassCode || row.teachClassCode} 教师=${row.teacherNameAndCode || row.teacherName || ''} 容量=${row.currentNumber}/${row.maxNumber - (row.reserveNumber || 0)} 空余=${freeSeats(row)} 已选=${isSelected({ courseCode: code, teachClassId: row.teachClassId })}`);
    } catch (e) { log(`- ${t.courseCode} 查询失败: ${e.message}`); }
  }
}

/* ---------------- run ---------------- */
async function resolveRound(once) {
  let printed = false;
  const expectT = cfg.expectedBegin ? parseTime(cfg.expectedBegin) : 0;
  for (;;) {
    let rounds;
    try { rounds = await fetchRounds(); }
    catch (e) {
      if (e.fatal) {
        if (once) return null;
        if (await refreshSession(true)) continue;
        log('会话失效，等待在 Edge 中重新登录后自动恢复…');
        await sleep(30000);
        continue;
      }
      log('获取轮次失败 ' + e.message);
      await sleep(10000);
      if (once) return null;
      continue;
    }
    const r = pickRound(rounds);
    if (r) return r;
    if (!printed) {
      printRounds(rounds);
      log(`未找到 roundId=${cfg.roundId} roundTurn=${cfg.roundTurn} roundName=${cfg.roundName} 对应的轮次，等待第三轮开启`);
      printed = true;
    }
    if (once) return null;
    // 第三轮只在开放后才出现在 getRounds 列表里：临近预期开抢时间改为 400ms 高频探测，
    // 否则最多会晚 10 秒才发现轮次。
    const hot = expectT && now() >= expectT - 120000 && now() <= expectT + 600000;
    await sleep(hot ? 400 : 10000);
  }
}

async function run(once) {
  await refreshSession(true);
  UI.phase = '等待轮次开放';
  if (!UI.targets.length) UI.targets = (cfg.targets || []).map(t => ({ courseCode: t.courseCode || t.courseName || '', courseName: t.courseName || '', teacher: t.teacher || '', teachClassCode: t.teachClassCode || (t.teachClassId ? '班ID ' + t.teachClassId : ''), teachClassId: '', cap: '', free: '', attempts: 0, status: '等待轮次', lastMsg: '' }));
  const r = await resolveRound(once);
  if (!r) { log('无可用轮次，检查 config.roundId / roundTurn'); return; }
  log(`轮次 id=${roundId} turn=${r.turn} ${r.name || r.remark || ''} ${bjStr(roundBegin)} ~ ${bjStr(roundEnd)} calendarId=${calendarId}`);
  UI.round = { id: roundId, name: r.name || r.remark || '', begin: bjStr(roundBegin), end: bjStr(roundEnd), calendarId, beginMs: roundBegin, endMs: roundEnd };
  if (!(await refreshSelected())) log('getDataBk 读取失败，继续尝试');
  log(`calendarId=${calendarId}`);
  ensureCommitment(); // 不阻塞开抢关键路径（本轮已签过；失败也不妨碍提交）
  const targets = cfg.targets.map(t => Object.assign({ row: null, done: false, last: '', internalCode: '' }, t));
  if (!targets.length) { log('config.targets 为空，没有要抢的课程'); return; }
  UI.targets = targets.map(t => {
    const s = { courseCode: t.courseCode || t.courseName || '', courseName: t.courseName || '', teacher: t.teacher || '', teachClassCode: t.teachClassCode || '', teachClassId: '', cap: '', free: '', attempts: 0, status: '等待中', lastMsg: '' };
    t.ui = s; return s;
  });
  UI.phase = now() < roundBegin ? '等待开抢' : '抢课中';
  // after: "PSE1218" → 等该目标选上(或永久失败)后再开始本目标的提交，实现优先级
  const byName = new Map();
  for (const t of targets) {
    if (t.courseCode) byName.set(String(t.courseCode).toUpperCase(), t);
    if (t.courseName) byName.set(String(t.courseName), t);
  }
  for (const t of targets) if (t.after) {
    t.waitFor = byName.get(String(t.after).toUpperCase()) || byName.get(String(t.after)) || null;
    if (!t.waitFor) log(`目标 ${t.courseCode} 的 after=${t.after} 找不到对应目标`);
    else log(`目标 ${t.courseCode} 排在 ${t.waitFor.courseCode} 之后`);
  }
  // group: 同组目标（如两个体育班同一时段）只要抢到一个，其余目标立即停止
  const closeGroup = t => {
    if (!t.group) return;
    for (const o of targets) if (o !== t && o.group === t.group && !o.done && !o.satisfied) {
      o.satisfied = true; o.blocked = true;
      if (o.ui) { o.ui.status = '同组已成功'; o.ui.lastMsg = `已抢到 ${t.teachClassCode || t.teachClassId}`; }
      log(`[${o.courseCode}] 同组已抢到（${t.teachClassCode || t.teachClassId}），停止该目标`);
    }
  };

  // 解析教学班（并行，缩短开抢瞬间的等待）
  await Promise.all(targets.map(async t => {
    try {
      t.internalCode = resolveTargetCode(t);
      if (!t.internalCode) { log(`目标 ${t.courseCode || t.courseName} 无法解析成课程内码，检查 targets 写法`); return; }
      if (String(t.internalCode) !== String(t.courseCode)) log(`目标 ${t.courseCode} -> 内部课程码 ${t.internalCode}`);
      const rows = await teachClasses(t.internalCode);
      const row = pickRow(rows, t);
      if (row) {
        t.row = row; t.teachClassId = row.teachClassId; t.lastQuery = now();
        uiSetRow(t, row);
        log(`目标 ${t.courseCode} -> teachClassId=${row.teachClassId} (${row.newTeachClassCode || row.teachClassCode || ''}) 教师=${row.teacherNameAndCode || row.teacherName || ''} 空余=${freeSeats(row)}`);
      } else {
        log(`目标 ${t.courseCode} 暂未解析到教学班，稍后重试`);
      }
    } catch (e) { log(`目标 ${t.courseCode} 解析失败: ${e.message}`); }
  }));
  for (const t of targets) if (t.internalCode && isSelected({ courseCode: t.internalCode, teachClassId: t.teachClassId })) { t.done = true; if (t.ui) t.ui.status = '已选上'; log(`${t.courseCode} 已在课表中，跳过`); closeGroup(t); }

  // 测试模式：每个目标只提交一次，打印服务器返回的真实结果后退出
  if (once) {
    for (const t of targets.filter(x => !x.done)) {
      if (!t.internalCode) { log(`目标 ${t.courseCode || t.courseName} 无法解析成课程内码，跳过`); continue; }
      if (!t.row) { log(`目标 ${t.courseCode} 未解析到教学班，跳过`); continue; }
      try {
        const rep = await fireElect(t.row);
        if (!ok(rep)) { log(`[${t.courseCode}] elect code=${rep.code} msg=${rep.msg || ''}`); continue; }
        const res = await awaitElectResult(rep, t.row);
        if (res.success) log(`[${t.courseCode}] elect 成功 (teachClassId=${t.row.teachClassId})，稍后用 status 确认课表`);
        else log(`[${t.courseCode}] elect 未成功: ${res.failed || (res.success === null ? '仍在 Processing' : 'failedReasons 无本目标记录')}`);
      } catch (e) { log(`[${t.courseCode}] ${e.message}`); }
    }
    return;
  }

  // 等待开抢时间
  if (!once) {
    while (now() < roundBegin - timing.leadMs && !targets.every(t => t.done || t.blocked)) {
      const left = roundBegin - timing.leadMs - now();
      log(`等待开抢，剩余 ${Math.ceil(left / 1000)}s`);
      await sleep(Math.min(left, 30000));
      await refreshSession(false);
    }
  }

  // 验证器: 3 秒看一次已选课表
  const verifier = (async () => {
    while (!stop && !targets.every(t => t.done || t.blocked)) {
      await sleep(3000);
      try {
        if (await refreshSelected()) {
          for (const t of targets) if (!t.done && isSelected({ courseCode: t.internalCode, teachClassId: t.teachClassId })) { t.done = true; if (t.ui) { t.ui.status = '已选上'; t.ui.lastMsg = ''; } log(`✅ ${t.courseCode} 已出现在课表 (teachClassId=${t.teachClassId})`); closeGroup(t); }
        }
      } catch (_) {}
    }
  })();

  const worker = async t => {
    let lastQuery = t.lastQuery || 0;
    while (!stop && !t.done && !t.blocked) {
      if (t.waitFor && !t.waitFor.done && !t.waitFor.blocked) { await sleep(300); continue; }
      const ts = now();
      if (ts >= roundBegin && UI.phase !== '抢课中' && UI.phase !== '已结束' && UI.phase !== '全部成功') UI.phase = '抢课中';
      if (ts > roundEnd + 60000) { stop = true; break; }
      if (!once && ts < roundBegin - timing.leadMs) { await sleep(500); continue; }
      // 开抢前只预热，不提交（提交会返回“未开始”）
      if (!once && ts < roundBegin) {
        if (!t.row && ts >= roundBegin - timing.leadMs && t.internalCode) {
          try { const rows = await teachClasses(t.internalCode); const row = pickRow(rows, t); if (row) { t.row = row; uiSetRow(t, row); } } catch (_) {}
        }
        await sleep(200);
        continue;
      }
      const peak = once ? true : inPeak(ts);
      try {
        if (!t.internalCode) t.internalCode = resolveTargetCode(t);
        if (!t.internalCode) { await sleep(5000); continue; }
        // 高峰窗口直接用已解析的教学班连点 elect，容量查询降为每 15 秒一次；
        // 非窗口期每轮先查容量，有空余才提交。
        if (!t.row || !peak || ts - lastQuery >= 15000) {
          const rows = await teachClasses(t.internalCode);
          lastQuery = now();
          const row = pickRow(rows, t);
          if (!row) {
            if (t.last !== 'noclass') { t.last = 'noclass'; log(`[${t.courseCode}] 教学班列表为空/无匹配，稍后重试`); }
            await sleep(jitter(timing.normalIntervalMs));
            continue;
          }
          t.row = row;
          uiSetRow(t, row);
          if (!peak && freeSeats(row) <= 0) {
            if (t.last !== 'full') { t.last = 'full'; log(`[${t.courseCode}] 无空余 (${row.currentNumber}/${row.maxNumber})，等待释放`); }
            await sleep(jitter(timing.normalIntervalMs));
            continue;
          }
        }
        const row = t.row;
        if (t.ui) t.ui.attempts++;
        const rep = await fireElect(row);
        if (!ok(rep)) {
          const msg = `elect code=${rep.code} msg=${rep.msg || ''}`;
          if (msg !== t.last) { t.last = msg; log(`[${t.courseCode}] ${msg}`); }
          if (rep.http === 401) throw Object.assign(new Error('会话失效'), { fatal: true });
          if (isPermanentFail(rep.msg)) {
            t.blocked = true;
            if (t.ui) { t.ui.status = '永久失败'; t.ui.lastMsg = rep.msg || ''; }
            log(`[${t.courseCode}] 永久性失败（${rep.msg}），停止对该目标的提交`);
            break;
          }
          if (String(rep.msg || '').includes('繁忙')) await sleep(2000);
        } else {
          const res = await awaitElectResult(rep, row);
          if (res.success) {
            if (await refreshSelected() && isSelected({ courseCode: t.internalCode, teachClassId: t.teachClassId })) {
              t.done = true;
              if (t.ui) { t.ui.status = '成功'; t.ui.lastMsg = ''; }
              log(`✅ ${t.courseCode} 选课成功 (teachClassId=${t.teachClassId})`);
              closeGroup(t);
            }
          } else if (res.failed) {
            if (t.last !== 'fail:' + res.failed) { t.last = 'fail:' + res.failed; log(`[${t.courseCode}] elect 未成功: ${res.failed}`); }
            if (t.ui) { t.ui.status = '未成功'; t.ui.lastMsg = res.failed || ''; }
            if (isPermanentFail(res.failed)) {
              t.blocked = true;
              if (t.ui) { t.ui.status = '永久失败'; t.ui.lastMsg = res.failed || ''; }
              log(`[${t.courseCode}] 永久性失败（${res.failed}），停止对该目标的提交`);
              break;
            }
          }
        }
      } catch (e) {
        if (e.fatal) {
          log(`[${t.courseCode}] ${e.message}，尝试自动刷新会话…`);
          if (await refreshSession(true)) continue;
          log('会话无法自动恢复；请在 Edge 重新登录后重启 run（或等它自动恢复）');
          stop = true; break;
        }
        log(`[${t.courseCode}] ${e.message}`);
      }
      await sleep(jitter(peak ? timing.peakIntervalMs : timing.normalIntervalMs));
    }
  };

  await Promise.all(targets.map(worker).concat([verifier]));
  stop = true;
  const okAll = targets.every(t => t.done || t.satisfied);
  const blocked = targets.filter(t => t.blocked && !t.satisfied).map(t => t.courseCode);
  UI.phase = okAll ? '全部成功' : '已结束';
  log(okAll ? '全部目标已选上 🎉' : '结束：仍有目标未选上 / 轮次已结束');
  if (blocked.length) log(`因永久性失败已停止重试: ${blocked.join(', ')}（需手动处理冲突/限制后再重新启动）`);
}

/* ---------------- entry ---------------- */
module.exports = { pickRound, fetchRounds, teachClasses, buildPayload, fireElect, refreshSelected, freeSeats, rowMatches, resolveTargetCode, getSelected: () => selectedCourses };
if (require.main === module) (async () => {
  const cmd = process.argv[2] || 'run';
  if (cmd === 'capture') {
    console.log(`在已登录 1.tongji.edu.cn 的页面打开控制台(F12)，粘贴下面这段并回车，把输出的 JSON 填进 config.json:\n`);
    console.log(`(()=>{const sd=JSON.parse(localStorage.sessiondata||sessionStorage.sessiondata||'{}');const u=JSON.parse(localStorage.user||'{}');return JSON.stringify({token:(localStorage.sessionid||sessionStorage.sessionid||sd.sessionid||''),aesKey:sd.aesKey||'',aesIv:sd.aesIv||'',studentId:String(u.uid||sd.uid||''),projectId:u.currentManageDptId||1},null,2)})()`);
    return;
  }
  if (!cfg.token || !cfg.aesKey || !cfg.aesIv || !cfg.studentId) {
    console.error('config.json 缺 token / aesKey / aesIv / studentId，先运行: node grab.js capture');
    process.exit(1);
  }
  // 服务器时间
  try {
    const res = await fetch(BASE + '/', { method: 'HEAD' });
    const d = res.headers.get('date');
    // HTTP Date 只有秒精度，+500ms 取中值，误差 ±500ms；阈值判定留有余量
    if (d) { clockOffset = Date.parse(d) + 500 - Date.now(); log(`时钟偏差 ${clockOffset}ms`); }
  } catch (_) {}

  try {
    if (cmd === 'status') { await doStatus(await fetchRounds()); return; }
    startUi();
    await run(cmd === 'once');
  } catch (e) {
    log('FATAL ' + e.message);
    process.exitCode = 1;
  }
})();
