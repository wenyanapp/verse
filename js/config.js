// Backend locations.
//
// WORKER (Cloudflare): GitHub sign-in.
// RELAY (office PC): Bilibili search, details and stream URLs. Bilibili refuses
// Cloudflare's IPs, so this runs on a machine it accepts and is reachable only
// inside the tailnet: Bilibili works when Tailscale is on.

export const WORKER = 'https://verse-api.uenian33.workers.dev';
export const RELAY = 'https://wenyan-hp-z2-tower-g9-workstation-desktop-pc.taildce260.ts.net:8790';

// Browsers refuse requests from a public site to a private (Tailscale 100.x)
// address, so Bilibili works only in the copy of the app the relay itself
// serves, mirrored from GitHub Pages.
export const MIRROR = `${RELAY}/verse/`;
// True where the relay is reachable: its own mirror, or local development
// (a local page may call a private address; a public one may not).
export const onMirror = location.origin === new URL(RELAY).origin || ['127.0.0.1', 'localhost'].includes(location.hostname);
