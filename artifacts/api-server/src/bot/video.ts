import { spawn } from "node:child_process";
import { mkdir, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { logger } from "../lib/logger";
import {
  generateNarrationAudio,
  generateSceneImage,
  type VideoScript,
} from "./ai";

const VIDEO_WIDTH = 1080;
const VIDEO_HEIGHT = 1920;
const MIN_SCENE_DURATION = 2.5;
const SCENE_TAIL_PADDING = 0.4;

async function runFfmpeg(args: string[]): Promise<void> {
  return new Promise((resolve, reject) => {
    const proc = spawn("ffmpeg", [
      "-y",
      "-hide_banner",
      "-loglevel",
      "error",
      ...args,
    ]);
    let stderr = "";
    proc.stderr.on("data", (chunk) => {
      stderr += chunk.toString();
    });
    proc.on("error", (err) => reject(err));
    proc.on("close", (code) => {
      if (code === 0) resolve();
      else reject(new Error(`ffmpeg exited ${code}: ${stderr}`));
    });
  });
}

async function probeDuration(filePath: string): Promise<number> {
  return new Promise((resolve, reject) => {
    const proc = spawn("ffprobe", [
      "-v",
      "error",
      "-show_entries",
      "format=duration",
      "-of",
      "default=noprint_wrappers=1:nokey=1",
      filePath,
    ]);
    let stdout = "";
    let stderr = "";
    proc.stdout.on("data", (c) => (stdout += c.toString()));
    proc.stderr.on("data", (c) => (stderr += c.toString()));
    proc.on("error", reject);
    proc.on("close", (code) => {
      if (code !== 0) {
        reject(new Error(`ffprobe failed: ${stderr}`));
        return;
      }
      const value = parseFloat(stdout.trim());
      if (Number.isFinite(value)) resolve(value);
      else reject(new Error(`Could not parse duration: ${stdout}`));
    });
  });
}

function escapeDrawText(text: string): string {
  return text
    .replace(/\\/g, "\\\\")
    .replace(/:/g, "\\:")
    .replace(/'/g, "\u2019")
    .replace(/%/g, "\\%");
}

function wrapCaption(text: string, maxCharsPerLine = 22): string {
  const words = text.split(/\s+/);
  const lines: string[] = [];
  let current = "";
  for (const word of words) {
    if ((current + " " + word).trim().length > maxCharsPerLine) {
      if (current) lines.push(current.trim());
      current = word;
    } else {
      current = (current + " " + word).trim();
    }
  }
  if (current) lines.push(current.trim());
  return lines.join("\n");
}

async function buildSceneClip(
  imagePath: string,
  audioPath: string,
  caption: string,
  durationSeconds: number,
  outputPath: string,
): Promise<void> {
  const wrapped = wrapCaption(caption);
  const escaped = escapeDrawText(wrapped);
  const fps = 30;
  const totalFrames = Math.max(1, Math.round(durationSeconds * fps));
  const filter = [
    `scale=${VIDEO_WIDTH}:${VIDEO_HEIGHT}:force_original_aspect_ratio=increase`,
    `crop=${VIDEO_WIDTH}:${VIDEO_HEIGHT}`,
    `zoompan=z='min(zoom+0.0012,1.18)':d=${totalFrames}:s=${VIDEO_WIDTH}x${VIDEO_HEIGHT}:fps=${fps}`,
    `drawbox=x=0:y=ih*0.74:w=iw:h=ih*0.18:color=black@0.55:t=fill`,
    `drawtext=text='${escaped}':fontcolor=white:fontsize=64:line_spacing=12:box=0:x=(w-text_w)/2:y=h*0.76:shadowcolor=black:shadowx=2:shadowy=2`,
    `format=yuv420p`,
  ].join(",");

  await runFfmpeg([
    "-loop",
    "1",
    "-t",
    durationSeconds.toString(),
    "-i",
    imagePath,
    "-i",
    audioPath,
    "-vf",
    filter,
    "-r",
    fps.toString(),
    "-c:v",
    "libx264",
    "-preset",
    "veryfast",
    "-pix_fmt",
    "yuv420p",
    "-c:a",
    "aac",
    "-b:a",
    "192k",
    "-ar",
    "44100",
    "-ac",
    "2",
    "-shortest",
    "-t",
    durationSeconds.toString(),
    "-movflags",
    "+faststart",
    outputPath,
  ]);
}

async function concatClips(
  clipPaths: string[],
  outputPath: string,
): Promise<void> {
  const inputs: string[] = [];
  for (const p of clipPaths) {
    inputs.push("-i", p);
  }
  const filterParts: string[] = [];
  for (let i = 0; i < clipPaths.length; i++) {
    filterParts.push(`[${i}:v:0][${i}:a:0]`);
  }
  const filter = `${filterParts.join("")}concat=n=${clipPaths.length}:v=1:a=1[v][a]`;

  await runFfmpeg([
    ...inputs,
    "-filter_complex",
    filter,
    "-map",
    "[v]",
    "-map",
    "[a]",
    "-c:v",
    "libx264",
    "-preset",
    "veryfast",
    "-pix_fmt",
    "yuv420p",
    "-c:a",
    "aac",
    "-b:a",
    "192k",
    "-movflags",
    "+faststart",
    outputPath,
  ]);
}

export interface RenderedVideo {
  videoPath: string;
  cleanup: () => Promise<void>;
}

export async function renderVideoFromScript(
  script: VideoScript,
): Promise<RenderedVideo> {
  const workDir = path.join(tmpdir(), `tikbot-${randomUUID()}`);
  await mkdir(workDir, { recursive: true });

  const cleanup = async () => {
    try {
      await rm(workDir, { recursive: true, force: true });
    } catch (err) {
      logger.warn({ err, workDir }, "Failed to cleanup work dir");
    }
  };

  try {
    logger.info({ count: script.scenes.length }, "Generating images and audio");

    const assets = await Promise.all(
      script.scenes.map(async (scene, idx) => {
        const [imageBuffer, audioBuffer] = await Promise.all([
          generateSceneImage(scene.imagePrompt),
          generateNarrationAudio(scene.narration),
        ]);
        const imagePath = path.join(workDir, `scene-${idx}.png`);
        const audioPath = path.join(workDir, `scene-${idx}.wav`);
        await writeFile(imagePath, imageBuffer);
        await writeFile(audioPath, audioBuffer);
        const audioDuration = await probeDuration(audioPath);
        const duration =
          Math.max(MIN_SCENE_DURATION, audioDuration) + SCENE_TAIL_PADDING;
        return { imagePath, audioPath, duration, scene };
      }),
    );

    logger.info("Building scene clips");
    const clipPaths: string[] = [];
    for (let i = 0; i < assets.length; i++) {
      const a = assets[i]!;
      const out = path.join(workDir, `clip-${i}.mp4`);
      const caption = i === 0 && script.hook ? script.hook : a.scene.caption;
      await buildSceneClip(a.imagePath, a.audioPath, caption, a.duration, out);
      clipPaths.push(out);
    }

    const finalPath = path.join(workDir, "video.mp4");
    await concatClips(clipPaths, finalPath);

    return { videoPath: finalPath, cleanup };
  } catch (err) {
    await cleanup();
    throw err;
  }
}
