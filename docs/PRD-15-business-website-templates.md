# PRD-15: Business Website Templates & One-Page Site Builder

**Product Requirements Document**
**Version:** 1.5
**Last Updated:** December 2026
**Status:** Implemented — cart/book behind `website_commerce` paid subscription (see §4.7); billing type inherited from `website_hosting`; site URL is path-based, not subdomain (see §4.1, §4.5); private owner/admin preview before the site is live (see §4.8)

---

## 1. Overview

Every business with an active `website_hosting` subscription (see [PRD-02](PRD-02-payments.md)) gets a public one-page site at `tafuta.ke/site/:business_tag`. The owner (or an admin, from the same shared form) picks a visual design from a small set of pre-built templates and fills in business content once — the template renders that content automatically. This PRD documents the template system as it actually exists: what designs are available, how content maps into them, how the page is served, and the "Locally Owned Business" badge that's part of every template.

This is a documentation-only PRD — the feature described here is already built and live. It exists to close a gap: no PRD ever specified this system, so it grew organically past what [PRD-04](PRD-04-ui-ux.md) originally sketched.

## 2. Problem Statement

PRD-04's "Website Content Editor" section describes a single generic content form — no design choice, with `[EN] [SW] [KK] [KY]` multi-language tabs. What was actually built diverged from that in two ways: it added a template picker (multiple fixed visual designs, not one generic layout) and it dropped multi-language content entirely (only `profile.en` exists; there's no Swahili/Kikamba/Kikuyu content model). Because no PRD tracked this divergence, the template system — including a WhatsApp-based ordering/booking flow that PRD-04 also never mentioned — existed only as code, discoverable by reading `frontend/src/pages/public/templates/`.

## 3. Goals

- Give an accurate, current record of the template system: the four designs, the rendering pipeline, and the data model behind them.
- Document the "Locally Owned Business" badge as a first-class, per-business flag available in every template.
- Record what was explicitly considered and set aside, so future work doesn't quietly re-litigate the same calls (see §6).
- Point at where the *next* increment of this work is already scoped, without committing to it here (see §5).

## 4. Current Implementation

### 4.1 Stack & rendering pipeline

The public site is **not** pregenerated or server-rendered. `/site/:tag` is a client-side React Router route:

- Route: `frontend/src/App.jsx` → `<Route path="/site/:tag" element={<SitePage />} />`
- Page: `frontend/src/pages/public/SitePage.jsx` fetches `GET /api/site/:tag` on mount, then picks a template component from a lookup map keyed by `business.site_template` and renders it with the fetched data as its `business` prop.
- Backend: `backend/src/routes/site.js` runs a live Postgres query per request (no caching layer), gates public access on `content_json.website_enabled` / an active `website_hosting` subscription, lets signed-in owners/staff/admins see a private preview regardless (§4.8), and returns JSON — it never renders HTML.

**Public URL format:** `https://tafuta.ke/site/:business_tag` — path-based, not subdomain. The `business_tag` slug is set once when a business is created (editable by the owner from Basic Info). There is no `{subdomain}.tafuta.ke` routing; the legacy `subdomain` DB column is no longer written or read for this purpose.

A `?template=<id>` query param on the `/site/:tag` URL overrides which design renders, without persisting anything — this is what powers the "Preview Classic / Bold / Minimal / Vibrant" links in the dashboard. These links work before the site is live, because of the private preview (§4.8).

### 4.2 Data model

Everything lives in the `businesses.content_json` JSONB column (`backend/src/db/migrations/002_create_businesses.sql`) — no dedicated tables or typed schema. Fields relevant to the site builder:

| Field | Type | Notes |
|---|---|---|
| `site_template` | string | `"classic"` \| `"bold"` \| `"minimal"` \| `"vibrant"`, default `"classic"`. Free text, not a DB-constrained enum. |
| `locally_owned` | boolean | Drives the "Locally Owned Business" badge (§4.4). Defaults to unset/false. |
| `website_enabled` | boolean \| unset | Tri-state: explicit `false` always blocks the site for the public; unset falls back to an active `website_hosting` subscription. Never blocks the private preview (§4.8). |
| `profile.en.{tagline,description,how_to_find}` | string | English-only; no other locale exists despite PRD-04's original multi-language mockup. |
| `contact.{phone,email,whatsapp,website}` | string | `website` is a single generic outbound link field — there's no dedicated Facebook/Instagram field. |
| `location.{street_address,city,region,postal_code}` | string | Freeform text entered by the owner; never geocoded or verified (see §6). |
| `hours` | object | Per-day open/close times. |
| `products[]` | array of `{id, name, type, price, description, image_url}` | `type` is `"product"` or `"service"`; both feed the WhatsApp cart/booking flow. |
| `images` / `media_primary` | object | Populated separately by the photo pipeline ([PRD-07](PRD-07-photos.md)), not edited on this form. |

### 4.3 The four templates

All under `frontend/src/pages/public/templates/`, each a self-contained React component taking a `business` prop, with hardcoded (not owner-configurable) colors:

- **Classic** (`SiteClassic.jsx`) — dark full-bleed hero image with overlaid logo/name, sticky contact bar, white body.
- **Bold** (`SiteBold.jsx`) — dark background throughout, large type, orange accent.
- **Minimal** (`SiteMinimal.jsx`) — black-and-white, single column, text-forward, alternating black/white sections.
- **Vibrant** (`SiteVibrant.jsx`) — hot-pink card-stack layout, modeled on a legacy heartofkenya.com site design the business owner supplied as a reference. Adds a live Google Maps `output=embed` iframe built from the freeform address text. *Superseded by [PRD-17](PRD-17-business-location.md):* the map is now built from owner-entered coordinates, and all four templates show it.

A shared module, `_booking.jsx`, gives every template the same WhatsApp-based commerce layer: an in-memory cart (`useCart`), a booking modal for services, and a cart drawer for products. "Checkout" and "booking" both resolve to opening a pre-filled `wa.me` link — there is no payment processing, order storage, or inventory tracking (see §6).

### 4.4 Locally Owned Business badge

A boolean flag, editable by both the business owner and an admin from the same shared **Basic Info** tab (`frontend/src/pages/dashboard/BusinessEditor.jsx` — a single component gated by `isAdminContext`, not two separate forms). When set, every template renders a badge:

- **Vibrant** — a standalone bordered card reading "Locally Owned Business" (matches the reference design's equivalent element).
- **Bold** / **Classic** — a pill alongside the existing category/region pills.
- **Minimal** — a bordered uppercase pill under the tagline.

All four use a `Heart` icon for visual consistency. The flag is exposed publicly via `GET /api/site/:tag` (`locally_owned: c.locally_owned === true`).

### 4.5 Dashboard editing flow — owner vs. admin differentiation

`BusinessEditor.jsx` is a single shared component used by two routes:

- **Owner route** — `/dashboard/businesses/:id/edit`
- **Admin route** — `/admin/businesses/:id/edit`

Both routes render the same JSX, but the component switches behaviour based on `isAdminContext = pathname.startsWith('/admin/')` — a URL check, not a role check. This matters for the website tab:

| Action | Admin (`/admin/`) | Owner (`/dashboard/`) |
|---|---|---|
| Website toggle | Toggle switch — flips `website_enabled` immediately via `PATCH /api/admin/businesses/:id/toggle-website` | Not shown if inactive. If inactive, shows "Activate Website" button that opens a payment modal. |
| Toggle when no subscription | Allowed (admin override) | N/A — owner sees payment modal instead |
| Website already live | Toggle switch visible | Green status badge + site link |
| Website off — preview | "Preview website (private)" link, plus a note that the site does **not** need to be switched on to show the customer | "Preview your website (only you can see it)" link next to "Activate Website" |

The `PATCH` toggle endpoint updates only `website_enabled` inside `content_json` using `jsonb_set` — it does not touch any other key. The main form save (`businessAPI.update`) preserves `website_enabled` from the current DB value, so saving the form after toggling never overwrites the toggle state.

Saving submits the entire `content_json` in one PUT with `website_enabled` preserved (see §4.6 for why this matters). `site_template` and `locally_owned` are plain top-level keys in that payload.

**Contact tab — website link:** The owner (or admin) picks one of three options for the public website field:

| Option | Stored as | Notes |
|---|---|---|
| No website link | nothing in `contact.website` | Default |
| Tafuta-hosted page | `contact.website = https://tafuta.ke/site/{business_tag}` | Read-only display; URL is derived from `business_tag`, no input needed |
| External website | `contact.website = <owner-entered URL>` | Owner pastes their own URL |

The "Tafuta-hosted page" option no longer prompts for a subdomain — the URL is always `tafuta.ke/site/{business_tag}`. The legacy `subdomain` DB column is left intact but is no longer written on save.

### 4.6 Website subscription lifecycle

The site is gated by an active `website_hosting` subscription. The full lifecycle:

1. **Owner activates** — on the website tab (`/dashboard/`), an inactive business shows a payment modal with a period selector (weekly / monthly / annual, matching billing types configured in admin → Services). Submitting initiates a PesaPal payment. On successful payment callback, `processCompletedPayment` auto-sets `website_enabled = true` in `content_json` and inserts an active row in `service_subscriptions`.

2. **Admin activates** — from `/admin/`, the toggle switch sets `website_enabled` directly via `PATCH /api/admin/businesses/:id/toggle-website` without requiring a payment. This is the override path for comped or manually arranged accounts.

3. **Auto-expiry** — a daily cron job at 07:00 EAT (`backend/src/cron.js → checkSubscriptionExpiry`) marks expired subscriptions as `'expired'` and, for any business whose `website_hosting` just expired, sets `website_enabled = false`. The site becomes inaccessible to visitors until renewed.

4. **Auto-invoicing** — a daily cron job at 08:00 EAT (`backend/src/services/autoInvoice.js → generateDueInvoices`) creates a pending invoice 7 days before any recurring subscription's expiry, giving the owner advance notice. The invoice description includes "Weekly renewal / Monthly renewal / Annual renewal — expires {date}" based on the subscription's billing type. SMS/email delivery is queued but delivery integration is pending (see §5).

5. **Renewal** — the owner pays the auto-invoice or returns to the payment modal. On payment completion, `processCompletedPayment` extends the existing subscription's `expiration_date` rather than inserting a new row (idempotent upsert).

Billing types supported: `weekly`, `monthly`, `annual`, `one_time`. All four are configurable in admin → Services. The "period selector" in the owner's payment modal adapts its label (Weeks / Months / Years) and summary text to the service's billing type.

### 4.7 Website Commerce — paid add-on

The WhatsApp ordering and booking layer (`_booking.jsx`) is a paid add-on, gated by an active `website_commerce` subscription. Without it the site is display-only; with it, the full commerce layer activates.

**Billing type inheritance:**

`website_commerce` always inherits the billing period of the owner's `website_hosting` subscription — it is never billed on a different cycle. In practice this means:

- The **period selector** in the checkout page (`PaymentCheckout.jsx`) and the **billing label** in the dashboard Services tab (`BusinessEditor.jsx`) both derive the billing type from `website_hosting`'s configured type, not from `website_commerce`'s own service-type definition in `system_config`.
- `processCompletedPayment` in `payments.js` overrides `website_commerce`'s billing type at subscription-creation time using the same lookup (`typeMap['website_hosting']?.billing_type`), so the stored `expiration_date` matches the hosting period.
- The admin still sets a `billing_type` on the `website_commerce` service type (required by the services form), but it is ignored at runtime in favour of the hosting type.

**How it works:**

1. Admin creates a `website_commerce` service type in admin → Services (label, price, any billing type — overridden at runtime). No code change needed.
2. Owner goes to dashboard → their business → Services tab and purchases it. The displayed billing period matches their `website_hosting` billing type. Payment follows the same PesaPal flow as `website_hosting`.
3. On successful payment, `processCompletedPayment` inserts an active `website_commerce` row in `service_subscriptions` with an expiration date matching the hosting billing period.
4. The public site endpoint (`GET /api/site/:tag`) queries for an active `website_commerce` subscription and includes `commerce_enabled: true` in the response.
5. All four templates read `commerce_enabled` from the `business` prop. When `true`:
   - **Book button** appears on each service row (sends a pre-filled WhatsApp booking message)
   - **Add to Cart button** appears on product cards
   - **Cart FAB** appears (floating cart icon, shows item count)
   - **Cart drawer** and **Booking modal** are active
6. When the subscription expires, the cron job marks it expired and `commerce_enabled` returns `false` on the next page load — buttons disappear without any template code change.

**What stays visible without the subscription:**
All contact buttons (Phone, WhatsApp, Email, website link), the business info, gallery, and hours remain fully visible. The site is still functional for discovery; it just has no ordering layer.

**Admin can also grant the subscription** directly from `/admin/businesses/:id/edit` → Services tab → Grant, without requiring the owner to pay.


### 4.8 Private preview before the site is live

**Problem it solves:** the only way to show a customer their site used to be switching `website_enabled` on — which made the site public to everyone before they had paid.

**Behaviour:** `GET /api/site/:tag` accepts an optional `Authorization` header (`optionalAuth`). If the site is not publicly live, the request still succeeds when the signed-in user is:

- a Tafuta admin (`isAdmin` in the JWT), or
- anyone with a role on the business in `user_business_roles` (owner, admin or employee).

Everyone else still gets `404 WEBSITE_DISABLED`, exactly as before.

| Requester | Site live | Site off, or business `pending`/`suspended` | Business `deleted` |
|---|---|---|---|
| Public visitor / signed out | Site shown | 404 | 404 |
| Owner, business staff, Tafuta admin | Site shown (`preview: false`) | Site shown with `preview: true` | 404 |

**Response and UI:**

- The response carries `preview: true` when it was served only because of the preview rule.
- `SitePage.jsx` shows a sticky red banner: *"Private preview — this website is NOT live yet. Only the business owner and Tafuta staff can see it."*
- Preview responses send `Cache-Control: private, no-store`. Live public responses keep normal caching.
- Every response sends `Vary: Authorization`, because the same URL can return a 404 to a visitor and a preview to the owner.

**Limitation:** the customer must be signed in to their Tafuta account to see the preview. There is no shareable, signed-out preview link.

## 5. Future / Not Yet Built

These were discussed and scoped at a high level but **not started**. Full detail is in [`docs/template-features-analysis.md`](template-features-analysis.md), written during the initial research pass on this feature area — treat this PRD as the record of what shipped, and that doc as the working notes for what's next.

- **A 5th+ template.** Low effort in the current architecture — copy an existing `.jsx` file, restyle, register it in `SitePage.jsx`'s lookup map and the dashboard's picker array. No migration needed since `site_template` is unconstrained text.
- ~~**Per-business theming (light/dark mode, custom background/accent colors).**~~ *Partly built as [PRD-18](PRD-18-website-color-palettes.md):* owners choose a color palette, and all four templates now read their colors from CSS variables. Light/dark switching and owner-picked custom colors are still not built.
- **Architectural shift to pregenerated static HTML.** The current SPA-fetch-per-visit pipeline (§4.1) does real, avoidable work for content that's otherwise static. The analysis doc recommends rendering a static HTML file per business at save time and serving it directly via Caddy from disk — the same pattern already used for photos, bypassing Node entirely. This would improve load time, SEO, and DB load, and would make theming and future templates cheaper to add. Not scoped into a concrete plan yet; open questions include whether to migrate all four existing templates or only use it going forward, and photos were explicitly agreed to stay on the current upload/serving pipeline regardless.
- **Multi-language content.** PRD-04's original `[EN][SW][KK][KY]` tabs were never built. Revisiting this would likely piggyback on whichever of the above gets built first (theming or pregeneration), since both already require touching every template.

## 6. Out of Scope

Explicit boundaries, so future work on this feature doesn't quietly grow past what's needed:

- **Owner-uploaded or marketplace templates.** The template set is a fixed, developer-maintained list. There is no plan for businesses to upload custom HTML/CSS or choose from a marketplace of third-party designs.
- **Online payment/checkout.** The `website_commerce` add-on (§4.7) is intentionally the entire extent of "commerce" on the site — a WhatsApp deep-link flow, not a payment gateway. No order persistence, no inventory tracking, no payment processing on the site itself is planned.
- **A dedicated "owner profile" content type.** The legacy reference site (Vibrant's inspiration) had a named owner photo/bio section ("Joyce Mbole Mwendwa – Business Owner"). No such field exists in `content_json`, and none is planned — `profile.how_to_find` covers the equivalent "come visit us" copy without impersonating a specific unverified person.
- **Geocoding or verified addresses.** *Superseded by [PRD-17](PRD-17-business-location.md).* `location.*` address fields stay freeform text. Map pins now come from owner-entered `location.latitude` / `location.longitude`, not from the address; no address geocoding or verification is planned.
- **SEO tooling.** No per-business meta tags, structured data (JSON-LD), sitemap entries, or social share card editor. (Pregeneration, if built per §5, would incidentally help crawlability, but that's a side effect, not a goal.)
- **Site analytics.** No visit tracking, click tracking, or conversion reporting for the public site is planned here.

## 7. Related Docs

- [PRD-02: Payments, Services & Transactions](PRD-02-payments.md) — `website_hosting` as a purchasable subscription; this PRD covers what that subscription unlocks.
- [PRD-04: UI & UX](PRD-04-ui-ux.md) — contains the original (superseded) "Website Content Editor" mockup this PRD replaces as the source of truth for this feature area.
- [PRD-07: Photos](PRD-07-photos.md) — the upload/transform pipeline that populates `images`/`media_primary`, consumed but not modified by this feature.
- [`docs/template-features-analysis.md`](template-features-analysis.md) — working notes and recommendations for the Future items in §5.
