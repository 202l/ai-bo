import Anthropic from "@anthropic-ai/sdk";
import OpenAI from "openai";

const anthropicBaseUrl = process.env["AI_INTEGRATIONS_ANTHROPIC_BASE_URL"];
const anthropicApiKey = process.env["AI_INTEGRATIONS_ANTHROPIC_API_KEY"];
const openaiBaseUrl = process.env["AI_INTEGRATIONS_OPENAI_BASE_URL"];
const openaiApiKey = process.env["AI_INTEGRATIONS_OPENAI_API_KEY"];

if (!anthropicBaseUrl || !anthropicApiKey) {
  throw new Error("Missing Anthropic AI integration env vars");
}
if (!openaiBaseUrl || !openaiApiKey) {
  throw new Error("Missing OpenAI AI integration env vars");
}

export const anthropic = new Anthropic({
  baseURL: anthropicBaseUrl,
  apiKey: anthropicApiKey,
});

export const openai = new OpenAI({
  baseURL: openaiBaseUrl,
  apiKey: openaiApiKey,
});

export interface Scene {
  caption: string;
  imagePrompt: string;
}

export interface VideoScript {
  title: string;
  hook: string;
  scenes: Scene[];
  socialCaption: string;
}

export async function generateVideoScript(topic: string): Promise<VideoScript> {
  const message = await anthropic.messages.create({
    model: "claude-sonnet-4-6",
    max_tokens: 2048,
    system:
      "You are a viral TikTok scriptwriter. You write short, punchy, addictive vertical-video scripts. Every script has a strong hook in the first 2 seconds, vivid imagery, and a satisfying payoff. Output ONLY valid JSON, no commentary.",
    messages: [
      {
        role: "user",
        content: `Write a TikTok-style vertical video about: "${topic}".

Return ONLY a JSON object matching exactly this shape:
{
  "title": "string, max 60 chars",
  "hook": "string, max 80 chars, the on-screen hook line for the first scene",
  "scenes": [
    { "caption": "string, the on-screen text for this scene, MAX 90 chars, punchy", "imagePrompt": "string, vivid cinematic visual description, vertical 9:16, no on-screen text" }
  ],
  "socialCaption": "string, the social caption with 3-5 hashtags"
}

Requirements:
- Exactly 5 scenes.
- Each caption is short on-screen text (max 90 chars). No emojis.
- imagePrompt must be vivid, specific, cinematic, and explicitly contain no on-screen text.
- Tone matches the topic (story, fact, motivation, horror, etc.).
- No markdown, no code fences. JSON only.`,
      },
    ],
  });

  const block = message.content[0];
  if (!block || block.type !== "text") {
    throw new Error("Unexpected response from Anthropic");
  }
  const raw = block.text.trim();
  const cleaned = raw
    .replace(/^```(?:json)?\s*/i, "")
    .replace(/\s*```$/i, "")
    .trim();
  const parsed = JSON.parse(cleaned) as VideoScript;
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
  const message = await anthropic.messages.create({
    model: "claude-sonnet-4-6",
    max_tokens: 2048,
    system:
      "You write vivid, engaging short stories in the style of viral TikTok storytime narrations. First-person voice, cliffhanger pacing, conversational tone. No emojis.",
    messages: [
      {
        role: "user",
        content: `Write a short, gripping storytime narration (about 250-400 words) about: "${topic}". Start with a hook line, build tension, end with a twist or punchline.`,
      },
    ],
  });
  const block = message.content[0];
  if (!block || block.type !== "text") {
    throw new Error("Unexpected response from Anthropic");
  }
  return block.text.trim();
}

export async function generateSceneImage(prompt: string): Promise<Buffer> {
  const result = await openai.images.generate({
    model: "gpt-image-1",
    prompt: `${prompt}. Vertical 9:16 cinematic composition, dramatic lighting, photo-realistic, ultra detailed, no text, no captions, no watermarks.`,
    size: "1024x1536",
    n: 1,
  });
  const data = result.data?.[0];
  if (!data?.b64_json) {
    throw new Error("Image generation returned no data");
  }
  return Buffer.from(data.b64_json, "base64");
}
