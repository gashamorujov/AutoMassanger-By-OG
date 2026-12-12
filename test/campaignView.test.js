const test = require('node:test');
const assert = require('node:assert/strict');
const { renderProgress } = require('../lib/progressView');
const { buildReport, renderSummary, renderDetails, renderReportParts, splitMessage } = require('../lib/campaignReport');
const { countStatuses } = require('../lib/statuses');

function job(targets, extra = {}) {
  return { id: 'job1', state: 'completed', startedAt: '2026-10-17T08:00:00.000Z', finishedAt: '2026-10-17T08:05:30.000Z', targets, ...extra };
}
const T = (phone, status, extra = {}) => ({ phone, name: null, status, error: null, ...extra });

test('countStatuses', () => {
  const c = countStatuses([T('1', 'sent', { ack: 'server' }), T('2', 'sent'), T('3', 'failed'), T('4', 'pending'), T('5', 'processing')]);
  assert.equal(c.sent, 2); assert.equal(c.sentServerAck, 1); assert.equal(c.sentUnconfirmed, 1);
  assert.equal(c.remaining, 2); assert.equal(c.done, 3);
});

test('progress: ad, nömrə, status və xəta səbəbi göstərilir', () => {
  const text = renderProgress(job([
    T('994501234567', 'sent', { name: 'Əli Məmmədov', ack: 'server' }),
    T('905321234567', 'failed', { error: 'server error 500' }),
    T('994551234567', 'not_registered', { error: 'WhatsApp-da qeydiyyatda deyil' }),
    T('994701234567', 'processing'),
    T('994771234567', 'pending'),
  ], { state: 'running' }));
  assert.match(text, /Əli Məmmədov · \+994 50 123 45 67 — Göndərildi ✓/);
  assert.match(text, /\+90 532 123 45 67 — Göndərilmədi: server error 500/);
  assert.match(text, /WhatsApp-da qeydiyyatda deyil/);
  assert.match(text, /Emal edilir/);
  assert.match(text, /Qalan: 1/);
  assert.ok(text.length < 4096);
});

test('progress: 5000 kontaktda mətn Telegram limitini aşmır', () => {
  const targets = Array.from({ length: 5000 }, (_, i) => T(`99450${String(1000000 + i)}`, i < 2500 ? 'failed' : 'pending', { error: 'x'.repeat(300), name: 'N'.repeat(100) }));
  assert.ok(renderProgress(job(targets)).length <= 4000);
});

test('hesabat: say və bölmələr A–D real statuslara əsaslanır', () => {
  const j = job([
    T('994501234567', 'sent', { name: 'Əli', ack: 'server' }),
    T('994551234567', 'sent'),
    T('994701234567', 'failed', { error: 'boom', kind: 'temporary' }),
    T('994771234567', 'not_registered'),
    T('905321234567', 'unverified', { error: 'Timeout' }),
    { phone: null, raw: '12ab', name: null, status: 'invalid', error: 'Nömrədə qeyri-icazəli simvol var' },
    T('994991234567', 'cancelled'),
  ], { duplicatesRemoved: 2 });
  const r = buildReport(j);
  assert.equal(r.counts.total, 7);
  assert.equal(r.counts.sent, 2);
  assert.equal(r.counts.sentServerAck, 1);
  assert.equal(r.counts.failed, 1);
  assert.equal(r.counts.notRegistered, 1);
  assert.equal(r.counts.invalid, 1);
  assert.equal(r.counts.temporaryIssues, 2); // failed(temporary) + unverified
  assert.equal(r.counts.cancelled, 1);
  assert.equal(r.sections.A.length, 2);
  assert.equal(r.sections.C.length, 1);
  assert.equal(r.sections.D.length, 1);
  const summary = renderSummary(r);
  assert.match(summary, /Kampaniya ID: job1/);
  assert.match(summary, /Ümumi kontakt sayı: 7/);
  assert.match(summary, /Siyahıdan çıxarılan dublikat: 2/);
  const details = renderDetails(r);
  assert.match(details, /A\) Mesaj göndərilənlər \(2\)\n• Əli ✓\n• \+994 55 123 45 67/);
  assert.match(details, /C\) WhatsApp-da olmadığı təsdiqlənənlər \(1\)\n• \+994 77 123 45 67/);
  assert.match(details, /D\) .*\(1\)\n• \+90 532 123 45 67 — Timeout/);
});

test('hesabat: ad yoxdursa nömrə, ad varsa yalnız ad (uydurma yoxdur)', () => {
  const r = buildReport(job([T('994501234567', 'sent', { name: 'Əli' }), T('905321234567', 'sent')]));
  const d = renderDetails(r);
  assert.match(d, /• Əli/);
  assert.doesNotMatch(d, /994501234567/);
  assert.match(d, /\+90 532 123 45 67/);
});

test('splitMessage: limitə uyğun, ardıcıl, itki yoxdur', () => {
  const lines = Array.from({ length: 400 }, (_, i) => `• Kontakt ${i} — ${'x'.repeat(30)}`);
  const parts = splitMessage(lines.join('\n'), 1000);
  assert.ok(parts.every((p) => p.length <= 1000));
  assert.equal(parts.join('\n'), lines.join('\n'));
  // limitdən uzun tək sətir
  const long = splitMessage('a'.repeat(2500), 1000);
  assert.deepEqual(long.map((p) => p.length), [1000, 1000, 500]);
});

test('renderReportParts: çoxhissəli hesabat nömrələnir', () => {
  const targets = Array.from({ length: 600 }, (_, i) => T(`99450${String(1000000 + i)}`, 'sent', { name: `Kontakt nömrə ${i}` }));
  const { summary, details } = renderReportParts(buildReport(job(targets)), 1500);
  assert.ok(summary.length > 0);
  assert.ok(details.length > 1);
  details.forEach((d, i) => assert.ok(d.startsWith(`📄 Hesabat ${i + 1}/${details.length}`)));
  assert.ok(details.every((d) => d.length <= 1500));
});
