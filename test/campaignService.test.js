const { isolateDataDir } = require('./helpers');
isolateDataDir('campaignservice');
const test = require('node:test');
const assert = require('node:assert/strict');

process.env.BROADCAST_DELAY_MIN_MS = '1';
process.env.BROADCAST_DELAY_MAX_MS = '2';
process.env.BROADCAST_MAX_RETRIES = '1';
process.env.BROADCAST_RETRY_BASE_MS = '1';
process.env.PROGRESS_MIN_INTERVAL_MS = '10';
process.env.REPORT_CHUNK_SIZE = '600';

const jobStore = require('../modules/jobStore');
const contactStore = require('../modules/contactStore');
const wa = require('../modules/whatsappManager');
const { setTelegramMessenger } = require('../modules/services');
const recentSends = require('../modules/recentSends');
const waPresence = require('../modules/waPresence');
const svc = require('../modules/broadcastService');
const { sleep } = require('../lib/myfunc');

let tg;
function mockMessenger(opts = {}) {
  tg = { sent: [], edits: [], docs: [], failSend: opts.failSend || false };
  setTelegramMessenger({
    sendText: async (chatId, text, o) => {
      if (tg.failSend) throw new Error('telegram down');
      tg.sent.push({ chatId, text, o }); return { message_id: 100 + tg.sent.length };
    },
    editMessage: async (chatId, id, text, o) => { if (tg.failSend) throw new Error('telegram down'); tg.edits.push({ chatId, id, text, o }); },
    editText: async () => {},
    sendDocument: opts.noDocument ? undefined : async (chatId, buf, name, cap) => { if (tg.failSend) throw new Error('telegram down'); tg.docs.push({ chatId, name, text: buf.toString('utf-8') }); },
  });
}
function mockSock(fn = async () => ({}), registered = true) {
  wa.getSenderSocket = () => ({
    sock: { ws: { isOpen: true }, sendMessage: fn, onWhatsApp: async (...ps) => ps.map((p) => ({ jid: `${p}@s.whatsapp.net`, exists: registered })) },
    phone: '994500000000',
  });
}
async function waitTerminal(id, ms = 8000) {
  const t0 = Date.now();
  while (Date.now() - t0 < ms) {
    const j = jobStore.read(id);
    if (j && ['completed', 'cancelled', 'interrupted'].includes(j.state)) return j;
    await sleep(15);
  }
  throw new Error('timeout');
}
async function waitFor(cond, ms = 4000) {
  const t0 = Date.now();
  while (Date.now() - t0 < ms) { if (cond()) return true; await sleep(15); }
  return false;
}
const spec = (text) => ({ type: 'text', text });

test.beforeEach(() => { jobStore._reset(); contactStore._reset(); recentSends._reset(); waPresence._resetCache(); mockMessenger(); });
test.after(() => { setTelegramMessenger(null); jobStore._reset(); });

test('yanlış nömrələr hesabata düşür, kontakt adı bazadan götürülür, hesabat tam çatdırılır', async () => {
  contactStore.upsert({ name: 'Əli Məmmədov', phone: '994501234567' });
  mockSock();
  const job = svc.createJob({
    chatId: 'c1', type: 'text', payloadSpec: spec('salam'),
    targets: [{ phone: '994501234567' }, { phone: '905321234567' }],
    invalid: [{ raw: '12ab', reason: 'Nömrədə qeyri-icazəli simvol var' }],
    duplicatesRemoved: 3,
  });
  const final = await waitTerminal(job.id);
  assert.equal(final.state, 'completed');
  assert.equal(final.targets.find((t) => t.phone === '994501234567').name, 'Əli Məmmədov');
  assert.equal(final.targets.filter((t) => t.status === 'sent').length, 2);
  assert.equal(final.targets.filter((t) => t.status === 'invalid').length, 1);
  assert.equal(final.successCount, 2);
  assert.ok(await waitFor(() => jobStore.read(job.id).reportDelivered === true));
  const all = [...tg.edits.map((e) => e.text), ...tg.sent.map((s) => s.text)].join('\n---\n');
  assert.match(all, new RegExp(`Kampaniya ID: ${job.id}`));
  assert.match(all, /Yanlış formatlı nömrə: 1/);
  assert.match(all, /Siyahıdan çıxarılan dublikat: 3/);
  assert.match(all, /A\) Mesaj göndərilənlər \(2\)/);
  assert.match(all, /• Əli Məmmədov/);
  assert.match(all, /\+90 532 123 45 67/);
});

test('progress: kontakt başına real status mətndə görünür və son mesaj hesabatdır', async () => {
  mockSock(async (jid) => { await sleep(30); if (jid.startsWith('994551')) throw new Error('item-not-found'); return {}; });
  const job = svc.createJob({ chatId: 'c2', type: 'text', payloadSpec: spec('x'), targets: [{ phone: '994501234567' }, { phone: '994551234567' }], progressMsgId: 77 });
  await waitTerminal(job.id);
  assert.ok(await waitFor(() => jobStore.read(job.id).reportDelivered === true));
  const progressTexts = tg.edits.filter((e) => e.id === 77).map((e) => e.text);
  assert.ok(progressTexts.some((t) => /Emal edilir/.test(t)));
  assert.ok(progressTexts.some((t) => /Göndərilmədi: item-not-found/.test(t)));
  assert.match(progressTexts[progressTexts.length - 1], /Kampaniya ID/); // yekun mətn ən sonda
  // gec progress redaktəsi hesabatı üzərinə yazmır
  await sleep(60);
  const last = tg.edits.filter((e) => e.id === 77).pop();
  assert.match(last.text, /Kampaniya ID/);
  assert.ok(tg.edits.every((e) => e.o?.reply_markup));
});

test('eyni kampaniya paralel başladıla bilməz; fərqli mesaj olar', async () => {
  let release;
  const gate = new Promise((r) => { release = r; });
  mockSock(async () => { await gate; return {}; });
  const input = { chatId: 'c3', type: 'text', payloadSpec: spec('eyni'), targets: [{ phone: '994501234567' }, { phone: '994551234567' }] };
  const a = svc.createJob(input);
  const b = svc.createJob({ ...input });
  assert.equal(b.__duplicate, true); assert.equal(b.id, a.id);
  assert.equal(jobStore.list().length, 1);
  const c = svc.createJob({ ...input, payloadSpec: spec('başqa') });
  assert.notEqual(c.id, a.id);
  release();
  await waitTerminal(a.id); await waitTerminal(c.id);
});

test('iki kampaniya növbə ilə, bir-birinə qarışmadan icra olunur', async () => {
  const order = [];
  mockSock(async (jid, p) => { order.push(p.text); await sleep(2); return {}; });
  const a = svc.createJob({ chatId: 'c4', type: 'text', payloadSpec: spec('A'), targets: [{ phone: '994501234567' }, { phone: '994551234567' }] });
  const b = svc.createJob({ chatId: 'c5', type: 'text', payloadSpec: spec('B'), targets: [{ phone: '994701234567' }, { phone: '994771234567' }] });
  await waitTerminal(a.id); await waitTerminal(b.id);
  assert.deepEqual(order, ['A', 'A', 'B', 'B']);
});

test('ləğv: nəticələr saxlanır, göndərilməyənlər "ləğv", qismən hesabat çatdırılır', async () => {
  mockSock(async () => { await sleep(40); return {}; });
  const job = svc.createJob({ chatId: 'c6', type: 'text', payloadSpec: spec('uzun'), targets: ['994501234567', '994551234567', '994701234567', '994771234567'].map((phone) => ({ phone })) });
  await waitFor(() => (jobStore.read(job.id).targets.some((t) => t.status === 'sent')));
  svc.cancelChatJobs('c6');
  const final = await waitTerminal(job.id);
  assert.equal(final.state, 'cancelled');
  assert.ok(await waitFor(() => jobStore.read(job.id).reportDelivered === true));
  const fresh = jobStore.read(job.id);
  assert.ok(fresh.targets.some((t) => t.status === 'sent'));
  assert.ok(fresh.targets.some((t) => t.status === 'cancelled'));
  assert.ok(fresh.targets.every((t) => !['pending', 'processing'].includes(t.status)));
  const all = [...tg.edits, ...tg.sent].map((x) => x.text).join('\n');
  assert.match(all, /Kampaniya dayandırıldı \(qismən hesabat\)/);
});

test('resume: "processing" qalmış kontakt təkrar göndərilmir (unverified), pending davam edir', async () => {
  const sentTo = [];
  mockSock(async (jid) => { sentTo.push(jid); return {}; });
  const job = jobStore.create({ chatId: 'c7', type: 'text', payloadSpec: spec('r'), targets: [{ phone: '994501234567' }, { phone: '994551234567' }, { phone: '994701234567' }] });
  job.payloadKey = 'k';
  jobStore.updateTarget(job, '994501234567', { status: 'sent', ack: 'unconfirmed' });
  jobStore.updateTarget(jobStore.read(job.id), '994551234567', { status: 'processing' });
  // proses çökdü: job "running" qalıb
  const recovered = jobStore.recoverInterrupted();
  assert.equal(recovered.length, 1);
  const after = jobStore.read(job.id);
  assert.equal(after.state, 'interrupted');
  assert.equal(after.targets[1].status, 'unverified');
  assert.equal(svc.resumeInterruptedJobs(), 1);
  const final = await waitTerminal(job.id);
  assert.equal(final.state, 'completed');
  assert.deepEqual(sentTo, ['994701234567@s.whatsapp.net']);
  assert.equal(final.targets[1].status, 'unverified');
});

test('Telegram çökübsə hesabat itmir: sonra yenidən çatdırılır', async () => {
  mockMessenger({ failSend: true });
  mockSock();
  const job = svc.createJob({ chatId: 'c8', type: 'text', payloadSpec: spec('h'), targets: [{ phone: '994501234567' }] });
  await waitTerminal(job.id);
  await sleep(100);
  let j = jobStore.read(job.id);
  assert.equal(j.reportDelivered, false);
  assert.equal(j.targets[0].status, 'sent'); // nəticə saxlanılıb
  assert.equal(svc.purgeOldJobs(0), undefined);
  assert.ok(jobStore.read(job.id), 'çatdırılmamış hesabatlı job silinmir');
  mockMessenger(); // Telegram bərpa olundu
  assert.equal(await svc.redeliverPendingReports(), 1);
  j = jobStore.read(job.id);
  assert.equal(j.reportDelivered, true);
  assert.ok([...tg.edits, ...tg.sent].some((x) => /Kampaniya ID/.test(x.text)));
});

test('uzun hesabat: fayl kimi (və ya sıralı hissələr) göndərilir', async () => {
  const phones = Array.from({ length: 120 }, (_, i) => `99450${String(4000000 + i)}`);
  mockSock();
  const job = svc.createJob({ chatId: 'c9', type: 'text', payloadSpec: spec('böyük'), targets: phones.map((phone) => ({ phone })) });
  await waitTerminal(job.id, 20000);
  assert.ok(await waitFor(() => jobStore.read(job.id).reportDelivered === true, 8000));
  assert.equal(tg.docs.length, 1);
  assert.match(tg.docs[0].text, /A\) Mesaj göndərilənlər \(120\)/);

  // sendDocument yoxdursa: hissələr ardıcıl nömrələnir
  jobStore._reset();
  mockMessenger({ noDocument: true });
  const job2 = svc.createJob({ chatId: 'c9', type: 'text', payloadSpec: spec('böyük2'), targets: phones.map((phone) => ({ phone })) });
  await waitTerminal(job2.id, 20000);
  assert.ok(await waitFor(() => jobStore.read(job2.id).reportDelivered === true, 8000));
  const parts = tg.sent.map((s) => s.text).filter((t) => /^📄 Hesabat \d+\/\d+/.test(t));
  assert.ok(parts.length > 1);
  parts.forEach((p, i) => assert.ok(p.startsWith(`📄 Hesabat ${i + 1}/${parts.length}`)));
});

test('göndəriş mümkün olmayan kampaniya (hamısı yanlış) dərhal hesabatla bitir', async () => {
  const job = svc.createJob({ chatId: 'c10', type: 'text', payloadSpec: spec('y'), targets: [], invalid: [{ raw: 'abc', reason: 'x' }] });
  const final = await waitTerminal(job.id);
  assert.equal(final.state, 'completed');
  assert.equal(final.targets[0].status, 'invalid');
});

test('retryFailed yalnız "failed" kontaktları təkrarlayır', async () => {
  mockSock();
  const old = jobStore.create({ chatId: 'c11', type: 'text', payloadSpec: spec('t'), targets: [{ phone: '994501234567' }, { phone: '994551234567' }, { phone: '994701234567' }] });
  jobStore.updateTarget(old, '994501234567', { status: 'failed', error: 'e' });
  jobStore.updateTarget(jobStore.read(old.id), '994551234567', { status: 'unverified', error: 'u' });
  const nj = svc.retryFailed(old.id);
  assert.equal(nj.targets.length, 1);
  assert.equal(nj.targets[0].phone, '994501234567');
  await waitTerminal(nj.id);
});
