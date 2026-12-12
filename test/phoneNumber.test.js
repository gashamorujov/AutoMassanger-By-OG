const test = require('node:test');
const assert = require('node:assert/strict');
const { parsePhone, normalizeDigits, formatDisplay, formatShort, maskPhone } = require('../lib/phoneNumber');
const { extractNumbers, parseContacts, normalizePhone } = require('../lib/phone');

const ok = (raw) => { const r = parsePhone(raw); assert.equal(r.ok, true, `${raw}: ${r.reason}`); return r; };
const bad = (raw, code) => { const r = parsePhone(raw); assert.equal(r.ok, false, `${raw} should be invalid`); if (code) assert.equal(r.code, code, raw); return r; };

test('Azərbaycan: mövcud formatlar işləməyə davam edir', () => {
  for (const x of ['+994501234567', '994501234567', '0501234567', '501234567', '050 123 45 67', '(050) 123-45-67', '+994 50 123 45 67', '9940501234567']) {
    assert.equal(ok(x).e164, '+994501234567', x);
  }
  assert.equal(ok('0501234567').region, 'AZ');
});

test('Azərbaycan: yanlış prefiks/uzunluq rədd edilir', () => {
  bad('0121234567', 'INVALID_AZ');
  bad('+994121234567', 'INVALID_AZ');
  bad('050123456', undefined);
  bad('+99450123', 'TOO_SHORT');
});

test('Türkiyə +90', () => {
  const r = ok('+90 532 123 45 67');
  assert.equal(r.e164, '+905321234567');
  assert.equal(r.region, 'TR');
  bad('+90532123456', 'TOO_SHORT');
  bad('+9053212345678', 'TOO_LONG');
  bad('+90 0532 123 45 67', 'INVALID_TRUNK');
  bad('+90 132 123 45 67', 'INVALID_FORMAT');
});

test('digər beynəlxalq nömrələr', () => {
  assert.equal(ok('+49 151 12345678').region, 'DE');
  assert.equal(ok('+1 (202) 555-0123').e164, '+12025550123');
  assert.equal(ok('+44 7911 123456').region, 'GB');
  assert.equal(ok('+7 912 345 67 89').e164, '+79123456789');
  assert.equal(ok('+998 90 123 45 67').region, 'UZ');
  const generic = ok('+353 85 123 4567');
  assert.equal(generic.validation, 'length-only');
});

test('"+" olmadan xarici nömrə: ölkə kodu təxmin edilmir və +994 əlavə olunmur', () => {
  bad('905321234567', 'NEED_PLUS');
  bad('05321234567', 'NEED_PLUS');
  bad('0090532123456', 'NEED_PLUS');
  assert.equal(normalizePhone('905321234567'), null);
  // +90 nömrəsi heç vaxt 994 ilə başlamır
  assert.ok(!ok('+905321234567').digits.startsWith('994'));
});

test('boş, hərf, qeyri-icazəli simvol, yanlış ölkə kodu', () => {
  bad('', 'EMPTY'); bad('   ', 'EMPTY'); bad(null, 'EMPTY'); bad(undefined, 'EMPTY');
  bad('abc', 'INVALID_CHARS'); bad('050123456a', 'INVALID_CHARS'); bad('+90532abc4567', 'INVALID_CHARS');
  bad('+0501234567', 'UNKNOWN_COUNTRY'); bad('+3', undefined); bad('+999 123 456 789', 'UNKNOWN_COUNTRY');
  bad('050+1234567', 'INVALID_PLUS'); bad('++994501234567', 'INVALID_PLUS');
  bad('+1234567890123456', 'TOO_LONG');
});

test('rəqəmlər səssizcə silinmir', () => {
  // artıq rəqəm → TOO_LONG, kəsilib etibarlı nömrəyə çevrilmir
  bad('+99450123456789');
  bad('05012345678');
  assert.equal(normalizeDigits('+994501234567 8'), null);
});

test('formatlar', () => {
  assert.equal(formatDisplay('994501234567'), '+994 50 123 45 67');
  assert.equal(formatDisplay('905321234567'), '+90 532 123 45 67');
  assert.equal(formatDisplay('4915112345678'), '+4915112345678');
  assert.equal(formatShort('994501234567'), '0501234567');
  assert.equal(formatShort('905321234567'), '+905321234567');
  assert.match(maskPhone('994501234567'), /^\+994•+4567$/);
});

test('extractNumbers: qarışıq siyahı, dublikat (normallaşdırmadan sonra) və səbəblər', () => {
  const { numbers, duplicates, invalid, invalidDetails } = extractNumbers(
    '0501234567\n+994 50 123 45 67\n+90 532 123 45 67\n905321234567\n+49 151 12345678\nsalam\n0123456789'
  );
  assert.deepEqual(numbers, ['994501234567', '905321234567', '4915112345678']);
  assert.equal(duplicates.length, 1);
  assert.equal(invalid.length, 3);
  assert.ok(invalidDetails.every((d) => d.reason && d.code));
  assert.equal(invalidDetails.find((d) => d.raw === '905321234567').code, 'NEED_PLUS');
});

test('extractNumbers: eyni sətirdə bir neçə "+" nömrəsi ayrılır', () => {
  const { numbers } = extractNumbers('+90 532 123 45 67 +994 50 123 45 67');
  assert.deepEqual(numbers, ['905321234567', '994501234567']);
});

test('extractNumbers: fərqli ölkələrin son 9 rəqəmi eyni olsa da dublikat sayılmır', () => {
  const { numbers, duplicates } = extractNumbers('+994501234567\n+905012345670\n+4915012345670');
  assert.equal(numbers.length, 3);
  assert.equal(duplicates.length, 0);
});

test('parseContacts: xarici nömrə ilə ad + nömrə', () => {
  const { contacts, errors } = parseContacts('Ahmet Yılmaz +90 532 123 45 67\nƏli Məmmədov 0501234567\n\nXarici\n905321234567');
  assert.deepEqual(contacts, [
    { name: 'Ahmet Yılmaz', phone: '905321234567' },
    { name: 'Əli Məmmədov', phone: '994501234567' },
  ]);
  assert.equal(errors.length, 1);
  assert.match(errors[0].reason, /\+/);
});
