// Multi-voice TTS — ElevenLabs (primary) + OpenAI (fallback)
// Hindi cricket commentary with natural Indian voices

import OpenAI from "openai";
import { logTrace, estimateTtsCost } from "./observability.js";
import type { CommentarySegment, AgentRole } from "./types.js";
import type { ServerResponse } from "http";

const openai = new OpenAI();
const ELEVENLABS_API_KEY = process.env.ELEVENLABS_API_KEY;
const USE_ELEVENLABS = !!ELEVENLABS_API_KEY;

if (USE_ELEVENLABS) {
  console.log("  [tts] ElevenLabs enabled (multilingual_v2)");
} else {
  console.log("  [tts] Using OpenAI TTS (no ELEVENLABS_API_KEY)");
}

// ── ElevenLabs voice config ──
// Lead = energetic commentator, Color = warm analytical
const ELEVEN_VOICES: Record<string, { voiceId: string; stability: number; similarity: number; style: number }> = {
  lead: {
    voiceId: "IKne3meq5aSn9XLyUdCD", // Charlie — deep, energetic, hyped
    stability: 0.30,    // low = more expressive/variable
    similarity: 0.80,
    style: 0.85,        // high = more dramatic
  },
  color: {
    voiceId: "JBFqnCBsd6RMkjVDRZzb", // George — warm, captivating storyteller
    stability: 0.45,    // slightly more stable for analytical tone
    similarity: 0.75,
    style: 0.55,        // moderate style for measured delivery
  },
  director: {
    voiceId: "onwK4e9ZLuTAKqWW03F9", // Daniel — steady broadcaster
    stability: 0.50,
    similarity: 0.70,
    style: 0.40,
  },
  analyst: {
    voiceId: "JBFqnCBsd6RMkjVDRZzb", // George (shouldn't speak)
    stability: 0.50,
    similarity: 0.70,
    style: 0.40,
  },
};

// ── OpenAI fallback config ──
const OAI_VOICES: Record<string, string> = {
  lead: "ash",
  color: "nova",
  director: "alloy",
  analyst: "nova",
};

const OAI_INSTRUCTIONS: Record<string, string> = {
  lead: `You are an exciting Hindi cricket commentator on live radio. Speak in Hindi with a natural Indian accent. 
Be VERY energetic and emotional — like Aakash Chopra. Raise your voice on boundaries and wickets. 
Use expressions like "kya baat hai!", "arre wah!". Speak at a lively pace.`,
  color: `You are a thoughtful Hindi cricket analyst on live radio. Speak in Hindi with a natural Indian accent.
Be warm, measured, and insightful — like Harsha Bhogle speaking in Hindi.
Use a conversational tone. Be witty with dry humor.`,
  director: `Speak in Hindi with a natural Indian accent. Professional broadcast tone.`,
  analyst: `Speak in Hindi with a natural Indian accent. Clear and measured.`,
};

const SPEED_MAP: Record<string, number> = { lead: 1.05, color: 1.0, director: 1.0, analyst: 1.0 };

let speaking = false;
let audioCallback: ((audioBase64: string, segment: CommentarySegment) => void) | null = null;

export function setAudioCallback(cb: (audioBase64: string, segment: CommentarySegment) => void) {
  audioCallback = cb;
}

export function isSpeaking(): boolean {
  return speaking;
}

// ── Raw audio stream (for YouTube/ffmpeg) ──
const radioClients: Set<ServerResponse> = new Set();

export function addRadioClient(res: ServerResponse) { radioClients.add(res); }
export function removeRadioClient(res: ServerResponse) { radioClients.delete(res); }
export function radioClientCount(): number { return radioClients.size; }

function pushToRadioClients(mp3Buffer: Buffer) {
  for (const client of radioClients) {
    try { client.write(mp3Buffer); } catch { radioClients.delete(client); }
  }
}

// ── Emotion post-processor ──
// Injects emotion/delivery tags based on ball outcome and agent role
// Works with both multilingual_v2 (narrative style) and v3 (audio tags)

function injectEmotion(text: string, agent: string, priority: string): string {
  const isLead = agent === "lead";
  const isBall = priority === "ball";

  // Detect what kind of moment this is from the text content
  const textLower = text.toLowerCase();
  const hasSix = /six|chha|छक्का|sixer|stadium ke bahar|arre baap|balle balle/.test(textLower);
  const hasFour = /four|chaar|boundary|चौका|shot hai/.test(textLower);
  const hasWicket = /wicket|out |gaya bhai|dismissed|clean bowled|caught|lbw|गया/.test(textLower);
  const hasDot = /dot|beaten|miss|pressure|dabav|tight/.test(textLower);

  let emotionPrefix = "";
  let emotionSuffix = "";

  if (isLead && isBall) {
    if (hasSix) {
      emotionPrefix = "[excited] [shouts] ";
      emotionSuffix = " [laughs softly]";
    } else if (hasFour) {
      emotionPrefix = "[excited] ";
    } else if (hasWicket) {
      emotionPrefix = "[gasps] [dramatic tone] ";
      emotionSuffix = " [pause]";
    } else if (hasDot) {
      emotionPrefix = "[tense] ";
    } else {
      emotionPrefix = "[energetic] ";
    }
  } else if (agent === "color") {
    if (hasWicket || hasSix) {
      emotionPrefix = "[awe] ";
    } else {
      emotionPrefix = "[warm, conversational] ";
    }
  }

  // Add dramatic pauses via ellipses for key moments (multilingual_v2 understands these)
  let processed = text;
  if (hasWicket && isLead) {
    // Add a pause after "OUT" type declarations
    processed = processed.replace(/(OUT[!]?|gaya[!]?|wicket[!]?)/i, "$1...");
  }
  if (hasSix && isLead) {
    processed = processed.replace(/(stadium|bahar|stands)/i, "...$1");
  }

  return emotionPrefix + processed + emotionSuffix;
}

// ── ElevenLabs TTS ──

// Use eleven_v3 for audio tag support, fallback to multilingual_v2
const ELEVEN_MODEL = "eleven_v3";
const ELEVEN_MODEL_FALLBACK = "eleven_multilingual_v2";

async function elevenLabsTTS(text: string, agent: string, priority: string): Promise<Buffer | null> {
  const config = ELEVEN_VOICES[agent] ?? ELEVEN_VOICES.lead;

  // Inject emotion tags
  const emotionalText = injectEmotion(text, agent, priority);

  // Try v3 first (supports audio tags), fallback to multilingual_v2
  for (const model of [ELEVEN_MODEL, ELEVEN_MODEL_FALLBACK]) {
    try {
      const res = await fetch(`https://api.elevenlabs.io/v1/text-to-speech/${config.voiceId}`, {
        method: "POST",
        headers: {
          "xi-api-key": ELEVENLABS_API_KEY!,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          text: emotionalText,
          model_id: model,
          voice_settings: {
            stability: config.stability,
            similarity_boost: config.similarity,
            style: config.style,
            use_speaker_boost: true,
          },
        }),
        signal: AbortSignal.timeout(15_000),
      });

      if (res.ok) {
        return Buffer.from(await res.arrayBuffer());
      }

      const err = await res.text();
      // If v3 fails (e.g. not available on free tier), try fallback
      if (model === ELEVEN_MODEL) {
        console.log(`  [tts:eleven] v3 failed (${res.status}), trying multilingual_v2`);
        continue;
      }
      console.error(`  [tts:eleven] Error ${res.status}: ${err.slice(0, 100)}`);
      return null;
    } catch (e: any) {
      if (model === ELEVEN_MODEL) continue;
      console.error(`  [tts:eleven] ${e.message}`);
      return null;
    }
  }
  return null;
}

// ── OpenAI TTS (fallback) ──

async function openaiTTS(text: string, agent: string): Promise<Buffer | null> {
  const voice = OAI_VOICES[agent] ?? "alloy";
  const speed = SPEED_MAP[agent] ?? 1.0;
  const instructions = OAI_INSTRUCTIONS[agent] ?? OAI_INSTRUCTIONS.lead;

  try {
    const response = await openai.audio.speech.create({
      model: "gpt-4o-mini-tts-2025-03-20" as any,
      voice: voice as any,
      input: text,
      instructions,
      response_format: "mp3",
      speed,
    });

    return Buffer.from(await response.arrayBuffer());
  } catch (e: any) {
    console.error(`  [tts:openai] ${e.message}`);
    return null;
  }
}

// ── Main TTS function ──

export async function speakSegment(segment: CommentarySegment): Promise<void> {
  if (!segment.text.trim()) return;

  speaking = true;
  const startTime = Date.now();
  let provider = "none";

  try {
    let buffer: Buffer | null = null;

    // Try ElevenLabs first, fall back to OpenAI
    if (USE_ELEVENLABS) {
      buffer = await elevenLabsTTS(segment.text, segment.agent, segment.priority);
      provider = buffer ? "elevenlabs" : "openai-fallback";
    }

    if (!buffer) {
      buffer = await openaiTTS(segment.text, segment.agent);
      provider = buffer ? "openai" : "none";
    }

    if (!buffer) {
      console.error("  [tts] Both providers failed");
      return;
    }

    const audioBase64 = buffer.toString("base64");
    const durationMs = Date.now() - startTime;

    // Log TTS to observability
    const voiceInfo = USE_ELEVENLABS && provider === "elevenlabs"
      ? ELEVEN_VOICES[segment.agent]?.voiceId ?? "unknown"
      : OAI_VOICES[segment.agent] ?? "unknown";

    logTrace({
      runId: segment.runId,
      agent: segment.agent,
      action: "tts",
      input: segment.text.slice(0, 100),
      output: `${buffer.length} bytes, provider=${provider}, voice=${voiceInfo}`,
      durationMs,
      metadata: {
        provider,
        voice: voiceInfo,
        charCount: segment.text.length,
        audioSize: buffer.length,
        cost: estimateTtsCost(segment.text.length),
      },
    });

    // Send audio to callback (for SSE broadcast)
    if (audioCallback) {
      audioCallback(audioBase64, segment);
    }

    // Push raw MP3 to radio stream clients
    if (radioClients.size > 0) {
      pushToRadioClients(buffer);
    }

    // Estimate playback duration
    const wordCount = segment.text.split(/\s+/).length;
    const speed = SPEED_MAP[segment.agent] ?? 1.0;
    const playbackMs = (wordCount / (2.5 * speed)) * 1000;
    await sleep(Math.max(playbackMs, 500));
  } catch (e: any) {
    console.error(`  [tts] Error: ${e.message}`);
  } finally {
    speaking = false;
  }
}

// Commentary queue
const queue: CommentarySegment[] = [];

export function enqueueSegment(segment: CommentarySegment) {
  if (segment.priority === "ball") {
    const lastBallIdx = queue.findLastIndex((s) => s.priority === "ball");
    queue.splice(lastBallIdx + 1, 0, segment);
  } else {
    queue.push(segment);
  }
}

export function enqueueSegments(segments: CommentarySegment[]) {
  for (const s of segments) enqueueSegment(s);
}

export function getNextSegment(): CommentarySegment | null {
  return queue.shift() ?? null;
}

export function queueLength(): number {
  return queue.length;
}

export function clearQueue() {
  queue.length = 0;
}

function sleep(ms: number) {
  return new Promise((r) => setTimeout(r, ms));
}
