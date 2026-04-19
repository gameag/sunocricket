// Commentary orchestrator — runs the Director agent per ball event
// Director internally calls: Analyst → Lead → Color → (optional) Lead follow-up
// All traced via observability

import { run } from "@openai/agents";
import { directorAgent } from "./director.js";
import { leadAgent } from "./lead.js";
import { colorAgent } from "./color.js";
import { updateSnapshot, addMemory, getSnapshot } from "./tools.js";
import { getLangConfig } from "../languages.js";
import {
  startRun,
  endRun,
  logTrace,
  checkFailureAlert,
} from "../observability.js";
import type {
  MatchSnapshot,
  CommentarySegment,
  AgentRole,
} from "../types.js";

export interface CommentaryResult {
  segments: CommentarySegment[];
  runId: string;
  agentSequence: string;
  totalDurationMs: number;
}

// ── Main commentary generation for a ball event ──

export async function generateBallCommentary(
  snapshot: MatchSnapshot,
  matchId: string
): Promise<CommentaryResult> {
  const ballId = snapshot.liveBall.uniqueBallNo;
  const runId = startRun(matchId, ballId);
  const startTime = Date.now();

  // Update shared data store so Analyst's tools can access it
  updateSnapshot(snapshot);

  const { liveBall: ball, scorecard: sc } = snapshot;
  const outcomeDesc = describeOutcomeShort(ball.latestOutcome);

  const prompt = `NEW BALL EVENT:
Over: ${ball.overNo - 1}.${ball.ballNo - 1}
Batsman: ${ball.batsman}
Bowler: ${ball.bowler}
Outcome: ${outcomeDesc}
Match Status: ${ball.matchStatus || "In play"}
Score: ${sc.battingTeamShort} ${sc.runs}/${sc.wickets} (${sc.overs} ov)

Follow the sequence: Analyst → Lead → Color → (optional Lead follow-up for key moments only).`;

  const directorTraceId = logTrace({
    runId,
    agent: "director",
    action: "orchestrate_ball",
    input: prompt,
  });

  try {
    const result = await run(directorAgent, prompt, {
      maxTurns: 12, // enough for: analyst tool + lead tool + color tool + follow-up + final output
    });

    const totalDuration = Date.now() - startTime;
    const rawOutput = extractOutput(result);

    // Log the tool calls from the run
    const agentSeq: string[] = ["director"];
    if (result.newItems) {
      for (const item of result.newItems) {
        const itemType = (item as any).type;
        if (itemType === "tool_call_item") {
          const toolName = (item as any).rawItem?.name ?? (item as any).rawItem?.call?.name ?? "unknown";
          const agentName = toolNameToAgent(toolName);
          agentSeq.push(agentName);

          logTrace({
            runId,
            parentId: directorTraceId,
            agent: agentName,
            action: `tool_call:${toolName}`,
            input: JSON.stringify((item as any).rawItem?.arguments ?? ""),
          });
        }
        if (itemType === "tool_call_output_item") {
          const output = (item as any).output ?? "";
          const toolName = (item as any).rawItem?.name ?? "unknown";
          const agentName = toolNameToAgent(toolName);

          logTrace({
            runId,
            parentId: directorTraceId,
            agent: agentName,
            action: `tool_output:${toolName}`,
            output: typeof output === "string" ? output.slice(0, 500) : JSON.stringify(output).slice(0, 500),
          });
        }
      }
    }

    // Log token usage across all responses
    let totalTokensIn = 0;
    let totalTokensOut = 0;
    if (result.rawResponses) {
      for (const r of result.rawResponses) {
        totalTokensIn += (r as any).usage?.inputTokens ?? (r as any).usage?.input_tokens ?? 0;
        totalTokensOut += (r as any).usage?.outputTokens ?? (r as any).usage?.output_tokens ?? 0;
      }
    }

    logTrace({
      runId,
      parentId: directorTraceId,
      agent: "director",
      action: "final_output",
      output: rawOutput,
      tokensIn: totalTokensIn,
      tokensOut: totalTokensOut,
      model: "gpt-4o-mini",
      durationMs: totalDuration,
    });

    // Parse segments from Director's structured output
    const segments = parseDirectorOutput(rawOutput, runId);

    // Add to match memory
    const memoryNote = `${ball.overNo - 1}.${ball.ballNo - 1}: ${ball.batsman} ${outcomeDesc} off ${ball.bowler}`;
    if (segments.length > 0) {
      addMemory(`${memoryNote}. Lead: "${segments[0].text.slice(0, 60)}..."`);
    } else {
      addMemory(memoryNote);
    }

    const agentSequence = agentSeq.join(" → ");
    endRun(runId, "completed", agentSequence);

    return { segments, runId, agentSequence, totalDurationMs: totalDuration };
  } catch (e: any) {
    const totalDuration = Date.now() - startTime;
    checkFailureAlert(runId, e.message);
    endRun(runId, "failed", "director", e.message);
    console.error(`  [commentary] Error: ${e.message}`);

    return {
      segments: [],
      runId,
      agentSequence: "director (failed)",
      totalDurationMs: totalDuration,
    };
  }
}

// ── Welcome commentary (first thing on match select) ──

export async function generateWelcomeCommentary(
  matchId: string,
  matchInfo: { team1Short: string; team2Short: string; seriesName: string; matchType: string },
  scorecard?: { battingTeamShort: string; runs: string; wickets: string; overs: string } | null
): Promise<CommentaryResult> {
  const runId = startRun(matchId, "welcome");
  const startTime = Date.now();

  // Build a welcome prompt with whatever data we have
  let context = `${matchInfo.team1Short} vs ${matchInfo.team2Short}, ${matchInfo.seriesName}`;
  if (matchInfo.matchType) context += ` (${matchInfo.matchType})`;
  if (scorecard) {
    context += `. Current score: ${scorecard.battingTeamShort} ${scorecard.runs}/${scorecard.wickets} (${scorecard.overs} overs)`;
  }

  const lang = getLangConfig();
  const scoreStr = scorecard ? `${scorecard.battingTeamShort} ${scorecard.runs}/${scorecard.wickets} (${scorecard.overs} ov)` : undefined;
  const leadPrompt = lang.welcomePrompt(matchInfo.team1Short, matchInfo.team2Short, `${matchInfo.seriesName} ${matchInfo.matchType}`, scoreStr);

  try {
    logTrace({ runId, agent: "lead", action: "welcome_start", input: leadPrompt });

    const result = await run(leadAgent, leadPrompt, { maxTurns: 2 });
    const output = extractOutput(result);
    const duration = Date.now() - startTime;

    logTrace({
      runId,
      agent: "lead",
      action: "welcome_output",
      input: leadPrompt,
      output,
      model: "gpt-4o-mini",
      durationMs: duration,
    });

    endRun(runId, "completed", "lead (welcome)");

    const segments: CommentarySegment[] = output
      ? [{ text: output, agent: "lead", priority: "ball", timestamp: Date.now(), runId }]
      : [];

    // If we have score data, also get Color to add context
    if (scorecard && output) {
      const colorRunId = startRun(matchId, "welcome-color");
      const colorPrompt = `The Lead just opened the broadcast saying: "${output}". The match is ${context}. Add a quick line of context — what's the situation, who's in form, what should listeners watch for. Keep it to 1 sentence.`;

      try {
        const colorResult = await run(colorAgent, colorPrompt, { maxTurns: 2 });
        const colorOutput = extractOutput(colorResult);
        if (colorOutput) {
          segments.push({ text: colorOutput, agent: "color", priority: "detail", timestamp: Date.now(), runId: colorRunId });
        }
        endRun(colorRunId, "completed", "color (welcome)");
      } catch {
        endRun(colorRunId, "failed", "color (welcome)");
      }
    }

    return { segments, runId, agentSequence: "lead (welcome)", totalDurationMs: duration };
  } catch (e: any) {
    checkFailureAlert(runId, e.message);
    endRun(runId, "failed", "lead (welcome)", e.message);
    return { segments: [], runId, agentSequence: "lead (welcome)", totalDurationMs: Date.now() - startTime };
  }
}

// ── Fill commentary (between deliveries) ──

let lastFillCommentator: "lead" | "color" = "color"; // alternate

export async function generateFillCommentary(
  matchId: string,
  topic?: string
): Promise<CommentaryResult> {
  const snapshot = getSnapshot();
  if (!snapshot) {
    return { segments: [], runId: "", agentSequence: "", totalDurationMs: 0 };
  }

  const { scorecard: sc } = snapshot;
  const ballId = snapshot.liveBall?.uniqueBallNo ?? "fill";
  const runId = startRun(matchId, `fill-${ballId}`);
  const startTime = Date.now();

  // Alternate between Lead and Color for fill
  lastFillCommentator = lastFillCommentator === "lead" ? "color" : "lead";
  const agent = lastFillCommentator === "lead" ? leadAgent : colorAgent;

  const lang = getLangConfig();
  const selectedTopic = topic ?? lang.fillTopics[Math.floor(Math.random() * lang.fillTopics.length)];

  const fillPrompt = `Between deliveries. Score: ${sc.battingTeamShort} ${sc.runs}/${sc.wickets} (${sc.overs} ov). Talk naturally about: ${selectedTopic}. Keep it to 1-2 conversational sentences as if you're filling time on live radio.`;

  try {
    logTrace({
      runId,
      agent: lastFillCommentator,
      action: "fill_start",
      input: fillPrompt,
    });

    const result = await run(agent, fillPrompt, { maxTurns: 2 });
    const output = extractOutput(result);
    const duration = Date.now() - startTime;

    let tokensIn = 0;
    let tokensOut = 0;
    if (result.rawResponses) {
      for (const r of result.rawResponses) {
        tokensIn += (r as any).usage?.inputTokens ?? (r as any).usage?.input_tokens ?? 0;
        tokensOut += (r as any).usage?.outputTokens ?? (r as any).usage?.output_tokens ?? 0;
      }
    }

    logTrace({
      runId,
      agent: lastFillCommentator,
      action: "fill_output",
      input: fillPrompt,
      output,
      tokensIn,
      tokensOut,
      model: "gpt-4o-mini",
      durationMs: duration,
    });

    endRun(runId, "completed", `${lastFillCommentator} (fill)`);

    const segments: CommentarySegment[] = output
      ? [
          {
            text: output,
            agent: lastFillCommentator as AgentRole,
            priority: "fill",
            timestamp: Date.now(),
            runId,
          },
        ]
      : [];

    return {
      segments,
      runId,
      agentSequence: `${lastFillCommentator} (fill)`,
      totalDurationMs: duration,
    };
  } catch (e: any) {
    checkFailureAlert(runId, e.message);
    endRun(runId, "failed", `${lastFillCommentator} (fill)`, e.message);
    return {
      segments: [],
      runId,
      agentSequence: `${lastFillCommentator} (fill)`,
      totalDurationMs: Date.now() - startTime,
    };
  }
}

// ── Parse Director output into segments ──

function parseDirectorOutput(raw: string, runId: string): CommentarySegment[] {
  const segments: CommentarySegment[] = [];

  // Try to parse JSON array from Director's output
  try {
    // Extract JSON array from the output (Director might wrap it in text)
    const jsonMatch = raw.match(/\[[\s\S]*\]/);
    if (jsonMatch) {
      const parsed = JSON.parse(jsonMatch[0]);
      if (Array.isArray(parsed)) {
        for (const item of parsed) {
          const agent = normalizeAgentName(item.agent || item.commentator || "lead");
          const text = (item.text || item.commentary || "").trim();
          if (text) {
            segments.push({
              text,
              agent: agent as AgentRole,
              priority: segments.length === 0 ? "ball" : "detail",
              timestamp: Date.now(),
              runId,
            });
          }
        }
        return segments;
      }
    }
  } catch {
    // JSON parse failed — fall through to text extraction
  }

  // Fallback: if Director didn't output JSON, treat the whole output as Lead commentary
  if (raw.trim()) {
    segments.push({
      text: raw.trim(),
      agent: "lead",
      priority: "ball",
      timestamp: Date.now(),
      runId,
    });
  }

  return segments;
}

function normalizeAgentName(name: string): string {
  const n = name.toLowerCase().trim();
  if (n.includes("lead")) return "lead";
  if (n.includes("color") || n.includes("colour")) return "color";
  if (n.includes("analyst")) return "analyst";
  return "lead";
}

function toolNameToAgent(toolName: string): string {
  if (toolName.includes("analyst")) return "analyst";
  if (toolName.includes("lead") && toolName.includes("follow")) return "lead-followup";
  if (toolName.includes("lead")) return "lead";
  if (toolName.includes("color")) return "color";
  return toolName;
}

function extractOutput(result: any): string {
  if (typeof result.finalOutput === "string") {
    return result.finalOutput.trim();
  }
  return "";
}

function describeOutcomeShort(outcome: string): string {
  const o = outcome.toLowerCase().trim();
  if (o === "0") return "DOT BALL";
  if (o === "1") return "single";
  if (o === "2") return "two runs";
  if (o === "3") return "three runs";
  if (o === "4") return "FOUR";
  if (o === "6") return "SIX";
  if (o === "w" || o.startsWith("^")) return "WICKET";
  if (o.includes("wd")) return "wide";
  if (o.includes("nb")) return "no ball";
  return outcome;
}
