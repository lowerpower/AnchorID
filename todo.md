# AnchorID MVP TODO

> This checklist is the punch-down to reach a clean, defensible MVP.
> Boxes are intentionally small and concrete — check them aggressively.

---

## ✅ DONE (Core is Working)

- [x] Canonical UUID-based identity model
- [x] `/resolve/{uuid}` returns valid Person JSON-LD
- [x] Immutable `dateCreated`, controlled `dateModified`
- [x] Claims system with verification state
- [x] `sameAs` manual ∪ verified merge at resolve-time
- [x] Admin UI: create, edit, view profiles
- [x] KV persistence verified (remote namespace)
- [x] Build + deploy pipeline working

---

## ✅ Access & Trust (MVP Gate)

### 1. Email-based Edit Access (Magic Link)

- [x] Add email field on profile creation
- [x] Normalize + store email hash (not plaintext)
- [x] Generate one-time edit token
- [x] Email magic edit link (`/edit?token=...`)
- [x] Token expires after first use or TTL
- [x] Rate-limit token generation per email

### 2. Backup Edit Token (Recovery)

- [x] Generate backup edit token at creation
- [x] Hash + store token (never plaintext)
- [x] Display token **once** to creator
- [x] Allow token-based edit if email unavailable
- [x] Ability to rotate backup token

---

## ✅ Security Hardening

- [x] Remove admin cookie requirement for normal users
- [x] Restrict admin routes to explicit admin secret
- [x] Add CSRF protection to POST routes
- [x] Add per-IP rate limits on edit + token endpoints
- [x] Add audit log (KV) for edits

---

## ✅ UX & Polish

- [x] Inline validation errors in admin UI
- [x] Clear distinction between:
  - Manual sameAs
  - Verified sameAs
  - Published sameAs
- [x] Copy explaining identity guarantees
- [x] Success + failure states on save

---

## ✅ Docs & Provenance

- [x] `README.md` (what AnchorID is, not how to hack it)
- [x] `/docs/identity-model.md`
- [x] `/docs/threat-model.md`
- [x] `/docs/faq.md`
- [x] Explicit non-goals section (in README and About page)

## ✅ Public Pages

- [x] `/about` — What is AnchorID, how it works, philosophy
- [x] `/guide` — Canonical identity placement guide
- [x] `/privacy` — Privacy policy
- [x] `/faq` — Skeptic FAQ
- [x] Consistent navigation across all pages

---

## ✅ Organization Support

- [x] Add `Organization` to allowed `@type` set
- [x] Update `buildProfile()` to handle Person and Organization
- [x] Add `founder[]` for Organizations (references to Person UUIDs)
- [x] Add `affiliation[]` for Persons (references to Organization UUIDs)
- [x] Add `foundingDate` for Organizations
- [x] Signup: Person/Organization selector (type immutable after creation)
- [x] Edit page: conditional fields based on entity type
- [x] Setup page: shows entity type badge
- [x] `/resolve/{uuid}` works for both types

---

## 🚫 Explicit Non-Goals (For MVP)

- [x] ❌ No accounts or passwords — using magic links + backup tokens
- [x] ❌ No OAuth providers — email-based access only
- [x] ❌ No profile search or discovery — resolve by UUID only
- [x] ❌ No unauthenticated write APIs — writes require a magic-link session token or the admin token

---

## 🏁 MVP Definition of Done

- [x] A human can claim an identity via email
- [x] They can edit it securely later
- [x] They can recover access without admin help
- [x] `/resolve` output is stable, canonical, and explainable
- [x] Edit page has clear UX with field explanations
- [x] Setup flow allows immediate editing before first save
- [x] System survives hostile-but-boring internet traffic

---

_When every box above is checked, AnchorID is MVP-complete._

## ✅ **AnchorID is now MVP-complete!** 🎉

Security hardening complete as of 2026-01-24:
- ✅ Rate limiting on all endpoints (public, admin, user)
- ✅ Comprehensive security test suite (test/security.spec.ts)
- ✅ Load testing suite (test/load.spec.ts)
- ✅ Complete threat model documentation
- ✅ Security testing guide (docs/security-testing.md)

---

## ✅ Post-MVP: Security Audit Remediation (shipped 2026-08-14, PR #5)

- [x] Admin cookie replaced with opaque KV-backed session (`adminsess:`, 12h TTL,
      bound to secret fingerprint — rotating the secret revokes all sessions)
- [x] Admin secret no longer rendered into admin page JS; stored XSS in delete-confirm fixed
- [x] `canonicalizeUrl` scheme allow-list (rejects `javascript:`/`data:`/`file:` etc.),
      strips embedded credentials
- [x] GitHub claims validated as real `github.com/<username>` profiles; README checked
      on `main` and `master`
- [x] SSRF hardening: per-hop redirect revalidation, timeout, 256KB cap, IPv6/CGNAT/
      metadata/internal-TLD/trailing-dot blocks
- [x] Public profile proofs require deliberate markers (full URL, `anchorid.net/<uuid>`,
      `AnchorID: <uuid>`, `aid:<uuid>`, `urn:uuid:`) — bare UUID and reflected-URL
      proofs rejected
- [x] `/admin/backup` GET→POST+CSRF; `/admin/debug/kv` gated behind `ENABLE_ADMIN_DEBUG`
- [x] Correctness: `dateModified` advances properly, claims keys lowercased, cold-visit
      CSRF fixed, KV TTLs clamped, signup existence-oracle closed, `wrangler.toml` removed
- [x] Regression-lock suite (`test/regressions.spec.ts`)
- [x] Docs sweep: all content pages + repo docs consistent on proof marker forms

---

## 🔜 Open Follow-ups

- [x] Email index: unsalted `sha256(email)` → peppered HMAC with lazy dual-read
      migration (`src/email-index.ts`). Deployed and `EMAIL_PEPPER` set in prod
      2026-08-17 — permanent, never rotate or remove
- [x] Store the `EMAIL_PEPPER` value offline — done 2026-08-18 (pepper was rotated
      to a stored value before any keys existed under it; verified zero
      migrations/signups at rotation time). Wrangler secrets are write-only;
      the offline copy is required to ever rebuild the Worker. Keep it SEPARATE
      from backup dumps — the pepper only protects a leaked backup if they
      aren't stored together
- [x] CSP: `script-src 'unsafe-inline'` removed everywhere — per-request nonces on
      Worker-generated pages, one shared sha256 hash for the static pages' footer
      script, `'none'` for JSON/homepage. `style-src 'unsafe-inline'` remains
      (style="" attributes; CSS injection is a weak primitive — accepted)
- [x] `compatibility_date` bumped 2025-09-27 → 2026-03-10 (2026-08-18): every
      in-between flag reviewed (all node-stubs/WS/Queue/DO — irrelevant here);
      semantics verified by running the behavioral suite on workerd 1.20260310.
      Daily tests use the fast 0.8.x pool (workerd caps at 2025-09-06 — the
      miniflare warning is expected). `nodejs_compat` from the old .toml
      confirmed unnecessary (zero node: imports)
- [ ] If abuse warrants: move rate limiting to Durable Objects or the Workers
      rate-limiting binding (KV counters are non-atomic — see threat-model.md).
      Include the worker-wide X API budget `rl:xapi:<hour>` (Codex P1 on PR #8,
      2026-08-22): it is a backstop behind the per-IP/per-UUID verify limits,
      so overshoot is bounded, but it has the same read-modify-write race
- [x] Pass over existing `github`/`public` claims (2026-08-18): **zero claims
      exist in production KV** — nothing for the tightened rules to affect.
      NOTE: the audit uncovered that the test suite had wiped prod KV earlier
      the same day via `"remote": true` + the 0.12.x vitest pool (fixed in
      `e99081e`); pre-wipe claim state is unknowable but the empty result was
      verified against live endpoints too
- [x] Organization profile `4c785577-…` 404 — resolved by the 2026-08-19 restore
      (profile + 3 verified claims back in KV)
- [x] Delete the 4 test-junk profiles leaked during the 2026-08-18 incident
      (63396ed1, 6bc1cd65, 8d2933e0, d6ade89d) — done via admin UI; confirmed
      2026-09-02 (KV shows 29 profiles + 4 `deleted:` tombstones)
- [x] `scripts/restore-from-backup.py` now selects `email:` keys by *value* (the uuid
      they map to) and restores `emailkey:` pointers, with the `_emailHash`-derived key
      only as a fallback (2026-08-22). Four 2026-01 profiles had lost `_emailHash` from
      the document while their index key was live, and the 08-19 restore dropped their
      logins; re-restored by hand, and `_emailHash` written back onto `a696638c`,
      `8cbf961a`, `fe4814de` (`bbf7372e` got it via the admin email change)
- [x] Plaintext-email copy fixed everywhere (2026-09-15, `f09b6c7`): admin form,
      signup form, and the privacy page (email + IP sections, security list,
      JSON-LD abstract) now state the 7-day plaintext window for signup email and
      registration IP (spam screening) and the peppered long-term hash; privacy
      stamps + sitemap lastmod bumped, page:privacy/page:sitemap re-uploaded.
      (`profile._email` only exists if ENABLE_CLAIM_NOTIFICATIONS is ever enabled —
      not set in prod)
- [x] Login page rate-limit hint (2026-09-15, `fd67bc0`): the silent 3/hour
      per-email limit is now disclosed on the login form and on EVERY POST /login
      outcome (identical on all paths — anti-enumeration preserved; regression
      test locks byte-identical unknown-email vs rate-limited bodies). Closes the
      trap that cost 40 minutes on 2026-08-22
- [x] Signup protection (2026-12-13, PR #10, Worker `cec5ec00`): a bot made ~207
      empty profiles 2026-12-07 → 12-11 (144 of the 149 analyzed from one /24,
      4 IPs). Signup got its own limits — 3/h per IP, 5/day per /24 or /48,
      10/h worker-wide (caps run before the account lookup) — plus a honeypot
      and a 1.5 s timing trap. The junk clears itself via the nightly unverified
      purge (last batch 2026-12-17). Offered and declined for now: deferred
      profile creation (write only on link click) and Turnstile — revisit if a
      wave gets past the caps

---

## 🔁 Recurring Ops

- [x] **Cron for `npm run backup` + `npm run pages:check`** — installed 2026-09-02
      via `scripts/cron-run.sh` (fixes nvm PATH, sources `.key`, logs to `logs/`,
      alerts through the mycal-style mailer on failure — this box has no MTA).
      Daily 03:00 pages:check, weekly Sun 04:00 backup; both verified end-to-end
      in a simulated cron env. See `scripts/anchorid.crontab.example`.
      Failure emails armed 2026-09-03: `.env.cron` created (gitignored;
      `MAIL_SEND_SECRET` + `MYCAL_MAIL_ENDPOINT`) and `test-alert` delivered
      through the mycal mailer.
      Monthly heartbeat added 2026-09-15 (`a913a2b`, crontab: 1st 05:30): mails an
      ok/DEGRADED summary — flags pages:check >48h stale or newest backup >8d old —
      so a dead crontab shows up as a missing monthly email. Delivery live-tested.
      Lapsed 2026-09-30 → 12-13 when ops moved hosts; re-enabled 2026-12-13 on
      the new host with the `~/.local/opt/node` fallback (PR #9). pages:check
      passing nightly since.

- [x] **Weekly cron backup failed 2026-12-13 04:00Z** — exit 1 after 18 min,
      alert mailed, but no error in `logs/backup.log`. Cause (from wrangler
      4.86's source): remote `kv key get` exits 1 on a 404, and the per-key loop
      ran it under `set -e` with stderr to /dev/null, so any key that expired or
      was deleted between list and fetch (or any transient API error) killed the
      run silently — reproduced offline. Bulk get had never worked either
      (wrangler appends "Success!" after the JSON; >100 keys per request).
      Fixed 2026-12-15 in `scripts/backup-kv.sh` (`092a5fa`). Verified the same
      day with a manual prod run: `bulk get: 410 of 410 keys`, spot check
      passed, 12 s (was ~20 min per-key). Cross-checked against the per-key
      12-13 dump: 280/281 shared keys byte-identical (the 1 is a tombstone the
      12-14 purge legitimately rewrote), all 29 verified profiles intact

- [x] Periodic offline backup: `npm run backup` (`scripts/backup-kv.sh` — dumps
      every key to `backup/kv-<timestamp>.json`, restorable with
      `scripts/restore-from-backup.py`), or download `/admin/backup` (POST,
      profiles/claims/audit only) and store it offline, apart from the pepper.
      Weekly by cron through 2026-09-27; cron re-enabled 2026-12-13, next run
      Sun 2026-12-20. Newest 2026-12-15 (410 keys, taken by hand, ~12 s with
      bulk get).
      **Off-box since 2026-12-15:** the ops host's nightly NAS backup (a
      script outside this repo, 11:23 UTC, pull-only, never deletes) now copies
      `backup/` — the dumps only, never the repo's `.key`/`.env*` secrets — to
      the Synology. First run copied all 10 dumps (3.27 MB), sizes verified.
      The pepper stays in the password manager, off the NAS.
      The permanence promise currently rests on one KV namespace in one
      Cloudflare account — this is the disaster-recovery path for the data,
      as the offline pepper copy is for the index. Suggested cadence: monthly,
      and after any batch of new signups