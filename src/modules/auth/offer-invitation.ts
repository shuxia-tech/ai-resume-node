import { randomInt } from 'node:crypto';
import type { Kysely } from 'kysely';
import type { Database } from '@/infrastructure/database.js';

/** t_front_relation.id is varchar(20). */
function frontRelationId() {
  return `9${Date.now()}${String(randomInt(0, 1_000_000)).padStart(6, '0')}`.slice(0, 20);
}

const INVITE_RELATION_CATEGORIES = ['用户邀请码关联', '用户优惠码关联'] as const;
const INVITE_RELATION_CATEGORY = '用户邀请码关联';
const INVITATION_CHARSET = '0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZ';
const THREE_MINUTES_MS = 3 * 60 * 1000;

export function invitationCodeFromHeaders(
  headers: Record<string, string | string[] | undefined>,
): string {
  const raw = headers.invitationcode ?? headers.invitationCode ?? headers['InvitationCode'];
  const value = Array.isArray(raw) ? raw[0] : raw;
  return typeof value === 'string' ? value.trim() : '';
}

function parseDate(value: Date | string | null | undefined): Date | null {
  if (value == null || value === '') return null;
  const date = value instanceof Date ? value : new Date(value);
  return Number.isNaN(date.getTime()) ? null : date;
}

export function isWithinThreeMinutes(
  createTime: Date | string | null | undefined,
  now = new Date(),
): boolean {
  const createdAt = parseDate(createTime);
  if (!createdAt) return false;
  return Math.abs(now.getTime() - createdAt.getTime()) <= THREE_MINUTES_MS;
}

/**
 * Normal path: register within 3 minutes.
 * Backfill path: still unbound invitees created on/after graceSince can claim once
 * when they continue sending the invitationCode header (frontend localStorage).
 */
export function canAcceptInvitation(
  createTime: Date | string | null | undefined,
  now = new Date(),
  graceSince?: Date | string | null,
): boolean {
  if (isWithinThreeMinutes(createTime, now)) return true;
  const createdAt = parseDate(createTime);
  const since = parseDate(graceSince ?? null);
  if (!createdAt || !since) return false;
  return createdAt.getTime() >= since.getTime() && createdAt.getTime() <= now.getTime();
}

export function nextOfferExpiry(
  current: Date | string | null | undefined,
  days: number,
  now = new Date(),
): Date {
  const currentDate =
    current == null || current === ''
      ? null
      : current instanceof Date
        ? current
        : new Date(current);
  const base =
    currentDate && !Number.isNaN(currentDate.getTime()) && currentDate.getTime() > now.getTime()
      ? new Date(currentDate)
      : new Date(now);
  base.setDate(base.getDate() + days);
  return base;
}

export function generateInvitationCode(length = 8): string {
  let code = '';
  for (let index = 0; index < length; index += 1) {
    code += INVITATION_CHARSET[randomInt(INVITATION_CHARSET.length)]!;
  }
  return code;
}

export async function allocateInvitationCode(db: Kysely<Database>, attempts = 8): Promise<string> {
  for (let attempt = 0; attempt < attempts; attempt += 1) {
    const code = generateInvitationCode();
    const existing = await db
      .selectFrom('client_user')
      .select('ID')
      .where('invitation_code', '=', code)
      .where('DELETE_FLAG', '=', 'NOT_DELETE')
      .executeTakeFirst();
    if (!existing) return code;
  }
  return `${generateInvitationCode()}${randomInt(10)}${randomInt(10)}`;
}

async function extendOfferMembership(
  db: Kysely<Database>,
  userId: string,
  currentExpiry: Date | string | null | undefined,
  days: number,
  now = new Date(),
) {
  await db
    .updateTable('client_user')
    .set({
      offer_member_expiration_time: nextOfferExpiry(currentExpiry, days, now),
      member_level: '会员',
      update_time: now,
    } as any)
    .where('ID', '=', userId)
    .execute();
}

/**
 * Mirror Java FrontRelationApiProvider.handlerHeaderInvitationCode.
 * Offer VIP (+1 day each) is only granted when a new invite relation is created,
 * so repeated getLoginUser/offer calls do not stack rewards.
 *
 * Optional graceSince covers the Node gap where relations/VIP were never written:
 * unbound users created after that timestamp can still bind once if they keep
 * sending the invitationCode header.
 */
export async function handlerHeaderInvitationCode(
  db: Kysely<Database>,
  params: {
    userId: string;
    createTime: Date | string | null | undefined;
    offerMemberExpirationTime: Date | string | null | undefined;
    webName?: string | null;
    invitationCode: string;
    now?: Date;
    graceSince?: Date | string | null;
  },
): Promise<{ linked: boolean; rewarded: boolean }> {
  const invitationCode = params.invitationCode.trim();
  if (!invitationCode) return { linked: false, rewarded: false };
  const now = params.now ?? new Date();
  if (!canAcceptInvitation(params.createTime, now, params.graceSince)) {
    return { linked: false, rewarded: false };
  }

  const inviter = (await db
    .selectFrom('client_user')
    .selectAll()
    .where('invitation_code', '=', invitationCode)
    .where('DELETE_FLAG', '=', 'NOT_DELETE')
    .executeTakeFirst()) as
    | {
        ID: string;
        offer_member_expiration_time?: Date | string | null;
      }
    | undefined;
  if (!inviter?.ID || inviter.ID === params.userId) return { linked: false, rewarded: false };

  // One invite reward per invitee (any prior invite/promo link blocks another grant).
  const existing = await db
    .selectFrom('t_front_relation')
    .select('id')
    .where('target_id', '=', params.userId)
    .where('category', 'in', [...INVITE_RELATION_CATEGORIES])
    .executeTakeFirst();
  if (existing) return { linked: false, rewarded: false };

  await db
    .insertInto('t_front_relation')
    .values({
      id: frontRelationId(),
      object_id: invitationCode,
      target_id: params.userId,
      category: INVITE_RELATION_CATEGORY,
      user_id: inviter.ID,
      create_time: now,
    })
    .execute();

  if (params.webName !== 'offer') return { linked: true, rewarded: false };

  await extendOfferMembership(db, params.userId, params.offerMemberExpirationTime, 1, now);
  await extendOfferMembership(db, inviter.ID, inviter.offer_member_expiration_time, 1, now);
  return { linked: true, rewarded: true };
}

export async function hasUsedInvitationCode(db: Kysely<Database>, userId: string) {
  const relation = await db
    .selectFrom('t_front_relation')
    .select('id')
    .where('target_id', '=', userId)
    .where('category', 'in', [...INVITE_RELATION_CATEGORIES])
    .executeTakeFirst();
  return Boolean(relation);
}
