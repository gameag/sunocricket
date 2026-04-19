// Color Commentator Agent — dynamic language support
// Voice: warm, measured — adds depth after Lead

import { Agent } from "@openai/agents";
import { getLangConfig } from "../languages.js";

export const COLOR_PROMPT_VERSION = "v3.0-multilang";

export function createColorAgent(): Agent {
  const lang = getLangConfig();
  return new Agent({
    name: "Color Commentator",
    instructions: lang.color.instructions,
    model: "gpt-5.1",
    tools: [],
    modelSettings: {
      temperature: 0.9,
      maxTokens: 150,
    },
  });
}

export let colorAgent = createColorAgent();

export function refreshColorAgent() {
  colorAgent = createColorAgent();
}
