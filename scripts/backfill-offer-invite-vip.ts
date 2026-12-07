/**
 * Backfill Offer invite VIP for Dec-1+ GA-matched invitees who never got a relation.
 *
 * Default is dry-run. Write only when:
 *   ALLOW_OFFER_INVITE_BACKFILL=true
 *
 * Usage:
 *   DOTENV_CONFIG_PATH=.env.production pnpm exec tsx scripts/backfill-offer-invite-vip.ts
 *   ALLOW_OFFER_INVITE_BACKFILL=true DOTENV_CONFIG_PATH=.env.production pnpm exec tsx scripts/backfill-offer-invite-vip.ts
 */
import { randomInt } from 'node:crypto';
import { config as loadDotenv } from 'dotenv';
import mysql, { type ResultSetHeader, type RowDataPacket } from 'mysql2/promise';
import { nextOfferExpiry } from '../src/modules/auth/offer-invitation.js';

/** t_front_relation.id is varchar(20); match existing snowflake-ish length. */
function relationId() {
  return `9${Date.now()}${String(randomInt(0, 1_000_000)).padStart(6, '0')}`.slice(0, 20);
}

loadDotenv({ path: process.env.DOTENV_CONFIG_PATH || '.env.production' });

type Candidate = {
  confidence: 'high' | 'medium';
  diff_minutes: number;
  invitee_id: string;
  invitee_nickname: string | null;
  used_code: string;
  inviter_id: string;
  inviter_nickname: string | null;
  ga_first_visit_at: string;
};

function env(name: string): string {
  const value = process.env[name];
  if (!value) throw new Error(`Missing ${name}`);
  return value;
}

function extractCode(url: string | null | undefined) {
  if (!url) return null;
  const match = String(url).match(/[?&#]invitationCode=([A-Za-z0-9_-]+)/i);
  return match?.[1] ?? null;
}

async function findCandidates(connection: mysql.Connection): Promise<Candidate[]> {
  const [firstVisits] = await connection.query<RowDataPacket[]>(`
    SELECT user_pseudo_id,
           FROM_UNIXTIME(event_timestamp/1000000) AS at_time,
           page_location, page_path
    FROM t_ga_event
    WHERE event_timestamp >= UNIX_TIMESTAMP('2026-12-01 00:00:00') * 1000000
      AND hostname LIKE '%offer.gfjianli.com%'
      AND event_name = 'first_visit'
      AND (page_location LIKE '%invitationCode=%' OR page_path LIKE '%invitationCode=%')
    ORDER BY event_timestamp
  `);

  const [newUsers] = await connection.query<RowDataPacket[]>(`
    SELECT ID, nickname, create_time
    FROM client_user
    WHERE DELETE_FLAG='NOT_DELETE' AND create_time >= '2026-12-01 00:00:00'
    ORDER BY create_time
  `);

  type Edge = Candidate & { ga_pseudo_id: string };
  const edges: Edge[] = [];
  for (const visit of firstVisits) {
    const code = extractCode(visit.page_location) || extractCode(visit.page_path);
    if (!code) continue;
    const visitAt = new Date(visit.at_time).getTime();
    for (const user of newUsers) {
      const diffMinutes = Math.abs(new Date(user.create_time).getTime() - visitAt) / 60000;
      if (diffMinutes > 10) continue;
      edges.push({
        confidence: diffMinutes <= 3 ? 'high' : 'medium',
        diff_minutes: Math.round(diffMinutes * 10) / 10,
        invitee_id: String(user.ID),
        invitee_nickname: user.nickname ?? null,
        used_code: code,
        inviter_id: '',
        inviter_nickname: null,
        ga_first_visit_at: String(visit.at_time),
        ga_pseudo_id: String(visit.user_pseudo_id),
      });
    }
  }

  edges.sort((a, b) => a.diff_minutes - b.diff_minutes);
  const usedUsers = new Set<string>();
  const usedPseudos = new Set<string>();
  const matched: Edge[] = [];
  for (const edge of edges) {
    if (usedUsers.has(edge.invitee_id) || usedPseudos.has(edge.ga_pseudo_id)) continue;
    usedUsers.add(edge.invitee_id);
    usedPseudos.add(edge.ga_pseudo_id);
    matched.push(edge);
  }

  const codes = [...new Set(matched.map((item) => item.used_code))];
  const inviterMap = new Map<string, { ID: string; nickname: string | null }>();
  if (codes.length) {
    const [inviters] = await connection.query<RowDataPacket[]>(
      `SELECT ID, nickname, invitation_code
       FROM client_user
       WHERE DELETE_FLAG='NOT_DELETE' AND invitation_code IN (?)`,
      [codes],
    );
    for (const inviter of inviters) {
      inviterMap.set(String(inviter.invitation_code), {
        ID: String(inviter.ID),
        nickname: inviter.nickname ?? null,
      });
    }
  }

  const candidates: Candidate[] = [];
  for (const item of matched) {
    const inviter = inviterMap.get(item.used_code);
    if (!inviter) continue;
    if (inviter.ID === item.invitee_id) continue;

    const [existing] = await connection.query<RowDataPacket[]>(
      `SELECT id
       FROM t_front_relation
       WHERE target_id = ?
         AND category IN ('用户邀请码关联', '用户优惠码关联')
       LIMIT 1`,
      [item.invitee_id],
    );
    if (existing.length) continue;

    candidates.push({
      confidence: item.confidence,
      diff_minutes: item.diff_minutes,
      invitee_id: item.invitee_id,
      invitee_nickname: item.invitee_nickname,
      used_code: item.used_code,
      inviter_id: inviter.ID,
      inviter_nickname: inviter.nickname,
      ga_first_visit_at: item.ga_first_visit_at,
    });
  }
  return candidates;
}

async function readVip(connection: mysql.Connection, userId: string) {
  const [rows] = await connection.query<RowDataPacket[]>(
    `SELECT ID, nickname, invitation_code, offer_member_expiration_time
     FROM client_user
     WHERE ID = ? AND DELETE_FLAG='NOT_DELETE'
     LIMIT 1`,
    [userId],
  );
  return rows[0] ?? null;
}

async function main() {
  const allowWrite = process.env.ALLOW_OFFER_INVITE_BACKFILL === 'true';
  const connection = await mysql.createConnection({
    host: env('DATABASE_HOST'),
    port: Number(env('DATABASE_PORT')),
    database: env('DATABASE_NAME'),
    user: env('DATABASE_USER'),
    password: env('DATABASE_PASSWORD'),
    connectTimeout: 10_000,
  });

  try {
    const candidates = await findCandidates(connection);
    const inviterDayGain = new Map<string, { nickname: string | null; days: number; code: string }>();
    for (const item of candidates) {
      const current = inviterDayGain.get(item.inviter_id) ?? {
        nickname: item.inviter_nickname,
        days: 0,
        code: item.used_code,
      };
      current.days += 1;
      inviterDayGain.set(item.inviter_id, current);
    }

    const beforeSnapshots: Record<string, unknown> = {};
    for (const inviterId of inviterDayGain.keys()) {
      beforeSnapshots[inviterId] = await readVip(connection, inviterId);
    }
    for (const item of candidates) {
      beforeSnapshots[item.invitee_id] = await readVip(connection, item.invitee_id);
    }

    if (!allowWrite) {
      console.log(
        JSON.stringify(
          {
            dryRun: true,
            candidateCount: candidates.length,
            expectedInviterDayGain: [...inviterDayGain.entries()].map(([id, value]) => ({
              inviter_id: id,
              ...value,
            })),
            candidates,
            beforeSnapshots,
            hint: 'Set ALLOW_OFFER_INVITE_BACKFILL=true to write.',
          },
          null,
          2,
        ),
      );
      return;
    }

    const now = new Date();
    const results: Array<Record<string, unknown>> = [];
    await connection.beginTransaction();
    try {
      for (const item of candidates) {
        const invitee = await readVip(connection, item.invitee_id);
        const inviter = await readVip(connection, item.inviter_id);
        if (!invitee || !inviter) {
          results.push({ ...item, status: 'skipped_missing_user' });
          continue;
        }

        const [existing] = await connection.query<RowDataPacket[]>(
          `SELECT id
           FROM t_front_relation
           WHERE target_id = ?
             AND category IN ('用户邀请码关联', '用户优惠码关联')
           LIMIT 1`,
          [item.invitee_id],
        );
        if (existing.length) {
          results.push({ ...item, status: 'skipped_already_linked' });
          continue;
        }

        const newRelationId = relationId();
        await connection.query<ResultSetHeader>(
          `INSERT INTO t_front_relation (id, object_id, target_id, category, user_id, create_time)
           VALUES (?, ?, ?, '用户邀请码关联', ?, ?)`,
          [newRelationId, item.used_code, item.invitee_id, item.inviter_id, now],
        );

        const inviteeNext = nextOfferExpiry(invitee.offer_member_expiration_time, 1, now);
        const inviterNext = nextOfferExpiry(inviter.offer_member_expiration_time, 1, now);

        await connection.query<ResultSetHeader>(
          `UPDATE client_user
           SET offer_member_expiration_time = ?, member_level = '会员', update_time = ?
           WHERE ID = ? AND DELETE_FLAG = 'NOT_DELETE'`,
          [inviteeNext, now, item.invitee_id],
        );
        await connection.query<ResultSetHeader>(
          `UPDATE client_user
           SET offer_member_expiration_time = ?, member_level = '会员', update_time = ?
           WHERE ID = ? AND DELETE_FLAG = 'NOT_DELETE'`,
          [inviterNext, now, item.inviter_id],
        );

        results.push({
          ...item,
          status: 'rewarded',
          relation_id: newRelationId,
          invitee_vip_before: invitee.offer_member_expiration_time,
          invitee_vip_after: inviteeNext,
          inviter_vip_before: inviter.offer_member_expiration_time,
          inviter_vip_after: inviterNext,
        });
      }
      await connection.commit();
    } catch (error) {
      await connection.rollback();
      throw error;
    }

    const afterInviters = [];
    for (const [inviterId, gain] of inviterDayGain.entries()) {
      const after = await readVip(connection, inviterId);
      afterInviters.push({
        inviter_id: inviterId,
        nickname: gain.nickname,
        code: gain.code,
        expected_days_added: gain.days,
        before: beforeSnapshots[inviterId],
        after,
      });
    }

    console.log(
      JSON.stringify(
        {
          dryRun: false,
          rewarded: results.filter((item) => item.status === 'rewarded').length,
          skipped: results.filter((item) => String(item.status).startsWith('skipped')).length,
          results,
          inviterSummaries: afterInviters,
        },
        null,
        2,
      ),
    );
  } finally {
    await connection.end();
  }
}

await main();
