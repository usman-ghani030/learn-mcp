import { betterAuth } from "better-auth";
import { DomainValidationError } from "../db/client.js";
import { createAuthPlugins } from "./config.js";

export interface CompanySummary {
  orgId: string;
  orgName: string;
  slug: string;
  role: string;
  tier: string;
  isActive: boolean;
}

export interface InvitationResult {
  invitationId: string;
  orgId: string;
  email: string;
  role: string;
  expiresAt: string;
}

async function findUserMemberships(
  authDb: D1Database,
  userId: string,
): Promise<Array<{ organizationId: string }>> {
  const res = await authDb
    .prepare(
      `SELECT organizationId FROM member WHERE userId = ?1 ORDER BY createdAt ASC LIMIT 2`,
    )
    .bind(userId)
    .all<{ organizationId: string }>();
  return res.results ?? [];
}

/**
 * Ensures every newly created user gets a personal shared-tier company with `admin` role.
 */
async function ensurePersonalOrganization(
  authDb: D1Database,
  user: { id: string; name: string },
): Promise<string> {
  const existing = await findUserMemberships(authDb, user.id);
  if (existing[0]?.organizationId) {
    return existing[0].organizationId;
  }

  const orgId = `org_${crypto.randomUUID().replace(/-/g, "").slice(0, 12)}`;
  const memberId = `mem_${crypto.randomUUID().replace(/-/g, "").slice(0, 12)}`;
  const now = new Date().toISOString();
  const displayName = user.name.trim() || "Personal";
  const orgName = `${displayName}'s Company`;
  const slug = `company-${user.id.slice(0, 8).toLowerCase()}-${orgId.slice(-4)}`;

  await authDb.batch([
    authDb
      .prepare(
        `INSERT INTO organization (id, name, slug, createdAt) VALUES (?1, ?2, ?3, ?4)`,
      )
      .bind(orgId, orgName, slug, now),
    authDb
      .prepare(
        `INSERT INTO member (id, organizationId, userId, role, createdAt) VALUES (?1, ?2, ?3, ?4, ?5)`,
      )
      .bind(memberId, orgId, user.id, "admin", now),
    authDb
      .prepare(
        `INSERT OR IGNORE INTO tenants (org_id, tier, database_binding, updated_at) VALUES (?1, 'shared', 'HYPERDRIVE_SHARED', ?2)`,
      )
      .bind(orgId, now),
  ]);

  return orgId;
}

export interface CreateAuthOptions {
  cimdFetcher?: typeof fetch;
}

/**
 * Builds Better Auth bound to D1 `AUTH_DB`. Leaves `activeOrganizationId` unset
 * when a user belongs to 2+ companies so `postLogin` prompts `/select-company`
 * cleanly without auto-selecting the first company or looping.
 */
export function createAuth(env: Env, options: CreateAuthOptions = {}) {
  const baseURL = env.BETTER_AUTH_URL.replace(/\/+$/, "");
  const resourceUrl = `${baseURL}/mcp`;

  return betterAuth({
    appName: "Stockroom MCP",
    baseURL,
    secret: env.BETTER_AUTH_SECRET,
    database: env.AUTH_DB,
    trustedOrigins: [baseURL, "https://claude.ai", "https://chatgpt.com"],
    emailAndPassword: {
      enabled: true,
    },
    databaseHooks: {
      user: {
        create: {
          after: async (user) => {
            await ensurePersonalOrganization(env.AUTH_DB, {
              id: user.id,
              name: user.name,
            });
          },
        },
      },
      session: {
        create: {
          before: async (session) => {
            const activeOrg = (
              session as { activeOrganizationId?: string | null }
            ).activeOrganizationId;
            if (activeOrg) {
              return;
            }
            const memberships = await findUserMemberships(
              env.AUTH_DB,
              session.userId,
            );
            // Auto-select ONLY when the user belongs to a single company;
            // multi-company users pick explicitly on /select-company.
            if (memberships.length === 1) {
              return {
                data: {
                  ...session,
                  activeOrganizationId: memberships[0].organizationId,
                },
              };
            }
          },
        },
      },
    },
    plugins: createAuthPlugins({
      resourceUrl,
      ...(options.cimdFetcher ? { cimdFetcher: options.cimdFetcher } : {}),
      postLogin: {
        page: "/select-company",
        shouldRedirect: async ({ user, session }) => {
          const activeOrgId = (
            session as { activeOrganizationId?: string | null }
          ).activeOrganizationId;

          if (activeOrgId) {
            const membership = await env.AUTH_DB.prepare(
              `SELECT id FROM member WHERE organizationId = ?1 AND userId = ?2 LIMIT 1`,
            )
              .bind(activeOrgId, user.id)
              .first<{ id: string }>();

            if (membership) {
              return false;
            }
          }

          const rows = await findUserMemberships(env.AUTH_DB, user.id);
          if (rows.length <= 1) {
            const orgId =
              rows[0]?.organizationId ??
              (await ensurePersonalOrganization(env.AUTH_DB, {
                id: user.id,
                name: user.name,
              }));
            await env.AUTH_DB.prepare(
              `UPDATE session SET activeOrganizationId = ?1 WHERE id = ?2`,
            )
              .bind(orgId, session.id)
              .run();
            return false;
          }

          return true;
        },
        consentReferenceId: async ({ user, session }) => {
          const activeOrgId = (
            session as { activeOrganizationId?: string | null }
          ).activeOrganizationId;
          if (activeOrgId) {
            const membership = await env.AUTH_DB.prepare(
              `SELECT organizationId FROM member WHERE organizationId = ?1 AND userId = ?2 LIMIT 1`,
            )
              .bind(activeOrgId, user.id)
              .first<{ organizationId: string }>();
            if (membership) {
              return membership.organizationId;
            }
          }
          return ensurePersonalOrganization(env.AUTH_DB, {
            id: user.id,
            name: user.name,
          });
        },
      },
      customAccessTokenClaims: async ({ user, referenceId }) => {
        if (!user) {
          return {};
        }

        const orgId =
          referenceId ??
          (await ensurePersonalOrganization(env.AUTH_DB, {
            id: user.id,
            name: user.name,
          }));

        return {
          org_id: orgId,
        };
      },
    }),
  });
}

/**
 * Lists all companies the authenticated user belongs to, marking the company
 * bound to their active MCP token.
 */
export async function listUserCompanies(
  authDb: D1Database,
  userId: string,
  activeOrgId: string,
): Promise<CompanySummary[]> {
  const result = await authDb
    .prepare(
      `SELECT
         o.id AS orgId,
         o.name AS orgName,
         o.slug AS slug,
         m.role AS role,
         COALESCE(t.tier, 'shared') AS tier
       FROM member m
       JOIN organization o ON o.id = m.organizationId
       LEFT JOIN tenants t ON t.org_id = o.id
       WHERE m.userId = ?1
       ORDER BY o.createdAt ASC`,
    )
    .bind(userId)
    .all<{
      orgId: string;
      orgName: string;
      slug: string;
      role: string;
      tier: string;
    }>();

  return (result.results ?? []).map((row) => ({
    ...row,
    isActive: row.orgId === activeOrgId,
  }));
}

/**
 * Creates a pending Better Auth organization invitation in D1 inside the admin's `orgId`.
 */
export async function createOrganizationInvitation(
  authDb: D1Database,
  orgId: string,
  inviterId: string,
  email: string,
  role: "member" | "admin",
): Promise<InvitationResult> {
  const normalizedEmail = email.trim().toLowerCase();

  const existingMember = await authDb
    .prepare(
      `SELECT m.id FROM member m
       JOIN user u ON u.id = m.userId
       WHERE m.organizationId = ?1 AND lower(u.email) = ?2
       LIMIT 1`,
    )
    .bind(orgId, normalizedEmail)
    .first<{ id: string }>();

  if (existingMember) {
    throw new DomainValidationError(
      "This email is already an active member of this company.",
    );
  }

  const invitationId = `inv_${crypto.randomUUID().replace(/-/g, "").slice(0, 16)}`;
  const now = new Date();
  const expiresAt = new Date(now.getTime() + 48 * 60 * 60 * 1000).toISOString();

  await authDb
    .prepare(
      `INSERT INTO invitation (id, organizationId, email, role, status, expiresAt, createdAt, inviterId)
       VALUES (?1, ?2, ?3, ?4, 'pending', ?5, ?6, ?7)`,
    )
    .bind(
      invitationId,
      orgId,
      normalizedEmail,
      role,
      expiresAt,
      now.toISOString(),
      inviterId,
    )
    .run();

  return {
    invitationId,
    orgId,
    email: normalizedEmail,
    role,
    expiresAt,
  };
}

/**
 * Removes a member strictly from the caller's `orgId` and clears any cached
 * `activeOrganizationId` on their sessions so their next `/mcp` call fails with 403.
 */
export async function removeOrganizationMember(
  authDb: D1Database,
  orgId: string,
  targetEmail: string,
  actingUserId: string,
): Promise<{ removedEmail: string; removedUserId: string }> {
  const normalizedEmail = targetEmail.trim().toLowerCase();

  const target = await authDb
    .prepare(
      `SELECT m.id AS memberId, m.userId AS userId, m.role AS role, u.email AS email
       FROM member m
       JOIN user u ON u.id = m.userId
       WHERE m.organizationId = ?1 AND lower(u.email) = ?2
       LIMIT 1`,
    )
    .bind(orgId, normalizedEmail)
    .first<{ memberId: string; userId: string; role: string; email: string }>();

  if (!target) {
    throw new DomainValidationError("Member not found.");
  }

  if (target.userId === actingUserId) {
    throw new DomainValidationError(
      "Admins cannot remove themselves while signed in.",
    );
  }

  await authDb.batch([
    authDb
      .prepare(`DELETE FROM member WHERE organizationId = ?1 AND id = ?2`)
      .bind(orgId, target.memberId),
    authDb
      .prepare(
        `UPDATE session SET activeOrganizationId = NULL
         WHERE userId = ?1 AND activeOrganizationId = ?2`,
      )
      .bind(target.userId, orgId),
  ]);

  return {
    removedEmail: target.email,
    removedUserId: target.userId,
  };
}

/**
 * Accepts a pending invitation only when the signed-in session user's email
 * matches the invitation email.
 */
export async function acceptOrganizationInvitation(
  authDb: D1Database,
  sessionUser: { id: string; email: string },
  invitationId: string,
): Promise<{ orgId: string; orgName: string; role: string }> {
  const inv = await authDb
    .prepare(
      `SELECT i.id, i.organizationId, i.email, i.role, i.status, i.expiresAt, o.name AS orgName
       FROM invitation i
       JOIN organization o ON o.id = i.organizationId
       WHERE i.id = ?1
       LIMIT 1`,
    )
    .bind(invitationId)
    .first<{
      id: string;
      organizationId: string;
      email: string;
      role: string | null;
      status: string;
      expiresAt: string;
      orgName: string;
    }>();

  if (!inv) {
    throw new DomainValidationError("Invitation not found.");
  }
  if (inv.status !== "pending") {
    throw new DomainValidationError("Invitation has already been used or revoked.");
  }
  if (new Date(inv.expiresAt).getTime() < Date.now()) {
    throw new DomainValidationError("Invitation has expired.");
  }
  if (sessionUser.email.trim().toLowerCase() !== inv.email.trim().toLowerCase()) {
    throw new DomainValidationError(
      "Email mismatch: sign in with the exact invited email address to accept.",
    );
  }

  const memberId = `mem_${crypto.randomUUID().replace(/-/g, "").slice(0, 12)}`;
  const role = inv.role === "admin" ? "admin" : "member";
  const now = new Date().toISOString();

  await authDb.batch([
    authDb
      .prepare(
        `INSERT OR IGNORE INTO member (id, organizationId, userId, role, createdAt)
         VALUES (?1, ?2, ?3, ?4, ?5)`,
      )
      .bind(memberId, inv.organizationId, sessionUser.id, role, now),
    authDb
      .prepare(`UPDATE invitation SET status = 'accepted' WHERE id = ?1`)
      .bind(inv.id),
  ]);

  return {
    orgId: inv.organizationId,
    orgName: inv.orgName,
    role,
  };
}
