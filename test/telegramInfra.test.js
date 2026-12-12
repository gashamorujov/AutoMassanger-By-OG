const test = require('node:test');
const assert = require('node:assert/strict');
const { withTelegramRetry, retryAfterSeconds } = require('../lib/telegramRetry');
const { KeyedMutex } = require('../lib/chatLock');
const { parseCallback, bypassesLock, collectCallbackData } = require('../lib/callbacks');
const menu = require('../lib/menu');
const { isAuthorized, authorize, shouldNotifyDenied, _resetOwners } = require('../modules/access');
const { makeLogger, redactString, contactRef } = require('../modules/logger');

test('telegramRetry: 429 retry_after gözlənilir, sonra uğur', async () => {
  let calls = 0; const waits = [];
  const res = await withTelegramRetry(async () => {
    calls++;
    if (calls === 1) { const e = new Error('ETELEGRAM: 429 Too Many Requests: retry after 7'); throw e; }
    return 'ok';
  }, { sleepFn: async (ms) => waits.push(ms) });
  assert.equal(res, 'ok'); assert.equal(calls, 2); assert.deepEqual(waits, [8000]);
  assert.equal(retryAfterSeconds({ response: { body: { parameters: { retry_after: 3 } } } }), 3);
});

test('telegramRetry: "message is not modified" xəta deyil; daimi xəta dərhal atılır', async () => {
  assert.equal(await withTelegramRetry(async () => { throw new Error('Bad Request: message is not modified'); }), null);
  let calls = 0;
  await assert.rejects(withTelegramRetry(async () => { calls++; throw new Error('Bad Request: chat not found'); }, { sleepFn: async () => {} }));
  assert.equal(calls, 1);
});

test('telegramRetry: şəbəkə xətası məhdud retry', async () => {
  let calls = 0;
  await assert.rejects(withTelegramRetry(async () => { calls++; const e = new Error('x'); e.code = 'ETIMEDOUT'; throw e; }, { maxRetries: 2, sleepFn: async () => {} }));
  assert.equal(calls, 3);
});

test('chatLock: eyni çat ardıcıl, fərqli çatlar paralel', async () => {
  const m = new KeyedMutex(5000);
  const order = [];
  const task = (name, ms) => async () => { order.push(`${name}:start`); await new Promise((r) => setTimeout(r, ms)); order.push(`${name}:end`); };
  await Promise.all([m.run('a', task('a1', 30)), m.run('a', task('a2', 1)), m.run('b', task('b1', 5))]);
  assert.ok(order.indexOf('a1:end') < order.indexOf('a2:start'));
  assert.ok(order.indexOf('b1:start') < order.indexOf('a1:end'));
  assert.equal(m.size, 0);
});

test('chatLock: xəta zənciri qırmır', async () => {
  const m = new KeyedMutex(5000);
  await assert.rejects(m.run('x', async () => { throw new Error('boom'); }));
  assert.equal(await m.run('x', async () => 'ok'), 'ok');
});

test('chatLock: ilişmiş əməliyyat növbəni əbədi bloklamır', async () => {
  const m = new KeyedMutex(30);
  m.run('x', () => new Promise(() => {})); // heç vaxt bitmir
  assert.equal(await m.run('x', async () => 'next'), 'next');
});

test('callbacks: menyudakı bütün düymələr etibarlıdır', () => {
  const keyboards = [menu.MAIN_MENU_BUTTONS, menu.CONNECTION_MENU_BUTTONS, menu.CONTACTS_MENU_BUTTONS, menu.DATABASE_MENU_BUTTONS,
    menu.CANCEL_BUTTON, menu.SS_CONFIRM_BUTTONS, menu.SS_STOP_BUTTONS, menu.MENU_BUTTON,
    menu.resultButtons('abc123', 'abc123'), menu.resultButtonsWithAgain('job1', 'job1', 'job1')];
  for (const kb of keyboards) for (const d of collectCallbackData(kb)) {
    assert.equal(parseCallback(d).ok, true, `callback rədd edildi: ${d}`);
    assert.ok(Buffer.byteLength(d) <= 64);
  }
});

test('callbacks: zədəli/naməlum callback rədd edilir', () => {
  for (const d of ['', 'xyz', 'ct:', 'ct:hack', 'sp:retry', 'sp:retry:../etc', 'ct:view:abc', 'sp:send:1', 'x'.repeat(70), '.cc', 'ct:page:9999999']) {
    assert.equal(parseCallback(d).ok, false, d);
  }
  assert.equal(parseCallback(undefined).ok, false);
  assert.equal(parseCallback('ct:view:994501234567').arg, '994501234567');
  assert.ok(bypassesLock('cc') && bypassesLock('sp:stop') && !bypassesLock('sp:send'));
});

test('access: icazə siyahısı və təhlükəsiz default', () => {
  assert.equal(isAuthorized(1, { allowAllUsers: false, allowedTelegramIds: ['1', '2'] }), true);
  assert.equal(isAuthorized(3, { allowAllUsers: false, allowedTelegramIds: ['1', '2'] }), false);
  assert.equal(isAuthorized(undefined, { allowAllUsers: false, allowedTelegramIds: [] }), false);
  assert.equal(isAuthorized(5, { allowAllUsers: false, allowedTelegramIds: [] }), false);
  assert.equal(isAuthorized(5, { allowAllUsers: true, allowedTelegramIds: [] }), true);
  assert.equal(shouldNotifyDenied('u-test', 100000000), true);
  assert.equal(shouldNotifyDenied('u-test', 100002000), false);
});

test('logger: token və nömrə loglara yazılmır', () => {
  const t = '123456789:AAHdqTcvCH1vGWJxfSeofSAs0K5PALDsaw0';
  assert.doesNotMatch(redactString(`https://api.telegram.org/bot${t}/getMe`), /AAHdq/);
  const masked = redactString('nömrə +994501234567 qoşuldu');
  assert.doesNotMatch(masked, /994501234567/);
  assert.match(masked, /•••/);
  assert.match(contactRef('994501234567'), /^c_[0-9a-f]{8}$/);
  assert.equal(contactRef('994501234567'), contactRef('+994 50 123 45 67'));
  assert.equal(typeof makeLogger('X').info, 'function');
});

test('access: ilk şəxsi yazan avtomatik sahib olur, başqaları olmur, restartdan sonra qalır', () => {
  const dir = require('os').tmpdir() + '/wpfast-owner-' + process.pid;
  require('fs').mkdirSync(dir, { recursive: true });
  process.env.BOT_DATA_DIR = dir;
  _resetOwners();
  const cfg = { allowAllUsers: false, allowedTelegramIds: [] };
  assert.deepEqual(authorize(7, { privateChat: false }, cfg), { ok: false }); // qrupda sahib olunmur
  assert.deepEqual(authorize(7, { privateChat: true }, cfg), { ok: true, claimed: true });
  assert.deepEqual(authorize(7, { privateChat: true }, cfg), { ok: true });
  assert.deepEqual(authorize(8, { privateChat: true }, cfg), { ok: false });
  assert.equal(isAuthorized(7, cfg), true);
  assert.equal(isAuthorized(8, cfg), false);
  // açıq siyahı verilibsə avtomatik təyin söndürülür
  _resetOwners();
  assert.deepEqual(authorize(9, { privateChat: true }, { allowAllUsers: false, allowedTelegramIds: ['1'] }), { ok: false });
  _resetOwners();
});
