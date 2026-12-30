import vm from 'node:vm';
import Fastify from 'fastify';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { sitePage } from '../src/site-page.js';
import type { Db } from '../src/db.js';

describe('Public site interactive demo', () => {
  let app: ReturnType<typeof Fastify>;

  beforeEach(async () => {
    app = Fastify({ logger: false });
    await app.register(sitePage, { db: {} as Db });
  });

  afterEach(async () => {
    await app.close();
  });

  it('renders the interactive demo without inline styles, inline scripts, or ruble sign in beta mode', async () => {
    const res = await app.inject('/');
    expect(res.statusCode).toBe(200);
    const csp = String(res.headers['content-security-policy'] ?? '');
    expect(csp).toContain("script-src 'self'");
    expect(csp).toContain("style-src 'self'");
    expect(csp).not.toContain('unsafe-inline');

    const html = res.body;
    expect(html).toContain('/assets/mascot.webp');
    expect(html).toContain('id="demo-overlay"');
    expect(html).toContain('data-scenario="0"');
    expect(html).toContain('data-scenario="1"');
    expect(html).toContain('data-scenario="2"');
    expect(html).toContain('data-action="short"');
    expect(html).toContain('data-action="detailed"');
    expect(html).toContain('data-action="code"');
    expect(html).toContain('data-action="simple"');
    expect(html).toContain('id="demo-rag-toggle"');
    expect(html).toContain('id="demo-stealth"');
    expect(html).toContain('data-opacity-val="100"');
    expect(html).toContain('data-opacity-val="75"');
    expect(html).toContain('data-opacity-val="50"');
    expect(html).toContain('data-model-val="fast"');
    expect(html).toContain('data-model-val="accurate"');
    expect(html).toContain('id="demo-live-status"');
    expect(html).toContain('кейсы.docx');

    expect(html).not.toMatch(/\sstyle\s*=/i);
    expect(html).not.toMatch(/<script(?![^>]*\bsrc=)/i);
    expect(html).not.toContain('₽');
  });

  it('keeps legacy focus-*.webp assets served for backwards compatibility', async () => {
    for (const asset of ['/assets/focus-0.webp', '/assets/focus-1.webp', '/assets/focus-2.webp']) {
      const res = await app.inject(asset);
      expect(res.statusCode).toBe(200);
    }
  });

  it('serves syntactically valid /site/app.js without innerHTML or el.style mutations', async () => {
    const res = await app.inject('/site/app.js');
    expect(res.statusCode).toBe(200);
    const js = res.body;

    expect(() => new vm.Script(js, { filename: 'site-app.js' })).not.toThrow();
    expect(js).not.toMatch(/\binnerHTML\b/);
    expect(js).not.toMatch(/\bouterHTML\b/);
    expect(js).not.toMatch(/\binsertAdjacentHTML\b/);
    expect(js).not.toMatch(/\.style\./);
    expect(js).toContain('http://www.w3.org/1998/Math/MathML');
    expect(js).toContain('prefers-reduced-motion: reduce');
    expect(js).toContain('clearDemoTimers()');
  });

  it('serves /site/style.css with stealth opacity and reduced-motion rules', async () => {
    const res = await app.inject('/site/style.css');
    expect(res.statusCode).toBe(200);
    const css = res.body;

    expect(css).toContain('data-opacity="100"');
    expect(css).toContain('data-opacity="75"');
    expect(css).toContain('data-opacity="50"');
    expect(css).toContain('data-stealth="hidden"');
    expect(css).toContain('data-stealth="visible"');
    expect(css).toContain('prefers-reduced-motion: reduce');
    expect(css).toContain('.demo-overlay');
    expect(css).toContain('.math-block');
  });
});
