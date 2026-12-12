/**
 * statuses — hər kontakt (target) üçün vahid status modeli.
 *
 * Statuslar YALNIZ real nəticəyə əsaslanır:
 *  - sent           → sendMessage uğurlu oldu (WhatsApp serverinə ötürüldü);
 *                     `ack` sahəsi təsdiq səviyyəsini göstərir:
 *                       'server'      — server ACK alındı (messages.update)
 *                       'unconfirmed' — ötürüldü, lakin ACK gözləmə müddətində gəlmədi
 *  - failed         → göndərilmədi (xəta; müvəqqəti xətalarda retry tükəndi)
 *  - not_registered → WhatsApp-da qeydiyyatda DEYİL (yalnız etibarlı yoxlama nəticəsi)
 *  - invalid        → nömrə yanlışdır (göndərişdən əvvəl müəyyən edildi)
 *  - unverified     → nəticə təsdiqlənmədi (timeout / proses yarımçıq dayandı);
 *                     təkrar göndərilmir (dublikat riski)
 *  - skipped        → atlandı (eyni mesaj yaxın vaxtda artıq göndərilib)
 *  - cancelled      → istifadəçi dayandırdı, göndərilmədi
 */
const TARGET_STATUS = {
  PENDING: 'pending',
  PROCESSING: 'processing',
  SENT: 'sent',
  FAILED: 'failed',
  NOT_REGISTERED: 'not_registered',
  INVALID: 'invalid',
  UNVERIFIED: 'unverified',
  SKIPPED: 'skipped',
  CANCELLED: 'cancelled',
};

const LABELS = {
  pending: 'Gözləyir',
  processing: 'Emal edilir',
  sent: 'Göndərildi',
  failed: 'Göndərilmədi',
  not_registered: 'WhatsApp-da qeydiyyatda deyil',
  invalid: 'Nömrə yanlışdır',
  unverified: 'Göndəriş təsdiqlənmədi',
  skipped: 'Atlandı (təkrar)',
  cancelled: 'Ləğv edildi',
};

const ICONS = {
  pending: '⏳',
  processing: '🔄',
  sent: '✅',
  failed: '❌',
  not_registered: '🚫',
  invalid: '⚠️',
  unverified: '❔',
  skipped: '⏭',
  cancelled: '🛑',
};

/** Bu statuslar son (terminal) hesab olunur — təkrar emal edilmir. */
const TERMINAL = new Set(['sent', 'failed', 'not_registered', 'invalid', 'unverified', 'skipped', 'cancelled']);

/** Resume zamanı yenidən göndərilə bilən statuslar. */
const RESUMABLE = new Set(['pending']);

function label(status) {
  return LABELS[status] || String(status || '');
}

function icon(status) {
  return ICONS[status] || '•';
}

/**
 * Hədəf siyahısından say cədvəli.
 * @param {Array<{status: string, ack?: string}>} targets
 */
function countStatuses(targets) {
  const c = {
    total: 0, pending: 0, processing: 0, sent: 0, failed: 0, not_registered: 0,
    invalid: 0, unverified: 0, skipped: 0, cancelled: 0,
    sentServerAck: 0, sentUnconfirmed: 0,
  };
  for (const t of targets || []) {
    c.total++;
    if (c[t.status] !== undefined) c[t.status]++;
    else c.pending++;
    if (t.status === 'sent') {
      if (t.ack === 'server') c.sentServerAck++;
      else c.sentUnconfirmed++;
    }
  }
  // Emal edilmiş = gözləyən/emal olunan xaric hamısı
  c.done = c.total - c.pending - c.processing;
  c.remaining = c.pending + c.processing;
  // Uğursuz ümumi: göndərilməyənlər (xəta + yanlış nömrə + qeydiyyatsız deyil)
  c.notSent = c.failed + c.invalid + c.not_registered + c.skipped + c.cancelled;
  return c;
}

module.exports = { TARGET_STATUS, LABELS, ICONS, TERMINAL, RESUMABLE, label, icon, countStatuses };
