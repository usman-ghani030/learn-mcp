/// <reference types="vite/client" />
/// <reference path="../node_modules/@cloudflare/vitest-plugin/types/cloudflare-test.d.ts" />
import { applyD1Migrations, type D1Migration } from "cloudflare:test";
import { env, exports } from "cloudflare:workers";
import { beforeAll, describe, expect, it } from "vitest";
import ciRaw from "../.github/workflows/ci.yml?raw";
import crossClientPlanRaw from "../CROSS-CLIENT-TEST-PLAN.md?raw";
import pkg from "../package.json" with { type: "json" };
import releaseChecklistRaw from "../RELEASE-CHECKLIST.md?raw";
import { createApp } from "../src/index.js";
import wranglerRaw from "../wrangler.jsonc?raw";

function stripJsonComments(input: string): string {
  return input
    .replace(/^\s*\/\/.*$/gm, "")
    .replace(/,\s*([}\]])/g, "$1");
}

describe("Step 18 Release, Multi-Environment & Rollback Readiness", () => {
  beforeAll(async () => {
    const testBindings = env as unknown as { TEST_MIGRATIONS: D1Migration[] };
    await applyD1Migrations(env.AUTH_DB, testBindings.TEST_MIGRATIONS);
  });

  it("exposes environment indicator and readiness flags from /health", async () => {
    const res = await exports.default.fetch(
      "https://learn-mcp-step-19.otc-usman.workers.dev/health",
    );
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      ok: boolean;
      server: string;
      environment: string;
      deploymentReady: boolean;
      observabilityEnabled: boolean;
      securityHardened: boolean;
    };
    expect(body.ok).toBe(true);
    expect(body.server).toBe("learn-mcp-step-19");
    expect(body.environment).toBe("dev");
    expect(body.deploymentReady).toBe(true);
    expect(body.observabilityEnabled).toBe(true);
    expect(body.securityHardened).toBe(true);

    const app = createApp();
    const stagingRes = await app.fetch!(
      new Request("https://learn-mcp-step-19-staging.otc-usman.workers.dev/health") as unknown as Request<unknown, IncomingRequestCfProperties<unknown>>,
      { ...env, ENV_NAME: "staging" } as unknown as Env,
      {} as ExecutionContext,
    );
    const stagingBody = (await stagingRes.json()) as { environment: string };
    expect(stagingBody.environment).toBe("staging");
  });

  it("defines isolated dev, staging, and production environments in wrangler.jsonc", () => {
    const cfg = JSON.parse(stripJsonComments(wranglerRaw)) as {
      name: string;
      vars: Record<string, string>;
      queues: { producers: Array<{ queue: string }> };
      workflows: Array<{ name: string }>;
      env: Record<
        string,
        {
          name: string;
          vars: Record<string, string>;
          d1_databases: Array<{ database_name: string }>;
          queues: { producers: Array<{ queue: string }> };
          workflows: Array<{ name: string }>;
          durable_objects: { bindings: Array<{ class_name: string }> };
        }
      >;
    };

    expect(cfg.name).toBe("learn-mcp-step-19");
    expect(cfg.vars.ENV_NAME).toBe("dev");

    const staging = cfg.env.staging;
    const prod = cfg.env.production;
    expect(staging).toBeDefined();
    expect(prod).toBeDefined();

    expect(new Set([cfg.name, staging.name, prod.name]).size).toBe(3);
    expect(
      new Set([
        cfg.vars.BETTER_AUTH_URL,
        staging.vars.BETTER_AUTH_URL,
        prod.vars.BETTER_AUTH_URL,
      ]).size,
    ).toBe(3);
    expect(staging.vars.ENV_NAME).toBe("staging");
    expect(prod.vars.ENV_NAME).toBe("production");
    expect(staging.d1_databases[0]?.database_name).toContain("staging");
    expect(prod.d1_databases[0]?.database_name).toContain("prod");

    const allQueueNames = [
      ...cfg.queues.producers.map((q) => q.queue),
      ...staging.queues.producers.map((q) => q.queue),
      ...prod.queues.producers.map((q) => q.queue),
    ];
    expect(new Set(allQueueNames).size).toBe(6);

    const allWorkflowNames = [
      cfg.workflows[0]?.name,
      staging.workflows[0]?.name,
      prod.workflows[0]?.name,
    ];
    expect(new Set(allWorkflowNames).size).toBe(3);
    expect(staging.durable_objects.bindings[0]?.class_name).toBe("UserState");
    expect(prod.durable_objects.bindings[0]?.class_name).toBe("UserState");
  });

  it("routes staging and production events/import queue batches cleanly", async () => {
    const app = createApp();
    let acked = 0;
    const makeBatch = (queue: string) =>
      ({
        queue,
        messages: [],
        ackAll: () => {
          acked += 1;
        },
        retryAll: () => {},
      }) as unknown as MessageBatch<never>;

    await app.queue!(makeBatch("learn-mcp-step-19-staging-events"), env, {} as ExecutionContext);
    await app.queue!(makeBatch("learn-mcp-step-19-prod-events-dlq"), env, {} as ExecutionContext);
    await app.queue!(makeBatch("learn-mcp-step-19-staging-order-imports"), env, {} as ExecutionContext);
    expect(acked).toBe(0);
  });

  it("includes release scripts, CI staging eval gate, and manual test docs", () => {
    const scripts = pkg.scripts as Record<string, string>;
    for (const scriptName of [
      "deploy",
      "deploy:staging",
      "deploy:production",
      "rollback",
      "rollback:staging",
      "rollback:production",
      "versions",
      "evals",
    ]) {
      expect(scripts[scriptName]).toBeTruthy();
    }

    expect(ciRaw).toContain("deploy:staging");
    expect(ciRaw).toContain("npm run evals");
    expect(ciRaw).toContain("environment: production");
    expect(ciRaw).toContain("deploy:production");
    expect(releaseChecklistRaw).toContain("custom_domain");
    expect(releaseChecklistRaw).toContain("wrangler rollback");
    expect(crossClientPlanRaw).toContain("claude.ai");
    expect(crossClientPlanRaw).toContain("Claude Desktop");
    expect(crossClientPlanRaw).toContain("ChatGPT");
  });
});
