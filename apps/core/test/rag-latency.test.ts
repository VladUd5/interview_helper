import Fastify from 'fastify';
import { describe, expect, it } from 'vitest';
import { browserScript } from '../src/cabinet-browser.js';
import { cabinetPage } from '../src/cabinet-page.js';
import { estimateRagLatencyImpact } from '../src/rag-latency.js';

describe('estimateRagLatencyImpact', () => {
  it('returns zero overhead and low level when context and documents are empty', () => {
    const result = estimateRagLatencyImpact({
      contextChars: 0,
      readyDocuments: 0,
      readyFragments: 0,
      readyChars: 0,
      semanticEnabled: false,
    });
    expect(result).toEqual({
      searchOverheadMs: 0,
      effectiveRagChars: 0,
      effectiveContextChars: 0,
      estimatedPromptTokens: 0,
      prefillOverheadMs: 0,
      addedLatencyMs: 0,
      level: 'low',
      levelLabel: 'Минимальное влияние',
      totalEstimatedTtftMs: null,
    });
  });

  it('distinguishes lexical (15 ms) and semantic (55 ms) search overhead and caps RAG chars at 4800', () => {
    const lexical = estimateRagLatencyImpact({
      contextChars: 1_000,
      readyDocuments: 3,
      readyFragments: 10,
      readyChars: 12_000,
      semanticEnabled: false,
      baseTtftMs: 420,
    });
    expect(lexical.searchOverheadMs).toBe(15);
    expect(lexical.effectiveRagChars).toBe(4_800);
    expect(lexical.effectiveContextChars).toBe(1_000);
    expect(lexical.estimatedPromptTokens).toBe(Math.round(5_800 / 3.5));
    expect(lexical.prefillOverheadMs).toBe(Math.round((5_800 / 1_000) * 35));
    expect(lexical.addedLatencyMs).toBe(15 + lexical.prefillOverheadMs);
    expect(lexical.level).toBe('low');
    expect(lexical.totalEstimatedTtftMs).toBe(420 + lexical.addedLatencyMs);

    const semantic = estimateRagLatencyImpact({
      contextChars: 1_000,
      readyDocuments: 3,
      readyFragments: 10,
      readyChars: 12_000,
      semanticEnabled: true,
      baseTtftMs: 420,
    });
    expect(semantic.searchOverheadMs).toBe(55);
    expect(semantic.addedLatencyMs).toBe(lexical.addedLatencyMs + 40);
    expect(semantic.level).toBe('medium');
    expect(semantic.levelLabel).toBe('Умеренное влияние');
    expect(semantic.totalEstimatedTtftMs).toBe(420 + semantic.addedLatencyMs);
  });

  it('respects readyFragments and readyChars when smaller than 4800', () => {
    const byFrags = estimateRagLatencyImpact({
      contextChars: 0,
      readyDocuments: 1,
      readyFragments: 2,
      readyChars: 5_000,
      semanticEnabled: false,
    });
    expect(byFrags.effectiveRagChars).toBe(2_400);

    const byChars = estimateRagLatencyImpact({
      contextChars: 0,
      readyDocuments: 1,
      readyFragments: 4,
      readyChars: 900,
      semanticEnabled: false,
    });
    expect(byChars.effectiveRagChars).toBe(900);
  });

  it('caps contextChars at 20000 and classifies high impact above 600 ms', () => {
    const result = estimateRagLatencyImpact({
      contextChars: 50_000,
      readyDocuments: 5,
      readyFragments: 20,
      readyChars: 40_000,
      semanticEnabled: true,
      baseTtftMs: 800,
    });
    expect(result.effectiveContextChars).toBe(20_000);
    expect(result.effectiveRagChars).toBe(4_800);
    expect(result.prefillOverheadMs).toBe(Math.round((24_800 / 1_000) * 35));
    expect(result.addedLatencyMs).toBe(55 + result.prefillOverheadMs);
    expect(result.level).toBe('high');
    expect(result.levelLabel).toBe('Заметное влияние');
    expect(result.totalEstimatedTtftMs).toBe(800 + result.addedLatencyMs);
  });

  it('clamps invalid or negative inputs safely', () => {
    const result = estimateRagLatencyImpact({
      contextChars: -100,
      readyDocuments: Number.NaN,
      readyFragments: Number.POSITIVE_INFINITY,
      readyChars: -5,
      semanticEnabled: true,
      baseTtftMs: -10,
    });
    expect(result.addedLatencyMs).toBe(0);
    expect(result.totalEstimatedTtftMs).toBeNull();
    expect(result.level).toBe('low');
  });
});

describe('cabinet RAG UI controls', () => {
  it('exposes quota, latency impact indicators, dropzone, and multi-file docx support', async () => {
    const app = Fastify();
    await app.register(cabinetPage);
    const response = await app.inject({ method: 'GET', url: '/cabinet/' });
    expect(response.statusCode).toBe(200);
    const html = response.body;
    for (const id of [
      'documents-quota',
      'documents-latency-impact',
      'document-dropzone',
      'upload-progress',
      'context-char-count',
      'context-latency-impact',
    ]) {
      expect(html).toContain(`id="${id}"`);
    }
    expect(html).toContain('accept=".txt,.md,.markdown,.pdf,.docx" multiple');
    expect(browserScript).not.toContain('innerHTML');
    expect(browserScript).toContain('DOCUMENT_POLL_MAX_ATTEMPTS = 25');
    expect(browserScript).toContain('estimateRagLatencyImpactClient');
    await app.close();
  });
});
