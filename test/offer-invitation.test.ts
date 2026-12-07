import { describe, expect, it } from 'vitest';
import {
  canAcceptInvitation,
  generateInvitationCode,
  invitationCodeFromHeaders,
  isWithinThreeMinutes,
  nextOfferExpiry,
} from '@/modules/auth/offer-invitation.js';

describe('offer invitation helpers', () => {
  it('reads invitationCode from request headers case-insensitively', () => {
    expect(invitationCodeFromHeaders({ invitationcode: 'ABC12345' })).toBe('ABC12345');
    expect(invitationCodeFromHeaders({ invitationCode: '  XYZ99999  ' })).toBe('XYZ99999');
    expect(invitationCodeFromHeaders({})).toBe('');
  });

  it('only accepts registrations within three minutes', () => {
    const now = new Date('2026-12-07T02:00:00.000Z');
    expect(isWithinThreeMinutes(new Date('2026-12-07T01:57:00.000Z'), now)).toBe(true);
    expect(isWithinThreeMinutes(new Date('2026-12-07T01:56:59.000Z'), now)).toBe(false);
    expect(isWithinThreeMinutes(null, now)).toBe(false);
  });

  it('allows unbound users created after the backfill grace timestamp', () => {
    const now = new Date('2026-12-07T02:00:00.000Z');
    const graceSince = '2026-11-01T00:00:00.000Z';
    expect(canAcceptInvitation(new Date('2026-11-15T00:00:00.000Z'), now, graceSince)).toBe(true);
    expect(canAcceptInvitation(new Date('2026-10-15T00:00:00.000Z'), now, graceSince)).toBe(false);
    expect(canAcceptInvitation(new Date('2026-11-15T00:00:00.000Z'), now, null)).toBe(false);
  });

  it('extends offer membership from the later of now and current expiry', () => {
    const now = new Date('2026-12-07T00:00:00.000Z');
    const future = new Date('2026-12-10T00:00:00.000Z');
    expect(nextOfferExpiry(null, 1, now).toISOString()).toBe('2026-12-08T00:00:00.000Z');
    expect(nextOfferExpiry(future, 1, now).toISOString()).toBe('2026-12-11T00:00:00.000Z');
    expect(nextOfferExpiry(new Date('2026-12-01T00:00:00.000Z'), 1, now).toISOString()).toBe(
      '2026-12-08T00:00:00.000Z',
    );
  });

  it('generates 8-character uppercase invitation codes', () => {
    const code = generateInvitationCode();
    expect(code).toMatch(/^[0-9A-Z]{8}$/);
  });
});
