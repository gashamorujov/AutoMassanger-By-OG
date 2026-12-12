/**
 * campaignReport — kampaniyanın yekun hesabatı (saf funksiyalar).
 *
 * Bölmələr:
 *   A) Mesaj göndərilənlər
 *   B) Mesaj göndərilməyənlər (xəta, yanlış nömrə, təkrar, ləğv)
 *   C) WhatsApp-da olmadığı TƏSDİQLƏNƏNLƏR
 *   D) Yoxlanıla bilməyən / nəticəsi təsdiqlənməyənlər
 *
 * Kontakt adı varsa ad göstərilir; yoxdursa normallaşdırılmış beynəlxalq
 * nömrə. Heç bir ad/nömrə uydurulmur. Məxfilik: yalnız zəruri məlumat.
 */
const { countStatuses } = require('./statuses');
const { formatDisplay } = require('./phoneNumber');

const TEMPORARY_KINDS = new Set(['temporary', 'connection', 'rate', 'timeout']);

function formatDateTime(iso, timeZone = 'Asia/Baku') {
  if (!iso) return '—';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '—';
  try {
    const parts = new Intl.DateTimeFormat('sv-SE', {
      timeZone,
      year: 'numeric', month: '2-digit', day: '2-digit',
      hour: '2-digit', minute: '2-digit', second: '2-digit',
      hour12: false,
    }).format(d);
    return `${parts} (${timeZone})`;
  } catch {
    return d.toISOString();
  }
}

function formatDurationMs(ms) {
  if (!Number.isFinite(ms) || ms < 0) return '—';
  const sec = Math.floor(ms / 1000);
  const h = Math.floor(sec / 3600);
  const m = Math.floor((sec % 3600) / 60);
  const s = sec % 60;
  if (h > 0) return `${h} saat ${m} dəqiqə ${s} saniyə`;
  if (m > 0) return `${m} dəqiqə ${s} saniyə`;
  return `${s} saniyə`;
}

/** Ad varsa ad, yoxdursa normallaşdırılmış nömrə. */
function reportName(t) {
  if (t.name) return t.name;
  if (t.phone) return formatDisplay(t.phone);
  return t.raw ? `"${String(t.raw).slice(0, 30)}"` : '—';
}

function reasonOf(t) {
  return t.error ? String(t.error).replace(/\s+/g, ' ').slice(0, 120) : '';
}

/**
 * @param {object} job — jobStore job
 * @param {{timeZone?: string}} [opts]
 */
function buildReport(job, opts = {}) {
  const targets = job.targets || [];
  const c = countStatuses(targets);

  const sent = targets.filter((t) => t.status === 'sent');
  const notSentStatuses = new Set(['failed', 'invalid', 'skipped', 'cancelled', 'pending', 'processing']);
  const notSent = targets.filter((t) => notSentStatuses.has(t.status));
  const notRegistered = targets.filter((t) => t.status === 'not_registered');
  const unverified = targets.filter((t) => t.status === 'unverified');

  const temporaryFailed = targets.filter((t) => t.status === 'failed' && TEMPORARY_KINDS.has(t.kind)).length;

  const started = job.startedAt || job.createdAt;
  const finished = job.finishedAt || job.updatedAt;
  const durationMs = started && finished ? new Date(finished) - new Date(started) : NaN;

  return {
    campaignId: job.id,
    state: job.state,
    startedAt: started,
    finishedAt: job.finishedAt || null,
    timeZone: opts.timeZone || 'Asia/Baku',
    durationMs,
    counts: {
      total: c.total,
      sent: c.sent,
      sentServerAck: c.sentServerAck,
      sentUnconfirmed: c.sentUnconfirmed,
      failed: c.failed,
      notRegistered: c.not_registered,
      invalid: c.invalid,
      unverified: c.unverified,
      temporaryIssues: temporaryFailed + c.unverified,
      skipped: c.skipped,
      cancelled: c.cancelled,
      notProcessed: c.pending + c.processing,
      duplicatesRemoved: job.duplicatesRemoved || 0,
    },
    sections: { A: sent, B: notSent, C: notRegistered, D: unverified },
  };
}

function renderSummary(report) {
  const c = report.counts;
  const stateLine = {
    completed: '✅ Kampaniya tamamlandı',
    cancelled: '🛑 Kampaniya dayandırıldı (qismən hesabat)',
    interrupted: '🔄 Kampaniya yarımçıq (bərpa gözləyir)',
    running: '🔄 Kampaniya davam edir (aralıq hesabat)',
  }[report.state] || '📋 Kampaniya hesabatı';

  const lines = [
    `${stateLine}`,
    '',
    `🆔 Kampaniya ID: ${report.campaignId}`,
    `🕒 Başlama: ${formatDateTime(report.startedAt, report.timeZone)}`,
    `🕓 Bitmə: ${formatDateTime(report.finishedAt, report.timeZone)}`,
    `⏱ Müddət: ${formatDurationMs(report.durationMs)}`,
    '',
    `👥 Ümumi kontakt sayı: ${c.total}`,
    `✅ Uğurlu göndəriş: ${c.sent}`,
  ];
  if (c.sent > 0) {
    lines.push(`   ↳ server təsdiqi alınan: ${c.sentServerAck}; təsdiq alınmayan (serverə ötürüldü): ${c.sentUnconfirmed}`);
  }
  lines.push(
    `❌ Uğursuz göndəriş: ${c.failed}`,
    `🚫 WhatsApp-da qeydiyyatda olmadığı təsdiqlənən: ${c.notRegistered}`,
    `⚠️ Yanlış formatlı nömrə: ${c.invalid}`,
    `❔ Müvəqqəti xəta və təsdiqlənməyən nəticə: ${c.temporaryIssues}`,
  );
  if (c.skipped > 0) lines.push(`⏭ Təkrar səbəbilə atlanan: ${c.skipped}`);
  if (c.cancelled + c.notProcessed > 0) lines.push(`🛑 Ləğv olunmuş / göndərilməmiş: ${c.cancelled + c.notProcessed}`);
  if (c.duplicatesRemoved > 0) lines.push(`🔁 Siyahıdan çıxarılan dublikat: ${c.duplicatesRemoved}`);
  lines.push('', 'Qeyd: "Uğurlu" = mesaj WhatsApp serverinə ötürüldü. Çatdırılma/oxunma təsdiqi bu hesabata daxil deyil.');
  return lines.join('\n');
}

function section(title, items, lineFn) {
  const lines = [`${title} (${items.length})`];
  if (items.length === 0) lines.push('—');
  else for (const t of items) lines.push(lineFn(t));
  return lines;
}

/** Bölmə siyahılarının mətni (A–D). */
function renderDetails(report) {
  const s = report.sections;
  const out = [];
  out.push(...section('A) Mesaj göndərilənlər', s.A, (t) => `• ${reportName(t)}${t.ack === 'server' ? ' ✓' : ''}`));
  out.push('');
  out.push(...section('B) Mesaj göndərilməyənlər', s.B, (t) => {
    const why = t.status === 'failed' || t.status === 'invalid' || t.status === 'skipped'
      ? reasonOf(t)
      : t.status === 'cancelled' ? 'ləğv edildi' : 'emal olunmadı';
    return `• ${reportName(t)}${why ? ` — ${why}` : ''}`;
  }));
  out.push('');
  out.push(...section('C) WhatsApp-da olmadığı təsdiqlənənlər', s.C, (t) => `• ${reportName(t)}`));
  out.push('');
  out.push(...section('D) Yoxlanıla bilməyən / nəticəsi təsdiqlənməyənlər', s.D, (t) => {
    const why = reasonOf(t);
    return `• ${reportName(t)}${why ? ` — ${why}` : ''}`;
  }));
  return out.join('\n');
}

/**
 * Mətni sətir sərhədlərində hissələrə böl. Hər hissə `limit`-dən qısadır;
 * limitdən uzun tək sətir sərt kəsilir. Ardıcıllıq qorunur.
 */
function splitMessage(text, limit = 3800) {
  const parts = [];
  let current = '';
  const push = () => {
    if (current.length > 0) parts.push(current);
    current = '';
  };
  for (let line of String(text || '').split('\n')) {
    while (line.length > limit) {
      push();
      parts.push(line.slice(0, limit));
      line = line.slice(limit);
    }
    const candidate = current ? `${current}\n${line}` : line;
    if (candidate.length > limit) {
      push();
      current = line;
    } else {
      current = candidate;
    }
  }
  push();
  return parts;
}

/**
 * Yekun hesabatın Telegram hissələri: [xülasə, ...detallar].
 * Detallar çoxhissəlidirsə hər hissə "📄 k/n" başlığı ilə nömrələnir.
 */
function renderReportParts(report, limit = 3800) {
  const summary = renderSummary(report);
  const detailChunks = splitMessage(renderDetails(report), limit - 40);
  const n = detailChunks.length;
  const details = detailChunks.map((chunk, i) => (n > 1 ? `📄 Hesabat ${i + 1}/${n}\n${chunk}` : chunk));
  return { summary, details };
}

/** Faylda təqdim etmək üçün tam hesabat mətni. */
function renderReportFile(report) {
  return `${renderSummary(report)}\n\n${'─'.repeat(30)}\n\n${renderDetails(report)}\n`;
}

module.exports = {
  buildReport,
  renderSummary,
  renderDetails,
  renderReportParts,
  renderReportFile,
  splitMessage,
  formatDateTime,
  formatDurationMs,
  reportName,
};
