/**
 * Phone helpers — parsing of name/number lists for .rr and .ss.
 *
 * Validation & normalization is delegated to lib/phoneNumber.js:
 *  - Azərbaycan nömrələri (mövcud qaydalar): 0501234567, +994501234567 …
 *  - "+" ilə başlayan beynəlxalq nömrələr (+90 Türkiyə və s.) ölkə kodu və
 *    formatına görə yoxlanılır; ölkə kodu HEÇ VAXT təxmin edilmir.
 *
 * Daxili format: E.164 rəqəmləri "+" olmadan (994501234567, 905321234567).
 * Bu modul yalnız siyahı parsinqi, dublikat aşkarı və istifadəçi mesajlarını
 * idarə edir.
 */
const { isValidAzerbaijanMobile } = require('./azPhone');
const { parsePhone, normalizeDigits, formatDisplay } = require('./phoneNumber');

const DEFAULT_COUNTRY_CODE = '994';

const NUMBER_RE = /^\+?[\d\s\-().]*\d[\d\s\-().]*$/;

const normalizePhone = normalizeDigits;
const formatPhone = formatDisplay;

/** Clean a name for storage (trim, collapse whitespace). */
function cleanName(name) {
  if (name === null || name === undefined) return '';
  return String(name).trim().replace(/\s+/g, ' ');
}

/**
 * Validate a contact name.
 * @returns {{ok: boolean, name?: string, reason?: string}}
 */
function validateName(name) {
  const clean = cleanName(name);
  if (!clean) return { ok: false, reason: 'Kontakt adı boş ola bilməz' };
  if (clean.length > 80) return { ok: false, reason: `Kontakt adı çox uzundur (${clean.length} simvol, maksimum 80)` };
  return { ok: true, name: clean };
}

/** Sətirdəki son "söz" nömrəyə bənzəyirmi (ən azı 7 rəqəm)? */
function looksLikeNumberToken(token) {
  if (!NUMBER_RE.test(token)) return false;
  return token.replace(/\D/g, '').length >= 7;
}

function numberError(raw) {
  const r = parsePhone(raw);
  return r.ok ? null : `Yanlış telefon nömrəsi: "${String(raw).trim()}" — ${r.reason}`;
}

/**
 * Parse raw contact text into { name, phone } entries.
 * Format: name on one line, number on the next (or on the same line).
 *
 * @returns {{contacts: Array<{name, phone}>, errors: Array<{line, reason}>}}
 */
function parseContacts(text) {
  const lines = String(text || '')
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l.length > 0);

  const contacts = [];
  const errors = [];
  let i = 0;

  while (i < lines.length) {
    const line = lines[i];

    // Same line: "Name Surname 0501234567" / "Name +905321234567"
    const parts = line.split(/\s+/);
    const lastPart = parts[parts.length - 1];
    // "Name 050 123 45 67" kimi boşluqlu nömrələr: sondan nömrə hissələrini topla
    let numStart = parts.length;
    while (numStart > 0 && /^[\d+\-().]+$/.test(parts[numStart - 1])) numStart--;
    const numberText = parts.slice(numStart).join(' ');
    if (parts.length > 1 && numStart < parts.length && numStart > 0 && looksLikeNumberToken(numberText)) {
      const name = cleanName(parts.slice(0, numStart).join(' '));
      const phone = normalizePhone(numberText);
      const nameCheck = validateName(name);
      if (nameCheck.ok && phone) {
        contacts.push({ name: nameCheck.name, phone });
      } else {
        errors.push({ line: i + 1, reason: phone ? nameCheck.reason : numberError(numberText) });
      }
      i += 1;
      continue;
    }

    // Pair of lines: name, then number
    const next = lines[i + 1];
    if (!looksLikeNumberToken(line) && next && NUMBER_RE.test(next)) {
      const phone = normalizePhone(next);
      const nameCheck = validateName(line);
      if (nameCheck.ok && phone) {
        contacts.push({ name: nameCheck.name, phone });
      } else {
        errors.push({ line: i + 2, reason: phone ? nameCheck.reason : numberError(next) });
      }
      i += 2;
      continue;
    }

    // Lone number without a name
    if (NUMBER_RE.test(line)) {
      errors.push({ line: i + 1, reason: `Ad yoxdur, yalnız nömrə: "${line}"` });
      i += 1;
      continue;
    }

    // Name without a number
    errors.push({ line: i + 1, reason: `Nömrə tapılmadı: "${line}"` });
    i += 1;
  }

  // Deduplicate by phone (keep first occurrence)
  const seen = new Set();
  const unique = contacts.filter((c) => {
    if (seen.has(c.phone)) return false;
    seen.add(c.phone);
    return true;
  });

  return { contacts: unique, errors };
}

/** "+" işarələrinə görə birləşmiş nömrələri ayırır: "+90 532 ... +994 50 ...". */
function splitOnPlus(chunk) {
  const pieces = chunk.split(/(?=\+)/).map((p) => p.trim()).filter(Boolean);
  return pieces.length > 1 ? pieces : [chunk];
}

/**
 * Extract phone numbers from arbitrary user text.
 *
 * Accepts numbers separated by newlines, commas, semicolons, spaces or any
 * other punctuation; numbers may contain internal separators
 * (050 123 45 67, 055-123-45-67, (050)1234567, +90 532 123 45 67).
 *
 * Heç bir rəqəm səssizcə silinmir: nömrə yoxlamadan keçməsə `invalid`
 * siyahısına səbəbi ilə düşür.
 *
 * @param {string} text
 * @returns {{numbers: string[], duplicates: string[], invalid: string[], invalidDetails: Array<{raw: string, reason: string, code: string}>}}
 */
function extractNumbers(text) {
  const numbers = [];
  const invalid = [];
  const invalidDetails = [];
  const duplicates = [];
  const seen = new Set();

  const push = (phone, raw) => {
    if (seen.has(phone)) {
      duplicates.push(String(raw || phone).trim());
      return;
    }
    seen.add(phone);
    numbers.push(phone);
  };
  const markInvalid = (raw, parsed) => {
    const clean = String(raw || '').trim();
    if (!clean) return;
    const p = parsed || parsePhone(clean);
    invalid.push(clean);
    invalidDetails.push({ raw: clean, reason: p.ok ? 'Yanlış nömrə' : p.reason, code: p.ok ? 'INVALID' : p.code });
  };

  const chunks = String(text || '')
    .split(/[\n,;]+/)
    .map((c) => c.trim())
    .filter((c) => c.length > 0);

  for (const chunk of chunks) {
    // Whole chunk looks like a number (digits + separators) → try as one
    // (bir neçə "+" nömrəsi yan-yana yazılıbsa da bu budaqa düşür)
    if (NUMBER_RE.test(chunk) || (/^[+\d\s\-().]+$/.test(chunk) && (chunk.match(/\+/g) || []).length > 1)) {
      const whole = parsePhone(chunk);
      if (whole.ok) {
        push(whole.digits, chunk);
        continue;
      }

      // "+90 532 123 45 67 +994 50 123 45 67" → hər "+" yeni nömrədir
      const plusPieces = splitOnPlus(chunk);
      if (plusPieces.length > 1) {
        for (const piece of plusPieces) {
          const r = parsePhone(piece);
          if (r.ok) push(r.digits, piece);
          else markInvalid(piece, r);
        }
        continue;
      }

      // "0501234567 0551234567" — "+"-sız, boşluqla ayrılmış yerli nömrələr:
      // hər hissə TAM nömrədirsə ayrıca qəbul edilir; hissələr ardıcıl birləşdirilir
      // yalnız birləşmə AZ qaydalarına uyğun gəlirsə (rəqəm silinmir).
      const parts = chunk.split(/\s+/);
      if (parts.length > 1 && !chunk.includes('+') && parts.every((p) => NUMBER_RE.test(p))) {
        let acc = '';
        const accParts = [];
        let any = false;
        const leftovers = [];
        for (const part of parts) {
          acc += part.replace(/\D/g, '');
          accParts.push(part);
          const r = parsePhone(acc);
          if (r.ok) {
            push(r.digits, accParts.join(' '));
            acc = '';
            accParts.length = 0;
            any = true;
          }
        }
        if (acc) leftovers.push(accParts.join(' '));
        if (any) {
          for (const l of leftovers) markInvalid(l);
          continue;
        }
      }
      markInvalid(chunk, whole);
      continue;
    }

    // Chunk contains letters (e.g. "Nömrəm: 0501234567") → extract digit runs
    const runs = chunk.match(/\+?\d{7,15}/g) || [];
    if (runs.length > 0) {
      for (const run of runs) {
        const r = parsePhone(run);
        if (r.ok) push(r.digits, run);
        else markInvalid(run, r);
      }
    } else {
      markInvalid(chunk, { ok: false, code: 'INVALID_CHARS', reason: 'Nömrə tapılmadı' });
    }
  }

  return { numbers, duplicates, invalid, invalidDetails };
}

/**
 * Parse a message containing phone numbers (separators: lines, commas,
 * spaces, etc.). Numbers are normalized, deduplicated and split into valid
 * vs invalid groups.
 * @returns {{numbers: string[], duplicates: string[], errors: Array<{line: number, reason: string}>}}
 */
function parseNumbers(text) {
  const { numbers, duplicates, invalidDetails } = extractNumbers(text);
  const errors = invalidDetails.map((d, i) => ({
    line: i + 1,
    reason: `Yanlış nömrə: "${d.raw}" — ${d.reason}`,
  }));
  return { numbers, duplicates, errors };
}

module.exports = {
  normalizePhone,
  isValidAzerbaijanMobile,
  parsePhone,
  parseContacts,
  parseNumbers,
  extractNumbers,
  DEFAULT_COUNTRY_CODE,
  cleanName,
  validateName,
  formatPhone,
};
