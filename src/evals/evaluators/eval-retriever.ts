/**
 * Retriever-only evaluation: golden expected answers vs. retrieved chunks.
 * No chat endpoint, no generator. Calls embedding + Qdrant exactly like ChatService.retrieveContext.
 *
 * Put at: src/scripts/eval-retrieval.ts  (adjust the two imports if your layout differs)
 * Run:    GROQ_API_KEY=... npx tsx src/scripts/eval-retrieval.ts golden.json
 *
 * Env: JUDGE_MODEL (default llama-3.3-70b-versatile), K (default 10), THRESHOLD (default 0.5, prod value),
 *      CONCURRENCY (default 2), LIMIT (optional)
 *
 * For each answerable question the judge:
 *   1. breaks expected_answer (+ ground-truth reasoning) into the atomic facts a reader NEEDS from the document
 *      (for computed answers like "₹1,400" these are the inputs: the fee, the late-fee window, the rule that it is additive)
 *   2. says which retrieved chunks (by rank) explicitly state each fact
 * Metrics:
 *   fact recall@k  = share of needed facts stated by the top-k chunks
 *   full hit@k     = every needed fact is covered by the top-k chunks (what multi-hop questions require)
 *   MRR            = 1 / rank of the first chunk that supports any fact
 *   prod recall    = same as recall but only counting chunks with score >= THRESHOLD, limited to prod TOP_K (4)
 * Unanswerable questions: no judge call. Reports top score and how many chunks pass THRESHOLD
 *   (ideal: none pass, so the generator gets no misleading context).
 */
import "dotenv/config";
import fs from "node:fs";
import path from "node:path";
import Groq from "groq-sdk";
import { getEmbedding } from "../../modules/ingestion/embedding.service.js";
import { qdrantClient } from "../../lib/qdrant.js";

const COLLECTION = "documents";
const PROD_TOP_K = 4;
const K = Number(process.env.K ?? 10);
const THRESHOLD = Number(process.env.THRESHOLD ?? 0.5);
const CONCURRENCY = Number(process.env.CONCURRENCY ?? 2);
const LIMIT = process.env.LIMIT ? Number(process.env.LIMIT) : undefined;
const JUDGE_MODEL = process.env.JUDGE_MODEL ?? "openai/gpt-oss-20b";
const KS = [1, 3, 4, 5, 10].filter((k) => k <= K);

const groq = new Groq({ apiKey: process.env.GROQ_API_KEY! });
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

interface Q {
  id: string;
  category: string;
  difficulty: string;
  question: string;
  expected_answer: string;
  answerable: boolean;
  ground_truth: { reasoning: string };
}
interface Chunk {
  rank: number; // 1-based
  score: number;
  chunkIndex?: number;
  documentId?: string;
  content: string;
}
interface FactJudgement {
  fact: string;
  supporting_chunks: number[]; // 1-based ranks
}
interface Row {
  id: string;
  category: string;
  difficulty: string;
  question: string;
  answerable: boolean;
  topScore: number;
  aboveThreshold: number;
  facts: (FactJudgement & { firstRank: number | null })[];
  recallAtK: Record<number, number>;
  fullHitAtK: Record<number, boolean>;
  prodRecall: number | null;
  prodFullHit: boolean | null;
  mrr: number | null;
  chunks: {
    rank: number;
    score: number;
    chunkIndex?: number;
    preview: string;
  }[];
  error?: string;
}

async function retrieve(question: string): Promise<Chunk[]> {
  const vector = await getEmbedding(question);
  // no score_threshold here on purpose: we want to see what sits below the prod cutoff too
  const res = await qdrantClient.query(COLLECTION, {
    query: vector,
    limit: K,
    with_payload: true,
  });
  return res.points.map((p, i) => {
    const pl = p.payload as any;
    return {
      rank: i + 1,
      score: Math.round(p.score * 1000) / 1000,
      chunkIndex: pl?.chunkIndex,
      documentId: pl?.documentId,
      content: pl?.content ?? "",
    };
  });
}

const SYSTEM = `You evaluate a retriever for a document-QA system over one university exam notification.
You receive a question, the reference answer, short reference reasoning, and numbered retrieved chunks.

Step 1: list the atomic FACTS that must be present in the document for someone to produce the reference answer.
 - For computed answers (sums, differences, day counts) list the INPUT facts from the document (e.g. the base fee, the late-fee amount and its date window, the rule that the late fee is charged in addition), NOT the computed result.
 - Keep 1-4 facts. Each fact should be one self-contained statement.
Step 2: for each fact, list the chunk numbers that EXPLICITLY state it. A chunk only counts if its text itself contains the information; topical similarity does not count. If no chunk states it, return an empty list.

Return ONLY JSON: {"facts":[{"fact":"...","supporting_chunks":[1,4]}]}`;

async function judge(q: Q, chunks: Chunk[]): Promise<FactJudgement[]> {
  const user =
    JSON.stringify({
      question: q.question,
      reference_answer: q.expected_answer,
      reference_reasoning: q.ground_truth.reasoning,
    }) +
    "\n\nCHUNKS:\n" +
    chunks.map((c) => `[${c.rank}] ${c.content}`).join("\n\n");

  for (let attempt = 0; attempt < 5; attempt++) {
    try {
      const res = await groq.chat.completions.create({
        model: JUDGE_MODEL,
        temperature: 0,
        response_format: { type: "json_object" },
        messages: [
          { role: "system", content: SYSTEM },
          { role: "user", content: user },
        ],
      });
      const parsed = JSON.parse(res.choices[0].message.content ?? "{}");
      return (parsed.facts ?? []).map((f: any) => ({
        fact: String(f.fact),
        supporting_chunks: (f.supporting_chunks ?? [])
          .map(Number)
          .filter((n: number) => n >= 1 && n <= chunks.length),
      }));
    } catch (e: any) {
      if (e?.status === 429 || e instanceof SyntaxError) {
        await sleep(2000 * 2 ** attempt);
        continue;
      }
      throw e;
    }
  }
  throw new Error("judge failed after retries");
}

async function runOne(q: Q): Promise<Row> {
  const base = {
    id: q.id,
    category: q.category,
    difficulty: q.difficulty,
    question: q.question,
    answerable: q.answerable,
  };
  try {
    const chunks = await retrieve(q.question);
    const topScore = chunks[0]?.score ?? 0;
    const aboveThreshold = chunks.filter((c) => c.score >= THRESHOLD).length;
    const chunkInfo = chunks.map((c) => ({
      rank: c.rank,
      score: c.score,
      chunkIndex: c.chunkIndex,
      preview: c.content.slice(0, 160).replace(/\s+/g, " "),
    }));

    if (!q.answerable) {
      return {
        ...base,
        topScore,
        aboveThreshold,
        facts: [],
        recallAtK: {},
        fullHitAtK: {},
        prodRecall: null,
        prodFullHit: null,
        mrr: null,
        chunks: chunkInfo,
      };
    }

    const raw = await judge(q, chunks);
    const facts = raw.map((f) => ({
      ...f,
      firstRank: f.supporting_chunks.length
        ? Math.min(...f.supporting_chunks)
        : null,
    }));
    const n = facts.length || 1;
    const recallAtK: Record<number, number> = {};
    const fullHitAtK: Record<number, boolean> = {};
    for (const k of KS) {
      const covered = facts.filter(
        (f) => f.firstRank !== null && f.firstRank <= k,
      ).length;
      recallAtK[k] = covered / n;
      fullHitAtK[k] = facts.length > 0 && covered === facts.length;
    }
    // what the generator actually sees in prod: top 4 AND score >= threshold
    const prodRanks = new Set(
      chunks
        .filter((c) => c.rank <= PROD_TOP_K && c.score >= THRESHOLD)
        .map((c) => c.rank),
    );
    const prodCovered = facts.filter((f) =>
      f.supporting_chunks.some((r) => prodRanks.has(r)),
    ).length;
    const firstAny = facts.flatMap((f) => (f.firstRank ? [f.firstRank] : []));
    return {
      ...base,
      topScore,
      aboveThreshold,
      facts,
      recallAtK,
      fullHitAtK,
      prodRecall: prodCovered / n,
      prodFullHit: facts.length > 0 && prodCovered === facts.length,
      mrr: firstAny.length ? 1 / Math.min(...firstAny) : 0,
      chunks: chunkInfo,
    };
  } catch (e: any) {
    return {
      ...base,
      topScore: 0,
      aboveThreshold: 0,
      facts: [],
      recallAtK: {},
      fullHitAtK: {},
      prodRecall: null,
      prodFullHit: null,
      mrr: null,
      chunks: [],
      error: String(e?.message ?? e),
    };
  }
}

async function pool<T, R>(items: T[], n: number, fn: (t: T) => Promise<R>) {
  const out: R[] = new Array(items.length);
  let next = 0,
    done = 0;
  await Promise.all(
    Array.from({ length: n }, async () => {
      while (next < items.length) {
        const i = next++;
        out[i] = await fn(items[i]);
        process.stdout.write(`\r${++done}/${items.length}   `);
      }
    }),
  );
  process.stdout.write("\n");
  return out;
}

const mean = (a: number[]) =>
  a.length ? a.reduce((s, v) => s + v, 0) / a.length : NaN;
const pct = (x: number) => (Number.isNaN(x) ? "–" : `${(x * 100).toFixed(1)}%`);

function report(rows: Row[]) {
  const ans = rows.filter((r) => r.answerable && !r.error);
  const groups = new Map<string, Row[]>();
  for (const r of ans)
    groups.set(r.category, [...(groups.get(r.category) ?? []), r]);
  groups.set("ALL answerable", ans);

  const lines: string[] = [];
  lines.push(`# Retriever eval – ${new Date().toISOString()}`);
  lines.push(
    `K=${K}, prod top-k=${PROD_TOP_K}, threshold=${THRESHOLD}, judge=${JUDGE_MODEL}\n`,
  );
  lines.push(`## Answerable questions`);
  lines.push(
    `| group | n | ${KS.map((k) => `recall@${k}`).join(" | ")} | ${KS.map((k) => `full@${k}`).join(" | ")} | MRR | prod recall | prod full |`,
  );
  lines.push(`|${"---|".repeat(5 + KS.length * 2)}`);
  for (const [g, rs] of groups) {
    lines.push(
      `| ${g} | ${rs.length} | ${KS.map((k) => pct(mean(rs.map((r) => r.recallAtK[k])))).join(" | ")} | ${KS.map((k) => pct(mean(rs.map((r) => (r.fullHitAtK[k] ? 1 : 0))))).join(" | ")} | ${mean(rs.map((r) => r.mrr ?? 0)).toFixed(2)} | ${pct(mean(rs.map((r) => r.prodRecall ?? 0)))} | ${pct(mean(rs.map((r) => (r.prodFullHit ? 1 : 0))))} |`,
    );
  }

  const un = rows.filter((r) => !r.answerable && !r.error);
  lines.push(`\n## Unanswerable questions (ideal: nothing above threshold)`);
  lines.push(
    `- Questions with zero chunks above ${THRESHOLD}: ${un.filter((r) => r.aboveThreshold === 0).length}/${un.length}`,
  );
  lines.push(
    `- Mean top score: ${mean(un.map((r) => r.topScore)).toFixed(3)} (answerable mean: ${mean(ans.map((r) => r.topScore)).toFixed(3)})`,
  );
  lines.push(`| id | top score | chunks ≥ threshold |\n|---|---|---|`);
  for (const r of un)
    lines.push(`| ${r.id} | ${r.topScore} | ${r.aboveThreshold} |`);

  const misses = ans.filter((r) => !r.prodFullHit);
  lines.push(
    `\n## Answerable questions where prod retrieval missed a fact (${misses.length})`,
  );
  for (const r of misses) {
    lines.push(
      `\n### ${r.id} (${r.category}/${r.difficulty})\n- Q: ${r.question}`,
    );
    for (const f of r.facts)
      lines.push(
        `- ${f.firstRank ? `found at rank ${f.firstRank} (score ${r.chunks[f.firstRank - 1]?.score})` : "NOT in top-" + K}: ${f.fact}`,
      );
    lines.push(
      `- top chunks: ${r.chunks
        .slice(0, 4)
        .map((c) => `#${c.rank} (${c.score}) ${c.preview}`)
        .join("  ||  ")}`,
    );
  }
  const errs = rows.filter((r) => r.error);
  if (errs.length)
    lines.push(
      `\n## Errors\n` + errs.map((r) => `- ${r.id}: ${r.error}`).join("\n"),
    );
  return lines.join("\n");
}

async function main() {
  const ds = JSON.parse(
    fs.readFileSync(
      process.argv[2] ?? "../backend/src/evals/datasets/golden.json",
      "utf8",
    ),
  );
  const qs: Q[] = LIMIT ? ds.questions.slice(0, LIMIT) : ds.questions;
  console.log(`Retrieving + judging ${qs.length} questions...`);
  const rows = await pool(qs, CONCURRENCY, runOne);

  fs.mkdirSync("eval-results", { recursive: true });
  const stamp = new Date().toISOString().replace(/[:.]/g, "-");
  fs.writeFileSync(
    path.join("eval-results", `retrieval-${stamp}.json`),
    JSON.stringify(rows, null, 2),
  );
  const md = report(rows);
  fs.writeFileSync(path.join("eval-results", `retrieval-${stamp}.md`), md);
  console.log(md.split("\n## Answerable questions where")[0]);
  console.log(`\nFull report: eval-results/retrieval-${stamp}.md`);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
