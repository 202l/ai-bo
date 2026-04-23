import { MsEdgeTTS, OUTPUT_FORMAT } from "msedge-tts";
import { logger } from "../lib/logger";

const groqApiKey = process.env["GROQ_API_KEY"];
const geminiApiKey = process.env["GEMINI_API_KEY"];

if (!groqApiKey && !geminiApiKey) {
  throw new Error("Missing both GROQ_API_KEY and GEMINI_API_KEY — need at least one");
}

const GROQ_MODEL = "llama-3.3-70b-versatile";
const GROQ_URL = "https://api.groq.com/openai/v1/chat/completions";

const GEMINI_MODEL = "gemini-2.0-flash-lite";
const GEMINI_URL = geminiApiKey
  ? `https://generativelanguage.googleapis.com/v1beta/models/${GEMINI_MODEL}:generateContent?key=${geminiApiKey}`
  : "";

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export interface Scene {
  narration: string;
  caption: string;
  imagePrompt: string;
}

export type Mood =
  | "cinematic"
  | "suspense"
  | "upbeat"
  | "calm"
  | "dramatic"
  | "mysterious"
  | "inspiring";

export interface VideoScript {
  title: string;
  hook: string;
  scenes: Scene[];
  socialCaption: string;
  mood: Mood;
}

export type MorningShowSpeaker = "brooke" | "jubal";

export interface MorningShowLine {
  speaker: MorningShowSpeaker;
  text: string;
}

export interface MorningShowScript {
  title: string;
  topic: string;
  lines: MorningShowLine[];
  socialCaption: string;
}

async function callGroq(
  systemPrompt: string,
  userPrompt: string,
  expectJson: boolean,
): Promise<string> {
  if (!groqApiKey) throw new Error("Groq not configured");
  const body = {
    model: GROQ_MODEL,
    temperature: 0.95,
    max_tokens: 2048,
    messages: [
      { role: "system", content: systemPrompt },
      { role: "user", content: userPrompt },
    ],
    ...(expectJson ? { response_format: { type: "json_object" } } : {}),
  };
  const maxAttempts = 4;
  let lastErr = "";
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    const res = await fetch(GROQ_URL, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${groqApiKey}`,
      },
      body: JSON.stringify(body),
    });
    if (res.ok) {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const data = (await res.json()) as any;
      const text = data?.choices?.[0]?.message?.content;
      if (!text || typeof text !== "string") {
        throw new Error("Groq returned no text");
      }
      return text.trim();
    }
    lastErr = await res.text();
    const isRetryable = res.status === 429 || res.status >= 500;
    if (!isRetryable || attempt === maxAttempts) {
      throw new Error(`Groq error ${res.status}: ${lastErr.slice(0, 200)}`);
    }
    await sleep(Math.min(30_000, 1_500 * 2 ** (attempt - 1)));
  }
  throw new Error(`Groq error: ${lastErr.slice(0, 200)}`);
}

async function callGemini(
  systemPrompt: string,
  userPrompt: string,
  expectJson: boolean,
): Promise<string> {
  if (!geminiApiKey) throw new Error("Gemini not configured");
  const body = {
    systemInstruction: { parts: [{ text: systemPrompt }] },
    contents: [{ role: "user", parts: [{ text: userPrompt }] }],
    generationConfig: {
      temperature: 0.95,
      maxOutputTokens: 2048,
      ...(expectJson ? { responseMimeType: "application/json" } : {}),
    },
  };
  const maxAttempts = 4;
  let lastErr = "";
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    const res = await fetch(GEMINI_URL, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });
    if (res.ok) {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const data = (await res.json()) as any;
      const text = data?.candidates?.[0]?.content?.parts?.[0]?.text;
      if (!text || typeof text !== "string") {
        throw new Error("Gemini returned no text");
      }
      return text.trim();
    }
    lastErr = await res.text();
    const isRetryable = res.status === 429 || res.status >= 500;
    if (!isRetryable || attempt === maxAttempts) {
      throw new Error(`Gemini error ${res.status}: ${lastErr.slice(0, 200)}`);
    }
    await sleep(Math.min(30_000, 1_500 * 2 ** (attempt - 1)));
  }
  throw new Error(`Gemini error: ${lastErr.slice(0, 200)}`);
}

async function callLLM(
  systemPrompt: string,
  userPrompt: string,
  expectJson: boolean,
): Promise<string> {
  const errors: string[] = [];
  if (groqApiKey) {
    try {
      return await callGroq(systemPrompt, userPrompt, expectJson);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      logger.warn({ err: msg }, "Groq failed, trying Gemini fallback");
      errors.push(`Groq: ${msg}`);
    }
  }
  if (geminiApiKey) {
    try {
      return await callGemini(systemPrompt, userPrompt, expectJson);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      errors.push(`Gemini: ${msg}`);
    }
  }
  throw new Error(`All AI providers failed. ${errors.join(" | ")}`);
}

function stripCodeFences(s: string): string {
  return s
    .replace(/^```(?:json)?\s*/i, "")
    .replace(/\s*```$/i, "")
    .trim();
}

export async function generateVideoScript(topic: string): Promise<VideoScript> {
  const text = await callLLM(
    "You are a viral TikTok scriptwriter. You write short, punchy, addictive vertical-video scripts. Every script has a strong hook in the first 2 seconds, vivid imagery, and a satisfying payoff. Output ONLY valid JSON, no commentary.",
    `Write a TikTok-style vertical video about: "${topic}".

Return ONLY a JSON object matching exactly this shape:
{
  "title": "string, max 60 chars",
  "hook": "string, max 80 chars, the on-screen hook line for the first scene",
  "scenes": [
    {
      "narration": "string, the spoken voiceover for this scene, ONE OR TWO short sentences, 8-22 words, conversational, no emojis, no stage directions, just the words to be read aloud",
      "caption": "string, the on-screen text for this scene, MAX 80 chars, punchy short version of the narration",
      "imagePrompt": "string, vivid cinematic visual description, vertical 9:16, no on-screen text"
    }
  ],
  "socialCaption": "string, the social caption with 3-5 hashtags",
  "mood": "one of: cinematic | suspense | upbeat | calm | dramatic | mysterious | inspiring"
}

Requirements:
- Exactly 5 scenes.
- Mood describes the overall emotional tone for background music selection.
- Narration is the spoken voiceover (8-22 words per scene). When read at a normal pace each scene's narration should take 4-7 seconds.
- Caption is a short on-screen text version of the narration (max 80 chars).
- imagePrompt must be vivid, specific, cinematic, and explicitly contain no on-screen text.
- Tone matches the topic.
- No emojis anywhere.
- No markdown, no code fences. JSON only.`,
    true,
  );
  const parsed = JSON.parse(stripCodeFences(text)) as VideoScript;
  if (
    !parsed.scenes ||
    !Array.isArray(parsed.scenes) ||
    parsed.scenes.length === 0
  ) {
    throw new Error("Script missing scenes");
  }
  return parsed;
}

export async function generateStory(topic: string): Promise<string> {
  return callLLM(
    "You write vivid, engaging short stories in the style of viral TikTok storytime narrations. First-person voice, cliffhanger pacing, conversational tone. No emojis.",
    `Write a short, gripping storytime narration (about 250-400 words) about: "${topic}". Start with a hook line, build tension, end with a twist or punchline.`,
    false,
  );
}

export async function generateMorningShowScript(): Promise<MorningShowScript> {
  const text = await callLLM(
    "You are a writer for a morning radio show in the style of Brooke and Jubal in the Morning. You write short, addictive, dramatic call-in style segments with two co-hosts (Brooke, female, warm and reactive; and Jubal, male, energetic and joking). Output ONLY valid JSON.",
    `Invent a NEW juicy morning-show segment topic right now (relationship drama, weird confession, second-date update, awkward office story, a wild text someone got, etc.) and write the dialogue.

Return ONLY a JSON object matching this shape exactly:
{
  "title": "string, max 60 chars, the segment name",
  "topic": "string, max 100 chars, one-sentence summary of the situation",
  "lines": [
    { "speaker": "brooke" | "jubal", "text": "what they say, 6-22 words, conversational, no emojis, no stage directions" }
  ],
  "socialCaption": "string, social caption with 3-5 hashtags like #morningshow #brookeandjubal #storytime"
}

Requirements:
- Exactly 10 lines of dialogue total, alternating mostly between brooke and jubal (you can have 2 in a row occasionally).
- Open with a hook line that immediately sets up the drama.
- Build tension, then end with a punchline or cliffhanger.
- Lines must read naturally aloud, like real radio banter (reactions, "no way", "wait wait wait", "okay so", etc.).
- No emojis. No markdown. No code fences. JSON only.`,
    true,
  );
  const parsed = JSON.parse(stripCodeFences(text)) as MorningShowScript;
  if (!parsed.lines || !Array.isArray(parsed.lines) || parsed.lines.length === 0) {
    throw new Error("Morning show script missing lines");
  }
  return parsed;
}

export type NarratorVoice = "onyx" | "nova" | "brooke" | "jubal";

const VOICE_TO_EDGE: Record<NarratorVoice, string> = {
  onyx: "en-US-GuyNeural",
  nova: "en-US-JennyNeural",
  brooke: "en-US-JennyNeural",
  jubal: "en-US-DavisNeural",
};

export async function generateNarrationAudio(
  text: string,
  voice: NarratorVoice = "onyx",
): Promise<Buffer> {
  const tts = new MsEdgeTTS();
  await tts.setMetadata(
    VOICE_TO_EDGE[voice],
    OUTPUT_FORMAT.AUDIO_24KHZ_96KBITRATE_MONO_MP3,
  );
  const { audioStream } = tts.toStream(text);
  const chunks: Buffer[] = [];
  await new Promise<void>((resolve, reject) => {
    audioStream.on("data", (c: Buffer) => chunks.push(c));
    audioStream.on("end", () => resolve());
    audioStream.on("close", () => resolve());
    audioStream.on("error", (e: Error) => reject(e));
  });
  if (chunks.length === 0) throw new Error("Edge TTS returned no audio");
  return Buffer.concat(chunks);
}

export async function generateSceneImage(prompt: string): Promise<Buffer> {
  const fullPrompt = `${prompt}. Vertical 9:16 cinematic composition, dramatic lighting, photo-realistic, ultra detailed, no text, no captions, no watermarks.`;
  const seed = Math.floor(Math.random() * 1_000_000);
  const url = `https://image.pollinations.ai/prompt/${encodeURIComponent(fullPrompt)}?width=1024&height=1536&nologo=true&enhance=true&seed=${seed}`;
  const res = await fetch(url);
  if (!res.ok) {
    throw new Error(`Pollinations image error ${res.status}`);
  }
  const ab = await res.arrayBuffer();
  return Buffer.from(ab);
}

export async function generateMinecraftBackgroundImage(): Promise<Buffer> {
  const variants = [
    "first person view of minecraft parkour, blocky voxel world, jumping between floating stone and grass blocks, bright blue sky, vibrant colors, video game screenshot",
    "minecraft parkour map, first person perspective, leaping over lava with blocky islands, sunset sky, voxel art style, video game footage",
    "minecraft skyblock parkour, blocky world, narrow paths of cobblestone and oak planks high in the sky, clouds below, video game screenshot",
    "minecraft jungle parkour, first person, vines and wooden blocks, dense voxel jungle canopy, sunlight beams, video game style",
  ];
  const pick = variants[Math.floor(Math.random() * variants.length)]!;
  return generateSceneImage(pick);
}
