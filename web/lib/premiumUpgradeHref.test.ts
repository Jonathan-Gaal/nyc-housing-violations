import { describe, expect, it } from 'vitest';
import { buildPremiumUpgradeHref } from '@/lib/premiumUpgradeHref';

describe('buildPremiumUpgradeHref', () => {
  it('sends signed-out users to signup with premium intent', () => {
    expect(buildPremiumUpgradeHref({ isSignedIn: false, callbackUrl: '/?zip=10001' })).toBe(
      '/signup?intent=premium&callbackUrl=%2F%3Fzip%3D10001'
    );
  });

  it('sends signed-in users to the upgrade page', () => {
    expect(buildPremiumUpgradeHref({ isSignedIn: true, callbackUrl: '/?zip=10001' })).toBe(
      '/account/upgrade?callbackUrl=%2F%3Fzip%3D10001'
    );
  });
});
