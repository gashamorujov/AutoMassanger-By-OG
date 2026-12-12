/**
 * Central configuration.
 *
 * Telegram tokeni: əvvəl TELEGRAM_TOKEN mühit dəyişəni, yoxdursa config.js
 * faylındakı `telegramToken`. Token yoxdursa bot başlamır (index.js yoxlayır).
 */
let fileConfig = {};
try {
  fileConfig = require('./config');
} catch {
  fileConfig = {};
}
const token = String(process.env.TELEGRAM_TOKEN || fileConfig.telegramToken || '').trim();

function intEnv(name, fallback) {
  const v = parseInt(process.env[name], 10);
  return Number.isFinite(v) ? v : fallback;
}

function boolEnv(name, fallback) {
  const v = process.env[name];
  if (v === undefined || v === '') return fallback;
  return !['false', '0', 'no', 'off'].includes(String(v).toLowerCase());
}

/** "123, 456 789" → ['123','456','789'] (yalnız rəqəmli Telegram user id-ləri). */
function idListEnv(name) {
  return String(process.env[name] || '')
    .split(/[\s,;]+/)
    .map((v) => v.trim())
    .filter((v) => /^-?\d+$/.test(v));
}

const settings = {
  telegramToken: token,
  pairNumber: process.env.PAIR_NUMBER || '',

  // Giriş nəzarəti (İSTƏYƏ BAĞLI — konfiqurasiya tələb olunmur):
  // boşdursa botda ilk şəxsi yazan istifadəçi avtomatik sahib təyin olunur (modules/access.js).
  allowedTelegramIds: idListEnv('ALLOWED_TELEGRAM_IDS'),
  allowAllUsers: boolEnv('ALLOW_ALL_USERS', false),

  // WhatsApp registration pre-check (sock.onWhatsApp USync query)
  waPresenceCheck: boolEnv('WA_PRESENCE_CHECK', true),
  // Skip numbers known not to be on WhatsApp instead of trying to send
  waSkipUnregistered: boolEnv('WA_SKIP_UNREGISTERED', true),

  // Broadcast pacing (per-target random delay between sends)
  broadcastDelayMinMs: intEnv('BROADCAST_DELAY_MIN_MS', 3000),
  broadcastDelayMaxMs: intEnv('BROADCAST_DELAY_MAX_MS', 7000),
  broadcastMaxRetries: intEnv('BROADCAST_MAX_RETRIES', 2),
  broadcastRetryBaseMs: intEnv('BROADCAST_RETRY_BASE_MS', 2000),
  // Serverə ötürmə (ACK) təsdiqini gözləmə müddəti
  waAckTimeoutMs: intEnv('WA_ACK_TIMEOUT_MS', 5000),

  // Telegram: canlı progress mesajının minimum yenilənmə aralığı (API limitləri üçün)
  progressMinIntervalMs: intEnv('PROGRESS_MIN_INTERVAL_MS', 3000),
  // Hesabat: mesaj hissəsinin maksimum uzunluğu və fayla keçid həddi (hissə sayı)
  reportChunkSize: intEnv('REPORT_CHUNK_SIZE', 3800),
  reportFileThresholdParts: intEnv('REPORT_FILE_THRESHOLD_PARTS', 3),
  reportTimezone: process.env.REPORT_TIMEZONE || 'Asia/Baku',

  // Yüklənən media/temp fayl məhdudiyyətləri
  maxDownloadMb: intEnv('TG_MAX_DOWNLOAD_MB', 50),
  tempFileMaxAgeMin: intEnv('TEMP_FILE_MAX_AGE_MIN', 120),

  // Avtomatik yeniləmə: uzaq koddan icra riski olduğuna görə yalnız AUTO_UPDATE=true ilə aktivdir
  autoUpdate: boolEnv('AUTO_UPDATE', false),

  // Cross-job duplicate-send guard TTL (minutes; 0 disables)
  duplicateSendTtlMin: intEnv('DUPLICATE_SEND_TTL_MIN', 10),
};

settings.version = '6.1.0';
settings.repo = 'gashamorujov/WpFastMesenger-v6';

module.exports = settings;
