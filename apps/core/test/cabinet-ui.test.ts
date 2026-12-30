import Fastify from 'fastify';
import { describe, expect, it } from 'vitest';
import { browserScript } from '../src/cabinet-browser.js';
import { cabinetPage } from '../src/cabinet-page.js';

describe('cabinet UI assets', () => {
  it('serves the context library, real review/history controls and document lifecycle guidance', async () => {
    const app = Fastify();
    await app.register(cabinetPage);
    const response = await app.inject({ method: 'GET', url: '/cabinet/' });
    expect(response.statusCode).toBe(200);
    expect(response.headers['content-security-policy']).toContain("script-src 'self'");
    expect(response.headers['content-security-policy']).toContain("font-src 'self'");
    const font = await app.inject({ method: 'GET', url: '/cabinet/fonts/inter-cyrillic-wght-normal.woff2' });
    expect(font.statusCode).toBe(200);
    expect(font.headers['content-type']).toContain('font/woff2');
    const missingFont = await app.inject({ method: 'GET', url: '/cabinet/fonts/unknown.woff2' });
    expect(missingFont.statusCode).toBe(404);
    const html = response.body;
    for (const id of ['context-list', 'context-empty', 'context-name', 'context-create', 'context-cancel',
      'meeting-state', 'review-coverage', 'refresh-review', 'events-more', 'delete-meeting', 'documents-empty',
      'model-latency-heading', 'refresh-model-latency', 'model-latency-status', 'model-latency-list',
      'account-password-section', 'account-password-form', 'account-password-input',
      'account-password-save', 'account-password-delete', 'account-password-status',
      'hh-autopilot', 'hh-session-status', 'hh-user-action-banner', 'hh-resume-after-action',
      'hh-daily-counters', 'hh-counter-resumes', 'hh-counter-applies', 'hh-counter-chats',
      'hh-session-form', 'hh-session-file', 'hh-session-json', 'hh-session-save', 'hh-session-delete',
      'hh-autopilot-settings-form', 'hh-autopilot-enabled', 'hh-target-role', 'hh-search-query',
      'hh-desired-salary', 'hh-profile-text', 'hh-excluded-terms', 'hh-daily-apply-limit',
      'hh-daily-chat-limit', 'hh-daily-resume-limit', 'hh-run-full-cycle', 'hh-run-resume',
      'hh-run-apply', 'hh-run-chat', 'hh-stop', 'hh-actions-list', 'hh-actions-empty']) {
      expect(html).toContain(`id="${id}"`);
    }
    expect(html).toContain('Изменения не меняют уже начатую встречу');
    expect(html).toContain('Файл TXT, Markdown или PDF — до 2 МБ');
    await app.close();
  });

  it('keeps private rendering text-only and wires bounded, owner-scoped cabinet workflows', () => {
    expect(() => new Function(browserScript)).not.toThrow();
    expect(browserScript).toContain("api('/settings/contexts')");
    expect(browserScript).toContain("'/settings/contexts/' + encodeURIComponent(context.id) + '/activate'");
    expect(browserScript).toContain("api('/settings')");
    expect(browserScript).toContain('latencyPollBackoff = 15_000');
    expect(browserScript).toContain("const enabledProfiles = options.filter((model) => model.enabled !== false)");
    expect(browserScript).toContain("'fixed-delay-80ms'");
    expect(browserScript).toContain("api('/settings/model', 'PUT', { kind, key })");
    expect(browserScript).toContain("api('/account/access')");
    expect(browserScript).toContain("api('/account/password', 'PUT', { password })");
    expect(browserScript).toContain("api('/account/password', 'DELETE')");
    expect(browserScript).toContain("byId('refresh-model-latency').onclick = () => void refreshModelLatency()");
    expect(browserScript).toContain("result.state === 'pending' && reviewPollCount < 5");
    expect(browserScript).toContain("textContent = item.text");
    expect(browserScript).toContain("textContent = '«' + evidence.quote + '»'");
    expect(browserScript).toContain("'/events/' + encodeURIComponent(eventId)");
    expect(browserScript).toContain("page.events.filter((event) => !ids.has(event.id))");
    expect(browserScript).toContain("doc.state === 'pending'");
    expect(browserScript).toContain("doc.state === 'failed'");
    expect(browserScript).toContain("fragments, results");
    expect(browserScript).toContain("section === 'documents'");
    expect(browserScript).toContain("api(hhPath + '/state')");
    expect(browserScript).toContain("api(hhPath + '/session', 'PUT'");
    expect(browserScript).toContain("api(hhPath + '/session', 'DELETE')");
    expect(browserScript).toContain("api(hhPath + '/settings', 'PUT'");
    expect(browserScript).toContain("api(hhPath + '/run', 'POST', { jobType })");
    expect(browserScript).toContain("api(hhPath + '/stop', 'POST')");
    expect(browserScript).toContain("api(hhPath + '/resume', 'POST')");
    expect(browserScript).toContain("if (hhPollTimer) { clearTimeout(hhPollTimer); hhPollTimer = 0; }");
    expect(browserScript).not.toContain("innerHTML");
  });
});
