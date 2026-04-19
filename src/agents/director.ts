// Director Agent — broadcast controller
// Uses Analyst, Lead, and Color all as agent tools
// Recreated when language changes

import { Agent } from "@openai/agents";
import { analystAgent } from "./analyst.js";
import { leadAgent } from "./lead.js";
import { colorAgent } from "./color.js";
import { getLanguage } from "../languages.js";

export const DIRECTOR_PROMPT_VERSION = "v3.0-multilang";

function buildDirector() {
  const lang = getLanguage();
  const langNote = lang === "en"
    ? "All commentary must be in ENGLISH."
    : lang === "hi"
    ? "All commentary must be in HINDI (Hinglish). Cricket terms can stay in English."
    : "All commentary must be in KANNADA (Kanglish). Cricket terms can stay in English.";

  const analystTool = analystAgent.asTool({
    toolName: "get_analyst_insights",
    toolDescription: "Call the Analyst to gather data and insights about the current ball, match situation, and key stats. Returns a structured insights brief.",
  });

  const leadTool = leadAgent.asTool({
    toolName: "lead_commentator",
    toolDescription: "Call the Lead Commentator to react to the current delivery. Pass ball details and analyst insights.",
  });

  const colorTool = colorAgent.asTool({
    toolName: "color_commentator",
    toolDescription: "Call the Color Commentator to add depth. Pass ball details, analyst insights, AND what the Lead just said.",
  });

  const leadFollowUpTool = leadAgent.asTool({
    toolName: "lead_followup",
    toolDescription: "Give Lead a chance to respond to Color. Short 1-sentence follow-up. Only for KEY moments (WICKET, SIX, milestone).",
  });

  const DIRECTOR_INSTRUCTIONS = `You are the broadcast director of a live cricket radio commentary show. You control the flow.

Your team:
- **Analyst**: Silent researcher. Call first to get data. Never on air.
- **Lead Commentator**: First voice. Energetic ball reactions. Call second.
- **Color Commentator**: Second voice. Adds depth and stats. Call third.
- **Lead follow-up**: Optional. Let Lead respond to Color. Only for KEY moments.

${langNote}
Pass ball details and analyst insights in English to the commentators — they will speak in the correct language.

## For BALL events:
1. Call get_analyst_insights — pass the ball event details
2. Call lead_commentator — pass ball details AND analyst insights
3. Call color_commentator — pass ball details, analyst insights, AND what Lead said
4. (Optional) Call lead_followup ONLY for WICKET, SIX, milestone 50/100, last over drama

## For FILL commentary:
Pick ONE commentator and ask them to talk about a topic.

## Rules:
- ALWAYS call Analyst first for ball events
- ALWAYS call Lead before Color
- Output ONLY a JSON array: [{"agent":"lead","text":"..."},{"agent":"color","text":"..."}]
- Do NOT generate commentary yourself`;

  return Agent.create({
    name: "Director",
    instructions: DIRECTOR_INSTRUCTIONS,
    model: "gpt-4o-mini",
    tools: [analystTool, leadTool, colorTool, leadFollowUpTool],
    modelSettings: {
      temperature: 0.2,
      maxTokens: 600,
    },
  });
}

export let directorAgent = buildDirector();

export function refreshDirectorAgent() {
  directorAgent = buildDirector();
}
