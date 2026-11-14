import { afterEach, describe, expect, it } from 'vitest';
import { bundleAvailable } from '@ia/bundle-tools/loader';
import { call, captureLogs, closeSessions, collect, session } from '../harness.js';

describe.skipIf(!bundleAvailable())('журнал', () => {
  afterEach(closeSessions);
  it('тексты разговора не попадают в журнал уровня info', async () => {
    const lines = captureLogs('info');
    const s = await session({ script: [{ lane: 'them', atSec: 0.5, text: 'Секретный вопрос про зарплату?' }] });
    const got = s.transcripts(); void s.silence('interviewer', 2.5); await got.next();
    expect((await collect(s.manual(''))).text).toBe('Ответ smart-model'); // the leak check below is meaningful only when the answer arrived
    await call(s.client, 'setUserContext', { text: 'Контекст с тайной' });
    const all = lines.join('\n');
    expect(all).toContain('meeting opened');
    for (const secret of ['Секретный вопрос', 'Ответ smart-model', 'Контекст с тайной']) expect(all).not.toContain(secret);
  });
});
