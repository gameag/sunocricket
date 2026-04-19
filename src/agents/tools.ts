// Agent tools — expose match data to agents via function tools
// Each tool wraps live data from our data layer

import { tool } from "@openai/agents";
import { z } from "zod";
import type {
  MatchSnapshot,
  Scorecard,
  LiveBall,
  CricbuzzData,
  CricinfoCommentary,
} from "../types.js";

// ── Shared match data store ──
// Updated by the polling loop, read by agent tools

let currentSnapshot: MatchSnapshot | null = null;
let matchMemory: string[] = []; // running narrative memory across balls

export function updateSnapshot(snapshot: MatchSnapshot) {
  currentSnapshot = snapshot;
}

export function getSnapshot(): MatchSnapshot | null {
  return currentSnapshot;
}

export function addMemory(note: string) {
  matchMemory.push(note);
  if (matchMemory.length > 30) matchMemory.shift(); // rolling window
}

export function getMemory(): string[] {
  return [...matchMemory];
}

export function clearMemory() {
  matchMemory = [];
}

// ── Tool: Get current score ──

export const getMatchScore = tool({
  name: "get_match_score",
  description:
    "Get the current match score including batting team, runs, wickets, overs, and batsmen/bowler details",
  parameters: z.object({}),
  async execute() {
    if (!currentSnapshot?.scorecard) return "No scorecard available yet.";
    const sc = currentSnapshot.scorecard;
    const batsmen = sc.batsmen
      .map(
        (b) =>
          `${b.name} ${b.runs}(${b.balls})${b.onStrike ? "*" : ""}`
      )
      .join(", ");
    const bowler = sc.bowler.name
      ? `${sc.bowler.name} ${sc.bowler.wickets}-${sc.bowler.runs} (${sc.bowler.overs} ov)`
      : "N/A";
    const runs = parseInt(sc.runs, 10);
    const overs = parseFloat(sc.overs);
    const crr = overs > 0 ? (runs / overs).toFixed(2) : "0";

    return JSON.stringify({
      battingTeam: sc.battingTeamShort,
      score: `${sc.runs}/${sc.wickets}`,
      overs: sc.overs,
      currentRunRate: crr,
      batsmen,
      bowler,
    });
  },
});

// ── Tool: Get ball details ──

export const getBallDetails = tool({
  name: "get_ball_details",
  description:
    "Get detailed information about the current/latest ball including outcome, batsman, bowler, shot type, and pitch info from Cricinfo",
  parameters: z.object({}),
  async execute() {
    if (!currentSnapshot?.liveBall) return "No ball data available yet.";
    const ball = currentSnapshot.liveBall;
    const ci = currentSnapshot.cricinfoComm;

    const details: Record<string, any> = {
      over: `${ball.overNo - 1}.${ball.ballNo - 1}`,
      batsman: ball.batsman,
      bowler: ball.bowler,
      outcome: describeOutcome(ball.latestOutcome, ball.matchStatus),
      matchStatus: ball.matchStatus,
    };

    if (ci) {
      if (ci.commentText) details.commentary = ci.commentText;
      if (ci.pitchLength)
        details.pitchLength = ci.pitchLength.replace(/_/g, " ").toLowerCase();
      if (ci.pitchLine)
        details.pitchLine = ci.pitchLine.replace(/_/g, " ").toLowerCase();
      if (ci.shotType)
        details.shotType = ci.shotType.replace(/_/g, " ").toLowerCase();
      if (ci.dismissalText) details.dismissal = ci.dismissalText;
      if (ci.isFour) details.boundary = "FOUR";
      if (ci.isSix) details.boundary = "SIX";
    }

    return JSON.stringify(details);
  },
});

// ── Tool: Get match situation ──

export const getMatchSituation = tool({
  name: "get_match_situation",
  description:
    "Get the broader match situation: win probability, required run rate, match status, recent deliveries, and batting/bowling details",
  parameters: z.object({}),
  async execute() {
    if (!currentSnapshot) return "No match data available yet.";
    const { scorecard: sc, cricbuzzData: cb, recentOutcomes } = currentSnapshot;

    const situation: Record<string, any> = {};

    if (sc) {
      const runs = parseInt(sc.runs, 10);
      const overs = parseFloat(sc.overs);
      situation.score = `${sc.battingTeamShort} ${sc.runs}/${sc.wickets} (${sc.overs} ov)`;
      situation.runRate = overs > 0 ? (runs / overs).toFixed(2) : "0";
      situation.wicketsInHand = 10 - parseInt(sc.wickets, 10);
    }

    if (cb?.miniscore?.status) {
      situation.matchStatus = cb.miniscore.status;
    }

    if (cb?.winProbability) {
      situation.winProbability = `${cb.winProbability.team1.shortName} ${cb.winProbability.team1.percent}% - ${cb.winProbability.team2.shortName} ${cb.winProbability.team2.percent}%`;
    }

    if (cb?.miniscore?.batsmanStriker) {
      const s = cb.miniscore.batsmanStriker;
      situation.striker = `${s.name} ${s.runs}(${s.balls}) SR:${s.strikeRate} [${s.fours}x4, ${s.sixes}x6]`;
    }
    if (cb?.miniscore?.batsmanNonStriker) {
      const ns = cb.miniscore.batsmanNonStriker;
      situation.nonStriker = `${ns.name} ${ns.runs}(${ns.balls}) SR:${ns.strikeRate}`;
    }
    if (cb?.miniscore?.bowlerStriker) {
      const b = cb.miniscore.bowlerStriker;
      situation.bowler = `${b.name} ${b.wickets}-${b.runs} (${b.overs} ov, Econ:${b.economy})`;
    }

    situation.recentBalls = recentOutcomes.slice(-12).join(", ");

    return JSON.stringify(situation);
  },
});

// ── Tool: Get match memory ──

export const getMatchMemory = tool({
  name: "get_match_memory",
  description:
    "Get the running memory of key moments and narrative threads from earlier in this match. Use this to build on previous commentary and avoid repetition.",
  parameters: z.object({}),
  async execute() {
    const mem = getMemory();
    if (mem.length === 0) return "No match history yet — this is early in the broadcast.";
    return mem.join("\n");
  },
});

// ── Helper ──

function describeOutcome(outcome: string, matchStatus?: string): string {
  const o = outcome.toLowerCase().trim();
  if (o === "0") return "DOT BALL";
  if (o === "1") return "1 run (single)";
  if (o === "2") return "2 runs";
  if (o === "3") return "3 runs";
  if (o === "4") return "FOUR! Boundary";
  if (o === "6") return "SIX! Maximum";
  if (o === "w" || o.startsWith("^")) {
    const mode = matchStatus ?? "";
    if (mode.includes("Caught")) return "WICKET! Caught out";
    if (mode.includes("Bowled")) return "WICKET! Bowled";
    if (mode.includes("Lbw")) return "WICKET! LBW";
    if (mode.includes("Run Out")) return "WICKET! Run out";
    if (mode.includes("Stumped")) return "WICKET! Stumped";
    return "WICKET!";
  }
  if (o.includes("wd")) return "Wide ball";
  if (o.includes("nb")) return "No ball";
  if (o.includes("lb")) return "Leg bye";
  if (o.includes("by")) return "Bye";
  return outcome;
}
