// GitHub sign-in through the Worker (OAuth Device Flow), plus the
// authenticated fetch every backend call goes through.
//
// Device Flow suits a Home Screen app: no redirect back into the PWA is
// needed (iOS standalone apps handle OAuth redirects badly). The user opens
// github.com/login/device, types the code, and the app polls until done.

import { WORKER, RELAY } from './config.js';
import { db } from './db.js';
import { icon } from './icons.js';
import { t } from './i18n.js';
import { h, esc } from './ui.js';

let session = null; // { token, id, login, name, avatar }
export const bus = new EventTarget();

export async function loadSession() {
  session = await db.kvGet('session', null);
  return session;
}

export const currentUser = () => session;

export async function signOut() {
  session = null;
  await db.kvSet('session', null);
  bus.dispatchEvent(new Event('signedout'));
}

export class AuthError extends Error {}

// fetch() against the Worker (or, with base: RELAY, the tailnet relay) with
// the session token. A 401/403 signs out. An unreachable relay almost always
// means Tailscale is off, so it gets its own error code.
export async function api(path, { method = 'GET', body, base = WORKER } = {}) {
  if (!session) throw new AuthError('signed out');
  let res;
  try {
    res = await fetch(base + path, {
      method,
      headers: { Authorization: `Bearer ${session.token}`, ...(body ? { 'Content-Type': 'application/json' } : {}) },
      body: body ? JSON.stringify(body) : undefined,
    });
  } catch (e) {
    if (base === RELAY && navigator.onLine) throw Object.assign(new Error('relay unreachable'), { code: 'relay_unreachable' });
    throw e;
  }
  if (res.status === 401 || res.status === 403) { await signOut(); throw new AuthError('signed out'); }
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw Object.assign(new Error(data.message || `HTTP ${res.status}`), { status: res.status, code: data.error });
  return data;
}

// ---- Sign-in screen -------------------------------------------------------------------

// Resolves once a permitted account has signed in.
export function signInScreen() {
  return new Promise((resolve) => {
    const el = h(`<div class="signin">
      <div class="signin-card">
        <img class="signin-icon" src="icons/icon-192.png" alt="">
        <h1>Verse</h1>
        <p class="signin-lead">${esc(t('signinLead'))}</p>
        <div class="signin-step"></div>
        <button class="signin-btn">${githubMark()}<span>${esc(t('signinGithub'))}</span></button>
        <p class="signin-err" hidden></p>
      </div>
    </div>`);
    document.body.appendChild(el);
    requestAnimationFrame(() => el.classList.add('on'));
    const btn = el.querySelector('.signin-btn');
    const step = el.querySelector('.signin-step');
    const errEl = el.querySelector('.signin-err');
    let busy = false;

    const fail = (msg) => {
      errEl.textContent = msg; errEl.hidden = false;
      btn.hidden = false; step.replaceChildren(); busy = false;
    };

    btn.addEventListener('click', async () => {
      if (busy) return;
      busy = true; errEl.hidden = true;
      if (!navigator.onLine) return fail(t('signinOffline'));
      let dc;
      try {
        const r = await fetch(WORKER + '/auth/device', { method: 'POST' });
        dc = await r.json();
        if (!r.ok) throw new Error(dc.message || r.status);
      } catch (e) { return fail(`${t('signinFailed')} (${e.message})`); }

      btn.hidden = true;
      step.innerHTML = `<p>${esc(t('signinEnterCode'))}</p>
        <div class="signin-code">${esc(dc.user_code)}</div>
        <button class="pill accent signin-open">${icon('share')}<span>${esc(t('signinCopyOpen'))}</span></button>
        <p class="signin-wait"><span class="spinner"></span>${esc(t('signinWaiting'))}</p>`;
      step.querySelector('.signin-open').addEventListener('click', async () => {
        try { await navigator.clipboard.writeText(dc.user_code); } catch { /* clipboard may be blocked */ }
        window.open(dc.verification_uri, '_blank');
      });

      const deadline = Date.now() + dc.expires_in * 1000;
      let interval = (dc.interval || 5) * 1000;
      while (Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, interval));
        let r, d;
        try {
          r = await fetch(WORKER + '/auth/poll', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ device_code: dc.device_code }) });
          d = await r.json();
        } catch { continue; }
        if (r.status === 403) return fail(t('signinNotAllowed', d.message?.split(' ')[0] || ''));
        if (d.token) {
          session = { token: d.token, id: d.id, login: d.login, name: d.name, avatar: d.avatar };
          await db.kvSet('session', session);
          el.classList.remove('on');
          setTimeout(() => el.remove(), 400);
          return resolve(session);
        }
        if (d.error === 'slow_down') interval += 5000;
        else if (!d.pending) return fail(t('signinFailed'));
      }
      fail(t('signinExpired'));
    });
  });
}

function githubMark() {
  return `<svg class="ic" viewBox="0 0 24 24" aria-hidden="true"><path fill="currentColor" d="M12 1.5a10.5 10.5 0 0 0-3.3 20.5c.5.1.7-.2.7-.5v-1.9c-2.9.6-3.5-1.2-3.5-1.2-.5-1.2-1.2-1.5-1.2-1.5-.9-.6.1-.6.1-.6 1 .1 1.6 1.1 1.6 1.1.9 1.6 2.5 1.1 3.1.8.1-.7.4-1.1.7-1.4-2.3-.3-4.8-1.2-4.8-5.2 0-1.1.4-2.1 1.1-2.8-.1-.3-.5-1.4.1-2.8 0 0 .9-.3 2.9 1.1a10 10 0 0 1 5.2 0c2-1.4 2.9-1.1 2.9-1.1.6 1.4.2 2.5.1 2.8.7.7 1.1 1.7 1.1 2.8 0 4-2.5 4.9-4.8 5.2.4.3.7 1 .7 2v2.9c0 .3.2.6.7.5A10.5 10.5 0 0 0 12 1.5Z"/></svg>`;
}
