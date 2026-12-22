// Mesma interface em dois modos: LOCAL (servida pela placa, HTTP) e REMOTO (GitHub Pages, MQTT cifrado).
const $ = s => document.querySelector(s);
const LOCAL = location.protocol === 'http:';
const enc = new TextEncoder(), dec = new TextDecoder();
let busy = false, key, client, topic, lastStatus, online = false;
const waiting = new Map();

const b64 = u => btoa(String.fromCharCode(...u));
const unb64 = s => Uint8Array.from(atob(s), c => c.charCodeAt(0));
async function deriveKey(pass, device) {
  const base = await crypto.subtle.importKey('raw', enc.encode(pass), 'PBKDF2', false, ['deriveKey']);
  return crypto.subtle.deriveKey({ name: 'PBKDF2', hash: 'SHA-256', salt: enc.encode('fech:' + device), iterations: 100000 },
    base, { name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt']);
}
// Envelope: base64(iv 12 | texto cifrado | tag 16). O "kind" impede reaproveitar uma mensagem em outro tópico.
async function seal(kind, obj) {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const ct = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv, additionalData: enc.encode(kind) }, key, enc.encode(JSON.stringify(obj))));
  const out = new Uint8Array(12 + ct.length); out.set(iv); out.set(ct, 12);
  return b64(out);
}
async function open(kind, text) {
  const u = unb64(text);
  return JSON.parse(dec.decode(await crypto.subtle.decrypt({ name: 'AES-GCM', iv: u.slice(0, 12), additionalData: enc.encode(kind) }, key, u.slice(12))));
}

async function api(cmd, args = {}) {
  let r;
  if (LOCAL) {
    const res = await fetch('/api', { method: 'POST', headers: { 'X-Panel': '1' }, body: new URLSearchParams({ j: JSON.stringify({ cmd, ...args }) }) });
    r = await res.json();
  } else {
    if (!client || !client.connected) throw Error('Sem conexão com o servidor.');
    if (!online) throw Error('A placa está desconectada.');
    const id = b64(crypto.getRandomValues(new Uint8Array(9)));
    const msg = await seal('cmd', { id, ts: Date.now(), cmd, ...args });
    r = await new Promise((ok, fail) => {
      const t = setTimeout(() => { waiting.delete(id); fail(Error('A placa não respondeu. Confira o estado antes de repetir.')); }, 75000);
      waiting.set(id, x => { clearTimeout(t); ok(x); });
      client.publish(topic + 'cmd', msg, { qos: 1 });
    });
  }
  if (!r.ok) throw Error(r.error || 'Falhou.');
  return r;
}

const item = (title, sub, button) => {
  const li = document.createElement('li'), d = document.createElement('div');
  d.textContent = title;
  if (sub) { const m = document.createElement('small'); m.textContent = sub; d.append(m); }
  li.append(d); if (button) li.append(button); return li;
};
const fill = (ul, items, empty) => ul.replaceChildren(...(items.length ? items : [item(empty)]));
const ago = s => s < 60 ? s + ' s' : s < 3600 ? Math.round(s / 60) + ' min' : Math.round(s / 3600) + ' h';

const all = q => document.querySelectorAll(q);
const logItem = l => { const [when, ...what] = l.split(' - '); return item(what.join(' - '), when); };
let lockState = -1;
const LOCK_TEXT = l => l < 0 ? 'Estado desconhecido' : l ? 'Trancada' : 'Aberta';
function paintLock(l) {
  lockState = l;
  all('.lstate').forEach(e => e.textContent = LOCK_TEXT(l));
  $('#lockText').textContent = LOCK_TEXT(l); $('#cSec').textContent = LOCK_TEXT(l);
  $('#lockTile').dataset.on = l === 0;
  $('#lockTile').style.setProperty('--c', l === 0 ? 'var(--orange)' : 'var(--teal)');
  const icon = l === 0 ? '#i-unlock' : '#i-lock';
  $('#lockIcon use').setAttribute('href', icon); $('#knobIcon').setAttribute('href', icon);
  $('#sw').dataset.s = l; $('#sw').setAttribute('aria-checked', l === 0);
  if (!knob.held) knob.to(l < 0 ? .5 : l ? 0 : 1);
}
function show(s) {
  all('[data-lname]').forEach(e => e.textContent = s.name);
  if (!busy) paintLock(s.locked);
  const old = s.ts ? Math.round((Date.now() - s.ts) / 1000) : 0;
  all('[data-lage]').forEach(e => e.textContent = s.stateAge < 0 ? '' : 'atualizado há ' + ago(Math.max(0, s.stateAge + old)));
  $('#sBat').textContent = s.battery < 0 ? '-' : s.battery + '%';
  $('#sBat').className = s.battery >= 0 && s.battery < 30 ? 'bad' : '';
  $('#sSig').textContent = s.seen < 0 ? 'Sem sinal' : s.rssi > -70 ? 'Bom' : s.rssi > -85 ? 'Médio' : 'Fraco';
  $('#sNet').textContent = s.remote ? 'Ativo' : 'Inativo';
  env(s.env || {});
  const pill = $('#link-pill'), up = LOCAL || online;
  pill.textContent = LOCAL ? 'em casa' : up ? 'online' : 'offline';
  pill.className = 'pill ' + (up ? 'on' : 'off');
  fill($('#log'), (s.log || []).map(logItem), 'Nada ainda.');
}

// ---------- movimento (molas que partem do valor atual, para poder interromper) ----------
const still = matchMedia('(prefers-reduced-motion: reduce)');
function spring(apply, start) {
  const m = { x: start, v: 0, raf: 0, held: false, target: start };
  m.stop = () => { cancelAnimationFrame(m.raf); m.raf = 0; };
  m.set = x => { m.x = x; apply(x); };
  // damping 1 = sem quique; response = quão rápido chega, em segundos.
  m.to = (target, { velocity = m.v, damping = 1, response = .35, done } = {}) => {
    m.stop(); m.target = target;
    if (still.matches || document.hidden) { m.v = 0; m.set(target); done && done(); return; }
    const k = (2 * Math.PI / response) ** 2, c = 4 * Math.PI * damping / response;
    let last = performance.now(); m.v = velocity;
    const step = now => {
      let dt = Math.min(.064, (now - last) / 1000); last = now;
      for (; dt > 0; dt -= .004) { const h = Math.min(.004, dt); m.v += (-k * (m.x - target) - c * m.v) * h; m.x += m.v * h; }
      const span = Math.max(1, Math.abs(target));
      if (Math.abs(m.x - target) < span * .001 && Math.abs(m.v) < span * .02) { m.v = 0; m.raf = 0; m.set(target); done && done(); return; }
      apply(m.x); m.raf = requestAnimationFrame(step);
    };
    m.raf = requestAnimationFrame(step);
  };
  return m;
}
const project = v => v / 1000 * .998 / (1 - .998);               // onde o gesto iria parar
const rubber = (over, size) => over * size * .55 / (size + .55 * Math.abs(over));
// Arrasto 1:1 com histórico de velocidade. Retorna por onEnd se houve arrasto ou só um toque.
function drag(el, { onStart, onMove, onEnd }) {
  el.addEventListener('pointerdown', e => {
    if (e.button || el.disabled || e.target.closest('#close')) return;
    el.setPointerCapture(e.pointerId);
    const y0 = e.clientY, trail = [[e.timeStamp, e.clientY]];
    let moved = false;
    onStart();
    const move = ev => {
      trail.push([ev.timeStamp, ev.clientY]); if (trail.length > 5) trail.shift();
      if (Math.abs(ev.clientY - y0) > 8) moved = true;
      if (moved) onMove(ev.clientY - y0);
    };
    const end = ev => {
      el.removeEventListener('pointermove', move); el.removeEventListener('pointerup', end); el.removeEventListener('pointercancel', end);
      const [t0, a] = trail[0], [t1, b] = trail[trail.length - 1];
      onEnd(moved && ev.type === 'pointerup', t1 > t0 && ev.timeStamp - t1 < 80 ? (b - a) / (t1 - t0) * 1000 : 0, ev.type);
    };
    el.addEventListener('pointermove', move); el.addEventListener('pointerup', end); el.addEventListener('pointercancel', end);
  });
}

// interruptor grande da fechadura: 0 = trancada (embaixo), 1 = aberta (em cima)
const knob = spring(p => $('#sw').style.setProperty('--p', p), 0);
function lockAction(open) {
  if (busy) return;
  knob.to(open ? 1 : 0);
  const done = run(open ? 'Abrir' : 'Trancar', () => api(open ? 'unlock' : 'lock'));
  $('#sheet').classList.add('busy');
  $('#lockText').textContent = open ? 'Abrindo…' : 'Trancando…';
  all('.lstate').forEach(e => e.textContent = $('#lockText').textContent);
  done.then(() => { $('#sheet').classList.remove('busy'); paintLock(lockState); });
}
const toggle = () => { const open = lockState !== 0; if (!open || confirm('Abrir a fechadura?')) lockAction(open); };
{
  const sw = $('#sw'); let from = 0, travel = 1;
  drag(sw, {
    onStart() { knob.stop(); knob.held = true; from = knob.x; travel = sw.clientHeight - 132; },
    onMove(dy) { let p = from - dy / travel; if (p > 1) p = 1 + rubber(p - 1, 1) * .3; if (p < 0) p = rubber(p, 1) * .3; knob.set(p); },
    onEnd(moved, vy, type) {
      knob.held = false;
      if (type !== 'pointerup') { knob.to(from); return; }
      if (!moved) { toggle(); if (!busy) knob.to(from); return; }
      // É uma porta: vale a posição em que o dedo soltou, sem contar o impulso do gesto.
      const wantOpen = lockState !== 0, passed = wantOpen ? knob.x > .65 : knob.x < .35;
      knob.v = -vy / travel;
      if (passed) lockAction(wantOpen); else knob.to(from, { damping: .8 });
    },
  });
  sw.addEventListener('keydown', e => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); toggle(); } });
}

// painel deslizante
const sheetH = () => $('#sheet').offsetHeight;
const sheet = spring(y => { $('#sheet').style.transform = 'translateY(' + y + 'px)'; $('#scrim').style.opacity = .45 * Math.max(0, 1 - y / sheetH()); }, 0);
let opener;
function openSheet() {
  if ($('#sheet').hidden) { opener = document.activeElement; $('#sheet').hidden = false; $('#scrim').hidden = false; sheet.set(sheetH()); }
  sheet.to(0, { response: .35 });
  $('#close').focus({ preventScroll: true }); warm();
}
function closeSheet(velocity = 0) {
  sheet.to(sheetH(), { velocity, response: .3, done: () => { $('#sheet').hidden = true; $('#scrim').hidden = true; opener && opener.focus({ preventScroll: true }); } });
}
{
  let from = 0;
  drag($('#grab'), {
    onStart() { sheet.stop(); from = sheet.x; },
    onMove(dy) { const y = from + dy; sheet.set(y < 0 ? rubber(y, sheetH()) : y); },
    onEnd(moved, v) {
      if (!moved) { sheet.to(0); return; }
      if (sheet.x + project(v) > sheetH() / 2) closeSheet(v); else sheet.to(0, { velocity: v, damping: .8, response: .3 });
    },
  });
}
$('#close').onclick = () => closeSheet();
$('#scrim').onclick = () => closeSheet();
addEventListener('keydown', e => { if (e.key === 'Escape' && !$('#sheet').hidden) closeSheet(); });
$('#lockMore').onclick = openSheet; $('#chipSec').onclick = openSheet; $('#lockIcon').onclick = toggle;
$('#toSettings').onclick = () => { closeSheet(); sub = 'config'; location.hash = 'fechadura'; tabs(); };

// papel de parede próprio (fica só neste aparelho)
const wall = url => $('#wall').style.backgroundImage = url ? 'url(' + url + ')' : '';
wall(localStorage.getItem('wall'));
$('#wallReset').onclick = () => { localStorage.removeItem('wall'); wall(''); };
$('#wallFile').onchange = async e => {
  try {
    const img = await createImageBitmap(e.target.files[0]), k = Math.min(1, 1600 / Math.max(img.width, img.height));
    const c = document.createElement('canvas'); c.width = img.width * k; c.height = img.height * k;
    c.getContext('2d').drawImage(img, 0, 0, c.width, c.height);
    const url = c.toDataURL('image/jpeg', .8); localStorage.setItem('wall', url); wall(url);
  } catch { say('Não consegui usar essa foto.'); }
};

// ---------- sensores ----------
const num = (v, digits) => v.toLocaleString('pt-BR', { minimumFractionDigits: digits, maximumFractionDigits: digits });
function env(e) {
  const set = (k, text, on) => {
    const tile = $('[data-tile=' + k + ']');
    tile.hidden = text === undefined;
    if (text !== undefined) { $('[data-env=' + k + ']').textContent = text; tile.dataset.on = !!on; }
  };
  set('temp', e.temp === undefined ? undefined : num(e.temp, 1) + ' °C');
  set('hum', e.hum === undefined ? undefined : num(e.hum, 0) + '%');
  set('press', e.press === undefined ? undefined : num(e.press, 0) + ' hPa');
  set('motion', e.motion === undefined ? undefined : e.motion ? 'Movimento' : e.motionAgo < 0 ? 'Sem movimento' : 'Há ' + ago(e.motionAgo), e.motion);
  set('light', e.light === undefined ? undefined : e.light ? 'Claro' : 'Escuro', e.light);
  $('[data-noenv]').hidden = e.temp !== undefined;
  $('#cClima').textContent = e.temp === undefined ? 'Sem sensor' : num(e.temp, 1) + ' °C';
}

const SVG = 'http://www.w3.org/2000/svg';
const node = (tag, attrs, text) => { const e = document.createElementNS(SVG, tag); for (const k in attrs) e.setAttribute(k, attrs[k]); if (text !== undefined) e.textContent = text; return e; };
const before = m => m < 1 ? 'agora' : m < 60 ? 'há ' + m + ' min' : 'há ' + Math.floor(m / 60) + ' h' + (m % 60 ? ' ' + m % 60 + ' min' : '');
// Uma série por gráfico, eixo do tempo fixo em 24 h, com leitura ao passar o dedo ou o mouse.
function chart(box, points, color, unit) {
  if (points.length < 2) {
    const d = document.createElement('div'); d.className = 'empty';
    d.textContent = points.length ? 'Primeira leitura: ' + num(points[0][1], 1) + unit + '. O gráfico aparece a partir da segunda.' : 'Sem leituras. Ligue o sensor para começar o histórico.';
    box.replaceChildren(d); return;
  }
  const W = box.clientWidth || 300, H = 170, L = 34, R = 8, T = 22, B = 20;
  let lo = Math.floor(Math.min(...points.map(p => p[1])) - 1), hi = Math.ceil(Math.max(...points.map(p => p[1])) + 1);
  const x = m => L + (W - L - R) * (1 - Math.min(m, 1440) / 1440), y = v => T + (H - T - B) * (1 - (v - lo) / (hi - lo));
  const svg = node('svg', { viewBox: '0 0 ' + W + ' ' + H, role: 'img' });
  for (const v of [lo, (lo + hi) / 2, hi]) svg.append(node('line', { x1: L, x2: W - R, y1: y(v), y2: y(v), class: 'g' }), node('text', { x: L - 6, y: y(v) + 4, 'text-anchor': 'end' }, num(v, v % 1 ? 1 : 0)));
  for (const [m, label, anchor] of [[1440, '24 h atrás', 'start'], [720, '12 h', 'middle'], [0, 'agora', 'end']]) svg.append(node('text', { x: x(m), y: H - 4, 'text-anchor': anchor }, label));
  // Falhas de leitura interrompem a linha em vez de ligar os pontos.
  let d = '', last = null;
  for (const [m, v] of points) { d += (last === null || last - m > 15 ? 'M' : 'L') + x(m).toFixed(1) + ' ' + y(v).toFixed(1); last = m; }
  const end = points[points.length - 1];
  const cross = node('line', { y1: T, y2: H - B, class: 'g', visibility: 'hidden' });
  const dot = node('circle', { r: 4.5, fill: color, stroke: 'var(--card)', 'stroke-width': 2, cx: x(end[0]), cy: y(end[1]) });
  svg.append(cross, node('path', { d, fill: 'none', stroke: color, 'stroke-width': 2, 'stroke-linejoin': 'round', 'stroke-linecap': 'round' }), dot);
  const tip = document.createElement('div'); tip.className = 'tip'; tip.hidden = true;
  const move = ev => {
    const px = (ev.clientX - svg.getBoundingClientRect().left) * W / svg.getBoundingClientRect().width;
    const p = points.reduce((a, b) => Math.abs(x(b[0]) - px) < Math.abs(x(a[0]) - px) ? b : a);
    for (const [k, v] of [['x1', x(p[0])], ['x2', x(p[0])]]) cross.setAttribute(k, v);
    cross.setAttribute('visibility', 'visible'); dot.setAttribute('cx', x(p[0])); dot.setAttribute('cy', y(p[1]));
    tip.hidden = false; tip.textContent = num(p[1], 1) + unit + ' · ' + before(p[0]); tip.style.left = Math.min(Math.max(x(p[0]), 60), W - 60) + 'px';
  };
  svg.addEventListener('pointermove', move); svg.addEventListener('pointerdown', move);
  svg.addEventListener('pointerleave', () => { tip.hidden = true; cross.setAttribute('visibility', 'hidden'); dot.setAttribute('cx', x(end[0])); dot.setAttribute('cy', y(end[1])); });
  box.replaceChildren(svg, tip);
}
let hist = [];
function drawCharts() {
  if ($('[data-tab=sensores]').hidden) return;
  chart($('#cTemp'), hist.map(h => [h[0], h[1]]), 'var(--s2)', ' °C');
  chart($('#cHum'), hist.filter(h => h[2] !== null).map(h => [h[0], h[2]]), 'var(--s1)', '%');
  $('#tHist').replaceChildren(...hist.slice().reverse().map(h => {
    const tr = document.createElement('tr');
    for (const t of [before(h[0]), num(h[1], 1) + ' °C', h[2] === null ? '-' : num(h[2], 0) + '%']) { const td = document.createElement('td'); td.textContent = t; tr.append(td); }
    return tr;
  }));
}
async function loadSensors() {
  if (busy || document.hidden || $('#app').hidden || $('[data-tab=sensores]').hidden || (!LOCAL && !online)) return;
  try { const r = await api('sensors'); hist = r.hist || []; $('#usePir').checked = r.pir; $('#useLdr').checked = r.ldr; drawCharts(); } catch (e) { say(e.message); }
}
async function status() {
  if (!LOCAL) { if (lastStatus) show(lastStatus); return; }
  try { show(await api('status')); } catch (e) { const p = $('#link-pill'); p.textContent = 'sem contato'; p.className = 'pill off'; }
}
let toast;
function say(text, keep) { clearTimeout(toast); $('#msg').textContent = text; if (!keep) toast = setTimeout(() => $('#msg').textContent = '', 5000); }
async function run(label, fn) {
  if (busy) return;
  busy = true; document.querySelectorAll('button').forEach(b => b.disabled = true); say(label + '...', true);
  try { const r = await fn(); say(label + ': feito' + (r && r.ms ? ' em ' + (r.ms / 1000).toFixed(1).replace('.', ',') + ' s' : '') + '.'); } catch (e) { say(e.message); }
  busy = false; document.querySelectorAll('button').forEach(b => b.disabled = false); status();
}
const TITLES = { inicio: 'Minha Casa', fechadura: 'Fechadura', sensores: 'Clima', atividade: 'Atividade', ajustes: 'Ajustes' };
let sub = 'senhas';
function tabs() {
  const want = location.hash.slice(1), tab = TITLES[want] ? want : 'inicio';
  all('[data-tab]').forEach(d => d.hidden = d.dataset.tab !== tab);
  all('[data-sub]').forEach(d => d.hidden = d.dataset.sub !== sub);
  all('[data-go]').forEach(b => b.className = b.dataset.go === sub ? 'sel' : '');
  all('#nav a').forEach(a => a.className = a.hash === '#' + tab ? 'sel' : '');
  $('#title').textContent = TITLES[tab];
  loadSensors();
}
all('[data-go]').forEach(b => b.onclick = () => { sub = b.dataset.go; tabs(); });
addEventListener('resize', drawCharts);
setInterval(loadSensors, 60000);
addEventListener('hashchange', tabs);
function showApp() { $('#login').hidden = true; $('#app').hidden = false; $('#nav').hidden = false; tabs(); }
for (const id of ['usePir', 'useLdr']) $('#' + id).onchange = () => run('Salvar sensores', async () => { await api('sensors_set', { pir: $('#usePir').checked, ldr: $('#useLdr').checked }); });

document.querySelectorAll('[data-a]').forEach(b => b.onclick = () => run('Consultar', () => api(b.dataset.a)));
$('#alGet').onclick = () => run('Ler trancamento', async () => { $('#secs').value = (await api('autolock_get')).seconds; });
$('#alSet').onclick = () => run('Salvar trancamento', () => api('autolock_set', { seconds: Number($('#secs').value) }));
$('#sOn').onclick = () => run('Ligar som', () => api('sound_set', { on: true }));
$('#sOff').onclick = () => run('Desligar som', () => api('sound_set', { on: false }));
$('#tSync').onclick = () => run('Acertar relógio', () => api('time_sync'));

// Ao abrir a tela, a placa já vai conectando na fechadura, para o "Abrir" responder rápido.
let warmed = 0;
function warm() {
  if (busy || document.hidden || Date.now() - warmed < 60000 || (!LOCAL && !online)) return;
  warmed = Date.now();
  api('warm').catch(() => {});
}
document.addEventListener('visibilitychange', warm);

// senhas
const two = n => String(n).padStart(2, '0');
const lockDate = d => two(d.getFullYear() % 100) + two(d.getMonth() + 1) + two(d.getDate()) + two(d.getHours()) + two(d.getMinutes());
const inputDate = d => d.getFullYear() + '-' + two(d.getMonth() + 1) + '-' + two(d.getDate()) + 'T' + two(d.getHours()) + ':' + two(d.getMinutes());
$('#kind').onchange = () => {
  $('#dates').hidden = !['period', 'once'].includes($('#kind').value);
  $('#weekly').hidden = $('#kind').value !== 'week';
  if (!$('#dStart').value) { $('#dStart').value = inputDate(new Date()); $('#dEnd').value = inputDate(new Date(Date.now() + 86400000)); }
};
$('#pGen').onclick = () => { $('#code').value = String(crypto.getRandomValues(new Uint32Array(1))[0] % 1000000).padStart(6, '0'); };
let names = {};
async function loadNames() { names = (await api('names_get')).names || {}; }
const setName = async (key, name) => { await api('name_set', { key, name }); names[key] = name; };
const minutes = v => Number(v.slice(0, 2)) * 60 + Number(v.slice(3, 5));
const clock = m => two(Math.floor(m / 60)) + ':' + two(m % 60);
const btn = (text, fn, neutral) => { const b = document.createElement('button'); b.textContent = text; if (neutral) b.className = 'neutral'; b.onclick = fn; return b; };
const acts = (...bs) => { const d = document.createElement('div'); d.className = 'acts'; d.append(...bs); return d; };

$('#pAdd').onclick = () => run('Criar senha', async () => {
  const kind = $('#kind').value, code = $('#code').value, name = $('#cname').value.trim();
  let r;
  if (kind === 'week') {
    const m = minutes($('#wStart').value);
    r = await api('pass_week', { code, preset: Number($('#wPreset').value), hour: Math.floor(m / 60), minute: m % 60, hours: Number($('#wHours').value) });
  } else {
    const args = { code, kind };
    if (kind !== 'perm') { args.start = lockDate(new Date($('#dStart').value)); args.end = lockDate(new Date($('#dEnd').value)); }
    r = await api('pass_add', args);
  }
  if (name) await setName(code, name);
  return r;
});
async function listCodes() {
  await loadNames();
  const r = await api('pass_list');
  fill($('#codes'), r.codes.map(c => {
    const label = names[c.code] ? names[c.code] + ' · ' + c.code : c.code;
    const edit = btn('Editar', () => {
      const nova = prompt('Nova senha (deixe igual para manter):', c.code); if (nova === null) return;
      const name = prompt('Nome:', names[c.code] || ''); if (name === null) return;
      run('Salvar', async () => {
        if (nova !== c.code) { await api('pass_mod', { code: c.code, new: nova }); await setName(c.code, ''); }
        await setName(nova, name.trim()); await listCodes();
      });
    }, true);
    const li = item(label, ['', 'permanente', 'uso único', 'por período', 'semanal'][c.type] || '',
      acts(edit, btn('Apagar', () => confirm('Apagar a senha ' + label + '?') && run('Apagar senha', async () => { await api('pass_del', { code: c.code }); await setName(c.code, ''); li.remove(); }))));
    return li;
  }), 'Nenhuma senha.');
}
$('#pList').onclick = () => run('Carregar senhas', listCodes);
$('#admGet').onclick = () => run('Ler senha', async () => { $('#admOut').textContent = 'Atual: ' + (await api('admin_get')).code; });
$('#admSet').onclick = () => confirm('Trocar a senha de administrador da fechadura?') && run('Trocar senha de administrador', async () => {
  await api('admin_set', { code: $('#admNew').value }); $('#admNew').value = ''; $('#admOut').textContent = '';
});

// cartões e digitais
let editing;
function edit(type, x) {
  editing = { type, id: x.id };
  $('#editTitle').textContent = 'Editar ' + (names[x.id] || (type === 'finger' ? 'digital' : 'cartão'));
  $('#eName').value = names[x.id] || '';
  $('#editBox').hidden = false; $('#editBox').scrollIntoView({ behavior: 'smooth' });
}
async function listCred(type) {
  await loadNames();
  const r = await api('cred_list', { type });
  fill($(type === 'finger' ? '#fingers' : '#cards'), r.items.map((x, i) => {
    const label = names[x.id] || (type === 'finger' ? 'Digital ' : 'Cartão ') + (i + 1);
    const li = item(label, x.end ? 'de ' + (x.start || '-') + ' até ' + x.end : 'sempre válido',
      acts(btn('Editar', () => edit(type, x), true), btn('Apagar', () => confirm('Apagar ' + label + '?') && run('Apagar', async () => { await api('cred_del', { type, id_: x.id }); li.remove(); }))));
    return li;
  }), 'Nada cadastrado.');
}
for (const [type, what] of [['card', 'cartão'], ['finger', 'digital']]) {
  $('#' + type + 'List').onclick = () => run('Carregar', () => listCred(type));
  $('#' + type + 'Add').onclick = () => run(type === 'card' ? 'Aproxime o cartão na fechadura' : 'Encoste o dedo várias vezes', async () => {
    await api('cred_add', { type, name: $('#' + type + 'Name').value.trim() });
    $('#' + type + 'Name').value = ''; await listCred(type);
  });
}
function dayButtons(box) {
  ['Seg', 'Ter', 'Qua', 'Qui', 'Sex', 'Sáb', 'Dom'].forEach(d => { const b = document.createElement('button'); b.type = 'button'; b.textContent = d; b.onclick = () => b.classList.toggle('on'); box.append(b); });
}
const dayMask = box => [...box.children].reduce((m, b, i) => m | (b.classList.contains('on') ? 1 << i : 0), 0);
dayButtons($('#eDays')); dayButtons($('#pmDays'));
const eArgs = extra => ({ type: editing.type, id_: editing.id, ...extra });
$('#eSaveName').onclick = () => run('Salvar nome', async () => { await setName(editing.id, $('#eName').value.trim()); await listCred(editing.type); });
$('#eDates').onclick = () => run('Salvar validade', async () => {
  if (!$('#eStart').value || !$('#eEnd').value) throw Error('Preencha início e fim.');
  await api('cred_dates', eArgs({ start: lockDate(new Date($('#eStart').value)), end: lockDate(new Date($('#eEnd').value)) })); await listCred(editing.type);
});
$('#eForever').onclick = () => run('Tirar validade', async () => { await api('cred_dates', eArgs({})); await listCred(editing.type); });
$('#eWeek').onclick = () => run('Salvar horários', async () => {
  if (!dayMask($('#eDays'))) throw Error('Escolha pelo menos um dia.');
  return api('cred_week', eArgs({ days: dayMask($('#eDays')), from: minutes($('#eFrom').value), to: minutes($('#eTo').value) }));
});
$('#eNoWeek').onclick = () => run('Tirar restrição', () => api('cred_week', eArgs({ days: 0 })));

// som, modo passagem, relógio
$('#sGet').onclick = () => run('Ler som', async () => { const r = await api('sound_get'); if (r.volume) $('#vol').value = r.volume; $('#sOut').textContent = r.on ? 'Som ligado' : 'Som desligado'; });
$('#vSet').onclick = () => run('Salvar volume', () => api('volume_set', { level: Number($('#vol').value) }));
$('#pmSet').onclick = () => confirm('Nesses horários a porta poderá ficar destrancada. Ativar?') && run('Ativar modo passagem', () =>
  api('passage_set', { days: dayMask($('#pmDays')), from: minutes($('#pmFrom').value), to: minutes($('#pmTo').value) }));
$('#pmOff').onclick = () => run('Desligar modo passagem', async () => { await api('passage_clear'); $('#pmList').replaceChildren(); });
$('#pmGet').onclick = () => run('Ler horários', async () => {
  const r = await api('passage_list');
  fill($('#pmList'), r.items.map(x => item(['', 'Segunda', 'Terça', 'Quarta', 'Quinta', 'Sexta', 'Sábado', 'Domingo'][x.day] || 'Dia ' + x.day, clock(x.from) + ' às ' + clock(x.to))), 'Modo passagem desligado.');
});
$('#tGet').onclick = () => run('Ler relógio', async () => { $('#tOut').textContent = 'Fechadura: ' + (await api('time_get')).time; });
document.querySelectorAll('[data-clear]').forEach(b => b.onclick = () => {
  const word = prompt(b.textContent + '? Não há como desfazer. Digite APAGAR para confirmar.');
  if (word === 'APAGAR') run(b.textContent, () => api('clear_all', { what: Number(b.dataset.clear), confirm: word }));
});

// registro da fechadura
const EVENTS = { 1: 'Aberta pelo app', 4: 'Aberta por senha', 7: 'Senha errada', 8: 'Senhas apagadas', 14: 'Fechadura reiniciada', 15: 'Cartão cadastrado',
  17: 'Aberta por cartão', 18: 'Cartão apagado', 20: 'Aberta por digital', 21: 'Digital cadastrada', 22: 'Digital não reconhecida', 23: 'Digital apagada',
  25: 'Cartão recusado', 26: 'Comando por Bluetooth', 27: 'Aberta pela chave física', 28: 'Aberta pelo gateway', 29: 'Abertura forçada', 33: 'Trancada por digital',
  34: 'Trancada por senha', 35: 'Trancada por cartão', 36: 'Trancada pela chave física', 92: 'Aberta pela senha de administrador', 93: 'Senha criada' };
$('#lLoad').onclick = () => run('Buscar registros', async () => {
  await loadNames();
  const r = await api('locklog');
  fill($('#records'), r.records.slice().reverse().map(x => item(EVENTS[x.type] || 'Evento ' + x.type, [x.t, names[x.key] || x.who].filter(Boolean).join(' · '))), 'Nenhum registro.');
  $('#lLoad').textContent = r.more ? 'Buscar mais' : 'Buscar registros';
});

$('#iLoad').onclick = () => run('Ler placa', async () => {
  const r = await api('info');
  fill($('#about'), [['Wi-Fi', r.wifi + ' (' + r.wifiRssi + ' dBm)'], ['Endereço na rede', r.ip], ['Ligada há', ago(r.uptime)],
    ...(await api('lock_info').then(l => [['Fechadura', l.maker + ' ' + l.model], ['Firmware da fechadura', l.firmware]], () => [])),
    ['Memória livre', Math.round(r.heap / 1024) + ' KB'], ['Acesso remoto', r.remote ? 'conectado' : 'não conectado'], ['Temperatura do chip', Math.round(r.chipTemp) + ' °C'], ['Firmware de', r.built]].map(([a, b]) => item(a, b)), '');
});

$('#fPass').onsubmit = e => {
  e.preventDefault(); const f = e.target;
  if (f.n.value !== f.n2.value) { say('As senhas não conferem.'); return; }
  run('Trocar senha', async () => {
    await api('setpass', { new: f.n.value });
    if (!LOCAL) { sessionStorage.setItem('senha', f.n.value); key = await deriveKey(f.n.value, localStorage.getItem('d')); }
    f.reset();
    if (LOCAL) setTimeout(() => location.reload(), 1500);  // o navegador vai pedir a senha nova
  });
};

// ---------- modo local ----------
async function initLocal() {
  showApp(); $('#remoteBox').hidden = false; $('#otaBox').hidden = false; $('#dangerBox').hidden = false;
  $('#fwSend').onclick = () => run('Atualizar placa', async () => {
    const file = $('#fw').files[0];
    if (!file) throw Error('Escolha o arquivo .bin.');
    const body = new FormData(); body.append('fw', file);
    const r = await (await fetch('/update', { method: 'POST', headers: { 'X-Panel': '1' }, body })).json();
    if (!r.ok) throw Error(r.error);
    setTimeout(() => location.reload(), 12000);
  });
  try {
    const r = await api('remote_get'), f = $('#fRemote');
    f.host.value = r.host; f.user.value = r.user; f.url.value = r.url;
    $('#rstat').textContent = 'Código da placa: ' + r.device + (r.host ? (r.connected ? ' · conectada ao broker' : ' · sem conexão com o broker') : '');
    f.onsubmit = e => {
      e.preventDefault();
      run('Salvar acesso remoto', async () => {
        await api('remote_set', { host: f.host.value.trim(), user: f.user.value.trim(), pass: f.pass.value, url: f.url.value.trim() });
        $('#linkA').href = f.url.value.trim() + '#' + new URLSearchParams({ h: f.host.value.trim(), u: f.cuser.value.trim(), p: f.cpass.value, d: r.device });
        $('#link').hidden = false;
      });
    };
  } catch (e) { say(e.message); }
  status(); warm(); setInterval(() => busy || status(), 5000);
}

// ---------- modo remoto ----------
function loadScript(src) {
  return new Promise((ok, fail) => { const s = document.createElement('script'); s.src = src; s.onload = ok; s.onerror = fail; document.head.append(s); });
}
async function connect(senha) {
  const c = Object.fromEntries(['h', 'u', 'p', 'd'].map(k => [k, localStorage.getItem(k)]));
  key = await deriveKey(senha, c.d); topic = 'fech/' + c.d + '/';
  await loadScript('mqtt.min.js');
  client = mqtt.connect('wss://' + c.h + ':8084/mqtt', { username: c.u, password: c.p, clientId: 'web-' + crypto.randomUUID() });
  client.on('connect', () => { client.subscribe([topic + 'res', topic + 'sta', topic + 'online']); $('#msg').textContent = ''; });
  client.on('error', e => { $('#msg').textContent = 'Erro no broker: ' + e.message; });
  client.on('message', async (t, m) => {
    const kind = t.slice(topic.length), text = m.toString();
    if (kind === 'online') { online = text === '1'; status(); warm(); loadSensors(); return; }
    let obj;
    try { obj = await open(kind, text); } catch { $('#msg').textContent = 'Senha do painel incorreta.'; return; }
    if (kind === 'sta') { lastStatus = obj; status(); }
    else { const w = waiting.get(obj.id); if (w) { waiting.delete(obj.id); w(obj); } }
  });
  showApp(); $('#link-pill').textContent = 'conectando...';
}
function initRemote() {
  const h = new URLSearchParams(location.hash.slice(1));
  if (h.has('d')) { for (const k of ['h', 'u', 'p', 'd']) localStorage.setItem(k, h.get(k) || ''); history.replaceState(null, '', location.pathname); }
  const f = $('#fLogin'), known = !!localStorage.getItem('d');
  $('#conn').hidden = known;
  $('#forget').onclick = () => { localStorage.clear(); sessionStorage.clear(); location.reload(); };
  f.onsubmit = e => {
    e.preventDefault();
    if (!known) for (const k of ['h', 'u', 'p', 'd']) localStorage.setItem(k, f[k].value.trim());
    sessionStorage.setItem('senha', f.senha.value);
    connect(f.senha.value).catch(x => { $('#msg').textContent = x.message || 'Falha ao conectar.'; });
  };
  const s = sessionStorage.getItem('senha');
  if (s && known) connect(s); else $('#login').hidden = false;
  setInterval(() => busy || status(), 5000);
}
LOCAL ? initLocal() : initRemote();
