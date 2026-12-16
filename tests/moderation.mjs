import assert from 'node:assert/strict';
import path from 'node:path';
import { mkdir } from 'node:fs/promises';
import { pathToFileURL } from 'node:url';
const { _electron } = await import(process.env.PLAYWRIGHT_MODULE ? pathToFileURL(process.env.PLAYWRIGHT_MODULE).href : 'playwright');
// Separate voice/stream volumes per person and the owner's tools in the participant context menu.
const root = process.cwd(), apps = [], pages = [];
const run = path.join(root, 'test-results', 'moderation-' + Date.now()); await mkdir(run, { recursive: true });
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const check = text => console.log('OK', text);
async function launch(name) {
  const app = await _electron.launch({ executablePath: process.env.CONCORD_EXE || path.join(root, 'node_modules/electron/dist/electron.exe'),
    args: [...(process.env.CONCORD_EXE ? [] : [root]), '--mute-audio', '--use-fake-device-for-media-stream'], env: { ...process.env, CONCORD_DATA_DIR: path.join(run, name) }, timeout: 45000 });
  apps.push(app);
  const page = await app.firstWindow(); pages.push(page); page.setDefaultTimeout(20000);
  page.on('pageerror', error => console.error('PAGE ERROR:', error.message));
  await page.locator('#name-picker[open]').waitFor(); await page.locator('#display-name').fill(name); await page.locator('#save-name').click();
  await page.evaluate(() => { const PC = RTCPeerConnection; window.testPeers = []; window.RTCPeerConnection = class extends PC { constructor(...args) { super(...args); window.testPeers.push(this); } }; });
  return { app, page };
}
const level = (page, id) => page.evaluate(async id => {
  const audio = document.querySelector(`#voice-audio audio[data-voice="${id}"]`); if (!audio) return -1;
  const stream = audio.srcObject || audio.captureStream(); const track = stream.getAudioTracks()[0]; if (!track) return -1;
  const context = new AudioContext(); await context.resume();
  const analyser = context.createAnalyser(); context.createMediaStreamSource(new MediaStream([track])).connect(analyser);
  let best = 0; const samples = new Float32Array(analyser.fftSize);
  for (let i = 0; i < 10; i++) { await new Promise(resolve => setTimeout(resolve, 100)); analyser.getFloatTimeDomainData(samples); best = Math.max(best, Math.sqrt(samples.reduce((sum, value) => sum + value * value, 0) / samples.length)); }
  await context.close(); return best;
}, id);
async function waitLevel(page, id, test, message) {
  for (let i = 0; i < 30; i++) { const value = await level(page, id); if (test(value)) return value; await sleep(500); }
  throw new Error(message + ' (nível ' + await level(page, id) + ')');
}
const join = async (page, invite) => {
  await page.locator('#join-room-nav').click(); await page.locator('#join-input').fill(invite); await page.locator('#join-button').click();
  await page.waitForFunction(() => document.body.dataset.connected === 'true'); await page.locator('#bar-mic[aria-pressed="true"]').waitFor();
};
const selfId = page => page.evaluate(() => document.querySelector('#audience-list .audience-me').dataset.member);
const menu = page => page.locator('#member-menu:not([hidden])');
const openMenu = async (page, selector) => { await page.locator(selector).click({ button: 'right' }); await menu(page).waitFor(); };
const item = (page, text) => page.locator('#member-menu .member-menu-item', { hasText: text });
const setRange = (locator, value) => locator.evaluate((element, value) => { element.value = String(value); element.dispatchEvent(new Event('input', { bubbles: true })); }, value);
const media = (page, id) => page.evaluate(id => {
  const voice = document.querySelector(`#voice-audio audio[data-voice="${id}"]`), video = document.querySelector(`#streams-grid .stream-tile[data-member="${id}"] video`);
  return { voice: voice && { volume: voice.volume, muted: voice.muted, transport: voice.dataset.transport }, video: video && { volume: video.volume, muted: video.muted, transport: video.dataset.transport } };
}, id);
const close = (a, b) => Math.abs(a - b) < .001;
try {
  const host = await launch('Yuri'), ana = await launch('Ana'), bia = await launch('Bia');
  await host.page.locator('#create-room').click(); await host.page.waitForFunction(() => document.body.dataset.connected === 'true');
  const invite = (await host.page.evaluate(() => window.concord.session())).guestInvite;
  await join(ana.page, invite); await join(bia.page, invite);
  const anaId = await selfId(ana.page), biaId = await selfId(bia.page);
  await host.page.locator('#bar-screen').click(); await host.page.locator('#choose-source').click(); await host.page.locator('#tab-screens').click(); await host.page.locator('.share-source').first().click(); await host.page.locator('#start-button').click();
  await host.page.locator('#bar-screen[aria-pressed="true"]').waitFor();
  await ana.page.waitForFunction(() => document.querySelector('#streams-grid .stream-tile[data-member="host"] video')?.dataset.transport === 'direct' && document.querySelector('#voice-audio audio[data-voice="host"]')?.dataset.transport === 'direct');
  check('Três pessoas na sala; o dono transmite a tela e todos se ouvem.');

  // Context menu: profile, two volumes, no owner tools for a guest, never outside the window.
  await openMenu(ana.page, '#audience-list [data-member="host"]');
  assert.equal(await menu(ana.page).locator('#member-menu-name').textContent(), 'Yuri');
  assert.match(await menu(ana.page).locator('.member-menu-ident small').textContent(), /Criou a sala · Transmitindo/);
  assert.equal(await menu(ana.page).locator('input[type=range]').count(), 2);
  assert.deepEqual(await menu(ana.page).locator('.audio-row-head span:first-child').allTextContents(), ['Volume de voz', 'Volume da transmissão']);
  for (const text of ['Mutar para todos', 'Bloquear transmissão', 'Expulsar']) assert.equal(await item(ana.page, text).count(), 0, 'convidado não vê ' + text);
  const voiceSlider = menu(ana.page).locator('input[data-audio-kind="voice"]'), streamSlider = menu(ana.page).locator('input[data-audio-kind="stream"]');
  await setRange(voiceSlider, .3);
  let state = await media(ana.page, 'host');
  assert.ok(close(state.voice.volume, .8 * .3) && close(state.video.volume, .8), 'voz em 30% sem mexer na transmissão: ' + JSON.stringify(state));
  await setRange(streamSlider, .5); state = await media(ana.page, 'host');
  assert.ok(close(state.voice.volume, .24) && close(state.video.volume, .4), 'transmissão em 50% sem mexer na voz: ' + JSON.stringify(state));
  await menu(ana.page).locator('button[data-audio-kind="stream"]').click(); state = await media(ana.page, 'host');
  assert.equal(state.video.muted, true); assert.equal(state.voice.muted, false, 'mutar a transmissão não muta a voz');
  assert.equal(await ana.page.locator('#streams-grid .stream-tile[data-member="host"] .tile-volume button').getAttribute('aria-pressed'), 'true', 'botão do quadro acompanha');
  await menu(ana.page).locator('button[data-audio-kind="voice"]').click(); await menu(ana.page).locator('button[data-audio-kind="stream"]').click(); state = await media(ana.page, 'host');
  assert.equal(state.voice.muted, true); assert.equal(state.video.muted, false, 'desmutar a transmissão mantém a voz mutada');
  assert.equal(await menu(ana.page).locator('.audio-row-value').allTextContents().then(values => values.join('|')), 'Silenciado|50%');
  await ana.page.keyboard.press('Escape'); await menu(ana.page).waitFor({ state: 'detached' });
  await ana.page.evaluate(() => { const row = document.querySelector('#audience-list [data-member="host"]'); row.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: innerWidth - 2, clientY: innerHeight - 2 })); });
  const box = await menu(ana.page).evaluate(element => { const rect = element.getBoundingClientRect(); return { left: rect.left, top: rect.top, right: rect.right, bottom: rect.bottom, width: innerWidth, height: innerHeight }; });
  assert.ok(box.left >= 0 && box.top >= 0 && box.right <= box.width && box.bottom <= box.height, 'menu dentro da janela: ' + JSON.stringify(box));
  await item(ana.page, 'Ver perfil').click(); await ana.page.locator('#member-profile[open]').waitFor();
  assert.equal(await ana.page.locator('#member-volumes input[data-audio-kind="voice"]').inputValue(), '0.3');
  assert.equal(await ana.page.locator('#member-volumes button[data-audio-kind="voice"]').getAttribute('aria-pressed'), 'true');
  await ana.page.keyboard.press('Escape'); await ana.page.locator('#member-profile').waitFor({ state: 'hidden' });
  check('Menu mostra perfil e volumes de voz e transmissão independentes (volume e mudo), sincronizados com o quadro e o perfil; não sai da janela.');

  // Keyboard: Shift+F10 / menu key open it at the focused person, arrows move, Esc closes and returns focus.
  await ana.page.locator('#audience-list [data-member="host"]').focus(); await ana.page.keyboard.press('Shift+F10'); await menu(ana.page).waitFor();
  assert.equal(await ana.page.evaluate(() => document.getElementById('member-menu').contains(document.activeElement)), true);
  await ana.page.keyboard.press('ArrowDown'); await ana.page.keyboard.press('ArrowUp');
  await ana.page.keyboard.press('m'); assert.equal(await ana.page.locator('#sound-button').getAttribute('aria-pressed'), 'false', 'atalho M não vaza do menu');
  await ana.page.keyboard.press('Escape'); await menu(ana.page).waitFor({ state: 'detached' });
  assert.equal(await ana.page.evaluate(() => document.activeElement?.dataset.member), 'host', 'foco volta para a pessoa');
  await ana.page.locator('#streams-grid .stream-tile[data-member="host"]').focus(); await ana.page.keyboard.press('ContextMenu'); await menu(ana.page).waitFor();
  await item(ana.page, 'Assistir em destaque').click(); await ana.page.locator('#streams-grid .stream-tile[data-member="host"][aria-pressed="true"]').waitFor();
  await openMenu(ana.page, '#audience-list [data-member="host"]'); await ana.page.mouse.click(5, 5); await menu(ana.page).waitFor({ state: 'detached' });
  await ana.page.locator('#grid-button').click();
  check('Shift+F10 e tecla de menu abrem; setas, Esc e clique fora funcionam; Assistir em destaque fixa a transmissão.');

  // Same separation on the compatibility route (WebM/Opus over the socket).
  await ana.page.evaluate(() => { for (const pc of window.testPeers) { Object.defineProperty(pc, 'connectionState', { configurable: true, value: 'failed' }); pc.dispatchEvent(new Event('connectionstatechange')); } });
  await ana.page.waitForFunction(() => document.querySelector('#voice-audio audio[data-voice="host"]')?.dataset.transport === 'relay' && document.querySelector('#streams-grid .stream-tile[data-member="host"] video')?.dataset.transport === 'relay', null, { timeout: 40000 });
  await ana.page.waitForFunction(() => document.querySelector('#voice-audio audio[data-voice="host"]').currentTime > 1, null, { timeout: 30000 });
  state = await media(ana.page, 'host');
  assert.ok(state.voice.muted && !state.video.muted && close(state.voice.volume, .24) && close(state.video.volume, .4), 'compatibilidade mantém volumes separados: ' + JSON.stringify(state));
  await openMenu(ana.page, '#audience-list [data-member="host"]'); await menu(ana.page).locator('button[data-audio-kind="voice"]').click(); await menu(ana.page).locator('button[data-audio-kind="stream"]').click();
  state = await media(ana.page, 'host'); assert.ok(!state.voice.muted && state.video.muted, 'compatibilidade: mutar a transmissão não muta a voz: ' + JSON.stringify(state));
  await ana.page.keyboard.press('Escape');
  check('No modo de compatibilidade a voz (Opus) e a transmissão (WebM) seguem com volume e mudo próprios.');

  // Owner: mute for everyone. The muted person cannot unmute; everyone stops playing that voice.
  await waitLevel(host.page, biaId, value => value > .005, 'voz da Bia não chegou ao dono');
  await openMenu(host.page, `#people-grid [data-member="${biaId}"]`);
  assert.equal(await menu(host.page).locator('.member-menu-title').textContent(), 'Quem criou a sala');
  await item(host.page, 'Mutar para todos').click();
  await bia.page.locator('#notice').filter({ hasText: 'mutou você' }).waitFor();
  await bia.page.locator('#bar-mic[aria-pressed="false"]').waitFor();
  assert.equal(await bia.page.evaluate(() => [...document.querySelectorAll('#bar-mic')].every(button => button.title.includes('mutou você'))), true);
  await bia.page.locator('#bar-mic').click(); await sleep(300); await bia.page.locator('#bar-mic[aria-pressed="false"]').waitFor();
  for (const page of [host.page, ana.page]) {
    await page.waitForFunction(id => !document.querySelector(`#voice-audio audio[data-voice="${id}"]`), biaId);
    await page.locator(`#audience-list [data-member="${biaId}"] .muted-icon.forced`).waitFor();
  }
  await openMenu(ana.page, `#audience-list [data-member="${biaId}"]`); assert.match(await menu(ana.page).locator('.member-menu-ident small').textContent(), /Mutado para todos/);
  assert.equal(await item(ana.page, 'Desmutar para todos').count(), 0); await ana.page.keyboard.press('Escape');
  await openMenu(host.page, `#audience-list [data-member="${biaId}"]`); await item(host.page, 'Desmutar para todos').click();
  await bia.page.locator('#bar-mic[aria-pressed="true"]').waitFor();
  await waitLevel(host.page, biaId, value => value > .005, 'voz da Bia não voltou para o dono (direta)');
  await ana.page.waitForFunction(id => document.querySelector(`#voice-audio audio[data-voice="${id}"]`)?.currentTime > 1, biaId, { timeout: 30000 });
  check('Mutar para todos: a pessoa vê o aviso e não consegue desmutar; ninguém toca a voz dela (direta e compatibilidade); desmutar volta.');

  // Owner: block the share (camera here), which stops it and keeps it off until released.
  await bia.page.locator('#bar-camera').click(); await bia.page.locator('#bar-camera[aria-pressed="true"]').waitFor();
  await host.page.locator(`#streams-grid .stream-tile[data-member="${biaId}"]`).waitFor();
  await openMenu(host.page, `#streams-grid .stream-tile[data-member="${biaId}"]`); await item(host.page, 'Bloquear transmissão').click();
  await bia.page.locator('#bar-camera[aria-pressed="false"]').waitFor(); await bia.page.locator('#notice').filter({ hasText: 'bloqueou sua transmissão' }).waitFor();
  for (const page of [host.page, ana.page]) await page.locator(`#streams-grid .stream-tile[data-member="${biaId}"]`).waitFor({ state: 'detached' });
  await bia.page.locator('#bar-camera').click(); await sleep(1000); assert.equal(await bia.page.locator('#bar-camera').getAttribute('aria-pressed'), 'false', 'bloqueada não liga a câmera');
  await bia.page.locator('#bar-screen').click(); assert.equal(await bia.page.locator('#share-dialog').evaluate(dialog => dialog.open), false, 'bloqueada não abre o menu de transmissão');
  await openMenu(host.page, `#audience-list [data-member="${biaId}"]`); await item(host.page, 'Liberar transmissão').click();
  await bia.page.locator('#notice').filter({ hasText: 'liberou sua transmissão' }).waitFor();
  await bia.page.locator('#bar-camera').click(); await bia.page.locator('#bar-camera[aria-pressed="true"]').waitFor();
  await ana.page.locator(`#streams-grid .stream-tile[data-member="${biaId}"]`).waitFor();
  await bia.page.locator('#bar-camera').click();
  check('Bloquear transmissão encerra a câmera dela e impede recomeçar; liberar devolve.');

  // Kick asks first; cancel keeps the person, confirm removes and they do not reconnect alone.
  await openMenu(host.page, `#audience-list [data-member="${biaId}"]`); await item(host.page, 'Expulsar da sala').click();
  await host.page.locator('#kick-dialog[open]').waitFor(); assert.equal(await host.page.locator('#kick-title').textContent(), 'Expulsar Bia?');
  await host.page.locator('#cancel-kick').click(); await sleep(500); assert.equal(await bia.page.evaluate(() => document.body.dataset.connected), 'true');
  await openMenu(host.page, `#audience-list [data-member="${biaId}"]`); await item(host.page, 'Expulsar da sala').click(); await host.page.locator('#confirm-kick').click();
  await bia.page.locator('#home-view:not([hidden])').waitFor(); await bia.page.locator('#notice').filter({ hasText: 'removido' }).waitFor();
  await host.page.locator(`#audience-list [data-member="${biaId}"]`).waitFor({ state: 'detached' });
  await sleep(3000); assert.notEqual(await bia.page.evaluate(() => document.body.dataset.connected), 'true', 'expulsa não reconecta sozinha');
  assert.equal(await host.page.locator('#audience-list [data-member]').count(), 2);
  check('Expulsar pede confirmação; a pessoa volta ao Painel com aviso e não reconecta sozinha.');
  void anaId;
  console.log('MODERATION_TEST_PASS');
} catch (error) {
  for (const page of pages) console.log('DIAGNOSTIC', JSON.stringify(await page.evaluate(() => ({ notice: document.getElementById('notice').textContent, connected: document.body.dataset.connected, menu: document.getElementById('member-menu').textContent })).catch(() => ({}))));
  await Promise.all(pages.map((page, index) => page.screenshot({ path: path.join(run, 'falha-' + index + '.png') }).catch(() => {})));
  throw error;
} finally {
  for (const app of apps.reverse()) await app.close().catch(() => app.process().kill());
}
