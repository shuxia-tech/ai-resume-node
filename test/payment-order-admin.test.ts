import { describe, expect, it } from 'vitest';
import {
  classifyOrderProduct,
  incomeMonthRange,
  orderAmountYuan,
  productName,
  shanghaiMonthRange,
} from '@/modules/admin/payment-order-routes.js';

describe('payment order admin', () => {
  it('converts WeChat fen to yuan and keeps Stripe or mock amounts', () => {
    expect(orderAmountYuan(1990, '微信')).toBe(19.9);
    expect(orderAmountYuan(19.9, 'stripe支付')).toBe(19.9);
    expect(orderAmountYuan(19.9, 'MOCK')).toBe(19.9);
    expect(orderAmountYuan(null, '微信')).toBe(0);
  });

  it('uses the Shanghai calendar month for income', () => {
    const range = shanghaiMonthRange(new Date('2026-11-26T10:00:00+08:00'));
    expect(range).toEqual({
      start: '2026-11-01 00:00:00',
      end: '2026-12-01 00:00:00',
      label: '2026-11',
    });
    expect(shanghaiMonthRange(new Date('2026-12-31T23:30:00+08:00')).end).toBe(
      '2027-01-01 00:00:00',
    );
    expect(incomeMonthRange('2026-02')).toMatchObject({
      start: '2026-02-01 00:00:00',
      end: '2026-03-01 00:00:00',
      label: '2026-02',
    });
    expect(() => incomeMonthRange('2026-13')).toThrow('月份格式不正确');
  });

  it('groups payment products by their display name', () => {
    expect(productName('极速海投')).toBe('极速海投');
    expect(productName('jisu')).toBe('极速海投');
    expect(productName('{"webName":"photo"}')).toBe('AI证件照');
    expect(productName('')).toBe('未分类');
    expect(classifyOrderProduct({ rechargeName: '720 魔力' })).toBe('高分简历');
    expect(classifyOrderProduct({ rechargeName: '三日会员体验' })).toBe('高分简历');
    expect(classifyOrderProduct({ packageExt: 'AI证件照', rechargeName: '测试套餐' })).toBe('AI证件照');
    expect(classifyOrderProduct({})).toBe('未分类');
  });
});