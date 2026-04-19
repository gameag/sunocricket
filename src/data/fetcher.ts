// Score fetcher — pulls live match data from CREX API
// Ported from: commentary/src/fetcher.ts

import type {
  TeamInfo,
  BatsmanInfo,
  BowlerInfo,
  Scorecard,
  LiveBall,
  MatchInfo,
} from "../types.js";

interface PlayerMapEntry {
  f_key: string;
  n: string;
}

interface TeamMapEntry {
  f_key: string;
  n: string;
  sn: string;
}

interface SeriesMapEntry {
  f_key: string;
  n: string;
  sn: string;
}

// Cached maps
let playerMap: PlayerMapEntry[] | null = null;
let teamMap: TeamMapEntry[] | null = null;
let seriesMap: SeriesMapEntry[] | null = null;

const STATUS_MAP: Record<string, string> = {
  b: "Ball",
  ba: "Ball in air",
  o: "Over",
  w: "Wicket",
  wd: "Wide",
  nb: "No Ball",
  fh: "Free Hit",
  ruka: "Bowler Stopped",
  e: "Players Entering",
  s: "Spin Bowler",
  f: "Fast Bowler",
  cd: "Catch Drop",
  "^1": "Bowled",
  "^2": "Caught Out",
  "^5": "Lbw Out",
};

async function fetchJson(url: string) {
  const res = await fetch(url, { signal: AbortSignal.timeout(15_000) });
  if (!res.ok) throw new Error(`HTTP ${res.status} for ${url}`);
  return res.json();
}

async function getPlayerMap(): Promise<PlayerMapEntry[]> {
  if (!playerMap) {
    const t = Math.floor(Date.now() / 1000);
    playerMap = await fetchJson(
      `https://storage.googleapis.com/cemap/player.json?t=${t}`
    );
  }
  return playerMap!;
}

async function getTeamMap(): Promise<TeamMapEntry[]> {
  if (!teamMap) {
    teamMap = await fetchJson(
      "https://storage.googleapis.com/cemap/team.json"
    );
  }
  return teamMap!;
}

async function getSeriesMap(): Promise<SeriesMapEntry[]> {
  if (!seriesMap) {
    seriesMap = await fetchJson(
      "https://storage.googleapis.com/cemap/series.json"
    );
  }
  return seriesMap!;
}

function resolveTeam(key: string, teams: TeamMapEntry[]): TeamInfo {
  const team = teams.find((t) => t.f_key === key);
  return {
    key,
    name: team?.n ?? key,
    shortName: team?.sn ?? key,
  };
}

function resolvePlayerName(key: string, players: PlayerMapEntry[]): string {
  return players.find((p) => p.f_key === key)?.n ?? key;
}

function convertBallsToOvers(balls: number): string {
  return `${Math.floor(balls / 6)}.${balls % 6}`;
}

// ── List live matches ──

export async function getLiveMatches(): Promise<MatchInfo[]> {
  const [data, teams, series] = await Promise.all([
    fetchJson("https://api-v1.com/v1/liveMatches2.php"),
    getTeamMap(),
    getSeriesMap(),
  ]);

  const matches: MatchInfo[] = [];
  for (const [matchId, raw] of Object.entries(data)) {
    const m = raw as any;
    const team1 = resolveTeam(m.b, teams);
    const team2 = resolveTeam(m.c, teams);
    const seriesKey = m.q?.replace("^", "") ?? "";
    const seriesEntry = series.find((s) => s.f_key === seriesKey);

    matches.push({
      matchId,
      team1,
      team2,
      seriesName: seriesEntry?.n ?? "",
      matchType: decodeMatchType(m.r),
      startTime: new Date(m.ti),
    });
  }
  return matches;
}

function decodeMatchType(r?: string): string {
  if (!r) return "";
  if (r.includes("20")) return "T20";
  if (r.includes("50")) return "ODI";
  if (r.includes("10")) return "T10";
  return "TEST";
}

// ── Get scorecard for a match ──

export async function getScorecard(matchId: string): Promise<Scorecard | null> {
  try {
    const [allMatches, detailData, teams, players] = await Promise.all([
      fetchJson("https://api-v1.com/v1/liveMatches2.php"),
      fetchJson(`https://api-v1.com/v1/sV3.php?key=${matchId}`),
      getTeamMap(),
      getPlayerMap(),
    ]);

    const matchData = allMatches[matchId];
    if (!matchData) return null;

    const scorecard = extractScorecard(matchData, teams);
    const { batsmen, bowler } = extractBatsmenBowlerDetails(
      detailData,
      players
    );
    scorecard.batsmen = batsmen;
    scorecard.bowler = bowler;

    return scorecard;
  } catch {
    return null;
  }
}

function extractScorecard(matchData: any, teams: TeamMapEntry[]): Scorecard {
  const inningsNo: number = matchData.d ?? 1;
  const battingTeamKey = inningsNo % 2 === 1 ? matchData.b : matchData.c;
  const team = resolveTeam(battingTeamKey, teams);

  const inningsKeys = ["j", "k", "l", "m"];
  const scoreStr: string = matchData[inningsKeys[inningsNo - 1]] ?? "";
  const scoreMatch = scoreStr.match(/(\d+)\/(\d+)\((\d+\.?\d*)/);
  const runs = scoreMatch?.[1] ?? "0";
  const wickets = scoreMatch?.[2] ?? "0";
  const overs = scoreMatch?.[3] ?? "0";

  return {
    battingTeam: team.name,
    battingTeamShort: team.shortName,
    runs,
    wickets,
    overs,
    batsmen: [],
    bowler: { name: "", wickets: "0", runs: "0", overs: "0" },
  };
}

function extractBatsmenBowlerDetails(
  data: any,
  players: PlayerMapEntry[]
): { batsmen: BatsmanInfo[]; bowler: BowlerInfo } {
  const batsmen: BatsmanInfo[] = [
    { name: "", runs: "0", balls: "0", onStrike: false },
    { name: "", runs: "0", balls: "0", onStrike: false },
  ];
  const bowler: BowlerInfo = {
    name: "",
    wickets: "0",
    runs: "0",
    overs: "0",
  };

  if (!data) return { batsmen, bowler };

  const batsmenKeys = (data.p ?? "")
    .split(".")
    .map((k: string) => k.replace("*", ""));
  const q: string = data.q ?? "";
  const s: string = data.s ?? "";

  const onStrikeIdx = q.includes("*") ? 0 : 1;

  const q1 = q.replace("*", "");
  const qParts = q1.split(".");
  if (qParts.length >= 2) {
    batsmen[0].runs = qParts[0];
    batsmen[0].balls = qParts[1];
  }
  batsmen[0].onStrike = onStrikeIdx === 0;

  const s1 = s.replace("*", "");
  const sParts = s1.split(".");
  if (sParts.length >= 2) {
    batsmen[1].runs = sParts[0];
    batsmen[1].balls = sParts[1];
  }
  batsmen[1].onStrike = onStrikeIdx === 1;

  for (let i = 0; i < batsmenKeys.length && i < 2; i++) {
    batsmen[i].name = resolvePlayerName(batsmenKeys[i], players);
  }

  if (data.b) {
    bowler.name = resolvePlayerName(data.b, players);
  }
  const cStr: string = data.c ?? "";
  const cParts = cStr.split(".");
  if (cParts.length >= 3) {
    bowler.runs = cParts[0];
    const ballsBowled = parseInt(cParts[1], 10);
    bowler.overs = isNaN(ballsBowled) ? "0" : convertBallsToOvers(ballsBowled);
    bowler.wickets = cParts[2];
  }

  batsmen.sort((a, b) => (b.onStrike ? 1 : 0) - (a.onStrike ? 1 : 0));

  return { batsmen, bowler };
}

// ── Get live ball data ──

export async function getLiveBall(matchId: string): Promise<LiveBall | null> {
  try {
    const [data, players] = await Promise.all([
      fetchJson(`https://api-v1.com/v3/sV3.php?key=${matchId}`),
      getPlayerMap(),
    ]);

    const { lastBall, imminent, status } = extractLastBallInfo(data);
    const { uniqueBallNo, overNo, ballNo } = extractOverInfo(data);
    const { batsman, bowler } = extractPlayerNames(data, players, lastBall);

    return {
      uniqueBallNo,
      overNo,
      ballNo,
      batsman,
      bowler,
      imminent,
      latestOutcome: lastBall,
      matchStatus: status,
    };
  } catch {
    return null;
  }
}

function extractOverInfo(data: any): {
  uniqueBallNo: string;
  overNo: number;
  ballNo: number;
} {
  let inningsScore: string | null = null;
  for (const key of ["K", "J", "k", "j"]) {
    if (data[key]) {
      inningsScore = data[key];
      break;
    }
  }

  if (!inningsScore) return { uniqueBallNo: "0.01", overNo: 1, ballNo: 1 };

  const oversMatch = inningsScore.match(/\((\d+)\.(\d+)/);
  const overNo = parseInt(oversMatch?.[1] ?? "0", 10);
  const ballNo = parseInt(oversMatch?.[2] ?? "0", 10);

  let uniqueBallNo = 1;
  const currentOver: string = data.A ?? "";
  if (currentOver) {
    const balls = currentOver.split(".");
    const legalBalls = balls.filter(
      (x: string) =>
        !x.toLowerCase().includes("wd") && !x.toLowerCase().includes("nb")
    );
    if (legalBalls.length === ballNo) {
      uniqueBallNo = balls.length + 1;
    }
  }

  return {
    uniqueBallNo: `${overNo}.${String(uniqueBallNo).padStart(2, "0")}`,
    overNo: overNo + 1,
    ballNo: ballNo + 1,
  };
}

function extractLastBallInfo(data: any): {
  lastBall: string;
  imminent: boolean;
  status: string;
} {
  let lastOver: string = data.A ?? "";

  if (!lastOver) {
    const previousOvers: Record<number, string> = {};
    for (const key of ["l", "m", "n"]) {
      const overData: string = data[key] ?? "";
      if (!overData) continue;
      const overNum = parseInt(overData.split(":")[0], 10);
      if (!isNaN(overNum)) previousOvers[overNum] = overData;
    }
    const overNums = Object.keys(previousOvers).map(Number);
    if (overNums.length > 0) {
      lastOver = previousOvers[Math.max(...overNums)];
    }
  }

  const lastBall = lastOver ? lastOver.split(".").pop() ?? "" : "";
  const statusCode: string = (data.B ?? "").toLowerCase();
  const imminent = statusCode === "b";

  let status = STATUS_MAP[statusCode] ?? data.B ?? "";
  if (status.includes("^")) status = "Out";

  return { lastBall, imminent, status };
}

function extractPlayerNames(
  data: any,
  players: PlayerMapEntry[],
  lastBallOutcome: string
): { batsman: string; bowler: string } {
  const batsmenKeys = (data.p ?? "")
    .split(".")
    .map((k: string) => k.replace("*", ""));
  const onStrikeIdx = data.q?.includes("*") ? 0 : 1;

  const runsFromBall = parseInt(lastBallOutcome, 10);
  const strikeRotated = !isNaN(runsFromBall) && runsFromBall % 2 === 1;
  const facingIdx = strikeRotated ? 1 - onStrikeIdx : onStrikeIdx;

  const batsmanKey = batsmenKeys[facingIdx] ?? batsmenKeys[0] ?? "";
  const batsman = resolvePlayerName(batsmanKey, players);

  const bowlerKey = data.b ?? "";
  const bowler = resolvePlayerName(bowlerKey, players);

  return { batsman, bowler };
}

// ── Invalidate caches ──

export function invalidateCaches() {
  playerMap = null;
  teamMap = null;
  seriesMap = null;
}
