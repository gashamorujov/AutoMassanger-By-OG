/**
 * phoneNumber — vahid, test edilə bilən telefon nömrəsi analizi (E.164).
 *
 * Qaydalar:
 *  - `+` ilə başlayan nömrə: ölkə kodu (calling code) cədvəldən tapılır,
 *    milli nömrənin uzunluğu/formatı yoxlanılır. HEÇ VAXT avtomatik +994
 *    əlavə edilmir.
 *  - `+` olmayan nömrə: YALNIZ Azərbaycan yerli/beynəlxalq formatı
 *    (0501234567, 501234567, 994501234567) AZ qaydaları ilə yoxlanılır.
 *    Digər hallarda ölkə kodu TƏXMİN EDİLMİR — izahlı xəta qaytarılır.
 *  - Format simvolları (boşluq, tire, mötərizə, nöqtə) təhlükəsiz silinir;
 *    heç bir RƏQƏM səssizcə silinmir/dəyişdirilmir.
 *  - "Mümkün nömrə", "etibarlı formatlı nömrə" və "WhatsApp-da qeydiyyatlı"
 *    FƏRQLİ anlayışlardır: bu modul yalnız ilk ikisini yoxlayır.
 *
 * Məhdudiyyət (dürüst qeyd): tam libphonenumber metadata-sı bu layihəyə
 * əlavə edilməyib (əlavə asılılıq yoxdur). Ölkə-spesifik dəqiq qaydalar
 * aşağıdakı COUNTRY_RULES cədvəlindəki ölkələr üçün tətbiq olunur; digər
 * (etibarlı) ölkə kodları üçün yalnız ümumi E.164 uzunluq yoxlaması aparılır
 * və nəticədə `validation: 'length-only'` qeyd olunur.
 */
const az = require('./azPhone');

// ITU ölkə kodları (prefix-free). Eyni kod bir neçə ölkəyə aid ola bilər (+1, +7).
const ONE_DIGIT = new Set(['1', '7']);
const TWO_DIGIT = new Set([
  '20', '27', '30', '31', '32', '33', '34', '36', '39', '40', '41', '43', '44', '45', '46', '47', '48', '49',
  '51', '52', '53', '54', '55', '56', '57', '58', '60', '61', '62', '63', '64', '65', '66',
  '81', '82', '84', '86', '90', '91', '92', '93', '94', '95', '98',
]);
const THREE_DIGIT = new Set([
  '211', '212', '213', '216', '218',
  '220', '221', '222', '223', '224', '225', '226', '227', '228', '229', '230', '231', '232', '233', '234', '235',
  '236', '237', '238', '239', '240', '241', '242', '243', '244', '245', '246', '247', '248', '249', '250', '251',
  '252', '253', '254', '255', '256', '257', '258', '260', '261', '262', '263', '264', '265', '266', '267', '268',
  '269', '290', '291', '297', '298', '299',
  '350', '351', '352', '353', '354', '355', '356', '357', '358', '359',
  '370', '371', '372', '373', '374', '375', '376', '377', '378', '380', '381', '382', '383', '385', '386', '387',
  '389', '420', '421', '423',
  '500', '501', '502', '503', '504', '505', '506', '507', '508', '509',
  '590', '591', '592', '593', '594', '595', '596', '597', '598', '599',
  '670', '672', '673', '674', '675', '676', '677', '678', '679', '680', '681', '682', '683', '685', '686', '687',
  '688', '689', '690', '691', '692',
  '850', '852', '853', '855', '856', '880', '886',
  '960', '961', '962', '963', '964', '965', '966', '967', '968', '970', '971', '972', '973', '974', '975', '976',
  '977', '992', '993', '994', '995', '996', '998',
]);

/**
 * Ölkə-spesifik milli nömrə qaydaları (milli əhəmiyyətli nömrə, trunk 0-sız).
 * min/max: uzunluq; first: icazə verilən ilk rəqəmlər regex-i (isteğe bağlı).
 */
const COUNTRY_RULES = {
  '1': { region: 'US/CA (NANP)', min: 10, max: 10, pattern: /^[2-9]\d{2}[2-9]\d{6}$/ },
  '7': { region: 'RU/KZ', min: 10, max: 10, pattern: /^[3-9]\d{9}$/ },
  '90': { region: 'TR', min: 10, max: 10, pattern: /^[2-5]\d{9}$/ },
  '44': { region: 'GB', min: 9, max: 10, pattern: /^[1-9]\d{8,9}$/ },
  '49': { region: 'DE', min: 6, max: 13 },
  '33': { region: 'FR', min: 9, max: 9, pattern: /^[1-9]\d{8}$/ },
  '39': { region: 'IT', min: 6, max: 11 },
  '34': { region: 'ES', min: 9, max: 9, pattern: /^[5-9]\d{8}$/ },
  '31': { region: 'NL', min: 9, max: 9 },
  '380': { region: 'UA', min: 9, max: 9 },
  '995': { region: 'GE', min: 9, max: 9 },
  '374': { region: 'AM', min: 8, max: 8 },
  '998': { region: 'UZ', min: 9, max: 9 },
  '996': { region: 'KG', min: 9, max: 9 },
  '992': { region: 'TJ', min: 9, max: 9 },
  '993': { region: 'TM', min: 8, max: 8 },
  '98': { region: 'IR', min: 10, max: 10 },
  '971': { region: 'AE', min: 8, max: 9 },
  '966': { region: 'SA', min: 8, max: 9 },
  '91': { region: 'IN', min: 10, max: 10, pattern: /^[6-9]\d{9}$/ },
  '86': { region: 'CN', min: 9, max: 12 },
  '81': { region: 'JP', min: 9, max: 10 },
  '82': { region: 'KR', min: 8, max: 10 },
  '55': { region: 'BR', min: 10, max: 11 },
  '52': { region: 'MX', min: 10, max: 10 },
};

const E164_MAX_DIGITS = 15;
const GENERIC_MIN_NATIONAL = 4;

const REASONS = {
  EMPTY: 'Nömrə boşdur',
  INVALID_CHARS: 'Nömrədə qeyri-icazəli simvol var (yalnız rəqəm, boşluq, tire, mötərizə, nöqtə və əvvəldə + olmalıdır)',
  INVALID_PLUS: '"+" işarəsi yalnız nömrənin əvvəlində ola bilər',
  NEED_PLUS: 'Xarici nömrə "+" və ölkə kodu ilə yazılmalıdır (məsələn +905321234567). Ölkə kodu təxmin edilmir',
  UNKNOWN_COUNTRY: 'Ölkə kodu mövcud deyil',
  TOO_SHORT: 'Nömrə natamamdır (çox qısadır)',
  TOO_LONG: 'Nömrə çox uzundur',
  INVALID_FORMAT: 'Nömrə formatı həmin ölkə üçün düzgün deyil',
  INVALID_TRUNK: 'Beynəlxalq formatda ölkə kodundan sonra "0" yazılmır',
  INVALID_AZ: 'Azərbaycan nömrəsi düzgün deyil (format: 0501234567 və ya +994501234567; prefikslər: 10, 50, 51, 55, 60, 70, 77, 99)',
};

function fail(code, extra = {}) {
  return { ok: false, code, reason: REASONS[code] || code, ...extra };
}

/** Nömrənin əvvəlindən ölkə kodunu tapır. @returns {string|null} */
function detectCallingCode(digits) {
  if (!digits) return null;
  if (ONE_DIGIT.has(digits[0])) return digits[0];
  if (TWO_DIGIT.has(digits.slice(0, 2))) return digits.slice(0, 2);
  if (THREE_DIGIT.has(digits.slice(0, 3))) return digits.slice(0, 3);
  return null;
}

/**
 * Nömrəni analiz edir.
 * @param {string|number|null} raw
 * @returns {{ok: true, digits: string, e164: string, countryCode: string, region: string, national: string, validation: 'rules'|'length-only'}
 *   | {ok: false, code: string, reason: string}}
 */
function parsePhone(raw) {
  if (raw === null || raw === undefined) return fail('EMPTY');
  const text = String(raw).replace(/[\u00a0\u200e\u200f\u202a-\u202e]/g, ' ').trim();
  if (!text) return fail('EMPTY');

  // Format simvolları xaric yalnız rəqəm və əvvəldə + icazəlidir
  if (/[^\d\s\-().+]/.test(text)) return fail('INVALID_CHARS');
  const plusCount = (text.match(/\+/g) || []).length;
  const hasPlus = text.startsWith('+');
  if (plusCount > 1 || (plusCount === 1 && !hasPlus)) return fail('INVALID_PLUS');

  const digits = text.replace(/\D/g, '');
  if (!digits) return fail('EMPTY');

  if (hasPlus) return parseInternational(digits);

  // ── "+" yoxdur: yalnız Azərbaycan formatları ──
  if (digits.startsWith('00')) return fail('NEED_PLUS');

  const azNumber = az.normalizePhone(digits);
  if (azNumber) {
    return {
      ok: true,
      digits: azNumber,
      e164: `+${azNumber}`,
      countryCode: '994',
      region: 'AZ',
      national: azNumber.slice(3),
      validation: 'rules',
    };
  }

  // Azərbaycan formatına bənzəyir, amma qaydalara uyğun deyil
  const looksAzLocal = (digits.startsWith('0') && digits.length <= 10) || digits.length <= 9 || digits.startsWith('994');
  if (looksAzLocal) {
    if (digits.length < 9 && !digits.startsWith('994')) return fail('TOO_SHORT');
    return fail('INVALID_AZ');
  }
  // Uzun, "+"-sız, AZ olmayan → ölkə kodu təxmin edilmir
  return fail('NEED_PLUS');
}

function parseInternational(digits) {
  if (digits.length > E164_MAX_DIGITS) return fail('TOO_LONG');
  const cc = detectCallingCode(digits);
  if (!cc) return fail('UNKNOWN_COUNTRY');
  let national = digits.slice(cc.length);
  if (national.length === 0) return fail('TOO_SHORT');

  if (cc === '994') {
    // Mövcud layihə qaydası: +994 0501234567 də qəbul edilir (trunk 0)
    const normalized = az.normalizePhone(digits);
    if (!normalized) {
      if (national.length < 9) return fail('TOO_SHORT');
      return fail('INVALID_AZ');
    }
    return {
      ok: true,
      digits: normalized,
      e164: `+${normalized}`,
      countryCode: '994',
      region: 'AZ',
      national: normalized.slice(3),
      validation: 'rules',
    };
  }

  if (national.startsWith('0')) return fail('INVALID_TRUNK');

  const rule = COUNTRY_RULES[cc];
  const maxNational = E164_MAX_DIGITS - cc.length;
  const min = rule ? rule.min : GENERIC_MIN_NATIONAL;
  const max = rule ? Math.min(rule.max, maxNational) : maxNational;

  if (national.length < min) return fail('TOO_SHORT');
  if (national.length > max) return fail('TOO_LONG');
  if (rule && rule.pattern && !rule.pattern.test(national)) return fail('INVALID_FORMAT');

  return {
    ok: true,
    digits: cc + national,
    e164: `+${cc}${national}`,
    countryCode: cc,
    region: rule ? rule.region : 'XX',
    national,
    validation: rule ? 'rules' : 'length-only',
  };
}

/**
 * Daxili saxlama formatı: E.164 rəqəmləri, "+" olmadan (WhatsApp JID ilə eyni).
 * @returns {string|null}
 */
function normalizeDigits(raw) {
  const r = parsePhone(raw);
  return r.ok ? r.digits : null;
}

/** Normallaşdırılmış rəqəmləri (994… / 90…) göstərmə formatına çevirir. */
function formatDisplay(digits) {
  const d = String(digits || '').replace(/\D/g, '');
  if (!d) return '';
  if (d.startsWith('994') && d.length === 12) {
    return `+${d.slice(0, 3)} ${d.slice(3, 5)} ${d.slice(5, 8)} ${d.slice(8, 10)} ${d.slice(10, 12)}`;
  }
  if (d.startsWith('90') && d.length === 12) {
    return `+90 ${d.slice(2, 5)} ${d.slice(5, 8)} ${d.slice(8, 10)} ${d.slice(10, 12)}`;
  }
  return `+${d}`;
}

/** Siyahılarda yığcam göstərmə: AZ → 0501234567, digərləri → +E.164. */
function formatShort(digits) {
  const d = String(digits || '').replace(/\D/g, '');
  if (d.startsWith('994') && d.length === 12) return `0${d.slice(3)}`;
  return d ? `+${d}` : '';
}

/** Loglar üçün maskalanmış nömrə: +994•••••4567 */
function maskPhone(digits) {
  const d = String(digits || '').replace(/\D/g, '');
  if (d.length <= 6) return d ? '•••' : '';
  return `+${d.slice(0, 3)}${'•'.repeat(Math.max(3, d.length - 7))}${d.slice(-4)}`;
}

module.exports = {
  parsePhone,
  normalizeDigits,
  detectCallingCode,
  formatDisplay,
  formatShort,
  maskPhone,
  REASONS,
  COUNTRY_RULES,
};
