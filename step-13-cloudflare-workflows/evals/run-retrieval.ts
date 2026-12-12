import fs from "node:fs";
import path from "node:path";
import { loadPolicyDocs } from "../db/embed.js";
import { loadVar } from "../db/migrate.js";
import {
  cosineSimilarity,
  createEmbedder,
  DEFAULT_SIMILARITY_THRESHOLD,
  splitPolicyIntoRules,
} from "../src/embeddings/embedder.js";

interface RetrievalCase {
  id: string;
  companyProfile: "standard" | "enterprise";
  query: string;
  expected: { documentId: string; line: number } | "abstain";
}

interface RetrievalEvalFile {
  threshold: number;
  questions: RetrievalCase[];
}

export async function runRetrievalEval(options?: { mode?: string }) {
  const evalPath = path.resolve(import.meta.dirname, "retrieval.json");
  const spec = JSON.parse(fs.readFileSync(evalPath, "utf8")) as RetrievalEvalFile;
  const threshold = Number(
    loadVar("POLICY_SIMILARITY_THRESHOLD") ?? spec.threshold ?? DEFAULT_SIMILARITY_THRESHOLD,
  );

  const workersAiToken = loadVar("WORKERS_AI_API_TOKEN");
  const accountId = loadVar("CLOUDFLARE_ACCOUNT_ID");
  const envMode = options?.mode ?? loadVar("EMBEDDING_MODE");
  const effectiveMode =
    envMode ?? (workersAiToken && accountId ? undefined : "test");

  const embedder = createEmbedder({
    mode: effectiveMode,
    accountId,
    workersAiToken,
  });

  // Load and embed both company policy corpora
  const corpora: Record<
    "standard" | "enterprise",
    Array<{ documentId: string; line: number; content: string; vector: number[] }>
  > = { standard: [], enterprise: [] };

  for (const profile of ["standard", "enterprise"] as const) {
    const docs = loadPolicyDocs(profile);
    for (const doc of docs) {
      const rules = splitPolicyIntoRules(doc.markdown);
      const vectors = await embedder.embed(rules.map((r) => r.content));
      for (let i = 0; i < rules.length; i++) {
        corpora[profile].push({
          documentId: doc.documentId,
          line: rules[i].line,
          content: rules[i].content,
          vector: vectors[i],
        });
      }
    }
  }

  const queryVecs = await embedder.embed(spec.questions.map((q) => q.query));

  let answerableTotal = 0;
  let foundInTop3 = 0;
  let abstainTotal = 0;
  let correctAbstentions = 0;

  const details: Array<{
    id: string;
    passed: boolean;
    topScore: number;
    abstained: boolean;
    topMatch: string;
  }> = [];

  for (let i = 0; i < spec.questions.length; i++) {
    const q = spec.questions[i];
    const ranked = corpora[q.companyProfile]
      .map((p) => ({
        documentId: p.documentId,
        line: p.line,
        similarity: cosineSimilarity(queryVecs[i], p.vector),
      }))
      .sort((a, b) => b.similarity - a.similarity)
      .slice(0, 3);

    const topScore = ranked[0]?.similarity ?? 0;
    const abstained = topScore < threshold;
    const passedHits = ranked.filter((r) => r.similarity >= threshold);

    let passed = false;
    if (q.expected === "abstain") {
      abstainTotal++;
      if (abstained) {
        correctAbstentions++;
        passed = true;
      }
    } else {
      answerableTotal++;
      const expectedDoc = q.expected.documentId;
      const expectedLine = q.expected.line;
      if (
        !abstained &&
        passedHits.some(
          (r) => r.documentId === expectedDoc && r.line === expectedLine,
        )
      ) {
        foundInTop3++;
        passed = true;
      }
    }

    details.push({
      id: q.id,
      passed,
      topScore: Number(topScore.toFixed(4)),
      abstained,
      topMatch: ranked[0] ? `${ranked[0].documentId}:${ranked[0].line}` : "none",
    });
  }

  return {
    provider: embedder.mode,
    threshold,
    answerableTotal,
    foundInTop3,
    foundInTop3Rate: answerableTotal > 0 ? foundInTop3 / answerableTotal : 1,
    abstainTotal,
    correctAbstentions,
    abstentionRate: abstainTotal > 0 ? correctAbstentions / abstainTotal : 1,
    details,
  };
}

const isCliEntry =
  process.argv[1] &&
  path.resolve(process.argv[1]) === path.resolve(import.meta.filename);

if (isCliEntry) {
  runRetrievalEval()
    .then((summary) => {
      console.log(
        `Retrieval eval [${summary.provider}] @ threshold=${summary.threshold}`,
      );
      for (const row of summary.details) {
        console.log(
          `  ${row.passed ? "PASS" : "FAIL"} ${row.id} | top=${row.topMatch} | score=${row.topScore} | abstained=${row.abstained}`,
        );
      }
      console.log(
        `Summary: foundInTop3=${summary.foundInTop3}/${summary.answerableTotal} (${(summary.foundInTop3Rate * 100).toFixed(0)}%), abstentions=${summary.correctAbstentions}/${summary.abstainTotal} (${(summary.abstentionRate * 100).toFixed(0)}%)`,
      );
      if (summary.foundInTop3Rate < 1 || summary.abstentionRate < 1) {
        process.exit(1);
      }
    })
    .catch((err) => {
      console.error("Retrieval eval failed:", err);
      process.exit(1);
    });
}
