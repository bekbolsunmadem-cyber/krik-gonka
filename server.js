const http = require('http'), fs = require('fs'), path = require('path'), crypto = require('crypto');
const { WebSocketServer } = require('ws');
const QRCode = require('qrcode');

const PORT = process.env.PORT || 3000;
const MAX_PLAYERS = 150, MAX_ROOMS = 200, TICK = 100;
const ANIMALS = ['🐎','🐓','🐪','🐕','🦊','🐇','🐢','🐑','🐄','🐖','🐅','🦔','🦃','🐘','🦓','🐁'];
const TEAMS = [
  { name: 'Красные', color: '#ff5a4f', icon: '🐎' }, { name: 'Жёлтые', color: '#ffc928', icon: '🐪' },
  { name: 'Синие', color: '#4db5ff', icon: '🐅' }, { name: 'Зелёные', color: '#6fdc6a', icon: '🐓' }
];
const rooms = new Map();
// канат всегда тянут две команды, остальные игры берут настройки ведущего
const tm = r => r.game === 'tug' ? 2 : r.teams, md = r => r.game === 'tug' ? 'teams' : r.mode;
const page = f => fs.readFileSync(path.join(__dirname, 'public', f));
const PAGES = { screen: page('screen.html'), play: page('play.html') };

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://x');
  const html = b => { res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-cache' }); res.end(b); };
  if (url.pathname === '/') return html(PAGES.screen);
  if (/^\/p\/\d{4}$/.test(url.pathname)) return html(PAGES.play);
  const g = url.pathname.match(/^\/game\/(\d{4})$/);
  if (g) { res.writeHead(200, { 'content-type': 'application/json', 'cache-control': 'no-store' }); return res.end(JSON.stringify({ game: (rooms.get(g[1]) || { game: 'scream' }).game })); }
  if (url.pathname === '/health') return res.end('ok');
  const m = url.pathname.match(/^\/qr\/(\d{4})\.svg$/);
  if (m) {
    const proto = (req.headers['x-forwarded-proto'] || 'http').split(',')[0];
    const base = process.env.PUBLIC_URL || `${proto}://${req.headers.host}`;
    try {
      const svg = await QRCode.toString(`${base.replace(/\/$/, '')}/p/${m[1]}`, { type: 'svg', margin: 2 });
      res.writeHead(200, { 'content-type': 'image/svg+xml' }); return res.end(svg);
    } catch { res.writeHead(500); return res.end(); }
  }
  res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' }); res.end('Страница не найдена');
});

const wss = new WebSocketServer({ server, maxPayload: 2048 });
const send = (ws, o) => { if (ws && ws.readyState === 1) ws.send(JSON.stringify(o)); };
const online = r => [...r.players.values()].filter(p => p.ws);

function newRoom() {
  let code; do code = String(crypto.randomInt(1000, 10000)); while (rooms.has(code));
  const r = { code, token: crypto.randomBytes(16).toString('hex'), host: null, players: new Map(), phase: 'lobby',
    game: 'scream', mode: 'teams', pick: 'self', teams: 4, length: 20, racers: [], touched: Date.now(), n: 0 };
  rooms.set(code, r); return r;
}
// в командном режиме новичок попадает туда, где меньше людей
function smallestTeam(r) {
  const c = Array(tm(r)).fill(0);
  online(r).forEach(p => { if (p.team >= 0 && p.team < tm(r)) c[p.team]++; });
  return c.indexOf(Math.min(...c));
}
// выбор гостя помним отдельно для 2, 3 и 4 команд, остальных раскладываем поровну
function reteam(r) {
  const k = tm(r), ps = online(r);
  ps.forEach(p => { p.team = r.pick === 'self' && p.want[k] !== undefined ? p.want[k] : -1; });
  ps.forEach(p => { if (p.team < 0) p.team = smallestTeam(r); });
}
function identity(r, p) {
  const t = TEAMS[p.team] || TEAMS[0];
  const x = md(r) === 'teams' ? { icon: t.icon, team: t.name, color: t.color } : { icon: p.icon, team: null, color: '#ffc928' };
  return { ...x, game: r.game, ready: p.ready };
}
const phone = (r, p) => ({ ...identity(r, p), teamNo: p.team, pick: md(r) === 'teams' && r.pick === 'self' ? tm(r) : 0 });
function lobby(r) {
  send(r.host, { t: 'lobby', phase: r.phase, game: r.game, pick: r.pick, mode: r.mode, teams: r.teams, length: r.length,
    players: online(r).map(p => ({ id: p.pub, name: p.name, ready: p.ready, ...identity(r, p) })) });
}
function tellPlayers(r, extra) {
  online(r).forEach(p => send(p.ws, { t: 'state', phase: r.phase, name: p.name, ...phone(r, p), ...extra }));
}
function start(r) {
  const ready = online(r).filter(p => p.ready);
  if (!ready.length || (r.phase !== 'lobby' && r.phase !== 'done')) return;
  if (md(r) === 'teams') {
    r.racers = TEAMS.slice(0, tm(r)).map((t, i) => ({ id: 't' + i, team: i, name: t.name, icon: t.icon, color: t.color }))
      .filter(x => r.game === 'tug' || ready.some(p => p.team === x.team));
  } else r.racers = ready.map(p => ({ id: p.pub, name: p.name, icon: p.icon, color: '#ffc928' }));
  r.racers.forEach(x => { x.pos = 0; x.level = 0; x.finish = 0; if (r.game === 'shake') x.icon = '🚀'; });
  ready.forEach(p => { p.level = 0; p.sum = 0; });
  r.phase = 'countdown'; r.rope = 0; r.goAt = Date.now() + 4000; r.endAt = 0;
  send(r.host, { t: 'countdown', game: r.game, racers: r.racers }); tellPlayers(r);
}
function finish(r) {
  r.phase = 'done';
  const rank = [...r.racers].sort((a, b) => (a.finish || Infinity) - (b.finish || Infinity) || b.pos - a.pos);
  const loud = online(r).filter(p => p.sum).sort((a, b) => b.sum - a.sum).slice(0, 3).map(p => p.name);
  send(r.host, { t: 'done', rank: rank.map(x => ({ name: x.name, icon: x.icon, color: x.color, pos: Math.round(x.pos) })),
    loudest: md(r) === 'teams' && loud.length ? loud.join(', ') : null });
  online(r).forEach(p => {
    const place = rank.findIndex(x => x.id === (md(r) === 'teams' ? 't' + p.team : p.pub)) + 1;
    send(p.ws, { t: 'state', phase: 'done', place, of: rank.length, name: p.name, ...phone(r, p) });
  });
}
function step(r, now, dt) {
  if (r.phase === 'countdown' && now >= r.goAt) { r.phase = 'race'; r.startAt = now; send(r.host, { t: 'go' }); tellPlayers(r); }
  if (r.phase !== 'race') return;
  const ps = online(r);
  ps.forEach(p => { if (now - p.levelAt > 900) p.level = 0; p.sum += p.level * dt; });
  for (const x of r.racers) {
    if (x.team !== undefined) {
      const m = ps.filter(p => p.ready && p.team === x.team);
      x.level = m.length ? m.reduce((s, p) => s + p.level, 0) / m.length : 0; // среднее: размер команды не даёт форы
    } else { const p = ps.find(p => p.pub === x.id); x.level = p ? p.level : 0; }
    if (r.game !== 'tug' && !x.finish) { x.pos = Math.min(100, x.pos + x.level * dt * 100 / r.length); if (x.pos >= 100) x.finish = now; }
  }
  if (r.game === 'tug') {
    const [a, b] = r.racers, d = b.level - a.level;
    if (!a.finish && !b.finish) r.rope = Math.max(-100, Math.min(100, r.rope + d / (Math.abs(d) + 0.15) * dt * 250 / r.length));
    a.pos = r.rope ? 50 - r.rope / 2 : 0; b.pos = r.rope ? 50 + r.rope / 2 : 0;
    if (r.rope <= -100) a.finish = a.finish || now;
    if (r.rope >= 100) b.finish = b.finish || now;
  }
  const done = r.racers.filter(x => x.finish).length;
  if (done && !r.endAt) r.endAt = now + (r.game === 'tug' ? 800 : 6000);
  send(r.host, { t: 'tick', left: Math.max(0, Math.ceil((r.startAt + 60000 - now) / 1000)),
    r: r.racers.map(x => [x.id, +x.pos.toFixed(1), +x.level.toFixed(2), x.finish ? 1 : 0]) });
  if (done === r.racers.length || (r.endAt && now >= r.endAt) || now - r.startAt > 60000) finish(r);
}
let last = Date.now();
setInterval(() => {
  const now = Date.now(), dt = Math.min(0.5, (now - last) / 1000); last = now;
  for (const [c, r] of rooms) {
    step(r, now, dt);
    if (r.host || online(r).length) r.touched = now;
    else if (now - r.touched > 3 * 3600e3) rooms.delete(c);
  }
}, TICK);

wss.on('connection', ws => {
  let room = null, player = null, isHost = false;
  ws.alive = true; ws.on('pong', () => ws.alive = true); ws.on('error', () => {});
  ws.on('message', raw => {
    let m; try { m = JSON.parse(raw); } catch { return; }
    if (!m || typeof m !== 'object') return;
    if (m.t === 'host' && !room) {
      const old = rooms.get(String(m.code));
      if (old && old.token === m.token) room = old;
      else { if (rooms.size >= MAX_ROOMS) return send(ws, { t: 'error', text: 'Сервер занят, попробуйте позже' }); room = newRoom(); }
      isHost = true; const prev = room.host; room.host = ws; if (prev && prev !== ws) { send(prev, { t: 'replaced' }); prev.close(); }
      send(ws, { t: 'room', code: room.code, token: room.token });
      if (room.phase === 'race' || room.phase === 'countdown') { send(ws, { t: 'countdown', game: room.game, racers: room.racers }); if (room.phase === 'race') send(ws, { t: 'go' }); }
      else { room.phase = 'lobby'; lobby(room); }
      return;
    }
    if (m.t === 'join' && !room) {
      const r = rooms.get(String(m.code));
      if (!r) return send(ws, { t: 'error', text: 'Игра не найдена. Отсканируйте QR с экрана ещё раз' });
      const key = String(m.key || '').slice(0, 64); if (!key) return;
      const name = String(m.name || '').replace(/[\u0000-\u001f\u200b-\u200f\u202a-\u202e]/g, '').trim().slice(0, 16) || 'Гость';
      player = r.players.get(key);
      if (!player) {
        if (online(r).length >= MAX_PLAYERS) return send(ws, { t: 'error', text: 'Мест больше нет' });
        player = { pub: 'p' + (++r.n), icon: ANIMALS[r.n % ANIMALS.length], team: smallestTeam(r), ready: false, level: 0, sum: 0, levelAt: 0, want: {} };
        r.players.set(key, player);
      }
      if (player.kicked) { player = null; return send(ws, { t: 'error', text: 'Ведущий убрал вас из игры' }); }
      if (player.team >= tm(r)) player.team = smallestTeam(r);
      const prev = player.ws; player.ws = ws; if (prev && prev !== ws) prev.close();
      player.name = name; player.ready = false; room = r;
      send(ws, { t: 'state', phase: r.phase, name, ...phone(r, player) }); lobby(r); return;
    }
    if (!room) return;
    if (player) {
      if (m.t === 'ready') { player.ready = true; lobby(room); }
      if (m.t === 'team' && (room.phase === 'lobby' || room.phase === 'done') && Number.isInteger(m.team) && m.team >= 0 && m.team < phone(room, player).pick) {
        player.team = player.want[tm(room)] = m.team;
        send(ws, { t: 'state', phase: room.phase, name: player.name, ...phone(room, player) }); lobby(room);
      }
      if (m.t === 'level' && room.phase === 'race') {
        const v = Number(m.v); if (!Number.isFinite(v)) return;
        player.level = Math.max(0, Math.min(1, v)); player.levelAt = Date.now();
      }
    } else if (isHost && room.host === ws) {
      const idle = room.phase === 'lobby' || room.phase === 'done';
      if (m.t === 'settings' && idle) {
        if (['scream', 'shake', 'tug'].includes(m.game) && m.game !== room.game) {
          const was = tm(room); room.game = m.game; if (was !== tm(room)) reteam(room);
          room.phase = 'lobby'; room.players.forEach(p => { p.ready = false; }); // телефон подтвердит готовность, когда включит нужный датчик
        }
        if (m.mode === 'solo' || m.mode === 'teams') room.mode = m.mode;
        if ([2, 3, 4].includes(m.teams)) room.teams = m.teams;
        if ([10, 20, 35].includes(m.length)) room.length = m.length;
        if (m.pick === 'self' || m.pick === 'even') room.pick = m.pick;
        if (m.mode === 'teams' || m.teams || m.pick) reteam(room);
        lobby(room); tellPlayers(room);
      }
      if (m.t === 'start') start(room);
      if (m.t === 'lobby') { room.phase = 'lobby'; lobby(room); tellPlayers(room); }
      if (m.t === 'kick' && idle) for (const p of room.players.values()) if (p.pub === m.id) {
        p.kicked = true; send(p.ws, { t: 'error', text: 'Ведущий убрал вас из игры' }); if (p.ws) p.ws.close();
      }
    }
  });
  ws.on('close', () => {
    if (player && player.ws === ws) { player.ws = null; player.level = 0; lobby(room); }
    if (isHost && room.host === ws) room.host = null;
  });
});
setInterval(() => wss.clients.forEach(ws => { if (!ws.alive) return ws.terminate(); ws.alive = false; ws.ping(); }), 25000);
server.listen(PORT, () => console.log('Крик-гонка запущена: http://localhost:' + PORT));
