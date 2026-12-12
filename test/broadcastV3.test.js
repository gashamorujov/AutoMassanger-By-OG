const { isolateDataDir } = require('./helpers');
isolateDataDir('broadcastv3');
const test = require('node:test');
const assert = require('node:assert/strict');
const { broadcast, classifyError, backoffMs, sendOne, jidForPhone } = require('../lib/broadcast');
const { sleep } = require('../lib/myfunc');
const waPresence = require('../modules/waPresence');

const targets = (phones) => phones.map((p) => ({ jid: jidForPhone(p), label: p, phone: p }));
const fast = { delayMinMs: 1, delayMaxMs: 1, retryBaseMs: 1 };

test('classifyError', () => {
  assert.equal(classifyError(new Error('Connection Closed')), 'connection');
  assert.equal(classifyError(new Error('Timed Out')), 'timeout');
  assert.equal(classifyError(new Error('rate-overlimit')), 'rate');
  assert.equal(classifyError(new Error('item-not-found')), 'permanent');
  assert.equal(classifyError(new Error('server error 500')), 'temporary');
});

test('backoff exponential və məhduddur', () => {
  const a = backoffMs(0, 1000), b = backoffMs(3, 1000), c = backoffMs(20, 1000);
  assert.ok(a >= 800 && a <= 1200);
  assert.ok(b >= 6400 && b <= 9600);
  assert.ok(c <= 36000);
  assert.ok(backoffMs(0, 1000, 'rate') >= 12000);
});

test('daimi xəta təkrar yoxlanılmır', async () => {
  let calls = 0;
  const sock = { sendMessage: async () => { calls++; throw new Error('item-not-found'); } };
  const r = await sendOne(sock, 'x@s.whatsapp.net', { text: 'a' }, 3, { retryBaseMs: 1 });
  assert.equal(r.ok, false); assert.equal(r.kind, 'permanent'); assert.equal(calls, 1);
});

test('müvəqqəti xətada exponential retry sayı maxRetries ilə məhduddur', async () => {
  let calls = 0;
  const sock = { sendMessage: async () => { calls++; throw new Error('server error 500'); } };
  const r = await sendOne(sock, 'x@s.whatsapp.net', { text: 'a' }, 2, { retryBaseMs: 1 });
  assert.equal(r.ok, false); assert.equal(calls, 3); assert.equal(r.attempts, 3);
});

test('timeout → "təsdiqlənmədi", dublikat riski səbəbilə təkrar göndərilmir, digərləri davam edir', async () => {
  const sent = [];
  const sock = {
    ws: { isOpen: true },
    sendMessage: async (jid) => { sent.push(jid); if (jid.startsWith('994501')) throw new Error('Timed Out'); return {}; },
  };
  const events = [];
  const rep = await broadcast(sock, targets(['994501234567', '994551234567']), { text: 'a' }, { ...fast, maxRetries: 3, onProgress: (u) => events.push([u.phone, u.status]) });
  assert.equal(sent.filter((j) => j.startsWith('994501')).length, 1);
  assert.equal(rep.unverified.length, 1);
  assert.equal(rep.success, 1);
  assert.equal(rep.fail, 0);
  assert.deepEqual(events.filter((e) => e[1] !== 'processing').map((e) => e[1]), ['unverified', 'sent']);
});

test('ACK səviyyəsi: server ACK → server; ACK yoxdur → unconfirmed; rədd → failed', async () => {
  const handlers = [];
  const sock = { ev: { on: (e, cb) => handlers.push(cb), off: (e, cb) => handlers.splice(handlers.indexOf(cb), 1) } };
  const emit = (u) => handlers.slice().forEach((h) => h(u));
  sock.sendMessage = async (jid) => {
    const id = `m-${jid}`;
    // ACK sendMessage qayıtmamış gəlir (yarış vəziyyəti)
    if (jid.startsWith('994501')) emit([{ key: { id }, status: 2 }]);
    if (jid.startsWith('994701')) setTimeout(() => emit([{ key: { id }, status: 0 }]), 5);
    return { key: { id } };
  };
  const events = {};
  const rep = await broadcast(sock, targets(['994501234567', '994551234567', '994701234567']), { text: 'a' }, {
    ...fast, ackTracking: true, ackTimeoutMs: 40, onProgress: (u) => { if (u.status !== 'processing') events[u.phone] = u; },
  });
  assert.equal(events['994501234567'].ack, 'server');
  assert.equal(events['994551234567'].ack, 'unconfirmed');
  assert.equal(events['994701234567'].status, 'failed');
  assert.equal(rep.delivered, 1); assert.equal(rep.sentUnconfirmed, 1); assert.equal(rep.fail, 1);
  assert.equal(handlers.length, 0, 'listener sızması yoxdur');
});

test('qeydiyyat yoxlaması: yalnız etibarlı nəticə "qeydiyyatda deyil" sayılır', async () => {
  waPresence._resetCache();
  // cavab uğurlu, yalnız 1 nömrə qaytarılıb → digərləri qeydiyyatsızdır
  const sock = { sendMessage: async () => ({}), onWhatsApp: async () => [{ jid: '994501234567@s.whatsapp.net', exists: true }] };
  const rep = await broadcast(sock, targets(['994501234567', '994551234567']), { text: 'a' }, { ...fast, checkRegistered: true, skipUnregistered: true });
  assert.equal(rep.notRegistered.length, 1);
  assert.equal(rep.notRegistered[0].phone, '994551234567');

  // yoxlama xətası → naməlum: göndərilməyə cəhd olunur, "qeydiyyatda deyil" uydurulmur
  waPresence._resetCache();
  const calls = [];
  const sock2 = { sendMessage: async (jid) => { calls.push(jid); return {}; }, onWhatsApp: async () => { throw new Error('usync failed'); } };
  const rep2 = await broadcast(sock2, targets(['994501234567']), { text: 'a' }, { ...fast, checkRegistered: true, skipUnregistered: true });
  assert.equal(rep2.notRegistered.length, 0); assert.equal(rep2.success, 1); assert.equal(calls.length, 1);

  // tanınmayan (LID) JID formatı → etibarsız cavab → "yoxdur" iddia edilmir
  waPresence._resetCache();
  const sock3 = { sendMessage: async () => ({}), onWhatsApp: async () => [{ jid: '12345@lid', exists: true }] };
  const rep3 = await broadcast(sock3, targets(['994501234567', '994551234567']), { text: 'a' }, { ...fast, checkRegistered: true, skipUnregistered: true });
  assert.equal(rep3.notRegistered.length, 0); assert.equal(rep3.success, 2);
});

test('qeydiyyat yoxlaması partiyalarla və lazım olduqca aparılır', async () => {
  waPresence._resetCache();
  const phones = Array.from({ length: 45 }, (_, i) => `99450${String(2000000 + i)}`);
  const queries = [];
  const sock = {
    sendMessage: async () => ({}),
    onWhatsApp: async (...ps) => { queries.push(ps.length); return ps.map((p) => ({ jid: `${p}@s.whatsapp.net`, exists: true })); },
  };
  let cancelledAt = 25; let sentCount = 0;
  const rep = await broadcast(sock, targets(phones), { text: 'a' }, {
    ...fast, checkRegistered: true, skipUnregistered: true,
    isCancelled: () => sentCount >= cancelledAt, onProgress: (u) => { if (u.status === 'sent') sentCount++; },
  });
  assert.equal(rep.cancelled, true);
  assert.deepEqual(queries, [20, 20]); // üçüncü partiya (41-45) heç vaxt soruşulmadı
});

test('eyni nömrə eyni çağırışda ikinci dəfə göndərilmir', async () => {
  const calls = [];
  const sock = { sendMessage: async (jid) => { calls.push(jid); return {}; } };
  const rep = await broadcast(sock, targets(['994501234567', '994501234567']), { text: 'a' }, fast);
  assert.equal(calls.length, 1); assert.equal(rep.skipped[0].kind, 'skipped');
});

test('ləğv gözləmə zamanı dərhal nəzərə alınır', async () => {
  let cancel = false;
  const sock = { sendMessage: async () => ({}) };
  setTimeout(() => { cancel = true; }, 50);
  const t0 = Date.now();
  const rep = await broadcast(sock, targets(['994501234567', '994551234567']), { text: 'a' }, { delayMinMs: 5000, delayMaxMs: 5000, isCancelled: () => cancel });
  assert.ok(Date.now() - t0 < 1500);
  assert.equal(rep.cancelled, true); assert.equal(rep.success, 1);
});

test('progress callback xətası göndərişi dayandırmır', async () => {
  const sock = { sendMessage: async () => ({}) };
  const rep = await broadcast(sock, targets(['994501234567', '994551234567']), { text: 'a' }, { ...fast, onProgress: () => { throw new Error('ui crash'); } });
  assert.equal(rep.success, 2);
});

test('böyük siyahı (300 kontakt): ardıcıl, itkisiz, bir xəta digərlərini dayandırmır', async () => {
  const phones = Array.from({ length: 300 }, (_, i) => `99450${String(3000000 + i)}`);
  let inflight = 0, maxInflight = 0;
  const sock = {
    sendMessage: async (jid) => {
      inflight++; maxInflight = Math.max(maxInflight, inflight);
      await sleep(0); inflight--;
      if (jid.startsWith('9945030001')) throw new Error('item-not-found');
      return {};
    },
  };
  const rep = await broadcast(sock, targets(phones), { text: 'a' }, fast);
  assert.equal(maxInflight, 1);
  assert.equal(rep.success + rep.fail, 300);
  assert.equal(rep.fail, 100);
});
