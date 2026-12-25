import type { FastifyBaseLogger } from 'fastify';
import type { Kysely } from 'kysely';
import type { AppEnv } from '@/config/env.js';
import type { Database } from '@/infrastructure/database.js';
import { feedbackWebhook, postFeishuText } from '@/modules/payment/feishu-notify.js';

const FEISHU_TEXT_LIMIT = 3500;

export type FeedbackPayload = {
  functionName?: unknown;
  feedbackType?: unknown;
  feedbackContent?: unknown;
  content?: unknown;
  contact?: unknown;
  useScore?: unknown;
  feedbackPath?: unknown;
};

function fieldText(value: unknown) {
  if (typeof value === 'string') return value;
  if (typeof value === 'number' && Number.isFinite(value)) return String(value);
  return '';
}

export function feedbackContentOf(body: FeedbackPayload) {
  const content = body.content ?? body.feedbackContent;
  return typeof content === 'string' ? content : '';
}

function parseAdaptation(content: string) {
  const text = content.trim();
  if (!text.startsWith('{')) return null;
  try {
    const parsed = JSON.parse(text) as Record<string, unknown>;
    if (parsed.schema !== 'adaptation/1') return null;
    return parsed;
  } catch {
    return null;
  }
}

function adaptationNote(parsed: Record<string, unknown>) {
  const note = fieldText(parsed.note).trim();
  const host = fieldText(parsed.host).trim();
  const path = fieldText(parsed.path).trim();
  const site = [host, path].filter(Boolean).join(' ');
  if (note && site) return `${note}（${site}）`;
  return note || site;
}

export function feedbackNoticeText(input: { userLabel: string; body: FeedbackPayload }) {
  const content = feedbackContentOf(input.body).trim();
  const adaptation = parseAdaptation(content);
  const problem = adaptation
    ? fieldText(adaptation.issue).trim() || fieldText(input.body.feedbackType).trim() || '申请适配'
    : fieldText(input.body.feedbackType).trim() || content || '意见反馈';
  const note = adaptation
    ? adaptationNote(adaptation)
    : fieldText(input.body.feedbackType).trim()
      ? content
      : '';
  const lines = [`用户：${input.userLabel}`, `遇到了什么问题：${problem}`, `补充说明：${note}`];
  const text = lines.join('\n');
  return text.length > FEISHU_TEXT_LIMIT ? `${text.slice(0, FEISHU_TEXT_LIMIT)}…` : text;
}

async function resolveUserLabel(db: Kysely<Database> | undefined, userId: string) {
  if (!db || typeof db.selectFrom !== 'function') return userId;
  try {
    const user = await db
      .selectFrom('client_user')
      .select(['NICKNAME', 'NAME', 'ACCOUNT'])
      .where('ID', '=', userId)
      .executeTakeFirst();
    return user?.NICKNAME?.trim() || user?.NAME?.trim() || user?.ACCOUNT?.trim() || userId;
  } catch {
    return userId;
  }
}

export async function notifyResumeFeedback(
  env: AppEnv,
  log: FastifyBaseLogger,
  input: { userId: string; body: FeedbackPayload; db?: Kysely<Database> },
) {
  const webhook = feedbackWebhook(env);
  if (!webhook) return;
  try {
    const userLabel = await resolveUserLabel(input.db, input.userId);
    await postFeishuText(
      webhook,
      feedbackNoticeText({ userLabel, body: input.body }),
      log,
      '飞书意见反馈',
    );
  } catch (error) {
    log.warn({ err: error, userId: input.userId }, '飞书意见反馈失败');
  }
}
