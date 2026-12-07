import { randomInt } from 'node:crypto';
import type { Kysely } from 'kysely';
import type { Database } from '@/infrastructure/database.js';

const INVITE_CATEGORY = '用户邀请码关联';
const DISCOUNT_CATEGORY = '用户优惠码关联';
const SECONDARY_RATE = 0.1;

export function yuanFromFen(amountFen: number | string | null | undefined): number {
  const fen = Number(amountFen ?? 0);
  if (!Number.isFinite(fen)) return 0;
  return Math.round(fen) / 100;
}

export function computeRebateAmount(payYuan: number, rate: number): number {
  if (!Number.isFinite(payYuan) || !Number.isFinite(rate)) return 0;
  return Math.round(payYuan * rate * 100) / 100;
}

export function isOfferRebateDisabled(value: unknown): boolean {
  return value === false || value === 0 || value === '0';
}

function shortId() {
  return `9${Date.now()}${String(randomInt(0, 1_000_000)).padStart(6, '0')}`.slice(0, 20);
}

async function getSuperiorUser(db: Kysely<Database>, userId: string) {
  const relation = await db
    .selectFrom('t_front_relation')
    .select(['user_id'])
    .where('target_id', '=', userId)
    .where('category', '=', INVITE_CATEGORY)
    .executeTakeFirst();
  if (!relation?.user_id || relation.user_id === userId) return null;

  const superior = (await db
    .selectFrom('client_user')
    .selectAll()
    .where('ID', '=', relation.user_id)
    .where('DELETE_FLAG', '=', 'NOT_DELETE')
    .executeTakeFirst()) as
    | {
        ID: string;
        invitation_code?: string | null;
        invitation_rebate_rate?: number | string | null;
        has_offer_distribution_rebate?: number | boolean | null;
      }
    | undefined;
  if (!superior?.ID) return null;
  return superior;
}

async function insertInvitationRecord(
  db: Kysely<Database>,
  params: {
    category: '邀请码' | '二级返佣' | '优惠码';
    invitationCode: string;
    beneficiaryUserId: string;
    targetUserId: string;
    payYuan: number;
    rebateRate: number;
    rebateAmount: number;
    ip?: string | null;
    now: Date;
  },
) {
  await db
    .insertInto('t_invitation_records')
    .values({
      id: shortId(),
      delete_flag: 'NOT_DELETE',
      create_time: params.now,
      user_id: params.beneficiaryUserId,
      target_user_id: params.targetUserId,
      invitation_code: params.invitationCode,
      ip: params.ip ?? null,
      recharged_amount: params.payYuan,
      category: params.category,
      rebate_amount: params.rebateAmount,
      rebate_rate: params.rebateRate,
    })
    .execute();
}

async function saveDiscountRelation(
  db: Kysely<Database>,
  targetUserId: string,
  superUserId: string,
  codeId: string,
  now: Date,
) {
  const existing = await db
    .selectFrom('t_front_relation')
    .select('id')
    .where('target_id', '=', targetUserId)
    .where('user_id', '=', superUserId)
    .where('category', 'in', [INVITE_CATEGORY, DISCOUNT_CATEGORY])
    .executeTakeFirst();
  if (existing) return;
  await db
    .insertInto('t_front_relation')
    .values({
      id: shortId(),
      object_id: codeId,
      target_id: targetUserId,
      category: DISCOUNT_CATEGORY,
      user_id: superUserId,
      create_time: now,
    })
    .execute();
}

/**
 * Prefer discount-code rebate when the order carries redeem_code_id.
 * Returns true when a discount rebate was written (invitation rebate should skip).
 */
export async function handleDiscountsRebate(
  db: Kysely<Database>,
  params: {
    redeemCodeId: string | null | undefined;
    payerUserId: string;
    amountFen: number | string | null | undefined;
    ip?: string | null;
    now?: Date;
  },
): Promise<boolean> {
  const codeId = params.redeemCodeId?.trim();
  if (!codeId) return false;
  const now = params.now ?? new Date();

  const redeem = await db
    .selectFrom('t_redeem_code')
    .selectAll()
    .where('code_id', '=', codeId)
    .where('delete_flag', '=', 'NOT_DELETE')
    .executeTakeFirst();
  if (!redeem) return false;

  await db
    .updateTable('t_redeem_code')
    .set({
      current_redemption: Number(redeem.current_redemption ?? 0) + 1,
      update_time: now,
    })
    .where('code_id', '=', codeId)
    .execute();

  const codeUserId = redeem.user_id?.trim();
  const rebateRate = Number(redeem.rebate_rate);
  if (
    !codeUserId ||
    codeUserId === params.payerUserId ||
    !Number.isFinite(rebateRate) ||
    rebateRate <= 0
  ) {
    return false;
  }

  const payYuan = yuanFromFen(params.amountFen);
  const amount = computeRebateAmount(payYuan, rebateRate);
  await insertInvitationRecord(db, {
    category: '优惠码',
    invitationCode: redeem.code,
    beneficiaryUserId: codeUserId,
    targetUserId: params.payerUserId,
    payYuan,
    rebateRate,
    rebateAmount: amount,
    ip: params.ip ?? null,
    now,
  });
  await saveDiscountRelation(db, params.payerUserId, codeUserId, codeId, now);
  return true;
}

/**
 * Mirror Java FrontMemberPackageServiceImpl.handleInvitationRebate.
 * First level uses the superior's invitation_rebate_rate; second level is fixed 10%.
 */
export async function handleInvitationRebate(
  db: Kysely<Database>,
  params: {
    payerUserId: string;
    amountFen: number | string | null | undefined;
    webName?: string | null;
    rebateRate?: number | null;
    ip?: string | null;
    now?: Date;
  },
): Promise<{ firstLevel: boolean; secondLevel: boolean }> {
  const now = params.now ?? new Date();
  const superior = await getSuperiorUser(db, params.payerUserId);
  if (!superior) return { firstLevel: false, secondLevel: false };

  if (
    (params.webName === 'offer' || params.webName === 'jisu') &&
    isOfferRebateDisabled(superior.has_offer_distribution_rebate)
  ) {
    return { firstLevel: false, secondLevel: false };
  }

  const isFirstLevel = params.rebateRate == null;
  const rebateRate = isFirstLevel
    ? Number(superior.invitation_rebate_rate ?? 0)
    : Number(params.rebateRate);
  if (!Number.isFinite(rebateRate) || rebateRate <= 0) {
    return { firstLevel: false, secondLevel: false };
  }

  const payYuan = yuanFromFen(params.amountFen);
  const amount = computeRebateAmount(payYuan, rebateRate);
  const invitationCode = String(superior.invitation_code ?? '').trim();
  if (!invitationCode) return { firstLevel: false, secondLevel: false };

  await insertInvitationRecord(db, {
    category: isFirstLevel ? '邀请码' : '二级返佣',
    invitationCode,
    beneficiaryUserId: superior.ID,
    targetUserId: params.payerUserId,
    payYuan,
    rebateRate,
    rebateAmount: amount,
    ip: params.ip ?? null,
    now,
  });

  let secondLevel = false;
  if (isFirstLevel) {
    // Java continues with webName=null and target=superior, so second-level
    // record's target_user_id is the first-level inviter.
    const nested = await handleInvitationRebate(db, {
      payerUserId: superior.ID,
      amountFen: params.amountFen,
      webName: null,
      rebateRate: SECONDARY_RATE,
      ip: params.ip ?? null,
      now,
    });
    secondLevel = nested.firstLevel;
  }

  return { firstLevel: true, secondLevel };
}

/** Payment-success entry: discount rebate wins over invite rebate. */
export async function handlePaymentRebates(
  db: Kysely<Database>,
  params: {
    payerUserId: string;
    amountFen: number | string | null | undefined;
    redeemCodeId?: string | null;
    webName?: string | null;
    ip?: string | null;
    now?: Date;
  },
) {
  const discounted = await handleDiscountsRebate(db, {
    redeemCodeId: params.redeemCodeId ?? null,
    payerUserId: params.payerUserId,
    amountFen: params.amountFen,
    ip: params.ip ?? null,
    ...(params.now ? { now: params.now } : {}),
  });
  if (discounted) return { mode: 'discount' as const, firstLevel: false, secondLevel: false };
  const invited = await handleInvitationRebate(db, {
    payerUserId: params.payerUserId,
    amountFen: params.amountFen,
    webName: params.webName ?? null,
    ip: params.ip ?? null,
    ...(params.now ? { now: params.now } : {}),
  });
  return { mode: 'invite' as const, ...invited };
}
