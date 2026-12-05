import { createServer, type Socket } from 'node:net';

/** Minimal loopback SMTP sink for exercising the real nodemailer transport. */
export async function testSmtp() {
  const messages: { recipient: string; code: string; raw: string }[] = [];
  const sockets = new Set<Socket>();
  const server = createServer((socket) => {
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));
    socket.on('error', () => undefined);
    socket.setEncoding('utf8');
    socket.write('220 localhost test SMTP\r\n');
    let buffer = '', recipient = '', data: string[] | undefined;
    socket.on('data', (chunk: string) => {
      buffer += chunk;
      let end: number;
      while ((end = buffer.indexOf('\r\n')) >= 0) {
        const line = buffer.slice(0, end);
        buffer = buffer.slice(end + 2);
        if (data) {
          if (line !== '.') { data.push(line); continue; }
          const raw = data.join('\r\n');
          const split = raw.indexOf('\r\n\r\n');
          const body = raw.slice(split + 4);
          const decoded = /Content-Transfer-Encoding: base64/i.test(raw.slice(0, split))
            ? Buffer.from(body, 'base64').toString() : body.replace(/=\r\n/g, '');
          messages.push({ recipient, raw, code: decoded.match(/\b\d{6}\b/)?.[0] ?? '' });
          data = undefined;
          socket.write('250 accepted\r\n');
        } else if (/^(EHLO|HELO) /i.test(line)) socket.write('250 localhost\r\n');
        else if (/^RCPT TO:/i.test(line)) {
          recipient = line.match(/<([^>]+)>/)?.[1] ?? '';
          socket.write('250 OK\r\n');
        } else if (line === 'DATA') { data = []; socket.write('354 send data\r\n'); }
        else if (line === 'QUIT') socket.end('221 bye\r\n');
        else socket.write('250 OK\r\n');
      }
    });
  });
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('SMTP did not bind');
  return {
    url: `smtp://127.0.0.1:${address.port}`, messages,
    async stop() {
      for (const socket of sockets) socket.destroy();
      await new Promise<void>((resolve, reject) => server.close((err) => err ? reject(err) : resolve()));
    },
  };
}
