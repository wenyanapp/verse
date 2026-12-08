// Backend locations.
//
// WORKER (Cloudflare): GitHub sign-in.
// RELAY (office PC): Bilibili search, details and stream URLs. Bilibili refuses
// Cloudflare's IPs, so this runs on a machine it accepts and is reachable only
// inside the tailnet: Bilibili works when Tailscale is on.

export const WORKER = 'https://verse-api.uenian33.workers.dev';
export const RELAY = 'https://wenyan-hp-z2-tower-g9-workstation-desktop-pc.taildce260.ts.net:8790';
