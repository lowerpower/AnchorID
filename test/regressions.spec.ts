import { env, SELF, fetchMock } from 'cloudflare:test';
import { describe, it, expect, beforeEach, afterEach, beforeAll, afterAll } from 'vitest';
import {
  createTestRequest,
  clearAllTestData,
  createMockProfile,
  createLoginSession,
  withAdminAuth,
  withAdminSession,
  withAdminSessionAndCsrf,
  getKVJson,
  setKV,
} from './helpers';

import { canonicalizeUrl, buildProfile } from '../src/domain/profile';
import { validateProfileUrl, parseGitHubProfile, stripQueryAndFragment, profilePageHasUuidMarker, urlReflectsProofUuid, parseXProfile, claimIdForX, buildXProof, extractXProofCandidates, xCandidatesProveClaim } from '../src/claims/verify';
import { claimsKey, upsertClaim } from '../src/claims/store';
import { xClaimOptionHtml } from '../src/claims/handlers';
import { clampKvTtl, kvTtlFromEnv, intFromEnv } from '../src/env';
import { emailIndexHash, legacyEmailHash, lookupEmailUuid, emailPointerKey, deletedTombstoneKey } from '../src/email-index';
import { STATIC_PAGE_SCRIPT_HASH } from '../src/http';

import aboutHtml from '../src/content/about.html';
import guideHtml from '../src/content/guide.html';
import faqHtml from '../src/content/faq.html';
import privacyHtml from '../src/content/privacy.html';
import proofsHtml from '../src/content/proofs.html';
import proofsWebsiteHtml from '../src/content/proofs-website.html';
import proofsDnsHtml from '../src/content/proofs-dns.html';
import proofsGithubHtml from '../src/content/proofs-github.html';
import proofsSocialHtml from '../src/content/proofs-social.html';
import proofsXHtml from '../src/content/proofs-x.html';

const STATIC_PAGES: Record<string, string> = {
  about: aboutHtml,
  guide: guideHtml,
  faq: faqHtml,
  privacy: privacyHtml,
  proofs: proofsHtml,
  'proofs-website': proofsWebsiteHtml,
  'proofs-dns': proofsDnsHtml,
  'proofs-github': proofsGithubHtml,
  'proofs-social': proofsSocialHtml,
  'proofs-x': proofsXHtml,
};

/**
 * Regression tests for the security audit fixes.
 *
 * Each block names the flaw it locks down so a future refactor that reopens it
 * fails loudly rather than silently republishing bad data.
 */

// ------------------------------------------------------------------
// P1.3 — canonicalizeUrl scheme allow-list
// ------------------------------------------------------------------
describe('canonicalizeUrl scheme handling', () => {
  it('rejects non-http(s) schemes', () => {
    // `u.protocol = "https:"` is a no-op for non-special schemes, so these
    // used to pass through untouched and land in published JSON-LD.
    expect(canonicalizeUrl('javascript:alert(1)')).toBeNull();
    expect(canonicalizeUrl('data:text/html,<script>alert(1)</script>')).toBeNull();
    expect(canonicalizeUrl('vbscript:msgbox(1)')).toBeNull();
    expect(canonicalizeUrl('file:///etc/passwd')).toBeNull();
    expect(canonicalizeUrl('blob:https://example.com/abc')).toBeNull();
  });

  it('rejects other special schemes rather than silently rewriting them', () => {
    // ftp://example.com/x used to become https://example.com/x — a different
    // identity than the one asserted.
    expect(canonicalizeUrl('ftp://example.com/x')).toBeNull();
  });

  it('upgrades http to https', () => {
    expect(canonicalizeUrl('http://example.com/about')).toBe('https://example.com/about');
  });

  it('strips embedded credentials', () => {
    const out = canonicalizeUrl('https://user:pass@example.com/');
    expect(out).toBe('https://example.com');
    expect(out).not.toContain('user');
    expect(out).not.toContain('pass');
  });

  it('still canonicalizes ordinary URLs', () => {
    expect(canonicalizeUrl('https://EXAMPLE.com/path/#frag')).toBe('https://example.com/path');
  });
});

describe('published profile rejects dangerous URLs end-to-end', () => {
  beforeEach(async () => { await clearAllTestData(); });
  afterEach(async () => { await clearAllTestData(); });

  it('does not publish a javascript: sameAs via /update', async () => {
    const uuid = crypto.randomUUID();
    await createMockProfile({ uuid, name: 'Test' });
    const token = await createLoginSession(uuid);
    const csrf = 'regression-csrf-token';

    const res = await SELF.fetch(createTestRequest('https://anchorid.net/update', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Cookie': `anchor_csrf=${csrf}`,
      },
      body: JSON.stringify({
        token,
        _csrf: csrf,
        patch: { sameAs: ['javascript:alert(1)', 'https://good.example.com'] },
      }),
      ip: '198.51.100.10',
    }));

    expect(res.status).toBe(200);

    const resolved = await SELF.fetch(
      createTestRequest(`https://anchorid.net/resolve/${uuid}`, { ip: '198.51.100.11' })
    );
    const text = await resolved.text();
    expect(text).not.toContain('javascript:');
    expect(text).toContain('https://good.example.com');
  });
});

// ------------------------------------------------------------------
// P2.2 — self-links must not reach the published sameAs
// ------------------------------------------------------------------
describe('sameAs self-link filtering', () => {
  it('drops anchorid.net links from the published (effective) sameAs', () => {
    const uuid = '11111111-1111-4111-8111-111111111111';
    const other = '22222222-2222-4222-8222-222222222222';

    const { effectiveSameAs } = buildProfile(
      uuid,
      null,
      { sameAs: [`https://anchorid.net/resolve/${other}`, 'https://example.com'] },
      [`https://anchorid.net/resolve/${other}`]
    );

    // Claiming another AnchorID as "the same entity" is exactly the identity
    // confusion the filter exists to prevent.
    expect(effectiveSameAs).not.toContain(`https://anchorid.net/resolve/${other}`);
    expect(effectiveSameAs).toContain('https://example.com');
  });
});

// ------------------------------------------------------------------
// P3 — dateModified must advance on a real edit, and only then
// ------------------------------------------------------------------
describe('dateModified timestamp policy', () => {
  const uuid = '33333333-3333-4333-8333-333333333333';

  it('advances dateModified when a field actually changes', () => {
    const stored = buildProfile(uuid, null, { name: 'Original' }).profile as any;
    stored.dateModified = '2020-01-01T00:00:00.000Z';
    stored.dateCreated = '2020-01-01T00:00:00.000Z';

    const { profile, changed } = buildProfile(uuid, stored, { name: 'Changed' });

    expect(changed).toBe(true);
    expect((profile as any).dateModified).not.toBe('2020-01-01T00:00:00.000Z');
    // dateCreated is immutable
    expect((profile as any).dateCreated).toBe('2020-01-01T00:00:00.000Z');
  });

  it('leaves dateModified alone on a no-op save, including private metadata', () => {
    const base = buildProfile(uuid, null, { name: 'Stable' }).profile as any;
    base.dateModified = '2020-01-01T00:00:00.000Z';
    base.dateCreated = '2020-01-01T00:00:00.000Z';
    // Private fields live on the stored record but never on the canonical
    // candidate; if they aren't excluded from the diff every save looks changed.
    base._emailHash = 'abc123';
    base._backupTokenHash = 'def456';
    base._emailVerified = true;

    const { profile, changed } = buildProfile(uuid, base, { name: 'Stable' });

    expect(changed).toBe(false);
    expect((profile as any).dateModified).toBe('2020-01-01T00:00:00.000Z');
  });
});

// ------------------------------------------------------------------
// P2.1 — SSRF guard
// ------------------------------------------------------------------
describe('validateProfileUrl SSRF guard', () => {
  const blocked = [
    'https://localhost/x',
    'https://127.0.0.1/x',
    'https://127.0.0.2/x',
    'https://10.0.0.5/x',
    'https://192.168.1.1/x',
    'https://172.16.0.1/x',
    'https://172.31.255.255/x',
    'https://169.254.169.254/latest/meta-data/',
    'https://metadata.google.internal/computeMetadata/v1/',
    'https://100.64.0.1/x',          // CGNAT
    'https://192.0.0.1/x',           // protocol assignments
    'https://198.18.0.1/x',          // benchmarking
    'https://0.0.0.0/x',
    'https://[::1]/x',               // IPv6 loopback
    'https://[::ffff:127.0.0.1]/x',  // IPv4-mapped loopback
    'https://[fd00::1]/x',           // unique local
    'https://[fe80::1]/x',           // link-local
    'https://jenkins.internal/x',
    'https://printer.local/x',
    'https://intranet/x',            // bare hostname
    'https://2130706433/x',          // decimal-encoded 127.0.0.1
    'https://0177.0.0.1/x',          // octal-encoded 127.0.0.1
    'http://example.com/x',          // must be https

    // Trailing-dot (fully-qualified) forms. url.hostname keeps the root label
    // for named hosts, so these slipped past the suffix denylist and the
    // exact-match checks while resolving to the same host.
    'https://localhost./x',
    'https://metadata.google.internal./x',
    'https://jenkins.internal./x',
    'https://printer.local./x',
    'https://intranet./x',
    'https://127.0.0.1./x',
    'https://169.254.169.254./x',
    'https://10.0.0.1../x',
  ];

  for (const url of blocked) {
    it(`blocks ${url}`, () => {
      expect(validateProfileUrl(url).ok).toBe(false);
    });
  }

  it('allows an ordinary public https URL', () => {
    expect(validateProfileUrl('https://noauthority.social/@mycal').ok).toBe(true);
  });
});

// ------------------------------------------------------------------
// P1.4 — GitHub proof must be tied to github.com
// ------------------------------------------------------------------
describe('GitHub claim host validation', () => {
  it('rejects a profile URL on a non-github host', () => {
    // The proof is fetched from raw.githubusercontent.com/<name>/..., so
    // accepting any host published a verified sameAs for a domain the
    // claimant does not control.
    expect(parseGitHubProfile('https://bank.example.com/attacker')).toBeNull();
  });

  it('rejects deep links and invalid usernames', () => {
    expect(parseGitHubProfile('https://github.com/user/repo')).toBeNull();
    expect(parseGitHubProfile('https://github.com/')).toBeNull();
    expect(parseGitHubProfile('https://github.com/-bad-')).toBeNull();
  });

  it('accepts a real profile URL and canonicalizes it', () => {
    expect(parseGitHubProfile('https://github.com/LowerPower')).toEqual({
      user: 'lowerpower',
      canonicalUrl: 'https://github.com/lowerpower',
    });
    expect(parseGitHubProfile('https://www.github.com/lowerpower')?.canonicalUrl)
      .toBe('https://github.com/lowerpower');
  });

  it('returns 400 for a github claim on another host', async () => {
    await clearAllTestData();
    const uuid = crypto.randomUUID();
    await createMockProfile({ uuid });

    const res = await SELF.fetch(createTestRequest('https://anchorid.net/claim', {
      method: 'POST',
      headers: withAdminAuth(env, { 'Content-Type': 'application/json' }),
      body: JSON.stringify({ uuid, type: 'github', url: 'https://bank.example.com/someuser' }),
      ip: '198.51.100.20',
    }));

    expect(res.status).toBe(400);
    await clearAllTestData();
  });
});

// ------------------------------------------------------------------
// P1.5 — public profile proof scope
// ------------------------------------------------------------------
describe('public profile proof URL scope', () => {
  it('strips query and fragment', () => {
    // A retained query let any site that reflects a parameter "prove" a claim.
    expect(stripQueryAndFragment('https://victim.example/search?q=https://anchorid.net/resolve/x'))
      .toBe('https://victim.example/search');
    expect(stripQueryAndFragment('https://example.com/@me#bio')).toBe('https://example.com/@me');
  });

  it('stores the stripped URL on the claim', async () => {
    await clearAllTestData();
    const uuid = crypto.randomUUID();
    await createMockProfile({ uuid });

    const res = await SELF.fetch(createTestRequest('https://anchorid.net/claim', {
      method: 'POST',
      headers: withAdminAuth(env, { 'Content-Type': 'application/json' }),
      body: JSON.stringify({
        uuid,
        type: 'public',
        url: `https://example.com/search?q=https://anchorid.net/resolve/${uuid}`,
      }),
      ip: '198.51.100.21',
    }));

    expect(res.ok).toBe(true);

    const claims = await getKVJson(`claims:${uuid}`);
    expect(claims[0].proof.url).toBe('https://example.com/search');
    expect(claims[0].proof.url).not.toContain('?');
    await clearAllTestData();
  });
});

describe('public profile proof UUID markers', () => {
  const uuid = '4ff7ed97-b78f-4ae6-9011-5af714ee241c';
  const mustContain = `https://anchorid.net/resolve/${uuid}`;

  it('accepts the documented short URL, with or without scheme', () => {
    // /privacy, /proofs and /proofs-social all document anchorid.net/<uuid>
    // as an accepted proof form — tightening the bare-UUID match must not
    // break it.
    expect(profilePageHasUuidMarker(mustContain, `bio: https://anchorid.net/${uuid}`)).toBe(true);
    expect(profilePageHasUuidMarker(mustContain, `bio: anchorid.net/${uuid}`)).toBe(true);
    expect(profilePageHasUuidMarker(mustContain, `AnchorID.net/${uuid.toUpperCase()}`)).toBe(true);
  });

  it('accepts the deliberate marker forms', () => {
    expect(profilePageHasUuidMarker(mustContain, `urn:uuid:${uuid}`)).toBe(true);
    expect(profilePageHasUuidMarker(mustContain, `anchorid=${uuid}`)).toBe(true);
    expect(profilePageHasUuidMarker(mustContain, `anchorid:${uuid}`)).toBe(true);
    // The documented forum-signature format has a space after the colon.
    expect(profilePageHasUuidMarker(mustContain, `AnchorID: ${uuid}`)).toBe(true);
  });

  it('accepts the compact aid: form', () => {
    expect(profilePageHasUuidMarker(mustContain, `aid:${uuid}`)).toBe(true);
    expect(profilePageHasUuidMarker(mustContain, `bio text Aid: ${uuid} more text`)).toBe(true);
    // "aid" embedded in another word is not a marker.
    expect(profilePageHasUuidMarker(mustContain, `paid:${uuid}`)).toBe(false);
    expect(profilePageHasUuidMarker(mustContain, `said:${uuid}`)).toBe(false);
  });

  it('still rejects a bare UUID with no marker', () => {
    // A page merely mentioning the UUID (a comment, a paste, a log line) is
    // not a claim of ownership.
    expect(profilePageHasUuidMarker(mustContain, `random mention of ${uuid} in text`)).toBe(false);
    expect(profilePageHasUuidMarker(mustContain, 'no uuid here at all')).toBe(false);
  });

  it('rejects a proof URL that itself carries the marker', () => {
    // An echo service reflecting its request path would "contain" any marker
    // we put in the URL, so the marker must come from page content instead.
    expect(urlReflectsProofUuid(`https://echo.example/anything/anchorid.net/${uuid}`, mustContain)).toBe(true);
    expect(urlReflectsProofUuid(`https://echo.example/x/https://anchorid.net/resolve/${uuid}`, mustContain)).toBe(true);
    // Percent-encoded UUID in the path must not slip through.
    expect(urlReflectsProofUuid(`https://echo.example/%34ff7ed97-b78f-4ae6-9011-5af714ee241c`, mustContain)).toBe(true);
    // An ordinary profile URL is unaffected.
    expect(urlReflectsProofUuid('https://noauthority.social/@mycal', mustContain)).toBe(false);
  });
});

// ------------------------------------------------------------------
// P2.4 — malformed JSON must be a 400, not an unhandled throw
// ------------------------------------------------------------------
describe('malformed JSON handling on claim routes', () => {
  beforeEach(async () => { await clearAllTestData(); });
  afterEach(async () => { await clearAllTestData(); });

  for (const path of ['/claim', '/claim/verify', '/claim/delete']) {
    it(`returns 4xx (not 500) for malformed JSON on ${path}`, async () => {
      const res = await SELF.fetch(createTestRequest(`https://anchorid.net${path}`, {
        method: 'POST',
        headers: withAdminAuth(env, { 'Content-Type': 'application/json' }),
        body: 'not valid json {',
        ip: '198.51.100.30',
      }));

      expect(res.status).toBeGreaterThanOrEqual(400);
      expect(res.status).toBeLessThan(500);
    });
  }
});

// ------------------------------------------------------------------
// P3 — UUID case must not split the claims key space
// ------------------------------------------------------------------
describe('claims key normalization', () => {
  it('lowercases the KV key', () => {
    expect(claimsKey('ABCD-EF')).toBe('claims:abcd-ef');
  });

  it('a claim posted with an uppercase UUID is visible to the resolver', async () => {
    await clearAllTestData();
    const uuid = crypto.randomUUID().toLowerCase();
    await createMockProfile({ uuid });

    const res = await SELF.fetch(createTestRequest('https://anchorid.net/claim', {
      method: 'POST',
      headers: withAdminAuth(env, { 'Content-Type': 'application/json' }),
      body: JSON.stringify({ uuid: uuid.toUpperCase(), type: 'website', url: 'https://example.com' }),
      ip: '198.51.100.40',
    }));
    expect(res.ok).toBe(true);

    // Written under the lowercase key, which is the one /resolve reads.
    const claims = await getKVJson(`claims:${uuid}`);
    expect(claims).toBeTruthy();
    expect(claims.length).toBe(1);
    await clearAllTestData();
  });
});

// ------------------------------------------------------------------
// P3 — re-asserting a claim must clear stale verification metadata
// ------------------------------------------------------------------
describe('upsertClaim stale metadata', () => {
  it('clears verifiedAt when a claim is reset to self_asserted', () => {
    const existing: any = {
      id: 'website:example.com',
      type: 'website',
      url: 'https://example.com',
      status: 'verified',
      proof: { kind: 'well_known', url: 'https://example.com/.well-known/anchorid.txt', mustContain: 'x' },
      createdAt: '2020-01-01T00:00:00.000Z',
      updatedAt: '2020-01-01T00:00:00.000Z',
      verifiedAt: '2020-01-02T00:00:00.000Z',
      failReason: 'previous_failure',
    };

    const reasserted: any = {
      id: 'website:example.com',
      type: 'website',
      url: 'https://example.com',
      status: 'self_asserted',
      proof: existing.proof,
      createdAt: '2021-01-01T00:00:00.000Z',
      updatedAt: '2021-01-01T00:00:00.000Z',
    };

    const [merged] = upsertClaim([existing], reasserted);
    expect(merged.status).toBe('self_asserted');
    // A self_asserted claim must not advertise a verifiedAt on the public ledger.
    expect(merged.verifiedAt).toBeUndefined();
    expect(merged.failReason).toBeUndefined();
  });
});

// ------------------------------------------------------------------
// P2.3 — security headers on secret-bearing pages
// ------------------------------------------------------------------
describe('security headers', () => {
  beforeEach(async () => { await clearAllTestData(); });
  afterEach(async () => { await clearAllTestData(); });

  it('sets CSP and X-Frame-Options on the token-bearing /edit page', async () => {
    const uuid = crypto.randomUUID();
    await createMockProfile({ uuid });
    const token = await createLoginSession(uuid);

    const res = await SELF.fetch(createTestRequest(
      `https://anchorid.net/edit?token=${token}`,
      { ip: '198.51.100.50' }
    ));

    expect(res.status).toBe(200);
    expect(res.headers.get('content-security-policy')).toBeTruthy();
    expect(res.headers.get('x-frame-options')).toBe('DENY');
    // The token is in the URL, so it must never leave in a Referer.
    expect(res.headers.get('referrer-policy')).toBe('no-referrer');
  });

  it('sets CSP and X-Frame-Options on admin pages', async () => {
    const res = await SELF.fetch(createTestRequest('https://anchorid.net/admin', {
      headers: await withAdminSession(),
      redirect: 'manual',
      ip: '198.51.100.51',
    }));

    expect(res.status).toBe(200);
    expect(res.headers.get('content-security-policy')).toBeTruthy();
    expect(res.headers.get('x-frame-options')).toBe('DENY');
  });

  it('sets CSP on the /login and /create pages', async () => {
    for (const path of ['/login', '/create']) {
      const res = await SELF.fetch(createTestRequest(`https://anchorid.net${path}`, {
        ip: '198.51.100.52',
      }));
      expect(res.headers.get('content-security-policy')).toBeTruthy();
      expect(res.headers.get('x-frame-options')).toBe('DENY');
    }
  });
});

// ------------------------------------------------------------------
// KV TTL floor — a sub-minimum TTL must not throw on the request path
// ------------------------------------------------------------------
describe('KV TTL clamping', () => {
  it('documents the constraint: KV rejects expirationTtl below 60', async () => {
    await expect(
      env.ANCHOR_KV.put('ttlprobe:low', 'x', { expirationTtl: 30 })
    ).rejects.toThrow(/at least 60/i);
  });

  it('clamps sub-minimum values instead of passing them through', () => {
    expect(clampKvTtl(1)).toBe(60);
    expect(clampKvTtl(59)).toBe(60);
    expect(clampKvTtl(60)).toBe(60);
    expect(clampKvTtl(3600)).toBe(3600);
  });

  it('kvTtlFromEnv clamps a misconfigured value rather than throwing later', () => {
    // ADMIN_SESSION_TTL_SECONDS=30 would otherwise make the session put throw
    // and turn every valid admin login into a 500.
    expect(kvTtlFromEnv('30', 43200)).toBe(60);
    expect(kvTtlFromEnv('1', 43200)).toBe(60);
    // Unset / malformed / non-positive fall back to the default.
    expect(kvTtlFromEnv(undefined, 43200)).toBe(43200);
    expect(kvTtlFromEnv('not-a-number', 900)).toBe(900);
    expect(kvTtlFromEnv('0', 900)).toBe(900);
    expect(kvTtlFromEnv('-5', 900)).toBe(900);
    // Valid values pass through.
    expect(kvTtlFromEnv('7200', 43200)).toBe(7200);
  });

  it('a sub-minimum TTL written through the clamp is accepted by KV', async () => {
    await expect(
      env.ANCHOR_KV.put('ttlprobe:clamped', 'x', { expirationTtl: clampKvTtl(30) })
    ).resolves.toBeUndefined();
  });

  it('intFromEnv keeps 0 meaningful for rate limits but rejects NaN', () => {
    expect(intFromEnv('0', 30)).toBe(0);
    expect(intFromEnv('bogus', 30)).toBe(30);
    expect(intFromEnv(undefined, 30)).toBe(30);
    expect(intFromEnv('15', 30)).toBe(15);
  });
});

// ------------------------------------------------------------------
// P1.1 / P1.2 — admin secret must not be reachable from the page
// ------------------------------------------------------------------
describe('admin secret exposure', () => {
  beforeEach(async () => { await clearAllTestData(); });
  afterEach(async () => { await clearAllTestData(); });

  it('does not render the admin secret into the admin edit page', async () => {
    const uuid = crypto.randomUUID();
    await createMockProfile({ uuid, name: 'Test Profile' });

    const res = await SELF.fetch(createTestRequest(`https://anchorid.net/admin/edit/${uuid}`, {
      headers: await withAdminSession(),
      redirect: 'manual',
      ip: '198.51.100.60',
    }));

    expect(res.status).toBe(200);
    const html = await res.text();
    const secret = env.ANCHOR_ADMIN_SECRET || env.ANCHOR_ADMIN_TOKEN;
    expect(secret).toBeTruthy();
    expect(html).not.toContain(secret as string);
    expect(html).not.toContain('adminToken');
  });

  it('rejects a session issued against a different (rotated) admin secret', async () => {
    // Under the old cookie-as-secret scheme, rotating ANCHOR_ADMIN_SECRET
    // invalidated every cookie instantly. Opaque sessions must preserve that
    // property, or rotating after a suspected exposure leaves the attacker
    // logged in until the TTL expires.
    const staleToken = `test-stale-session-${crypto.randomUUID()}`;
    await setKV(
      `adminsess:${staleToken}`,
      JSON.stringify({
        createdAt: new Date().toISOString(),
        secret: 'fingerprint-of-a-previous-secret',
      }),
      3600
    );

    const res = await SELF.fetch(createTestRequest('https://anchorid.net/admin', {
      headers: { Cookie: `anchor_admin=${staleToken}` },
      redirect: 'manual',
      ip: '198.51.100.62',
    }));

    expect(res.status).toBe(303);
    expect(res.headers.get('Location')).toContain('/admin/login');
  });

  it('rejects a session record with no secret binding at all', async () => {
    const legacyToken = `test-legacy-session-${crypto.randomUUID()}`;
    await setKV(
      `adminsess:${legacyToken}`,
      JSON.stringify({ createdAt: new Date().toISOString() }),
      3600
    );

    const res = await SELF.fetch(createTestRequest('https://anchorid.net/admin', {
      headers: { Cookie: `anchor_admin=${legacyToken}` },
      redirect: 'manual',
      ip: '198.51.100.63',
    }));

    expect(res.status).toBe(303);
  });

  it('does not place a profile name inside an inline event-handler attribute', async () => {
    const uuid = crypto.randomUUID();
    // An apostrophe is the payload: escapeHtml turns it into &#39;, which the
    // HTML parser decodes back to ' before the attribute's JS is parsed.
    const hostileName = "x');window.__pwned=1;//";
    await createMockProfile({ uuid, name: hostileName });

    const res = await SELF.fetch(createTestRequest(`https://anchorid.net/admin/edit/${uuid}`, {
      headers: await withAdminSession(),
      redirect: 'manual',
      ip: '198.51.100.61',
    }));

    const html = await res.text();

    // No inline handler carrying interpolated data.
    expect(html).not.toContain('onsubmit="return confirm(');

    // The breakout sequence must never appear unescaped. The name may appear
    // in a data- attribute, but only with the apostrophe entity-encoded —
    // there it is read back via getAttribute() as a string, never parsed as JS.
    expect(html).not.toContain("x');");
    expect(html).toContain('data-profile-name="x&#039;);window.__pwned=1;//"');
  });
});

// ------------------------------------------------------------------
// CSP: no 'unsafe-inline' scripts anywhere — nonces (dynamic pages),
// a shared hash (static pages), or 'none' (everything else)
// ------------------------------------------------------------------
describe('CSP script-src hardening', () => {
  beforeEach(async () => { await clearAllTestData(); });
  afterEach(async () => { await clearAllTestData(); });

  function scriptSrcOf(res: Response): string {
    const csp = res.headers.get('content-security-policy') || '';
    const m = csp.match(/script-src ([^;]+)/);
    return m ? m[1] : '';
  }

  it('serves nonced CSP on dynamic pages, with every script tag carrying the nonce', async () => {
    for (const path of ['/login', '/create']) {
      const res = await SELF.fetch(createTestRequest(`https://anchorid.net${path}`, { ip: '198.51.100.80' }));
      expect(res.status).toBe(200);
      const src = scriptSrcOf(res);
      expect(src).not.toContain("'unsafe-inline'");
      const nonceMatch = src.match(/'nonce-([^']+)'/);
      expect(nonceMatch).toBeTruthy();

      const html = await res.text();
      const scriptTags = html.match(/<script[^>]*>/g) || [];
      expect(scriptTags.length).toBeGreaterThan(0);
      for (const tag of scriptTags) {
        expect(tag).toContain(`nonce="${nonceMatch![1]}"`);
      }
    }
  });

  it('serves nonced CSP on the token-bearing /edit page', async () => {
    const uuid = crypto.randomUUID();
    await createMockProfile({ uuid });
    const token = await createLoginSession(uuid);

    const res = await SELF.fetch(createTestRequest(`https://anchorid.net/edit?token=${token}`, { ip: '198.51.100.81' }));
    expect(res.status).toBe(200);
    const src = scriptSrcOf(res);
    expect(src).not.toContain("'unsafe-inline'");
    expect(src).toMatch(/'nonce-[^']+'/);
    // Secret-bearing page keeps no-referrer on top of the nonce.
    expect(res.headers.get('referrer-policy')).toBe('no-referrer');
  });

  it('serves nonced CSP on admin pages', async () => {
    const res = await SELF.fetch(createTestRequest('https://anchorid.net/admin', {
      headers: await withAdminSession(),
      redirect: 'manual',
      ip: '198.51.100.82',
    }));
    expect(res.status).toBe(200);
    const src = scriptSrcOf(res);
    expect(src).not.toContain("'unsafe-inline'");
  });

  it("serves script-src 'none' on the homepage (JSON-LD is a data block, not executed)", async () => {
    const res = await SELF.fetch(createTestRequest('https://anchorid.net/', { ip: '198.51.100.83' }));
    expect(res.status).toBe(200);
    expect(scriptSrcOf(res)).toBe("'none'");
  });

  it('serves the shared script hash on static content pages', async () => {
    // Same year-script the real content pages carry (byte-exact inner text).
    const pageHtml = '<html><body><footer><script>\n' +
      '      document.getElementById("y").textContent = String(new Date().getFullYear());\n' +
      '    </script></footer></body></html>';
    await env.ANCHOR_KV.put('page:about', pageHtml);

    const res = await SELF.fetch(createTestRequest('https://anchorid.net/about', { ip: '198.51.100.84' }));
    expect(res.status).toBe(200);
    const src = scriptSrcOf(res);
    expect(src).not.toContain("'unsafe-inline'");
    expect(src).toBe(`'${STATIC_PAGE_SCRIPT_HASH}'`);

  });

  it('the CSP hash constant matches every real static page\'s executable script', async () => {
    // Hash the ACTUAL src/content files that get deployed to KV — a fixture
    // here would keep passing while an edited footer script got blocked in
    // every browser. Any executable <script> in any content page must hash
    // to the shared constant, or this fails and forces the constant (and
    // this comment's assumption of a single shared script) to be revisited.
    let executableScripts = 0;
    for (const [name, html] of Object.entries(STATIC_PAGES)) {
      // Case-insensitive throughout: browsers execute <SCRIPT> just as
      // readily, so a case-sensitive lock would miss valid variants.
      for (const m of html.matchAll(/<script>([\s\S]*?)<\/script>/gi)) {
        executableScripts++;
        const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(m[1]));
        const b64 = btoa(String.fromCharCode(...new Uint8Array(digest)));
        expect(`${name}: sha256-${b64}`).toBe(`${name}: ${STATIC_PAGE_SCRIPT_HASH}`);
      }
      // JSON-LD data blocks need no allowance; nothing else may execute.
      // Any executable tag variant not counted by the bare-tag hash loop
      // above (attributes, stray whitespace, case tricks) breaks equality
      // here and forces a look.
      const executableTags = (html.match(/<script(?![^>]*type\s*=\s*["']application\/ld\+json["'])[^>]*>/gi) || []).length;
      const bareTags = (html.match(/<script>/gi) || []).length;
      expect(`${name}: ${executableTags}`).toBe(`${name}: ${bareTags}`);
    }
    // 9 of the 10 pages carry the footer script (proofs-social has none).
    expect(executableScripts).toBe(9);
  });

  it('keeps strict no-script CSP on JSON endpoints', async () => {
    const uuid = crypto.randomUUID();
    await createMockProfile({ uuid });
    const res = await SELF.fetch(createTestRequest(`https://anchorid.net/resolve/${uuid}`, { ip: '198.51.100.85' }));
    expect(res.status).toBe(200);
    expect(scriptSrcOf(res)).toBe("'none'");
  });
});

// ------------------------------------------------------------------
// Peppered email index (EMAIL_PEPPER) with lazy legacy migration
// ------------------------------------------------------------------
describe('peppered email index', () => {
  beforeEach(async () => { await clearAllTestData(); });
  afterEach(async () => { await clearAllTestData(); });

  const email = 'pepper-test@example.com';

  it('uses HMAC (not bare sha256) when the pepper is set', async () => {
    const peppered = await emailIndexHash(env as any, email);
    const legacy = await legacyEmailHash(email);
    expect(peppered).not.toBe(legacy);
    expect(peppered).toMatch(/^[0-9a-f]{64}$/);
  });

  it('falls back to bare sha256 when no pepper is configured', async () => {
    const noPepperEnv = { ...(env as any), EMAIL_PEPPER: undefined };
    expect(await emailIndexHash(noPepperEnv, email)).toBe(await legacyEmailHash(email));
  });

  it('migrates a legacy sha256 key in place on lookup', async () => {
    // createMockProfile indexes the email under the legacy bare-sha256 key —
    // exactly the state of a pre-migration production profile.
    const { uuid, emailHash: legacyHash } = await createMockProfile({ email });
    expect(await env.ANCHOR_KV.get(`email:${legacyHash}`)).toBe(uuid);

    const { uuid: found, hash } = await lookupEmailUuid(env as any, email);

    expect(found).toBe(uuid);
    expect(hash).not.toBe(legacyHash);
    // New key written, pointer records the current hash, legacy key deleted.
    // The profile document must NOT be rewritten: a stale read on the login
    // path written back would revert concurrent profile edits.
    expect(await env.ANCHOR_KV.get(`email:${hash}`)).toBe(uuid);
    expect(await env.ANCHOR_KV.get(emailPointerKey(uuid))).toBe(hash);
    expect(await env.ANCHOR_KV.get(`email:${legacyHash}`)).toBeNull();
    const profile = await getKVJson(`profile:${uuid}`);
    expect(profile._emailHash).toBe(legacyHash);
  });

  it('login through a legacy key succeeds and migrates it', async () => {
    const { uuid, emailHash: legacyHash } = await createMockProfile({ email });

    const res = await SELF.fetch(createTestRequest('https://anchorid.net/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email }),
      ip: '198.51.100.70',
    }));
    expect(res.status).toBe(200);

    const peppered = await emailIndexHash(env as any, email);
    expect(await env.ANCHOR_KV.get(`email:${peppered}`)).toBe(uuid);
    expect(await env.ANCHOR_KV.get(emailPointerKey(uuid))).toBe(peppered);
    expect(await env.ANCHOR_KV.get(`email:${legacyHash}`)).toBeNull();
  });

  it('profile deletion cleans up a migrated (pointer-indexed) email key', async () => {
    // After migration the live index key diverges from the frozen
    // _emailHash. Deletion must remove the key named by the pointer, or the
    // orphaned peppered mapping would block the email from re-registering.
    const { uuid } = await createMockProfile({ email });
    await lookupEmailUuid(env as any, email); // migrate
    const peppered = await emailIndexHash(env as any, email);
    expect(await env.ANCHOR_KV.get(`email:${peppered}`)).toBe(uuid);

    const { headers, csrfToken } = await withAdminSessionAndCsrf();
    const fd = new FormData();
    fd.append('_csrf', csrfToken);
    const res = await SELF.fetch(createTestRequest(`https://anchorid.net/admin/delete/${uuid}`, {
      method: 'POST',
      headers,
      body: fd,
      redirect: 'manual',
      ip: '198.51.100.72',
    }));

    expect(res.status).toBe(303);
    expect(await env.ANCHOR_KV.get(`profile:${uuid}`)).toBeNull();
    expect(await env.ANCHOR_KV.get(`email:${peppered}`)).toBeNull();
    expect(await env.ANCHOR_KV.get(emailPointerKey(uuid))).toBeNull();
  });

  it('reconciles a migration interrupted before the pointer write', async () => {
    // Termination right after the peppered key was written: both index keys
    // exist, no pointer. Reconcile must record the pointer (so deletion can
    // find the peppered key) and clear the legacy key — without ever writing
    // the profile document.
    const { uuid, emailHash: legacyHash } = await createMockProfile({ email });
    const peppered = await emailIndexHash(env as any, email);
    await env.ANCHOR_KV.put(`email:${peppered}`, uuid);

    const { uuid: found, hash } = await lookupEmailUuid(env as any, email);

    expect(found).toBe(uuid);
    expect(hash).toBe(peppered);
    expect(await env.ANCHOR_KV.get(emailPointerKey(uuid))).toBe(peppered);
    expect(await env.ANCHOR_KV.get(`email:${legacyHash}`)).toBeNull();
    const profile = await getKVJson(`profile:${uuid}`);
    expect(profile._emailHash).toBe(legacyHash); // untouched
  });

  it('reconciles a migration interrupted before the legacy delete', async () => {
    // Termination after the pointer write: pointer already current but the
    // reversible legacy key lingers. Reconcile must clear it.
    const { uuid, emailHash: legacyHash } = await createMockProfile({ email });
    const peppered = await emailIndexHash(env as any, email);
    await env.ANCHOR_KV.put(`email:${peppered}`, uuid);
    await env.ANCHOR_KV.put(emailPointerKey(uuid), peppered);

    const { uuid: found } = await lookupEmailUuid(env as any, email);

    expect(found).toBe(uuid);
    expect(await env.ANCHOR_KV.get(`email:${legacyHash}`)).toBeNull();
    expect(await env.ANCHOR_KV.get(emailPointerKey(uuid))).toBe(peppered);
  });

  it('never deletes a primary mapping on a missing-profile read', async () => {
    // With eventual consistency, signup's independent profile/mapping writes
    // mean a reader can see the mapping before the profile. Deleting on a
    // single cross-key miss would free the email for a duplicate signup —
    // the lookup must fail safe and report the mapping as-is.
    const ghostUuid = crypto.randomUUID();
    const peppered = await emailIndexHash(env as any, email);
    await env.ANCHOR_KV.put(`email:${peppered}`, ghostUuid);
    // No profile:<ghostUuid> visible (propagation lag or genuine orphan).

    const { uuid: found } = await lookupEmailUuid(env as any, email);
    expect(found).toBe(ghostUuid);
    expect(await env.ANCHOR_KV.get(`email:${peppered}`)).toBe(ghostUuid);
  });

  it('fails closed on a legacy mapping whose profile is not visible', async () => {
    // During pepper activation, a just-completed signup's legacy mapping can
    // be visible while its profile is still propagating. Returning "no
    // match" would let a duplicate signup take over the email — the lookup
    // must report the mapping (under its actual legacy hash) instead.
    const ghostUuid = crypto.randomUUID();
    const legacy = await legacyEmailHash(email);
    await env.ANCHOR_KV.put(`email:${legacy}`, ghostUuid);

    const { uuid: found, hash } = await lookupEmailUuid(env as any, email);
    expect(found).toBe(ghostUuid);
    expect(hash).toBe(legacy);
    expect(await env.ANCHOR_KV.get(`email:${legacy}`)).toBe(ghostUuid);
  });

  it('does not reconcile a mismatched _emailHash that is not this email\'s legacy hash', async () => {
    // A profile can legitimately carry mappings for two emails (admin email
    // update leaves the prior email's key). Looking up via the older email
    // must not demote the newer _emailHash or delete its mapping.
    const { uuid } = await createMockProfile({ email });
    const otherHash = 'f'.repeat(64); // stands in for a different email's hash
    const profile = await getKVJson(`profile:${uuid}`);
    profile._emailHash = otherHash;
    await env.ANCHOR_KV.put(`profile:${uuid}`, JSON.stringify(profile));
    await env.ANCHOR_KV.put(`email:${otherHash}`, uuid);
    const peppered = await emailIndexHash(env as any, email);
    await env.ANCHOR_KV.put(`email:${peppered}`, uuid);

    const { uuid: found } = await lookupEmailUuid(env as any, email);

    expect(found).toBe(uuid);
    const after = await getKVJson(`profile:${uuid}`);
    expect(after._emailHash).toBe(otherHash);
    expect(await env.ANCHOR_KV.get(`email:${otherHash}`)).toBe(uuid);
  });

  it('treats a mapping to a long-tombstoned uuid as no match, without deleting it', async () => {
    // A deletion/migration race can leave a mapping pointing at a deleted
    // uuid. Past the grace window the email is freed (no match) — but the
    // mapping must NOT be deleted: a delete applies to the key's current
    // value, so a stale cached read could destroy a replacement mapping from
    // a completed re-registration. Re-registration's put overwrites instead.
    const deadUuid = crypto.randomUUID();
    const tenMinutesAgo = new Date(Date.now() - 10 * 60 * 1000).toISOString();
    await env.ANCHOR_KV.put(deletedTombstoneKey(deadUuid), tenMinutesAgo);

    const peppered = await emailIndexHash(env as any, email);
    await env.ANCHOR_KV.put(`email:${peppered}`, deadUuid);
    const first = await lookupEmailUuid(env as any, email);
    expect(first.uuid).toBeNull();
    expect(await env.ANCHOR_KV.get(`email:${peppered}`)).toBe(deadUuid);
    await env.ANCHOR_KV.delete(`email:${peppered}`);

    // Same for a legacy mapping.
    const legacy = await legacyEmailHash(email);
    await env.ANCHOR_KV.put(`email:${legacy}`, deadUuid);
    const second = await lookupEmailUuid(env as any, email);
    expect(second.uuid).toBeNull();
    expect(await env.ANCHOR_KV.get(`email:${legacy}`)).toBe(deadUuid);
  });

  it('keeps the email reserved while a fresh tombstone (deletion in progress) exists', async () => {
    // Freeing the email the instant the tombstone appears would let a
    // re-signup race the deletion flow's unconditional key deletes — its
    // fresh mapping would be destroyed and the new profile's email login
    // stranded. Within the grace window the lookup must fail closed and
    // must not clear or migrate anything.
    const dyingUuid = crypto.randomUUID();
    await env.ANCHOR_KV.put(deletedTombstoneKey(dyingUuid), new Date().toISOString());

    const peppered = await emailIndexHash(env as any, email);
    await env.ANCHOR_KV.put(`email:${peppered}`, dyingUuid);
    const first = await lookupEmailUuid(env as any, email);
    expect(first.uuid).toBe(dyingUuid);
    expect(await env.ANCHOR_KV.get(`email:${peppered}`)).toBe(dyingUuid);
    await env.ANCHOR_KV.delete(`email:${peppered}`);

    // Legacy form: reserved, and no migration writes for a dying uuid.
    const legacy = await legacyEmailHash(email);
    await env.ANCHOR_KV.put(`email:${legacy}`, dyingUuid);
    const second = await lookupEmailUuid(env as any, email);
    expect(second.uuid).toBe(dyingUuid);
    expect(second.hash).toBe(legacy);
    expect(await env.ANCHOR_KV.get(`email:${peppered}`)).toBeNull();
    expect(await env.ANCHOR_KV.get(emailPointerKey(dyingUuid))).toBeNull();
  });

  it('deletion derives both index hashes from the stored plaintext email', async () => {
    // The pointer read during deletion is eventually consistent and can miss
    // a fresh migration. Deletable profiles are < 7 days old, so the
    // plaintext email is still in KV — cleanup must find the peppered key
    // through it even when the pointer is not visible.
    const { uuid } = await createMockProfile({ email });
    await env.ANCHOR_KV.put(`email:unhashed:${uuid}`, email);
    await lookupEmailUuid(env as any, email); // migrate
    const peppered = await emailIndexHash(env as any, email);
    expect(await env.ANCHOR_KV.get(`email:${peppered}`)).toBe(uuid);
    // Simulate the stale pointer read: the pointer write hasn't propagated.
    await env.ANCHOR_KV.delete(emailPointerKey(uuid));

    const { headers, csrfToken } = await withAdminSessionAndCsrf();
    const fd = new FormData();
    fd.append('_csrf', csrfToken);
    const res = await SELF.fetch(createTestRequest(`https://anchorid.net/admin/delete/${uuid}`, {
      method: 'POST',
      headers,
      body: fd,
      redirect: 'manual',
      ip: '198.51.100.73',
    }));

    expect(res.status).toBe(303);
    expect(await env.ANCHOR_KV.get(`email:${peppered}`)).toBeNull();
    // Tombstone written, permanently marking the uuid dead.
    expect(await env.ANCHOR_KV.get(deletedTombstoneKey(uuid))).toBeTruthy();
  });

  it('signup dup-check catches an email still indexed under a legacy key', async () => {
    const { uuid } = await createMockProfile({ email });

    const csrf = 'pepper-signup-csrf';
    const fd = new FormData();
    fd.append('email', email);
    fd.append('name', 'Dup Attempt');
    fd.append('_csrf', csrf);
    fd.append('_ts', String(Date.now() - 5000)); // past the signup timing trap
    const res = await SELF.fetch(createTestRequest('https://anchorid.net/create', {
      method: 'POST',
      headers: { 'Cookie': `anchor_csrf=${csrf}` },
      body: fd,
      ip: '198.51.100.71',
    }));

    // Anti-oracle: same 200 as a real signup — but no second profile may be
    // created; the (now migrated) index must still point at the original.
    expect(res.status).toBe(200);
    const peppered = await emailIndexHash(env as any, email);
    expect(await env.ANCHOR_KV.get(`email:${peppered}`)).toBe(uuid);
  });
});


// ------------------ Signup abuse protection ------------------
// 2026-12-07→11: a bot created 149 empty profiles (144 from one /24, spread
// over 4 IPs to stay under the shared 10/hour per-IP limit), and every one
// emailed a stranger. These lock the traps and caps added in response.

describe('Signup abuse protection', () => {
  const sent: string[] = [];

  beforeAll(() => {
    // Count every email the worker sends (vitest.config.mts points it at Resend)
    fetchMock.activate();
    fetchMock.disableNetConnect();
    fetchMock.get('https://api.resend.com')
      .intercept({ path: '/emails', method: 'POST' })
      .reply(200, (opts) => { sent.push(String(opts.body)); return { id: 'test' }; })
      .persist();
  });
  afterAll(() => fetchMock.deactivate());
  beforeEach(() => { sent.length = 0; });

  async function signup(o: { email: string; ip: string; ts?: number | null; website?: string }) {
    const csrf = 'signup-guard-csrf';
    const fd = new FormData();
    fd.append('email', o.email);
    fd.append('_csrf', csrf);
    if (o.ts !== null) fd.append('_ts', String(o.ts ?? Date.now() - 5000));
    if (o.website !== undefined) fd.append('website', o.website);
    return SELF.fetch(createTestRequest('https://anchorid.net/create', {
      method: 'POST',
      headers: { 'Cookie': `anchor_csrf=${csrf}` },
      body: fd,
      ip: o.ip,
    }));
  }
  const registered = async (email: string) =>
    (await env.ANCHOR_KV.get(`email:${await emailIndexHash(env as any, email)}`)) !== null;

  it('the form carries the honeypot and timestamp fields', async () => {
    const html = await (await SELF.fetch('https://anchorid.net/create')).text();
    expect(html).toMatch(/<input name="website" tabindex="-1" autocomplete="off">/);
    expect(html).toMatch(/name="_ts" value="\d{13}"/);
  });

  it('a normal signup creates the profile and sends one email', async () => {
    const res = await signup({ email: 'real-person@example.com', ip: '192.0.2.10' });
    expect(res.status).toBe(200);
    expect(await registered('real-person@example.com')).toBe(true);
    expect(sent).toHaveLength(1);
  });

  it('honeypot: a filled website field writes nothing and sends nothing', async () => {
    const res = await signup({ email: 'victim1@example.com', ip: '192.0.2.11', website: 'https://spam.example' });
    expect(res.status).toBe(200);
    expect(await res.text()).toContain('Check Your Email'); // same page as a real signup
    expect(await registered('victim1@example.com')).toBe(false);
    expect(sent).toHaveLength(0);
  });

  it('timing: a missing, future, or under-1.5 s form timestamp is dropped', async () => {
    const cases = [
      { email: 'victim2@example.com', ts: null },              // form never loaded
      { email: 'victim3@example.com', ts: Date.now() },        // submitted instantly
      { email: 'victim4@example.com', ts: Date.now() + 60_000 }, // forged future value
    ];
    for (const [i, c] of cases.entries()) {
      const res = await signup({ ...c, ip: `192.0.2.${20 + i}` });
      expect(res.status).toBe(200);
      expect(await registered(c.email)).toBe(false);
    }
    expect(sent).toHaveLength(0);
  });

  it('per-IP: the 4th signup from one IP within an hour is refused', async () => {
    for (let i = 1; i <= 3; i++) {
      expect((await signup({ email: `ip-user${i}@example.com`, ip: '192.0.2.30' })).status).toBe(200);
    }
    const res = await signup({ email: 'ip-user4@example.com', ip: '192.0.2.30' });
    expect(res.status).toBe(429);
    expect(await registered('ip-user4@example.com')).toBe(false);
    expect(sent).toHaveLength(3);
  });

  it('per-network: the 6th signup from one /24 is refused, even from a fresh IP', async () => {
    for (let i = 1; i <= 5; i++) {
      expect((await signup({ email: `net-user${i}@example.com`, ip: `203.0.113.${i}` })).status).toBe(200);
    }
    expect((await signup({ email: 'net-user6@example.com', ip: '203.0.113.200' })).status).toBe(429);
    expect(await registered('net-user6@example.com')).toBe(false);
    // A neighbouring /24 is unaffected
    expect((await signup({ email: 'net-user7@example.com', ip: '203.0.114.1' })).status).toBe(200);
    expect(sent).toHaveLength(6);
  });

  it('per-network: IPv6 spellings of one /48 share a bucket', async () => {
    const sameNet = ['2001:db8:1::1', '2001:db8:1::2', '2001:0db8:0001:0000::3', '2001:db8:1:ffff::4', '2001:db8:1:1:1:1:1:5'];
    for (const [i, ip] of sameNet.entries()) {
      expect((await signup({ email: `v6-user${i}@example.com`, ip })).status).toBe(200);
    }
    expect((await signup({ email: 'v6-user5@example.com', ip: '2001:0DB8:0001::6' })).status).toBe(429);
    expect((await signup({ email: 'v6-user6@example.com', ip: '2001:db8:2::1' })).status).toBe(200);
  });

  it('worker-wide: signups stop once the hourly cap is reached', async () => {
    // Seed this hour's counter (and the next, in case the test straddles it)
    for (const t of [Date.now(), Date.now() + 60_000]) {
      const hour = new Date(t).toISOString().slice(0, 13).replace(/[-T:]/g, '');
      await env.ANCHOR_KV.put(`rl:signup:${hour}`, '10');
    }
    const res = await signup({ email: 'global-user@example.com', ip: '192.0.2.40' });
    expect(res.status).toBe(429);
    expect(await registered('global-user@example.com')).toBe(false);
    expect(sent).toHaveLength(0);
  });

  it('caps run before the account lookup: registered and new emails get the same 429', async () => {
    await createMockProfile({ email: 'already-here@example.com' });
    for (let i = 1; i <= 5; i++) {
      await signup({ email: `filler${i}@example.com`, ip: `198.51.100.${i}` });
    }
    // Same /24, now capped. A cap applied after the lookup would answer 200
    // for the registered address and 429 for the new one: an existence oracle.
    const known = await signup({ email: 'already-here@example.com', ip: '198.51.100.50' });
    const fresh = await signup({ email: 'brand-new@example.com', ip: '198.51.100.51' });
    expect(known.status).toBe(429);
    expect(fresh.status).toBe(429);
  });
});


// ------------------ X (Twitter) claim verification ------------------

describe('X claim host validation', () => {
  it('rejects a profile URL on a non-X host', () => {
    // Same failure mode parseGitHubProfile guards against: the proof is read
    // from the X account named by the path, so an unpinned host would publish a
    // verified sameAs for a domain the claimant does not control.
    expect(parseXProfile('https://bank.example.com/attacker')).toBeNull();
    expect(parseXProfile('https://x.com.evil.example/mycal')).toBeNull();
  });

  it('rejects deep links, reserved paths and invalid handles', () => {
    expect(parseXProfile('https://x.com/mycal/status/123')).toBeNull();
    expect(parseXProfile('https://x.com/i/flow/login')).toBeNull();
    expect(parseXProfile('https://x.com/i')).toBeNull();
    expect(parseXProfile('https://x.com/home')).toBeNull();
    expect(parseXProfile('https://x.com/')).toBeNull();
    expect(parseXProfile('@bad-handle')).toBeNull();
    expect(parseXProfile('@waytoolongforahandle')).toBeNull();
    expect(parseXProfile('')).toBeNull();
    expect(parseXProfile('@user@instance.social')).toBeNull();
  });

  it('accepts handle and URL forms and canonicalizes them to x.com', () => {
    const expected = { username: 'mycal', canonicalUrl: 'https://x.com/mycal' };
    expect(parseXProfile('@MyCal')).toEqual(expected);
    expect(parseXProfile('MyCal')).toEqual(expected);
    expect(parseXProfile('https://x.com/MyCal')).toEqual(expected);
    expect(parseXProfile('https://twitter.com/MyCal')).toEqual(expected);
    expect(parseXProfile('https://www.x.com/MyCal')).toEqual(expected);
    expect(parseXProfile('https://x.com/@MyCal')).toEqual(expected);
  });

  it('builds a stable claim id and an absolute https proof url', () => {
    expect(claimIdForX('@MyCal')).toBe('x:mycal');
    // The stored url must survive canonicalizeUrl or the verified claim never
    // reaches the published sameAs.
    const proof = buildXProof('@MyCal', 'https://anchorid.net/resolve/abc');
    expect(proof).toEqual({
      kind: 'x_profile',
      username: 'mycal',
      url: 'https://x.com/mycal',
      mustContain: 'https://anchorid.net/resolve/abc',
    });
    expect(buildXProof('https://bank.example.com/x', 'https://anchorid.net/resolve/abc')).toBeNull();
  });

  it('returns 400 for an x claim on another host', async () => {
    await clearAllTestData();
    const uuid = crypto.randomUUID();
    await createMockProfile({ uuid });

    const res = await SELF.fetch(createTestRequest('https://anchorid.net/claim', {
      method: 'POST',
      headers: withAdminAuth(env, { 'Content-Type': 'application/json' }),
      body: JSON.stringify({ uuid, type: 'x', url: 'https://bank.example.com/someuser' }),
      ip: '198.51.100.30',
    }));

    expect(res.status).toBe(400);
    await clearAllTestData();
  });

  it('stores an x claim from a bare handle', async () => {
    await clearAllTestData();
    const uuid = crypto.randomUUID();
    await createMockProfile({ uuid });

    const res = await SELF.fetch(createTestRequest('https://anchorid.net/claim', {
      method: 'POST',
      headers: withAdminAuth(env, { 'Content-Type': 'application/json' }),
      body: JSON.stringify({ uuid, type: 'x', url: '@MyCal' }),
      ip: '198.51.100.31',
    }));

    expect(res.status).toBe(200);
    const claims = await getKVJson(claimsKey(uuid));
    expect(claims[0].type).toBe('x');
    expect(claims[0].url).toBe('https://x.com/mycal');
    expect(claims[0].proof.kind).toBe('x_profile');
    expect(claims[0].status).toBe('self_asserted');
    await clearAllTestData();
  });

  it('files an x.com profile submitted as a public claim as type x', async () => {
    // A "public" claim on x.com can never verify — x.com serves a JS shell to
    // unauthenticated fetchers — so it must not be stored as one.
    await clearAllTestData();
    const uuid = crypto.randomUUID();
    await createMockProfile({ uuid });

    const res = await SELF.fetch(createTestRequest('https://anchorid.net/claim', {
      method: 'POST',
      headers: withAdminAuth(env, { 'Content-Type': 'application/json' }),
      body: JSON.stringify({ uuid, type: 'public', url: 'https://x.com/mycal' }),
      ip: '198.51.100.32',
    }));

    expect(res.status).toBe(200);
    const claims = await getKVJson(claimsKey(uuid));
    expect(claims[0].type).toBe('x');
    expect(claims[0].proof.kind).toBe('x_profile');
    await clearAllTestData();
  });

  it('still files a non-X public profile as type public', async () => {
    await clearAllTestData();
    const uuid = crypto.randomUUID();
    await createMockProfile({ uuid });

    const res = await SELF.fetch(createTestRequest('https://anchorid.net/claim', {
      method: 'POST',
      headers: withAdminAuth(env, { 'Content-Type': 'application/json' }),
      body: JSON.stringify({ uuid, type: 'public', url: '@mycal@noauthority.social' }),
      ip: '198.51.100.33',
    }));

    expect(res.status).toBe(200);
    const claims = await getKVJson(claimsKey(uuid));
    expect(claims[0].type).toBe('public');
    expect(claims[0].proof.kind).toBe('profile_page');
    await clearAllTestData();
  });
});

describe('X payload matching', () => {
  const RESOLVER = 'https://anchorid.net/resolve/8f3ac1de-1b2c-4d3e-8f90-a1b2c3d4e5f6';

  it('matches a t.co-wrapped link in the bio via expanded_url', () => {
    // X linkifies bio URLs, so `description` only carries a truncated display
    // form. Matching the description text alone would fail on every correctly
    // configured profile — this is the regression that matters most here.
    const payload = {
      data: {
        id: '123',
        username: 'mycal',
        description: 'Builder. anchorid.net/resolve/8f3ac1de…',
        entities: {
          description: {
            urls: [{ url: 'https://t.co/abc123', expanded_url: RESOLVER, display_url: 'anchorid.net/resolve/8f3…' }],
          },
        },
      },
    };
    const candidates = extractXProofCandidates(payload);
    expect(candidates.expandedUrls).toContain(RESOLVER);
    expect(xCandidatesProveClaim(candidates, RESOLVER)).toBe(true);
  });

  it('matches the profile website field', () => {
    const payload = {
      data: {
        id: '123',
        username: 'mycal',
        description: 'Builder.',
        url: 'https://t.co/xyz',
        entities: { url: { urls: [{ url: 'https://t.co/xyz', expanded_url: RESOLVER }] } },
      },
    };
    expect(xCandidatesProveClaim(extractXProofCandidates(payload), RESOLVER)).toBe(true);
  });

  it('does NOT match a truncated display form with no backing entity', () => {
    const payload = {
      data: { id: '123', username: 'mycal', description: 'Builder. anchorid.net/resolve/8f3ac1de…' },
    };
    expect(xCandidatesProveClaim(extractXProofCandidates(payload), RESOLVER)).toBe(false);
  });

  it('accepts the short marker forms a 160-char bio can hold', () => {
    const uuid = '8f3ac1de-1b2c-4d3e-8f90-a1b2c3d4e5f6';
    for (const bio of [`Builder. aid:${uuid}`, `Builder. AnchorID: ${uuid}`, `anchorid.net/${uuid}`, `urn:uuid:${uuid}`]) {
      const payload = { data: { id: '1', username: 'mycal', description: bio } };
      expect(xCandidatesProveClaim(extractXProofCandidates(payload), RESOLVER)).toBe(true);
    }
  });

  it('rejects a bare UUID and near-miss markers', () => {
    const uuid = '8f3ac1de-1b2c-4d3e-8f90-a1b2c3d4e5f6';
    for (const bio of [`just mentioning ${uuid} here`, `paid:${uuid}`, `said:${uuid}`]) {
      const payload = { data: { id: '1', username: 'mycal', description: bio } };
      expect(xCandidatesProveClaim(extractXProofCandidates(payload), RESOLVER)).toBe(false);
    }
  });

  it('handles an empty or malformed payload without throwing', () => {
    expect(extractXProofCandidates({})).toEqual({ description: '', expandedUrls: [] });
    expect(extractXProofCandidates({ data: { entities: { description: { urls: 'nope' } } } }))
      .toEqual({ description: '', expandedUrls: [] });
    expect(xCandidatesProveClaim({ description: '', expandedUrls: [] }, RESOLVER)).toBe(false);
  });
});

describe('X verification transient failures', () => {
  it('does not revoke a verified claim when the X API is unusable', async () => {
    // The test env pins X_API_RL_PER_HOUR to 0, so verification short-circuits
    // on the budget guard before any request reaches X. That is the same
    // transient path a real quota ceiling or outage takes. A verified claim must
    // survive it — otherwise an upstream hiccup silently strips entries from the
    // published sameAs.
    await clearAllTestData();
    const uuid = crypto.randomUUID();
    await createMockProfile({ uuid });

    const claim = {
      id: 'x:mycal',
      type: 'x',
      url: 'https://x.com/mycal',
      status: 'verified',
      proof: {
        kind: 'x_profile',
        username: 'mycal',
        url: 'https://x.com/mycal',
        mustContain: `https://anchorid.net/resolve/${uuid}`,
      },
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      verifiedAt: new Date().toISOString(),
    };
    await setKV(claimsKey(uuid), JSON.stringify([claim]));

    const res = await SELF.fetch(createTestRequest('https://anchorid.net/claim/verify', {
      method: 'POST',
      headers: withAdminAuth(env, { 'Content-Type': 'application/json' }),
      body: JSON.stringify({ uuid, claimId: 'x:mycal' }),
      ip: '198.51.100.34',
    }));

    expect(res.status).toBe(503);
    const body = await res.json() as any;
    expect(body.transient).toBe(true);
    expect(body.failReason).toBe('x_budget_exceeded');

    const stored = await getKVJson(claimsKey(uuid));
    expect(stored[0].status).toBe('verified');
    expect(stored[0].verifiedAt).toBe(claim.verifiedAt);
    expect(stored[0].lastCheckedAt).toBeTruthy();
    await clearAllTestData();
  });
});


describe('X claim UI gating', () => {
  async function editPageHtml(uuid: string, token: string, ip: string): Promise<string> {
    const res = await SELF.fetch(createTestRequest(
      `https://anchorid.net/edit?token=${token}`, { ip }
    ));
    expect(res.status).toBe(200);
    return res.text();
  }

  it('emits no X option when no X API token is configured', () => {
    // Offering a claim type the server cannot verify is a dead end: the user
    // files a claim that can only ever sit at self_asserted.
    expect(xClaimOptionHtml({} as any)).toBe('');
    expect(xClaimOptionHtml({ X_API_BEARER_TOKEN: '' } as any)).toBe('');
    expect(xClaimOptionHtml({ X_API_BEARER_TOKEN: 'tok' } as any)).toContain('<option value="x">');
  });

  it('offers the X claim type and its setup hint when the token is configured', async () => {
    await clearAllTestData();
    const uuid = crypto.randomUUID();
    await createMockProfile({ uuid });
    const token = await createLoginSession(uuid);

    const html = await editPageHtml(uuid, token, '198.51.100.41');
    expect(html).toContain('<option value="x">');
    expect(html).toContain('id="xHint"');
    // The hint must show this profile's own resolver URL.
    expect(html).toContain(`https://anchorid.net/resolve/${uuid}`);
    await clearAllTestData();
  });
});

describe('Legacy x.com public claims upgrade on verify', () => {
  // Before the X claim type existed, an x.com profile could only be filed as
  // a public/social claim with a profile_page proof — which can never verify,
  // because x.com serves a JS shell to plain fetchers. Verifying such a claim
  // must route it through the X path instead of failing it forever.
  //
  // The test env sets X_API_RL_PER_HOUR=0, so reaching the X path shows up as
  // a 503 x_budget_exceeded: proof that the X verifier ran, with no request
  // ever leaving for api.x.com.
  const legacyClaim = (uuid: string) => ({
    id: 'social:x.com/mycal_1',
    type: 'social',
    url: 'https://x.com/mycal_1',
    status: 'failed',
    proof: {
      kind: 'profile_page',
      url: 'https://x.com/mycal_1',
      mustContain: `https://anchorid.net/resolve/${uuid}`,
    },
    createdAt: '2026-02-01T18:49:59.239Z',
    updatedAt: '2026-02-01T23:22:15.171Z',
    lastCheckedAt: '2026-02-01T23:22:15.171Z',
    failReason: 'proof_not_found',
  });

  async function verify(uuid: string, claimId: string, ip: string) {
    return SELF.fetch(createTestRequest('https://anchorid.net/claim/verify', {
      method: 'POST',
      headers: withAdminAuth(env, { 'Content-Type': 'application/json' }),
      body: JSON.stringify({ uuid, claimId }),
      ip,
    }));
  }

  it('rebuilds a profile_page claim on x.com as an x_profile claim and verifies via the X path', async () => {
    await clearAllTestData();
    const uuid = crypto.randomUUID();
    await createMockProfile({ uuid });
    await setKV(claimsKey(uuid), JSON.stringify([legacyClaim(uuid)]));

    const res = await verify(uuid, 'social:x.com/mycal_1', '198.51.100.51');
    expect(res.status).toBe(503);
    const body = await res.json() as any;
    expect(body.transient).toBe(true);
    expect(body.failReason).toBe('x_budget_exceeded');

    const stored = await getKVJson(claimsKey(uuid));
    expect(stored).toHaveLength(1);
    const c = stored[0];
    expect(c.id).toBe('x:mycal_1');
    expect(c.type).toBe('x');
    expect(c.url).toBe('https://x.com/mycal_1');
    expect(c.proof.kind).toBe('x_profile');
    expect(c.proof.username).toBe('mycal_1');
    expect(c.proof.mustContain).toBe(`https://anchorid.net/resolve/${uuid}`);
    // The old "failed" verdict came from a verifier that could never succeed;
    // the rebuilt claim starts clean, with its original filing date kept.
    expect(c.status).toBe('self_asserted');
    expect(c.failReason).toBeUndefined();
    expect(c.createdAt).toBe('2026-02-01T18:49:59.239Z');
    expect(c.lastCheckedAt).toBeTruthy();
    await clearAllTestData();
  });

  it('drops the legacy entry when an x:<handle> claim already exists, and verifies that one', async () => {
    await clearAllTestData();
    const uuid = crypto.randomUUID();
    await createMockProfile({ uuid });

    const real = {
      id: 'x:mycal_1',
      type: 'x',
      url: 'https://x.com/mycal_1',
      status: 'verified',
      proof: {
        kind: 'x_profile',
        username: 'mycal_1',
        url: 'https://x.com/mycal_1',
        mustContain: `https://anchorid.net/resolve/${uuid}`,
      },
      createdAt: '2026-08-22T00:00:00.000Z',
      updatedAt: '2026-08-22T00:00:00.000Z',
      verifiedAt: '2026-08-22T00:00:00.000Z',
    };
    await setKV(claimsKey(uuid), JSON.stringify([legacyClaim(uuid), real]));

    const res = await verify(uuid, 'social:x.com/mycal_1', '198.51.100.52');
    expect(res.status).toBe(503);

    const stored = await getKVJson(claimsKey(uuid));
    expect(stored).toHaveLength(1);
    expect(stored[0].id).toBe('x:mycal_1');
    // Transient result: the real claim keeps its verified status.
    expect(stored[0].status).toBe('verified');
    expect(stored[0].verifiedAt).toBe(real.verifiedAt);
    await clearAllTestData();
  });

  it('leaves an unparseable x.com claim alone rather than half-upgrading it', async () => {
    await clearAllTestData();
    const uuid = crypto.randomUUID();
    await createMockProfile({ uuid });
    // /home is a reserved route, not an account: buildXClaim returns null.
    const bogus = { ...legacyClaim(uuid), id: 'social:x.com/home', url: 'https://x.com/home',
      proof: { ...legacyClaim(uuid).proof, url: 'https://x.com/home' } };
    await setKV(claimsKey(uuid), JSON.stringify([bogus]));

    // Falls through to the profile_page verifier; we only care that the
    // stored record was not rewritten into an X claim.
    await verify(uuid, 'social:x.com/home', '198.51.100.53');
    const stored = await getKVJson(claimsKey(uuid));
    expect(stored).toHaveLength(1);
    expect(stored[0].id).toBe('social:x.com/home');
    expect(stored[0].proof.kind).toBe('profile_page');
    await clearAllTestData();
  });
});

describe('Admin: change login email', () => {
  // The admin POST handler always supported is_email_update on a profile that
  // already had an email, but the form was only rendered for profiles with
  // none, and the handler left the previous mapping in place — so the old
  // address kept opening the profile forever and a swap between two profiles
  // was impossible. Locks: the form renders when an email exists, a change
  // retires the old mapping(s), retirement is value-checked, and an address
  // owned by another profile is still refused.
  async function changeEmail(uuid: string, email: string, ip: string) {
    const { headers, csrfToken } = await withAdminSessionAndCsrf();
    const fd = new FormData();
    fd.append('_csrf', csrfToken);
    fd.append('is_email_update', '1');
    fd.append('email', email);
    return SELF.fetch(createTestRequest(`https://anchorid.net/admin/save/${uuid}`, {
      method: 'POST', headers, body: fd, redirect: 'manual', ip,
    }));
  }

  it('renders the change form on a profile that already has an email', async () => {
    await clearAllTestData();
    const { uuid } = await createMockProfile({ email: 'has@example.com' });
    const { headers } = await withAdminSessionAndCsrf();
    const res = await SELF.fetch(createTestRequest(`https://anchorid.net/admin/edit/${uuid}`, { headers, ip: '198.51.100.81' }));
    expect(res.status).toBe(200);
    const html = await res.text();
    expect(html).toContain('Change Login Email');
    expect(html).toContain('name="is_email_update"');
    await clearAllTestData();
  });

  it('changing the email retires the old mapping and records the new one', async () => {
    await clearAllTestData();
    const oldEmail = 'old@example.com', newEmail = 'new@example.com';
    const { uuid, emailHash: oldLegacy } = await createMockProfile({ email: oldEmail });
    // Simulate a profile that has logged in since the pepper went live: the
    // live key is peppered, the pointer names it, and the legacy key is gone.
    await lookupEmailUuid(env as any, oldEmail);
    const oldPeppered = await emailIndexHash(env as any, oldEmail);
    expect(await env.ANCHOR_KV.get(`email:${oldPeppered}`)).toBe(uuid);

    const res = await changeEmail(uuid, newEmail, '198.51.100.82');
    expect(res.status).toBe(303);
    expect(res.headers.get('location')).toContain('success=email_changed');

    const newHash = await emailIndexHash(env as any, newEmail);
    expect(await env.ANCHOR_KV.get(`email:${newHash}`)).toBe(uuid);
    expect(await env.ANCHOR_KV.get(emailPointerKey(uuid))).toBe(newHash);
    // Old address no longer opens the profile, under either hash.
    expect(await env.ANCHOR_KV.get(`email:${oldPeppered}`)).toBeNull();
    expect(await env.ANCHOR_KV.get(`email:${oldLegacy}`)).toBeNull();
    expect((await lookupEmailUuid(env as any, oldEmail)).uuid).toBeNull();
    expect((await lookupEmailUuid(env as any, newEmail)).uuid).toBe(uuid);

    const profile = await getKVJson(`profile:${uuid}`);
    expect(profile._emailHash).toBe(newHash);
    const audit = await getKVJson(`audit:${uuid}`);
    expect(audit.some((e: any) => /Email changed/.test(e.summary))).toBe(true);
    await clearAllTestData();
  });

  it('works on a profile whose document lost _emailHash but still has a live index key', async () => {
    // The 2026-01 early-signup shape: index says yes, document says no.
    await clearAllTestData();
    const orphanEmail = 'orphan@example.com';
    const { uuid } = await createMockProfile({});
    const peppered = await emailIndexHash(env as any, orphanEmail);
    await env.ANCHOR_KV.put(`email:${peppered}`, uuid);
    await env.ANCHOR_KV.put(emailPointerKey(uuid), peppered);

    const res = await changeEmail(uuid, 'fresh@example.com', '198.51.100.83');
    expect(res.status).toBe(303);
    expect(res.headers.get('location')).toContain('success=email_changed');
    expect(await env.ANCHOR_KV.get(`email:${peppered}`)).toBeNull();
    expect((await lookupEmailUuid(env as any, 'fresh@example.com')).uuid).toBe(uuid);
    await clearAllTestData();
  });

  it('never deletes a previous-hash key that now belongs to another profile', async () => {
    await clearAllTestData();
    const shared = 'moved@example.com';
    const { uuid: a, emailHash: sharedLegacy } = await createMockProfile({ email: shared });
    const { uuid: b } = await createMockProfile({});
    // The address has since been re-pointed at profile b (document on a is stale).
    await env.ANCHOR_KV.put(`email:${sharedLegacy}`, b);

    const res = await changeEmail(a, 'a-new@example.com', '198.51.100.84');
    expect(res.status).toBe(303);
    expect(await env.ANCHOR_KV.get(`email:${sharedLegacy}`)).toBe(b);
    expect((await lookupEmailUuid(env as any, 'a-new@example.com')).uuid).toBe(a);
    await clearAllTestData();
  });

  it('refuses an address that belongs to another profile, changing nothing', async () => {
    await clearAllTestData();
    const { uuid: a, emailHash: aHash } = await createMockProfile({ email: 'a@example.com' });
    const { uuid: b } = await createMockProfile({ email: 'b@example.com' });

    const res = await changeEmail(a, 'b@example.com', '198.51.100.85');
    expect(res.status).toBe(303);
    expect(res.headers.get('location')).toContain('error=email_exists');
    expect(await env.ANCHOR_KV.get(`email:${aHash}`)).toBe(a);
    expect((await lookupEmailUuid(env as any, 'b@example.com')).uuid).toBe(b);
    expect((await getKVJson(`profile:${a}`))._emailHash).toBe(aHash);
    await clearAllTestData();
  });
});

describe('Login responses stay indistinguishable, with a standing rate-limit hint', () => {
  // The per-email login limit fails SILENTLY by design (anti-enumeration).
  // That cost a real user 40 minutes on 2026-08-22: three sends looked
  // identical to zero sends. The fix is a hint that appears on EVERY
  // outcome, so the page still reveals nothing about the address while
  // telling a legitimate user why an email might not arrive. These tests
  // lock both halves: the hint is always present, and the bodies for
  // "unknown email" and "rate limited" are byte-identical.
  async function postLogin(email: string, ip: string): Promise<Response> {
    const csrf = 'test-csrf-token-login-hint';
    const fd = new FormData();
    fd.append('email', email);
    fd.append('_csrf', csrf);
    return SELF.fetch(createTestRequest('https://anchorid.net/login', {
      method: 'POST',
      headers: { 'Cookie': `anchor_csrf=${csrf}` },
      body: fd,
      ip,
    }));
  }

  it('shows the hint on the form and on every submit outcome, identically', async () => {
    await clearAllTestData();

    const form = await SELF.fetch(createTestRequest('https://anchorid.net/login', { ip: '198.51.100.91' }));
    expect(await form.text()).toContain('3 links per address per hour');

    // Unknown email.
    const unknown = await postLogin('nobody@example.com', '198.51.100.92');
    expect(unknown.status).toBe(200);
    const unknownBody = await unknown.text();
    expect(unknownBody).toContain('at most 3 links per address per hour');

    // Same email pushed past the per-email limit (LOGIN_RL_PER_HOUR).
    let limitedBody = '';
    for (let i = 0; i < 5; i++) {
      const r = await postLogin('nobody@example.com', '198.51.100.93');
      expect(r.status).toBe(200);
      limitedBody = await r.text();
    }
    // Rate-limited response is byte-identical to the unknown-email response.
    expect(limitedBody).toBe(unknownBody);

    await clearAllTestData();
  });
});

