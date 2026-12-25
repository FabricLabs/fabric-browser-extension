# Audit notes — `@fabric/passport`

Living list of **known issues, accepted risks, and recommendations** for the
browser extension. This is an internal posture document, not a third-party
audit report. Detail and closed items live in [SECURITY.md](SECURITY.md); the
working queue is [docs/OUTSTANDING.md](docs/OUTSTANDING.md).

Peer documents: [`@fabric/core` AUDIT.md](https://github.com/FabricLabs/fabric/blob/feature/rsi/AUDIT.md),
[`@fabric/http` AUDIT.md](https://github.com/FabricLabs/fabric-http/blob/feature/rsi/AUDIT.md),
[`@fabric/hub` AUDIT.md](https://github.com/FabricLabs/hub.fabric.pub/blob/feature/rsi/AUDIT.md).

## Release cut (2026-12-23)

Dependency upgrades and an internal review of the whole extension. Report:
[`docs/audits/2026-12-23.md`](docs/audits/2026-12-23.md).

- Every request refuses redirects. A remote peer could answer `POST /sessions/peer` with a redirect to an app on this computer, past the check that keeps remote pages from naming one.
- `tabs`, `webRequest`, and `declarativeNetRequest` are gone from the manifest, with the traffic counting and leftover header rules that used them.
- The background no longer answers datastore, settings, debug-fetch, or payment messages.
- A frame of another site inside a page gets no `PASSPORT_HELLO` answer.
- Signing and verifying a message no longer falls back to a Bitcoin node's wallet.
- `npm run typecheck` and `npm audit` run in CI.

## Release cut (2026-11-27)

Internal review of protocol, extension, and Hub integration. File Storage (page capture, the page index, and the budget agent) is compile-time off unless `PASSPORT_FILE_STORAGE=1`, so those modules are not in the release bundles.

Closed in this cut:

- Locking drops peer sessions, their keys, and open sockets. Calls and signed requests return `locked` until the next sign-in.
- A page's peer connect waits for an explicit allow before any socket or `POST /sessions/peer`. Failures before a verified peer challenge are `peer_unreachable`.
- The peer prompt says the page can act as the user until lock. The peer's `homes` list is not shown as assurance.
- A peer (v3) challenge is refused on the site sign-in path (`peer_challenge`). Replacing a pending sign-in abandons the same frame's peer socket and key.
- `X-Fabric-Identity` is not installed. Chrome's `initiatorDomains` matches subdomains and ignores port, so a rule cannot be limited to the trusted origin. (Traffic counts were removed on 2026-12-23.)
- `FABRIC_DS_SET_MASTER_KEY` is removed. Datastore re-encryption writes every row in one set and keeps the legacy key if a row cannot be opened.
- The dead content-script 402 `fetch` patch is not installed. "Pay from Fabric node" is gone. The prompt shows the BOLT11 amount.
- `@fabric/http` `authorizeRequest` caps live nonces per session, so one session cannot make every other session get 503.

Left as recorded, not built:

- `PASSPORT_HELLO` still answers with the protocol numbers. Sites need that to start sign-in. It does not include the extension version. Same class of decision as host breadth (gap #1).
- LAN `http://192.168…` sign-in, a Firefox manifest, the duplicated `createPeerRequest`, and non-hardened per-site derivation.
- `assets.pem` stays gitignored. If it is present on disk, its mode should be `0600`.

## Status (2026-12-23)

| Area | Posture |
|------|---------|
| Manifest | **MV3**, `minimum_chrome_version` 109. Permissions: `storage`, `unlimitedStorage`, `notifications`, `offscreen`, `alarms`, `webNavigation`, `idle` (exact list pinned by `tests/releaseHardening.unit.ts`) |
| Match-pattern validity | **Fixed** — no `host_permissions` / `content_scripts` / `web_accessible_resources` pattern carries an explicit port. Chrome match patterns cannot express a port and the Web Store validator rejects the upload even though Chrome is lenient at load; `http://localhost/*` + `http://127.0.0.1/*` already match every port. Regression guard: `tests/chromeStoreListing.unit.ts` |
| Host breadth | **Accepted risk, store-review relevant** — `https://*/*` in `host_permissions` **and** `content_scripts.matches` (`document_start`, `all_frames`). See Known gaps #1 |
| Hub trust boundary | Allowlist is `https://hub.fabric.pub`, `https://relay.goon.vc`, `https://hub.goon.vc`, `https://goon.vc`, plus loopback (`src/utils/fabricHubAllowlist.ts`, lockstep with `@fabric/http/functions/fabricHubAllowlist`). Users add more under **Trusted hubs**, stored in extension-origin IndexedDB (`src/utils/privateStore.ts`); a LAN `http://` hub also needs a runtime host grant (`optional_host_permissions` `http://*/*`, requested on the Save click). Cleartext network hubs require `opts.extra`. The Trusted hubs list carries an HMAC keyed from the unlocked master (locked = empty). Non-allowlisted origins are refused for pairing, delegation mail, and mesh registration (`FABRIC_HUB_REGISTER_MESH` also requires the sending tab to *be* that hub) |
| Identity signing | BIP340 Schnorr client-side; sign-in assertions and delegation frames are built by the `@fabric/core` helpers from what the browser reports, never from page fields |
| Site sign-in (Passport v2) | Any HTTPS or loopback page may ask Passport to sign in to **itself**: it posts a `PASSPORT_CHALLENGE` with a `MessagePort` after a `PASSPORT_HELLO` handshake (nothing is marked on the page, and the content script does not log). The content script forwards it only while `navigator.userActivation.isActive`. The background binds it to the origin Chrome reports, walks frame ancestors, allows one per origin at a time, rate-limits the notification, and answers only on that port. A new site gets a pairwise identity by default; the prompt names that choice. The shared account key is the opt-in |
| Linked signers | Delegation protocol on Fabric messages (`DELEGATION_*`, core `docs/DELEGATION.md`): commit-then-reveal pairing with a six-digit code, scoped and revocable grants, and every `DELEGATION_REQUEST` shown as a notification for the user to sign or decline. Records carry an HMAC keyed from the master |
| Wallet at rest | Master xprv sealed with **Argon2id (64 MiB, t=2, p=1) + AES-GCM** when the linked core's `sealMaster` reports `ARGON2_MASTER` (core `sealedBlob`); an older PBKDF2 seal is re-sealed on the next unlock. The lock password is at least 12 characters. Cached public keys are checked against the master on unlock, and a locked popup does not derive a receive address. The vault, signed-in sites, delegate bases, and trust lists live in extension-origin IndexedDB. Auto-lock runs from `chrome.alarms` and from `chrome.idle` state `locked` |
| Background datastore at rest | **Bound to unlock** — `bindDatastoreToMaster` derives the AES key from the master and re-encrypts older rows. Gap #2 below is closed |
| Content-script trust | Content scripts are untrusted relative to the background; seed material never leaves the background / popup |
| CSP | `script-src 'self' 'wasm-unsafe-eval'; object-src 'self'` — no remote code |
| Unit tests | `npm run test:unit` — Passport v2 sign-in, peer sessions, delegation, payment requests, sealed trusted lists, vault re-seal, allowlist, ARC publish/evaluate, encrypted datastore, activity auto-lock, store listing, page index and budget agent (source only; not in the release bundle) |
| Extension E2E | Playwright MV3 (`npm run test:extension`, `npm run test:ui`). Headless-shell cannot discover the MV3 service worker; this tree stages headed Chromium + `xvfb-run` |
| JSON-RPC auth gate | `npm run test:ui:release-gate` — bearer + `POST /services/rpc` per [`@fabric/http` docs/RELEASE_GATE.md](https://github.com/FabricLabs/fabric-http/blob/feature/rsi/docs/RELEASE_GATE.md) |
| npm audit | **0 findings** on 2026-12-23 (7 before, all in development tools). CI runs it. See Known gaps #3 |
| External security review | **Outstanding** before dropping “experimental” language |
| Store listing pack | Complete — [`docs/CHROME_WEB_STORE.md`](docs/CHROME_WEB_STORE.md), [`docs/privacy-policy.md`](docs/privacy-policy.md), `store/` icons + promo + 1280×800 screenshots. **Blocked on ops:** the listing privacy URL `https://hub.fabric.pub/passport-privacy.html` is not deployed |

## Known gaps (do not paper over)

1. **`https://*/*` host breadth is a product decision, not an oversight.** The
   extension injects `js/content.js` at `document_start` into `all_frames` of
   every HTTPS origin, and holds host permissions for the same. That is the
   wallet-extension norm (MetaMask ships `<all_urls>`) and it is what lets any
   Fabric site offer Passport sign-in. The costs are real and should be
   accepted deliberately rather than by default:
   - the install prompt reads *“Read and change all your data on all websites”*;
   - Chrome Web Store review is slower and stricter for broad host access, and
     needs a written justification in the listing;
   - the injected surface is far wider than the two origins the code actually
     trusts for signing.
   Options, cheapest first: (a) keep it and justify in the listing; (b) narrow
   `content_scripts` to the allowlisted hubs and move general-site detection to
   `optional_host_permissions` requested on user gesture; (c) keep broad
   injection of a minimal script that only answers `PASSPORT_HELLO`, deferring
   `content.js` to an `optional_host_permissions` grant. **Owner decision required** — do not
   change unilaterally, it is a UX/product trade, and (b)/(c) break
   “log in to any Fabric site” without a runtime prompt.
2. **Background datastore master key is bound to unlock.** Closed 2026-11-27.
   `bindDatastoreToMaster` derives the AES key from the unlocked master and
   re-encrypts older rows in one write. The store stays locked until then.
   The wallet seed is not in this store.
3. **`npm audit` is clean, partly through overrides.** The 2026-12-23 pass
   bumped webpack, its CLI and dev server, Babel, Playwright, sharp,
   css-loader, and `@types/chrome`, and removed nine unused development
   packages (sass, sinon, ts-loader, and others). Held back on purpose:
   React 19 (`semantic-ui-react` needs 18), TypeScript 7 (`ts-node`), and
   `@bitcoinerlab/secp256k1` 2 (key derivation; no advisory asks for it).
   Overrides in `package.json` (root-only in npm, so they repeat core's and http's):
   | Override | Reason | Drop when |
   |----------|--------|-----------|
   | `minimatch@>=9.0.0 <11.0.1` → `11.0.11` | GHSA-g3hv-75wg-m249 in glob / filelist trees | Those trees resolve minimatch ≥ 11.0.1 |
   | `glob@>=9.0.0 <14.0.2` → `14.0.6` | GHSA-3g3m-2fjr-6pw4 | Dependents move to glob ≥ 14.0.2 |
   | `page` → `path-to-regexp@1.9.0` | GHSA-9wv6-86v2-598j (via `@fabric/http`) | `page` ships a fixed range |
   | `renderkid` → `css-select@7.0.0`, `htmlparser2@12.0.0` | Advisories under `html-webpack-plugin` → `pretty-error` | `pretty-error` / `renderkid` update |
   Prefer upstream bumps and explicit overrides over `npm audit fix --force`.
   Re-check after each Fabric pin bump.
4. **HTTP 402 invoices are not seen.** Page `fetch` is out of reach of the
   isolated content script, so there is no reporter, and the background takes no
   payment message from content scripts. The popup prompt and its queue
   (`src/background/paymentRequests.ts`) wait for a page-world reporter.
   Passport never pays an invoice.
5. ~~**xpub travels in query strings.**~~ **Closed.** Balance, history, and
   coins send the xpubs in `POST` bodies (`src/fabric/bitcoinService.ts`).
6. ~~**Device-link `sessionId` is not bound into attest messages.**~~ **Closed**
   and superseded: device links, desktop signers, and `IdentityCrossSign` are
   gone. Linking is the delegation protocol's offer / answer / reveal, where
   each side commits its nonce before the code exists.
7. ~~**Hub login redeem treats QR `sessionId` as the capability.**~~ **Closed.**
   Passport v2 has no QR session and no `pollSecret`. A relying party issues a
   `PASSPORT_CHALLENGE`, Passport returns a `PASSPORT_ASSERTION` on the page's
   `MessagePort`, and the server redeems it with the binding secret from the
   HttpOnly cookie. `Origin` is not possession proof; the signature and the
   cookie are.
8. **MV3 service worker lifecycle.** Long-lived mesh state must survive worker
   suspension; `alarms` + the offscreen document cover the current paths, but
   there is no systematic test that state survives a forced worker teardown.
9. ~~**`webRequest` / `declarativeNetRequest`.**~~ **Closed 2026-12-23**: both
   permissions and the code that used them are removed.
10. **Other extensions can reach a loopback delegate.** Hub and GoonCitizen
   answer `/services/delegation/*` on loopback to Passport. Chrome extension
   ids stay on the configured allowlist. A `moz-extension://` origin may start
   pairing, and the first grant pins that exact origin; a later Firefox id is
   refused until the user pairs again. Every request must still be a frame
   signed by a linked key within its grant, and pairing needs the user to
   confirm the code on both sides.
11. ~~**The active Fabric node setting is not sealed.**~~ The vault and the
   active-node record moved to extension-origin IndexedDB with the trust
   lists.

## Intentional duplicates (not consolidation targets)

- `src/utils/fabricHubAllowlist.ts` mirrors
  `@fabric/http/functions/fabricHubAllowlist` for the same reason. The
  extension additionally cannot read `FABRIC_HUB_ALLOWLIST` from `process.env`
  at build time.

Changing it to a runtime `require` of the upstream package would regress
bundle size and pull Node built-ins — treat drift, not duplication, as the bug.

## Recommendations before a public store listing

- [ ] **Owner decision on Known gaps #1** (`https://*/*`) and, if kept, write
      the broad-host justification into the store listing form
- [ ] Deploy `https://hub.fabric.pub/passport-privacy.html` (source:
      `store/privacy.html`) — the listing cannot be submitted without a live
      privacy URL
- [x] Bind the background datastore key to user unlock (Known gaps #2)
- [x] Confirm whether the shipped bundle reaches `elliptic` — it no longer
      can: `crypto-browserify` is gone and no `elliptic` module is bundled
- [ ] `npm run test:all` plus `npm run test:ui:release-gate` on a clean tree
- [ ] Re-pin `@fabric/core` / `@fabric/http` to the tagged suite SHAs and
      re-run `npm audit` (0 on 2026-12-23)
- [ ] Keep the release claim scoped: browser identity + site login +
      linked signers — **not** an audited hardware-grade wallet

## Disclosure

Canonical monitored contact: **`security@fabric.pub`**. GitHub Security
Advisories are the alternate private channel. See [SECURITY.md](SECURITY.md).
