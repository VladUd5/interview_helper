import { describe, expect, it } from 'vitest';
import { ECHO_WINDOW_MS, EchoSuppressor, REVERSE_ECHO_WINDOW_MS } from '../../src/engine/echo.js';

describe('EchoSuppressor', () => {
  it('suppresses exact and near-exact speaker bleed from them into me', () => {
    const echo = new EchoSuppressor();
    const t0 = 10_000;
    echo.recordThem('Расскажите про ваш опыт с PostgreSQL и транзакциями.', t0);

    expect(echo.isEcho('Расскажите про ваш опыт с PostgreSQL и транзакциями', '', t0 + 400)).toBe(true);
    expect(echo.isEcho('про ваш опыт с PostgreSQL', '', t0 + 900)).toBe(true);
  });

  it('suppresses echo against live open draft on them before them finalizes', () => {
    const echo = new EchoSuppressor();
    const t0 = 20_000;
    expect(echo.isEcho('как устроен event loop', 'Как устроен event loop в Node.js?', t0)).toBe(true);
  });

  it('does not suppress genuine user answers', () => {
    const echo = new EchoSuppressor();
    const t0 = 30_000;
    echo.recordThem('Расскажите про ваш опыт с PostgreSQL и транзакциями.', t0);

    expect(echo.isEcho('Я работал с индексами, партиционированием и оптимизацией запросов три года.', '', t0 + 800)).toBe(false);
    expect(echo.isEcho('Да, конечно, давайте разберём этот кейс.', '', t0 + 1200)).toBe(false);
  });

  it('expires old them utterances outside the echo window', () => {
    const echo = new EchoSuppressor();
    const t0 = 40_000;
    echo.recordThem('Посчитай от одного до трёх', t0);

    expect(echo.isEcho('Посчитай от одного до трёх', '', t0 + ECHO_WINDOW_MS + 500)).toBe(false);
  });

  it('suppresses split chunks across two consecutive them utterances', () => {
    const echo = new EchoSuppressor();
    const t0 = 50_000;
    echo.recordThem('Как работает сборщик мусора', t0);
    echo.recordThem('в движке V8 и поколение young?', t0 + 600);

    expect(echo.isEcho('сборщик мусора в движке V8', '', t0 + 1100)).toBe(true);
  });

  it('suppresses fuzzy distorted echo endings and minor STT artifacts', () => {
    const echo = new EchoSuppressor();
    const t0 = 60_000;
    echo.recordThem('Расскажите про микросервисы, балансировку нагрузки и транзакциями.', t0);

    // Distorted Russian case endings / minor character artifact from room echo STT
    expect(echo.isEcho('расскажи про микросервис балансировки нагрузке и транзакциях', '', t0 + 700)).toBe(true);
    // Distinct user answer with a single shared topic word must NOT be suppressed
    expect(echo.isEcho('В нашей архитектуре микросервисы общались через gRPC и брокер событий.', '', t0 + 900)).toBe(false);
  });

  it('does not suppress short whole-word candidate answers that are substrings of interviewer words', () => {
    const echo = new EchoSuppressor();
    const t0 = 65_000;
    echo.recordThem('Почему интернет рвётся и какие метрики внутри сервиса?', t0);

    // "нет" inside "интернет", "три" inside "метрики"/"внутри" must NOT be muted!
    expect(echo.isEcho('Нет.', '', t0 + 600)).toBe(false);
    expect(echo.isEcho('Три.', '', t0 + 700)).toBe(false);
    expect(echo.isEcho('нет три', '', t0 + 800)).toBe(false);

    // Exact whole-word single-word echo IS still suppressed within singleWordWindowMs
    expect(echo.isEcho('интернет', '', t0 + 600)).toBe(true);
    expect(echo.isEcho('метрики', '', t0 + 700)).toBe(true);
  });

  it('suppresses strict reverse cross-bleed from me into them without muting real interviewer questions', () => {
    const echo = new EchoSuppressor();
    const t0 = 70_000;
    echo.recordMe('Я настраивал репликацию базы данных и партиционирование таблиц в продакшене.', t0);

    // Direct cross-bleed duplicate of candidate speech on `them` within 2.5s
    expect(echo.isReverseEcho('настраивал репликацию базы данных и партиционирование таблиц', '', t0 + 900)).toBe(true);
    // Live open draft on `me` bleeding into `them`
    expect(
      echo.isReverseEcho(
        'использовали пул соединений pgbouncer перед кластером',
        'Мы использовали пул соединений pgbouncer перед кластером',
        t0 + 1000,
      ),
    ).toBe(true);

    // Short clarifying question from interviewer echoing 2 words with '?' must NOT be muted
    expect(echo.isReverseEcho('Партиционирование таблиц?', '', t0 + 900)).toBe(false);
    // Real follow-up question from interviewer sharing topic words must NOT be muted
    expect(echo.isReverseEcho('А как именно вы мониторили лаг репликации базы данных?', '', t0 + 1000)).toBe(false);
    // Expired outside reverse window (~2500 ms) must NOT be muted
    expect(
      echo.isReverseEcho(
        'настраивал репликацию базы данных и партиционирование таблиц',
        '',
        t0 + REVERSE_ECHO_WINDOW_MS + 300,
      ),
    ).toBe(false);
  });
});
