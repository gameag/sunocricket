// Standalone test: compare commentary quality across models
// Does NOT touch the live server on port 3000

import "dotenv/config";
import OpenAI from "openai";

const openai = new OpenAI();

const BALL_EVENT = `NEW BALL EVENT:
Over: 17.4
Batsman: Virat Kohli
Bowler: Jasprit Bumrah
Outcome: SIX
Score: RCB 156/3 (17.4 ov)
Shot type: slog sweep
Pitch length: short
Pitch line: outside off
Context: IPL final, RCB chasing 185, Kohli on 89(52), needs 29 off 14 balls. Stadium going absolutely crazy.`;

const LEAD_PROMPT = `Tum ek LEAD cricket commentator ho jo LIVE radio pe Hindi mein commentary kar raha hai. Tumhara style Aakash Chopra ki energy, Ravi Shastri ka drama — sab mila ke hai.

RULES:
- 1-2 CHHOTE, punchy lines generate karo HINDI mein for this ball
- SIX ke liye: maximum energy! "Arre baap re!", "Kya maara hai!"
- Cricket terms English mein rakh
- Colloquial Hindi — jaise dost ko match sunaa rahe ho
- EMOTIONAL writing — CAPS for excitement, ellipses for pauses
- Funny expressions: "kya baat hai!", "arre wah!", "bhai bhai bhai!"
- BORING ya FORMAL mat ho. Tu stadium mein baith ke chilla raha hai!
- Natural reactions do — gasp, laugh, surprise

React to this delivery:
${BALL_EVENT}`;

const COLOR_PROMPT = `Tum ek COLOR commentator ho. Lead ne abhi SIX pe react kiya. Ab tum DEPTH add karo — stats, context, kya matlab hai is shot ka.

Lead ne kaha: "ARRE BAAP RE! Kohli ne Bumrah ko slog sweep pe stadium ke bahar bhej diya! Kya maara hai bhai!"

Score: RCB 162/3 (17.4 ov), chasing 185. Kohli 95(53). 23 needed off 13.

1-2 sentences Hindi mein. Witty, insightful. Hinglish naturally use kar.`;

const MODELS_TO_TEST = [
  "gpt-4o",
  "gpt-4.1-mini",
  "gpt-5.1",
  "gpt-5.2",
  "gpt-5.4",
];

// Also test xAI Grok if available
const GROK_API_KEY = process.env.XAI_API_KEY || process.env.GROK_API_KEY;

async function testOpenAI(model: string, prompt: string, label: string) {
  const start = Date.now();
  try {
    const isGpt5 = model.startsWith("gpt-5");
    const res = await openai.chat.completions.create({
      model,
      messages: [{ role: "user", content: prompt }],
      temperature: 0.95,
      ...(isGpt5 ? { max_completion_tokens: 200 } : { max_tokens: 200 }),
    });
    const ms = Date.now() - start;
    const text = res.choices[0]?.message?.content?.trim() ?? "(empty)";
    const tokens = res.usage?.total_tokens ?? 0;
    console.log(`\n${"═".repeat(60)}`);
    console.log(`${label} | ${model} | ${ms}ms | ${tokens} tokens`);
    console.log(`${"─".repeat(60)}`);
    console.log(text);
    return { model, text, ms, tokens };
  } catch (e: any) {
    console.log(`\n${label} | ${model} | ERROR: ${e.message}`);
    return null;
  }
}

async function testGrok(prompt: string) {
  if (!GROK_API_KEY) {
    console.log("\n[Grok] No XAI_API_KEY/GROK_API_KEY found, skipping");
    return null;
  }
  const start = Date.now();
  try {
    const res = await fetch("https://api.x.ai/v1/chat/completions", {
      method: "POST",
      headers: {
        "Authorization": `Bearer ${GROK_API_KEY}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        model: "grok-3-mini-fast",
        messages: [{ role: "user", content: prompt }],
        temperature: 0.95,
        max_tokens: 200,
      }),
    });
    const data = await res.json() as any;
    const ms = Date.now() - start;
    const text = data.choices?.[0]?.message?.content?.trim() ?? JSON.stringify(data).slice(0, 200);
    console.log(`\n${"═".repeat(60)}`);
    console.log(`LEAD | grok-3-mini-fast | ${ms}ms`);
    console.log(`${"─".repeat(60)}`);
    console.log(text);
    return { model: "grok-3-mini-fast", text, ms };
  } catch (e: any) {
    console.log(`\n[Grok] ERROR: ${e.message}`);
    return null;
  }
}

async function main() {
  console.log("🏏 Commentary Quality Test — SIX by Kohli off Bumrah in IPL Final\n");
  console.log("Testing LEAD commentator across models...\n");

  // Test Lead commentary across all OpenAI models
  for (const model of MODELS_TO_TEST) {
    await testOpenAI(model, LEAD_PROMPT, "LEAD");
  }

  // Test Grok
  await testGrok(LEAD_PROMPT);

  console.log("\n\n" + "═".repeat(60));
  console.log("Testing COLOR commentator (gpt-4o only)...");
  await testOpenAI("gpt-4o", COLOR_PROMPT, "COLOR");

  console.log("\n\nDone. Compare the outputs above for energy, humor, and naturalness.");
}

main().catch(console.error);
