// Shared href for "upgrade to premium" calls to action (spec 026).
// Signed-in users go to the upgrade page; signed-out users go to signup with
// premium intent. Both return to callbackUrl afterward. app/landlord and
// app/favorites still inline this logic; moving them here is follow-up
// spec 027.
export function buildPremiumUpgradeHref({
  isSignedIn,
  callbackUrl,
}: {
  isSignedIn: boolean;
  callbackUrl: string;
}): string {
  const encoded = encodeURIComponent(callbackUrl);
  return isSignedIn ? `/account/upgrade?callbackUrl=${encoded}` : `/signup?intent=premium&callbackUrl=${encoded}`;
}
