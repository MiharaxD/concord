import test from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import net from 'node:net';
import path from 'node:path';
import { mkdir, mkdtemp, readFile } from 'node:fs/promises';
import { WebSocket } from 'ws';
import { createConcord } from '../server.mjs';
import { parseInvite } from '../public/invites.js';

function inbox(ws) {
  const items = [], waiters = [];
  ws.on('message', (bytes, binary) => {
    const item = binary ? bytes : JSON.parse(bytes);
    const index = waiters.findIndex(entry => entry.predicate(item));
    if (index >= 0) { const [entry] = waiters.splice(index, 1); clearTimeout(entry.timer); entry.resolve(item); }
    else items.push(item);
  });
  const read = (predicate = () => true) => {
    const index = items.findIndex(predicate);
    if (index >= 0) return Promise.resolve(items.splice(index, 1)[0]);
    return new Promise((resolve, reject) => {
      const entry = { predicate, resolve, timer: setTimeout(() => { waiters.splice(waiters.indexOf(entry), 1); reject(new Error('Mensagem não chegou')); }, 2500) };
      waiters.push(entry);
    });
  };
  read.clear = () => { items.length = 0; };
  return read;
}
async function setup(t, options = {}) {
  const app = await createConcord({ port: 0, ...options }).listen();
  t.after(() => app.close());
  async function socket(role, token = role === 'host' ? app.hostToken : app.guestToken, profile = { name: 'Amigo' }, extra = {}, query = '') {
    const ws = new WebSocket(app.address.replace('http:', 'ws:') + '/socket' + query, { origin: app.address });
    const read = inbox(ws); await once(ws, 'open');
    const closed = once(ws, 'close');
    ws.send(JSON.stringify({ type: 'auth', role, token, profile, ...extra }));
    return { ws, read, closed, send: msg => ws.send(JSON.stringify(msg)) };
  }
  const api = (route, method = 'GET', extra = {}) => fetch(app.address + route, { method, headers: { 'x-concord-host': app.hostToken, ...extra } });
  return { app, socket, api };
}


test('Interface pública funciona; administração continua exclusiva do PC dono', async t => {
  const { app, api } = await setup(t);
  for (const file of ['/', '/app.js', '/room-media.js', '/invites.js', '/audio-meter.js', '/home-intro.js', '/room-motion.js', '/style.css']) assert.equal((await fetch(app.address + file)).status, 200);
  for (const headers of [{}, { 'x-concord-host': app.hostToken, 'cf-connecting-ip': '1.2.3.4' }, { 'x-concord-host': 'é'.repeat(43) }])
    assert.equal((await fetch(app.address + '/api/session', { headers })).status, 403);
  const data = await (await api('/api/session')).json(); assert.match(data.guestInvite, /#join=[\w-]{22}$/);
  assert.equal(data.public, false); assert.equal((await fetch(app.address + '/server.mjs')).status, 404);
});

test('Convite tem prévia com nome escapado/logo, sem chave nem conexão automática, e aparência chega ao participante', async t => {
  const { app, socket } = await setup(t, { publicUrl: 'https://quiet-river-blue-frog.trycloudflare.com' });
  const host = await socket('host', undefined, { name: 'Yuri <QA> "', photo: '', banner: 'data:image/jpeg;base64,YWJj', accentColor: '#AABBCC', accessToken: 'must-not-leak' });
  await host.read(msg => msg.type === 'welcome');
  const viewer = await socket('viewer'); const roster = await viewer.read(msg => msg.type === 'welcome');
  assert.equal(roster.members[0].banner, 'data:image/jpeg;base64,YWJj'); assert.equal(roster.members[0].accentColor, '#aabbcc');
  assert.equal(JSON.stringify(roster).includes('must-not-leak'), false);
  const response = await fetch(app.address + '/invite'); const html = await response.text();
  assert.match(html, /og:title" content="Entrar na sala de Yuri &lt;QA&gt; &quot;/);
  assert.match(html, /og:image" content="https:\/\/quiet-river-blue-frog\.trycloudflare\.com\/invite-icon\.png/);
  assert.equal(html.includes(app.guestToken), false); assert.match(response.headers.get('content-security-policy'), /connect-src 'none'/);
  assert.equal(response.headers.get('referrer-policy'), 'no-referrer');
  assert.equal((await fetch(app.address + '/invite-icon.png')).headers.get('content-type'), 'image/png');
  const old = await (await fetch(app.address + '/', { headers: { 'cf-connecting-ip': '1.2.3.4' } })).text(); assert.match(old, /og:title/);
  assert.match(await (await fetch(app.address + '/')).text(), /id="room-view"/);
  host.send({ type: 'profile', banner: 'https://evil.test', accentColor: 'red' });
  const updated = await viewer.read(msg => msg.type === 'room' && msg.members[0].banner === ''); assert.equal(updated.members[0].accentColor, '');
});
test('Chave curta não vira administrador; renovação remove todos e invalida ambas as chaves', async t => {
  const { app, socket, api } = await setup(t);
  const key = parseInvite((await (await api('/api/session')).json()).guestInvite).token, oldFull = app.guestToken;
  const impostor = await socket('host', key); assert.equal((await impostor.closed)[0], 4001);
  const a = await socket('viewer', key), b = await socket('viewer', key); await a.read(msg => msg.type === 'welcome'); await b.read(msg => msg.type === 'welcome');
  const fresh = await (await api('/api/invite', 'POST')).json(); assert.equal((await a.closed)[0], 4003); assert.equal((await b.closed)[0], 4003);
  for (const staleKey of [key, oldFull]) { const stale = await socket('viewer', staleKey); assert.equal((await stale.closed)[0], 4001); }
  const good = await socket('viewer', parseInvite(fresh.guestInvite).token); await good.read(msg => msg.type === 'welcome');
});
test('Sala mantém nomes/fotos, 8 pessoas e atualiza a lista na saída', async t => {
  const { socket } = await setup(t); const host = await socket('host', undefined, { name: 'Yuri' }); await host.read(msg => msg.type === 'welcome');
  const entries = [];
  for (let i = 0; i < 7; i++) { const member = await socket('viewer', undefined, { name: 'Pessoa ' + i, photo: i === 0 ? 'data:image/jpeg;base64,YWJj' : '' }); await member.read(msg => msg.type === 'welcome'); entries.push(member); }
  const roster = await host.read(msg => msg.type === 'room' && msg.members.length === 8); assert.equal(roster.members[1].name, 'Pessoa 0'); assert.equal(roster.members[1].photo, 'data:image/jpeg;base64,YWJj');
  const extra = await socket('viewer'); assert.equal((await extra.closed)[0], 4002);
  host.ws.close(); await host.closed;
  const reserved = await socket('viewer'); assert.equal((await reserved.closed)[0], 4002);
  const returning = await socket('host'); const returningRoster = await returning.read(msg => msg.type === 'welcome'); assert.equal(returningRoster.members.length, 8);
  entries[0].ws.close(); await entries[0].closed; const fewer = await returning.read(msg => msg.type === 'room' && msg.members.length === 7 && !msg.members.some(member => member.name === 'Pessoa 0')); assert.ok(!fewer.members.some(member => member.name === 'Pessoa 0'));
});
test('Sinalização é direcionada e servidor substitui identidade enviada pelo cliente', async t => {
  const { socket } = await setup(t); const host = await socket('host'); const hw = await host.read(msg => msg.type === 'welcome');
  const a = await socket('viewer'), aw = await a.read(msg => msg.type === 'welcome');
  const b = await socket('viewer'), bw = await b.read(msg => msg.type === 'welcome');
  a.send({ type: 'offer', to: bw.self, from: hw.self, sdp: 'offer-a' }); const msg = await b.read(msg => msg.type === 'offer');
  assert.equal(msg.from, aw.self); assert.equal(msg.sdp, 'offer-a');
  b.send({ type: 'answer', to: aw.self, sdp: 'answer-b' }); assert.equal((await a.read(msg => msg.type === 'answer')).from, bw.self);
});
test('Participantes publicam streams distintas; relay preserva origem/chunks e destinos', async t => {
  const { socket } = await setup(t); const host = await socket('host'); await host.read(msg => msg.type === 'welcome');
  const a = await socket('viewer'), aw = await a.read(msg => msg.type === 'welcome');
  const b = await socket('viewer'), bw = await b.read(msg => msg.type === 'welcome');
  for (const [publisher, id, chunk] of [[a, aw.self, Buffer.from([0,1,2,255])], [b, bw.self, Buffer.from([9,8,7])]]) {
    publisher.send({ type: 'stream-state', active: true, label: 'Janela' });
    await host.read(msg => msg.type === 'room' && msg.members.some(member => member.id === id && member.stream.active));
    publisher.send({ type: 'relay-start', from: 'host', to: ['host'], mime: 'video/webm;codecs=vp8' });
    assert.equal((await host.read(msg => msg.type === 'relay-start')).from, id);
    publisher.ws.send(chunk); const packet = await host.read(Buffer.isBuffer), length = packet[0];
    assert.equal(packet.subarray(1, length + 1).toString(), id); assert.deepEqual(packet.subarray(length + 1), chunk);
  }
  a.send({ type: 'stream-state', active: false }); const stopped = await host.read(msg => msg.type === 'room' && msg.members.find(member => member.id === aw.self)?.stream.active === false && msg.members.find(member => member.id === bw.self)?.stream.active);
  assert.equal(stopped.members.find(member => member.id === bw.self).stream.active, true);
});
test('Mídia sem stream ativa, convite inválido e segundo dono são rejeitados', async t => {
  const { socket } = await setup(t);
  const bad = await socket('viewer', 'é'.repeat(43)); assert.equal((await bad.closed)[0], 4001);
  const host = await socket('host'); await host.read(msg => msg.type === 'welcome');
  const second = await socket('host'); assert.equal((await second.closed)[0], 4002);
  const watcher = await socket('viewer'); await watcher.read(msg => msg.type === 'welcome'); watcher.ws.send(Buffer.from('sem captura')); assert.equal((await watcher.closed)[0], 4001);
});
test('Nome/foto maliciosos ficam como texto ou são descartados', async t => {
  const { socket } = await setup(t); const host = await socket('host'); await host.read(msg => msg.type === 'welcome');
  const member = await socket('viewer', undefined, { name: '<img onerror=alert(1)>', photo: 'data:image/svg+xml,<svg onload=alert(1)>' }); await member.read(msg => msg.type === 'welcome');
  const roster = await host.read(msg => msg.type === 'room' && msg.members.length === 2);
  assert.equal(roster.members[1].name, '<img onerror=alert(1)>'); assert.equal(roster.members[1].photo, '');
});
test('Origem externa não abre socket', async t => {
  const { app } = await setup(t); const ws = new WebSocket(app.address.replace('http:', 'ws:') + '/socket', { origin: 'https://outro.example' });
  await once(ws, 'error'); assert.notEqual(ws.readyState, WebSocket.OPEN);
});
test('Encerrar fecha preconexões sem HTTP', async () => {
  const app = await createConcord({ port: 0 }).listen(); const socket = net.connect(new URL(app.address).port, '127.0.0.1'); await once(socket, 'connect');
  const start = Date.now(); await app.close(); assert.ok(Date.now()-start < 2000); socket.destroy();
});
test('Preparação concorrente usa um processo; cancelar permite nova tentativa', async t => {
  await mkdir('test-results', { recursive: true }); const directory = await mkdtemp(path.resolve('test-results/tunnel-'));
  const file = path.join(directory, 'pids.txt'), previous = process.env.CONCORD_TEST_PID_FILE; process.env.CONCORD_TEST_PID_FILE = file;
  t.after(() => { if (previous === undefined) delete process.env.CONCORD_TEST_PID_FILE; else process.env.CONCORD_TEST_PID_FILE = previous; });
  const { api } = await setup(t, { cloudflared: process.execPath, tunnelCwd: path.resolve('tests/fixtures') });
  async function pids(count) {
    for (let i = 0; i < 100; i++) { const entries = await readFile(file, 'utf8').then(text => text.trim().split('\n').map(Number)).catch(() => []); if (entries.length >= count) return entries; await new Promise(resolve => setTimeout(resolve, 20)); }
    throw new Error('Processo de teste não iniciou');
  }
  const first = api('/api/tunnel', 'POST'), concurrent = api('/api/tunnel', 'POST'); const original = await pids(1);
  await new Promise(resolve => setTimeout(resolve, 100)); assert.equal((await pids(1)).length, 1);
  assert.equal((await api('/api/tunnel', 'DELETE')).status, 200); assert.equal((await first).status, 503); assert.equal((await concurrent).status, 503);
  assert.equal((await (await api('/api/session')).json()).public, false);
  const retry = api('/api/tunnel', 'POST'); const fresh = await pids(2); assert.notEqual(fresh[1], original[0]);
  await api('/api/tunnel', 'DELETE'); assert.equal((await retry).status, 503);
});

test('429 bloqueia novos processos e reabrir respeita o prazo sem afetar a sala', async t => {
  const directory = await mkdtemp(path.resolve('test-results/tunnel-rate-'));
  const file = path.join(directory, 'pids.txt'), previous = process.env.CONCORD_TEST_PID_FILE; process.env.CONCORD_TEST_PID_FILE = file;
  t.after(() => { if (previous === undefined) delete process.env.CONCORD_TEST_PID_FILE; else process.env.CONCORD_TEST_PID_FILE = previous; });
  // Node executes the fixture named "tunnel" using the real subprocess path.
  const fixture = path.resolve('tests/fixtures/tunnel-rate');
  // Isolate the working directory/cache by copying only the fixture script.
  const { copyFile } = await import('node:fs/promises'); await copyFile(path.join(fixture, 'tunnel'), path.join(directory, 'tunnel'));
  const first = await setup(t, { cloudflared: process.execPath, tunnelCwd: directory });
  const owner = await first.socket('host'); await owner.read(m => m.type === 'welcome');
  const responses = await Promise.all([first.api('/api/tunnel', 'POST'), first.api('/api/tunnel', 'POST')]);
  assert.ok(responses.every(res => res.status === 503));
  const session = await (await first.api('/api/session')).json();
  assert.equal(session.inviteError.code, 'RATE_LIMIT'); assert.ok(session.inviteError.retryAt > Date.now());
  for (let i = 0; i < 3; i++) assert.equal((await first.api('/api/tunnel', 'POST')).status, 503);
  assert.equal((await readFile(file, 'utf8')).trim().split('\n').length, 1, 'botão/API repetidos não criam processos');
  assert.equal(owner.ws.readyState, WebSocket.OPEN); assert.equal(session.members.length, 1);
  await first.app.close();
  const second = await setup(t, { cloudflared: process.execPath, tunnelCwd: directory });
  assert.equal((await second.api('/api/tunnel', 'POST')).status, 503);
  assert.equal((await (await second.api('/api/session')).json()).inviteError.retryAt, session.inviteError.retryAt);
  assert.equal((await readFile(file, 'utf8')).trim().split('\n').length, 1, 'reinício não burla limite');
});

test('Moderação: só o dono expulsa, muta para todos e bloqueia; convidado e ponte P2P não conseguem', async t => {
  const { socket } = await setup(t); const host = await socket('host'); await host.read(msg => msg.type === 'welcome');
  const voice = { features: ['camera', 'voice'] };
  const a = await socket('viewer', undefined, { name: 'A' }, { ...voice, resume: 'resume-key-a-0123456789' }), aw = await a.read(msg => msg.type === 'welcome');
  const b = await socket('viewer', undefined, { name: 'B' }, voice), bw = await b.read(msg => msg.type === 'welcome');
  const member = (msg, id) => msg.members.find(item => item.id === id);
  a.send({ type: 'stream-state', active: true, voice: true });
  await host.read(msg => msg.type === 'room' && member(msg, aw.self)?.stream.voice && member(msg, aw.self).stream.active);
  // A guest (or a P2P bridge with the owner's key) cannot moderate anyone.
  for (const action of ['kick', 'mute', 'block-share']) { b.send({ type: 'moderate', to: aw.self, action }); b.send({ type: 'moderate', to: 'host', action }); }
  const bridged = await socket('host', undefined, { name: 'X' }, {}, '?via=p2p'); assert.equal((await bridged.closed)[0], 4001);
  await new Promise(resolve => setTimeout(resolve, 200));
  assert.equal(a.ws.readyState, WebSocket.OPEN); assert.equal(host.ws.readyState, WebSocket.OPEN);
  await assert.rejects(host.read(msg => msg.type === 'room' && (member(msg, aw.self)?.forceMuted || member(msg, aw.self)?.shareBlocked)));
  {
    // Mute for everyone: voice reported off for every client, relay voice refused and dropped without closing.
    a.send({ type: 'relay-start', stream: 'voice', to: [bw.self], mime: 'audio/webm;codecs=opus' }); await b.read(msg => msg.type === 'relay-start' && msg.stream === 'voice');
    host.send({ type: 'moderate', to: aw.self, action: 'mute' });
    const muted = await b.read(msg => msg.type === 'room' && member(msg, aw.self)?.forceMuted);
    assert.equal(member(muted, aw.self).stream.voice, false); assert.equal(member(muted, aw.self).stream.active, true);
    assert.equal(member(await a.read(msg => msg.type === 'room' && member(msg, aw.self)?.forceMuted), aw.self).forceMuted, true, 'a pessoa vê que foi mutada');
    b.read.clear(); a.send({ type: 'stream-state', active: true, voice: true, muted: false });
    assert.equal(member(await b.read(msg => msg.type === 'room'), aw.self).stream.voice, false, 'não consegue desmutar sozinha');
    a.send({ type: 'relay-stream', stream: 'voice' }); a.ws.send(Buffer.from([1, 2, 3]));
    a.send({ type: 'relay-start', stream: 'voice', to: [bw.self], mime: 'audio/webm;codecs=opus' });
    await assert.rejects(b.read(msg => Buffer.isBuffer(msg) || msg.type === 'relay-start'));
    assert.equal(a.ws.readyState, WebSocket.OPEN);
    host.send({ type: 'moderate', to: aw.self, action: 'unmute' });
    const back = await b.read(msg => msg.type === 'room' && !member(msg, aw.self)?.forceMuted); assert.equal(member(back, aw.self).stream.voice, true);
    assert.equal((await a.read(msg => msg.type === 'fallback')).from, bw.self, 'relay da voz pede codificador novo ao desmutar');
  }
  // Blocking ends the share for everyone and keeps it off; media is dropped without closing the socket.
  host.send({ type: 'moderate', to: aw.self, action: 'block-share' });
  const blocked = await b.read(msg => msg.type === 'room' && member(msg, aw.self)?.shareBlocked);
  assert.equal(member(blocked, aw.self).stream.active, false); assert.equal(member(blocked, aw.self).stream.voice, true, 'voz continua');
  b.read.clear(); a.send({ type: 'stream-state', active: true, screen: true, voice: true });
  assert.equal(member(await b.read(msg => msg.type === 'room'), aw.self).stream.active, false);
  a.send({ type: 'relay-stream', stream: 'screen' }); a.ws.send(Buffer.from([4, 5])); await new Promise(resolve => setTimeout(resolve, 150));
  assert.equal(a.ws.readyState, WebSocket.OPEN);
  // Restrictions survive an automatic reconnect with the same key, not a new one.
  host.send({ type: 'moderate', to: aw.self, action: 'mute' }); await host.read(msg => msg.type === 'room' && member(msg, aw.self)?.forceMuted);
  a.ws.close(); await a.closed;
  const again = await socket('viewer', undefined, { name: 'A' }, { ...voice, resume: 'resume-key-a-0123456789' }), agw = await again.read(msg => msg.type === 'welcome');
  assert.equal(member(agw, agw.self).forceMuted, true); assert.equal(member(agw, agw.self).shareBlocked, true);
  const fresh = await socket('viewer', undefined, { name: 'C' }, { ...voice, resume: 'another-key-0123456789' }), fw = await fresh.read(msg => msg.type === 'welcome');
  assert.equal(member(fw, fw.self).forceMuted, undefined);
  host.send({ type: 'moderate', to: agw.self, action: 'allow-share' }); host.send({ type: 'moderate', to: agw.self, action: 'unmute' });
  await host.read(msg => msg.type === 'room' && !member(msg, agw.self)?.shareBlocked && !member(msg, agw.self)?.forceMuted);
  again.send({ type: 'stream-state', active: true, voice: true }); await host.read(msg => msg.type === 'room' && member(msg, agw.self)?.stream.active);
  // Kick: the person is told and the socket closes with a final code; the owner cannot be targeted.
  host.send({ type: 'moderate', to: 'host', action: 'kick' }); host.send({ type: 'moderate', to: bw.self, action: 'kick' });
  await b.read(msg => msg.type === 'kicked'); const [code, reason] = await b.closed; assert.equal(code, 4003); assert.match(String(reason), /removido/);
  await host.read(msg => msg.type === 'room' && !member(msg, bw.self)); assert.equal(host.ws.readyState, WebSocket.OPEN);
});
