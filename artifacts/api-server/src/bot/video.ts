import { spawn } from "node:child_process";
import { mkdir, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { logger } from "../lib/logger";
import {
  generateMinecraftBackgroundImage,
  generateNarrationAudio,
  generateSceneImage,
  type Mood,
  type MorningShowScript,
  type VideoScript,
} from "./ai";

const VIDEO_WIDTH = 1080;
const VIDEO_HEIGHT = 1920;
const MIN_SCENE_DURATION = 2.5;
const SCENE_TAIL_PADDING = 0.4;

export type ProgressFn = (message: string) => Promise<void> | void;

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

interface MusicProfile {
  // chord notes in Hz
  chord: number[];
  // base loudness multiplier (lower = quieter under voice)
  level: number;
  // optional rhythmic pulse (Hz, period in seconds)
  pulse?: number;
  // lowpass cutoff
  lowpass: number;
}

const MOOD_TO_PROFILE: Record<Mood, MusicProfile> = {
  // A minor pad
  cinematic: { chord: [110, 164.81, 220, 261.63], level: 0.07, lowpass: 1800 },
  // dissonant low drone, slow pulse
  suspense: {
    chord: [73.42, 110, 138.59, 220],
    level: 0.08,
    pulse: 0.5,
    lowpass: 900,
  },
  // C major triad with rhythmic pulse
  upbeat: {
    chord: [130.81, 164.81, 196, 261.63],
    level: 0.06,
    pulse: 2,
    lowpass: 2200,
  },
  // soft major add9 pad
  calm: { chord: [146.83, 220, 277.18, 329.63], level: 0.05, lowpass: 1400 },
  // big minor chord
  dramatic: { chord: [82.41, 130.81, 196, 261.63], level: 0.09, lowpass: 1600 },
  // detuned eerie tone
  mysterious: {
    chord: [98, 116.54, 174.61, 233.08],
    level: 0.07,
    lowpass: 1200,
  },
  // major lift
  inspiring: {
    chord: [130.81, 196, 246.94, 329.63],
    level: 0.06,
    pulse: 1.5,
    lowpass: 2400,
  },
};

async function generateBackgroundMusic(
  mood: Mood,
  durationSeconds: number,
  outputPath: string,
): Promise<void> {
  const profile = MOOD_TO_PROFILE[mood] ?? MOOD_TO_PROFILE.cinematic;
  const dur = Math.max(2, durationSeconds);

  const sineInputs: string[] = [];
  for (const freq of profile.chord) {
    sineInputs.push(
      "-f",
      "lavfi",
      "-t",
      dur.toString(),
      "-i",
      `sine=frequency=${freq}:sample_rate=44100`,
    );
  }
  // soft brown noise bed
  sineInputs.push(
    "-f",
    "lavfi",
    "-t",
    dur.toString(),
    "-i",
    "anoisesrc=color=brown:sample_rate=44100:amplitude=0.15",
  );

  const inputCount = profile.chord.length + 1;
  const noiseIdx = profile.chord.length;
  const chordWeights = profile.chord.map(() => "1").join(" ");
  let filter = `amix=inputs=${profile.chord.length}:weights=${chordWeights}:normalize=0[chord];`;
  filter += `[${noiseIdx}:a]volume=0.4[noise];`;
  filter += `[chord][noise]amix=inputs=2:weights=4 1:normalize=0[mix];`;
  // gentle envelope: fade in 1.5s, fade out 1.5s
  filter += `[mix]lowpass=f=${profile.lowpass},`;
  if (profile.pulse) {
    // tremolo to suggest rhythm
    filter += `tremolo=f=${profile.pulse}:d=0.3,`;
  }
  filter += `volume=${profile.level},`;
  filter += `afade=t=in:st=0:d=1.5,afade=t=out:st=${(dur - 1.5).toFixed(2)}:d=1.5[out]`;

  const chordMaps: string[] = [];
  for (let i = 0; i < profile.chord.length; i++) {
    chordMaps.push(`[${i}:a]`);
  }
  const fullFilter =
    chordMaps.join("") +
    `amix=inputs=${profile.chord.length}:weights=${chordWeights}:normalize=0[chord];` +
    `[${noiseIdx}:a]volume=0.4[noise];` +
    `[chord][noise]amix=inputs=2:weights=4 1:normalize=0[mix];` +
    `[mix]lowpass=f=${profile.lowpass}` +
    (profile.pulse ? `,tremolo=f=${profile.pulse}:d=0.3` : "") +
    `,volume=${profile.level}` +
    `,afade=t=in:st=0:d=1.5,afade=t=out:st=${(dur - 1.5).toFixed(2)}:d=1.5[out]`;

  // suppress unused 'filter' variable
  void filter;
  void inputCount;

  await runFfmpeg([
    ...sineInputs,
    "-filter_complex",
    fullFilter,
    "-map",
    "[out]",
    "-ac",
    "2",
    "-ar",
    "44100",
    "-c:a",
    "pcm_s16le",
    outputPath,
  ]);
}

type MotionPreset = { z: string; x: string; y: string };

function pickMotionPreset(sceneIndex: number, totalFrames: number): MotionPreset {
  const N = totalFrames.toString();
  const presets: MotionPreset[] = [
    {
      z: `min(1.05+0.0018*on,1.45)`,
      x: `(iw-iw/zoom)*on/${N}`,
      y: `ih/2-(ih/zoom)/2`,
    },
    {
      z: `min(1.05+0.0018*on,1.45)`,
      x: `(iw-iw/zoom)*(1-on/${N})`,
      y: `ih/2-(ih/zoom)/2`,
    },
    {
      z: `max(1.45-0.0018*on,1.0)`,
      x: `iw/2-(iw/zoom)/2`,
      y: `ih/2-(ih/zoom)/2`,
    },
    {
      z: `min(1.05+0.0018*on,1.45)`,
      x: `iw/2-(iw/zoom)/2`,
      y: `(ih-ih/zoom)*on/${N}`,
    },
    {
      z: `min(1.05+0.0018*on,1.45)`,
      x: `iw/2-(iw/zoom)/2`,
      y: `(ih-ih/zoom)*(1-on/${N})`,
    },
    {
      z: `min(1.05+0.0016*on,1.4)`,
      x: `(iw-iw/zoom)*on/${N}`,
      y: `(ih-ih/zoom)*on/${N}`,
    },
    {
      z: `min(1.05+0.0016*on,1.4)`,
      x: `(iw-iw/zoom)*(1-on/${N})`,
      y: `(ih-ih/zoom)*on/${N}`,
    },
  ];
  return presets[sceneIndex % presets.length]!;
}

async function buildSceneClip(
  imagePath: string,
  audioPath: string,
  caption: string,
  durationSeconds: number,
  sceneIndex: number,
  outputPath: string,
): Promise<void> {
  const wrapped = wrapCaption(caption);
  const escaped = escapeDrawText(wrapped);
  const fps = 30;
  const totalFrames = Math.max(1, Math.round(durationSeconds * fps));
  const SRC_W = VIDEO_WIDTH * 2;
  const SRC_H = VIDEO_HEIGHT * 2;
  const motion = pickMotionPreset(sceneIndex, totalFrames);
  const filter = [
    `scale=${SRC_W}:${SRC_H}:force_original_aspect_ratio=increase`,
    `crop=${SRC_W}:${SRC_H}`,
    `zoompan=z='${motion.z}':x='${motion.x}':y='${motion.y}':d=${totalFrames}:s=${VIDEO_WIDTH}x${VIDEO_HEIGHT}:fps=${fps}`,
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

async function concatClipsVideoOnly(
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

async function muxMusic(
  videoPath: string,
  musicPath: string,
  outputPath: string,
): Promise<void> {
  // Mix existing voice track with music; voice ducking via sidechaincompress
  await runFfmpeg([
    "-i",
    videoPath,
    "-i",
    musicPath,
    "-filter_complex",
    "[0:a]asplit=2[voice1][voice2];" +
      "[1:a][voice1]sidechaincompress=threshold=0.05:ratio=8:attack=20:release=400[ducked];" +
      "[voice2][ducked]amix=inputs=2:weights=1 1:normalize=0[aout]",
    "-map",
    "0:v",
    "-map",
    "[aout]",
    "-c:v",
    "copy",
    "-c:a",
    "aac",
    "-b:a",
    "192k",
    "-movflags",
    "+faststart",
    "-shortest",
    outputPath,
  ]);
}

export interface RenderedVideo {
  videoPath: string;
  cleanup: () => Promise<void>;
}

export async function renderVideoFromScript(
  script: VideoScript,
  onProgress?: ProgressFn,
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

  const progress = async (msg: string) => {
    logger.info({ msg }, "Render progress");
    if (onProgress) {
      try {
        await onProgress(msg);
      } catch (err) {
        logger.warn({ err }, "Progress callback failed");
      }
    }
  };

  try {
    await progress(
      `Generating ${script.scenes.length} scene visuals and voiceovers in parallel...`,
    );

    let completed = 0;
    const total = script.scenes.length;
    const assets = await Promise.all(
      script.scenes.map(async (scene, idx) => {
        const [imageBuffer, audioBuffer] = await Promise.all([
          generateSceneImage(scene.imagePrompt),
          generateNarrationAudio(scene.narration),
        ]);
        const imagePath = path.join(workDir, `scene-${idx}.png`);
        const audioPath = path.join(workDir, `scene-${idx}.mp3`);
        await writeFile(imagePath, imageBuffer);
        await writeFile(audioPath, audioBuffer);
        const audioDuration = await probeDuration(audioPath);
        const duration =
          Math.max(MIN_SCENE_DURATION, audioDuration) + SCENE_TAIL_PADDING;
        completed += 1;
        await progress(`Scene ${completed}/${total} ready (image + voice).`);
        return { imagePath, audioPath, duration, scene };
      }),
    );

    await progress("Cutting scenes together...");
    const clipPaths: string[] = [];
    for (let i = 0; i < assets.length; i++) {
      const a = assets[i]!;
      const out = path.join(workDir, `clip-${i}.mp4`);
      const caption = i === 0 && script.hook ? script.hook : a.scene.caption;
      await buildSceneClip(a.imagePath, a.audioPath, caption, a.duration, i, out);
      clipPaths.push(out);
    }

    const stitchedPath = path.join(workDir, "stitched.mp4");
    await concatClipsVideoOnly(clipPaths, stitchedPath);

    const totalDuration = assets.reduce((sum, a) => sum + a.duration, 0);
    await progress(
      `Composing ${script.mood} background music (${totalDuration.toFixed(1)}s)...`,
    );
    const musicPath = path.join(workDir, "music.wav");
    await generateBackgroundMusic(script.mood, totalDuration + 0.5, musicPath);

    await progress("Mixing voice with music and finalizing...");
    const finalPath = path.join(workDir, "video.mp4");
    await muxMusic(stitchedPath, musicPath, finalPath);

    return { videoPath: finalPath, cleanup };
  } catch (err) {
    await cleanup();
    throw err;
  }
}

async function buildMorningShowClip(
  imagePath: string,
  audioPath: string,
  speakerLabel: string,
  lineText: string,
  durationSeconds: number,
  sceneIndex: number,
  outputPath: string,
): Promise<void> {
  const wrappedLine = wrapCaption(lineText, 26);
  const escapedLine = escapeDrawText(wrappedLine);
  const escapedSpeaker = escapeDrawText(speakerLabel.toUpperCase());
  const speakerColor =
    speakerLabel.toLowerCase() === "brooke" ? "0xff7eb3" : "0x7ec8ff";
  const fps = 30;
  const totalFrames = Math.max(1, Math.round(durationSeconds * fps));
  const SRC_W = VIDEO_WIDTH * 2;
  const SRC_H = VIDEO_HEIGHT * 2;
  const motion = pickMotionPreset(sceneIndex, totalFrames);
  const filter = [
    `scale=${SRC_W}:${SRC_H}:force_original_aspect_ratio=increase`,
    `crop=${SRC_W}:${SRC_H}`,
    `zoompan=z='${motion.z}':x='${motion.x}':y='${motion.y}':d=${totalFrames}:s=${VIDEO_WIDTH}x${VIDEO_HEIGHT}:fps=${fps}`,
    // dim overlay so subtitles pop
    `drawbox=x=0:y=ih*0.55:w=iw:h=ih*0.42:color=black@0.55:t=fill`,
    // speaker name pill
    `drawbox=x=(w-520)/2:y=h*0.58:w=520:h=80:color=${speakerColor}@0.85:t=fill`,
    `drawtext=text='${escapedSpeaker}':fontcolor=white:fontsize=52:x=(w-text_w)/2:y=h*0.58+14:shadowcolor=black:shadowx=2:shadowy=2`,
    // dialogue line
    `drawtext=text='${escapedLine}':fontcolor=white:fontsize=60:line_spacing=14:x=(w-text_w)/2:y=h*0.70:shadowcolor=black:shadowx=2:shadowy=2`,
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

export async function renderMorningShow(
  script: MorningShowScript,
  onProgress?: ProgressFn,
): Promise<RenderedVideo> {
  const workDir = path.join(tmpdir(), `morningshow-${randomUUID()}`);
  await mkdir(workDir, { recursive: true });

  const cleanup = async () => {
    try {
      await rm(workDir, { recursive: true, force: true });
    } catch (err) {
      logger.warn({ err, workDir }, "Failed to cleanup work dir");
    }
  };

  const progress = async (msg: string) => {
    logger.info({ msg }, "Morning show progress");
    if (onProgress) {
      try {
        await onProgress(msg);
      } catch (err) {
        logger.warn({ err }, "Progress callback failed");
      }
    }
  };

  try {
    await progress("Generating Minecraft parkour backgrounds...");
    const NUM_BG = 3;
    const bgBuffers = await Promise.all(
      Array.from({ length: NUM_BG }, () => generateMinecraftBackgroundImage()),
    );
    const bgPaths: string[] = [];
    for (let i = 0; i < bgBuffers.length; i++) {
      const p = path.join(workDir, `bg-${i}.png`);
      await writeFile(p, bgBuffers[i]!);
      bgPaths.push(p);
    }

    await progress(
      `Voicing ${script.lines.length} dialogue lines (Brooke + Jubal)...`,
    );
    let voicedCount = 0;
    const lineAssets = await Promise.all(
      script.lines.map(async (line, idx) => {
        const audioBuffer = await generateNarrationAudio(
          line.text,
          line.speaker,
        );
        const audioPath = path.join(workDir, `line-${idx}.mp3`);
        await writeFile(audioPath, audioBuffer);
        const audioDuration = await probeDuration(audioPath);
        const duration =
          Math.max(MIN_SCENE_DURATION, audioDuration) + SCENE_TAIL_PADDING;
        voicedCount += 1;
        await progress(
          `Voiced ${voicedCount}/${script.lines.length} lines.`,
        );
        return { audioPath, duration, line };
      }),
    );

    await progress("Cutting morning show together...");
    const clipPaths: string[] = [];
    for (let i = 0; i < lineAssets.length; i++) {
      const a = lineAssets[i]!;
      const bg = bgPaths[i % bgPaths.length]!;
      const out = path.join(workDir, `clip-${i}.mp4`);
      await buildMorningShowClip(
        bg,
        a.audioPath,
        a.line.speaker,
        a.line.text,
        a.duration,
        i,
        out,
      );
      clipPaths.push(out);
    }

    const finalPath = path.join(workDir, "morningshow.mp4");
    await concatClipsVideoOnly(clipPaths, finalPath);

    return { videoPath: finalPath, cleanup };
  } catch (err) {
    await cleanup();
    throw err;
  }
}
