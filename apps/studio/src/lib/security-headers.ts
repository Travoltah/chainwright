/**
 * Headers the studio sends with every page (build plan slice 7.3). They stop other sites from showing the studio in
 * a frame (clickjacking), stop browsers guessing content types, keep run and project addresses out of the Referer
 * sent to other sites, and turn off device features the studio never uses.
 *
 * Not a full script Content-Security-Policy: Next.js inlines scripts, so that needs nonces on every page (recorded
 * in the security model as a known limit).
 */
export const SECURITY_HEADERS: ReadonlyArray<{ key: string; value: string }> = [
  { key: 'Content-Security-Policy', value: "frame-ancestors 'none'; base-uri 'self'; object-src 'none'" },
  { key: 'X-Frame-Options', value: 'DENY' },
  { key: 'X-Content-Type-Options', value: 'nosniff' },
  { key: 'Referrer-Policy', value: 'same-origin' },
  { key: 'Permissions-Policy', value: 'camera=(), microphone=(), geolocation=(), payment=(), usb=()' },
];
