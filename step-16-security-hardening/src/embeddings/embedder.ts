import { DomainValidationError } from "../db/client.js";

export const EMBEDDING_MODEL = "@cf/baai/bge-m3";
export const EMBEDDING_DIMENSIONS = 1024;
export const DEFAULT_SIMILARITY_THRESHOLD = 0.55;

export interface Embedder {
  mode: "workers-ai" | "workers-ai-rest" | "test";
  embed(texts: string[]): Promise<number[][]>;
}

/**
 * Verifies every embedding has exact length 1,024 and finite numbers so a
 * model or dimension mismatch fails immediately instead of corrupting search.
 */
export function validateVector(vec: readonly number[]): number[] {
  if (!Array.isArray(vec) || vec.length !== EMBEDDING_DIMENSIONS) {
    throw new Error(
      `Expected ${EMBEDDING_DIMENSIONS}-dimensional vector from ${EMBEDDING_MODEL}, received ${Array.isArray(vec) ? vec.length : typeof vec}.`,
    );
  }
  const out = new Array<number>(EMBEDDING_DIMENSIONS);
  for (let i = 0; i < EMBEDDING_DIMENSIONS; i++) {
    const n = vec[i];
    if (typeof n !== "number" || !Number.isFinite(n)) {
      throw new Error(`Invalid non-finite vector element at index ${i}.`);
    }
    out[i] = n;
  }
  return out;
}

/**
 * Formats a validated 1,024-dimensional embedding into a pgvector literal `[a,b,...]`.
 */
export function toPgVectorLiteral(vec: readonly number[]): string {
  const valid = validateVector(vec);
  return `[${valid.join(",")}]`;
}

/**
 * Computes cosine similarity between two equal-length vectors.
 */
export function cosineSimilarity(a: readonly number[], b: readonly number[]): number {
  let dot = 0;
  let normA = 0;
  let normB = 0;
  for (let i = 0; i < a.length; i++) {
    dot += a[i] * b[i];
    normA += a[i] * a[i];
    normB += b[i] * b[i];
  }
  if (normA === 0 || normB === 0) {
    return 0;
  }
  return dot / (Math.sqrt(normA) * Math.sqrt(normB));
}

/**
 * Splits a Markdown policy document into numbered rule passages (`1, 2, ...`).
 */
export function splitPolicyIntoRules(
  markdown: string,
): Array<{ line: number; content: string }> {
  if (!markdown || !markdown.trim()) {
    throw new DomainValidationError("Policy document content cannot be empty.");
  }
  if (markdown.length > 20_000) {
    throw new DomainValidationError(
      "Policy document exceeds the 20,000-character limit. Split it into smaller documents.",
    );
  }

  const lines = markdown.split(/\r?\n/);
  const rules: Array<{ line: number; content: string }> = [];

  for (const rawLine of lines) {
    const trimmed = rawLine.trim();
    if (!trimmed || trimmed.startsWith("#")) {
      continue;
    }
    const stripped = trimmed.replace(/^\d+[.)]\s+|^[-*]\s+/, "").trim();
    if (stripped.length < 8) {
      continue;
    }
    rules.push({
      line: rules.length + 1,
      content: stripped,
    });
  }

  if (rules.length === 0) {
    throw new DomainValidationError(
      "No valid policy rule lines found. Add numbered rules or bullet lines (at least 8 characters each).",
    );
  }
  if (rules.length > 50) {
    throw new DomainValidationError(
      "Policy document has more than 50 rules; split it across separate policy documents.",
    );
  }

  return rules;
}

const SEMANTIC_CLUSTERS: ReadonlyArray<{ dims: number[]; pattern: RegExp }> = [
  {
    dims: [0, 1, 2, 3, 4],
    pattern: /\b(discount|discounts|rebate|off|markdown|percentage|percent|15%|10%|5%|tier|promo|first[- ]time|new customer|new buyer)\b/i,
  },
  {
    dims: [10, 11, 12, 13, 14],
    pattern: /\b(return|returns|returned|returning|refund|refunds|opened|open[- ]box|unopened|restock|exchange|damaged|spoiled|defective)\b/i,
  },
  {
    dims: [20, 21, 22, 23, 24],
    pattern: /\b(credit|net[- ]?\d+|invoice|invoices|overdue|payment|terms|limit|late fee|collections|deposit|cod)\b/i,
  },
  {
    dims: [30, 31, 32, 33, 34],
    pattern: /\b(cold|vaccine|vaccines|cooler|insulated|freeze|freezer|sub-zero|refrigerat|chilled|temperature|2c|8c|-20c|thermal|perishable)\b/i,
  },
  {
    dims: [40, 41, 42, 43, 44],
    pattern: /\b(rice|basmati|grain|lentils|masoor|sack|25kg|10kg)\b/i,
  },
  {
    dims: [50, 51, 52, 53, 54],
    pattern: /\b(oil|cooking|sunflower|canola|tea|sugar|beverage|pantry)\b/i,
  },
  {
    dims: [60, 61, 62],
    pattern: /\b(approval|approve|manager|director|exception|override|sign[- ]off)\b/i,
  },
  {
    dims: [70, 71, 72],
    pattern: /\b(window|days|14 days|30 days|within \d+ days|deadline|period)\b/i,
  },
  {
    dims: [80, 81, 82],
    pattern: /\b(minimum|min|order|volume|bulk|units|cases|quantity|wholesale)\b/i,
  },
];

function hashString(str: string): number {
  let h = 2166136261;
  for (let i = 0; i < str.length; i++) {
    h ^= str.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return h >>> 0;
}

/**
 * Deterministic 1,024-dimensional unit-vector embedder used when `EMBEDDING_MODE=test`
 * (Vitest & CI) so tests require zero Cloudflare network calls while preserving
 * realistic semantic cluster similarity and strict dimension checks.
 */
export function deterministicTestEmbed(text: string): number[] {
  const vec = new Array<number>(EMBEDDING_DIMENSIONS).fill(0);
  const lower = text.toLowerCase();

  // Project semantic domain clusters onto dedicated orthonormal dims [0..127]
  for (const cluster of SEMANTIC_CLUSTERS) {
    const matches = lower.match(new RegExp(cluster.pattern.source, "gi"));
    if (matches && matches.length > 0) {
      const weight = Math.min(2.5, 1.4 + matches.length * 0.45);
      for (const dim of cluster.dims) {
        vec[dim] += weight;
      }
    }
  }

  // Project normalized word tokens & character trigrams onto dims [128..1023]
  const tokens = lower
    .replace(/[^a-z0-9%\-\s]/g, " ")
    .split(/\s+/)
    .filter((t) => t.length >= 2);

  for (const tok of tokens) {
    const stem = tok.length > 4 ? tok.replace(/(ing|ed|s)$/i, "") : tok;
    const idx = 128 + (hashString(`tok:${stem}`) % (EMBEDDING_DIMENSIONS - 128));
    vec[idx] += 0.9;
    for (let i = 0; i <= tok.length - 3; i++) {
      const tri = tok.slice(i, i + 3);
      const triIdx =
        128 + (hashString(`tri:${tri}`) % (EMBEDDING_DIMENSIONS - 128));
      vec[triIdx] += 0.25;
    }
  }

  // Fallback non-zero deterministic signal if text had only punctuation
  let norm = 0;
  for (let i = 0; i < EMBEDDING_DIMENSIONS; i++) {
    norm += vec[i] * vec[i];
  }
  if (norm === 0) {
    vec[128 + (hashString(lower) % (EMBEDDING_DIMENSIONS - 128))] = 1;
    norm = 1;
  }

  const invNorm = 1 / Math.sqrt(norm);
  for (let i = 0; i < EMBEDDING_DIMENSIONS; i++) {
    vec[i] *= invNorm;
  }

  return validateVector(vec);
}

/**
 * Creates an `Embedder` backed by either the deterministic test embedder, the
 * Worker's native `env.AI` binding (`@cf/baai/bge-m3`), or the Cloudflare REST API
 * using `WORKERS_AI_API_TOKEN` for local scripts.
 */
export function createEmbedder(options: {
  ai?: unknown;
  mode?: string;
  accountId?: string;
  workersAiToken?: string;
}): Embedder {
  if (options.mode === "test") {
    return {
      mode: "test",
      async embed(texts: string[]) {
        return texts.map((t) => deterministicTestEmbed(t));
      },
    };
  }

  if (options.ai && typeof (options.ai as { run?: unknown }).run === "function") {
    const aiBinding = options.ai as {
      run(model: string, input: { text: string[] }): Promise<{ data?: number[][] }>;
    };
    return {
      mode: "workers-ai",
      async embed(texts: string[]) {
        if (texts.length === 0) return [];
        const response = await aiBinding.run(EMBEDDING_MODEL, { text: texts });
        const vectors = response.data;
        if (!Array.isArray(vectors) || vectors.length !== texts.length) {
          throw new Error(
            `${EMBEDDING_MODEL} returned ${Array.isArray(vectors) ? vectors.length : 0} vectors for ${texts.length} input(s).`,
          );
        }
        return vectors.map((v) => validateVector(v));
      },
    };
  }

  if (options.accountId && options.workersAiToken) {
    const endpoint = `https://api.cloudflare.com/client/v4/accounts/${options.accountId}/ai/run/${EMBEDDING_MODEL}`;
    return {
      mode: "workers-ai-rest",
      async embed(texts: string[]) {
        if (texts.length === 0) return [];
        const res = await fetch(endpoint, {
          method: "POST",
          headers: {
            Authorization: `Bearer ${options.workersAiToken}`,
            "Content-Type": "application/json",
          },
          body: JSON.stringify({ text: texts }),
        });
        const body = (await res.json()) as {
          success?: boolean;
          result?: { data?: number[][] };
          errors?: Array<{ message?: string }>;
        };
        if (!res.ok || !body.success || !Array.isArray(body.result?.data)) {
          throw new Error(
            `Workers AI REST embedding failed: ${body.errors?.[0]?.message ?? res.statusText}`,
          );
        }
        return body.result.data.map((v) => validateVector(v));
      },
    };
  }

  throw new Error(
    "No embedding provider configured. Bind `[ai]` in wrangler.jsonc, set WORKERS_AI_API_TOKEN + CLOUDFLARE_ACCOUNT_ID for CLI scripts, or set EMBEDDING_MODE=test.",
  );
}
