# Memory Index

Canonical cross-session memory for this repo. Read at session start if your harness does not auto-load it. Add only verified, durable facts — no absolute machine paths, no session checkpoints.

## Project conventions
- [project] Always create a new dedicated branch for major code changes → project-conventions.md

## Verified gotchas
- **Database pooling:** do not initialize a standard DB pool; serverless limits cause timeouts. Import the Supabase adapters from `src/lib/supabase.ts`.
- **Razorpay webhooks:** verify the HMAC against the raw request body, never a JSON-parsed string.
- **Styling:** Tailwind v4. Design tokens live in `src/app/globals.css` via `@theme`; `tailwind.config.js` is not the token source.
- **Verification:** `npm run lint` is ESLint only; type errors are caught by `npm run typecheck` (or `npm run build`).
- **Owner order list cap:** `/admin/orders` and the 15 s `getOrdersForOwner` poll return only the 50 newest rows. E2E specs must scope themselves with `?q=<fixture-prefix>` or the seeded order falls out of the window/poll cursor under suite load.
- **Fee config cache:** `getCachedDeliveryFeeConfig` is `unstable_cache` (tags `settings`,`delivery-fee`, stale-while-revalidate, on-disk in dev). After seeding `app_settings`, call `/api/e2e/rate-limit-reset` (it now purges those tags with `{ expire: 0 }`) or the next render serves the old fee.
- **Owner release-window test timing:** a confirmed order is hidden until `created_at + CANCEL_FREE_WINDOW_SECONDS` (app clock) and the bell surfaces it on its next 15 s poll, so its toast can land ~50 s after creation; allow 60 s in E2E.
- **Rider broadcast modal:** any unassigned preparing/ready order pops a full-screen overlay that intercepts clicks on the rider page. Specs should dismiss it via `broadcast-reject-btn` (rejection rows only; order untouched).

## Critical entry points
- Auth guard: `src/middleware.ts`
- Supabase clients: `src/lib/supabase.ts`, `src/lib/supabaseAdmin.ts`
- Razorpay webhook: `src/app/api/webhooks/razorpay/route.ts`
- Cart state machine: `src/hooks/useCart.ts`
