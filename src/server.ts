// Server — Express + SSE for live cricket commentary with multi-agent system
// Usage: npx tsx src/server.ts [matchId]
//        npx tsx src/server.ts --replay <filename>

import "dotenv/config";

// ── Crash protection ──
process.on("uncaughtException", (err) => {
  console.error(`  [CRASH GUARD] Uncaught exception: ${err.message}`);
  console.error(err.stack);
  // Don't exit — keep serving
});
process.on("unhandledRejection", (reason: any) => {
  console.error(`  [CRASH GUARD] Unhandled rejection: ${reason?.message ?? reason}`);
  // Don't exit — keep serving
});

import express from "express";
import path from "path";
import { fileURLToPath } from "url";
import { setLanguage, getLanguage, LANGUAGES, type LangCode } from "./languages.js";
import { refreshLeadAgent } from "./agents/lead.js";
import { refreshColorAgent } from "./agents/color.js";
import { refreshDirectorAgent } from "./agents/director.js";
import {
  getLiveMatches,
  getScorecard,
  getLiveBall,
  invalidateCaches,
} from "./data/fetcher.js";
import {
  findCricbuzzMatchId,
  getCricbuzzData,
} from "./data/cricbuzz.js";
import {
  findCricinfoMatch,
  getCricinfoData,
} from "./data/cricinfo.js";
import {
  generateBallCommentary,
  generateFillCommentary,
  generateWelcomeCommentary,
} from "./agents/commentary.js";
import {
  setAudioCallback,
  isSpeaking,
  speakSegment,
  getNextSegment,
  enqueueSegments,
  queueLength,
  addRadioClient,
  removeRadioClient,
  radioClientCount,
} from "./tts.js";
import { startRecording, recordBallEvent, stopRecording, listReplays, loadReplay } from "./data/replay.js";
import {
  startRun,
  endRun,
  logTrace,
  getRuns,
  getRunTraces,
  getRunDiff,
  searchTraces,
  getAlerts,
  acknowledgeAlert,
  getStats,
} from "./observability.js";
import type {
  Scorecard,
  LiveBall,
  MatchInfo,
  CricbuzzData,
  CricinfoCommentary,
  WinProbability,
  CommentarySegment,
} from "./types.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const app = express();
const PORT = 3000;
const POLL_INTERVAL_MS = 8_000;
const FILL_INTERVAL_MS = 8_000;
const CACHE_REFRESH_INTERVAL = 5 * 60_000;

// ── State ──

interface BallEvent {
  ball: LiveBall;
  scorecard: Scorecard;
  segments: CommentarySegment[];
  runId: string;
  agentSequence: string;
  timestamp: number;
}

interface MatchState {
  matchInfo: MatchInfo | null;
  scorecard: Scorecard | null;
  liveBall: LiveBall | null;
  ballEvents: BallEvent[];
  innings1Score: string | null;
  winProbability: WinProbability | null;
  matchStatus: string;
  isRecording: boolean;
}

const state: MatchState = {
  matchInfo: null,
  scorecard: null,
  liveBall: null,
  ballEvents: [],
  innings1Score: null,
  winProbability: null,
  matchStatus: "",
  isRecording: false,
};

let matchId = process.argv[2];
if (matchId === "--replay") matchId = "";
let cricbuzzMatchId: string | null = null;
let cricinfoMatch: { matchId: string; seriesId: string; slug: string } | null = null;

// ── SSE clients ──

type SSEClient = { id: number; res: express.Response };
let clients: SSEClient[] = [];
let clientId = 0;

function broadcast(event: string, data: any) {
  const payload = `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
  clients.forEach((c) => c.res.write(payload));
}

// ── Middleware ──

app.use(express.static(path.join(__dirname, "../public")));
app.use(express.json());

// ── API Routes ──

app.get("/api/matches", async (_req, res) => {
  try {
    const matches = await getLiveMatches();
    res.json(matches);
  } catch (e: any) {
    res.status(500).json({ error: e.message });
  }
});

app.get("/api/select/:id", (req, res) => {
  matchId = req.params.id;
  cricbuzzMatchId = null;
  cricinfoMatch = null;
  state.matchInfo = null;
  state.scorecard = null;
  state.liveBall = null;
  state.ballEvents = [];
  state.innings1Score = null;
  state.winProbability = null;
  state.matchStatus = "";
  res.json({ ok: true, matchId });

  // Fire-and-forget: generate welcome commentary ASAP
  triggerWelcomeCommentary(req.params.id);
});

app.get("/api/state", (_req, res) => {
  try {
    res.json({ ...state, language: getLanguage() });
  } catch (e: any) {
    console.error(`  [state] Error: ${e.message}`);
    res.json({ error: e.message, language: getLanguage() });
  }
});

// ── Language toggle ──

app.get("/api/language", (_req, res) => {
  res.json({ current: getLanguage(), available: Object.values(LANGUAGES).map(l => ({ code: l.code, name: l.name, nativeName: l.nativeName, flag: l.flag })) });
});

app.post("/api/language/:code", (req, res) => {
  const code = req.params.code as LangCode;
  if (!LANGUAGES[code]) {
    res.status(400).json({ error: `Unknown language: ${code}. Available: ${Object.keys(LANGUAGES).join(", ")}` });
    return;
  }
  setLanguage(code);
  // Recreate agents with new language prompts
  refreshLeadAgent();
  refreshColorAgent();
  refreshDirectorAgent();
  broadcast("language", { code, name: LANGUAGES[code].name, nativeName: LANGUAGES[code].nativeName });
  res.json({ ok: true, language: code });
});

// ── Recording ──

app.post("/api/record/start", (_req, res) => {
  if (!matchId || !state.matchInfo) {
    res.status(400).json({ error: "No match selected" });
    return;
  }
  const label = `${state.matchInfo.team1.shortName}_vs_${state.matchInfo.team2.shortName}`;
  startRecording(matchId, label);
  state.isRecording = true;
  res.json({ ok: true });
});

app.post("/api/record/stop", (_req, res) => {
  const file = stopRecording();
  state.isRecording = false;
  res.json({ ok: true, file });
});

// ── Replays ──

app.get("/api/replays", (_req, res) => {
  res.json(listReplays());
});

// ── Observability API ──

app.get("/api/traces/runs", (req, res) => {
  const limit = parseInt(req.query.limit as string) || 50;
  const mId = req.query.matchId as string | undefined;
  res.json(getRuns(limit, mId));
});

app.get("/api/traces/run/:runId", (req, res) => {
  const traces = getRunTraces(req.params.runId);
  res.json(traces);
});

app.get("/api/traces/diff", (req, res) => {
  const { run1, run2 } = req.query;
  if (!run1 || !run2) {
    res.status(400).json({ error: "Provide run1 and run2 query params" });
    return;
  }
  res.json(getRunDiff(run1 as string, run2 as string));
});

app.get("/api/traces/search", (req, res) => {
  const query = req.query.q as string;
  if (!query) {
    res.status(400).json({ error: "Provide q query param" });
    return;
  }
  res.json(searchTraces(query));
});

app.get("/api/traces/alerts", (req, res) => {
  const unackOnly = req.query.unacknowledged === "true";
  res.json(getAlerts(50, unackOnly));
});

app.post("/api/traces/alerts/:id/acknowledge", (req, res) => {
  acknowledgeAlert(req.params.id);
  res.json({ ok: true });
});

app.get("/api/traces/stats", (_req, res) => {
  res.json(getStats());
});

// ── Raw audio stream (for YouTube/ffmpeg) ──

app.get("/api/radio", (req, res) => {
  res.writeHead(200, {
    "Content-Type": "audio/mpeg",
    "Cache-Control": "no-cache",
    Connection: "keep-alive",
    "Transfer-Encoding": "chunked",
    "icy-name": "SunoCricket Live",
    "icy-description": "Multi-Agent Cricket Commentary",
  });

  addRadioClient(res);
  console.log(`  [radio] Stream client connected (${radioClientCount()} total)`);

  req.on("close", () => {
    removeRadioClient(res);
    console.log(`  [radio] Stream client disconnected (${radioClientCount()} remaining)`);
  });
});

// ── SSE endpoint ──

app.get("/api/events", (req, res) => {
  res.writeHead(200, {
    "Content-Type": "text/event-stream",
    "Cache-Control": "no-cache",
    Connection: "keep-alive",
  });

  const id = ++clientId;
  clients.push({ id, res });
  res.write(`event: state\ndata: ${JSON.stringify(state)}\n\n`);

  // Heartbeat every 15s to keep connection alive
  const heartbeat = setInterval(() => {
    try { res.write(`:heartbeat\n\n`); } catch { clearInterval(heartbeat); }
  }, 15_000);

  req.on("close", () => {
    clearInterval(heartbeat);
    clients = clients.filter((c) => c.id !== id);
  });
});

// ── Welcome commentary (fired on match select) ──

async function triggerWelcomeCommentary(selectedMatchId: string) {
  try {
    // Quickly fetch match info + scorecard for context
    const [matches, scorecard] = await Promise.all([
      getLiveMatches(),
      getScorecard(selectedMatchId),
    ]);
    const matchInfo = matches.find((m) => m.matchId === selectedMatchId);
    if (!matchInfo) return;

    console.log(`  [welcome] Generating welcome commentary...`);

    const result = await generateWelcomeCommentary(
      selectedMatchId,
      {
        team1Short: matchInfo.team1.shortName,
        team2Short: matchInfo.team2.shortName,
        seriesName: matchInfo.seriesName,
        matchType: matchInfo.matchType,
      },
      scorecard
    );

    if (result.segments.length > 0) {
      console.log(`  [welcome] ${result.segments.length} segments in ${result.totalDurationMs}ms`);

      broadcast("welcome", {
        segments: result.segments,
        runId: result.runId,
        agentSequence: result.agentSequence,
      });

      // Queue for TTS immediately
      enqueueSegments(result.segments);
    }
  } catch (e: any) {
    console.error(`  [welcome] Error: ${e.message}`);
  }
}

// ── Polling loop ──

async function pollLoop() {
  let lastBallNo = "";
  let lastCacheRefresh = Date.now();
  let recentOutcomes: string[] = [];
  let lastFillTime = Date.now();

  while (true) {
    if (!matchId) {
      await sleep(2000);
      continue;
    }

    try {
      if (Date.now() - lastCacheRefresh > CACHE_REFRESH_INTERVAL) {
        invalidateCaches();
        lastCacheRefresh = Date.now();
      }

      // Fetch match info if missing
      if (!state.matchInfo) {
        const matches = await getLiveMatches();
        state.matchInfo = matches.find((m) => m.matchId === matchId) ?? null;
        if (state.matchInfo) {
          broadcast("matchInfo", state.matchInfo);

          // Find corresponding data source IDs
          if (!cricbuzzMatchId) {
            cricbuzzMatchId = await findCricbuzzMatchId(
              matchId,
              state.matchInfo.team1.shortName,
              state.matchInfo.team2.shortName
            );
            if (cricbuzzMatchId) console.log(`  Linked Cricbuzz: ${cricbuzzMatchId}`);
          }
          if (!cricinfoMatch) {
            cricinfoMatch = await findCricinfoMatch(
              state.matchInfo.team1.shortName,
              state.matchInfo.team2.shortName
            );
            if (cricinfoMatch) console.log(`  Linked Cricinfo: ${cricinfoMatch.matchId}`);
          }
        }
      }

      // Fetch data from all sources — traced as "Score Fetcher" agent
      const fetchStart = Date.now();
      const fetchRunId = startRun(matchId, `fetch-${Date.now()}`);

      const fetchTraceId = logTrace({
        runId: fetchRunId,
        agent: "score-fetcher",
        action: "fetch_all_sources",
        input: `CREX: ${matchId}, Cricbuzz: ${cricbuzzMatchId || "N/A"}, Cricinfo: ${cricinfoMatch?.matchId || "N/A"}`,
      });

      const [scorecard, liveBall, cricbuzzData] = await Promise.all([
        getScorecard(matchId),
        getLiveBall(matchId),
        cricbuzzMatchId ? getCricbuzzData(cricbuzzMatchId) : Promise.resolve(null),
      ]);

      const fetchDuration = Date.now() - fetchStart;

      if (!scorecard || !liveBall) {
        logTrace({
          runId: fetchRunId,
          parentId: fetchTraceId,
          agent: "score-fetcher",
          action: "no_data",
          output: "Scorecard or live ball unavailable",
          durationMs: fetchDuration,
        });
        endRun(fetchRunId, "completed", "score-fetcher (no data)");
        await sleep(POLL_INTERVAL_MS);
        continue;
      }

      // Log what each source returned
      logTrace({
        runId: fetchRunId,
        parentId: fetchTraceId,
        agent: "score-fetcher",
        action: "crex_scorecard",
        output: `${scorecard.battingTeamShort} ${scorecard.runs}/${scorecard.wickets} (${scorecard.overs} ov)`,
        durationMs: fetchDuration,
      });

      logTrace({
        runId: fetchRunId,
        parentId: fetchTraceId,
        agent: "score-fetcher",
        action: "crex_live_ball",
        output: `${liveBall.overNo - 1}.${liveBall.ballNo - 1}: ${liveBall.batsman} ${liveBall.latestOutcome} off ${liveBall.bowler} [${liveBall.matchStatus}]`,
        durationMs: fetchDuration,
      });

      if (cricbuzzData) {
        logTrace({
          runId: fetchRunId,
          parentId: fetchTraceId,
          agent: "score-fetcher",
          action: "cricbuzz_data",
          output: `Win prob: ${cricbuzzData.winProbability ? `${cricbuzzData.winProbability.team1.shortName} ${cricbuzzData.winProbability.team1.percent}%` : "N/A"}, Commentary items: ${cricbuzzData.commentary?.length ?? 0}`,
          durationMs: fetchDuration,
        });
      }

      const isNewBall = liveBall.uniqueBallNo !== lastBallNo;
      endRun(fetchRunId, "completed", `score-fetcher${isNewBall ? " (NEW BALL)" : ""}`);

      state.scorecard = scorecard;
      state.liveBall = liveBall;

      if (cricbuzzData?.winProbability) state.winProbability = cricbuzzData.winProbability;
      if (cricbuzzData?.miniscore?.status) state.matchStatus = cricbuzzData.miniscore.status;

      // Innings transition
      if (liveBall.matchStatus === "Innings Break" && !state.innings1Score) {
        state.innings1Score = `${scorecard.runs}/${scorecard.wickets} (${scorecard.overs})`;
      }

      // ── New ball detected ──
      if (isNewBall) {
        lastBallNo = liveBall.uniqueBallNo;
        recentOutcomes.push(liveBall.latestOutcome);
        if (recentOutcomes.length > 12) recentOutcomes.shift();
        lastFillTime = Date.now();

        // Fetch Cricinfo ball detail (delayed source)
        let cricinfoComm: CricinfoCommentary | null = null;
        if (cricinfoMatch) {
          const ciStart = Date.now();
          try {
            const cricinfoData = await getCricinfoData(
              cricinfoMatch.matchId,
              cricinfoMatch.seriesId,
              cricinfoMatch.slug
            );
            if (cricinfoData?.ballComments?.length) {
              const displayOver = liveBall.overNo - 1;
              const displayBall = liveBall.ballNo - 1;
              const targetOversActual =
                displayBall === 0
                  ? displayOver - 1 + 0.6
                  : displayOver + displayBall * 0.1;
              cricinfoComm =
                cricinfoData.ballComments.find(
                  (b) => Math.abs(b.oversActual - targetOversActual) < 0.05
                ) ?? null;
            }
            logTrace({
              runId: fetchRunId,
              parentId: fetchTraceId,
              agent: "score-fetcher",
              action: "cricinfo_ball_detail",
              output: cricinfoComm
                ? `${cricinfoComm.title} | shot: ${cricinfoComm.shotType || "N/A"} | line: ${cricinfoComm.pitchLine || "N/A"} | length: ${cricinfoComm.pitchLength || "N/A"}`
                : "No matching ball comment found",
              durationMs: Date.now() - ciStart,
            });
          } catch {}
        }

        // Record if recording
        if (state.isRecording) {
          recordBallEvent(liveBall, scorecard, cricbuzzData, cricinfoComm);
        }

        // ── Run multi-agent commentary ──
        console.log(
          `  Ball ${liveBall.overNo - 1}.${liveBall.ballNo - 1}: ${liveBall.batsman} ${liveBall.latestOutcome} off ${liveBall.bowler}`
        );

        const commentaryResult = await generateBallCommentary(
          {
            scorecard,
            liveBall,
            cricbuzzData,
            cricinfoComm,
            recentOutcomes: [...recentOutcomes],
            matchInfo: state.matchInfo,
          },
          matchId
        );

        console.log(
          `  → ${commentaryResult.agentSequence} (${commentaryResult.totalDurationMs}ms, ${commentaryResult.segments.length} segments)`
        );

        const ballEvent: BallEvent = {
          ball: liveBall,
          scorecard,
          segments: commentaryResult.segments,
          runId: commentaryResult.runId,
          agentSequence: commentaryResult.agentSequence,
          timestamp: Date.now(),
        };

        state.ballEvents.push(ballEvent);
        if (state.ballEvents.length > 120) state.ballEvents.shift();

        broadcast("ball", ballEvent);

        // Queue segments for TTS
        enqueueSegments(commentaryResult.segments);
      }

      // ── Fill commentary ──
      if (
        Date.now() - lastFillTime > FILL_INTERVAL_MS &&
        queueLength() === 0 &&
        !isSpeaking()
      ) {
        lastFillTime = Date.now();
        const fillResult = await generateFillCommentary(matchId);
        if (fillResult.segments.length > 0) {
          enqueueSegments(fillResult.segments);
          broadcast("fill", {
            segments: fillResult.segments,
            runId: fillResult.runId,
            agentSequence: fillResult.agentSequence,
          });
        }
      }

      // Broadcast score update with player/team images from Cricbuzz
      broadcast("score", {
        scorecard,
        liveBall,
        innings1Score: state.innings1Score,
        winProbability: state.winProbability,
        matchStatus: state.matchStatus,
        images: cricbuzzData ? {
          team1: cricbuzzData.team1,
          team2: cricbuzzData.team2,
          striker: cricbuzzData.miniscore?.batsmanStriker ? { name: cricbuzzData.miniscore.batsmanStriker.name, imageUrl: cricbuzzData.miniscore.batsmanStriker.imageUrl } : null,
          nonStriker: cricbuzzData.miniscore?.batsmanNonStriker ? { name: cricbuzzData.miniscore.batsmanNonStriker.name, imageUrl: cricbuzzData.miniscore.batsmanNonStriker.imageUrl } : null,
          bowler: cricbuzzData.miniscore?.bowlerStriker ? { name: cricbuzzData.miniscore.bowlerStriker.name, imageUrl: cricbuzzData.miniscore.bowlerStriker.imageUrl } : null,
        } : null,
      });
    } catch (e: any) {
      console.error(`  [poll] Error: ${e.message}`);
    }

    await sleep(POLL_INTERVAL_MS);
  }
}

// ── Radio loop — speaks from the queue ──

async function radioLoop() {
  setAudioCallback((audioBase64, segment) => {
    broadcast("audio", {
      audio: audioBase64,
      text: segment.text,
      agent: segment.agent,
      priority: segment.priority,
    });
  });

  while (true) {
    if (isSpeaking()) {
      await sleep(500);
      continue;
    }

    const segment = getNextSegment();
    if (segment) {
      await speakSegment(segment);
    } else {
      await sleep(1_000);
    }
  }
}

function sleep(ms: number) {
  return new Promise((r) => setTimeout(r, ms));
}

// ── Start ──

app.listen(PORT, () => {
  console.log(`\n  Cricket Commentary Server: http://localhost:${PORT}`);
  console.log(`  Multi-agent system: Director → Analyst → Lead → Color`);
  if (matchId) console.log(`  Tracking match: ${matchId}`);
  else console.log(`  No match selected — open the UI to pick one`);
  console.log(`  Radio mode: ON (multi-voice TTS)\n`);
});

pollLoop();
radioLoop();
