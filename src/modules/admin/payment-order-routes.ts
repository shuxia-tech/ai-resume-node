import type { FastifyInstance } from 'fastify';
import { sql, type Kysely, type RawBuilder } from 'kysely';
import { AppError } from '@/common/errors.js';
import { ok } from '@/common/http-response.js';
import type { AppEnv } from '@/config/env.js';
import type { Database } from '@/infrastructure/database.js';
import { adminPage, pageArgs, queryText } from '@/modules/admin/admin-crud.js';
import { requireAdmin } from '@/modules/admin/admin-auth-routes.js';

type OrderQuery = {
  current?: unknown;
  size?: unknown;
  month?: unknown;
  orderNo?: unknown;
  nickname?: unknown;
  userId?: unknown;
  startCreateTime?: unknown;
  endCreateTime?: unknown;
};

type OrderRow = {
  id: string;
  orderNo: string;
  userId: string | null;
  nickname: string | null;
  avatar: string | null;
  packageName: string | null;
  packageExt: string | null;
  remark: string | null;
  rechargeName: string | null;
  product: string | null;
  payChannel: string | null;
  status: string | null;
  amount: number | string | null;
  createTime: Date | string | null;
};

export function orderAmountYuan(amount: unknown, payChannel: string | null | undefined): number {
  const value = Number(amount);
  if (!Number.isFinite(value)) return 0;
  const channel = (payChannel ?? '').trim().toLowerCase();
  const storedAsYuan = channel.includes('stripe') || channel === 'mock';
  const yuan = storedAsYuan ? value : value / 100;
  return Math.round(yuan * 100) / 100;
}

export function shanghaiMonthRange(now = new Date()) {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Shanghai',
    year: 'numeric',
    month: '2-digit',
  }).formatToParts(now);
  const year = Number(parts.find((part) => part.type === 'year')?.value);
  const month = Number(parts.find((part) => part.type === 'month')?.value);
  return monthRange(year, month);
}

export function incomeMonthRange(month: string | undefined, now = new Date()) {
  if (!month) return shanghaiMonthRange(now);
  const matched = /^(\d{4})-(\d{2})$/.exec(month);
  const year = Number(matched?.[1]);
  const monthNumber = Number(matched?.[2]);
  if (!matched || monthNumber < 1 || monthNumber > 12) throw new AppError(400, '月份格式不正确');
  return monthRange(year, monthNumber);
}

function monthRange(year: number, month: number) {
  const start = `${year}-${String(month).padStart(2, '0')}-01 00:00:00`;
  const next = new Date(Date.UTC(year, month, 1));
  const end = `${next.getUTCFullYear()}-${String(next.getUTCMonth() + 1).padStart(2, '0')}-01 00:00:00`;
  return { start, end, label: `${year}-${String(month).padStart(2, '0')}` };
}

const PRODUCT_LABELS: Record<string, string> = {
  jisu: '极速海投',
  offer: 'offer星球',
  photo: 'AI证件照',
  resume: '高分简历',
  xingce: '行测超人',
  campus: '校园市场圈',
};

export function productName(value: string | null) {
  if (!value) return '未分类';
  const text = value.trim();
  if (!text) return '未分类';
  if (text.startsWith('{')) {
    try {
      const parsed = JSON.parse(text) as { category?: unknown; webName?: unknown };
      if (typeof parsed.category === 'string' && parsed.category) return productName(parsed.category);
      if (typeof parsed.webName === 'string' && parsed.webName) return productName(parsed.webName);
    } catch {
      return '未分类';
    }
    return '未分类';
  }
  return PRODUCT_LABELS[text.toLowerCase()] ?? text;
}

export function classifyOrderProduct(input: {
  packageExt?: string | null;
  remark?: string | null;
  rechargeName?: string | null;
}) {
  const fromPackage = knownProduct(input.packageExt);
  if (fromPackage) return fromPackage;
  const fromRemark = knownProduct(input.remark);
  if (fromRemark) return fromRemark;
  const name = (input.rechargeName ?? '').trim();
  if (name.includes('魔力') || name.includes('会员')) return '高分简历';
  return '未分类';
}

function knownProduct(value: string | null | undefined) {
  const text = (value ?? '').trim();
  if (!text) return '';
  const name = productName(text);
  return name === '未分类' ? '' : name;
}

function dateText(value: unknown, label: string) {
  const text = queryText(value);
  if (!text) return '';
  if (!/^\d{4}-\d{2}-\d{2}(?: \d{2}:\d{2}:\d{2})?$/.test(text)) {
    throw new AppError(400, `${label}格式不正确`);
  }
  return text.length === 10 ? `${text} ${label.startsWith('结束') ? '23:59:59' : '00:00:00'}` : text;
}

function filters(query: OrderQuery, range?: { start: string; end: string }) {
  const parts: RawBuilder<unknown>[] = [sql`o.delete_flag = 'NOT_DELETE'`];
  const orderNo = queryText(query.orderNo);
  const nickname = queryText(query.nickname);
  const userId = queryText(query.userId);
  if (orderNo) parts.push(sql`o.order_no LIKE ${`%${orderNo}%`}`);
  if (nickname) parts.push(sql`cu.NICKNAME LIKE ${`%${nickname}%`}`);
  if (userId) parts.push(sql`o.user_id = ${userId}`);
  if (range) {
    parts.push(sql`o.create_time >= ${range.start}`);
    parts.push(sql`o.create_time < ${range.end}`);
  } else {
    const start = dateText(query.startCreateTime, '开始时间');
    const end = dateText(query.endCreateTime, '结束时间');
    if (start) parts.push(sql`o.create_time >= ${start}`);
    if (end) parts.push(sql`o.create_time <= ${end}`);
  }
  return sql.join(parts, sql` AND `);
}

const amountYuan = sql`
  CASE
    WHEN LOWER(IFNULL(o.pay_channel, '')) LIKE '%stripe%' OR LOWER(o.pay_channel) = 'mock'
      THEN o.amount
    ELSE o.amount / 100
  END
`;

export function registerPaymentOrderAdminRoutes(
  app: FastifyInstance,
  env: AppEnv,
  db: Kysely<Database>,
) {
  const adminGuard = requireAdmin(env, db);

  async function paidSummary(range?: { start: string; end: string }) {
    const where = filters({}, range);
    const result = await sql<{ income: number | string | null; paidCount: number | string | null }>`
      SELECT COALESCE(SUM(${amountYuan}), 0) AS income, COUNT(*) AS paidCount
      FROM t_payment_order o
      WHERE ${where} AND o.status = '支付成功'
    `.execute(db);
    const row = result.rows[0];
    return {
      income: Math.round(Number(row?.income ?? 0) * 100) / 100,
      paidCount: Number(row?.paidCount ?? 0),
    };
  }

  async function paidByProduct(range?: { start: string; end: string }) {
    const where = filters({}, range);
    const result = await sql<{
      packageExt: string | null;
      remark: string | null;
      rechargeName: string | null;
      income: number | string | null;
      paidCount: number | string | null;
    }>`
      SELECT
        IFNULL(p.ext_json, '') AS packageExt,
        IFNULL(o.remark, '') AS remark,
        IFNULL(r.package_name, '') AS rechargeName,
        COALESCE(SUM(${amountYuan}), 0) AS income,
        COUNT(*) AS paidCount
      FROM t_payment_order o
      LEFT JOIN sc_member_package p ON p.id = o.product_id
      LEFT JOIN t_recharge_record r ON r.id = o.recharge_record_id
      WHERE ${where} AND o.status = '支付成功'
      GROUP BY packageExt, remark, rechargeName
    `.execute(db);
    const merged = new Map<string, { product: string; income: number; paidCount: number }>();
    for (const row of result.rows) {
      const name = classifyOrderProduct(row);
      const current = merged.get(name) ?? { product: name, income: 0, paidCount: 0 };
      current.income = Math.round((current.income + Number(row.income ?? 0)) * 100) / 100;
      current.paidCount += Number(row.paidCount ?? 0);
      merged.set(name, current);
    }
    return [...merged.values()].sort((left, right) => right.income - left.income || right.paidCount - left.paidCount);
  }

  app.get<{ Querystring: OrderQuery }>(
    '/app/paymentorder/statistics',
    { preHandler: adminGuard },
    async (request) => {
      const month = incomeMonthRange(queryText(request.query.month) || undefined);
      const [selected, total] = await Promise.all([paidSummary(month), paidSummary()]);
      return ok({
        month: month.label,
        monthIncome: selected.income,
        monthPaidCount: selected.paidCount,
        totalIncome: total.income,
        totalPaidCount: total.paidCount,
      });
    },
  );

  app.get<{ Querystring: OrderQuery }>(
    '/app/paymentorder/statistics/products',
    { preHandler: adminGuard },
    async (request) => {
      const monthText = queryText(request.query.month);
      const month = monthText ? incomeMonthRange(monthText) : undefined;
      const products = await paidByProduct(month);
      const income = Math.round(products.reduce((sum, item) => sum + item.income, 0) * 100) / 100;
      const paidCount = products.reduce((sum, item) => sum + item.paidCount, 0);
      return ok({
        month: month?.label ?? null,
        income,
        paidCount,
        products,
      });
    },
  );

  app.get<{ Querystring: OrderQuery }>(
    '/app/paymentorder/page',
    { preHandler: adminGuard },
    async (request) => {
      const { current, size, offset } = pageArgs(request.query);
      const where = filters(request.query);
      const from = sql`
        FROM t_payment_order o
        LEFT JOIN client_user cu ON cu.ID = o.user_id AND cu.DELETE_FLAG = 'NOT_DELETE'
        LEFT JOIN sc_member_package p ON p.id = o.product_id
        LEFT JOIN t_recharge_record r ON r.id = o.recharge_record_id
        WHERE ${where}
      `;
      const total = await sql<{ total: number }>`SELECT COUNT(*) AS total ${from}`.execute(db);
      const rows = await sql<OrderRow>`
        SELECT
          o.id AS id,
          o.order_no AS orderNo,
          o.user_id AS userId,
          cu.NICKNAME AS nickname,
          cu.AVATAR AS avatar,
          COALESCE(NULLIF(p.package_name, ''), r.package_name) AS packageName,
          p.ext_json AS packageExt,
          o.remark AS remark,
          r.package_name AS rechargeName,
          o.pay_channel AS payChannel,
          o.status AS status,
          ROUND(${amountYuan}, 2) AS amount,
          o.create_time AS createTime
        ${from}
        ORDER BY o.create_time DESC, o.id DESC
        LIMIT ${size} OFFSET ${offset}
      `.execute(db);
      return ok(
        adminPage(
          rows.rows.map(({ packageExt, remark, rechargeName, ...row }) => ({
            ...row,
            amount: Math.round(Number(row.amount ?? 0) * 100) / 100,
            product: classifyOrderProduct({ packageExt, remark, rechargeName }),
          })),
          Number(total.rows[0]?.total ?? 0),
          current,
          size,
        ),
      );
    },
  );
}
