import { sql, type Kysely } from 'kysely';
import type { Database, FreeResourceRow } from '@/infrastructure/database.js';
import { nextAdminId, queryText } from '@/modules/admin/admin-crud.js';

export const FREE_RESOURCE_CREATE_TABLE_SQL = `
  CREATE TABLE IF NOT EXISTS sc_free_resource (
    id varchar(64) NOT NULL,
    delete_flag varchar(32) NOT NULL DEFAULT 'NOT_DELETE',
    create_time datetime NULL,
    update_time datetime NULL,
    file_name varchar(255) NOT NULL,
    category varchar(64) NULL,
    uploaded_at date NULL,
    sort_code int NULL DEFAULT 0,
    status varchar(32) NULL DEFAULT 'ENABLE',
    click_count int NULL DEFAULT 0,
    baidu_url varchar(1000) NULL,
    baidu_extraction_code varchar(64) NULL,
    baidu_share_code varchar(255) NULL,
    baidu_attribution varchar(255) NULL,
    quark_url varchar(1000) NULL,
    quark_extraction_code varchar(64) NULL,
    quark_share_code varchar(255) NULL,
    quark_attribution varchar(255) NULL,
    remark varchar(1000) NULL,
    PRIMARY KEY (id),
    KEY idx_free_resource_status_sort (delete_flag, status, sort_code, uploaded_at)
  )`;

const SEED_RESOURCES: Array<{
  id: string;
  fileName: string;
  category: string;
  uploadedAt: string;
  sortCode: number;
}> = [
  { id: 'autumn-figure-reasoning-700', fileName: '秋招行测-图形推理题700题', category: '行测练习', uploadedAt: '2026-12-06', sortCode: 10 },
  { id: 'resume-template-collection', fileName: '简历模版合集', category: '简历资料', uploadedAt: '2026-12-06', sortCode: 20 },
  { id: 'group-interview', fileName: '无领导小组讨论面试技巧与模拟题.docx', category: '面试技巧', uploadedAt: '2026-12-01', sortCode: 30 },
  { id: 'visual-reasoning', fileName: '图形推理练习题及答案.docx', category: '行测练习', uploadedAt: '2026-12-01', sortCode: 40 },
  { id: 'written-exam', fileName: '互联网校招笔试模拟卷及解析.pdf', category: '笔试题库', uploadedAt: '2026-11-30', sortCode: 50 },
  { id: 'resume-guide', fileName: '应届生简历撰写指南及示例.pdf', category: '简历资料', uploadedAt: '2026-11-29', sortCode: 60 },
  { id: 'application-timeline', fileName: '秋招投递时间轴.jpg', category: '校招指南', uploadedAt: '2026-11-28', sortCode: 70 },
  { id: 'interview-checklist', fileName: '面试前准备清单.jpg', category: '面试技巧', uploadedAt: '2026-11-27', sortCode: 80 },
];

let ready: Promise<void> | undefined;

export function ensureFreeResourceTable(db: Kysely<Database>): Promise<void> {
  ready ??= createAndSeed(db).catch((error: unknown) => {
    ready = undefined;
    throw error;
  });
  return ready;
}

async function createAndSeed(db: Kysely<Database>) {
  await sql.raw(FREE_RESOURCE_CREATE_TABLE_SQL).execute(db);
  const count = await sql<{ total: number }>`
    SELECT COUNT(*) AS total FROM sc_free_resource WHERE delete_flag = 'NOT_DELETE'
  `.execute(db);
  if (Number(count.rows[0]?.total ?? 0) > 0) return;
  for (const item of SEED_RESOURCES) {
    await sql`
      INSERT INTO sc_free_resource (
        id, delete_flag, create_time, update_time, file_name, category, uploaded_at,
        sort_code, status, click_count
      ) VALUES (
        ${item.id}, 'NOT_DELETE', NOW(), NOW(), ${item.fileName}, ${item.category}, ${item.uploadedAt},
        ${item.sortCode}, 'ENABLE', 0
      )
    `.execute(db);
  }
}

export function normalizeHttpUrl(value: unknown): string | null {
  const text = queryText(value);
  if (!text) return null;
  try {
    const url = new URL(text);
    if (url.protocol !== 'http:' && url.protocol !== 'https:') return null;
    return url.href;
  } catch {
    return null;
  }
}

export function parseUploadedAt(value: unknown): string | null {
  const text = queryText(value);
  if (!text) return null;
  const match = text.match(/^(\d{4}-\d{2}-\d{2})/);
  if (match?.[1]) return match[1];
  const date = value instanceof Date ? value : new Date(text);
  if (Number.isNaN(date.getTime())) return null;
  return date.toISOString().slice(0, 10);
}

export function formatUploadedAt(value: Date | string | null | undefined): string | null {
  if (value == null || value === '') return null;
  if (typeof value === 'string') {
    const match = value.match(/^(\d{4}-\d{2}-\d{2})/);
    return match?.[1] ?? null;
  }
  if (value instanceof Date && !Number.isNaN(value.getTime())) {
    const year = value.getUTCFullYear();
    const month = String(value.getUTCMonth() + 1).padStart(2, '0');
    const day = String(value.getUTCDate()).padStart(2, '0');
    return `${year}-${month}-${day}`;
  }
  return null;
}

export type FreeResourceShare = {
  url: string;
  extractionCode?: string;
  shareCode?: string;
  attribution?: string;
};

export function shareFromRow(
  row: FreeResourceRow,
  provider: 'baidu' | 'quark',
): FreeResourceShare | null {
  const url = normalizeHttpUrl(provider === 'baidu' ? row.baidu_url : row.quark_url);
  if (!url) return null;
  const parsed = new URL(url);
  const extractionCode = queryText(
    provider === 'baidu' ? row.baidu_extraction_code : row.quark_extraction_code,
  ) || parsed.searchParams.get('pwd') || undefined;
  const shareCode = queryText(provider === 'baidu' ? row.baidu_share_code : row.quark_share_code) || undefined;
  const attribution =
    queryText(provider === 'baidu' ? row.baidu_attribution : row.quark_attribution) || undefined;
  return {
    url,
    ...(extractionCode ? { extractionCode } : {}),
    ...(shareCode ? { shareCode } : {}),
    ...(attribution ? { attribution } : {}),
  };
}

export function publicResourceFromRow(row: FreeResourceRow) {
  return {
    id: row.id,
    fileName: row.file_name,
    category: row.category,
    uploadedAt: formatUploadedAt(row.uploaded_at) || formatUploadedAt(row.create_time),
    baidu: Boolean(normalizeHttpUrl(row.baidu_url)),
    quark: Boolean(normalizeHttpUrl(row.quark_url)),
    clickCount: Number(row.click_count ?? 0),
    sortCode: Number(row.sort_code ?? 0),
  };
}

export type FreeResourceWriteInput = {
  id?: string;
  fileName: string;
  category?: string | null;
  uploadedAt?: string | null;
  sortCode?: number | null;
  status?: string | null;
  baiduUrl?: string | null;
  baiduExtractionCode?: string | null;
  baiduShareCode?: string | null;
  baiduAttribution?: string | null;
  quarkUrl?: string | null;
  quarkExtractionCode?: string | null;
  quarkShareCode?: string | null;
  quarkAttribution?: string | null;
  remark?: string | null;
};

export async function upsertFreeResource(db: Kysely<Database>, input: FreeResourceWriteInput) {
  const id = queryText(input.id) || nextAdminId();
  const fileName = queryText(input.fileName);
  if (!fileName) throw new Error('文件名不能为空');
  const status = queryText(input.status) || 'ENABLE';
  const uploadedAt = parseUploadedAt(input.uploadedAt);
  const existing = await sql<{ id: string; uploaded_at: Date | string | null }>`
    SELECT id, uploaded_at FROM sc_free_resource WHERE id = ${id} LIMIT 1
  `.execute(db);
  if (existing.rows[0]) {
    const nextUploadedAt = uploadedAt || formatUploadedAt(existing.rows[0].uploaded_at);
    await sql`
      UPDATE sc_free_resource SET
        delete_flag = 'NOT_DELETE',
        update_time = NOW(),
        file_name = ${fileName},
        category = ${queryText(input.category) || null},
        uploaded_at = ${nextUploadedAt ?? sql`CURDATE()`},
        sort_code = ${input.sortCode ?? 0},
        status = ${status},
        baidu_url = ${normalizeHttpUrl(input.baiduUrl)},
        baidu_extraction_code = ${queryText(input.baiduExtractionCode) || null},
        baidu_share_code = ${queryText(input.baiduShareCode) || null},
        baidu_attribution = ${queryText(input.baiduAttribution) || null},
        quark_url = ${normalizeHttpUrl(input.quarkUrl)},
        quark_extraction_code = ${queryText(input.quarkExtractionCode) || null},
        quark_share_code = ${queryText(input.quarkShareCode) || null},
        quark_attribution = ${queryText(input.quarkAttribution) || null},
        remark = ${queryText(input.remark) || null}
      WHERE id = ${id}
    `.execute(db);
    return id;
  }
  await sql`
    INSERT INTO sc_free_resource (
      id, delete_flag, create_time, update_time, file_name, category, uploaded_at,
      sort_code, status, click_count,
      baidu_url, baidu_extraction_code, baidu_share_code, baidu_attribution,
      quark_url, quark_extraction_code, quark_share_code, quark_attribution, remark
    ) VALUES (
      ${id}, 'NOT_DELETE', NOW(), NOW(), ${fileName}, ${queryText(input.category) || null},
      ${uploadedAt ?? sql`CURDATE()`},
      ${input.sortCode ?? 0}, ${status}, 0,
      ${normalizeHttpUrl(input.baiduUrl)}, ${queryText(input.baiduExtractionCode) || null},
      ${queryText(input.baiduShareCode) || null}, ${queryText(input.baiduAttribution) || null},
      ${normalizeHttpUrl(input.quarkUrl)}, ${queryText(input.quarkExtractionCode) || null},
      ${queryText(input.quarkShareCode) || null}, ${queryText(input.quarkAttribution) || null},
      ${queryText(input.remark) || null}
    )
  `.execute(db);
  return id;
}
