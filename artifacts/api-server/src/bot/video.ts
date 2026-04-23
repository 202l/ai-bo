import { spawn } from "node:child_process";
import { mkdir, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { logger } from "../lib/logger";
import {
  generateSceneImage,
  type VideoScript,
  type Scene,
} from "./ai";

const SCENE_DURATION_SECONDS = 3.2;
const VIDEO_WIDTH = 1080;
const VIDEO_HEIGHT = 1920;

async function runFfmpeg(args: string[]): Promise<void> {
  return new Promise((resolve, reject) => {
    const proc = spawn("ffmpeg", ["-y", "-hide_banner", "-loglevel", "error", ...args]);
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
  caption: string,
  outputPath: string,
): Promise<void> {
  const wrapped = wrapCaption(caption);
  const escaped = escapeDrawText(wrapped);
  const filter = [
    `scale=${VIDEO_WIDTH}:${VIDEO_HEIGHT}:force_original_aspect_ratio=increase`,
    `crop=${VIDEO_WIDTH}:${VIDEO_HEIGHT}`,
    `zoompan=z='min(zoom+0.0015,1.15)':d=${Math.round(SCENE_DURATION_SECONDS * 30)}:s=${VIDEO_WIDTH}x${VIDEO_HEIGHT}:fps=30`,
    `drawbox=x=0:y=ih*0.74:w=iw:h=ih*0.18:color=black@0.55:t=fill`,
    `drawtext=text='${escaped}':fontcolor=white:fontsize=64:line_spacing=12:box=0:x=(w-text_w)/2:y=h*0.76:shadowcolor=black:shadowx=2:shadowy=2`,
    `format=yuv420p`,
  ].join(",");

  await runFfmpeg([
    "-loop",
    "1",
    "-t",
    SCENE_DURATION_SECONDS.toString(),
    "-i",
    imagePath,
    "-vf",
    filter,
    "-r",
    "30",
    "-c:v",
    "libx264",
    "-preset",
    "veryfast",
    "-pix_fmt",
    "yuv420p",
    outputPath,
  ]);
}

async function concatClips(
  clipPaths: string[],
  outputPath: string,
): Promise<void> {
  const listPath = path.join(path.dirname(outputPath), "concat.txt");
  const listBody = clipPaths
    .map((p) => `file '${p.replace(/'/g, "'\\''")}'`)
    .join("\n");
  await writeFile(listPath, listBody, "utf-8");
  await runFfmpeg([
    "-f",
    "concat",
    "-safe",
    "0",
    "-i",
    listPath,
    "-c",
    "copy",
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
    const captions: string[] = [];
    captions.push(script.hook || script.scenes[0]!.caption);
    for (let i = 1; i < script.scenes.length; i++) {
      captions.push(script.scenes[i]!.caption);
    }
    while (captions.length < script.scenes.length) {
      captions.push(script.scenes[captions.length]!.caption);
    }

    const scenesToRender: Array<{ scene: Scene; caption: string }> =
      script.scenes.map((scene, idx) => ({
        scene,
        caption: captions[idx] ?? scene.caption,
      }));

    logger.info({ count: scenesToRender.length }, "Generating scene images");
    const imagePaths = await Promise.all(
      scenesToRender.map(async ({ scene }, idx) => {
        const buffer = await generateSceneImage(scene.imagePrompt);
        const p = path.join(workDir, `scene-${idx}.png`);
        await writeFile(p, buffer);
        return p;
      }),
    );

    logger.info("Building scene clips");
    const clipPaths: string[] = [];
    for (let i = 0; i < scenesToRender.length; i++) {
      const out = path.join(workDir, `clip-${i}.mp4`);
      await buildSceneClip(imagePaths[i]!, scenesToRender[i]!.caption, out);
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
