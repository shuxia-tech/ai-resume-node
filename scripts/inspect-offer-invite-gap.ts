/**
 * Read-only estimate of Offer invite VIP gap after Node cutover.
 *
 * Usage:
 *   DOTENV_CONFIG_PATH=.env.production \
 *   OFFER_INVITE_BACKFILL_SINCE=2026-11-01 \
 *   pnpm exec tsx scripts/inspect-offer-invite-gap.ts
 */
import { config as loadDotenv } from 'dotenv';
import mysql from 'mysql2/promise';

loadDotenv({ path: process.env.DOTENV_CONFIG_PATH || '.env.production' });

function env(name: string, fallback?: string): string {
  const value = process.env[name] ?? fallback;
  if (!value) throw new Error(`Missing ${name}`);
  return value;
}

function sinceDate(): Date {
  const raw = env('OFFER_INVITE_BACKFILL_SINCE', '2026-11-01');
  const parsed = /^\d{4}-\d{2}-\d{2}$/.test(raw)
    ? new Date(`${raw}T00:00:00.000Z`)
    : new Date(raw);
  if (Number.isNaN(parsed.getTime())) throw new Error(`Invalid OFFER_INVITE_BACKFILL_SINCE: ${raw}`);
  return parsed;
}

const since = sinceDate();
const connection = await mysql.createConnection({
  host: env('DATABASE_HOST'),
  port: Number(env('DATABASE_PORT')),
  database: env('DATABASE_NAME'),
  user: env('DATABASE_USER'),
  password: env('DATABASE_PASSWORD'),
  connectTimeout: 10_000,
});

try {
  const [daily] = await connection.query(
    `SELECT DATE(create_time) AS day, COUNT(*) AS cnt
     FROM t_front_relation
     WHERE category = '用户邀请码关联'
       AND create_time >= DATE_SUB(?, INTERVAL 14 DAY)
     GROUP BY DATE(create_time)
     ORDER BY day`,
    [since],
  );

  const [afterCutover] = await connection.query(
    `SELECT COUNT(*) AS relations_after
     FROM t_front_relation
     WHERE category = '用户邀请码关联'
       AND create_time >= ?`,
    [since],
  );

  const [newUsers] = await connection.query(
    `SELECT
        COUNT(*) AS new_users,
        SUM(fr.id IS NOT NULL) AS linked_users,
        SUM(fr.id IS NULL) AS unbound_users
     FROM client_user cu
     LEFT JOIN t_front_relation fr
       ON fr.target_id = cu.ID
      AND fr.category IN ('用户邀请码关联', '用户优惠码关联')
     WHERE cu.DELETE_FLAG = 'NOT_DELETE'
       AND cu.create_time >= ?`,
    [since],
  );

  const [shareGift] = await connection.query(
    `SELECT COUNT(*) AS inviters_with_share_gift
     FROM client_user
     WHERE DELETE_FLAG = 'NOT_DELETE'
       AND IFNULL(share_free_member, 0) > 0`,
  );

  console.log(
    JSON.stringify(
      {
        since: since.toISOString(),
        dailyInviteRelations: daily,
        relationsAfterCutover: afterCutover,
        newUsersAfterCutover: newUsers,
        shareFreeMemberInviters: shareGift,
        note: [
          'Node 缺口期通常既不写关系也不发 VIP；unbound_users 是潜在漏发池上限，不是精确名单。',
          '可自愈条件：被邀请人本地仍保留 invitationCode，再次请求 /auth/c/getLoginUser/offer。',
          '上线时设置 OFFER_INVITE_BACKFILL_SINCE 为切流起始时间即可开启宽限自愈。',
        ],
      },
      null,
      2,
    ),
  );
} finally {
  await connection.end();
}
