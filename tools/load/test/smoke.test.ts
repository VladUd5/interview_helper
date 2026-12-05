import { afterAll, describe, expect, it } from 'vitest';
import { bundleAvailable } from '@ia/bundle-tools/loader';
import { flushAudioWrites } from '../../testclient/src/client.js';
import { runLoad } from '../src/load.js';
import { startSystem } from '../../testclient/test/system.js';

it('ограничивает подвисшую запись и отменяет аудиопоток', async () => {
  let cancelled = false;
  const stalledWrite = new Promise<void>(() => undefined);
  await expect(flushAudioWrites([stalledWrite], 10, () => { cancelled = true; })).rejects.toThrow('audio write flush timed out');
  expect(cancelled).toBe(true);
});

describe.skipIf(!bundleAvailable())('инструмент нагрузки', () => {
  it('короткий прогон: 3 встречи, 20 секунд, все критерии выполнены', async () => {
    const sys = await startSystem({
      emails: Array.from({ length: 3 }, (_, i) => `load${i + 1}@test.local`),
      script: [
        { lane: 'them', atSec: 1, text: 'Что такое индекс?' },
        { lane: 'them', atSec: 9, text: 'Как работает индекс базы данных?' },
        { lane: 'them', atSec: 17, text: 'Почему индексы ускоряют поиск?' },
      ],
    });
    try {
      const result = await runLoad({ addr: sys.addr, metrics: sys.httpUrl, meetings: 3, seconds: 20, code: '000000' });
      expect(result).toMatchObject({ passed: true, meetings: 3, fragmentsSent: result.fragmentsReceived });
      expect(result.criteria.find((criterion) => criterion.name.includes('Каждое объявление'))?.detail).toContain('9 ответов');
    } finally {
      await sys.stop();
    }
  }, 60_000);

  it('частичный сбой входа ждёт остальные setup и закрывает уже созданные встречи', async () => {
    const sys = await startSystem({ emails: ['load1@test.local'] });
    try {
      await expect(runLoad({ addr: sys.addr, metrics: sys.httpUrl, meetings: 2, seconds: 1, code: '000000' })).rejects.toBeDefined();
      await sys.flush();
      expect(await sys.activeMeetingIds()).toEqual([]);
    } finally {
      await sys.stop();
    }
  }, 30_000);
});
