import { parseArgs } from 'node:util';
import { runLoad } from './load.js';

const { values } = parseArgs({
  options: {
    addr: { type: 'string' }, secure: { type: 'boolean', default: false }, meetings: { type: 'string', default: '30' },
    minutes: { type: 'string', default: '30' }, metrics: { type: 'string' }, code: { type: 'string' }, out: { type: 'string' },
  },
});
const meetings = Number(values.meetings);
const minutes = Number(values.minutes);
if (!values.addr || !values.metrics || !values.code || !Number.isInteger(meetings) || meetings <= 0 || !Number.isFinite(minutes) || minutes <= 0) {
  console.error('usage: load --addr <host:port> [--secure] --meetings 30 --minutes 30 --metrics <адрес HTTP узла> --code 000000 [--out <файл>]');
  process.exitCode = 2;
} else {
  try {
    const result = await runLoad({ addr: values.addr, secure: values.secure, meetings, minutes, metrics: values.metrics, code: values.code, out: values.out, log: console.log });
    if (!result.passed) process.exitCode = 1;
  } catch (error) {
    console.error(`Нагрузочный прогон не завершён: ${(error as Error).message}`);
    process.exitCode = 1;
  }
}
