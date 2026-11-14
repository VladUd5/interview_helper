import nodemailer from 'nodemailer';
import type { Logger } from 'pino';

export interface Mailer { sendCode(email: string, code: string): Promise<void> }

export function createMailer(a: { smtpUrl?: string; from?: string; production: boolean; log: Logger }): Mailer {
  if (a.smtpUrl) {
    const transport = nodemailer.createTransport(a.smtpUrl);
    return {
      async sendCode(email, code) {
        await transport.sendMail({
          from: a.from, to: email, subject: 'Код входа',
          text: `Ваш код входа: ${code}. Он действует 10 минут.`,
        });
      },
    };
  }
  return {
    async sendCode(email, code) {
      if (a.production) throw new Error('SMTP is not configured');
      a.log.info({ email, code }, 'login code (no SMTP)');
    },
  };
}
