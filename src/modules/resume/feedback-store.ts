import type { FastifyInstance, FastifyRequest } from 'fastify';
import { sql, type Kysely } from 'kysely';
import { AppError } from '@/common/errors.js';
import { ok } from '@/common/http-response.js';
import { shanghaiNow } from '@/common/java-date.js';
import type { AppEnv } from '@/config/env.js';
import type { Database } from '@/infrastructure/database.js';
import { adminPage, nextAdminId, pageArgs, queryText } from '@/modules/admin/admin-crud.js';
import { requireAdmin } from '@/modules/admin/admin-auth-routes.js';
import { feedbackContentOf, type FeedbackPayload } from '@/modules/resume/feedback-notify.js';

const CREATE_TABLE_SQL = `
  CREATE TABLE IF NOT EXISTS sc_resume_feedback (
    id varchar(64) NOT NULL,
    user_id varchar(64) NOT NULL,
    function_name varchar(100) DEFAULT NULL,
    feedback_type varchar(64) DEFAULT NULL,
    feedback_content text NOT NULL,
    feedback_path varchar(255) DEFAULT NULL,
    contact varchar(100) DEFAULT NULL,
    use_score int DEFAULT NULL,
    read_flag tinyint NOT NULL DEFAULT 0,
    create_time datetime NOT NULL,
    PRIMARY KEY (id),
    KEY idx_resume_feedback_time (create_time),
    KEY idx_resume_feedback_user (user_id, create_time),
    KEY idx_resume_feedback_path (feedback_path, create_time),
    KEY idx_resume_feedback_read (read_flag, create_time)
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COMMENT='用户意见反馈'
`;

const FEEDBACK_COLUMNS = sql`
  id, user_id AS userId, function_name AS functionName, feedback_type AS feedbackType,
  feedback_content AS feedbackContent, feedback_path AS feedbackPath, contact, use_score AS useScore,
  read_flag AS readFlag, create_time AS createTime
`;

type FeedbackRow = {
  id: string;
  userId: string;
  functionName: string | null;
  feedbackType: string | null;
  feedbackContent: string;
  feedbackPath: string | null;
  contact: string | null;
  useScore: number | null;
  readFlag: number | boolean;
  createTime: Date | string | null;
};

let tableReady: Promise<void> | null = null;

function fieldText(value: unknown, max: number) {
  const text =
    typeof value === 'string'
      ? value.trim()
      : typeof value === 'number' && Number.isFinite(value)
        ? String(value)
        : '';
  return text.slice(0, max);
}

function useScoreOf(value: unknown) {
  if (typeof value === 'number' && Number.isFinite(value)) return Math.trunc(value);
  if (typeof value === 'string' && value.trim() !== '' && !Number.isNaN(Number(value)))
    return Math.trunc(Number(value));
  return null;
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

export function feedbackDisplayOf(input: {
  feedbackType?: string | null;
  functionName?: string | null;
  feedbackContent?: string | null;
  feedbackPath?: string | null;
}) {
  const content = input.feedbackContent?.trim() || '';
  const adaptation = parseAdaptation(content);
  if (adaptation) {
    const issue = typeof adaptation.issue === 'string' ? adaptation.issue.trim() : '';
    const host = typeof adaptation.host === 'string' ? adaptation.host.trim() : '';
    const path = typeof adaptation.path === 'string' ? adaptation.path.trim() : '';
    const note = typeof adaptation.note === 'string' ? adaptation.note.trim() : '';
    const title = [issue || '申请适配', host].filter(Boolean).join(' · ');
    const preview = note || [host, path].filter(Boolean).join(' ') || content;
    return { title, content: preview };
  }
  const title =
    fieldText(input.feedbackType, 64) || fieldText(input.functionName, 100) || '意见反馈';
  const path = fieldText(input.feedbackPath, 255);
  return { title, content: content || path || '（无正文）' };
}

export function mapFeedbackRow(row: FeedbackRow) {
  const display = feedbackDisplayOf(row);
  return {
    id: row.id,
    userId: row.userId,
    functionName: row.functionName,
    feedbackType: row.feedbackType,
    feedbackContent: row.feedbackContent,
    feedbackPath: row.feedbackPath,
    contact: row.contact,
    useScore: row.useScore,
    readFlag: Boolean(row.readFlag),
    createTime: row.createTime,
    title: display.title,
    content: display.content,
  };
}

export function ensureResumeFeedbackTable(db: Kysely<Database>) {
  tableReady ??= sql
    .raw(CREATE_TABLE_SQL)
    .execute(db)
    .then(() => undefined)
    .catch((error: unknown) => {
      tableReady = null;
      throw error;
    });
  return tableReady;
}

export async function persistResumeFeedback(
  db: Kysely<Database>,
  input: { userId: string; body: FeedbackPayload },
) {
  await ensureResumeFeedbackTable(db);
  const content = feedbackContentOf(input.body).trim().slice(0, 4000);
  if (!content) return;
  await sql`
    INSERT INTO sc_resume_feedback
      (id, user_id, function_name, feedback_type, feedback_content, feedback_path, contact, use_score, read_flag, create_time)
    VALUES
      (
        ${nextAdminId()},
        ${input.userId},
        ${fieldText(input.body.functionName, 100) || null},
        ${fieldText(input.body.feedbackType, 64) || null},
        ${content},
        ${fieldText(input.body.feedbackPath, 255) || null},
        ${fieldText(input.body.contact, 100) || null},
        ${useScoreOf(input.body.useScore)},
        0,
        ${shanghaiNow()}
      )
  `.execute(db);
}

async function unreadCount(db: Kysely<Database>) {
  const result = await sql<{ total: number | string }>`
    SELECT COUNT(1) AS total FROM sc_resume_feedback WHERE read_flag = 0
  `.execute(db);
  return Number(result.rows[0]?.total ?? 0);
}

async function listFeedback(db: Kysely<Database>, query: Record<string, unknown>) {
  const { current, size, offset } = pageArgs(query, 100);
  const userId = queryText(query.userId);
  const feedbackType = queryText(query.feedbackType);
  const feedbackPath = queryText(query.feedbackPath);
  const keyword = queryText(query.keyword);
  const filters = [];
  if (userId) filters.push(sql`user_id = ${userId}`);
  if (feedbackType) filters.push(sql`feedback_type = ${feedbackType}`);
  if (feedbackPath) filters.push(sql`feedback_path = ${feedbackPath}`);
  if (keyword)
    filters.push(
      sql`(feedback_content LIKE ${`%${keyword}%`} OR feedback_type LIKE ${`%${keyword}%`})`,
    );
  const where = filters.length ? sql`WHERE ${sql.join(filters, sql` AND `)}` : sql``;
  const total = await sql<{ total: number | string }>`
    SELECT COUNT(1) AS total FROM sc_resume_feedback ${where}
  `.execute(db);
  const rows = await sql<FeedbackRow>`
    SELECT ${FEEDBACK_COLUMNS} FROM sc_resume_feedback ${where}
    ORDER BY create_time DESC
    LIMIT ${sql.raw(String(offset))}, ${sql.raw(String(size))}
  `.execute(db);
  return adminPage(rows.rows.map(mapFeedbackRow), Number(total.rows[0]?.total ?? 0), current, size);
}

function queryRecord(request: FastifyRequest) {
  return request.query && typeof request.query === 'object'
    ? (request.query as Record<string, unknown>)
    : {};
}

function bodyRecord(body: unknown) {
  return body && typeof body === 'object' && !Array.isArray(body)
    ? (body as Record<string, unknown>)
    : {};
}

export function registerResumeFeedbackAdminRoutes(
  app: FastifyInstance,
  env: AppEnv,
  db: Kysely<Database>,
) {
  const adminGuard = requireAdmin(env, db);

  app.get('/app/resumefeedback/page', { preHandler: adminGuard }, async (request) => {
    await ensureResumeFeedbackTable(db);
    return ok(await listFeedback(db, queryRecord(request)));
  });

  app.get('/app/resumefeedback/recent', { preHandler: adminGuard }, async (request) => {
    await ensureResumeFeedbackTable(db);
    const limit = Math.min(Math.max(Number(queryText(queryRecord(request).limit)) || 8, 1), 20);
    const rows = await sql<FeedbackRow>`
      SELECT ${FEEDBACK_COLUMNS} FROM sc_resume_feedback
      ORDER BY create_time DESC
      LIMIT ${sql.raw(String(limit))}
    `.execute(db);
    return ok({
      unreadCount: await unreadCount(db),
      records: rows.rows.map(mapFeedbackRow),
    });
  });

  app.get('/app/resumefeedback/unreadCount', { preHandler: adminGuard }, async () => {
    await ensureResumeFeedbackTable(db);
    return ok({ unreadCount: await unreadCount(db) });
  });

  app.post('/app/resumefeedback/read', { preHandler: adminGuard }, async (request) => {
    await ensureResumeFeedbackTable(db);
    const body = bodyRecord(request.body);
    if (body.all === true) {
      await sql`UPDATE sc_resume_feedback SET read_flag = 1 WHERE read_flag = 0`.execute(db);
      return ok({ unreadCount: 0 });
    }
    const id = queryText(body.id);
    if (!id) throw new AppError(400, '反馈ID不能为空');
    await sql`UPDATE sc_resume_feedback SET read_flag = 1 WHERE id = ${id}`.execute(db);
    return ok({ unreadCount: await unreadCount(db) });
  });
}
