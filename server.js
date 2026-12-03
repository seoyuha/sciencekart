// 과학 카트 대폭주 — 실시간 반별 카트 레이스 서버 (Node + Socket.io)
// © seoyuha. All rights reserved. 무단 복제·배포·수정 금지
const path = require('path');
const fs = require('fs');
const crypto = require('crypto');
const express = require('express');
const http = require('http');
const { Server } = require('socket.io');
const QUESTIONS = require('./questions');

// 교사 비밀번호는 Render 환경변수(teacher-password 그룹)에서만 읽는다. 없으면 아무도 로그인할 수 없다.
const TEACHER_PASSWORD = process.env.TEACHER_PASSWORD || require('crypto').randomBytes(24).toString('hex');
const PORT = process.env.PORT || 3000;
const DATA_FILE = path.join(__dirname, 'data.json');

const app = express();
app.use(express.static(path.join(__dirname, 'public'), { maxAge: '1h' }));
app.get('/healthz', (_, res) => res.send('ok'));
const server = http.createServer(app);
const io = new Server(server, { pingInterval: 10000, pingTimeout: 15000 });

// ───────── 게임 상수 (화면 쪽과 같은 값) ─────────
const SEG = 200, LAP_SEGS = 1800, LAP_LEN = SEG * LAP_SEGS, BASE_SPEED = 4800;
const LENGTHS = { short: { laps: 1, name: '짧게' }, basic: { laps: 2, name: '기본' }, long: { laps: 3, name: '길게' } };
const GATES_PER_LAP = 4;
const COURSES = [ // 화면 쪽 COURSES와 순서가 같아야 함
  { u: 1, name: '재료 마을' }, { u: 1, name: '투명 유리길' }, { u: 1, name: '고무 점프장' },
  { u: 2, name: '등대 해안로' }, { u: 2, name: '갯벌 탐험로' }, { u: 2, name: '소금바람 항구' },
  { u: 3, name: '진동 악기길' }, { u: 3, name: '높낮이 터널' }, { u: 3, name: '소리 전달 연구소' },
  { u: 0, name: '과학 대축제 서킷' }, { u: 0, name: '무지개 구름길' }, { u: 0, name: '한밤의 실험실' }, // 종합(보너스) 코스
];
const CLASSES = ['1', '2', '3', '4', '5', '6', '7'].map(n => '3-' + n);
const PLACE_PTS = [15, 13, 11, 10, 9, 8, 7, 6, 5, 4];
const placePts = r => (r <= PLACE_PTS.length ? PLACE_PTS[r - 1] : 3);
const HIT_NAMES = { balloon: ['💦', '물풍선'], ink: ['🦑', '먹물'], bolt: ['⚡', '번개'], ice: ['🧊', '얼음 광선'], reverse: ['🙃', '뒤죽박죽'], cloud: ['⛈️', '먹구름'], tornado: ['🌪️', '회오리'] };
const AFTER_FIRST_MS = 40000; // 1등 완주 뒤 40초가 지나면 경기 종료

// ───────── 저장 (Render 무료 플랜은 재시작 때 지워질 수 있어 교사 화면에도 백업) ─────────
let saved = {};
try { saved = JSON.parse(fs.readFileSync(DATA_FILE, 'utf8')); } catch (e) { saved = {}; }
let saveTimer = null;
function saveSoon() {
  clearTimeout(saveTimer);
  saveTimer = setTimeout(() => {
    const out = {};
    for (const c of CLASSES) { const r = rooms[c]; out[c] = { scores: r.scores, history: r.history, settings: r.settings }; }
    fs.writeFile(DATA_FILE, JSON.stringify(out), () => {});
  }, 800);
}

const rooms = {};
for (const c of CLASSES) {
  const s = saved[c] || {};
  rooms[c] = {
    id: c,
    phase: 'lobby', // lobby | countdown | race | results
    players: {},     // num -> player
    settings: Object.assign({ units: [1, 2, 3], course: 'auto', length: 'basic', items: true, maxNum: 30 }, s.settings || {}),
    scores: s.scores || {},   // num -> {total, races, correct, answered, wins, recent:[]}
    history: s.history || [],
    race: null,
    lastResults: null,
  };
}

function publicPlayers(room) {
  return Object.values(room.players).map(p => ({ n: p.num, k: p.kart, on: p.connected, inRace: !!p.inRace }));
}
function rankList(room) {
  return Object.entries(room.scores)
    .map(([n, s]) => ({ n: +n, total: s.total, races: s.races, correct: s.correct, answered: s.answered, wins: s.wins || 0 }))
    .sort((a, b) => b.total - a.total || b.wins - a.wins || a.n - b.n)
    .map((r, i, arr) => { r.rank = i > 0 && arr[i - 1].total === r.total ? arr[i - 1].rank : i + 1; return r; });
}
function roomState(room) {
  return {
    cls: room.id, phase: room.phase, settings: room.settings, players: publicPlayers(room),
    ranking: rankList(room),
    race: room.race ? { course: room.race.course, laps: room.race.laps, endAt: room.race.endAt ? room.race.endAt - Date.now() : null } : null,
  };
}
function broadcastState(room) { io.to(room.id).emit('state', roomState(room)); }
function feed(room, msg, icon) { io.to(room.id).emit('feed', { msg, icon: icon || '📣' }); }

function racers(room) { return Object.values(room.players).filter(p => p.inRace); }

// ───────── 레이스 시작 / 종료 ─────────
function startRace(room) {
  const st = room.settings;
  const units = st.units.length ? st.units : [1, 2, 3];
  let course = st.course;
  if (course === 'auto' || course == null) {
    const pool = COURSES.map((c, i) => i).filter(i => units.includes(COURSES[i].u) || COURSES[i].u === 0);
    course = pool[Math.floor(Math.random() * pool.length)];
  }
  course = Math.max(0, Math.min(COURSES.length - 1, +course));
  const laps = (LENGTHS[st.length] || LENGTHS.basic).laps;
  const pool = QUESTIONS.filter(q => units.includes(q.u));
  const ready = Object.values(room.players).filter(p => p.connected);
  if (!ready.length) return false;
  for (const p of Object.values(room.players)) if (!p.connected) delete room.players[p.num];
  for (const p of Object.values(room.players)) {
    p.inRace = p.connected;
    Object.assign(p, { d: 0, x: 0, flags: 0, finished: false, finishMs: null, correct: 0, answered: 0, qpts: 0, coins: 0, hitsLanded: 0, blocks: 0, wrong: [], lastPos: Date.now() });
  }
  room.race = {
    course, laps, total: laps * LAP_LEN, items: !!st.items, traps: [], trapId: 1,
    countdownMs: 4000, startAt: Date.now() + 4000, firstFinishAt: null, endAt: null,
    maxEnd: Date.now() + 4000 + laps * 150000 + 30000,
  };
  room.phase = 'countdown';
  const payload = { course, laps, items: room.race.items, questions: pool, countdownMs: 4000, gatesPerLap: GATES_PER_LAP };
  io.to(room.id).emit('raceStart', payload);
  broadcastState(room);
  feed(room, `${COURSES[course].name} · ${laps}바퀴 레이스가 곧 시작돼요!`, '🏁');
  setTimeout(() => { if (room.race && room.phase === 'countdown') { room.phase = 'race'; broadcastState(room); } }, 4000);
  return true;
}

function finishRace(room, reason) {
  if (!room.race) return;
  const rs = racers(room);
  const done = rs.filter(p => p.finished).sort((a, b) => a.finishMs - b.finishMs);
  const rest = rs.filter(p => !p.finished).sort((a, b) => b.d - a.d);
  const order = done.concat(rest);
  const n = order.length;
  const results = order.map((p, i) => {
    const rank = i + 1;
    const wrong = Math.max(0, p.answered - p.correct);
    const pp = placePts(rank), qp = p.qpts || 0;
    return { n: p.num, k: p.kart, rank, finished: p.finished, time: p.finishMs, correct: p.correct, wrong, answered: p.answered, coins: p.coins, hits: p.hitsLanded, blocks: p.blocks, placePts: pp, quizPts: qp, pts: Math.max(1, pp + qp) };
  });
  // 재미 칭호
  const badge = (key, title, icon) => {
    let best = null;
    for (const r of results) if (r[key] > 0 && (!best || r[key] > best[key])) best = r;
    if (best) (best.badges = best.badges || []).push(icon + ' ' + title);
  };
  badge('correct', '퀴즈왕', '🧠'); badge('coins', '코인왕', '💰'); badge('hits', '장난꾸러기', '🎯'); badge('blocks', '철벽 방어', '🛡️');
  // 누적 점수
  for (const r of results) {
    const s = room.scores[r.n] || (room.scores[r.n] = { total: 0, races: 0, correct: 0, answered: 0, wins: 0, recent: [] });
    s.total += r.pts; s.races += 1; s.correct += r.correct; s.answered += r.answered; if (r.rank === 1) s.wins = (s.wins || 0) + 1;
    s.recent.unshift({ t: Date.now(), course: room.race.course, rank: r.rank, of: n, pts: r.pts });
    s.recent = s.recent.slice(0, 10);
  }
  // 많이 틀린 문제
  const wc = {};
  for (const p of rs) for (const id of p.wrong) wc[id] = (wc[id] || 0) + 1;
  const wrongTop = Object.entries(wc).sort((a, b) => b[1] - a[1]).slice(0, 5)
    .map(([id, cnt]) => { const q = QUESTIONS.find(x => x.id === +id); return { id: +id, cnt, q: q ? q.q : '', ans: q ? q.c[q.a][1] : '' }; });
  const rec = { t: Date.now(), course: room.race.course, laps: room.race.laps, n, results, wrongTop, reason };
  room.history.unshift(rec); room.history = room.history.slice(0, 30);
  room.lastResults = rec;
  room.race = null; room.phase = 'results';
  for (const p of Object.values(room.players)) p.inRace = false;
  const ranking = rankList(room);
  io.to(room.id).emit('results', { rec, ranking });
  io.to(room.id + ':t').emit('backup', { scores: room.scores, history: room.history });
  broadcastState(room);
  saveSoon();
}

// 위치 방송 + 경기 종료 감시 (10번/초)
setInterval(() => {
  const now = Date.now();
  for (const room of Object.values(rooms)) {
    if (!room.race) continue;
    const rs = racers(room);
    const arr = rs.map(p => [p.num, Math.round(p.d), p.x, p.flags | (p.finished ? 8 : 0) | (p.connected ? 0 : 16), p.kart]);
    io.to(room.id).volatile.emit('tick', arr);
    if (room.phase !== 'race') continue;
    const active = rs.filter(p => p.connected && !p.finished);
    if (room.race.firstFinishAt && !active.length) finishRace(room, 'all');
    else if (room.race.endAt && now >= room.race.endAt) finishRace(room, 'time');
    else if (now >= room.race.maxEnd) finishRace(room, 'max');
    else if (!rs.some(p => p.connected)) finishRace(room, 'empty');
    // 오래된 바나나 정리
    if (room.race && room.race.traps.length) {
      const before = room.race.traps.length;
      room.race.traps = room.race.traps.filter(t => now - t.t < 45000);
      if (before !== room.race.traps.length) io.to(room.id).emit('traps', room.race.traps);
    }
  }
}, 100);

// ───────── 아이템 대상 고르기 ─────────
function targetsAhead(room, me, count) {
  const others = racers(room).filter(p => p !== me && p.connected && !p.finished && !(p.flags & 2));
  let ahead = others.filter(p => p.d > me.d).sort((a, b) => a.d - b.d);
  if (!ahead.length) ahead = others.filter(p => p.d <= me.d).sort((a, b) => b.d - a.d); // 1등이면 바로 뒤 친구들
  return ahead.slice(0, count);
}

// ───────── 소켓 ─────────
io.on('connection', socket => {
  let room = null, me = null, isTeacher = false;

  socket.on('peek', (cls, ack) => {
    const r = rooms[cls]; if (!r || typeof ack !== 'function') return;
    ack({ maxNum: r.settings.maxNum, taken: Object.values(r.players).filter(p => p.connected).map(p => p.num), phase: r.phase });
  });

  socket.on('join', (data, ack) => {
    ack = typeof ack === 'function' ? ack : () => {};
    const r = rooms[data && data.cls]; const num = parseInt(data && data.num, 10);
    if (!r || !(num >= 1 && num <= r.settings.maxNum)) return ack({ ok: false, err: '번호를 다시 골라 주세요.' });
    let p = r.players[num];
    if (p && p.connected && p.socketId !== socket.id) return ack({ ok: false, err: '이미 들어온 번호예요. 선생님께 말해 주세요.' });
    if (!p) p = r.players[num] = { num, kart: 'red', inRace: false, d: 0, x: 0, flags: 0, correct: 0, answered: 0, coins: 0, hitsLanded: 0, blocks: 0, wrong: [] };
    if (data.kart) p.kart = String(data.kart).slice(0, 12);
    p.connected = true; p.socketId = socket.id;
    room = r; me = p;
    socket.join(r.id);
    const resume = r.race && p.inRace ? { course: r.race.course, laps: r.race.laps, items: r.race.items, questions: QUESTIONS.filter(q => r.settings.units.includes(q.u)), gatesPerLap: GATES_PER_LAP, d: p.d, correct: p.correct, answered: p.answered, coins: p.coins, finished: p.finished, started: r.phase === 'race' } : null;
    ack({ ok: true, state: roomState(r), score: r.scores[num] || null, resume, lastResults: r.phase === 'results' ? r.lastResults : null, traps: r.race ? r.race.traps : [] });
    broadcastState(r);
  });

  socket.on('setKart', k => { if (me) { me.kart = String(k).slice(0, 12); broadcastState(room); } });
  socket.on('myRecord', ack => {
    if (!me || typeof ack !== 'function') return;
    const ranking = rankList(room); const mine = ranking.find(x => x.n === me.num);
    ack({ score: room.scores[me.num] || null, rank: mine ? mine.rank : null, of: ranking.length, courses: COURSES.map(c => c.name) });
  });

  socket.on('p', a => { // [d, x, flags, coins]
    if (!me || !room || !room.race || !me.inRace || me.finished || !Array.isArray(a)) return;
    const d = +a[0]; if (!isFinite(d)) return;
    const now = Date.now();
    const maxStep = BASE_SPEED * 3 * Math.max(0.1, (now - me.lastPos) / 1000) + 2000; // 너무 큰 점프(조작) 막기
    me.d = Math.min(room.race.total, Math.max(me.d, Math.min(d, me.d + maxStep)));
    me.lastPos = now;
    me.x = Math.max(-100, Math.min(100, a[1] | 0));
    me.flags = a[2] & 7; me.coins = Math.max(0, Math.min(99, a[3] | 0));
  });

  socket.on('answer', a => {
    if (!me || !room || !room.race || !me.inRace) return;
    me.answered++;
    const gold = !!(a && a.gold);
    if (a && a.ok) { me.correct++; me.qpts = (me.qpts || 0) + (gold ? 4 : 2); }
    else { me.qpts = (me.qpts || 0) - (gold ? 2 : 1); if (a && a.id) me.wrong.push(+a.id); }
  });

  socket.on('finish', () => {
    if (!me || !room || !room.race || !me.inRace || me.finished || room.phase !== 'race') return;
    if (me.d < room.race.total - LAP_LEN * 0.5) return;
    me.finished = true; me.d = room.race.total; me.finishMs = Date.now() - room.race.startAt;
    const place = racers(room).filter(p => p.finished).length;
    if (place === 1) { room.race.firstFinishAt = Date.now(); room.race.endAt = Date.now() + AFTER_FIRST_MS; broadcastState(room); }
    feed(room, `${me.num}번 완주! (${place}등)`, place === 1 ? '🏆' : '🏁');
    socket.emit('finished', { place });
  });

  socket.on('useItem', it => {
    if (!me || !room || !room.race || !me.inRace || room.phase !== 'race' || !room.race.items) return;
    const type = it && it.type;
    if (type === 'banana') {
      const t = { id: room.race.trapId++, z: Math.max(0, me.d - 400) % LAP_LEN, x: Math.max(-100, Math.min(100, it.x | 0)), by: me.num, t: Date.now() };
      room.race.traps.push(t); if (room.race.traps.length > 40) room.race.traps.shift();
      io.to(room.id).emit('traps', room.race.traps);
      feed(room, `${me.num}번이 바나나를 놓았어요!`, '🍌');
    } else if (type === 'banana3') {
      for (const x of [-62, 0, 62]) room.race.traps.push({ id: room.race.trapId++, z: Math.max(0, me.d - 500) % LAP_LEN, x, by: me.num, t: Date.now() });
      while (room.race.traps.length > 40) room.race.traps.shift();
      io.to(room.id).emit('traps', room.race.traps);
      feed(room, `${me.num}번이 바나나 세 개로 길을 막았어요!`, '🍌');
    } else if (HIT_NAMES[type]) {
      const alive = racers(room).filter(p => p !== me && p.connected && !p.finished && !(p.flags & 2));
      let ts;
      if (type === 'balloon' || type === 'ice') ts = targetsAhead(room, me, 1);
      else if (type === 'ink' || type === 'reverse') ts = targetsAhead(room, me, type === 'ink' ? 3 : 2);
      else if (type === 'bolt') ts = alive.filter(p => p.d > me.d);
      else if (type === 'cloud') { const lead = alive.sort((a, b) => b.d - a.d)[0]; ts = lead && lead.d > me.d ? [lead] : targetsAhead(room, me, 1); }
      else if (type === 'tornado') ts = alive.filter(p => Math.abs(p.d - me.d) < 12000).sort((a, b) => Math.abs(a.d - me.d) - Math.abs(b.d - me.d)).slice(0, 3);
      else ts = [];
      for (const t of ts) io.to(t.socketId).emit('hit', { kind: type, from: me.num });
      const [icon, name] = HIT_NAMES[type];
      feed(room, ts.length ? `${me.num}번의 ${name}! → ${ts.map(t => t.num + '번').join(', ')}` : `${me.num}번의 ${name}! (맞은 친구 없음)`, icon);
    } else if (type === 'boost' || type === 'shield' || type === 'star') {
      const name = { boost: '부스터', shield: '방패', star: '무적 별' }[type];
      if (type === 'star') feed(room, `${me.num}번이 무적 별을 썼어요!`, '⭐');
    }
  });
  socket.on('trapHit', data => {
    if (!room || !room.race || !me || !me.inRace || me.finished || room.phase !== 'race') return;
    const id = data && typeof data === 'object' ? data.id : data;
    const blocked = !!(data && typeof data === 'object' && data.blocked);
    const t = room.race.traps.find(x => x.id === id); if (!t) return;
    room.race.traps = room.race.traps.filter(x => x.id !== id);
    io.to(room.id).emit('traps', room.race.traps);
    const owner = room.players[t.by];
    if (blocked) { me.blocks++; feed(room, `${me.num}번이 바나나를 막았어요!`, '🛡️'); }
    else { if(owner && owner !== me) owner.hitsLanded++; feed(room, `${me.num}번이 바나나에 미끄러졌어요!`, '🍌'); }
  });
  socket.on('gotHit', data => { // 맞았음 보고(방패로 막았는지)
    if (!room || !me || !data) return;
    const from = room.players[data.from];
    if (data.blocked) { me.blocks++; feed(room, `${me.num}번이 막아 냈어요!`, '🛡️'); }
    else if (from && from !== me) from.hitsLanded++;
  });

  // ───── 교사 ─────
  socket.on('teacherLogin', (data, ack) => {
    ack = typeof ack === 'function' ? ack : () => {};
    const pw = String((data && data.pw) || '');
    const a = Buffer.from(crypto.createHash('sha256').update(pw).digest('hex'));
    const b = Buffer.from(crypto.createHash('sha256').update(TEACHER_PASSWORD).digest('hex'));
    if (!crypto.timingSafeEqual(a, b)) return ack({ ok: false, err: '비밀번호가 맞지 않아요.' });
    const r = rooms[data.cls]; if (!r) return ack({ ok: false, err: '반을 골라 주세요.' });
    if (room && room !== r) { socket.leave(room.id); socket.leave(room.id + ':t'); }
    room = r; isTeacher = true;
    socket.join(r.id); socket.join(r.id + ':t');
    ack({ ok: true, state: roomState(r), history: r.history, lastResults: r.lastResults, courses: COURSES, questions: QUESTIONS.length, empty: !Object.keys(r.scores).length && !r.history.length });
  });
  const T = fn => (...args) => { if (isTeacher && room) fn(...args); };
  socket.on('settings', T(s => {
    const st = room.settings;
    if (Array.isArray(s.units)) st.units = s.units.map(Number).filter(u => u >= 1 && u <= 3);
    if (s.course !== undefined) st.course = s.course === 'auto' ? 'auto' : Math.max(0, Math.min(COURSES.length - 1, +s.course || 0));
    if (LENGTHS[s.length]) st.length = s.length;
    if (s.items !== undefined) st.items = !!s.items;
    if (s.maxNum) st.maxNum = Math.max(1, Math.min(40, +s.maxNum || 30));
    broadcastState(room); saveSoon();
  }));
  socket.on('start', T((_, ack) => {
    if (room.phase === 'race' || room.phase === 'countdown') return;
    const ok = startRace(room);
    if (typeof ack === 'function') ack({ ok, err: ok ? null : '들어온 학생이 없어요.' });
  }));
  socket.on('stop', T(() => { if (room.race) finishRace(room, 'teacher'); }));
  socket.on('toLobby', T(() => {
    if (room.race) return;
    for (const p of Object.values(room.players)) if (!p.connected) delete room.players[p.num];
    room.phase = 'lobby'; broadcastState(room); io.to(room.id).emit('toLobby');
  }));
  socket.on('kick', T(num => {
    const p = room.players[num]; if (!p) return;
    if (p.socketId) { const s = io.sockets.sockets.get(p.socketId); if (s) { s.emit('kicked'); s.leave(room.id); } }
    delete room.players[num]; broadcastState(room);
  }));
  socket.on('resetScores', T(() => { room.scores = {}; room.history = []; room.lastResults = null; broadcastState(room); io.to(room.id + ':t').emit('backup', { scores: {}, history: [] }); saveSoon(); }));
  socket.on('restore', T(data => {
    if (!data || typeof data.scores !== 'object') return;
    if (Object.keys(room.scores).length || room.history.length) return; // 서버에 기록이 있으면 덮어쓰지 않음
    room.scores = data.scores || {}; room.history = Array.isArray(data.history) ? data.history.slice(0, 30) : [];
    room.lastResults = room.history[0] || null;
    broadcastState(room); saveSoon();
  }));
  socket.on('getHistory', T(ack => { if (typeof ack === 'function') ack({ history: room.history }); }));

  socket.on('disconnect', () => {
    if (me && room && me.socketId === socket.id) {
      me.connected = false;
      if (!room.race && room.phase !== 'results') delete room.players[me.num];
      broadcastState(room);
    }
  });
});

server.listen(PORT, () => console.log('과학 카트 대폭주 서버 실행 중: ' + PORT));
