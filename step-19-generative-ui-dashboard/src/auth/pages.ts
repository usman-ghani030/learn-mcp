function htmlPage(title: string, body: string): Response {
  const html = `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>${title} — Stockroom MCP</title>
  <style>
    :root { color-scheme: light dark; font-family: system-ui, -apple-system, sans-serif; }
    body { max-width: 440px; margin: 48px auto; padding: 0 16px; line-height: 1.5; }
    .card { border: 1px solid #cbd5e1; border-radius: 12px; padding: 24px; }
    h1 { font-size: 1.25rem; margin: 0 0 8px; }
    p.sub { color: #64748b; font-size: 0.9rem; margin: 0 0 16px; }
    label { display: block; font-size: 0.85rem; font-weight: 600; margin-top: 12px; }
    input, select { width: 100%; box-sizing: border-box; padding: 9px 10px; margin-top: 4px; border: 1px solid #94a3b8; border-radius: 8px; font-size: 0.95rem; }
    button { width: 100%; margin-top: 16px; padding: 10px 14px; border: 0; border-radius: 8px; font-size: 0.95rem; font-weight: 600; cursor: pointer; background: #2563eb; color: #fff; }
    button.secondary { background: transparent; color: inherit; border: 1px solid #94a3b8; margin-top: 8px; }
    .tabs { display: flex; gap: 8px; margin-bottom: 12px; }
    .tabs button { margin-top: 0; }
    .error { color: #dc2626; font-size: 0.9rem; margin-top: 12px; min-height: 1.2em; }
    .ok { color: #16a34a; font-size: 0.95rem; margin-top: 12px; }
    .scope { font-family: ui-monospace, monospace; background: rgba(148,163,184,0.2); padding: 2px 6px; border-radius: 4px; }
    a.link { display: inline-block; margin-top: 12px; font-size: 0.85rem; color: #2563eb; }
  </style>
</head>
<body>
  <div class="card">${body}</div>
</body>
</html>`;

  return new Response(html, {
    headers: {
      "Content-Type": "text/html; charset=utf-8",
      "Cache-Control": "no-store",
    },
  });
}

function escapeHtml(text: string): string {
  return text.replace(/[<>&"]/g, "");
}

/**
 * Serves `/login` for Better Auth's OAuth redirect when no session exists yet.
 */
export function renderLoginPage(): Response {
  return htmlPage(
    "Sign in",
    `<h1>Sign in to Stockroom</h1>
    <p class="sub">Sign in or create an account to connect your Stockroom workspace to Claude or ChatGPT.</p>
    <div class="tabs">
      <button type="button" id="tab-signin">Sign in</button>
      <button type="button" id="tab-signup" class="secondary">Create account</button>
    </div>
    <form id="auth-form">
      <div id="name-wrap" style="display:none;">
        <label for="name">Full name</label>
        <input id="name" type="text" autocomplete="name" placeholder="Usman Ghani" />
      </div>
      <label for="email">Email</label>
      <input id="email" type="email" required autocomplete="email" placeholder="you@company.com" />
      <label for="password">Password</label>
      <input id="password" type="password" required minlength="8" autocomplete="current-password" />
      <button type="submit" id="submit-btn">Sign in</button>
      <div class="error" id="error"></div>
    </form>
    <script>
      let mode = "signin";
      const form = document.getElementById("auth-form");
      const nameWrap = document.getElementById("name-wrap");
      const submitBtn = document.getElementById("submit-btn");
      const tabSignin = document.getElementById("tab-signin");
      const tabSignup = document.getElementById("tab-signup");
      const errEl = document.getElementById("error");

      function setMode(next) {
        mode = next;
        nameWrap.style.display = next === "signup" ? "block" : "none";
        submitBtn.textContent = next === "signup" ? "Create account & continue" : "Sign in";
        tabSignin.className = next === "signin" ? "" : "secondary";
        tabSignup.className = next === "signup" ? "" : "secondary";
        errEl.textContent = "";
      }
      tabSignin.onclick = () => setMode("signin");
      tabSignup.onclick = () => setMode("signup");

      form.onsubmit = async (e) => {
        e.preventDefault();
        errEl.textContent = "";
        const email = document.getElementById("email").value.trim();
        const password = document.getElementById("password").value;
        const name = document.getElementById("name").value.trim();

        const endpoint = mode === "signup" ? "/api/auth/sign-up/email" : "/api/auth/sign-in/email";
        const payload = mode === "signup" ? { name: name || email.split("@")[0], email, password } : { email, password };

        const res = await fetch(endpoint, {
          method: "POST",
          credentials: "include",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(payload),
        });
        const data = await res.json().catch(() => ({}));
        if (!res.ok) {
          errEl.textContent = data.message || data.error || "Sign in failed.";
          return;
        }
        if (window.location.search.includes("client_id=")) {
          window.location.assign("/api/auth/oauth2/authorize" + window.location.search);
          return;
        }
        const nextUrl = new URLSearchParams(window.location.search).get("next") || "/health";
        window.location.assign(nextUrl);
      };
    </script>`,
  );
}

/**
 * Serves `/select-company` so multi-company users pick which tenant the issued
 * MCP token speaks for.
 */
export function renderSelectCompanyPage(): Response {
  return htmlPage(
    "Choose Company",
    `<h1>Choose your company</h1>
    <p class="sub">Select which Stockroom workspace this MCP connection can access.</p>
    <label for="org-select">Company</label>
    <select id="org-select"></select>
    <button type="button" id="continue-btn">Continue</button>
    <div class="error" id="error"></div>
    <script>
      const select = document.getElementById("org-select");
      const errEl = document.getElementById("error");
      (async () => {
        const res = await fetch("/api/auth/organization/list", { credentials: "include" });
        const orgs = await res.json().catch(() => []);
        if (!res.ok || !Array.isArray(orgs) || orgs.length === 0) {
          errEl.textContent = "No companies found for this account.";
          return;
        }
        for (const org of orgs) {
          const opt = document.createElement("option");
          opt.value = org.id;
          opt.textContent = org.name;
          select.appendChild(opt);
        }
      })();
      document.getElementById("continue-btn").onclick = async () => {
        errEl.textContent = "";
        const organizationId = select.value;
        const setRes = await fetch("/api/auth/organization/set-active", {
          method: "POST",
          credentials: "include",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ organizationId }),
        });
        if (!setRes.ok) {
          errEl.textContent = "Could not select company.";
          return;
        }
        const params = new URLSearchParams(window.location.search);
        if (params.has("switch")) {
          params.delete("switch");
          window.location.assign("/consent?" + params.toString());
          return;
        }
        const contRes = await fetch("/api/auth/oauth2/continue", {
          method: "POST",
          credentials: "include",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            postLogin: true,
            oauth_query: window.location.search.slice(1),
          }),
        });
        const data = await contRes.json().catch(() => ({}));
        if (!contRes.ok || !data.url) {
          errEl.textContent = data.message || "Could not resume authorization.";
          return;
        }
        window.location.assign(data.url);
      };
    </script>`,
  );
}

/**
 * Serves `/consent` with a "Switch company" shortcut for multi-company sessions.
 */
export function renderConsentPage(requestUrl: URL): Response {
  const clientId = requestUrl.searchParams.get("client_id") ?? "MCP Client";
  const scopeRaw = requestUrl.searchParams.get("scope") ?? "sales:read sales:write";
  const scopes = scopeRaw
    .split(/\s+/)
    .filter(Boolean)
    .map((s) => `<span class="scope">${escapeHtml(s)}</span>`)
    .join(" ");

  const switchParams = new URLSearchParams(requestUrl.search);
  switchParams.set("switch", "1");

  return htmlPage(
    "Authorize MCP Client",
    `<h1>Authorize connection</h1>
    <p class="sub"><strong>${escapeHtml(clientId)}</strong> wants access to your Stockroom workspace.</p>
    <p>Requested permissions: ${scopes}</p>
    <button type="button" id="allow-btn">Allow access</button>
    <button type="button" id="deny-btn" class="secondary">Deny</button>
    <a class="link" href="/select-company?${escapeHtml(switchParams.toString())}">Switch active company</a>
    <div class="error" id="error"></div>
    <script>
      const errEl = document.getElementById("error");
      async function sendConsent(accept) {
        errEl.textContent = "";
        const res = await fetch("/api/auth/oauth2/consent", {
          method: "POST",
          credentials: "include",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            accept,
            oauth_query: window.location.search.slice(1),
          }),
        });
        const data = await res.json().catch(() => ({}));
        if (!res.ok || !data.url) {
          errEl.textContent = data.message || data.error || "Consent request failed.";
          return;
        }
        window.location.assign(data.url);
      }
      document.getElementById("allow-btn").onclick = () => sendConsent(true);
      document.getElementById("deny-btn").onclick = () => sendConsent(false);
    </script>`,
  );
}

/**
 * Serves `/accept-invitation?id=...` so a signed-in user matching the invitation
 * email can accept their membership directly in the browser.
 */
export function renderAcceptInvitationPage(requestUrl: URL): Response {
  const inviteId = requestUrl.searchParams.get("id") ?? "";
  return htmlPage(
    "Accept Company Invitation",
    `<h1>Accept Stockroom invitation</h1>
    <p class="sub">Sign in with your invited email, then click Accept below.</p>
    <button type="button" id="accept-btn">Accept invitation</button>
    <a class="link" id="login-link" href="/login?next=${encodeURIComponent(requestUrl.pathname + requestUrl.search)}">Need to sign in first?</a>
    <div class="error" id="error"></div>
    <div class="ok" id="ok"></div>
    <script>
      const inviteId = ${JSON.stringify(inviteId)};
      const errEl = document.getElementById("error");
      const okEl = document.getElementById("ok");
      document.getElementById("accept-btn").onclick = async () => {
        errEl.textContent = "";
        okEl.textContent = "";
        const res = await fetch("/api/invitations/accept", {
          method: "POST",
          credentials: "include",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ invitationId: inviteId }),
        });
        const data = await res.json().catch(() => ({}));
        if (!res.ok) {
          errEl.textContent = data.error || "Could not accept invitation.";
          return;
        }
        okEl.textContent = "Joined " + data.orgName + " as " + data.role + ". You can now connect in Claude or ChatGPT.";
      };
    </script>`,
  );
}
