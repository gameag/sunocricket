// Shared types for the multi-agent cricket commentary system

export interface TeamInfo {
  key: string;
  name: string;
  shortName: string;
}

export interface BatsmanInfo {
  name: string;
  runs: string;
  balls: string;
  onStrike: boolean;
}

export interface BowlerInfo {
  name: string;
  wickets: string;
  runs: string;
  overs: string;
}

export interface Scorecard {
  battingTeam: string;
  battingTeamShort: string;
  runs: string;
  wickets: string;
  overs: string;
  batsmen: BatsmanInfo[];
  bowler: BowlerInfo;
}

export interface LiveBall {
  uniqueBallNo: string;
  overNo: number;
  ballNo: number;
  batsman: string;
  bowler: string;
  imminent: boolean;
  latestOutcome: string;
  matchStatus: string;
}

export interface MatchInfo {
  matchId: string;
  team1: TeamInfo;
  team2: TeamInfo;
  seriesName: string;
  matchType: string;
  startTime: Date;
}

// Cricbuzz types
export interface CricbuzzCommentary {
  text: string;
  overBall: number | null;
  batsmanName: string;
  bowlerName: string;
  event: string[];
  timestamp: number;
}

export interface CricbuzzPlayerInfo {
  id: number;
  name: string;
  runs: number;
  balls: number;
  fours: number;
  sixes: number;
  strikeRate: string;
  imageUrl: string;
}

export interface CricbuzzBowlerInfo {
  id: number;
  name: string;
  overs: number;
  maidens: number;
  runs: number;
  wickets: number;
  economy: string;
  imageUrl: string;
}

export interface CricbuzzMiniscore {
  status: string;
  batsmanStriker: CricbuzzPlayerInfo | null;
  batsmanNonStriker: CricbuzzPlayerInfo | null;
  bowlerStriker: CricbuzzBowlerInfo | null;
}

export interface WinProbability {
  team1: { shortName: string; percent: number };
  team2: { shortName: string; percent: number };
}

export interface CricbuzzTeamInfo {
  id: number;
  shortName: string;
  logoUrl: string;
}

export interface CricbuzzData {
  commentary: CricbuzzCommentary[];
  miniscore: CricbuzzMiniscore | null;
  winProbability: WinProbability | null;
  cricbuzzMatchId: string;
  team1: CricbuzzTeamInfo | null;
  team2: CricbuzzTeamInfo | null;
}

// Cricinfo types
export interface CricinfoCommentary {
  oversActual: number;
  overNumber: number;
  ballNumber: number;
  totalRuns: number;
  batsmanRuns: number;
  isFour: boolean;
  isSix: boolean;
  isWicket: boolean;
  dismissalType: string | null;
  dismissalText: string | null;
  pitchLine: string | null;
  pitchLength: string | null;
  shotType: string | null;
  wagonZone: number | null;
  title: string;
  commentText: string;
  batsmanPlayerId: number;
  bowlerPlayerId: number;
}

export interface CricinfoData {
  ballComments: CricinfoCommentary[];
  currentRunRate: number | null;
  requiredRunRate: number | null;
}

// Agent system types
export type AgentRole = "director" | "lead" | "color" | "analyst" | "score-fetcher";

export interface CommentarySegment {
  text: string;
  agent: AgentRole;
  priority: "ball" | "detail" | "fill";
  timestamp: number;
  runId: string;
}

// Match snapshot — full context for a single point in time
export interface MatchSnapshot {
  scorecard: Scorecard;
  liveBall: LiveBall;
  cricbuzzData: CricbuzzData | null;
  cricinfoComm: CricinfoCommentary | null;
  recentOutcomes: string[];
  matchInfo: MatchInfo | null;
}

// Replay event
export interface ReplayEvent {
  timestamp: number;
  ball: LiveBall;
  scorecard: Scorecard;
  cricbuzzData: CricbuzzData | null;
  cricinfoComm: CricinfoCommentary | null;
}
