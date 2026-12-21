import { ChannelType, PermissionFlagsBits as P, type Guild } from "discord.js";
import { db } from "./db.js";
import type { LogKind } from "./log-webhooks.js";

db.exec(`CREATE TABLE IF NOT EXISTS log_routes (
  source TEXT NOT NULL, kind TEXT NOT NULL, destination TEXT NOT NULL, channel TEXT NOT NULL,
  PRIMARY KEY(source,kind), CHECK(source <> destination)
)`);

export type Route = { source:string; kind:LogKind; destination:string; channel:string };
export function logRoute(guild: Guild, kind: LogKind) {
  return db.prepare("SELECT * FROM log_routes WHERE source=? AND kind=?").get(guild.id, kind) as Route | undefined;
}

export function externalChannel(guild: Guild, route: Route) {
  const target = guild.client.guilds.cache.get(route.destination);
  return target?.channels.cache.get(route.channel);
}

export async function manages(guild: Guild, user: string) {
  const member = await guild.members.fetch({ user, force:true }).catch(() => null);
  return !!member?.permissions.has(P.ManageGuild);
}

export function eligibleChannels(guild: Guild) {
  const me = guild.members.me;
  return guild.channels.cache.filter(c => c.type === ChannelType.GuildText && !!me &&
    c.permissionsFor(me)?.has([P.ViewChannel,P.SendMessages,P.EmbedLinks,P.ManageWebhooks]) === true);
}
