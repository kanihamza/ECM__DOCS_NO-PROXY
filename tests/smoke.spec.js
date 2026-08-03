import { test, expect } from '@playwright/test';

/**
 * Smoke suite — "does each app boot, and does it stay booted".
 *
 * These assertions are deliberately shallow but unforgiving. The runtime once shipped
 * with 12 config modules missing: it hung on its boot spinner with no thrown error and
 * no console exception, because static module resolution fails before core/boot.js can
 * run its try/catch. `__DGO_BOOTED__` and the "no 4xx" assertion are what catch that.
 */

/** Hosts we do not control; their failure must not redden the suite. */
const EXTERNAL = [/fonts\.googleapis\.com/, /fonts\.gstatic\.com/, /cdn\.tailwindcss\.com/, /unpkg\.com/];

/** Optional, git-ignored, expected to 404 on a clean checkout. */
const OPTIONAL_404 = [
  /\/config\/config\.local\.js$/,
  /\/ECM_ActivityHub_Portal\/config\.local\.js$/,
  /\/document-portal\/config\.local\.js$/,
  /\/newack\/config\.local\.js$/,
];

const isExternal = url => EXTERNAL.some(re => re.test(url));
const isOptional = url => OPTIONAL_404.some(re => re.test(url));

/**
 * Refuse every third-party request for the duration of a test.
 *
 * Whether unpkg answers today is not a fact about this repository, and a page that waits on
 * it never reaches `networkidle` — the run then fails with a timeout that says nothing about
 * the code. Blocking makes the result depend only on the tree, and it doubles as a real
 * assertion: the app must render without its CDN, since the CDN is exactly what a restricted
 * government network will drop.
 */
async function blockExternal(page) {
  await page.route('**/*', route => {
    const url = route.request().url();
    if (url.startsWith('http://localhost') || url.startsWith('http://127.0.0.1')) return route.continue();
    return route.abort();
  });
}

/** Collect page errors, console errors and same-origin 4xx/5xx for a page. */
function watch(page) {
  const pageErrors = [];
  const consoleErrors = [];
  const badResponses = [];
  page.on('pageerror', e => pageErrors.push(String(e.message)));
  page.on('console', m => {
    if (m.type() !== 'error') return;
    const text = m.text();
    if (isExternal(text) || isOptional(text)) return;
    // Chromium logs a bare "Failed to load resource: …" with no URL attached, so it cannot
    // be attributed here. Subresource failures are asserted precisely — with URL and status
    // — by the response handler below, so drop the unattributable duplicate rather than
    // loosening that check. Genuine console.error() calls from app code still land here.
    if (/^Failed to load resource:/.test(text)) return;
    consoleErrors.push(text);
  });
  page.on('response', r => {
    const url = r.url();
    if (r.status() < 400) return;
    if (isExternal(url) || isOptional(url)) return;
    if (!url.startsWith('http://localhost') && !url.startsWith('http://127.0.0.1')) return;
    badResponses.push(`${r.status()} ${new URL(url).pathname}`);
  });
  return { pageErrors, consoleErrors, badResponses };
}

test.describe('DGO R11.6 root runtime', () => {
  test('boots, mounts the shell and loads every same-origin asset', async ({ page }) => {
    const w = watch(page);

    const response = await page.goto('/index.html?skipWelcome=1', { waitUntil: 'networkidle' });
    expect(response?.status()).toBe(200);

    // The boot flag is the real gate: it is only set after the module graph resolved,
    // the router registered every module and the shell replaced the spinner.
    await expect.poll(() => page.evaluate(() => window.__DGO_BOOTED__ === true), {
      timeout: 15_000,
      message: 'runtime never set window.__DGO_BOOTED__ — the module graph likely failed to resolve',
    }).toBe(true);

    await expect(page.locator('dgo-shell')).toHaveCount(1);
    await expect(page.locator('#app .boot')).toHaveCount(0); // spinner replaced
    await expect(page.locator('#app .fatal')).toHaveCount(0); // watchdog did not fire

    expect(w.badResponses, 'same-origin 4xx/5xx').toEqual([]);
    expect(w.pageErrors, 'uncaught page errors').toEqual([]);
    expect(w.consoleErrors, 'console errors').toEqual([]);
  });

  test('exposes the accessibility entry points', async ({ page }) => {
    await page.goto('/index.html?skipWelcome=1', { waitUntil: 'networkidle' });
    await expect(page.locator('a.skip[href="#main"]')).toHaveCount(1);
    expect(await page.evaluate(() => document.documentElement.lang)).toBe('en');
    await expect.poll(() => page.evaluate(() => !!document.querySelector('#main'))).toBe(true);
  });

  test('every declared route mounts without error', async ({ page }) => {
    const w = watch(page);
    await page.goto('/index.html?skipWelcome=1', { waitUntil: 'networkidle' });
    await expect.poll(() => page.evaluate(() => window.__DGO_BOOTED__ === true), { timeout: 15_000 }).toBe(true);

    const routes = await page.evaluate(async () => {
      const m = await import('./config/routes.config.js');
      return m.Routes.map(r => r.path);
    });
    expect(routes.length).toBeGreaterThan(0);

    const failures = [];
    for (const route of routes) {
      await page.evaluate(r => { location.hash = '#/' + r; }, route);
      await expect
        .poll(() => page.evaluate(() => !!document.querySelector('[data-outlet] .route-stage')), { timeout: 8_000 })
        .toBe(true);
      const denied = await page.evaluate(() =>
        /Workspace not found|Module failed/.test(document.querySelector('[data-outlet]')?.textContent || '')
      );
      if (denied) failures.push(route);
    }
    expect(failures, 'routes that failed to mount').toEqual([]);
    expect(w.pageErrors, 'uncaught page errors while routing').toEqual([]);
  });

  // Regression guard for the stale data-theme mirrors that made dark mode unreadable
  // and left the high-contrast theme inert.
  test('themes actually repaint the page surfaces', async ({ page }) => {
    await page.goto('/index.html?skipWelcome=1', { waitUntil: 'networkidle' });
    await expect.poll(() => page.evaluate(() => window.__DGO_BOOTED__ === true), { timeout: 15_000 }).toBe(true);

    const sample = async theme =>
      page.evaluate(t => {
        document.documentElement.dataset.theme = t;
        const b = getComputedStyle(document.body);
        return { bg: b.backgroundColor, fg: b.color };
      }, theme);

    const light = await sample('light');
    const dark = await sample('dark');
    const hc = await sample('hc');

    expect(dark.bg, 'dark theme must not reuse the light background').not.toBe(light.bg);
    expect(dark.fg, 'dark theme must not reuse the light foreground').not.toBe(light.fg);
    expect(hc.fg, 'high-contrast theme must not reuse the light foreground').not.toBe(light.fg);

    // The attributes belong on <html> only; mirrors on body/shell shadow inherited tokens.
    const mirrors = await page.evaluate(() => ({
      body: document.body.getAttribute('data-theme'),
      shell: document.querySelector('dgo-shell')?.getAttribute('data-theme') ?? null,
    }));
    expect(mirrors.body, 'data-theme must not be mirrored onto <body>').toBeNull();
    expect(mirrors.shell, 'data-theme must not be mirrored onto <dgo-shell>').toBeNull();
  });

  test('?skipWelcome=1 reaches the shell without the welcome overlay', async ({ page }) => {
    await page.goto('/index.html?skipWelcome=1', { waitUntil: 'networkidle' });
    await expect.poll(() => page.evaluate(() => window.__DGO_BOOTED__ === true), { timeout: 15_000 }).toBe(true);
    await expect(page.locator('.dgo-welcome')).toHaveCount(0);
  });
});

/**
 * ECM Activity Hub Portal.
 *
 * AUDIT F-015. This suite was ONE test: load index.html, assert no 4xx. The portal has 19
 * pages, 13 services and two routers, none of which were exercised — and that is why F-006
 * (the route guard that returned true unconditionally) survived a green build. A test that
 * only proves the front door opens cannot see anything behind it.
 */
test.describe('ECM Activity Hub Portal', () => {
  // The portal loads Tailwind and Lucide from a CDN. See blockExternal().
  test.beforeEach(async ({ page }) => { await blockExternal(page); });

  const boot = async page => {
    await page.goto('/ECM_ActivityHub_Portal/index.html', { waitUntil: 'domcontentloaded' });
    // main.js awaits initBootstrap() before the first full render; #app carrying a <main>
    // is the observable signal that the module graph resolved and the first paint landed.
    await expect.poll(() => page.evaluate(() => !!document.querySelector('#app main')), {
      timeout: 15_000,
      message: 'portal never rendered — the module graph likely failed to resolve',
    }).toBe(true);
  };

  test('loads and mounts without same-origin failures', async ({ page }) => {
    const w = watch(page);
    const response = await page.goto('/ECM_ActivityHub_Portal/index.html', { waitUntil: 'domcontentloaded' });
    expect(response?.status()).toBe(200);
    await expect.poll(() => page.evaluate(() => !!document.querySelector('#app main')), { timeout: 15_000 }).toBe(true);
    expect(w.badResponses, 'same-origin 4xx/5xx').toEqual([]);
    expect(w.pageErrors, 'uncaught page errors').toEqual([]);
  });

  test('every declared route renders a view, not the not-found fallback', async ({ page }) => {
    const w = watch(page);
    await boot(page);

    const routes = await page.evaluate(async () => {
      const m = await import('./js/core/router.js');
      return m.ROUTES;
    });
    expect(routes.length).toBeGreaterThan(0);

    // The default Officer identity cannot open these; they are asserted separately below.
    const restricted = await page.evaluate(async () => {
      const m = await import('./js/core/router.js');
      return Object.keys(m.ROUTE_ROLES);
    });

    const notFound = [];
    for (const route of routes) {
      if (restricted.includes(route)) continue;
      await page.evaluate(r => { location.hash = '#' + r; }, route);
      await expect.poll(() => page.evaluate(() => !!document.querySelector('#app main')), { timeout: 8_000 }).toBe(true);
      const text = await page.evaluate(() => document.querySelector('#app main')?.textContent || '');
      if (/Page not found/i.test(text)) notFound.push(route);
    }
    expect(notFound, 'routes falling through to the not-found view').toEqual([]);
    expect(w.pageErrors, 'uncaught page errors while routing').toEqual([]);
  });

  /**
   * AUDIT F-006. canOpen() used to `return true` before consulting ROUTE_ROLES whenever auth
   * was inert — which is the shipped default — so /admin, /audit and /directory opened for
   * anyone. The bug was invisible: the guard existed, was imported, and was called.
   * These assert the predicate itself in both postures, because a guard that is only correct
   * in a posture nobody runs is not a guard.
   */
  test('canOpen() enforces ROUTE_ROLES for the default identity', async ({ page }) => {
    await boot(page);
    const result = await page.evaluate(async () => {
      const { canOpen, ROUTE_ROLES } = await import('./js/core/router.js');
      const { Store } = await import('./js/core/store.js');
      return {
        role: Store.auth.user.role,
        unrestricted: canOpen('/dashboard'),
        restricted: Object.keys(ROUTE_ROLES).map(r => [r, canOpen(r)]),
      };
    });
    expect(result.role, 'default demo identity').toBe('Officer');
    expect(result.unrestricted, '/dashboard is unrestricted').toBe(true);
    for (const [route, allowed] of result.restricted) {
      expect(allowed, `${route} must be refused for Officer`).toBe(false);
    }
  });

  test('canOpen() admits a role that ROUTE_ROLES names', async ({ page }) => {
    await boot(page);
    const allowed = await page.evaluate(async () => {
      const { canOpen, ROUTE_ROLES } = await import('./js/core/router.js');
      const { Store } = await import('./js/core/store.js');
      const out = {};
      for (const [route, roles] of Object.entries(ROUTE_ROLES)) {
        Store.auth.user.role = roles[0];          // a role the table explicitly permits
        out[route] = canOpen(route);
      }
      Store.auth.user.role = 'Officer';
      return out;
    });
    for (const [route, ok] of Object.entries(allowed)) {
      expect(ok, `${route} must open for a permitted role`).toBe(true);
    }
  });

  test('a restricted route the identity cannot open renders the denial, not the view', async ({ page }) => {
    await boot(page);
    await page.evaluate(() => { location.hash = '#/admin'; });
    await expect.poll(() => page.evaluate(() => !!document.querySelector('#app main')), { timeout: 8_000 }).toBe(true);
    const shown = await page.evaluate(() => ({
      route: window.location.hash,
      text: document.querySelector('#app main')?.textContent || '',
    }));
    // startRouter() sets /denied rather than leaving a blank pane.
    expect(shown.text, '/admin must not render the admin view for an Officer').not.toMatch(/User Administration/i);
  });

  test('the page declares a Content-Security-Policy and a referrer policy', async ({ page }) => {
    await page.goto('/ECM_ActivityHub_Portal/index.html', { waitUntil: 'domcontentloaded' });
    const meta = await page.evaluate(() => ({
      csp: document.querySelector('meta[http-equiv="Content-Security-Policy"]')?.content || '',
      ref: document.querySelector('meta[name="referrer"]')?.content || '',
    }));
    expect(meta.csp, 'CSP present').toContain("default-src 'self'");
    expect(meta.csp, 'plugin content blocked').toContain("object-src 'none'");
    // Third-party script origins must be named, not wildcarded — the portal loads a CDN.
    expect(meta.csp, 'script origins are explicit').toMatch(/script-src[^;]*https:\/\//);
    expect(meta.ref, 'referrer policy').toBe('strict-origin-when-cross-origin');
  });

  // A floating tag re-resolves on every load, so the bytes executing in the browser can
  // change without a commit. Pinning is the control; this asserts it stays pinned.
  test('third-party scripts are pinned to a version', async ({ page }) => {
    await page.goto('/ECM_ActivityHub_Portal/index.html', { waitUntil: 'domcontentloaded' });
    const floating = await page.evaluate(() =>
      [...document.querySelectorAll('script[src]')]
        .map(s => s.getAttribute('src'))
        .filter(s => /^https?:\/\//.test(s) && /@latest|@next|\/latest\//.test(s))
    );
    expect(floating, 'third-party scripts pinned to a version').toEqual([]);
  });
});

/**
 * newack — the acknowledgement flow.
 *
 * AUDIT F-016. No test referenced this tree at all, yet `npm start` serves it: three pages
 * reachable by anyone who can reach the runtime, carrying a live SAS signature until this
 * sweep moved it out. Zero coverage on a served surface is the combination that lets a
 * credential ship.
 */
test.describe('newack acknowledgement flow', () => {
  const PAGES = ['index.html', 'ack.html', 'email.html'];

  for (const page_ of PAGES) {
    test(`${page_} loads without same-origin failures`, async ({ page }) => {
      const w = watch(page);
      const response = await page.goto(`/newack/${page_}`, { waitUntil: 'networkidle' });
      expect(response?.status()).toBe(200);
      expect(w.badResponses, 'same-origin 4xx/5xx').toEqual([]);
      expect(w.pageErrors, 'uncaught page errors').toEqual([]);
      expect(w.consoleErrors, 'console errors').toEqual([]);
    });
  }

  test('every page carries a Content-Security-Policy and a referrer policy', async ({ page }) => {
    for (const page_ of PAGES) {
      await page.goto(`/newack/${page_}`, { waitUntil: 'domcontentloaded' });
      const meta = await page.evaluate(() => ({
        csp: document.querySelector('meta[http-equiv="Content-Security-Policy"]')?.content || '',
        ref: document.querySelector('meta[name="referrer"]')?.content || '',
      }));
      expect(meta.csp, `${page_} CSP`).toContain("default-src 'self'");
      expect(meta.csp, `${page_} blocks plugin content`).toContain("object-src 'none'");
      expect(meta.ref, `${page_} referrer policy`).toBe('strict-origin-when-cross-origin');
    }
  });

  // The signature that was committed here is the reason this suite exists.
  test('serves no Power Automate SAS signature to an anonymous visitor', async ({ page }) => {
    const leaks = [];
    page.on('response', async r => {
      if (!r.url().includes('/newack/')) return;
      const type = r.headers()['content-type'] || '';
      if (!/javascript|html|json/.test(type)) return;
      const body = await r.text().catch(() => '');
      if (/sig=[A-Za-z0-9_-]{20,}/.test(body)) leaks.push(new URL(r.url()).pathname);
    });
    for (const page_ of PAGES) await page.goto(`/newack/${page_}`, { waitUntil: 'networkidle' });
    expect(leaks, 'assets leaking a SAS signature').toEqual([]);
  });

  // Task ids and titles come from the API and are interpolated into innerHTML. Every one of
  // those sinks is escaped through ackEsc(); this proves the helper is actually wired in.
  test('renders API-supplied text as text, not as markup', async ({ page }) => {
    await page.goto('/newack/index.html', { waitUntil: 'networkidle' });
    const escaped = await page.evaluate(() => {
      const f = window.ackEsc;
      if (typeof f !== 'function') return null;
      return f('<img src=x onerror=alert(1)>"\'&');
    });
    expect(escaped, 'ackEsc is exposed for the render path').not.toBeNull();
    expect(escaped).not.toContain('<img');
    expect(escaped).toContain('&lt;img');
    expect(escaped).toContain('&quot;');
    expect(escaped).toContain('&#39;');
    expect(escaped).toContain('&amp;');
  });

  // config.js must hold no endpoint of its own — they come from a git-ignored config.local.js.
  test('ships no endpoint in the committed config', async ({ page }) => {
    await page.goto('/newack/index.html', { waitUntil: 'networkidle' });
    const cfg = await page.evaluate(() => window.NITDA_CONFIG || null);
    expect(cfg, 'runtime config object present').not.toBeNull();
    for (const key of ['API_GET', 'API_CREATE', 'API_ACK']) {
      expect(cfg[key], `${key} is empty in the committed default`).toBe('');
    }
  });
});


/**
 * document-portal — the citizen-facing surface.
 *
 * This suite previously covered the root runtime and the Activity Hub and NOTHING ELSE,
 * so the portal that accepts public document submissions had zero automated coverage:
 * every page, the submission flow, the tracking flow and the operations console could
 * break — or ship a credential — without a single test going red.
 *
 * The security assertions here are regression guards, not style checks. Each one
 * corresponds to a defect that was actually present in the tree.
 */
test.describe('NITDA document portal', () => {
  const PAGES = ['index.html', 'submit.html', 'track.html', 'support.html', 'admin.html', '404.html'];

  for (const page_ of PAGES) {
    test(`${page_} loads and mounts without same-origin failures`, async ({ page }) => {
      const w = watch(page);
      const response = await page.goto(`/document-portal/${page_}`, { waitUntil: 'networkidle' });
      expect(response?.status()).toBe(200);
      // PF.shell() removes #nojs on DOMContentLoaded; its absence proves the runtime ran.
      await expect(page.locator('#nojs')).toHaveCount(0);
      // Sectioning contract: one main landmark and one skip link on EVERY page. 404.html
      // was the page that had neither, which is exactly why this is asserted per page.
      await expect(page.locator('#main')).toHaveCount(1);
      await expect(page.locator('a.pf-skip[href="#main"]')).toHaveCount(1);
      expect(w.badResponses, 'same-origin 4xx/5xx').toEqual([]);
      expect(w.pageErrors, 'uncaught page errors').toEqual([]);
      expect(w.consoleErrors, 'console errors').toEqual([]);
    });
  }

  // A SAS signature is a bearer credential. Three of them were served in plaintext from
  // js/data.js to every anonymous visitor; they now come from a git-ignored config.
  test('serves no Power Automate SAS signature to an anonymous visitor', async ({ page }) => {
    const leaks = [];
    page.on('response', async r => {
      if (!r.url().includes('/document-portal/')) return;
      const type = r.headers()['content-type'] || '';
      if (!/javascript|html|json/.test(type)) return;
      const body = await r.text().catch(() => '');
      if (/sig=[A-Za-z0-9_-]{20,}/.test(body)) leaks.push(new URL(r.url()).pathname);
    });
    await page.goto('/document-portal/index.html', { waitUntil: 'networkidle' });
    await page.goto('/document-portal/admin.html', { waitUntil: 'networkidle' });
    expect(leaks, 'assets leaking a SAS signature').toEqual([]);
  });

  // The console gate is not an authentication boundary and must not publish credentials
  // or imply that it enforces anything.
  test('operations console ships no credential and states what it is', async ({ page }) => {
    await page.goto('/document-portal/admin.html', { waitUntil: 'networkidle' });
    const staff = await page.evaluate(() => (window.PF?.STAFF || []).map(s => s.pass ?? null));
    expect(staff.length, 'console roles are defined').toBeGreaterThan(0);
    expect(staff.every(p => p === null || p === undefined), 'no password in shipped source').toBe(true);
    await expect(page.locator('#gateNotice')).toBeVisible();
    await expect(page.locator('#signIn')).toBeHidden();
  });

  test('every page carries a Content-Security-Policy and a referrer policy', async ({ page }) => {
    for (const page_ of PAGES) {
      await page.goto(`/document-portal/${page_}`, { waitUntil: 'domcontentloaded' });
      const meta = await page.evaluate(() => ({
        csp: document.querySelector('meta[http-equiv="Content-Security-Policy"]')?.content || '',
        ref: document.querySelector('meta[name="referrer"]')?.content || '',
      }));
      expect(meta.csp, `${page_} CSP`).toContain("default-src 'self'");
      expect(meta.csp, `${page_} blocks plugin content`).toContain("object-src 'none'");
      expect(meta.ref, `${page_} referrer policy`).toBe('strict-origin-when-cross-origin');
    }
  });

  test('a submission can be tracked end to end', async ({ page }) => {
    await page.goto('/document-portal/track.html', { waitUntil: 'networkidle' });
    // The seeded registry installs on first read; a seeded id must resolve.
    const seeded = await page.evaluate(() => {
      const all = window.PF.store.all();
      return all.length ? { id: all[0].id, email: all[0].email } : null;
    });
    expect(seeded, 'seeded records installed').not.toBeNull();
    await page.fill('#trackId', seeded.id);
    await page.fill('#trackEmail', seeded.email);
    await page.click('#lookup button[type="submit"]');
    await expect(page.locator('#trackOut')).toContainText(seeded.id, { timeout: 10_000 });
  });
});
