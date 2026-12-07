import { describe, expect, it } from 'vitest';
import {
  computeRebateAmount,
  isOfferRebateDisabled,
  yuanFromFen,
} from '@/modules/payment/invitation-rebate.js';

describe('invitation rebate helpers', () => {
  it('converts fen to yuan the same way as Java amount*0.01', () => {
    expect(yuanFromFen(792)).toBe(7.92);
    expect(yuanFromFen('1592')).toBe(15.92);
    expect(yuanFromFen(null)).toBe(0);
  });

  it('computes rebate with two decimal places', () => {
    expect(computeRebateAmount(7.92, 0.7)).toBe(5.54);
    expect(computeRebateAmount(7.92, 0.1)).toBe(0.79);
  });

  it('only treats explicit false as offer-rebate disabled', () => {
    expect(isOfferRebateDisabled(false)).toBe(true);
    expect(isOfferRebateDisabled(0)).toBe(true);
    expect(isOfferRebateDisabled(null)).toBe(false);
    expect(isOfferRebateDisabled(true)).toBe(false);
    expect(isOfferRebateDisabled(1)).toBe(false);
  });
});
