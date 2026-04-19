// Lead Commentator Agent — dynamic language support
// Voice: energetic, dramatic — first voice on every ball

import { Agent } from "@openai/agents";
import { getLangConfig } from "../languages.js";

export const LEAD_PROMPT_VERSION = "v3.0-multilang";

// Create agent with current language instructions
export function createLeadAgent(): Agent {
  const lang = getLangConfig();
  return new Agent({
    name: "Lead Commentator",
    instructions: lang.lead.instructions,
    model: "gpt-5.1",
    tools: [],
    modelSettings: {
      temperature: 0.95,
      maxTokens: 150,
    },
  });
}

// Default instance (will be recreated on language switch)
export let leadAgent = createLeadAgent();

export function refreshLeadAgent() {
  leadAgent = createLeadAgent();
}
