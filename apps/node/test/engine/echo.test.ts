import { describe, expect, it } from 'vitest';
import { ECHO_WINDOW_MS, EchoSuppressor } from '../../src/engine/echo.js';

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
});
