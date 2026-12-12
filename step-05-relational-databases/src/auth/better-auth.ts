import { betterAuth } from "better-auth";
import type { JWTPayload } from "jose";
import { createAuthPlugins } from "./config.js";

export interface VerifiedCaller {
  userId: string;
  orgId: string;
  orgName: string;
  role: string;
  email: string;
  userName: string;
}

export interface CompanyMember {
  userId: string;
  name: string;
  email: string;
  role: string;
  joinedAt: string;
}

/**
 * Finds the user's earliest organization membership in D1, if any exists.
 */
async function findPrimaryOrganizationId(
  authDb: D1Database,
  userId: string,
): Promise<string | undefined> {
  const row = await authDb
    .prepare(
      `SELECT organizationId FROM member WHERE userId = ?1 ORDER BY createdAt ASC LIMIT 1`,
    )
    .bind(userId)
    .first<{ organizationId: string }>();

  return row?.organizationId;
}

/**
 * Ensures every newly created user gets a personal company (tenant) with `admin` role.
 */
async function ensurePersonalOrganization(
  authDb: D1Database,
  user: { id: string; name: string },
): Promise<string> {
  const existing = await findPrimaryOrganizationId(authDb, user.id);
  if (existing) {
    return existing;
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
  ]);

  return orgId;
}

export interface CreateAuthOptions {
  cimdFetcher?: typeof fetch;
}

/**
 * Builds a Better Auth instance bound to the Worker's D1 `AUTH_DB` and secrets.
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
            const primaryOrgId = await findPrimaryOrganizationId(
              env.AUTH_DB,
              session.userId,
            );
            if (primaryOrgId) {
              return {
                data: {
                  ...session,
                  activeOrganizationId: primaryOrgId,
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

          // Check how many companies the user belongs to. If 0 or 1, auto-select
          // their personal company on the session so they go straight to /consent.
          const memberships = await env.AUTH_DB.prepare(
            `SELECT organizationId FROM member WHERE userId = ?1 ORDER BY createdAt ASC LIMIT 2`,
          )
            .bind(user.id)
            .all<{ organizationId: string }>();

          const rows = memberships.results ?? [];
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
 * Resolves the caller's identity and *live* company role from D1 on every
 * `/mcp` request so removing or demoting a user takes effect immediately.
 */
export async function resolveVerifiedCaller(
  authDb: D1Database,
  claims: JWTPayload,
): Promise<VerifiedCaller | null> {
  const userId = typeof claims.sub === "string" ? claims.sub : undefined;
  const orgId = typeof claims.org_id === "string" ? claims.org_id : undefined;

  if (!userId || !orgId) {
    return null;
  }

  const row = await authDb
    .prepare(
      `SELECT m.role AS role, o.name AS orgName, u.email AS email, u.name AS userName
       FROM member m
       JOIN organization o ON o.id = m.organizationId
       JOIN user u ON u.id = m.userId
       WHERE m.organizationId = ?1 AND m.userId = ?2
       LIMIT 1`,
    )
    .bind(orgId, userId)
    .first<{
      role: string;
      orgName: string;
      email: string;
      userName: string;
    }>();

  if (!row) {
    return null;
  }

  return {
    userId,
    orgId,
    orgName: row.orgName,
    role: row.role,
    email: row.email,
    userName: row.userName,
  };
}

/**
 * Lists all members in the caller's company from D1.
 */
export async function listCompanyMembers(
  authDb: D1Database,
  orgId: string,
): Promise<CompanyMember[]> {
  const result = await authDb
    .prepare(
      `SELECT m.userId AS userId, u.name AS name, u.email AS email, m.role AS role, m.createdAt AS joinedAt
       FROM member m
       JOIN user u ON u.id = m.userId
       WHERE m.organizationId = ?1
       ORDER BY m.createdAt ASC`,
    )
    .bind(orgId)
    .all<CompanyMember>();

  return result.results ?? [];
}
