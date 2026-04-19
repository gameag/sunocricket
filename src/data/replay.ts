// Replay system — record live match events and replay them for demos
// Saves ball events to JSON files, replays at configurable speed

import fs from "fs";
import path from "path";
import type { ReplayEvent, LiveBall, Scorecard, CricbuzzData, CricinfoCommentary } from "../types.js";

const REPLAYS_DIR = path.join(process.cwd(), "replays");

// Ensure replays directory exists
if (!fs.existsSync(REPLAYS_DIR)) {
  fs.mkdirSync(REPLAYS_DIR, { recursive: true });
}

// ── Recording ──

let recording: ReplayEvent[] = [];
let recordingFile: string | null = null;

export function startRecording(matchId: string, label: string) {
  recording = [];
  recordingFile = path.join(
    REPLAYS_DIR,
    `${label.replace(/[^a-zA-Z0-9-_]/g, "_")}_${matchId}_${Date.now()}.json`
  );
  console.log(`  [replay] Recording to ${recordingFile}`);
}

export function recordBallEvent(
  ball: LiveBall,
  scorecard: Scorecard,
  cricbuzzData: CricbuzzData | null,
  cricinfoComm: CricinfoCommentary | null
) {
  if (!recordingFile) return;
  recording.push({
    timestamp: Date.now(),
    ball,
    scorecard,
    cricbuzzData,
    cricinfoComm,
  });
  // Write after each ball for safety
  fs.writeFileSync(recordingFile, JSON.stringify(recording, null, 2));
}

export function stopRecording(): string | null {
  const file = recordingFile;
  recordingFile = null;
  recording = [];
  return file;
}

// ── Replay ──

export function listReplays(): string[] {
  if (!fs.existsSync(REPLAYS_DIR)) return [];
  return fs
    .readdirSync(REPLAYS_DIR)
    .filter((f) => f.endsWith(".json"))
    .sort()
    .reverse();
}

export function loadReplay(filename: string): ReplayEvent[] {
  const filePath = path.join(REPLAYS_DIR, filename);
  if (!fs.existsSync(filePath)) throw new Error(`Replay not found: ${filename}`);
  const raw = fs.readFileSync(filePath, "utf-8");
  return JSON.parse(raw);
}

// Replay iterator — yields ball events at configurable speed
export async function* replayEvents(
  filename: string,
  speedMultiplier = 5 // 5x speed = 10s gap becomes 2s
): AsyncGenerator<ReplayEvent> {
  const events = loadReplay(filename);
  if (events.length === 0) return;

  yield events[0];

  for (let i = 1; i < events.length; i++) {
    const gap = events[i].timestamp - events[i - 1].timestamp;
    const delay = Math.min(gap / speedMultiplier, 5000); // cap at 5s
    await new Promise((r) => setTimeout(r, delay));
    yield events[i];
  }
}
