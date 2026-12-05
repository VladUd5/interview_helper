import * as grpc from '@grpc/grpc-js';
import pino from 'pino';
import { describe, expect, it } from 'vitest';
import { CoreError, verifyToken } from '@ia/shared';
import { startCoreApp, SECRET } from '../../../apps/core/test/helpers/app.js';
import { testSmtp } from '../../../apps/core/test/helpers/smtp.js';
import { createMailer } from '../../../apps/core/src/auth/mailer.js';
import type { CoreConfig } from '../../../apps/core/src/config.js';
import { buildNode } from '../../../apps/node/src/node.js';
import { HttpCore } from '../../../apps/node/src/core/http-core.js';
import { MemoryCore } from '../../../apps/node/src/core/memory-core.js';
import { createGrpcServer } from '../../../apps/node/src/compat/server.js';
import { interviewService } from '../../../apps/node/src/compat/proto.js';
import { nativeMeetingService } from '../../../apps/node/src/native/proto.js';
import { nativeAuthHandlers } from '../../../apps/node/src/native/auth.js';

function client(service: grpc.ServiceDefinition, addr: string): grpc.Client {
  const Client = grpc.makeGenericClientConstructor(service, 'test');
  return new Client(addr, grpc.credentials.createInsecure());
}

function unary<T extends object>(connection: grpc.Client, method: string, request: object, metadata = new grpc.Metadata()): Promise<T> {
  return new Promise((resolve, reject) => {
    (connection as any)[method](request, metadata, { deadline: Date.now() + 10_000 }, (err: grpc.ServiceError | null, result: T) =>
      err ? reject(err) : resolve(result));
  });
}

describe('Н1: native-вход по реальному gRPC и локальному SMTP', () => {
  it('подтверждает доставленный код один раз, сохраняет allowlist и старый сервис на том же слушателе', async () => {
    const smtp = await testSmtp();
    const log = pino({ level: 'silent' });
    const core = await startCoreApp({ listen: true, mailer: createMailer({ smtpUrl: smtp.url, from: 'login@example.test', production: true, log }) });
    const config: CoreConfig = core.config;
    config.devFixedCode = undefined;
    const email = 'native@example.test';
    await core.allow(email);
    const httpCore = new HttpCore({ url: core.url, secret: SECRET });
    const node = buildNode({ core: httpCore, log, env: { GRPC_PORT: '0', HTTP_PORT: '0' } });
    let native: grpc.Client | undefined;
    let legacy: grpc.Client | undefined;
    try {
      const { addr } = await node.start();
      native = client(nativeMeetingService, addr);
      legacy = client(interviewService, addr);
      expect(await unary(native, 'requestLoginCode', { email })).toEqual({});
      expect(smtp.messages).toHaveLength(1);
      const code = smtp.messages[0]!.code;
      expect(code).toMatch(/^\d{6}$/);
      await expect(unary(native, 'requestLoginCode', { email })).rejects.toMatchObject({ code: grpc.status.RESOURCE_EXHAUSTED });
      await expect(unary(native, 'confirmLoginCode', { email, code: code === '000000' ? '111111' : '000000' }))
        .rejects.toMatchObject({ code: grpc.status.INVALID_ARGUMENT });
      await expect(unary(native, 'requestLoginCode', { email: 'denied@example.test' }))
        .rejects.toMatchObject({ code: grpc.status.PERMISSION_DENIED });
      await expect(unary(native, 'confirmLoginCode', { email: 'denied@example.test', code }))
        .rejects.toMatchObject({ code: grpc.status.PERMISSION_DENIED });
      expect(smtp.messages).toHaveLength(1);
      // Confirmation is a separate RPC and must not request another code.
      const result = await unary<{ accessToken: string }>(native, 'confirmLoginCode', { email, code });
      expect(result.accessToken).toBeTruthy();
      expect(await verifyToken(await httpCore.jwks(), result.accessToken)).toMatchObject({ email });
      await expect(unary(native, 'confirmLoginCode', { email, code })).rejects.toMatchObject({ code: grpc.status.INVALID_ARGUMENT });
      const auth = new grpc.Metadata();
      auth.set('authorization', `Bearer ${result.accessToken}`);
      expect(await unary(legacy, 'getUserInfo', {}, auth)).toMatchObject({ user: { email } });
      expect(smtp.messages).toHaveLength(1);
    } finally {
      native?.close();
      legacy?.close();
      await node.stop();
      await httpCore.close();
      await core.stop();
      await smtp.stop();
    }
  }, 30_000);

  it('не возвращает внутренние ошибки ядра клиенту', async () => {
    const core = new MemoryCore();
    core.startLogin = async () => { throw new CoreError('invalid', 'private-email-token-code'); };
    core.confirmLogin = async () => { throw new Error('private-email-token-code'); };
    const server = createGrpcServer({}, nativeAuthHandlers(core));
    const port = await new Promise<number>((resolve, reject) => server.bindAsync('127.0.0.1:0', grpc.ServerCredentials.createInsecure(),
      (err, bound) => err ? reject(err) : resolve(bound)));
    const native = client(nativeMeetingService, `127.0.0.1:${port}`);
    try {
      await expect(unary(native, 'requestLoginCode', { email: 'user@example.test' }))
        .rejects.toMatchObject({ code: grpc.status.INVALID_ARGUMENT, details: 'Неверный запрос' });
      await expect(unary(native, 'confirmLoginCode', { email: 'user@example.test', code: '123456' }))
        .rejects.toMatchObject({ code: grpc.status.INTERNAL, details: 'Внутренняя ошибка' });
    } finally {
      native.close();
      await new Promise<void>((resolve) => server.tryShutdown(() => resolve()));
    }
  }, 15_000);
});
