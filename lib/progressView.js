/**
 * progressView — canlı progress mesajının mətni (Telegram, düz mətn).
 * Saf funksiyalar: Telegram/WhatsApp-dan asılı deyil, unit test edilir.
 *
 * Hər kontakt üçün: ad (varsa), nömrə, cari status və (uyğun olduqda) xəta səbəbi.
 * Mətn Telegram limitinə (4096) uyğun saxlanılır — yalnız cari pəncərə
 * (emal olunan + son nəticələr + növbəti gözləyənlər) göstərilir.
 */
const { icon, label, countStatuses } = require('./statuses');
const { formatDisplay } = require('./phoneNumber');

const MAX_REASON_LEN = 70;

function bar(done, total, width = 10) {
  if (!total) return '░'.repeat(width);
  const filled = Math.min(width, Math.round((done / total) * width));
  return '▓'.repeat(filled) + '░'.repeat(width - filled);
}

function clip(text, max) {
  const t = String(text || '').replace(/\s+/g, ' ').trim();
  return t.length > max ? `${t.slice(0, max - 1)}…` : t;
}

/** Kontakt sətri: "Ad · +994 50 123 45 67" və ya yalnız nömrə. */
function contactLabel(t) {
  const number = t.phone ? formatDisplay(t.phone) : clip(t.raw || '—', 24);
  return t.name ? `${clip(t.name, 28)} · ${number}` : number;
}

function targetLine(t) {
  const base = `${icon(t.status)} ${contactLabel(t)}`;
  switch (t.status) {
    case 'sent':
      return `${base} — ${label('sent')}${t.ack === 'server' ? ' ✓' : ''}`;
    case 'processing':
    case 'pending':
      return `${base} — ${label(t.status)}`;
    default:
      return `${base} — ${label(t.status)}${t.error ? `: ${clip(t.error, MAX_REASON_LEN)}` : ''}`;
  }
}

/**
 * @param {object} job — jobStore job (targets, id, state)
 * @param {{recent?: number, upcoming?: number, footer?: string}} [opts]
 */
function renderProgress(job, opts = {}) {
  const recentMax = opts.recent ?? 8;
  const upcomingMax = opts.upcoming ?? 2;
  const targets = job.targets || [];
  const c = countStatuses(targets);
  const percent = c.total ? Math.floor((c.done / c.total) * 100) : 0;

  const lines = [
    `📨 Göndəriş #${job.id} — ${percent}% (${c.done}/${c.total})`,
    bar(c.done, c.total),
    `✅ Göndərildi: ${c.sent}   ❌ Göndərilmədi: ${c.failed}`,
    `🚫 Qeydiyyatda deyil: ${c.not_registered}   ⚠️ Yanlış nömrə: ${c.invalid}`,
    `❔ Təsdiqlənmədi: ${c.unverified}   ⏭ Atlandı: ${c.skipped}`,
    `🔄 Emal edilir: ${c.processing}   ⏳ Qalan: ${c.pending}`,
  ];

  const processing = targets.filter((t) => t.status === 'processing');
  const finished = targets.filter((t) => ['sent', 'failed', 'not_registered', 'unverified', 'skipped'].includes(t.status));
  const upcoming = targets.filter((t) => t.status === 'pending').slice(0, upcomingMax);

  if (processing.length > 0) {
    lines.push('', ...processing.slice(0, 2).map(targetLine));
  }
  const recent = finished.slice(-recentMax).reverse();
  if (recent.length > 0) {
    lines.push('', 'Son nəticələr:', ...recent.map(targetLine));
  }
  if (upcoming.length > 0) {
    lines.push('', 'Növbəti:', ...upcoming.map(targetLine));
  }
  if (opts.footer) lines.push('', opts.footer);

  let text = lines.join('\n');
  if (text.length > 3900) text = `${text.slice(0, 3890)}…`;
  return text;
}

module.exports = { renderProgress, targetLine, contactLabel, bar, clip };
