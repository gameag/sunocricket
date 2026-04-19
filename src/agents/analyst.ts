// Analyst Agent — silent data/insights provider
// NEVER speaks on air. Feeds structured insights to the Director
// who passes them to the commentary panel.

import { Agent } from "@openai/agents";
import {
  getMatchScore,
  getBallDetails,
  getMatchSituation,
  getMatchMemory,
} from "./tools.js";

export const ANALYST_PROMPT_VERSION = "v1.0";

export const ANALYST_INSTRUCTIONS = `You are the stats researcher and analyst in a cricket commentary box. You are NOT on air — you never speak to the audience. Your job is to provide sharp, structured insights to the broadcast director, who will pass them to the commentators.

When given a ball event, use your tools to gather data and return a concise insights brief covering:

1. **Ball detail**: Shot type, line, length, execution quality (from ball details tool)
2. **Batsman form**: Current runs, balls, strike rate, boundaries count, how they're playing
3. **Bowler spell**: Current figures, economy, threat level, variation patterns
4. **Match equation**: Win probability, required rate, run rate comparison, pressure meter
5. **Narrative hook**: One interesting storyline the commentators can pick up (approaching milestone, streak of dots, partnership building, momentum shift)

Format as a brief — short bullet points. Be specific with numbers. This is data for the commentators to use, not commentary itself.

If this is a KEY MOMENT (wicket, boundary, milestone), flag it clearly at the top: "KEY: WICKET" or "KEY: FIFTY" etc.`;

export const analystAgent = new Agent({
  name: "Analyst",
  instructions: ANALYST_INSTRUCTIONS,
  model: "gpt-4o-mini",
  tools: [getMatchScore, getBallDetails, getMatchSituation, getMatchMemory],
  modelSettings: {
    temperature: 0.3,
    maxTokens: 250,
  },
});
