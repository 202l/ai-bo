import {
  Client,
  Events,
  GatewayIntentBits,
  REST,
  Routes,
  SlashCommandBuilder,
  AttachmentBuilder,
  MessageFlags,
  type ChatInputCommandInteraction,
} from "discord.js";
import { readFile } from "node:fs/promises";
import { logger } from "../lib/logger";
import {
  generateMorningShowScript,
  generateStory,
  generateVideoScript,
} from "./ai";
import { renderMorningShow, renderVideoFromScript } from "./video";

const TOKEN = process.env["DISCORD_BOT_TOKEN"];

const commands = [
  new SlashCommandBuilder()
    .setName("video")
    .setDescription("Generate a TikTok-style vertical video about any topic")
    .addStringOption((opt) =>
      opt
        .setName("topic")
        .setDescription("What should the video be about?")
        .setRequired(true)
        .setMaxLength(300),
    ),
  new SlashCommandBuilder()
    .setName("story")
    .setDescription("Generate a viral TikTok-style storytime narration")
    .addStringOption((opt) =>
      opt
        .setName("topic")
        .setDescription("What should the story be about?")
        .setRequired(true)
        .setMaxLength(300),
    ),
  new SlashCommandBuilder()
    .setName("morningshow")
    .setDescription(
      "Generate a Brooke & Jubal style morning-radio video over Minecraft parkour",
    ),
  new SlashCommandBuilder()
    .setName("ping")
    .setDescription("Check if the bot is alive"),
].map((c) => c.toJSON());

async function registerCommands(clientId: string): Promise<void> {
  if (!TOKEN) return;
  const rest = new REST({ version: "10" }).setToken(TOKEN);
  await rest.put(Routes.applicationCommands(clientId), { body: commands });
  logger.info({ count: commands.length }, "Registered Discord slash commands");
}

async function handleVideo(
  interaction: ChatInputCommandInteraction,
): Promise<void> {
  const topic = interaction.options.getString("topic", true);
  await interaction.deferReply();

  const startedAt = Date.now();
  const status: { stage: string; details: string[] } = {
    stage: "Writing the script",
    details: [],
  };
  let lastUpdate = 0;
  let updateInFlight: Promise<unknown> | null = null;

  const renderStatus = (): string => {
    const elapsed = Math.round((Date.now() - startedAt) / 1000);
    const detailLines = status.details
      .slice(-4)
      .map((d) => `• ${d}`)
      .join("\n");
    return (
      `Generating a TikTok video about **${topic}** — ${elapsed}s elapsed\n` +
      `**${status.stage}**` +
      (detailLines ? `\n${detailLines}` : "")
    );
  };

  const flushUpdate = async (force = false) => {
    const now = Date.now();
    if (!force && now - lastUpdate < 1500) return;
    if (updateInFlight) return;
    lastUpdate = now;
    updateInFlight = interaction
      .editReply(renderStatus())
      .catch((err) => logger.warn({ err }, "Failed to edit reply"))
      .finally(() => {
        updateInFlight = null;
      });
    await updateInFlight;
  };

  const setStage = async (stage: string) => {
    status.stage = stage;
    status.details = [];
    await flushUpdate(true);
  };

  const addDetail = async (detail: string) => {
    status.details.push(detail);
    await flushUpdate(false);
  };

  await flushUpdate(true);

  let cleanup: (() => Promise<void>) | undefined;
  try {
    const script = await generateVideoScript(topic);
    await setStage(`Got the script: "${script.title}" (${script.mood} mood)`);

    const rendered = await renderVideoFromScript(script, async (msg) => {
      const lower = msg.toLowerCase();
      if (lower.startsWith("generating")) await setStage(msg);
      else if (lower.startsWith("cutting")) await setStage(msg);
      else if (lower.startsWith("composing")) await setStage(msg);
      else if (lower.startsWith("mixing")) await setStage(msg);
      else await addDetail(msg);
    });
    cleanup = rendered.cleanup;
    await setStage("Uploading to Discord...");

    const buffer = await readFile(rendered.videoPath);
    const filename = `${script.title
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/^-|-$/g, "")
      .slice(0, 40) || "tiktok"}.mp4`;
    const file = new AttachmentBuilder(buffer, { name: filename });

    const captionLine = script.socialCaption
      ? `\n\n${script.socialCaption}`
      : "";

    await interaction.editReply({
      content: `**${script.title}**${captionLine}`,
      files: [file],
    });
  } catch (err) {
    logger.error({ err, topic }, "Failed to generate video");
    const message =
      err instanceof Error ? err.message : "Unknown error generating video";
    await interaction.editReply(
      `Sorry, I could not generate that video. (${message.slice(0, 300)})`,
    );
  } finally {
    if (cleanup) await cleanup();
  }
}

async function handleMorningShow(
  interaction: ChatInputCommandInteraction,
): Promise<void> {
  await interaction.deferReply();
  const startedAt = Date.now();
  const status: { stage: string; details: string[] } = {
    stage: "Picking a juicy morning-show topic",
    details: [],
  };
  let lastUpdate = 0;
  let updateInFlight: Promise<unknown> | null = null;

  const renderStatus = (): string => {
    const elapsed = Math.round((Date.now() - startedAt) / 1000);
    const detailLines = status.details
      .slice(-4)
      .map((d) => `• ${d}`)
      .join("\n");
    return (
      `Cooking up a Brooke & Jubal style morning-show — ${elapsed}s elapsed\n` +
      `**${status.stage}**` +
      (detailLines ? `\n${detailLines}` : "")
    );
  };

  const flushUpdate = async (force = false) => {
    const now = Date.now();
    if (!force && now - lastUpdate < 1500) return;
    if (updateInFlight) return;
    lastUpdate = now;
    updateInFlight = interaction
      .editReply(renderStatus())
      .catch((err) => logger.warn({ err }, "Failed to edit reply"))
      .finally(() => {
        updateInFlight = null;
      });
    await updateInFlight;
  };
  const setStage = async (stage: string) => {
    status.stage = stage;
    status.details = [];
    await flushUpdate(true);
  };
  const addDetail = async (detail: string) => {
    status.details.push(detail);
    await flushUpdate(false);
  };

  await flushUpdate(true);

  let cleanup: (() => Promise<void>) | undefined;
  try {
    const script = await generateMorningShowScript();
    await setStage(`Topic: "${script.title}"`);

    const rendered = await renderMorningShow(script, async (msg) => {
      const lower = msg.toLowerCase();
      if (
        lower.startsWith("generating") ||
        lower.startsWith("voicing") ||
        lower.startsWith("cutting")
      ) {
        await setStage(msg);
      } else {
        await addDetail(msg);
      }
    });
    cleanup = rendered.cleanup;
    await setStage("Uploading to Discord...");

    const buffer = await readFile(rendered.videoPath);
    const filename = `${script.title
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/^-|-$/g, "")
      .slice(0, 40) || "morningshow"}.mp4`;
    const file = new AttachmentBuilder(buffer, { name: filename });

    const captionLine = script.socialCaption
      ? `\n\n${script.socialCaption}`
      : "";

    await interaction.editReply({
      content: `**${script.title}**\n${script.topic}${captionLine}`,
      files: [file],
    });
  } catch (err) {
    logger.error({ err }, "Failed to generate morning show");
    const message =
      err instanceof Error ? err.message : "Unknown error generating video";
    await interaction.editReply(
      `Sorry, I could not generate the morning show. (${message.slice(0, 300)})`,
    );
  } finally {
    if (cleanup) await cleanup();
  }
}

async function handleStory(
  interaction: ChatInputCommandInteraction,
): Promise<void> {
  const topic = interaction.options.getString("topic", true);
  await interaction.deferReply();
  try {
    const story = await generateStory(topic);
    const chunks = chunkText(`**Storytime: ${topic}**\n\n${story}`, 1900);
    await interaction.editReply(chunks[0]!);
    for (let i = 1; i < chunks.length; i++) {
      await interaction.followUp(chunks[i]!);
    }
  } catch (err) {
    logger.error({ err, topic }, "Failed to generate story");
    const message =
      err instanceof Error ? err.message : "Unknown error generating story";
    await interaction.editReply(
      `Sorry, I could not write that story. (${message.slice(0, 300)})`,
    );
  }
}

function chunkText(text: string, size: number): string[] {
  const chunks: string[] = [];
  for (let i = 0; i < text.length; i += size) {
    chunks.push(text.slice(i, i + size));
  }
  return chunks;
}

export async function startDiscordBot(): Promise<void> {
  if (!TOKEN) {
    logger.warn("DISCORD_BOT_TOKEN not set; skipping Discord bot startup");
    return;
  }

  const client = new Client({ intents: [GatewayIntentBits.Guilds] });

  client.once(Events.ClientReady, async (c) => {
    logger.info({ user: c.user.tag }, "Discord bot ready");
    try {
      await registerCommands(c.user.id);
    } catch (err) {
      logger.error({ err }, "Failed to register slash commands");
    }
  });

  client.on(Events.InteractionCreate, async (interaction) => {
    if (!interaction.isChatInputCommand()) return;
    try {
      if (interaction.commandName === "video") await handleVideo(interaction);
      else if (interaction.commandName === "story")
        await handleStory(interaction);
      else if (interaction.commandName === "morningshow")
        await handleMorningShow(interaction);
      else if (interaction.commandName === "ping") {
        await interaction.reply({
          content: "Pong! Bot is alive.",
          flags: MessageFlags.Ephemeral,
        });
      }
    } catch (err) {
      logger.error({ err, command: interaction.commandName }, "Handler error");
      if (interaction.deferred || interaction.replied) {
        await interaction
          .editReply("Something went wrong handling that command.")
          .catch(() => undefined);
      } else {
        await interaction
          .reply({
            content: "Something went wrong handling that command.",
            flags: MessageFlags.Ephemeral,
          })
          .catch(() => undefined);
      }
    }
  });

  await client.login(TOKEN);
}
