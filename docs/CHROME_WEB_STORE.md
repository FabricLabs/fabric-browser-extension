# Chrome Web Store — Fabric Passport

Copy-paste pack for [Chrome Web Store Developer Dashboard](https://chrome.google.com/webstore/devconsole).
Do not upload `*.pem`, `*.crx`, or `zip/*.zip` to git. Chrome signs the item; local packing keys stay off-repo.

**Package:** `npm run package` → `zip/fabric-passport-v0.1.0.zip` (from `dist/`, test harness pages stripped).  
**Playnet publish (local Hub Documents + sibling `/downloads/extension/`):** `npm run playnet:publish` (or `publish:builds` / `sync:hub-downloads` separately).  
**Listing graphics:** `npm run store:assets` writes `store/`.  
**Privacy URL (after Hub deploy):** `https://hub.fabric.pub/passport-privacy.html`  
Canonical policy: [`docs/privacy-policy.md`](privacy-policy.md) · hosted HTML: [`store/privacy.html`](../store/privacy.html) (copy onto Hub as `assets/passport-privacy.html`).

Until that Hub path is live, host `store/privacy.html` on any HTTPS origin you control and paste that URL. GitHub blob pages are a weak choice; reviewers want a stable, dedicated policy page.

---

## Before you click Publish

1. Chrome Web Store **developer account** ($5 once). Publisher name **Fabric Labs**.
2. Verify **hub.fabric.pub** in Search Console if you want the official-URL badge.
3. Deploy `store/privacy.html` → `https://hub.fabric.pub/passport-privacy.html`.
4. `npm run store:assets` (icons + promo + screenshots).
5. `npm run package` and upload the zip from `zip/`.
6. Prefer **Trusted testers** for the first review, then public.

Outstanding product caveats (do not claim otherwise in the listing): Passport does not see HTTP 402 invoices yet (no page-world reporter) and never pays one — see [`docs/OUTSTANDING.md`](OUTSTANDING.md).

---

## Product / listing tab

### Name
```
Fabric Passport
```
Must match `src/manifest.json` `"name"`. Not `@fabric/passport` (npm name stays that).

### Summary (manifest description, ≤132 characters — already in the zip)
```
Sign in to Fabric websites with your own cryptographic identity. Create, restore, and link signers — each key stays where it is.
```

### Detailed description
```
Fabric Passport is a Chromium identity wallet for the Fabric network. Create or restore a cryptographic identity on this computer, then use it to sign in to Fabric websites and to link other signers (another Passport, Fabric Hub, or GoonCitizen). Each keeps its own key; a linked signer may ask you to sign, and you approve each request.

Keys never leave the extension unless you export a backup. Sign-in, linking, and signing requests only sign after you approve. Public hubs must be HTTPS; cleartext http:// is for a Hub you run locally (loopback) or one you add by exact origin under Trusted hubs and grant access to (meant for your local network; that traffic is not encrypted).

What you can do
• Create a new identity (seed + password) or restore from an existing seed
• Sign in to Fabric sites with Passport: each sign-in names the site your browser shows, and you approve it
• Link signers by comparing a six-digit code, choose what each may ask for, and answer their requests from a notification
• Connect & register with a Fabric Hub you choose (default https://hub.fabric.pub)
• Optional Bitcoin addresses and Hub wallet actions derived from the same identity

What this is not
• Not a general password manager, ad blocker, or page scraper
• Not a custodial account at Fabric Labs — we never receive your seed
• Not required to talk to relay.goon.vc; that host is only one possible pairing hub

Language: English. Category: Productivity. Content rating: not mature.
```

### Category
**Productivity**

### Language
**English (United States)**

### Graphic assets (upload from `store/`)

| Dashboard field | File | Size |
| --- | --- | --- |
| Store icon | `store/icons/icon-128.png` | 128×128 PNG (Fabric lettermark, full-bleed) |
| Extra icon (if asked) | `store/icons/icon-512.png` | 512×512 PNG |
| Screenshot 1 | `store/screenshots/01-welcome-1280x800.png` | 1280×800 |
| Screenshot 2 | `store/screenshots/02-security-1280x800.png` | 1280×800 |
| Screenshot 3 | `store/screenshots/03-site-login-1280x800.png` | 1280×800 |
| Screenshot 4 | `store/screenshots/04-device-link-1280x800.png` | 1280×800 |
| Screenshot 5 | `store/screenshots/05-hub-connect-1280x800.png` | 1280×800 |
| Small promo tile (required) | `store/promo/small-440x280.png` | 440×280 |
| Marquee (optional) | `store/promo/marquee-1400x560.png` | 1400×560 |
| Promo video | omit until you have a YouTube walkthrough | — |

Screenshots are listing boards that reproduce the real popup copy (onboarding, security warning, site login, linking, Connect & register). Screenshot 4 still draws the retired device-link screen; redraw it as Linked signers before the next upload. Replace with live captures from a load-unpacked build if you prefer; keep 1280×800, square corners, no padding.

### Homepage URL
```
https://hub.fabric.pub
```

### Support URL
```
https://github.com/FabricLabs/fabric-browser-extension/issues
```

### Official URL
`https://hub.fabric.pub` after Search Console verification.

### Mature content
**No**

### Visibility
First pass: **Trusted testers**. Then **Public**.

### Distribution
All regions.

---

## Privacy practices tab

### Single purpose
```
Let the user hold a Fabric cryptographic identity in Chromium and use it to sign in to Fabric websites and link the other signers they use (another Passport, Fabric Hub, GoonCitizen). Bitcoin addresses shown in the wallet are derived from that same identity; they are not a second product.
```

### Remote code
Select **No, I am not using remote code.**

If a reviewer asks about `wasm-unsafe-eval` in the extension CSP:
```
No remote scripts. The CSP token wasm-unsafe-eval is required to instantiate the bundled tiny-secp256k1 WebAssembly already inside the package. We do not fetch or eval code from the network.
```

### Data types (checkboxes)

Check **Yes** / collected for:

- **Personally identifiable information** — Fabric public key / identity id; labels the user types. Use: **core extension functionality**.
- **Financial and payment information** — Bitcoin addresses / xpub, sent to the Hub the user chose for Wallet features. Use: **core extension functionality**.
- **Authentication information** — sealed master key, the signers you linked and what each may ask for, pending sign-in and signing requests. Use: **core extension functionality**.
- **Web history** — only Hub origins the user Connects to and the origin of a Fabric sign-in prompt they see. Not a log of all browsing. Use: **core extension functionality**.
- **User activity** — last-activity timestamp (local, for auto-lock). Use: **core extension functionality**.

Leave **unchecked** (not collected): Health, Personal communications, Location, Website content.

If the dashboard forces a “how used” pick for each checked type, choose **core functionality** only. Do not check analytics, advertising, or personalization.

### Limited Use certifications

Check **all** of:

- I do not sell or transfer user data to third parties outside of the approved use cases
- I do not use or transfer user data for purposes unrelated to my item’s single purpose
- I do not use or transfer user data to determine credit-worthiness or for lending purposes

### Privacy policy URL
```
https://hub.fabric.pub/passport-privacy.html
```

---

## Permission justifications

Paste into each dashboard field. Remove a permission from the manifest instead of inventing a use.

### `storage`
```
Stores the sealed identity, settings, trusted Hub origins, pending sign-in challenges, signing requests, and the signers the user linked on this profile. The master key is sealed at rest (Argon2id, or PBKDF2 where the linked core lacks it, + AES-GCM); lists that widen what Passport trusts carry a MAC keyed from it. Nothing is synced to Fabric Labs.
```

### `notifications`
```
Tells the user when something waits for them: a site asks to sign in, or a linked signer asks for a signature. Clicking it opens the Passport popup, where the user approves or declines. Also shows mesh registration results. The user can disable Chrome notifications at the OS / browser level.
```

### `offscreen`
```
Keeps a Hub WebRTC signaling helper alive in an offscreen document (chrome.offscreen reason WEB_RTC) after the Hub tab is closed, so Connect & register mesh stays up. No hidden crawling.
```

### `alarms`
```
A 5-minute keepalive alarm re-syncs Hub mesh registration from storage if the service worker was asleep, and a one-minute alarm locks Passport after the idle time the user set. Not used for tracking.
```

### `webNavigation`
```
When a page inside a frame asks to sign in, Passport reads that tab's frame list once (chrome.webNavigation.getAllFrames) to refuse a request from a frame embedded in another site. It does not listen to navigation events or record pages visited.
```

### `idle`
```
Locks Passport when the computer's screen locks (chrome.idle state "locked"). No idle times are recorded.
```

### `unlimitedStorage`
```
Keeps the sealed identity and the user's signed message history from being evicted or cut off by the default local storage quota. Nothing is synced.
```

### Host permission `https://*/*`
```
Fabric sites and Hubs are not a single domain. The content script only handles Fabric postMessage (sign-in, Hub mesh-bridge). Host access is also required so Passport can reach whatever Hub the user chose, and check which site really asked for a sign-in. We do not scrape pages or collect a general browsing history.
```

### Loopback host permissions `http://localhost/*`, `http://127.0.0.1/*`, `http://[::1]/*`
Paste the **same** text for each loopback pattern (a port-less pattern matches every port):
```
Loopback-only access so a developer or operator can use a Fabric Hub, GoonCitizen LiveRelay, or the Passport test harness on this machine, and so Passport can exchange signed delegation messages with a Fabric Hub or GoonCitizen app the user linked (cleartext HTTP is refused for public hubs). The content script still only acts on Fabric postMessage. Not used to reach the public internet over HTTP.
```

### Optional host permission `http://*/*`
```
Optional, never granted at install. When the user adds a Fabric Hub by exact http:// origin under Trusted hubs (meant for one on their local network), Passport requests access to that one host (e.g. http://192.168.1.20/*) and talks to it only if the user accepts. No content script runs there and no other http:// host is reached. Built-in hubs use HTTPS; an http:// Hub the user adds is not encrypted in transit, and the Trusted hubs panel says so.
```

---

## Account tab (developer)

| Field | Value |
| --- | --- |
| Display name | Fabric Labs |
| Email | security@fabric.pub |
| Website | https://hub.fabric.pub |
| Privacy policy (account-level, if asked) | https://hub.fabric.pub/passport-privacy.html |

---

## Reviewer notes (optional “comments to reviewer”)
```
Fabric Passport is a local identity wallet for Fabric (hub.fabric.pub). Single purpose: hold a user-controlled key and sign Fabric sign-in challenges and requests from signers the user linked, each after an in-extension approval.

Broad https://*/* is so any Fabric site can postMessage a sign-in challenge; the content script ignores everything else.

No remote code. Bundled WASM is secp256k1. Privacy policy: https://hub.fabric.pub/passport-privacy.html

Test Hub: https://hub.fabric.pub — click Connect & register in the popup after creating an identity, or use the onboarding Create New flow. Loopback http://127.0.0.1:8080 is a local Hub.
```
