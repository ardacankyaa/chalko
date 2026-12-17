// Chrome through Playwright, an optional dependency. Every page gets the same request policy: the app's own origins pass, and
// styles, scripts, fonts, images and media from elsewhere load as they would in production; anything else is blocked, so the check
// never calls an outside API or leaves the app.
import { existsSync } from 'node:fs';
import { loadChromium, PLAYWRIGHT_MISSING } from './playwright.mjs';

// The install locations Playwright searches for its chrome channel.
const CHROME_SUFFIX = {
  linux: '/opt/google/chrome/chrome',
  darwin: '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  win32: '\\Google\\Chrome\\Application\\chrome.exe',
};
const PASSIVE = ['stylesheet', 'script', 'font', 'image', 'media'];

export function chromeExecutable({ env = process.env, platform = process.platform, exists = existsSync } = {}) {
  const suffix = CHROME_SUFFIX[platform];
  if (!suffix) return null;
  if (platform !== 'win32') return exists(suffix) ? suffix : null;
  const prefixes = [
    env.LOCALAPPDATA,
    env.PROGRAMFILES,
    env['PROGRAMFILES(X86)'],
    env.HOMEDRIVE && env.HOMEDRIVE + '\\Program Files',
    env.HOMEDRIVE && env.HOMEDRIVE + '\\Program Files (x86)',
  ].filter(Boolean);
  return prefixes.map(prefix => prefix.replace(/[\\/]+$/, '') + suffix).find(path => exists(path)) ?? null;
}

/** Null when the check can drive Chrome, else why not. */
export function browserUnavailable({
  env = process.env,
  platform = process.platform,
  exists = existsSync,
  load = loadChromium,
} = {}) {
  try {
    load({ env });
  } catch (error) {
    return error?.code === PLAYWRIGHT_MISSING ? error.message : 'Playwright could not be loaded: ' + error.message;
  }
  const channel = env.CHALKO_BROWSER_CHANNEL || 'chrome';
  if (channel === 'chrome' && !chromeExecutable({ env, platform, exists }))
    return 'Google Chrome is not installed where Playwright looks for it; install Chrome or set CHALKO_BROWSER_CHANNEL to another Playwright channel';
  return null;
}

export function launchBrowser({ env = process.env, load = loadChromium } = {}) {
  return load({ env }).launch({ headless: true, channel: env.CHALKO_BROWSER_CHANNEL || 'chrome' });
}

export const originOf = url => (URL.canParse(url) ? new URL(url).origin : null);

// A ws or wss socket belongs to an allowed origin when its http or https form does.
const socketOrigin = url => {
  if (!URL.canParse(url)) return null;
  const parsed = new URL(url);
  if (parsed.protocol !== 'ws:' && parsed.protocol !== 'wss:') return null;
  parsed.protocol = parsed.protocol === 'ws:' ? 'http:' : 'https:';
  return parsed.origin;
};

/** Whether a request may go out: the app's origins, or a passive GET (style, script, font, image, media) that is no navigation. */
export const requestAllowed = (allowedOrigins, request) =>
  allowedOrigins.has(originOf(request.url())) ||
  (request.method() === 'GET' && PASSIVE.includes(request.resourceType()) && !request.isNavigationRequest());

/**
 * A fresh, deterministic context: fixed viewport, scale 1, reduced motion, no service workers or downloads, en-US in UTC.
 * blocked collects the requests and sockets the policy stopped.
 */
export async function newContext(browser, { viewport, allowedOrigins, blocked = [] }) {
  const context = await browser.newContext({
    viewport: { width: viewport[0], height: viewport[1] },
    deviceScaleFactor: 1,
    reducedMotion: 'reduce',
    serviceWorkers: 'block',
    acceptDownloads: false,
    locale: 'en-US',
    timezoneId: 'UTC',
  });
  await context.routeWebSocket(
    () => true,
    socket => {
      if (allowedOrigins.has(socketOrigin(socket.url()))) return socket.connectToServer();
      if (blocked.length < 20) blocked.push('WebSocket ' + socket.url().slice(0, 120));
      return socket.close({ code: 1008, reason: 'Blocked by the Chalko UI check' });
    },
  );
  return context;
}
