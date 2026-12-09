import { economyTransactionDefaults } from "./db.js";
import { ensureLogWebhook } from "./log-webhooks.js";
import crypto from "node:crypto";
import path from "node:path";
import express, { NextFunction, Request, Response } from "express";
import cookieSession from "cookie-session";
import helmet from "helmet";
import { ChannelType, ContainerBuilder, MessageFlags, PermissionFlagsBits, SeparatorBuilder, TextDisplayBuilder } from "discord.js";
import { bot } from "./bot.js";
import { config } from "./config.js";
import { db, ensureDefaultEconomySystem, ensureDefaultSystem, setSystemModuleEnabled, settingsFor, systemModuleEnabled, xpForLevel } from "./db.js";
import "./types.js";
import { feedbackStore } from "./feedback.js";
import {
  activatePremiumSubscription, createPremiumSubscription, discordPremiumAssignment, handlePayPalWebhook,
  PremiumAssignmentError, premiumStatus, setDiscordPremiumAssignment, shopPremiumPauses, startPremiumSync
} from "./premium.js";

import { moderationSettings, moderationCases, validateWarningRules } from "./moderation.js";
import { autoModError, deleteAutoModRule, listAutoModRules, writeAutoModRule } from "./automod.js";
import { composeEmbed, composeV2Container, EmbedInputError, updateV2Text } from "./embed-composer.js";
import { canSendWelcome, isWelcomeChannel, renderGuildMemberCard, setMemberCardChannel, memberCardChannelId } from "./welcome.js";
import { badgeIconSource, renderMemberCard } from "./level-card.js";
import { canSetAutoRole, listAutoRoles, maxAutoRoleHours, saveAutoRole } from "./auto-roles.js";
import { creatorPlatformColorDefaults, deleteCreatorAlert, listCreatorAlerts, listCreatorPlatformAvatars, listCreatorPlatformColors, previewCreatorAlert, saveCreatorAlert, saveCreatorPlatformAvatar, saveCreatorPlatformColor, startCreatorAlerts } from "./creator-alerts.js";

const app = express();
const localGuilds = new Map<string, import("discord.js").Guild>();
const localUser = { id: "100000000000000002", username: "Local Tester", avatar: null, accessToken: "" };
if (config.redirectUri.startsWith("https://")) app.set("trust proxy", 1);
app.use(helmet({ contentSecurityPolicy: false }));
app.use(express.json());
app.use(cookieSession({ name: "crazyland", keys: [config.sessionSecret], httpOnly: true, sameSite: "lax", secure: config.redirectUri.startsWith("https://"), maxAge: 7 * 864e5 }));
app.use((req, res, next) => {
  if (!localGuilds.size) return next();
  if (req.hostname !== "localhost" && req.hostname !== "127.0.0.1") return res.sendStatus(403);
  if (req.method !== "GET" && req.headers.origin !== new URL(config.redirectUri).origin) return res.sendStatus(403);
  req.session!.user = localUser;
  next();
});
app.get("/dashboard.html", (req, res) => res.redirect("/manage" + req.originalUrl.slice(req.path.length)));
app.get(["/manage", /^\/manage\/\d{17,20}\/modules\/(?:levels|economy|moderation|premium|creator-alerts|tools(?:\/(?:embeds|welcome|auto-roles|creator-alerts))?)\/?$/], (req, res) => {
  if (!req.session?.user) {
    req.session!.dashboardReturn = req.originalUrl;
    return authorizeDiscord(req, res, false);
  }
  res.sendFile(path.resolve("public/dashboard.html"));
});
app.use(express.static("public"));
app.get("/assets/emoji-data.json", (_req, res) => res.sendFile(path.resolve("node_modules/@emoji-mart/data/sets/15/native.json")));
app.use("/assets/emoji-twitter", express.static(path.resolve("node_modules/emoji-datasource-twitter/img/twitter/64"), { immutable: true, maxAge: "30d" }));

const requireUser = (req: Request, res: Response, next: NextFunction) => req.session?.user ? next() : res.status(401).json({ error: "Sign in required" });
const isSingleUnicodeEmoji = (value: string) => {
  const graphemes = [...new Intl.Segmenter(undefined, { granularity: "grapheme" }).segment(value)];
  return graphemes.length === 1 && /[\p{Extended_Pictographic}\p{Regional_Indicator}]/u.test(value);
};
const api = async (url: string, token: string, retry = true): Promise<unknown> => {
  const response = await fetch(`https://discord.com/api/v10${url}`, { headers: { Authorization: `Bearer ${token}` } });
  if (response.status === 429 && retry) {
    const body = await response.json().catch(() => ({})) as { retry_after?: number };
    const waitMs = Math.min(10_000, Math.max(250, Math.ceil((body.retry_after ?? 1) * 1000)));
    await new Promise(resolve => setTimeout(resolve, waitMs));
    return api(url, token, false);
  }
  if (!response.ok) throw new Error(`Discord API returned ${response.status}`);
  return response.json();
};

type DiscordGuild = { id: string; name: string; icon: string | null; permissions: string };
const guildCache = new Map<string, { expiresAt: number; value: Promise<DiscordGuild[]> }>();
const leaderboardProfileCache = new Map<string, { expiresAt: number; value: Promise<import("discord.js").User | null> }>();
function userGuilds(userId: string, token: string) {
  const cached = guildCache.get(userId);
  if (cached && cached.expiresAt > Date.now()) return cached.value;
  const value = api("/users/@me/guilds", token).then(result => result as DiscordGuild[]).catch(error => {
    guildCache.delete(userId);
    throw error;
  });
  guildCache.set(userId, { expiresAt: Date.now() + 60_000, value });
  return value;
}

function leaderboardProfile(userId: string) {
  const cached = leaderboardProfileCache.get(userId);
  if (cached && cached.expiresAt > Date.now()) return cached.value;
  const value = bot.users.fetch(userId, { force: true }).catch(() => null);
  leaderboardProfileCache.set(userId, { expiresAt: Date.now() + 5 * 60_000, value });
  return value;
}

function authorizeDiscord(req: Request, res: Response, install: boolean) {
  const state = crypto.randomBytes(24).toString("hex");
  req.session!.oauthState = state;
  req.session!.oauthInstall = install;
  const query = new URLSearchParams({ client_id: config.clientId, redirect_uri: config.redirectUri, response_type: "code", scope: "identify guilds", state });
  if (install) {
    query.set("scope", "bot applications.commands identify guilds");
    const permissions = PermissionFlagsBits.ManageRoles | PermissionFlagsBits.ViewChannel |
      PermissionFlagsBits.SendMessages | PermissionFlagsBits.EmbedLinks | PermissionFlagsBits.ReadMessageHistory |
      PermissionFlagsBits.ManageGuild | PermissionFlagsBits.ModerateMembers |
      PermissionFlagsBits.ViewAuditLog | PermissionFlagsBits.ChangeNickname | PermissionFlagsBits.ManageWebhooks |
      PermissionFlagsBits.BanMembers | PermissionFlagsBits.KickMembers | PermissionFlagsBits.ManageMessages |
      PermissionFlagsBits.AttachFiles;
    query.set("permissions", permissions.toString());
    query.set("integration_type", "0");
  }
  res.redirect(`https://discord.com/oauth2/authorize?${query}`);
}

app.get("/invite", (req, res) => {
  delete req.session!.dashboardReturn;
  authorizeDiscord(req, res, true);
});
app.get("/auth/discord", (req, res) => res.redirect("/manage"));

app.get("/auth/discord/callback", async (req, res) => {
  if (!req.query.code || req.query.state !== req.session?.oauthState) return res.status(400).send("Invalid OAuth state");
  const body = new URLSearchParams({ client_id: config.clientId, client_secret: config.clientSecret, grant_type: "authorization_code", code: String(req.query.code), redirect_uri: config.redirectUri });
  const tokenResponse = await fetch("https://discord.com/api/v10/oauth2/token", { method: "POST", headers: { "Content-Type": "application/x-www-form-urlencoded" }, body });
  if (!tokenResponse.ok) return res.status(502).send("Discord sign-in failed");
  const token = await tokenResponse.json() as { access_token: string; guild?: { id: string } };
  const user = await api("/users/@me", token.access_token) as { id: string; username: string; avatar: string | null };
  guildCache.delete(user.id);
  req.session!.user = { ...user, accessToken: token.access_token };
  const guildId = req.session!.oauthInstall ? token.guild?.id ?? req.query.guild_id : undefined;
  const dashboardReturn = req.session!.dashboardReturn;
  delete req.session!.oauthState;
  delete req.session!.oauthInstall;
  delete req.session!.dashboardReturn;
  // The dashboard only selects this hint if it appears in the manageable, installed server list.
  const dashboard = typeof guildId === "string" && /^\d{17,20}$/.test(guildId)
    ? `/manage/${guildId}/modules/levels?installed=1`
    : dashboardReturn ?? "/manage";
  res.redirect(dashboard);
});

app.post("/auth/logout", (req, res) => { if (req.session?.user) guildCache.delete(req.session.user.id); req.session = null; res.status(204).end(); });
const feedback = feedbackStore(db);
app.get("/api/feedback", (req, res) => {
  const page = Number(req.query.page || 1);
  if (!Number.isSafeInteger(page) || page < 1) return res.status(400).json({ error: "Invalid page" });
  res.json(feedback.list(page));
});
app.post("/api/feedback", requireUser, (req, res) => {
  if (req.headers.origin !== new URL(config.redirectUri).origin || !req.is("application/json")) return res.status(403).json({ error: "Invalid request" });
  try { res.status(201).json(feedback.create(req.session!.user!, req.body)); }
  catch (error) {
    const message = error instanceof Error ? error.message : "Could not submit feedback.";
    if (message.startsWith("Please wait")) return res.status(429).json({ error: message });
    if (/^(Choose |Enter )/.test(message)) return res.status(400).json({ error: message });
    res.status(500).json({ error: "Could not submit feedback. Please try again." });
  }
});
app.get("/api/meta", (_req, res) => res.json({ clientId: config.clientId }));
app.get("/api/me", requireUser, (req, res) => res.json({ id: req.session!.user!.id, username: req.session!.user!.username, avatar: req.session!.user!.avatar }));

app.get("/api/guilds", requireUser, async (req, res) => {
  if (localGuilds.size) return res.json([...localGuilds.values()].map(guild => ({
    id: guild.id, name: guild.name, icon: guild.icon, previewIcon: guild.iconURL?.(), installed: true, ...serverPremiumIndicators(guild.id)
  })));
  const user = req.session!.user!;
  const guilds = await userGuilds(user.id, user.accessToken);
  const manageable = guilds.filter(g => (BigInt(g.permissions) & PermissionFlagsBits.ManageGuild) === PermissionFlagsBits.ManageGuild);
  res.json(manageable.map(guild => {
    const installed = bot.guilds.cache.has(guild.id);
    return { ...guild, installed, ...serverPremiumIndicators(installed ? guild.id : null) };
  }));
});

function canManage(req: Request, res: Response, next: NextFunction) {
  const guild = bot.guilds.cache.get(String(req.params.guildId));
  if (!guild) return res.status(404).json({ error: "Bot is not in this server" });
  if (localGuilds.has(guild.id)) return next();
  const user = req.session!.user!;
  userGuilds(user.id, user.accessToken).then(guilds => {
    const match = guilds.find(g => g.id === guild.id);
    if (!match || (BigInt(match.permissions) & PermissionFlagsBits.ManageGuild) !== PermissionFlagsBits.ManageGuild) return res.status(403).json({ error: "Manage Server permission required" });
    next();
  }).catch(next);
}

const paymentOrigin = new URL(config.redirectUri).origin;

function premiumPauses(guildId: string, plan: ReturnType<typeof premiumStatus>) {
  if (plan.active) return { levels: 0, economy: 0, shopItems: {}, creatorAlerts: 0, autoRoles: 0 };
  const count = (sql: string, limit: number) => Number(db.prepare(sql).get(guildId, limit)?.count ?? 0);
  return {
    levels: count("SELECT COUNT(*) AS count FROM (SELECT id, enabled FROM leveling_systems WHERE guild_id = ? ORDER BY id LIMIT -1 OFFSET ?) WHERE enabled = 1", plan.systemLimit),
    economy: count("SELECT COUNT(*) AS count FROM (SELECT id, enabled FROM economy_systems WHERE guild_id = ? AND deleted = 0 ORDER BY id LIMIT -1 OFFSET ?) WHERE enabled = 1", plan.systemLimit),
    shopItems: Object.fromEntries(shopPremiumPauses(guildId, plan)),
    creatorAlerts: count("SELECT COUNT(*) AS count FROM (SELECT id FROM creator_alerts WHERE guild_id = ? ORDER BY id LIMIT -1 OFFSET ?)", plan.creatorAlertLimit),
    autoRoles: count("SELECT COUNT(*) AS count FROM auto_roles WHERE guild_id = ? AND hours > ?", maxAutoRoleHours(guildId))
  };
}

function serverPremiumIndicators(guildId: string | null) {
  if (!guildId) return { premiumActive: false, premiumPaused: false };
  const plan = premiumStatus(guildId);
  const pauses = premiumPauses(guildId, plan);
  const premiumPaused = Boolean(pauses.levels || pauses.economy || pauses.creatorAlerts || pauses.autoRoles || Object.keys(pauses.shopItems).length);
  return { premiumActive: plan.active, premiumPaused };
}

function dashboardPremium(guildId: string, userId: string) {
  const plan = premiumStatus(guildId);
  return {
    ...plan, discordAssignment: discordPremiumAssignment(userId), paused: premiumPauses(guildId, plan),
    autoRoleMaxHours: maxAutoRoleHours(guildId)
  };
}

const creatorAlertsPath = "/api/guilds/:guildId/creator-alerts";
app.get(creatorAlertsPath + "/:id/preview", requireUser, canManage, async (req, res, next) => {
  const guildId = String(req.params.guildId);
  const id = Number(req.params.id);
  if (!Number.isSafeInteger(id) || id < 1) return res.status(404).json({ error: "Alert not found." });
  try {
    const preview = await previewCreatorAlert(guildId, id, localGuilds.has(guildId));
    if (!preview) return res.status(404).json({ error: "Alert not found." });
    res.json(preview);
  } catch (error) {
    next(error);
  }
});
app.get(creatorAlertsPath, requireUser, canManage, (req, res) => {
  const guild = bot.guilds.cache.get(String(req.params.guildId))!;
  const channels = guild.channels.cache
    .filter(channel => channel.type === ChannelType.GuildText || channel.type === ChannelType.GuildAnnouncement)
    .sort((a, b) => a.rawPosition - b.rawPosition)
    .map(({ id, name }) => ({ id, name }));
  res.json({
    channels, alerts: listCreatorAlerts(guild.id), platformAvatars: listCreatorPlatformAvatars(guild.id),
    platformColors: listCreatorPlatformColors(guild.id), platformColorDefaults: creatorPlatformColorDefaults,
    limit: premiumStatus(guild.id).creatorAlertLimit,
    customWebhookAvatars: premiumStatus(guild.id).active,
    preview: localGuilds.has(guild.id)
  });
});

app.put(creatorAlertsPath + "/platform-colors/:platform", requireUser, canManage, (req, res) => {
  if (req.headers.origin !== paymentOrigin || !req.is("application/json")) return res.status(403).json({ error: "Invalid request" });
  try {
    const color = saveCreatorPlatformColor(String(req.params.guildId), String(req.params.platform), req.body?.color);
    res.json({ color });
  } catch (error) {
    const message = error instanceof Error && !("code" in error) ? error.message : "Could not save this color.";
    res.status(400).json({ error: message });
  }
});

app.put(creatorAlertsPath + "/platform-avatars/:platform", requireUser, canManage, (req, res) => {
  if (req.headers.origin !== paymentOrigin || !req.is("application/json")) return res.status(403).json({ error: "Invalid request" });
  try {
    const avatar = saveCreatorPlatformAvatar(String(req.params.guildId), String(req.params.platform), req.body?.avatar);
    res.json({ avatar });
  } catch (error) {
    const message = error instanceof Error && !("code" in error) ? error.message : "Could not save this avatar.";
    res.status(400).json({ error: message });
  }
});

const writeCreatorAlert = async (req: Request, res: Response) => {
  if (req.headers.origin !== paymentOrigin || !req.is("application/json")) return res.status(403).json({ error: "Invalid request" });
  const guild = bot.guilds.cache.get(String(req.params.guildId))!;
  const id = req.params.id === undefined ? undefined : Number(req.params.id);
  if (id !== undefined && (!Number.isSafeInteger(id) || id < 1)) return res.status(400).json({ error: "Invalid alert." });
  try {
    await saveCreatorAlert(guild, req.body ?? {}, localGuilds.has(guild.id), id);
    res.json({ alerts: listCreatorAlerts(guild.id), limit: premiumStatus(guild.id).creatorAlertLimit });
  } catch (error) {
    const message = error instanceof Error && !("code" in error) ? error.message : "Could not save this alert.";
    res.status(400).json({ error: message });
  }
};
app.post(creatorAlertsPath, requireUser, canManage, writeCreatorAlert);
app.put(creatorAlertsPath + "/:id", requireUser, canManage, writeCreatorAlert);
app.delete(creatorAlertsPath + "/:id", requireUser, canManage, (req, res) => {
  if (req.headers.origin !== paymentOrigin) return res.status(403).json({ error: "Invalid request" });
  const guildId = String(req.params.guildId);
  const id = Number(req.params.id);
  if (!Number.isSafeInteger(id) || !deleteCreatorAlert(guildId, id)) return res.status(404).json({ error: "Alert not found." });
  res.json({ alerts: listCreatorAlerts(guildId), limit: premiumStatus(guildId).creatorAlertLimit });
});

const autoRolesPath = "/api/guilds/:guildId/tools/auto-roles";
app.get(autoRolesPath, requireUser, canManage, async (req, res) => {
  const guild = bot.guilds.cache.get(String(req.params.guildId))!;
  const local = localGuilds.has(guild.id);
  const actor = local ? null : await guild.members.fetch({ user: req.session!.user!.id, force: true }).catch(() => null);
  if (!local && !actor?.permissions.has([PermissionFlagsBits.ManageGuild, PermissionFlagsBits.ManageRoles]))
    return res.status(403).json({ error: "Manage Server and Manage Roles permissions are required." });
  if (!local) await guild.members.fetchMe();
  const roles = guild.roles.cache.filter(role => role.id !== guild.id && (local ? !role.managed : canSetAutoRole(role, actor!)))
    .map(({ id, name }) => ({ id, name }));
  res.json({ roles, rules: listAutoRoles(guild.id), maxHours: maxAutoRoleHours(guild.id) });
});

app.put(autoRolesPath + "/:roleId", requireUser, canManage, async (req, res) => {
  if (req.headers.origin !== paymentOrigin || !req.is("application/json"))
    return res.status(403).json({ error: "Invalid request" });
  const guild = bot.guilds.cache.get(String(req.params.guildId))!;
  const roleId = String(req.params.roleId);
  const { enabled, hours } = req.body ?? {};
  const maxHours = maxAutoRoleHours(guild.id);
  if (!/^\d{17,20}$/.test(roleId) || typeof enabled !== "boolean" ||
      (enabled && hours !== null && (!Number.isInteger(hours) || hours < 1 || hours > maxHours)))
    return res.status(400).json({ error: `Choose Permanent or enter 1 to ${maxHours} hours.` });
  const local = localGuilds.has(guild.id);
  const actor = local ? null : await guild.members.fetch({ user: req.session!.user!.id, force: true }).catch(() => null);
  if (!local && !actor?.permissions.has([PermissionFlagsBits.ManageGuild, PermissionFlagsBits.ManageRoles]))
    return res.status(403).json({ error: "Manage Server and Manage Roles permissions are required." });
  if (enabled) {
    if (roleId === guild.id) return res.status(400).json({ error: "The @everyone role is already assigned to every member." });
    if (!local) await guild.members.fetchMe({ force: true });
    const role = local ? guild.roles.cache.get(roleId) : await guild.roles.fetch(roleId, { force: true });
    if (!role || (local ? role.managed : !canSetAutoRole(role, actor!)))
      return res.status(400).json({ error: "Choose a role that you and the bot can manage." });
    if (hours !== null && hours > maxAutoRoleHours(guild.id))
      return res.status(403).json({ error: "This duration requires Server Premium." });
  }
  saveAutoRole(guild.id, roleId, enabled ? hours : undefined);
  res.json({ roleId, hours: enabled ? hours : null });
});

app.get("/api/guilds/:guildId/tools/welcome/preview", requireUser, canManage, async (req, res) => {
  const guild = bot.guilds.cache.get(String(req.params.guildId))!;
  const user = req.session!.user!;
  const avatarUrl = user.avatar && !localGuilds.has(guild.id)
    ? `https://cdn.discordapp.com/avatars/${user.id}/${user.avatar}.png?size=256`
    : path.resolve("public/images/gear.png");
  const member = localGuilds.has(guild.id) ? null : await guild.members.fetch(user.id).catch(() => null);
  const image = member
    ? await renderGuildMemberCard(member, "welcome")
    : await renderMemberCard({ username: user.username, avatarUrl }, guild.name, "welcome");
  res.set("Cache-Control", "private, no-store").type("png").send(image);
});

for (const kind of ["welcome", "goodbye"] as const) {
  const memberCardPath = "/api/guilds/:guildId/tools/" + kind;
  app.get(memberCardPath, requireUser, canManage, async (req, res) => {
    const guild = bot.guilds.cache.get(String(req.params.guildId))!;
    const botMember = localGuilds.has(guild.id) ? null : await guild.members.fetchMe();
    const channels = [...guild.channels.cache.values()]
      .filter(channel => botMember ? canSendWelcome(channel, botMember) : isWelcomeChannel(channel))
      .map(({ id, name }) => ({ id, name }));
    res.json({ channelId: memberCardChannelId(guild.id, kind), channels });
  });

  app.put(memberCardPath, requireUser, canManage, async (req, res) => {
    if (req.headers.origin !== paymentOrigin || !req.is("application/json"))
      return res.status(403).json({ error: "Invalid request" });
    const guild = bot.guilds.cache.get(String(req.params.guildId))!;
    const channelId = req.body?.channelId;
    if (channelId !== null && (typeof channelId !== "string" || !/^\d{17,20}$/.test(channelId)))
      return res.status(400).json({ error: `Choose a ${kind} channel.` });
    if (channelId !== null) {
      const channel = localGuilds.has(guild.id)
        ? guild.channels.cache.get(channelId) ?? null
        : await guild.channels.fetch(channelId, { force: true }).catch(() => null);
      const allowed = localGuilds.has(guild.id)
        ? isWelcomeChannel(channel)
        : canSendWelcome(channel, await guild.members.fetchMe({ force: true }));
      if (!allowed) return res.status(400).json({ error: "Choose a channel where the bot can send messages and attach files." });
    }
    setMemberCardChannel(guild.id, kind, channelId);
    res.json({ channelId });
  });
}

function canSendComposedEmbed(
  channel: import("discord.js").GuildBasedChannel | null,
  member: import("discord.js").GuildMember,
  botMember: import("discord.js").GuildMember
): channel is import("discord.js").TextChannel | import("discord.js").NewsChannel {
  if (channel?.type !== ChannelType.GuildText && channel?.type !== ChannelType.GuildAnnouncement) return false;
  const send = [PermissionFlagsBits.ViewChannel, PermissionFlagsBits.SendMessages, PermissionFlagsBits.EmbedLinks];
  return !!channel.permissionsFor(member)?.has(send) && !!channel.permissionsFor(botMember)?.has(send);
}

const embedPath = "/api/guilds/:guildId/tools/embeds";
const editEmbedPath = embedPath + "/:channelId/:messageId";
db.exec(`CREATE TABLE IF NOT EXISTS saved_tool_embeds (
  guild_id TEXT NOT NULL, channel_id TEXT NOT NULL, message_id TEXT NOT NULL, name TEXT NOT NULL,
  PRIMARY KEY (guild_id, message_id)
)`);
const saveToolEmbed = db.prepare(`INSERT INTO saved_tool_embeds (guild_id, channel_id, message_id, name)
  VALUES (?, ?, ?, ?) ON CONFLICT(guild_id, message_id) DO UPDATE SET name = excluded.name`);
const listToolEmbeds = db.prepare(`SELECT channel_id AS channelId, message_id AS messageId, name
  FROM saved_tool_embeds WHERE guild_id = ? ORDER BY name COLLATE NOCASE, message_id`);
const removeToolEmbed = db.prepare("DELETE FROM saved_tool_embeds WHERE guild_id = ? AND channel_id = ? AND message_id = ?");

function toolEmbedName(value: unknown) {
  const name = typeof value === "string" ? value.trim() : "";
  if (!name || name.length > 100) throw new EmbedInputError("Enter an embed name of up to 100 characters.");
  return name;
}

app.route(editEmbedPath).all(requireUser, canManage).all(async (req, res) => {
  const editing = req.method === "PATCH";
  if (req.method !== "GET" && !editing) return res.sendStatus(405);
  if (editing && (req.headers.origin !== paymentOrigin || !req.is("application/json")))
    return res.status(403).json({ error: "Invalid request" });
  const guild = bot.guilds.cache.get(String(req.params.guildId))!;
  const channelId = String(req.params.channelId);
  const messageId = String(req.params.messageId);
  if (![channelId, messageId].every(id => /^\d{17,20}$/.test(id)))
    return res.status(400).json({ error: "Enter a Discord message link." });
  try {
    const [member, botMember, channel] = await Promise.all([
      guild.members.fetch({ user: req.session!.user!.id, force: true }).catch(() => null),
      guild.members.fetchMe(),
      guild.channels.fetch(channelId, { force: true }).catch(() => null)
    ]);
    if (!member?.permissions.has(PermissionFlagsBits.ManageGuild) || channel?.guildId !== guild.id ||
        !canSendComposedEmbed(channel, member, botMember) ||
        !channel.permissionsFor(member)?.has(PermissionFlagsBits.ReadMessageHistory) ||
        !channel.permissionsFor(botMember)?.has(PermissionFlagsBits.ReadMessageHistory))
      return res.status(403).json({ error: "You and the bot need access to read and send messages in that channel." });
    const message = await channel.messages.fetch({ message: messageId, force: true });
    if (message.author.id !== bot.user?.id || !message.editable)
      return res.status(403).json({ error: "Only messages sent by this bot can be edited here." });
    const version = message.editedTimestamp;
    const v2 = message.flags.has(MessageFlags.IsComponentsV2);
    if (!v2 && (message.embeds.length !== 1 || message.embeds[0].data.type !== "rich"))
      return res.status(400).json({ error: "Choose a message with one regular embed." });
    if (editing && req.body?.version !== version)
      return res.status(409).json({ error: "This message has changed. Load it again before saving." });
    if (v2) {
      // Discord returns the rendered layout, so retain it rather than guessing the original fields.
      const components = message.components.map(component => component.toJSON());
      if (!editing) return res.json({ components, url: message.url, version });
      const updated = updateV2Text(components, req.body?.textBlocks);
      const saved = await message.edit({ components: updated, allowedMentions: { parse: [], users: [], roles: [] } });
      return res.json({ url: saved.url, version: saved.editedTimestamp });
    } else {
      if (!editing) return res.json({ embed: message.embeds[0].toJSON(), url: message.url, version });
      const saved = await message.edit({ embeds: [composeEmbed(req.body?.embed)], allowedMentions: { parse: [], users: [], roles: [] } });
      return res.json({ url: saved.url, version: saved.editedTimestamp });
    }
  } catch (error) {
    // Discord's Unknown Message code confirms the saved message no longer exists.
    if (error instanceof Error && "code" in error && error.code === 10008) {
      removeToolEmbed.run(guild.id, channelId, messageId);
      return res.status(404).json({ error: "Discord message not found.", code: "saved_embed_missing" });
    }
    if (error instanceof EmbedInputError) return res.status(400).json({ error: error.message });
    res.status(502).json({ error: "Discord could not load or save the message." });
  }
});
app.get(embedPath, requireUser, canManage, async (req, res) => {
  const guild = bot.guilds.cache.get(String(req.params.guildId))!;
  if (localGuilds.has(guild.id)) return res.json({
    channels: guild.channels.cache.map(({ id, name }) => ({ id, name })),
    saved: []
  });
  try {
    const [member, botMember, channels] = await Promise.all([
      guild.members.fetch({ user: req.session!.user!.id, force: true }).catch(() => null),
      guild.members.fetchMe(),
      guild.channels.fetch()
    ]);
    if (!member?.permissions.has(PermissionFlagsBits.ManageGuild)) return res.status(403).json({ error: "Manage Server permission required" });
    const available = channels.filter(channel => canSendComposedEmbed(channel, member, botMember));
    const saved = listToolEmbeds.all(guild.id) as { channelId: string; messageId: string; name: string }[];
    res.json({ channels: available
      .sort((a, b) => a!.name.localeCompare(b!.name))
      .map(channel => ({ id: channel!.id, name: channel!.name })),
      saved: saved.filter(entry => {
        const channel = available.get(entry.channelId);
        return channel?.permissionsFor(member)?.has(PermissionFlagsBits.ReadMessageHistory) &&
          channel.permissionsFor(botMember)?.has(PermissionFlagsBits.ReadMessageHistory);
      })
    });
  } catch {
    res.status(502).json({ error: "Could not load Discord channels." });
  }
});

app.post(embedPath, requireUser, canManage, async (req, res) => {
  if (req.headers.origin !== paymentOrigin || !req.is("application/json")) return res.status(403).json({ error: "Invalid request" });
  const guild = bot.guilds.cache.get(String(req.params.guildId))!;
  const channelId = req.body?.channelId;
  const nonce = req.body?.nonce;
  if (typeof channelId !== "string" || !/^\d{17,20}$/.test(channelId))
    return res.status(400).json({ error: "Choose a channel." });
  if (typeof nonce !== "string" || !/^[a-f0-9]{24}$/.test(nonce))
    return res.status(400).json({ error: "Refresh the dashboard and try again." });
  try {
    const name = toolEmbedName(req.body?.name);
    const embed = composeEmbed(req.body?.embed);
    const [member, botMember, channel] = await Promise.all([
      guild.members.fetch({ user: req.session!.user!.id, force: true }).catch(() => null),
      guild.members.fetchMe(),
      guild.channels.fetch(channelId, { force: true }).catch(() => null)
    ]);
    if (!member?.permissions.has(PermissionFlagsBits.ManageGuild)) return res.status(403).json({ error: "Manage Server permission required" });
    if (channel?.guildId !== guild.id || !canSendComposedEmbed(channel, member, botMember))
      return res.status(403).json({ error: "Choose a channel where you and the bot can send embeds." });
    const format = req.body.componentsV2 === true
      ? { flags: MessageFlags.IsComponentsV2 as const, components: [composeV2Container(embed, req.body.divider === true, req.body.sectionButton)] }
      : { embeds: [embed] };
    const message = await channel.send({ ...format, allowedMentions: { parse: [] }, nonce, enforceNonce: true });
    saveToolEmbed.run(guild.id, channel.id, message.id, name);
    res.status(201).json({ url: message.url, saved: { channelId: channel.id, messageId: message.id, name } });
  } catch (error) {
    if (error instanceof EmbedInputError) return res.status(400).json({ error: error.message });
    res.status(502).json({ error: "Discord could not send the embed. Check the channel before trying again." });
  }
});

function paymentRequest(req: Request, res: Response, next: NextFunction) {
  if (req.headers.origin !== paymentOrigin || !req.is("application/json")) return res.status(403).json({ error: "Invalid payment request" });
  next();
}
const guildPremiumPath = "/api/guilds/:guildId/premium";
app.get(guildPremiumPath, requireUser, canManage, (req, res) => {
  res.set("Cache-Control", "private, no-store").json(dashboardPremium(String(req.params.guildId), req.session!.user!.id));
});
app.put(guildPremiumPath + "/discord-assignment", requireUser, canManage, paymentRequest, async (req, res, next) => {
  const guild = bot.guilds.cache.get(String(req.params.guildId))!;
  const userId = req.session!.user!.id;
  const { previousGuildId, assigned } = req.body ?? {};
  if (typeof assigned !== "boolean" || (previousGuildId !== null && (typeof previousGuildId !== "string" || !/^\d{17,20}$/.test(previousGuildId)))) {
    return res.status(400).json({ error: "Invalid Premium assignment." });
  }
  if (!localGuilds.has(guild.id)) {
    const member = await guild.members.fetch({ user: userId, force: true }).catch(() => null);
    if (!member?.permissions.has(PermissionFlagsBits.ManageGuild)) return res.status(403).json({ error: "Manage Server permission required." });
  }
  try {
    setDiscordPremiumAssignment(userId, guild.id, previousGuildId, assigned);
    res.json(dashboardPremium(guild.id, userId));
  } catch (error) {
    if (error instanceof PremiumAssignmentError) return res.status(409).json({ error: error.message });
    next(error);
  }
});
app.post("/api/guilds/:guildId/premium/subscriptions", requireUser, canManage, paymentRequest, async (req, res) => {
  try { res.status(201).json(await createPremiumSubscription(String(req.params.guildId), req.session!.user!.id, paymentOrigin)); }
  catch { res.status(503).json({ error: "PayPal checkout is unavailable. Please try again later." }); }
});
app.post("/api/guilds/:guildId/premium/activate", requireUser, canManage, paymentRequest, async (req, res) => {
  try {
    const guildId = String(req.params.guildId);
    const userId = req.session!.user!.id;
    await activatePremiumSubscription(String(req.body.subscriptionId || ""), guildId, userId);
    res.json(dashboardPremium(guildId, userId));
  }
  catch { res.status(409).json({ error: "Subscription could not be verified. Approve it in PayPal, then try again." }); }
});
app.post("/api/paypal/webhook", async (req, res) => {
  try { await handlePayPalWebhook(req.headers, req.body); res.sendStatus(204); }
  catch { res.status(400).json({ error: "Webhook could not be verified" }); }
});

const autoModPath = "/api/guilds/:guildId/automod";
app.get(autoModPath, requireUser, canManage, async (req, res) => {
  try {
    const guild = bot.guilds.cache.get(String(req.params.guildId))!;
    res.json(await listAutoModRules(guild));
  } catch (error) {
    const failure = autoModError(error);
    res.status(failure.status).json({ error: failure.message });
  }
});

const autoModWrites = new Set<string>();
async function changeAutoMod(req: Request, res: Response) {
  const guildId = String(req.params.guildId);
  if (req.headers.origin !== new URL(config.redirectUri).origin ||
    (req.method !== "DELETE" && !req.is("application/json"))) {
    return res.status(403).json({ error: "Invalid request" });
  }
  if (autoModWrites.has(guildId)) return res.status(409).json({ error: "Another AutoMod change is in progress. Try again." });
  autoModWrites.add(guildId);
  try {
    const guild = bot.guilds.cache.get(guildId)!;
    const actorId = req.session!.user!.id;
    const ruleId = req.params.ruleId ? String(req.params.ruleId) : undefined;
    if (req.method === "DELETE") {
      await deleteAutoModRule(guild, actorId, ruleId!);
      return res.sendStatus(204);
    }
    res.status(ruleId ? 200 : 201).json(await writeAutoModRule(guild, actorId, req.body, ruleId));
  } catch (error) {
    const failure = autoModError(error);
    res.status(failure.status).json({ error: failure.message });
  } finally {
    autoModWrites.delete(guildId);
  }
}
app.post(autoModPath, requireUser, canManage, changeAutoMod);
app.put(autoModPath + "/:ruleId", requireUser, canManage, changeAutoMod);
app.delete(autoModPath + "/:ruleId", requireUser, canManage, changeAutoMod);

app.get("/api/guilds/:guildId/moderation", requireUser, canManage, (req, res) => {
  const guildId = String(req.params.guildId);
  res.json({ settings: moderationSettings(guildId), cases: moderationCases(guildId) });
});
app.put("/api/guilds/:guildId/moderation", requireUser, canManage, async (req, res, next) => {
  try {
    const guild = bot.guilds.cache.get(String(req.params.guildId))!;
    const channelId = String(req.body.logChannelId || "");
    const current = moderationSettings(guild.id);
    const adminRoleId = [...new Set(String(req.body.adminRoleId ?? current.admin_role_id ?? "").split(",").map(id => id.trim()).filter(Boolean))].join(",");
    const moderatorRoleId = [...new Set(String(req.body.moderatorRoleId ?? current.moderator_role_id ?? "").split(",").map(id => id.trim()).filter(Boolean))].join(",");
    const honeypotExemptRoleIds = [...new Set(String(req.body.honeypotExemptRoleIds ?? current.honeypot_exempt_role_ids ?? "").split(",").map(id => id.trim()).filter(Boolean))].join(",");
    for (const id of [adminRoleId, moderatorRoleId, honeypotExemptRoleIds].flatMap(ids => ids.split(","))) {
      if (!id) continue;
      const role = guild.roles.cache.get(id);
      if (!role || role.id === guild.id || role.managed) return res.status(400).json({ error: "Choose an available server role" });
    }
    let rules;
    try { rules = validateWarningRules(req.body.warningRules ?? JSON.parse(moderationSettings(guild.id).warning_rules || "[]")); }
    catch (error) { return res.status(400).json({ error: error instanceof Error ? error.message : "Invalid warning rules" }); }
    if (typeof req.body.enabled !== "boolean") return res.status(400).json({ error: "Enabled must be a boolean" });
    if (channelId) {
      const channel = await guild.channels.fetch(channelId).catch(() => null);
      const me = await guild.members.fetchMe();
      if (!channel?.isSendable() || !("permissionsFor" in channel) || !channel.permissionsFor(me)?.has([PermissionFlagsBits.ViewChannel, PermissionFlagsBits.SendMessages])) return res.status(400).json({ error: "Choose a channel the bot can view and send messages in" });
    }
    const honeypotChannelId = String(req.body.honeypotChannelId ?? current.honeypot_channel_id ?? "");
    if (honeypotChannelId) {
      const channel = await guild.channels.fetch(honeypotChannelId, { force: true }).catch(() => null);
      const me = await guild.members.fetchMe({ force: true });
      if (!channel || (channel.type !== ChannelType.GuildText && channel.type !== ChannelType.GuildAnnouncement)) return res.status(400).json({ error: "Choose a text or announcement channel" });
      if (!channel.permissionsFor(me)?.has(PermissionFlagsBits.ViewChannel)) return res.status(400).json({ error: "The bot needs View Channel permission in the honeypot channel" });
      if (!me.permissions.has(PermissionFlagsBits.BanMembers)) return res.status(400).json({ error: "Honeypot requires Ban Members" });
      if (honeypotChannelId === channelId) return res.status(400).json({ error: "Use separate honeypot and log channels" });
      try {
        await channel.permissionOverwrites.edit(guild.id, { ViewChannel: true, SendMessages: true }, { reason: "Honeypot channel setup" });
        for (const overwrite of channel.permissionOverwrites.cache.values()) {
          if (overwrite.id === guild.id) continue;
          const permissions: { ViewChannel?: null; SendMessages?: null } = {};
          if (overwrite.deny.has(PermissionFlagsBits.ViewChannel)) permissions.ViewChannel = null;
          if (overwrite.deny.has(PermissionFlagsBits.SendMessages)) permissions.SendMessages = null;
          if (Object.keys(permissions).length) await channel.permissionOverwrites.edit(overwrite.id, permissions, { reason: "Honeypot channel setup" });
        }
      } catch {
        return res.status(400).json({ error: "Could not allow everyone to post. The bot needs Manage Roles permission in the honeypot channel." });
      }
      if (honeypotChannelId !== current.honeypot_channel_id) {
        if (!channel.permissionsFor(me)?.has(PermissionFlagsBits.SendMessages)) return res.status(400).json({ error: "The bot needs Send Messages permission to post the honeypot warning" });
        try {
          await channel.send({
            components: [new ContainerBuilder().setAccentColor(0xf45f77)
              .addTextDisplayComponents(new TextDisplayBuilder().setContent("**Honeypot channel**"))
              .addSeparatorComponents(new SeparatorBuilder())
              .addTextDisplayComponents(new TextDisplayBuilder().setContent("Do not post here. Posting in this channel will get you banned."))],
            flags: MessageFlags.IsComponentsV2,
            allowedMentions: { parse: [] }
          });
        } catch {
          return res.status(400).json({ error: "Could not post the honeypot warning. Check the bot's channel permissions and try again." });
        }
      }
    }
    if (channelId) {
      try { await ensureLogWebhook(guild, await guild.channels.fetch(channelId), "moderation"); }
      catch { return res.status(400).json({ error: "Could not set up the moderation webhook. The bot needs Manage Webhooks in the log channel." }); }
    }
    moderationSettings(guild.id);
    db.prepare("UPDATE moderation_settings SET enabled=?,log_channel_id=?,warning_rules=?,admin_role_id=?,moderator_role_id=?,honeypot_channel_id=?,honeypot_exempt_role_ids=? WHERE guild_id=?").run(req.body.enabled ? 1 : 0, channelId || null, JSON.stringify(rules), adminRoleId || null, moderatorRoleId || null, honeypotChannelId || null, honeypotExemptRoleIds || null, guild.id);
    res.json({ settings: moderationSettings(guild.id), cases: moderationCases(guild.id) });
  } catch (error) { next(error); }
});

app.patch("/api/guilds/:guildId/modules/:module", requireUser, canManage, (req, res) => {
  const module = req.params.module;
  const enabled = req.body?.enabled;
  if ((module !== "levels" && module !== "economy") || typeof enabled !== "boolean") {
    return res.status(400).json({ error: "Invalid module setting" });
  }
  setSystemModuleEnabled(String(req.params.guildId), module, enabled);
  res.json({ enabled });
});

app.get("/api/guilds/:guildId/settings", requireUser, canManage, (req, res) => {
  const guild = bot.guilds.cache.get(String(req.params.guildId))!;
  ensureDefaultSystem(guild.id);
  const systems = db.prepare("SELECT * FROM leveling_systems WHERE guild_id = ? ORDER BY id").all(guild.id) as Array<Record<string, unknown> & { id: number }>;
  const detailedSystems = systems.map(system => ({
    ...system,
    content_type: system.content_filter || system.content_type,
    rewards: db.prepare("SELECT level, role_id, replace_previous FROM system_roles WHERE system_id = ? ORDER BY level").all(system.id),
    channelRules: db.prepare("SELECT channel_id, mode FROM system_channels WHERE system_id = ?").all(system.id),
    roleRules: db.prepare("SELECT role_id, mode FROM system_role_filters WHERE system_id = ?").all(system.id)
  }));
  const channels = guild.channels.cache.filter(c => c.isTextBased() && !c.isThread()).map(c => ({ id: c.id, name: c.name }));
  const ruleChannels = guild.channels.cache
    .filter(channel => channel.type === ChannelType.GuildCategory || (channel.isTextBased() && !channel.isThread()))
    .sort((a, b) => a.rawPosition - b.rawPosition)
    .map(channel => ({ id: channel.id, name: channel.name, category: channel.type === ChannelType.GuildCategory, parentId: "parentId" in channel ? channel.parentId : null }));
  const roles = guild.roles.cache.filter(r => !r.managed && r.id !== guild.id).sort((a, b) => b.position - a.position).map(r => ({ id: r.id, name: r.name, color: r.hexColor }));
  const emojis = guild.emojis.cache.map(emoji => ({ id: emoji.id, name: emoji.name, animated: emoji.animated, url: emoji.imageURL() }));
  const guildSettings = settingsFor(guild.id);
  ensureDefaultEconomySystem(guild.id);
  let economyConfig: Record<string, unknown> = {};
  try { economyConfig = JSON.parse(guildSettings.economy_config || "{}"); } catch {}
  const economySharedNames = Object.fromEntries(["shopName", "inventoryName", "leaderboardName"].filter(key => economyConfig[key] !== undefined).map(key => [key, economyConfig[key]]));
  const economySystems = db.prepare("SELECT * FROM economy_systems WHERE guild_id=? AND deleted=0 ORDER BY id").all(guild.id) as Array<any>;
  const economy = { systemId: economySystems[0]?.id, currencySymbol: guildSettings.currency_symbol, startingBalance: guildSettings.starting_balance, maxCashBalance: guildSettings.max_cash_balance, maxBankBalance: guildSettings.max_bank_balance, moneyAuditChannelId: guildSettings.money_audit_channel_id, config: economyConfig };
  const premium = dashboardPremium(guild.id, req.session!.user!.id);
  if (premium.active) shopPremiumPauses(guild.id, premium);
  const shopItems = (db.prepare("SELECT * FROM economy_shop_items WHERE guild_id=? ORDER BY id DESC").all(guild.id) as Array<any>).map(item => ({
    ...item,
    prices: db.prepare(`SELECT p.id,p.system_id AS systemId,p.amount,p.join_operator AS operator,s.name,s.currency_symbol AS currencySymbol,s.enabled AS systemEnabled,s.deleted AS systemDeleted
      FROM economy_shop_prices p JOIN economy_systems s ON s.id=p.system_id WHERE p.item_id=? ORDER BY p.id`).all(item.id)
  }));
  const economyLevelRewards = db.prepare(`
    SELECT r.id, r.economy_system_id AS systemId, r.level, r.item_id AS itemId, r.amount,
      r.source_leveling_system_id AS levelingSystemId
    FROM economy_level_rewards r JOIN economy_systems s ON s.id=r.economy_system_id
    WHERE s.guild_id=? AND s.deleted=0
    ORDER BY r.level, r.id
  `).all(guild.id);
  res.json({ modules: { levels: !!guildSettings.levels_module_enabled, economy: !!guildSettings.economy_module_enabled }, moderationEnabled: !!moderationSettings(guild.id).enabled, premium, systems: detailedSystems, economySystems: economySystems.map(system => ({ ...system, config: { ...economyTransactionDefaults, ...JSON.parse(system.config_json || "{}") } })), economySharedNames, economyLevelRewards, channels, ruleChannels, roles, emojis, economy, shopItems, memberCount: guild.memberCount });
});

const levelRewardsPath = "/api/guilds/:guildId/economy/systems/:systemId/level-rewards";

function canManageLevelRewards(req: Request, res: Response, next: NextFunction) {
  const guildId = String(req.params.guildId);
  if (!systemModuleEnabled(guildId, "levels")) return res.status(409).json({ error: "Enable Levels to manage rewards." });
  const system = db.prepare("SELECT 1 FROM economy_systems WHERE id=? AND guild_id=? AND deleted=0").get(Number(req.params.systemId), guildId);
  if (!system) return res.status(404).json({ error: "Economy system not found." });
  next();
}

function positiveInteger(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0;
}

function saveEconomyLevelReward(req: Request, res: Response) {
  const guildId = String(req.params.guildId);
  const systemId = Number(req.params.systemId);
  const body = req.body ?? {};
  const { level, itemId, amount } = body;
  if (!positiveInteger(level) || !positiveInteger(amount)) return res.status(400).json({ error: "Enter a positive whole number for the level and amount." });
  if (itemId !== null && (!positiveInteger(itemId) || !db.prepare("SELECT 1 FROM economy_shop_items WHERE id=? AND guild_id=? AND inventory_item=1").get(itemId, guildId))) {
    return res.status(400).json({ error: "Choose an inventory item on this server." });
  }

  const id = req.params.rewardId === undefined ? null : Number(req.params.rewardId);
  const existing = id === null ? undefined : db.prepare(`SELECT source_leveling_system_id AS levelingSystemId
    FROM economy_level_rewards WHERE id=? AND economy_system_id=?`).get(id, systemId);
  if (id !== null && !existing) return res.status(404).json({ error: "Reward not found." });
  const levelingSystemId = body.levelingSystemId === undefined ? existing?.levelingSystemId ?? null : body.levelingSystemId;
  if (levelingSystemId !== null && levelingSystemId !== existing?.levelingSystemId
    && (!positiveInteger(levelingSystemId)
      || !db.prepare("SELECT 1 FROM leveling_systems WHERE id=? AND guild_id=?").get(levelingSystemId, guildId))) {
    return res.status(400).json({ error: "Choose a leveling system on this server." });
  }

  const reward = { systemId, level, itemId, amount, levelingSystemId };
  if (id === null) {
    const result = db.prepare(`INSERT INTO economy_level_rewards
      (economy_system_id,level,item_id,amount,source_leveling_system_id) VALUES (?,?,?,?,?)`)
      .run(systemId, level, itemId, amount, levelingSystemId);
    return res.status(201).json({ id: Number(result.lastInsertRowid), ...reward });
  }

  const result = db.prepare(`UPDATE economy_level_rewards SET level=?,item_id=?,amount=?,source_leveling_system_id=?
    WHERE id=? AND economy_system_id=?`).run(level, itemId, amount, levelingSystemId, id, systemId);
  if (!result.changes) return res.status(404).json({ error: "Reward not found." });
  res.json({ id, ...reward });
}

app.post(levelRewardsPath, requireUser, canManage, canManageLevelRewards, saveEconomyLevelReward);
app.put(`${levelRewardsPath}/:rewardId`, requireUser, canManage, canManageLevelRewards, saveEconomyLevelReward);
app.delete(`${levelRewardsPath}/:rewardId`, requireUser, canManage, canManageLevelRewards, (req, res) => {
  const result = db.prepare("DELETE FROM economy_level_rewards WHERE id=? AND economy_system_id=?")
    .run(Number(req.params.rewardId), Number(req.params.systemId));
  if (!result.changes) return res.status(404).json({ error: "Reward not found." });
  res.status(204).end();
});

app.put("/api/guilds/:guildId/economy", requireUser, canManage, async (req, res) => {
  const guildId = String(req.params.guildId);
  const guild = bot.guilds.cache.get(guildId)!;
  const applicationEmojis = new Map([["1553368966850813963", "crazygears"], ["1553368950082113536", "alonecrazygears"]]);
  const submittedSymbol = String(req.body?.currencySymbol || "").trim();
  const submittedId = String(req.body?.emojiId || "") || submittedSymbol.match(/^<a?:[^:]+:(\d+)>$/)?.[1] || "";
  const emoji = submittedId ? guild.emojis.cache.get(submittedId) : null;
  const applicationEmojiName = applicationEmojis.get(submittedId);
  const currencySymbol = emoji ? `<${emoji.animated ? "a" : ""}:${emoji.name}:${emoji.id}>` : applicationEmojiName ? `<:${applicationEmojiName}:${submittedId}>` : isSingleUnicodeEmoji(submittedSymbol) ? submittedSymbol : "";
  if (!currencySymbol) return res.status(400).json({ error: "Choose a standard, server, or global application emoji" });
  const safeAmount = (value: unknown, fallback: number) => { const amount = Math.floor(Number(value)); return Number.isFinite(amount) ? Math.max(0, Math.min(9_000_000_000_000_000, amount)) : fallback; };
  const startingBalance = safeAmount(req.body?.startingBalance, 0);
  const maxCashBalance = safeAmount(req.body?.maxCashBalance, 1_000_000);
  const maxBankBalance = safeAmount(req.body?.maxBankBalance, 1_000_000);
  const requestedAuditChannel = String(req.body?.moneyAuditChannelId || "");
  const moneyAuditChannelId = guild.channels.cache.has(requestedAuditChannel) && guild.channels.cache.get(requestedAuditChannel)?.isTextBased() ? requestedAuditChannel : null;
  if (moneyAuditChannelId) {
    try { await ensureLogWebhook(guild, await guild.channels.fetch(moneyAuditChannelId), "economy"); }
    catch { return res.status(400).json({ error: "Could not set up the economy webhook. The bot needs View Channel and Manage Webhooks in the log channel." }); }
  }
  const rawConfig = req.body?.config && typeof req.body.config === "object" && !Array.isArray(req.body.config) ? req.body.config : {};
  for (const [key, value] of Object.entries(economyTransactionDefaults)) {
    if (rawConfig[key] === undefined || rawConfig[key] === null || rawConfig[key] === "") rawConfig[key] = value;
  }
  const activitySystemId = Number(req.body?.systemId) || ensureDefaultEconomySystem(guildId);
  rawConfig.activityCommandsEnabled = !!db.prepare("SELECT 1 FROM economy_systems WHERE id=? AND guild_id=? AND json_extract(config_json,'$.activityCommandsEnabled') IN (1,'true')").get(activitySystemId, guildId);
  const economyConfig = JSON.stringify(Object.fromEntries(Object.entries(rawConfig).slice(0, 100).map(([key, value]) => [key.slice(0, 64), Array.isArray(value) ? value.map(String).slice(0, 100) : typeof value === "boolean" ? value : String(value).slice(0, 500)])));
  settingsFor(guildId);
  db.prepare("UPDATE guild_settings SET currency_symbol=?, starting_balance=?, max_cash_balance=?, max_bank_balance=?, money_audit_channel_id=?, economy_config=?, updated_at=CURRENT_TIMESTAMP WHERE guild_id=?").run(currencySymbol, startingBalance, maxCashBalance, maxBankBalance, moneyAuditChannelId, economyConfig, guildId);
  const systemId = Number(req.body?.systemId) || ensureDefaultEconomySystem(guildId);
  const system = db.prepare("SELECT id FROM economy_systems WHERE id=? AND guild_id=?").get(systemId, guildId);
  if (system) db.prepare("UPDATE economy_systems SET currency_symbol=?,starting_balance=?,max_cash_balance=?,max_bank_balance=?,config_json=? WHERE id=? AND guild_id=?").run(currencySymbol, startingBalance, maxCashBalance, maxBankBalance, economyConfig, systemId, guildId);
  res.json({ systemId, currencySymbol, startingBalance, maxCashBalance, maxBankBalance, moneyAuditChannelId, config: JSON.parse(economyConfig) });
});

function shopItemIcon(guild: import("discord.js").Guild, emoji: string, badge: boolean) {
  const allowedApplicationEmojis = ["1553368966850813963", "1553368950082113536"];
  if (guild.emojis.cache.has(emoji) || allowedApplicationEmojis.includes(emoji)) return emoji;
  const keycap = /^[0-9#*]\uFE0F?\u20E3$/u.test(emoji);
  if (badge) return (isSingleUnicodeEmoji(emoji) || keycap) && badgeIconSource(emoji) ? emoji : null;
  return isSingleUnicodeEmoji(emoji) ? emoji : null;
}

function shopRequirementError(requirements: unknown[], guild: import("discord.js").Guild) {
  for (const requirement of requirements) {
    if (!requirement || typeof requirement !== "object") return "Choose a valid requirement";
    const { type, event, level, roleId, itemId, value } = requirement as Record<string, unknown>;
    if (type === "level") {
      if (event !== undefined && event !== "buy") return "Level requirements apply to purchases";
      if (!positiveInteger(level)) return "Enter a positive whole number for the minimum level";
      continue;
    }
    if ((type !== "role" && type !== "item") || (event !== undefined && event !== "buy" && event !== "use" && event !== "both")) {
      return "Choose a valid requirement";
    }
    if (type === "role" && !guild.roles.cache.has(String(roleId || value || ""))) return "Choose a role for each role requirement";
    if (type === "item" && !db.prepare("SELECT id FROM economy_shop_items WHERE id=? AND guild_id=?").get(Number(itemId || value || 0), guild.id)) {
      return "Choose a created item for each item requirement";
    }
  }
}

type ShopPriceSystem = { id: number; name: string; enabled: number; deleted: number };

function shopListingError(prices: ReadonlyArray<{ systemId: number }>, systems: ShopPriceSystem[]) {
  for (const { systemId } of prices) {
    const system = systems.find(entry => entry.id === systemId);
    if (!system) return { error: "Choose an economy system in Prices before listing this item." };
    if (system.deleted) return { error: `Replace the deleted economy system '${system.name}' in Prices before listing this item.` };
    if (!system.enabled) {
      return {
        error: `Enable '${system.name}' in Economy system settings before listing this item, or turn off Listed in shop.`,
        action: { type: "economy-system-settings", systemId }
      };
    }
  }
}

app.post("/api/guilds/:guildId/economy/shop-items", requireUser, canManage, (req, res) => {
  const guildId = String(req.params.guildId), guild = bot.guilds.cache.get(guildId)!, body = req.body || {};
  const { shopItemLimit: itemLimit, shopBuilderLimit: builderLimit } = premiumStatus(guildId);
  const itemCount = (db.prepare("SELECT COUNT(*) AS count FROM economy_shop_items WHERE guild_id=?").get(guildId) as { count: number }).count;
  if (itemCount >= itemLimit) return res.status(403).json({ error: `This server can create up to ${itemLimit} shop items, including unlisted items.` });
  const requirements = Array.isArray(body.requirements) ? body.requirements : [];
  const actions = Array.isArray(body.actions) ? body.actions : [];
  if (requirements.length > builderLimit || actions.length > builderLimit) return res.status(403).json({ error: `This server can have up to ${builderLimit} requirements and ${builderLimit} actions per item.` });
  const requirementError = shopRequirementError(requirements, guild);
  if (requirementError) return res.status(400).json({ error: requirementError });
  const name = String(body.name || "").trim().slice(0, 100);
  if (name.length < 3) return res.status(400).json({ error: "Item name must be at least 3 characters" });
  const price = Math.max(0, Math.min(9_000_000_000_000_000, Math.floor(Number(body.price) || 0)));
  const badge = body.isBadge === true;
  const emojiId = shopItemIcon(guild, String(body.emojiId || ""), badge);
  if (badge && !emojiId) return res.status(400).json({ error: "Choose an emoji with artwork for this badge" });
  const fallbackSystemId = ensureDefaultEconomySystem(guildId);
  const systems = db.prepare("SELECT id,name,enabled,deleted FROM economy_systems WHERE guild_id=? AND deleted=0").all(guildId) as ShopPriceSystem[];
  const validSystems = new Set(systems.map(system => system.id));
  const submittedPrices = Array.isArray(body.prices) ? body.prices : [];
  const prices = submittedPrices.map((entry: any, index: number) => ({ systemId: Number(entry.systemId), amount: Math.max(0, Math.min(9_000_000_000_000_000, Math.floor(Number(entry.amount) || 0))), operator: index > 0 && String(entry.operator).toLowerCase() === "and" ? "and" : "or" })).filter((entry: any) => validSystems.has(entry.systemId)).slice(0, 20) as Array<{ systemId: number; amount: number; operator: "and" | "or" }>;
  if (new Set(prices.map(entry => entry.systemId)).size !== prices.length) return res.status(400).json({ error: "An economy system cannot be used more than once in the same price" });
  if (!prices.length) prices.push({ systemId: fallbackSystemId, amount: price, operator: "or" });
  const listed = Boolean(body.listed);
  const listingError = listed ? shopListingError(prices, systems) : undefined;
  if (listingError) return res.status(400).json(listingError);
  let itemId: number;
  db.exec("BEGIN");
  try {
    const result = db.prepare(`INSERT INTO economy_shop_items
      (guild_id,name,price,category,description,emoji_id,unlimited_stock,stock,listed,inventory_item,is_badge,usable,sellable,expires_at,requirements_json,actions_json)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(
      guildId, name, price, String(body.category || "").slice(0, 50), String(body.description || "").slice(0, 1000), emojiId,
      body.unlimitedStock ? 1 : 0, Math.max(0, Math.floor(Number(body.stock) || 0)), listed ? 1 : 0,
      badge || body.inventoryItem ? 1 : 0, Number(badge), !badge && body.usable ? 1 : 0, !badge && body.sellable ? 1 : 0,
      body.expiresAt ? String(body.expiresAt) : null, JSON.stringify(requirements), JSON.stringify(actions)
    );
    itemId = Number(result.lastInsertRowid);
    const insertPrice = db.prepare("INSERT INTO economy_shop_prices (item_id,system_id,amount,join_operator) VALUES (?,?,?,?)");
    for (const entry of prices) {
      insertPrice.run(itemId, entry.systemId, entry.amount, entry.operator);
    }
    db.exec("COMMIT");
  } catch (error) { db.exec("ROLLBACK"); throw error; }
  const item = db.prepare("SELECT * FROM economy_shop_items WHERE id=? AND guild_id=?").get(itemId, guildId) as any;
  item.prices = db.prepare(`SELECT p.id,p.system_id AS systemId,p.amount,p.join_operator AS operator,s.name,s.currency_symbol AS currencySymbol,s.enabled AS systemEnabled,s.deleted AS systemDeleted FROM economy_shop_prices p JOIN economy_systems s ON s.id=p.system_id WHERE p.item_id=? ORDER BY p.id`).all(itemId);
  res.status(201).json(item);
});

app.post("/api/guilds/:guildId/economy/systems", requireUser, canManage, (req, res) => {
  const guildId = String(req.params.guildId);
  ensureDefaultEconomySystem(guildId);
  const count = Number((db.prepare("SELECT COUNT(*) AS count FROM economy_systems WHERE guild_id=? AND deleted=0").get(guildId) as { count: number }).count);
  const limit = premiumStatus(guildId).systemLimit;
  if (count >= limit) return res.status(403).json({ error: `This server can have up to ${limit} economy systems. ${limit === 2 ? "Upgrade to premium for 10." : ""}` });
  const name = String(req.body?.name || `Currency ${count + 1}`).trim().slice(0, 50) || `Currency ${count + 1}`;
  const result = db.prepare("INSERT INTO economy_systems (guild_id,name,config_json) VALUES (?,?,?)").run(guildId, name, JSON.stringify({ ...economyTransactionDefaults, activityCommandsEnabled: false }));
  const system = db.prepare("SELECT * FROM economy_systems WHERE id=?").get(Number(result.lastInsertRowid));
  res.status(201).json(system);
});

app.delete("/api/guilds/:guildId/economy/systems/:systemId", requireUser, canManage, (req, res) => {
  const guildId = String(req.params.guildId);
  const count = Number((db.prepare("SELECT COUNT(*) AS count FROM economy_systems WHERE guild_id=? AND deleted=0").get(guildId) as { count: number }).count);
  if (count <= 1) return res.status(400).json({ error: "At least one currency is required" });
  const systemId = Number(req.params.systemId);
  const deletedSystem = db.prepare("SELECT name FROM economy_systems WHERE id=? AND guild_id=?").get(systemId, guildId) as { name: string } | undefined;
  db.prepare(`UPDATE economy_shop_items SET listed=0,deactivation_reason=? WHERE guild_id=? AND id IN (SELECT item_id FROM economy_shop_prices WHERE system_id=?)`).run(`The connected economy system “${deletedSystem?.name || "Unknown system"}” was deleted.`, guildId, systemId);
  db.prepare("UPDATE economy_systems SET enabled=0,deleted=1 WHERE id=? AND guild_id=?").run(systemId, guildId);
  res.status(204).end();
});

app.patch("/api/guilds/:guildId/economy/systems/:systemId", requireUser, canManage, (req, res) => {
  const guildId = String(req.params.guildId), systemId = Number(req.params.systemId);
  const existing = db.prepare("SELECT * FROM economy_systems WHERE id=? AND guild_id=? AND deleted=0").get(systemId, guildId);
  if (!existing) return res.status(404).json({ error: "Economy system not found" });
  const name = String(req.body?.name || "").trim().slice(0, 50);
  if (!name) return res.status(400).json({ error: "System name is required" });
  const enabled = req.body?.enabled === false ? 0 : 1;
  const activityConfig = JSON.parse((existing as any).config_json || "{}");
  if (typeof req.body?.activityCommandsEnabled === "boolean") activityConfig.activityCommandsEnabled = req.body.activityCommandsEnabled;
  const owner = db.prepare("SELECT name FROM economy_systems WHERE guild_id=? AND deleted=0 AND id<>? AND json_extract(config_json,'$.activityCommandsEnabled') IN (1,'true')").get(guildId, systemId) as { name: string } | undefined;
  if ((activityConfig.activityCommandsEnabled === true || activityConfig.activityCommandsEnabled === "true") && owner) return res.status(409).json({ error: `Disable activity commands in ${owner.name} before enabling them here.` });
  const affectedItems = enabled ? [] : (db.prepare("SELECT item_id FROM economy_shop_prices WHERE system_id=?").all(systemId) as Array<{ item_id: number }>).map(row => row.item_id);
  if (!enabled) db.prepare(`UPDATE economy_shop_items SET listed=0,deactivation_reason=? WHERE guild_id=? AND id IN (SELECT item_id FROM economy_shop_prices WHERE system_id=?)`).run(`The connected economy system “${(existing as any).name}” is disabled.`, guildId, systemId);
  db.prepare("UPDATE economy_systems SET name=?,enabled=?,config_json=? WHERE id=? AND guild_id=?").run(name, enabled, JSON.stringify(activityConfig), systemId, guildId);
  res.json({ ...(db.prepare("SELECT * FROM economy_systems WHERE id=?").get(systemId) as object), deactivatedShopItemIds: affectedItems });
});

app.post("/api/guilds/:guildId/economy/systems/:systemId/apply-template", requireUser, canManage, (req, res) => {
  const guildId = String(req.params.guildId), targetId = Number(req.params.systemId), sourceId = Number(req.body?.sourceSystemId);
  if (!sourceId || sourceId === targetId) return res.status(400).json({ error: "Choose a different economy system" });
  const source = db.prepare("SELECT * FROM economy_systems WHERE id=? AND guild_id=? AND deleted=0").get(sourceId, guildId) as any;
  const target = db.prepare("SELECT id FROM economy_systems WHERE id=? AND guild_id=? AND deleted=0").get(targetId, guildId);
  if (!source || !target) return res.status(404).json({ error: "Economy system not found" });
  if (!source.enabled) db.prepare(`UPDATE economy_shop_items SET listed=0,deactivation_reason=? WHERE guild_id=? AND id IN (SELECT item_id FROM economy_shop_prices WHERE system_id=?)`).run(`The connected economy system is disabled.`, guildId, targetId);
  db.prepare(`UPDATE economy_systems SET currency_symbol=?,starting_balance=?,max_cash_balance=?,max_bank_balance=?,config_json=?,enabled=? WHERE id=? AND guild_id=?`)
    .run(source.currency_symbol, source.starting_balance, source.max_cash_balance, source.max_bank_balance, JSON.stringify({ ...JSON.parse(source.config_json || "{}"), activityCommandsEnabled: !!db.prepare("SELECT 1 FROM economy_systems WHERE id=? AND json_extract(config_json,'$.activityCommandsEnabled') IN (1,'true')").get(targetId) }), source.enabled, targetId, guildId);
  res.json(db.prepare("SELECT * FROM economy_systems WHERE id=?").get(targetId));
});

app.put("/api/guilds/:guildId/economy/shop-items/:itemId", requireUser, canManage, (req, res) => {
  const guildId = String(req.params.guildId), itemId = Number(req.params.itemId), guild = bot.guilds.cache.get(guildId)!, body = req.body || {};
  const { shopItemLimit: itemLimit, shopBuilderLimit: builderLimit } = premiumStatus(guildId);
  const existing = db.prepare("SELECT listed,is_badge,emoji_id FROM economy_shop_items WHERE id=? AND guild_id=?").get(itemId, guildId);
  if (!existing) return res.status(404).json({ error: "Shop item not found" });
  const requirements = Array.isArray(body.requirements) ? body.requirements : [];
  const actions = Array.isArray(body.actions) ? body.actions : [];
  if (requirements.length > builderLimit || actions.length > builderLimit) return res.status(403).json({ error: `This server can have up to ${builderLimit} requirements and ${builderLimit} actions per item.` });
  const requirementError = shopRequirementError(requirements, guild);
  if (requirementError) return res.status(400).json({ error: requirementError });
  const name = String(body.name || "").trim().slice(0, 100);
  if (name.length < 3) return res.status(400).json({ error: "Item name must be at least 3 characters" });
  const systems = db.prepare("SELECT id,name,enabled,deleted FROM economy_systems WHERE guild_id=?").all(guildId) as ShopPriceSystem[];
  const validSystems = new Set(systems.map(system => system.id));
  const prices = (Array.isArray(body.prices) ? body.prices : []).map((entry: any, index: number) => ({ systemId: Number(entry.systemId), amount: Math.max(0, Math.min(9_000_000_000_000_000, Math.floor(Number(entry.amount) || 0))), operator: index > 0 && String(entry.operator).toLowerCase() === "and" ? "and" : "or" })).filter((entry: any) => validSystems.has(entry.systemId)).slice(0, 20) as Array<{ systemId: number; amount: number; operator: "and" | "or" }>;
  if (!prices.length) return res.status(400).json({ error: "Add at least one valid price" });
  if (new Set(prices.map(entry => entry.systemId)).size !== prices.length) return res.status(400).json({ error: "An economy system cannot be used more than once in the same price" });
  const listed = !!body.listed;
  const listedCount = (db.prepare("SELECT COUNT(*) AS count FROM economy_shop_items WHERE guild_id=? AND listed=1 AND id<>?").get(guildId, itemId) as { count: number }).count;
  if (listed && !existing.listed && listedCount >= itemLimit) return res.status(403).json({ error: `This server can list up to ${itemLimit} shop items. Unlist another item first.` });
  const listingError = listed ? shopListingError(prices, systems) : undefined;
  if (listingError) return res.status(400).json(listingError);
  const badge = Boolean(existing.is_badge);
  if (body.isBadge !== undefined && body.isBadge !== badge) {
    return res.status(400).json({ error: "Choose the item type when creating the item" });
  }
  const submittedEmoji = String(body.emojiId || "");
  const emojiId = badge && submittedEmoji === existing.emoji_id ? submittedEmoji : shopItemIcon(guild, submittedEmoji, badge);
  if (badge && !emojiId) return res.status(400).json({ error: "Choose an emoji with artwork for this badge" });
  db.exec("BEGIN");
  try {
    db.prepare(`UPDATE economy_shop_items SET name=?,price=?,category=?,description=?,emoji_id=?,unlimited_stock=?,stock=?,
      listed=?,inventory_item=?,usable=?,sellable=?,expires_at=?,requirements_json=?,actions_json=?,deactivation_reason=NULL
      WHERE id=? AND guild_id=?`).run(
      name, prices[0].amount, String(body.category || "").slice(0, 50), String(body.description || "").slice(0, 1000), emojiId,
      body.unlimitedStock ? 1 : 0, Math.max(0, Math.floor(Number(body.stock) || 0)), listed ? 1 : 0,
      badge || body.inventoryItem ? 1 : 0, !badge && body.usable ? 1 : 0, !badge && body.sellable ? 1 : 0,
      body.expiresAt ? String(body.expiresAt) : null, JSON.stringify(requirements), JSON.stringify(actions), itemId, guildId
    );
    db.prepare("DELETE FROM economy_shop_prices WHERE item_id=?").run(itemId);
    for (const price of prices) db.prepare("INSERT INTO economy_shop_prices (item_id,system_id,amount,join_operator) VALUES (?,?,?,?)").run(itemId, price.systemId, price.amount, price.operator);
    db.exec("COMMIT");
  } catch (error) { db.exec("ROLLBACK"); throw error; }
  const item = db.prepare("SELECT * FROM economy_shop_items WHERE id=?").get(itemId) as any;
  item.prices = db.prepare(`SELECT p.id,p.system_id AS systemId,p.amount,p.join_operator AS operator,s.name,s.currency_symbol AS currencySymbol,s.enabled AS systemEnabled,s.deleted AS systemDeleted FROM economy_shop_prices p JOIN economy_systems s ON s.id=p.system_id WHERE p.item_id=? ORDER BY p.id`).all(itemId);
  res.json(item);
});

app.delete("/api/guilds/:guildId/economy/shop-items/:itemId", requireUser, canManage, (req, res) => {
  db.prepare("DELETE FROM economy_shop_items WHERE id=? AND guild_id=?").run(Number(req.params.itemId), String(req.params.guildId));
  res.status(204).end();
});

app.post("/api/guilds/:guildId/systems", requireUser, canManage, (req, res) => {
  const guildId = String(req.params.guildId);
  ensureDefaultSystem(guildId);
  const count = (db.prepare("SELECT COUNT(*) AS count FROM leveling_systems WHERE guild_id = ?").get(guildId) as { count: number }).count;
  const limit = premiumStatus(guildId).systemLimit;
  if (count >= limit) return res.status(403).json({ error: `This server can have up to ${limit} leveling systems. ${limit === 2 ? "Upgrade to premium for 10." : ""}` });
  const name = String(req.body?.name || `Leveling system ${count + 1}`).trim().slice(0, 50);
  const result = db.prepare("INSERT INTO leveling_systems (guild_id, name) VALUES (?, ?)").run(guildId, name || `Leveling system ${count + 1}`);
  res.status(201).json({ id: Number(result.lastInsertRowid) });
});

app.delete("/api/guilds/:guildId/systems/:systemId", requireUser, canManage, (req, res) => {
  const guildId = String(req.params.guildId);
  const count = (db.prepare("SELECT COUNT(*) AS count FROM leveling_systems WHERE guild_id = ?").get(guildId) as { count: number }).count;
  if (count <= 1) return res.status(400).json({ error: "At least one leveling system is required" });
  db.prepare("DELETE FROM leveling_systems WHERE id = ? AND guild_id = ?").run(Number(req.params.systemId), guildId);
  res.status(204).end();
});

app.post("/api/guilds/:guildId/systems/:systemId/apply-template", requireUser, canManage, (req, res) => {
  const guildId = String(req.params.guildId);
  const targetId = Number(req.params.systemId);
  const sourceId = Number(req.body?.sourceSystemId);
  if (!sourceId || sourceId === targetId) return res.status(400).json({ error: "Choose a different leveling system" });
  const source = db.prepare("SELECT * FROM leveling_systems WHERE id=? AND guild_id=?").get(sourceId, guildId) as any;
  const target = db.prepare("SELECT id FROM leveling_systems WHERE id=? AND guild_id=?").get(targetId, guildId);
  if (!source || !target) return res.status(404).json({ error: "Leveling system not found" });
  db.exec("BEGIN");
  try {
    db.prepare(`UPDATE leveling_systems SET min_xp=?, max_xp=?, min_xp_values=?, max_xp_values=?, specific_words=?, cooldown_seconds=?, content_type=?, content_filter=?, announce_destination=?, announce_channel_id=?, announce_message=? WHERE id=?`)
      .run(source.min_xp, source.max_xp, source.min_xp_values, source.max_xp_values, source.specific_words, source.cooldown_seconds, source.content_type, source.content_filter, source.announce_destination, source.announce_channel_id, source.announce_message, targetId);
    db.prepare("DELETE FROM system_channels WHERE system_id=?").run(targetId);
    db.prepare("INSERT INTO system_channels (system_id, channel_id, mode) SELECT ?, channel_id, mode FROM system_channels WHERE system_id=?").run(targetId, sourceId);
    db.prepare("DELETE FROM system_role_filters WHERE system_id=?").run(targetId);
    db.prepare("INSERT INTO system_role_filters (system_id, role_id, mode) SELECT ?, role_id, mode FROM system_role_filters WHERE system_id=?").run(targetId, sourceId);
    db.prepare("DELETE FROM system_roles WHERE system_id=?").run(targetId);
    db.prepare("INSERT INTO system_roles (system_id, level, role_id, replace_previous) SELECT ?, level, role_id, replace_previous FROM system_roles WHERE system_id=?").run(targetId, sourceId);
    db.exec("COMMIT");
    res.json({ ok: true });
  } catch (error) { db.exec("ROLLBACK"); throw error; }
});

app.put("/api/guilds/:guildId/settings", requireUser, canManage, (req, res) => {
  const b = req.body;
  const guildId = String(req.params.guildId);
  const guild = bot.guilds.cache.get(guildId)!;
  const systemId = Number(b.systemId);
  const ownsSystem = db.prepare("SELECT id FROM leveling_systems WHERE id = ? AND guild_id = ?").get(systemId, guildId);
  if (!ownsSystem) return res.status(404).json({ error: "Leveling system not found" });
  const cooldown = Math.max(5, Math.min(3600, Number(b.cooldownSeconds)));
  const message = String(b.announceMessage ?? "").slice(0, 500);
  const contentFilters = ["any", "text", "image", "video", "link", "file", "embed", "sound", "poll", "sticker", "forward", "word"];
  const selectedContentFilters = String(b.contentType || "any").split(",").filter(value => contentFilters.includes(value));
  const contentFilter = [...new Set(selectedContentFilters)].join(",") || "any";
  const valueCount = contentFilter.split(",").length;
  const xpText = (value: unknown) => String(value ?? "").split(",").map(item => item.trim()).filter(Boolean).slice(0, valueCount).join(",");
  const minXpText = xpText(b.minXpValues ?? b.minXp), maxXpText = xpText(b.maxXpValues ?? b.maxXp);
  const xpValues = (value: string) => { const values = value.split(",").filter(Boolean).map(item => Math.max(0, Math.min(1000, Math.floor(Number(item)) || 0))); while (values.length < valueCount) values.push(0); return values; };
  const minValues = xpValues(minXpText);
  const maxValues = xpValues(maxXpText).map((value, index) => Math.max(minValues[index], value));
  const legacyContentType = selectedContentFilters.length === 1 && ["any", "text"].includes(selectedContentFilters[0]) ? selectedContentFilters[0] : "any";
  const announceDestination = ["none", "current", "dm", "channel"].includes(b.announceDestination) ? b.announceDestination : "current";
  const specificWords = [...new Set(String(b.specificWords || "").split(",").map(value => value.trim()).filter(Boolean))].slice(0, 50).join(", ").slice(0, 500);
  const name = String(b.name || "Leveling system").trim().slice(0, 50) || "Leveling system";
  const chosenChannel = announceDestination === "channel" && guild.channels.cache.has(String(b.announceChannelId)) ? String(b.announceChannelId) : null;
  db.prepare(`UPDATE leveling_systems SET name=?, enabled=?, min_xp=?, max_xp=?, min_xp_values=?, max_xp_values=?, specific_words=?, cooldown_seconds=?, content_type=?, content_filter=?, announce_destination=?, announce_channel_id=?, announce_message=? WHERE id=? AND guild_id=?`)
    .run(name, b.enabled ? 1 : 0, minValues[0] ?? 0, maxValues[0] ?? 0, minXpText, maxXpText, specificWords, cooldown, legacyContentType, contentFilter, announceDestination, chosenChannel, message, systemId, guildId);
  const replace = (items: any[]) => {
    db.exec("BEGIN");
    try {
    db.prepare("DELETE FROM system_roles WHERE system_id = ?").run(systemId);
    const insert = db.prepare("INSERT INTO system_roles (system_id, level, role_id, replace_previous) VALUES (?, ?, ?, ?)");
    const seen = new Set<number>();
    for (const item of items.slice(0, 50)) {
      const level = Math.floor(Number(item.level));
      const roleId = String(item.roleId);
      if (level > 0 && !seen.has(level) && guild.roles.cache.has(roleId)) {
        insert.run(systemId, level, roleId, item.replacePrevious === true ? 1 : 0);
        seen.add(level);
      }
    }
    db.exec("COMMIT");
    } catch (error) { db.exec("ROLLBACK"); throw error; }
  };
  replace(Array.isArray(b.rewards) ? b.rewards : []);
  const replaceChannelRules = (mode: "allow" | "deny", ids: unknown) => {
    const available = new Set(guild.channels.cache.filter(channel => channel.isTextBased() && !channel.isThread()).map(channel => channel.id));
    const uniqueIds = [...new Set(Array.isArray(ids) ? ids.map(String) : [])].filter(id => available.has(id)).slice(0, 100);
    db.prepare("DELETE FROM system_channels WHERE system_id = ? AND mode = ?").run(systemId, mode);
    const insert = db.prepare("INSERT INTO system_channels (system_id, channel_id, mode) VALUES (?, ?, ?)");
    for (const id of uniqueIds) insert.run(systemId, id, mode);
  };
  db.exec("BEGIN");
  try {
    replaceChannelRules("allow", b.allowedChannelIds);
    replaceChannelRules("deny", b.deniedChannelIds);
    const availableRoles = new Set(guild.roles.cache.filter(role => !role.managed && role.id !== guild.id).map(role => role.id));
    const replaceRoleRules = (mode: "allow" | "deny", ids: unknown) => {
      const uniqueIds = [...new Set(Array.isArray(ids) ? ids.map(String) : [])].filter(id => availableRoles.has(id)).slice(0, 100);
      db.prepare("DELETE FROM system_role_filters WHERE system_id = ? AND mode = ?").run(systemId, mode);
      const insert = db.prepare("INSERT INTO system_role_filters (system_id, role_id, mode) VALUES (?, ?, ?)");
      for (const id of uniqueIds) insert.run(systemId, id, mode);
    };
    replaceRoleRules("allow", b.allowedRoleIds);
    replaceRoleRules("deny", b.deniedRoleIds);
    db.exec("COMMIT");
  } catch (error) { db.exec("ROLLBACK"); throw error; }
  res.json({ ok: true });
});

app.get("/api/guilds/:guildId/leaderboard", requireUser, canManage, async (req, res) => {
  const guildId = String(req.params.guildId);
  const systemId = Number(req.query.systemId || ensureDefaultSystem(guildId));
  const requestedPage = Math.max(1, Number.parseInt(String(req.query.page ?? "1"), 10) || 1);
  const search = String(req.query.search ?? "").trim().slice(0, 32);
  const pageSize = 10;
  const belongs = db.prepare("SELECT id FROM leveling_systems WHERE id=? AND guild_id=?").get(systemId, guildId);
  if (!belongs) return res.status(404).json({ error: "Leveling system not found" });
  const guild = bot.guilds.cache.get(guildId);
  if (search && guild) {
    const missing = db.prepare("SELECT user_id FROM system_progress WHERE system_id=? AND username IS NULL").all(systemId) as Array<{ user_id: string }>;
    const updateUsername = db.prepare("UPDATE system_progress SET username=? WHERE system_id=? AND user_id=?");
    for (const row of missing) {
      const username = guild.members.cache.get(row.user_id)?.user.username ?? bot.users.cache.get(row.user_id)?.username;
      if (username) updateUsername.run(username, systemId, row.user_id);
    }
  }
  const where = search ? "system_id=? AND username LIKE ? COLLATE NOCASE" : "system_id=?";
  const parameters = search ? [systemId, `%${search}%`] : [systemId];
  const total = Number((db.prepare(`SELECT COUNT(*) AS total FROM system_progress WHERE ${where}`).get(...parameters) as { total: number }).total);
  const totalPages = Math.max(1, Math.ceil(total / pageSize));
  const page = Math.min(requestedPage, totalPages);
  const rows = db.prepare(`SELECT user_id, username, xp, level,
    (SELECT COUNT(*) + 1 FROM system_progress higher WHERE higher.system_id=progress.system_id AND higher.xp>progress.xp) AS rank
    FROM system_progress progress WHERE ${where} ORDER BY xp DESC, user_id ASC LIMIT ? OFFSET ?`)
    .all(...parameters, pageSize, (page - 1) * pageSize) as any[];
  const leaders = await Promise.all(rows.map(async row => {
    const cachedUser = guild?.members.cache.get(row.user_id)?.user ?? bot.users.cache.get(row.user_id);
    const profileUser = await leaderboardProfile(row.user_id);
    const user = profileUser ?? cachedUser;
    const nameplate = user?.collectibles?.nameplate;
    if (user && row.username !== user.username) db.prepare("UPDATE system_progress SET username=? WHERE system_id=? AND user_id=?").run(user.username, systemId, row.user_id);
    return {
      ...row,
      username: user?.username ?? "Unknown user",
      avatarUrl: user?.displayAvatarURL({ extension: "webp", size: 64 }) ?? null,
      avatarDecorationUrl: user?.avatarDecorationURL({ extension: "webp", size: 64 }) ?? null,
      nameplateUrl: nameplate ? `https://cdn.discordapp.com/assets/collectibles/${nameplate.asset}static.png` : null,
      animatedNameplateUrl: nameplate ? `https://cdn.discordapp.com/assets/collectibles/${nameplate.asset}asset.webm` : null,
      nameplatePalette: nameplate?.palette ?? null,
      bannerColor: user?.accentColor != null ? `#${user.accentColor.toString(16).padStart(6, "0")}` : null,
      rank: Number(row.rank),
      nextLevelXp: xpForLevel(row.level + 1)
    };
  }));
  res.json({ items: leaders, page, totalPages, total });
});

app.get("/api/guilds/:guildId/economy/leaderboard", requireUser, canManage, async (req, res) => {
  const guildId = String(req.params.guildId);
  const guild = bot.guilds.cache.get(guildId)!;
  const metric = ["cash", "bank", "total"].includes(String(req.query.metric)) ? String(req.query.metric) : "total";
  const order = metric === "cash" ? "cash" : metric === "bank" ? "bank" : "cash + bank";
  const search = String(req.query.search || "").trim().slice(0, 32);
  const requestedPage = Math.max(1, Number.parseInt(String(req.query.page || "1"), 10) || 1);
  const pageSize = 10;
  const requestedSystemId = Number(req.query.systemId) || ensureDefaultEconomySystem(guildId);
  const ownedSystem = db.prepare("SELECT id FROM economy_systems WHERE id=? AND guild_id=?").get(requestedSystemId, guildId) as { id: number } | undefined;
  const systemId = ownedSystem?.id ?? ensureDefaultEconomySystem(guildId);
  const where = search ? "system_id=? AND username LIKE ? COLLATE NOCASE" : "system_id=?";
  const parameters = search ? [systemId, `%${search}%`] : [systemId];
  const total = Number((db.prepare(`SELECT COUNT(*) AS total FROM economy_balances WHERE ${where}`).get(...parameters) as { total: number }).total);
  const totalPages = Math.max(1, Math.ceil(total / pageSize));
  const page = Math.min(requestedPage, totalPages);
  const rows = db.prepare(`SELECT user_id, username, cash, bank, cash + bank AS total FROM economy_balances WHERE ${where} ORDER BY ${order} DESC, user_id ASC LIMIT ? OFFSET ?`).all(...parameters, pageSize, (page - 1) * pageSize) as Array<{ user_id: string; username: string | null; cash: number; bank: number; total: number }>;
  const items = await Promise.all(rows.map(async (row, index) => {
    const cachedUser = guild.members.cache.get(row.user_id)?.user ?? bot.users.cache.get(row.user_id);
    const profileUser = await leaderboardProfile(row.user_id);
    const user = profileUser ?? cachedUser;
    const nameplate = user?.collectibles?.nameplate;
    if (user && row.username !== user.username) db.prepare("UPDATE economy_balances SET username=? WHERE system_id=? AND user_id=?").run(user.username, systemId, row.user_id);
    return {
      ...row,
      username: user?.username ?? row.username ?? "Unknown user",
      avatarUrl: user?.displayAvatarURL({ extension: "webp", size: 64 }) ?? null,
      avatarDecorationUrl: user?.avatarDecorationURL({ extension: "webp", size: 64 }) ?? null,
      nameplateUrl: nameplate ? `https://cdn.discordapp.com/assets/collectibles/${nameplate.asset}static.png` : null,
      animatedNameplateUrl: nameplate ? `https://cdn.discordapp.com/assets/collectibles/${nameplate.asset}asset.webm` : null,
      nameplatePalette: nameplate?.palette ?? null,
      bannerColor: user?.accentColor != null ? `#${user.accentColor.toString(16).padStart(6, "0")}` : null,
      rank: (page - 1) * pageSize + index + 1
    };
  }));
  res.json({ items, page, totalPages, total });
});

app.use("/api", (_req, res) => res.status(404).json({ error: "This dashboard feature is unavailable on the server. Refresh and try again." }));
app.use((error: Error, _req: Request, res: Response, _next: NextFunction) => { console.error(error); res.status(500).json({ error: "Something went wrong" }); });
export function startWeb(testGuilds?: import("discord.js").Guild | import("discord.js").Guild[]) {
  const onListen = () => console.log(`Dashboard running at http://localhost:${config.port}`);
  if (testGuilds) {
    for (const guild of Array.isArray(testGuilds) ? testGuilds : [testGuilds]) {
      localGuilds.set(guild.id, guild);
      bot.guilds.cache.set(guild.id, guild);
    }
    return app.listen(config.port, "localhost", onListen);
  }
  startPremiumSync();
  startCreatorAlerts(bot);
  return app.listen(config.port, onListen);
}
