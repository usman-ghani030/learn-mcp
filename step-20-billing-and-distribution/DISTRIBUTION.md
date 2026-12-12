# Stockroom Distribution & Directory Submission Pack (`learn-mcp-step-20`)

Prepared for **Claude Connectors Directory** and **ChatGPT Plugin Directory** review, alongside custom-connector enterprise deployment.

---

## 1. Public Listing vs Custom Connector Decision

- **Use Public Directory Listing** (`claude.ai` Connectors Directory / ChatGPT Plugins) when onboarding self-serve small distributors discovery-first with OAuth 2.1 + reviewer test account.
- **Use Custom Connector (`https://learn-mcp-step-20.otc-usman.workers.dev/mcp` or customer custom domain)** when deploying privately for a single enterprise tenant behind company SSO (`@better-auth/sso` / custom domain) or bespoke Neon database isolation.

---

## 2. ChatGPT Directory Monetization Compliance (OpenAI Guidelines Section 5.1)

OpenAI's plugin guidelines prohibit listed ChatGPT plugins from promoting paid upgrades, displaying pricing tables, or linking directly to Checkout flows in chat or widgets.
- **Environment toggle (`CHATGPT_LISTING_MODE=true`):**
  - Keeps server-side `CompanyBilling` Durable Object monthly usage limits strictly active.
  - `get_my_plan` renders active quota usage cleanly while suppressing paid plan pricing cards and external Stripe Checkout links (`listingMode: true`).
  - `request_plan_upgrade` returns a clear compliance refusal instructing users to manage billing on Stockroom's web portal instead of chat.
- For **claude.ai / Claude Desktop / direct custom connectors**, set `CHATGPT_LISTING_MODE=false` so `request_plan_upgrade` returns URL-mode elicitation (`elicitUrl`) / clickable Stripe Checkout URLs outside the chat.

---

## 3. Claude Connectors Directory Pre-Flight Checklist

Matches `.claude/skills/build-mcp-app/references/directory-checklist.md`:

| Area | Requirement | Status in Stockroom |
| --- | --- | --- |
| **Auth** | OAuth 2.1 DCR / CIMD (`/.well-known/oauth-authorization-server`), never static bearer | Ready (`@better-auth/oauth-provider` + `@better-auth/cimd`) |
| **Tool Annotations** | `title`, `readOnlyHint`, `destructiveHint`, `idempotentHint`, `openWorldHint` | Ready on all 37 registered tools |
| **Tool Names** | <= 64 chars, snake_case | Verified (`<= 30` chars) |
| **Widget Layout** | Inline height <= 500px, no nested scroll traps, accessible contrast, light+dark | Ready (`src/styles.css`, `useMcpAppWidget`) |
| **Theming & Host Links** | `<meta name="color-scheme" content="light dark">`, `applyHostStyleVariables`, `app.openLink` | Ready (`mcp-app-host.ts`) |
| **Widget CSP** | Strict `connectDomains: []`, `resourceDomains: []` | Ready (`src/resources/ui.ts`) |
| **Screenshots** | 3–5 cropped PNGs >= 1000px wide, no user prompt text in frame | Capture after final UI styling pass |

---

## 4. Draft Privacy Policy & Terms of Service (Summary)

### Privacy Policy (Draft)
- **Controller:** Stockroom Back-Office Software (`privacy@stockroom.example.com`).
- **Data Processed:** Organization sign-in identity (`Better Auth` in Cloudflare D1), business catalog/order records (`Neon Postgres` under strict per-tenant RLS), short-lived order drafts (`UserState` Durable Object, 24h auto-expiry), and monthly call counters (`CompanyBilling` Durable Object).
- **Telemetry & Secrets:** Structured logs omit secrets, payment card numbers, OAuth tokens, and full customer emails/phones (`src/security/secrets.ts`). Payment card handling is delegated 100% to **Stripe Checkout** outside chat.
- **Retention & Deletion:** Tenants may cancel subscriptions or request account/data deletion at any time.

### Terms of Service (Draft)
- **Plans:** Free Starter (`100` calls/mo, `$0`), Stockroom Pro (`1,000` calls/mo, `$29/mo`), Stockroom Team (`5,000` calls/mo, `$99/mo`).
- **Usage Limits:** Enforced deterministically on the server per company (`org:<orgId>`). Exceeding limits pauses additional paid/analytics tool calls until reset or upgrade.
- **Safety & Confirmations:** Destructive operations (order cancellation, bulk replacement, member removal, heavy multi-year reports) require explicit confirmation.

---

## 5. Reviewer Test Account Plan

- **MCP URL:** `https://learn-mcp-step-20.otc-usman.workers.dev/mcp`
- **Reviewer Account:** `companya@mail.com` (Company: `company a's Company`, role `admin`, seeded with 12 orders, 8 products, 6 customers, and policy passages)
- **Stripe Testing Notes:** Server runs **Stripe Test Mode** (`sk_test_...`). Reviewers testing upgrades in non-ChatGPT clients use Stripe's official test card (`4242 4242 4242 4242`) on external Stripe Checkout; webhook updates plan only after signature verification.

---

## 6. Still Missing Before Public Directory Submission

1. Replace placeholder custom domain (`mcp.stockroom.example.com`) + host Privacy Policy & Terms URLs on a verified HTTPS origin.
2. Add live Stripe `STRIPE_SECRET_KEY` (`sk_test_...` / `sk_live_...`) & `STRIPE_WEBHOOK_SECRET` (`whsec_...`) in Cloudflare Workers secrets pointing `https://<domain>/webhooks/stripe` to your Stripe Dashboard webhook endpoint.
3. Capture 3–5 clean, cropped `>= 1000px` wide screenshots showing **only** the app widgets (excluding prompt chrome) for directory upload.
