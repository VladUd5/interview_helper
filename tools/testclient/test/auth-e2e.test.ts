import { describe, expect, it } from 'vitest';
import { bundleAvailable } from '@ia/bundle-tools/loader';
import { TestClient } from '../src/client.js';
import { startSystem } from './system.js';

describe.skipIf(!bundleAvailable())('двухфазный вход по настоящему протоколу без SMTP', () => {
  it('новый клиент подтверждает ранее запрошенный код без повторного start и создаёт встречу', async () => {
    const sys = await startSystem();
    const request = new TestClient({ addr: sys.addr });
    let confirm: TestClient | undefined;
    try {
      await request.requestLoginCode('user@mail.ru');
      request.close();
      confirm = new TestClient({ addr: sys.addr });
      // A second start would fail with code_already_sent; confirm must stand alone.
      await confirm.confirmLogin('user@mail.ru', '000000');
      const id = await confirm.createSession('Проверка входа', true);
      expect(id).toBeTruthy();
      expect(await sys.activeMeetingIds()).toEqual([id]);
      await confirm.complete();
      expect(await sys.activeMeetingIds()).toEqual([]);
    } finally {
      request.close();
      confirm?.close();
      await sys.stop();
    }
  }, 30_000);
});
