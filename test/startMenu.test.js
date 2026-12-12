const { isolateDataDir } = require('./helpers');
isolateDataDir('startmenu');
process.env.ALLOWED_TELEGRAM_IDS = '42';
process.env.BROADCAST_DELAY_MIN_MS = '1';
process.env.BROADCAST_DELAY_MAX_MS = '2';
const test = require('node:test');
const assert = require('node:assert/strict');

const bot = require('../modules/telegramBot');
const jobStore = require('../modules/jobStore');
const wa = require('../modules/whatsappManager');
const { sessionManager, setTelegramMessenger } = require('../modules/services');
const { STATES } = require('../modules/sessionManager');
const menu = require('../lib/menu');
const { collectCallbackData } = require('../lib/callbacks');
const { sleep } = require('../lib/myfunc');

let calls;
function mockMessenger() {
  calls = [];
  const rec = (name) => async (...args) => { calls.push({ name, args }); return { message_id: calls.length + 1000 }; };
  setTelegramMessenger({
    sendText: rec('sendText'), sendPhoto: rec('sendPhoto'), sendDocument: rec('sendDocument'),
    editButtons: rec('editButtons'), editText: rec('editText'), editMessage: rec('editMessage'),
    deleteMessage: rec('deleteMessage'), downloadFile: async () => ({ buffer: Buffer.alloc(1), filePath: 'x' }),
  });
}
const msg = (chatId, text, from = 42, id = Math.floor(Math.random() * 1e9)) => ({ chat: { id: chatId }, message_id: id, text, from: { id: from } });
const query = (chatId, data, from = 42) => ({ id: `q${Math.random()}`, data, from: { id: from }, message: { chat: { id: chatId }, message_id: 9 } });

test.beforeEach(() => { mockMessenger(); jobStore._reset(); });
test.after(() => { setTelegramMessenger(null); jobStore._reset(); });

test('/start köhnə state-i təmizləyir, aktiv göndərişi dayandırmır, əsas menyunu göstərir', async () => {
  const chat = 'start-1';
  const s = sessionManager.get(chat);
  s.state = STATES.SS_CONTENT; s.numbers = [{ phone: '994501234567' }]; s.invalid = [{ raw: 'x', reason: 'y' }]; s.flow = 'pair';
  const job = jobStore.create({ chatId: chat, type: 'text', payloadSpec: { type: 'text', text: 'a' }, targets: [{ phone: '994501234567' }] });

  await bot.guardedMessage(msg(chat, '/start'));

  const after = sessionManager.get(chat);
  assert.equal(after.state, STATES.IDLE);
  assert.equal(after.numbers.length, 0);
  assert.equal(after.invalid.length, 0);
  assert.equal(after.flow, null);
  assert.equal(jobStore.read(job.id).state, 'running'); // göndəriş toxunulmaz
  const banner = calls.find((c) => c.name === 'sendPhoto' || c.name === 'sendText');
  assert.ok(banner);
  assert.deepEqual(collectCallbackData(banner.args[3]?.reply_markup?.inline_keyboard || menu.MAIN_MENU_BUTTONS), collectCallbackData(menu.MAIN_MENU_BUTTONS));
});

test('/start təkrar və "/start payload" təhlükəsiz işləyir', async () => {
  await bot.guardedMessage(msg('start-2', '/start'));
  await bot.guardedMessage(msg('start-2', '/start abc'));
  await bot.guardedMessage(msg('start-2', '/start@MyBot'));
  assert.equal(calls.filter((c) => c.name === 'sendPhoto' || c.name === 'sendText').length, 3);
});

test('icazəsiz istifadəçi: state dəyişmir, bir dəfə məlumatlandırılır', async () => {
  const chat = 'deny-1';
  await bot.guardedMessage(msg(chat, '.ss', 999));
  await bot.guardedMessage(msg(chat, '.ss', 999));
  assert.equal(sessionManager.get(chat).state, STATES.IDLE);
  const texts = calls.filter((c) => c.name === 'sendText');
  assert.equal(texts.length, 1);
  assert.match(texts[0].args[1], /icazəniz yoxdur/);
});

test('zədəli/naməlum callback mətn kimi icra olunmur', async () => {
  await bot.guardedCallback(query('cb-1', '.ss; rm -rf'));
  await bot.guardedCallback(query('cb-1', 'ct:view:abc'));
  await bot.guardedCallback(query('cb-1', 'sp:hack'));
  assert.equal(calls.length, 0);
  assert.equal(sessionManager.get('cb-1').state, STATES.IDLE);
});

test('menyudakı hər düymə real handler-ə çatır (boş callback yoxdur)', async () => {
  const datas = new Set([
    ...collectCallbackData(menu.MAIN_MENU_BUTTONS), ...collectCallbackData(menu.CONNECTION_MENU_BUTTONS),
    ...collectCallbackData(menu.CONTACTS_MENU_BUTTONS), ...collectCallbackData(menu.DATABASE_MENU_BUTTONS),
    ...collectCallbackData(menu.CANCEL_BUTTON), ...collectCallbackData(menu.MENU_BUTTON),
  ]);
  assert.ok(datas.size >= 12);
  wa.getSenderSocket = () => null;
  for (const data of datas) {
    calls.length = 0;
    await bot.guardedCallback(query(`btn-${data}`, data));
    assert.ok(calls.length > 0, `"${data}" düyməsi heç bir cavab vermədi`);
  }
});

test('sürətli ikiqat toxunuş: "🚀 Göndər" yalnız bir kampaniya yaradır', async () => {
  const chat = 'dbl-1';
  const sock = { ws: { isOpen: true }, sendMessage: async () => { await sleep(5); return {}; }, onWhatsApp: async (...p) => p.map((x) => ({ jid: `${x}@s.whatsapp.net`, exists: true })) };
  wa.getSenderSocket = () => ({ sock, phone: '994500000000' });
  const s = sessionManager.get(chat);
  s.state = STATES.SS_CONFIRM;
  s.numbers = [{ phone: '994501234567', name: null }, { phone: '994551234567', name: null }];
  s.pendingPayload = { built: { type: 'text', payload: { text: 'salam' } }, spec: { type: 'text', text: 'salam' } };
  await Promise.all([bot.guardedCallback(query(chat, 'sp:send')), bot.guardedCallback(query(chat, 'sp:send')), bot.guardedCallback(query(chat, 'sp:send'))]);
  assert.equal(jobStore.list().filter((j) => j.chatId === chat).length, 1);
  for (let i = 0; i < 200 && jobStore.list().some((j) => j.state === 'running'); i++) await sleep(20);
});

test('istifadəçilər bir-birinin state-ini görmür', async () => {
  await bot.guardedMessage(msg('iso-a', '.ss'));
  assert.equal(sessionManager.get('iso-a').state, STATES.SS_NUMBERS);
  assert.equal(sessionManager.get('iso-b').state, STATES.IDLE);
  await bot.guardedMessage(msg('iso-a', '0501234567\n+905321234567\nsalam'));
  assert.deepEqual(sessionManager.get('iso-a').numbers.map((n) => n.phone), ['994501234567', '905321234567']);
  assert.equal(sessionManager.get('iso-a').invalid.length, 1);
  assert.equal(sessionManager.get('iso-b').numbers.length, 0);
  await bot.guardedMessage(msg('iso-a', '.cc'));
  assert.equal(sessionManager.get('iso-a').state, STATES.IDLE);
});

test('.ss: xarici nömrə + olmadan rədd edilir və səbəb göstərilir', async () => {
  await bot.guardedMessage(msg('ss-x', '.ss'));
  calls.length = 0;
  await bot.guardedMessage(msg('ss-x', '905321234567'));
  const reply = calls.map((c) => c.args[1]).join('\n');
  assert.match(reply, /Etibarlı nömrə tapılmadı/);
  assert.match(reply, /"\+" və ölkə kodu/);
  assert.equal(sessionManager.get('ss-x').numbers.length, 0);
});
