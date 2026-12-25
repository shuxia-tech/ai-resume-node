import { describe, expect, it } from 'vitest';
import { feedbackDisplayOf } from '@/modules/resume/feedback-store.js';

describe('resume feedback display', () => {
  it('uses feedback type as title and keeps the submitted content', () => {
    expect(
      feedbackDisplayOf({
        feedbackType: '功能建议',
        functionName: '高分简历',
        feedbackContent: '希望增加导出 PDF',
        feedbackPath: '/resume/edit',
      }),
    ).toEqual({
      title: '功能建议',
      content: '希望增加导出 PDF',
    });
  });

  it('turns adaptation JSON into a readable title and note', () => {
    expect(
      feedbackDisplayOf({
        feedbackType: '使用问题',
        feedbackPath: '/extension/adaptation',
        feedbackContent: JSON.stringify({
          schema: 'adaptation/1',
          host: 'jobs.example.com',
          path: '/apply/:id',
          issue: '部分信息无法填写',
          note: '结束时间填不上',
        }),
      }),
    ).toEqual({
      title: '部分信息无法填写 · jobs.example.com',
      content: '结束时间填不上',
    });
  });
});
