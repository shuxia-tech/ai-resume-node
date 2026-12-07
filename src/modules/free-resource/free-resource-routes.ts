import type { FastifyInstance } from 'fastify';
import { sql, type Kysely } from 'kysely';
import { requireUser } from '@/auth/request-user.js';
import { isActiveShanghaiWallClock } from '@/common/java-date.js';
import { AppError } from '@/common/errors.js';
import { ok } from '@/common/http-response.js';
import type { AppEnv } from '@/config/env.js';
import type { Database, FreeResourceRow } from '@/infrastructure/database.js';
import { queryText } from '@/modules/admin/admin-crud.js';
import {
  ensureFreeResourceTable,
  publicResourceFromRow,
  shareFromRow,
} from '@/modules/free-resource/free-resource-store.js';

type DownloadBody = {
  id?: string;
  provider?: string;
};

async function isOfferMember(db: Kysely<Database>, userId?: string): Promise<boolean> {
  if (!userId) return false;
  const user = await db
    .selectFrom('client_user')
    .select(['offer_member_expiration_time'])
    .where('ID', '=', userId)
    .where('DELETE_FLAG', '=', 'NOT_DELETE')
    .executeTakeFirst();
  return isActiveShanghaiWallClock(user?.offer_member_expiration_time);
}

export function registerFreeResourceRoutes(app: FastifyInstance, env: AppEnv, db: Kysely<Database>) {
  const authenticate = requireUser(env);
  const optionalUser = async (request: any) => {
    try {
      await authenticate(request);
    } catch (error) {
      if (!(error instanceof AppError) || error.code !== 401) throw error;
    }
  };

  const list = async () => {
    await ensureFreeResourceTable(db);
    const rows = await db
      .selectFrom('sc_free_resource')
      .selectAll()
      .where('delete_flag', '=', 'NOT_DELETE')
      .where('status', '=', 'ENABLE')
      .orderBy('sort_code', 'asc')
      .orderBy('uploaded_at', 'desc')
      .orderBy('id', 'asc')
      .execute();
    return ok(rows.map((row) => publicResourceFromRow(row)));
  };

  for (const path of ['/c/resume/freeresource/list', '/c/freeresource/list']) {
    app.get(path, list);
  }

  const download = async (request: any) => {
    await ensureFreeResourceTable(db);
    const body = (request.body ?? {}) as DownloadBody;
    const id = queryText(body.id);
    const provider = queryText(body.provider).toLowerCase();
    if (!id) throw new AppError(400, '资料 id 不能为空');
    if (provider !== 'baidu' && provider !== 'quark') {
      throw new AppError(400, '网盘类型只能是 baidu 或 quark');
    }

    const row = await db
      .selectFrom('sc_free_resource')
      .selectAll()
      .where('id', '=', id)
      .where('delete_flag', '=', 'NOT_DELETE')
      .where('status', '=', 'ENABLE')
      .executeTakeFirst();
    if (!row) throw new AppError(404, '资料不存在或已下架');

    const share = shareFromRow(row as FreeResourceRow, provider);
    if (!share) throw new AppError(404, '该网盘链接不可用');

    await sql`
      UPDATE sc_free_resource
      SET click_count = coalesce(click_count, 0) + 1, update_time = NOW()
      WHERE id = ${id} AND delete_flag = 'NOT_DELETE'
    `.execute(db);

    const clickCount = Number(row.click_count ?? 0) + 1;
    // 未登录 / 非会员只记热度，不返回网盘链接。
    if (!(await isOfferMember(db, request.userId as string | undefined))) {
      return ok({ access: 'invite' as const, clickCount, share: null });
    }
    return ok({ access: 'member' as const, clickCount, share });
  };

  for (const path of ['/c/resume/freeresource/download', '/c/freeresource/download']) {
    app.post(path, { preHandler: optionalUser }, download);
  }
}
