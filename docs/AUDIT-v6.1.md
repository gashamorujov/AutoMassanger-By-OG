# WpFastMesenger v6.1 — audit və dəyişikliklər

## Tapılan problemlər və həlləri

| # | Problem | Həll |
|---|---|---|
| 1 | Botda **heç bir giriş nəzarəti yox idi** — istənilən Telegram istifadəçisi sahibin WhatsApp hesabı ilə kütləvi göndəriş edə bilərdi | `modules/access.js`: ilk şəxsi yazan avtomatik sahib olur (konfiqurasiyasız); istəyə bağlı `ALLOWED_TELEGRAM_IDS` |
| 2 | **Auto-updater** hər 5 dəqiqədə *başqa repodan* (`-v5`) `git reset --hard` + `npm install` edirdi (uzaq kod icrası) | Default söndürülüb (`AUTO_UPDATE=true` ilə aktiv), repo `AUTO_UPDATE_REPO` |
| 3 | Yalnız AZ nömrələri dəstəklənirdi; dublikat aşkarı "son 9 rəqəm"ə görə idi (fərqli ölkələr toqquşa bilərdi) | `lib/phoneNumber.js` (E.164), normallaşdırmadan sonra dublikat |
| 4 | `azPhone.formatPhone/toLocal` 12 rəqəmli hər nömrəni AZ kimi formatlayırdı (TR də 12 rəqəmlidir) | Yalnız `994` üçün |
| 5 | Progress yeniləmələri fire-and-forget idi: gec gələn redaktə **yekun hesabatın üzərinə yaza bilirdi**; "message is not modified" xətası dublikat mesaj yaradırdı; 429 idarə olunmurdu | `ProgressReporter` (serial zəncir, throttle, trailing-edge), `withTelegramRetry` |
| 6 | Reporter xətası udulduqda hesabat "çatdırıldı" sayıla bilərdi (testlə aşkarlandı) | `finalDelivered` yoxlanılır, çatdırılmasa təkrar cəhd |
| 7 | `sendMessage` qayıtdıqdan sonra ACK dinlənirdi — sürətli ACK itirdi | Göndərişdən **əvvəl** dinləmə (`createAckWatcher`) |
| 8 | ACK gəlməsə də "uğurla göndərildi" kimi göstərilirdi, təsdiq səviyyəsi ayırd edilmirdi | `ack: server / unconfirmed`, hesabatda ayrıca say |
| 9 | Timeout xətasında retry mesajı **ikiqat göndərə** bilərdi | Timeout → "Göndəriş təsdiqlənmədi", təkrar göndərilmir |
| 10 | Çökmə zamanı "göndərilirdi" qalan kontakt resume-da yenidən göndərilirdi | `processing → unverified`, avtomatik təkrar yoxdur; resume yalnız `pending` |
| 11 | Retry linear (2s,4s) idi, xəta təsnifi yox idi; yanlış JID də təkrar yoxlanılırdı | `classifyError`, exponential backoff + jitter, daimi xətada retry yoxdur, rate-limit-də uzun gözləmə |
| 12 | Qeydiyyat yoxlaması bütün siyahı üçün əvvəlcədən idi; Baileys `onWhatsApp` qeydiyyatsızları **nəticədən çıxardığı** üçün "qeydiyyatda deyil" heç vaxt görünmürdü | Partiyalarla, lazım olduqca; etibarlılıq qaydaları `waPresence.queryChunk` (aşağıda) |
| 13 | Temp təmizləyici **bütün** faylları 5 dəqiqədən bir silirdi → təsdiq gözləyən media itə bilərdi | Yalnız `TEMP_FILE_MAX_AGE_MIN`-dən köhnə fayllar |
| 14 | Faylların yazılması atomik deyildi (çökmədə yarımçıq JSON) | `lib/atomicWrite.js` (jobs, contacts, sessions, recent-sends) |
| 15 | Loglarda mesaj mətni, telefon nömrələri və (xəta URL-lərində) bot tokeni görünə bilərdi | `modules/logger.js`: token/nömrə redaksiyası, `LOG_FORMAT=json` |
| 16 | Eyni istifadəçinin paralel callback/mesajları state-i pozurdu; `/start` köhnə state-i təmizləmirdi; naməlum callback mətn kimi icra olunurdu | `chatLock` (çat üzrə ardıcıllıq, `.cc`/🛑 istisna), `lib/callbacks.js` doğrulama, `/start` reset |
| 17 | Telegram fayl yükləmə: ölçü limiti/HTTP status yoxlaması yox idi | `TG_MAX_DOWNLOAD_MB`, status yoxlaması |
| 18 | Eyni kampaniya (eyni çat+mesaj+alıcılar) paralel başladıla bilirdi | `campaignFingerprint` ilə blok |
| 19 | Yanlış nömrələr göndərişdən əvvəl silinir, hesabatda görünmürdü | Job-da `invalid` status, səbəblə hesabatda |
| 20 | Hesabat Telegram limiti üçün planlanmamışdı | A–D bölmələri, nömrələnmiş hissələr / `.txt` fayl, diskdə saxlama + yenidən çatdırma |

## WhatsApp inteqrasiyasının real imkanları (Baileys) — dürüst qeydlər

* **Göndərildi** = `sock.sendMessage` uğurlu oldu (serverə ötürüldü). Server ACK (`messages.update` status ≥ 2) gələrsə ✓ ilə işarələnir; gəlməzsə "təsdiq alınmadı". **Çatdırılma/oxunma** bu mərhələdə iddia edilmir.
* **Qeydiyyat yoxlaması**: Baileys `onWhatsApp` yalnız qeydiyyatlı nömrələri qaytarır. "Qeydiyyatda deyil" yalnız belə hallarda verilir: (a) cavab `exists:false` ehtiva edir; (b) sorğu uğurludur və cavabdakı bütün JID-lər gözlənilən formatdadır, nömrə isə yoxdur; (c) boş cavab tək-tək yenidən yoxlanılıb. Sorğu xətası və ya tanınmayan (LID) JID formatı → **naməlum** (nömrəyə göndəriş cəhd olunur, "yoxdur" iddia edilmir).
* **Kontakt adı**: Baileys bu layihədə telefonun ünvan kitabçasını vermir. Ad mənbəyi botun daxili kontakt bazasıdır (`.rr`) və ya yoxdursa normallaşdırılmış nömrə göstərilir.
* **Nömrə yoxlaması**: libphonenumber metadata-sı əlavə edilməyib (əlavə asılılıq artırılmadı). Dəqiq qaydalar `COUNTRY_RULES` cədvəlindəki ölkələr üçündür (AZ, TR, RU/KZ, US/CA, GB, DE, FR, IT, ES, NL, UA, GE, AM, UZ, KG, TJ, TM, IR, AE, SA, IN, CN, JP, KR, BR, MX); digər ölkə kodları üçün ölkə kodu + ümumi E.164 uzunluq yoxlanılır və nəticədə `validation: 'length-only'` qeyd olunur. Tam metadata lazımdırsa `libphonenumber-js` əlavə edilib `parsePhone` onunla əvəzlənə bilər.
* **Anti-spam**: gecikmələr/limitlər aşılmır; `rate-overlimit` xətasında uzun gözləmə ilə məhdud retry edilir. "İcazəli kontaktlara göndəriş" məsuliyyəti istifadəçidədir — bot rıza yoxlaya bilmir.

## Davranış dəyişiklikləri (diqqət!)

1. **Sahib avtomatik təyin olunur**: deploydan sonra ilk şəxsi mesajı yazan sahib olur. Deploy etdikdən dərhal sonra botu özünüz açın. Daimi volume yoxdursa (`data/` silinirsə) redeploydan sonra sahib yenidən təyin olunur.
2. **Auto-update söndürülüb.**
3. `+` olmadan yazılmış xarici nömrə (məs. `905321234567`) artıq rədd edilir (səbəb göstərilir) — əvvəl isə ümumiyyətlə yalnız AZ qəbul olunurdu.
4. Unregistered nömrələrin job statusu `skipped` əvəzinə `not_registered`-dir (`skipCount` onları hələ də sayır).

## Qalan risklər

* **Real WhatsApp/Telegram ilə end-to-end yoxlama aparılmayıb** (bu mühitdə şəbəkə və hesab yoxdur). Staging hesabında 3–5 nömrə ilə sınaqdan keçirin; xüsusən server-ACK davranışı və `onWhatsApp` cavab formatı Baileys versiyasından asılıdır.
* Sessiya (`sessions/`) faylları şifrələnmir — volume/fayl icazələrini qoruyun. `data/contacts.json` şəxsi nömrələr saxlayır (repo PRIVATE olmalıdır).
* Çox böyük siyahılarda (10 000+) job faylı hər yenilənmədə tam yazılır; bu həcm üçün SQLite-a keçid tövsiyə olunur.
* `unverified` kontaktlar avtomatik təkrar göndərilmir (dublikat riski) — istifadəçi hesabata baxıb qərar verməlidir.
