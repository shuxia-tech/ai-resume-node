import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import Fastify from 'fastify';
import { afterEach, describe, expect, it } from 'vitest';
import { AppError } from '@/common/errors.js';
import { fail } from '@/common/http-response.js';
import { loadEnv } from '@/config/env.js';
import type { Database } from '@/infrastructure/database.js';
import { feedbackNoticeText, notifyResumeFeedback } from '@/modules/resume/feedback-notify.js';
import { registerResumeRoutes } from '@/modules/resume/resume-routes.js';
import type { Kysely } from 'kysely';

const baseEnv = {
  NODE_ENV: 'test',
  DATABASE_HOST: '127.0.0.1',
  DATABASE_PORT: '3306',
  DATABASE_NAME: 'ai-resume-test',
  DATABASE_USER: 'test',
  DATABASE_PASSWORD: 'test',
  REDIS_URL: 'redis://127.0.0.1:6379/2',
  TEST_AUTH_ENABLED: 'true',
  TEST_USER_ID: 'codex_migration_test_feedback_user',
  TEST_AUTH_TOKEN: 'feedback-test-token',
  LOG_LEVEL: 'silent',
};

const servers: Server[] = [];

async function startWebhook(
  handler: (request: IncomingMessage, body: string, response: ServerResponse) => void,
) {
  const server = createServer((request, response) => {
    const chunks: Buffer[] = [];
    request.on('data', (chunk) => chunks.push(Buffer.from(chunk)));
    request.on('end', () => handler(request, Buffer.concat(chunks).toString('utf8'), response));
  });
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('test webhook did not bind');
  return `http://127.0.0.1:${address.port}/hook`;
}

async function buildFeedbackApp(extra: Record<string, string> = {}) {
  const env = loadEnv({ ...baseEnv, ...extra });
  const app = Fastify({ logger: false });
  app.setErrorHandler((error, _request, reply) => {
    if (error instanceof AppError) {
      return reply.code(error.code >= 500 ? 500 : 200).send(fail(error.code, error.message));
    }
    return reply.code(500).send(fail(500, '服务器内部错误'));
  });
  registerResumeRoutes(app, env, {} as Kysely<Database>);
  await app.ready();
  return app;
}

afterEach(async () => {
  await Promise.all(
    servers.splice(0).map(
      (server) =>
        new Promise<void>((resolve, reject) => {
          server.close((error) => (error ? reject(error) : resolve()));
        }),
    ),
  );
});

describe('resume feedback notify', () => {
  it('formats operator notices as user, problem and note', () => {
    expect(
      feedbackNoticeText({
        userLabel: '张三',
        body: {
          functionName: '极速海投',
          feedbackType: '使用问题',
          feedbackContent:
            '{"schema":"adaptation/1","host":"jobs.example.com","path":"/apply/:id","issue":"部分信息无法填写","note":"结束时间填不上"}',
          contact: '',
          useScore: 0,
          feedbackPath: '/extension/adaptation',
        },
      }),
    ).toBe(
      [
        '用户：张三',
        '遇到了什么问题：部分信息无法填写',
        '补充说明：结束时间填不上（jobs.example.com /apply/:id）',
      ].join('\n'),
    );
  });

  it('rejects unauthenticated feedback and empty content', async () => {
    const app = await buildFeedbackApp();
    const missingToken = await app.inject({
      method: 'POST',
      url: '/c/resume/feedback',
      headers: { 'content-type': 'application/json' },
      payload: { feedbackContent: '页面打不开' },
    });
    expect(missingToken.json()).toMatchObject({ code: 401, success: false });

    const empty = await app.inject({
      method: 'POST',
      url: '/c/resume/feedback',
      headers: { 'content-type': 'application/json', token: 'feedback-test-token' },
      payload: { feedbackContent: '   ' },
    });
    expect(empty.json()).toMatchObject({ code: 400, success: false, msg: '反馈内容不能为空' });
    await app.close();
  });

  it('still accepts feedback when the Feishu webhook is not configured', async () => {
    const app = await buildFeedbackApp();
    const response = await app.inject({
      method: 'POST',
      url: '/c/resume/feedback',
      headers: { 'content-type': 'application/json', token: 'feedback-test-token' },
      payload: {
        feedbackType: '功能建议',
        feedbackContent: '{"schema":"adaptation/1","host":"jobs.example.com"}',
        feedbackPath: '/extension/adaptation',
        contact: '',
        useScore: 0,
      },
    });
    expect(response.json()).toMatchObject({ code: 200, success: true, data: null });
    await app.close();
  });

  it('forwards adaptation feedback to the dedicated feedback webhook', async () => {
    const received: string[] = [];
    const webhook = await startWebhook((_request, body, response) => {
      received.push(body);
      response.setHeader('content-type', 'application/json');
      response.end(JSON.stringify({ code: 0 }));
    });
    const app = await buildFeedbackApp({
      FEISHU_FEEDBACK_WEBHOOK_URL: webhook,
      FEISHU_OPS_WEBHOOK_URL: 'http://127.0.0.1:9/ops-should-not-receive-feedback',
    });
    const response = await app.inject({
      method: 'POST',
      url: '/c/resume/feedback',
      headers: { 'content-type': 'application/json', token: 'feedback-test-token' },
      payload: {
        feedbackType: '使用问题',
        feedbackContent:
          '{"schema":"adaptation/1","host":"jobs.example.com","path":"/apply/:id","issue":"该网站暂未适配"}',
        feedbackPath: '/extension/adaptation',
        contact: '',
        useScore: 0,
      },
    });
    expect(response.json()).toMatchObject({ code: 200, success: true });
    expect(received).toHaveLength(1);
    const payload = JSON.parse(received[0] ?? '{}') as {
      msg_type?: string;
      content?: { text?: string };
    };
    expect(payload.msg_type).toBe('text');
    expect(payload.content?.text).toBe(
      [
        '用户：codex_migration_test_feedback_user',
        '遇到了什么问题：该网站暂未适配',
        '补充说明：jobs.example.com /apply/:id',
      ].join('\n'),
    );
    await app.close();
  });

  it('keeps the user-facing success response when Feishu rejects the notice', async () => {
    const webhook = await startWebhook((_request, _body, response) => {
      response.statusCode = 500;
      response.end('no');
    });
    const env = loadEnv({ ...baseEnv, FEISHU_FEEDBACK_WEBHOOK_URL: webhook });
    await expect(
      notifyResumeFeedback(env, { warn() {}, info() {} } as never, {
        userId: 'codex_migration_test_feedback_user',
        body: { feedbackContent: '申请适配测试' },
      }),
    ).resolves.toBeUndefined();

    const app = await buildFeedbackApp({ FEISHU_FEEDBACK_WEBHOOK_URL: webhook });
    const response = await app.inject({
      method: 'POST',
      url: '/c/resume/feedback',
      headers: { 'content-type': 'application/json', token: 'feedback-test-token' },
      payload: { feedbackContent: '申请适配测试' },
    });
    expect(response.json()).toMatchObject({ code: 200, success: true });
    await app.close();
  });
});
