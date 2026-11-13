import fs from 'node:fs';
import { parse } from 'yaml';
import type { CoreApi } from '@ia/shared';
import type { NodeConfig } from '../../config.js';
import { authAll, type Verifier } from '../auth.js';
import { grpcError, toGrpcError } from '../errors.js';
import { toUserMsg } from './auth.js';
import type { Handlers } from '../server.js';
import * as grpc from '@grpc/grpc-js';

const LANGUAGES = [
  { id: 'ru', code: 'ru', name: 'Русский', nativeName: 'Русский', isActive: true },
  { id: 'en', code: 'en', name: 'English', nativeName: 'English', isActive: true },
];

export interface QuickAction { id: string; label: string; promptText: string; icon: string; sortOrder: number }

export function loadQuickActions(file: string): QuickAction[] {
  const raw = parse(fs.readFileSync(file, 'utf8')) as Partial<QuickAction>[];
  return raw
    .map((a) => ({
      id: String(a.id ?? ''), label: String(a.label ?? ''), promptText: String(a.promptText ?? ''),
      icon: String(a.icon ?? ''), sortOrder: Number(a.sortOrder ?? 0),
    }))
    .sort((a, b) => a.sortOrder - b.sortOrder);
}

/** Authenticated user methods. Each function gets the user from the token, the request and returns the reply. */
export function userHandlers(core: CoreApi, cfg: NodeConfig, verifier: Verifier): Handlers {
  const quickActions = loadQuickActions(cfg.quickActionsFile);
  const unary = (fn: (user: { userId: string; email: string; role: 'user' | 'admin' }, req: any) => Promise<object>) =>
    (user: any, call: any, cb: any) => { fn(user, call.request).then((r) => cb(null, r), (e) => cb(toGrpcError(e))); };
  const lang = (code: string) => LANGUAGES.find((l) => l.id === code) ?? LANGUAGES[0]!;

  return authAll(verifier, {
    getUserInfo: unary(async (u) => ({
      user: toUserMsg({ id: u.userId, email: u.email, role: u.role }),
      limit: { usageLimitSeconds: 0, usageSeconds: 0, audioBlocked: false },
      showReferralSourceSurvey: false,
      showTracker: cfg.engine.showTracker,
      aiCheckboxesEnabled: false,
      welcomeMessage: '',
      clientPortraitEnabled: false,
    })),
    getUserSubscription: unary(async () => ({
      subscriptionInfo: { subscription: { plan: { name: 'Группа' } }, isActive: true, isUnlimited: true },
    })),
    getLanguages: unary(async () => ({ languages: LANGUAGES })),
    getUserLanguage: unary(async (u) => ({ success: true, language: lang(await core.getLanguage(u.userId)) })),
    setUserLanguage: unary(async (u, r: { languageId: string }) => {
      if (!LANGUAGES.some((l) => l.id === r.languageId)) throw grpcError(grpc.status.INVALID_ARGUMENT, 'Неизвестный язык');
      await core.setLanguage(u.userId, r.languageId);
      return { success: true, language: lang(r.languageId) };
    }),
    getQuickActions: unary(async () => ({ actions: quickActions })),
    getUserContext: unary(async (u) => ({ text: (await core.getContext(u.userId)).text })),
    setUserContext: unary(async (u, r: { text: string }) => {
      await core.setContextText(u.userId, r.text);
      return { text: r.text };
    }),
    deleteUserContext: unary(async (u) => {
      await core.clearContext(u.userId);
      return {};
    }),
  });
}
