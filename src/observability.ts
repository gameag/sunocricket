// Observability — SQLite-backed tracing, cost tracking, and alerting
// Targets L5: trace trees, token/cost per step, diff runs, alerts, search

import Database from "better-sqlite3";
import path from "path";
import crypto from "crypto";

const DB_PATH = path.join(process.cwd(), "traces.db");
let db: Database.Database | null = null;

function getDb(): Database.Database {
  if (!db) {
    db = new Database(DB_PATH);
    db.pragma("journal_mode = WAL");
    db.pragma("synchronous = NORMAL");
    initSchema(db);
  }
  return db;
}

function initSchema(db: Database.Database) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS runs (
      id TEXT PRIMARY KEY,
      match_id TEXT,
      ball_id TEXT,
      started_at INTEGER NOT NULL,
      ended_at INTEGER,
      total_tokens INTEGER DEFAULT 0,
      total_cost REAL DEFAULT 0,
      status TEXT DEFAULT 'running',
      agent_sequence TEXT,
      error TEXT
    );

    CREATE TABLE IF NOT EXISTS traces (
      id TEXT PRIMARY KEY,
      run_id TEXT NOT NULL,
      parent_id TEXT,
      agent TEXT NOT NULL,
      action TEXT NOT NULL,
      input TEXT,
      output TEXT,
      tokens_in INTEGER DEFAULT 0,
      tokens_out INTEGER DEFAULT 0,
      cost REAL DEFAULT 0,
      duration_ms INTEGER DEFAULT 0,
      created_at INTEGER NOT NULL,
      metadata TEXT,
      FOREIGN KEY (run_id) REFERENCES runs(id)
    );

    CREATE TABLE IF NOT EXISTS alerts (
      id TEXT PRIMARY KEY,
      run_id TEXT,
      trace_id TEXT,
      type TEXT NOT NULL,
      message TEXT NOT NULL,
      severity TEXT DEFAULT 'warning',
      created_at INTEGER NOT NULL,
      acknowledged INTEGER DEFAULT 0
    );

    CREATE INDEX IF NOT EXISTS idx_traces_run ON traces(run_id);
    CREATE INDEX IF NOT EXISTS idx_traces_agent ON traces(agent);
    CREATE INDEX IF NOT EXISTS idx_traces_created ON traces(created_at);
    CREATE INDEX IF NOT EXISTS idx_runs_match ON runs(match_id);
    CREATE INDEX IF NOT EXISTS idx_runs_ball ON runs(ball_id);
    CREATE INDEX IF NOT EXISTS idx_alerts_created ON alerts(created_at);
  `);
}

// ── Cost model (OpenAI pricing) ──

const COST_PER_1K = {
  "gpt-4o-mini": { input: 0.00015, output: 0.0006 },
  "gpt-4o": { input: 0.0025, output: 0.01 },
  "tts-1": { per_char: 0.000015 },
} as const;

export function estimateCost(
  model: string,
  tokensIn: number,
  tokensOut: number
): number {
  const rates =
    COST_PER_1K[model as keyof typeof COST_PER_1K] ?? COST_PER_1K["gpt-4o-mini"];
  if ("per_char" in rates) return 0;
  return (
    (tokensIn / 1000) * (rates as any).input +
    (tokensOut / 1000) * (rates as any).output
  );
}

export function estimateTtsCost(charCount: number): number {
  return charCount * COST_PER_1K["tts-1"].per_char;
}

// ── Run management ──

export function genId(): string {
  return crypto.randomBytes(8).toString("hex");
}

export function startRun(matchId: string, ballId: string): string {
  const id = genId();
  const d = getDb();
  d.prepare(
    `INSERT INTO runs (id, match_id, ball_id, started_at, status) VALUES (?, ?, ?, ?, 'running')`
  ).run(id, matchId, ballId, Date.now());
  return id;
}

export function endRun(
  runId: string,
  status: "completed" | "failed" | "error",
  agentSequence?: string,
  error?: string
) {
  const d = getDb();
  // Calculate totals from traces
  const totals = d
    .prepare(
      `SELECT COALESCE(SUM(tokens_in + tokens_out), 0) as tokens, COALESCE(SUM(cost), 0) as cost FROM traces WHERE run_id = ?`
    )
    .get(runId) as any;

  d.prepare(
    `UPDATE runs SET ended_at = ?, total_tokens = ?, total_cost = ?, status = ?, agent_sequence = ?, error = ? WHERE id = ?`
  ).run(
    Date.now(),
    totals.tokens,
    totals.cost,
    status,
    agentSequence ?? null,
    error ?? null,
    runId
  );

  // Check for cost spike alert
  checkCostAlert(runId, totals.cost);
}

// ── Trace logging ──

export function logTrace(params: {
  runId: string;
  parentId?: string;
  agent: string;
  action: string;
  input?: string;
  output?: string;
  tokensIn?: number;
  tokensOut?: number;
  model?: string;
  durationMs?: number;
  metadata?: Record<string, any>;
}): string {
  const id = genId();
  const cost = params.model
    ? estimateCost(
        params.model,
        params.tokensIn ?? 0,
        params.tokensOut ?? 0
      )
    : 0;

  const d = getDb();
  d.prepare(
    `INSERT INTO traces (id, run_id, parent_id, agent, action, input, output, tokens_in, tokens_out, cost, duration_ms, created_at, metadata)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
  ).run(
    id,
    params.runId,
    params.parentId ?? null,
    params.agent,
    params.action,
    params.input ?? null,
    params.output ?? null,
    params.tokensIn ?? 0,
    params.tokensOut ?? 0,
    cost,
    params.durationMs ?? 0,
    Date.now(),
    params.metadata ? JSON.stringify(params.metadata) : null
  );

  return id;
}

// ── Alert system ──

const COST_SPIKE_THRESHOLD = 0.10; // alert if a single run costs > $0.10
const RECENT_AVG_MULTIPLIER = 3; // alert if 3x more than recent average

function checkCostAlert(runId: string, cost: number) {
  const d = getDb();

  // Absolute threshold
  if (cost > COST_SPIKE_THRESHOLD) {
    createAlert(runId, null, "cost_spike", `Run cost $${cost.toFixed(4)} exceeds threshold $${COST_SPIKE_THRESHOLD}`, "warning");
  }

  // Relative to recent average
  const avg = d
    .prepare(
      `SELECT AVG(total_cost) as avg_cost FROM (SELECT total_cost FROM runs WHERE status = 'completed' AND id != ? ORDER BY started_at DESC LIMIT 20)`
    )
    .get(runId) as any;

  if (avg?.avg_cost && cost > avg.avg_cost * RECENT_AVG_MULTIPLIER) {
    createAlert(
      runId,
      null,
      "cost_spike_relative",
      `Run cost $${cost.toFixed(4)} is ${(cost / avg.avg_cost).toFixed(1)}x the recent average $${avg.avg_cost.toFixed(4)}`,
      "warning"
    );
  }
}

export function checkFailureAlert(runId: string, error: string) {
  createAlert(runId, null, "failure", `Run failed: ${error}`, "error");
}

function createAlert(
  runId: string | null,
  traceId: string | null,
  type: string,
  message: string,
  severity: "info" | "warning" | "error"
) {
  const d = getDb();
  d.prepare(
    `INSERT INTO alerts (id, run_id, trace_id, type, message, severity, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)`
  ).run(genId(), runId, traceId, type, message, severity, Date.now());
}

// ── Query API (for UI) ──

export interface RunSummary {
  id: string;
  match_id: string;
  ball_id: string;
  started_at: number;
  ended_at: number | null;
  total_tokens: number;
  total_cost: number;
  status: string;
  agent_sequence: string | null;
  error: string | null;
}

export interface TraceEntry {
  id: string;
  run_id: string;
  parent_id: string | null;
  agent: string;
  action: string;
  input: string | null;
  output: string | null;
  tokens_in: number;
  tokens_out: number;
  cost: number;
  duration_ms: number;
  created_at: number;
  metadata: string | null;
}

export interface AlertEntry {
  id: string;
  run_id: string | null;
  trace_id: string | null;
  type: string;
  message: string;
  severity: string;
  created_at: number;
  acknowledged: number;
}

// List recent runs
export function getRuns(limit = 50, matchId?: string): RunSummary[] {
  const d = getDb();
  if (matchId) {
    return d
      .prepare(
        `SELECT * FROM runs WHERE match_id = ? ORDER BY started_at DESC LIMIT ?`
      )
      .all(matchId, limit) as RunSummary[];
  }
  return d
    .prepare(`SELECT * FROM runs ORDER BY started_at DESC LIMIT ?`)
    .all(limit) as RunSummary[];
}

// Get traces for a run (as a tree)
export function getRunTraces(runId: string): TraceEntry[] {
  const d = getDb();
  return d
    .prepare(
      `SELECT * FROM traces WHERE run_id = ? ORDER BY created_at ASC`
    )
    .all(runId) as TraceEntry[];
}

// Get two runs for diff comparison
export function getRunDiff(
  runId1: string,
  runId2: string
): { run1: RunSummary; run2: RunSummary; traces1: TraceEntry[]; traces2: TraceEntry[] } {
  const d = getDb();
  const run1 = d.prepare(`SELECT * FROM runs WHERE id = ?`).get(runId1) as RunSummary;
  const run2 = d.prepare(`SELECT * FROM runs WHERE id = ?`).get(runId2) as RunSummary;
  const traces1 = getRunTraces(runId1);
  const traces2 = getRunTraces(runId2);
  return { run1, run2, traces1, traces2 };
}

// Full-text search across run outputs
export function searchTraces(
  query: string,
  limit = 50
): (TraceEntry & { run_match_id: string; run_ball_id: string })[] {
  const d = getDb();
  const pattern = `%${query}%`;
  return d
    .prepare(
      `SELECT t.*, r.match_id as run_match_id, r.ball_id as run_ball_id
       FROM traces t JOIN runs r ON t.run_id = r.id
       WHERE t.output LIKE ? OR t.input LIKE ? OR t.agent LIKE ?
       ORDER BY t.created_at DESC LIMIT ?`
    )
    .all(pattern, pattern, pattern, limit) as any[];
}

// Get recent alerts
export function getAlerts(limit = 50, unacknowledgedOnly = false): AlertEntry[] {
  const d = getDb();
  if (unacknowledgedOnly) {
    return d
      .prepare(
        `SELECT * FROM alerts WHERE acknowledged = 0 ORDER BY created_at DESC LIMIT ?`
      )
      .all(limit) as AlertEntry[];
  }
  return d
    .prepare(`SELECT * FROM alerts ORDER BY created_at DESC LIMIT ?`)
    .all(limit) as AlertEntry[];
}

export function acknowledgeAlert(alertId: string) {
  const d = getDb();
  d.prepare(`UPDATE alerts SET acknowledged = 1 WHERE id = ?`).run(alertId);
}

// Aggregate stats
export function getStats(): {
  totalRuns: number;
  totalCost: number;
  totalTokens: number;
  avgCostPerRun: number;
  avgDurationMs: number;
  failureRate: number;
  agentBreakdown: { agent: string; count: number; totalCost: number; avgDuration: number }[];
} {
  const d = getDb();

  const overall = d
    .prepare(
      `SELECT
        COUNT(*) as total_runs,
        COALESCE(SUM(total_cost), 0) as total_cost,
        COALESCE(SUM(total_tokens), 0) as total_tokens,
        COALESCE(AVG(total_cost), 0) as avg_cost,
        COALESCE(AVG(ended_at - started_at), 0) as avg_duration
       FROM runs WHERE status = 'completed'`
    )
    .get() as any;

  const failed = d
    .prepare(`SELECT COUNT(*) as c FROM runs WHERE status IN ('failed', 'error')`)
    .get() as any;

  const totalRuns = d.prepare(`SELECT COUNT(*) as c FROM runs`).get() as any;

  const agentBreakdown = d
    .prepare(
      `SELECT
        agent,
        COUNT(*) as count,
        COALESCE(SUM(cost), 0) as totalCost,
        COALESCE(AVG(duration_ms), 0) as avgDuration
       FROM traces GROUP BY agent ORDER BY count DESC`
    )
    .all() as any[];

  return {
    totalRuns: totalRuns.c,
    totalCost: overall.total_cost,
    totalTokens: overall.total_tokens,
    avgCostPerRun: overall.avg_cost,
    avgDurationMs: overall.avg_duration,
    failureRate: totalRuns.c > 0 ? failed.c / totalRuns.c : 0,
    agentBreakdown,
  };
}

// Close DB (for cleanup)
export function closeDb() {
  if (db) {
    db.close();
    db = null;
  }
}
