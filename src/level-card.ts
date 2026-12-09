import { createCanvas, GlobalFonts, loadImage, type Image, type SKRSContext2D } from "@napi-rs/canvas";
import { existsSync } from "node:fs";
import { fileURLToPath } from "node:url";

for (const file of ["Lato-Regular.ttf", "Lato-Bold.ttf"]) {
  const path = fileURLToPath(new URL(`../public/fonts/${file}`, import.meta.url));
  if (!GlobalFonts.registerFromPath(path, "Card Sans")) throw new Error(`Could not load card font: ${file}`);
}

type ProfileCardData = {
  username: string;
  avatarUrl: string;
  avatarDecorationUrl?: string | null;
  nameplateUrl?: string | null;
  nameplatePalette?: string | null;
  accentColor?: number | null;
  bannerUrl?: string | null;
};

export type LevelCardData = ProfileCardData & {
  systemName: string;
  level: number;
  rank: number;
  totalXp: number;
  levelXp: number;
  levelXpRequired: number;
  xpNeeded: number;
  averageXpPerMinute?: number;
  badgeIcons?: string[];
};

const collectibleCache = new Map<string, Promise<Image | null>>();

function cachedImage(url: string) {
  let image = collectibleCache.get(url);
  if (!image) {
    image = loadImage(url).catch(() => null);
    collectibleCache.set(url, image);
    if (collectibleCache.size > 100) collectibleCache.delete(collectibleCache.keys().next().value!);
  }
  return image;
}

function roundedRect(ctx: SKRSContext2D, x: number, y: number, width: number, height: number, radius: number) {
  ctx.beginPath();
  ctx.roundRect(x, y, width, height, radius);
  ctx.closePath();
}

function compact(value: number) {
  return new Intl.NumberFormat("en", { notation: "compact", maximumFractionDigits: 1 }).format(value);
}

async function dominantColor(url?: string | null) {
  if (!url) return null;
  try {
    const image = await cachedImage(url);
    if (!image) return null;
    const sample = createCanvas(24, 24);
    const sampleCtx = sample.getContext("2d");
    sampleCtx.drawImage(image, 0, 0, 24, 24);
    const pixels = sampleCtx.getImageData(0, 0, 24, 24).data;
    let red = 0, green = 0, blue = 0, weight = 0;
    for (let index = 0; index < pixels.length; index += 4) {
      if (pixels[index + 3] < 100) continue;
      const brightness = (pixels[index] + pixels[index + 1] + pixels[index + 2]) / 3;
      const pixelWeight = brightness < 20 ? 0.2 : 1;
      red += pixels[index] * pixelWeight;
      green += pixels[index + 1] * pixelWeight;
      blue += pixels[index + 2] * pixelWeight;
      weight += pixelWeight;
    }
    if (!weight) return null;
    return `rgb(${Math.round(red / weight)}, ${Math.round(green / weight)}, ${Math.round(blue / weight)})`;
  } catch { return null; }
}

function prominentColor(image: Image) {
  const sample = createCanvas(64, 12);
  const sampleCtx = sample.getContext("2d");
  sampleCtx.drawImage(image, 0, 0, 64, 12);
  const pixels = sampleCtx.getImageData(0, 0, 64, 12).data;
  const buckets = new Map<string, { count: number; red: number; green: number; blue: number; saturation: number }>();
  for (let index = 0; index < pixels.length; index += 4) {
    if (pixels[index + 3] < 100) continue;
    const red = pixels[index], green = pixels[index + 1], blue = pixels[index + 2];
    const maximum = Math.max(red, green, blue), minimum = Math.min(red, green, blue);
    const brightness = (maximum + minimum) / 2;
    const saturation = maximum - minimum;
    if (brightness < 24 || brightness > 242 || saturation < 12) continue;
    const key = `${red >> 5}-${green >> 5}-${blue >> 5}`;
    const bucket = buckets.get(key) ?? { count: 0, red: 0, green: 0, blue: 0, saturation: 0 };
    bucket.count += 1; bucket.red += red; bucket.green += green; bucket.blue += blue; bucket.saturation += saturation;
    buckets.set(key, bucket);
  }
  const winner = [...buckets.values()].sort((a, b) => (b.count * (1 + b.saturation / b.count / 255)) - (a.count * (1 + a.saturation / a.count / 255)))[0];
  if (!winner) return null;
  return `rgb(${Math.round(winner.red / winner.count)}, ${Math.round(winner.green / winner.count)}, ${Math.round(winner.blue / winner.count)})`;
}

async function renderProfileCard(data: ProfileCardData, label: string, welcome: boolean, badgeWidth = 0) {
  // Discord nameplates are only 672×126. A 1008×189 card keeps their exact
  // 5.33:1 ratio while limiting enlargement to 1.5× to avoid visible blur.
  const width = 1008;
  const height = 189;
  const scale = 1;
  const canvas = createCanvas(width * scale, height * scale);
  const ctx = canvas.getContext("2d");
  ctx.scale(scale, scale);
  ctx.imageSmoothingEnabled = true;

  const nameplate = data.nameplateUrl ? await cachedImage(data.nameplateUrl) : null;
  const profileColor = (nameplate ? prominentColor(nameplate) : null)
    ?? (data.accentColor != null ? `#${data.accentColor.toString(16).padStart(6, "0")}` : null)
    ?? await dominantColor(data.bannerUrl)
    ?? (welcome ? "#f45f77" : "#d5ff38");
  roundedRect(ctx, 0, 0, width, height, 20);
  ctx.save();
  ctx.clip();
  // Nameplates contain transparent areas. Discord normally renders those over
  // its own surface, so establish that surface before drawing the artwork.
  ctx.fillStyle = "#313338";
  ctx.fillRect(0, 0, width, height);
  if (nameplate) {
    // The source and card have the same aspect ratio: no crop and no distortion.
    ctx.drawImage(nameplate, 0, 0, width, height);
  } else {
    const fallback = ctx.createLinearGradient(0, 0, width, 0);
    fallback.addColorStop(0, "#282828");
    fallback.addColorStop(0.65, "#282828");
    fallback.addColorStop(1, profileColor);
    ctx.fillStyle = fallback;
    ctx.fillRect(0, 0, width, height);
  }
  const shade = ctx.createLinearGradient(0, 0, width, 0);
  shade.addColorStop(0, "#10101040");
  shade.addColorStop(0.55, "#10101020");
  shade.addColorStop(1, "#10101000");
  if (nameplate) {
    ctx.fillStyle = shade;
    ctx.fillRect(0, 0, width, height);
  }
  ctx.restore();

  ctx.save();
  ctx.beginPath();
  ctx.arc(91, 92, 60, 0, Math.PI * 2);
  ctx.clip();
  try {
    const avatar = await loadImage(data.avatarUrl);
    ctx.drawImage(avatar, 31, 32, 120, 120);
  } catch {
    ctx.fillStyle = "#444444";
    ctx.fillRect(31, 32, 120, 120);
  }
  ctx.restore();
  ctx.strokeStyle = profileColor;
  ctx.lineWidth = 2;
  ctx.beginPath();
  ctx.arc(91, 92, 61, 0, Math.PI * 2);
  ctx.stroke();
  if (data.avatarDecorationUrl) {
    const decoration = await cachedImage(data.avatarDecorationUrl);
    if (decoration) ctx.drawImage(decoration, 15, 16, 152, 152);
  }

  ctx.shadowColor = "#000000dd";
  ctx.shadowBlur = 5;
  ctx.fillStyle = "#d8d8d8";
  ctx.font = "700 11px Card Sans";
  ctx.fillText(label.toUpperCase(), 180, welcome ? 51 : 34, width - 220);
  ctx.fillStyle = profileColor;
  ctx.font = "700 31px Card Sans";
  const username = welcome ? data.username : data.username.charAt(0).toUpperCase() + data.username.slice(1);
  const displayName = username.length > 24 ? `${username.slice(0, 23)}…` : username;
  ctx.fillText(displayName, 180, welcome ? 95 : 75, badgeWidth ? width - 180 - badgeWidth - 24 : undefined);
  ctx.shadowBlur = 0;
  return { canvas, ctx, profileColor };
}

export type MemberCardKind = "welcome" | "goodbye";

export async function renderMemberCard(data: ProfileCardData, serverName: string, kind: MemberCardKind): Promise<Buffer> {
  const goodbye = kind === "goodbye";
  const { canvas, ctx } = await renderProfileCard(data, goodbye ? "Goodbye" : "Welcome", true);
  ctx.fillStyle = "#ffffff";
  ctx.font = "700 17px Card Sans";
  ctx.fillText(goodbye ? `Left ${serverName}` : `Welcome to ${serverName}!`, 180, 129, canvas.width - 220);
  return canvas.encode("png");
}

export function badgeIconSource(emoji: string) {
  if (/^\d+$/.test(emoji)) return `https://cdn.discordapp.com/emojis/${emoji}.png?size=64`;
  const points = Array.from(emoji, char => char.codePointAt(0)!.toString(16).padStart(4, "0"));
  const paths = [points, points.filter(point => point !== "fe0f")].map(sequence => fileURLToPath(
    new URL(`../node_modules/emoji-datasource-twitter/img/twitter/64/${sequence.join("-")}.png`, import.meta.url)
  ));
  return paths.find(path => existsSync(path));
}

export async function renderLevelCard(data: LevelCardData): Promise<Buffer> {
  const sources = (data.badgeIcons ?? []).slice(0, 3).map(badgeIconSource).filter(source => source !== undefined);
  const icons = (await Promise.all(sources.map(cachedImage))).filter(icon => icon !== null);
  const badgeSize = 34, badgeGap = 8, badgeMargin = 24;
  const badgeWidth = icons.length ? badgeMargin + icons.length * (badgeSize + badgeGap) - badgeGap : 0;
  const { canvas, ctx, profileColor } = await renderProfileCard(data, data.systemName, false, badgeWidth);

  icons.forEach((icon, index) => {
    const x = canvas.width - badgeWidth + index * (badgeSize + badgeGap);
    const y = 44;
    roundedRect(ctx, x, y, badgeSize, badgeSize, 8);
    ctx.fillStyle = "#101010bb";
    ctx.fill();
    const scale = 26 / Math.max(icon.width, icon.height);
    const width = icon.width * scale, height = icon.height * scale;
    ctx.drawImage(icon, x + (badgeSize - width) / 2, y + (badgeSize - height) / 2, width, height);
  });

  ctx.fillStyle = "#ffffff";
  ctx.font = "700 17px Card Sans";
  ctx.fillText(`LEVEL ${data.level}`, 180, 110);
  ctx.fillText(`RANK #${data.rank}`, 338, 110);

  const progress = data.levelXpRequired ? Math.min(1, Math.max(0, data.levelXp / data.levelXpRequired)) : 0;
  roundedRect(ctx, 180, 126, 690, 14, 7);
  ctx.fillStyle = "#11120fd6";
  ctx.fill();
  if (progress > 0) {
    roundedRect(ctx, 180, 126, Math.max(14, 690 * progress), 14, 7);
    const bar = ctx.createLinearGradient(180, 0, 870, 0);
    bar.addColorStop(0, profileColor);
    bar.addColorStop(1, "#ffffff");
    ctx.fillStyle = bar;
    ctx.fill();
  }
  ctx.fillStyle = "#f1f1ec";
  ctx.font = "600 11px Card Sans";
  ctx.fillText(`${compact(data.levelXp)} / ${compact(data.levelXpRequired)} XP`, 180, 164);
  ctx.fillText(`${compact(Math.round(data.averageXpPerMinute ?? 0))} AVG XP/MIN`, 338, 164);

  return canvas.encode("png");
}

export type LeaderboardRow = Pick<LevelCardData, "username" | "avatarUrl" | "avatarDecorationUrl" | "nameplateUrl" | "accentColor"> & {
  rank: number;
  value: string;
};

/** Dashboard-style rows, using the same Discord artwork loader as /level. */
export async function renderLeaderboardCard(title: string, rows: LeaderboardRow[], currencyIconUrl?: string): Promise<Buffer> {
  const width = 1200, rowHeight = 100, gap = 14, top = 80;
  const canvas = createCanvas(width, top + rows.length * (rowHeight + gap) + 6);
  const ctx = canvas.getContext("2d");
  ctx.fillStyle = "#2b2d31";
  ctx.fillRect(0, 0, width, canvas.height);
  ctx.fillStyle = "#f2f3f5";
  ctx.font = "700 26px Card Sans";
  ctx.fillText(title, 24, 38, width - 48);
  ctx.fillStyle = "#45474c";
  ctx.fillRect(24, 56, width - 48, 2);
  const icon = currencyIconUrl ? await cachedImage(currencyIconUrl) : null;
  const assets = await Promise.all(rows.map(async row => ({
    avatar: row.avatarUrl ? await cachedImage(row.avatarUrl) : null,
    decoration: row.avatarDecorationUrl ? await cachedImage(row.avatarDecorationUrl) : null,
    nameplate: row.nameplateUrl ? await cachedImage(row.nameplateUrl) : null
  })));
  rows.forEach((row, index) => {
    const y = top + index * (rowHeight + gap);
    const { avatar, decoration, nameplate } = assets[index];
    ctx.save();
    roundedRect(ctx, 16, y, width - 32, rowHeight, 6);
    ctx.clip();
    ctx.fillStyle = nameplate ? prominentColor(nameplate) ?? "#313338" : "#313338";
    ctx.fillRect(16, y, width - 32, rowHeight);
    ctx.fillStyle = "#2b2d31a0";
    ctx.fillRect(16, y, width - 32, rowHeight);
    if (nameplate) {
      // Preserve the original aspect ratio and mirror the outer artwork at left.
      const artWidth = rowHeight * nameplate.width / nameplate.height;
      ctx.drawImage(nameplate, width - 16 - artWidth, y, artWidth, rowHeight);
      ctx.save();
      ctx.translate(width, 0);
      ctx.scale(-1, 1);
      ctx.drawImage(nameplate, width - 16 - artWidth, y, artWidth, rowHeight);
      ctx.restore();
    }
    ctx.restore();
    ctx.fillStyle = "#f2f3f5";
    ctx.font = "700 24px Card Sans";
    ctx.fillText(`#${row.rank}`, 210, y + 59);
    ctx.save();
    ctx.beginPath();
    ctx.arc(326, y + 50, 32, 0, Math.PI * 2);
    ctx.clip();
    ctx.fillStyle = "#45474c";
    ctx.fillRect(294, y + 18, 64, 64);
    if (avatar) ctx.drawImage(avatar, 294, y + 18, 64, 64);
    ctx.restore();
    if (decoration) ctx.drawImage(decoration, 286, y + 10, 80, 80);
    ctx.font = "500 23px Card Sans";
    let username = row.username;
    while (username.length && ctx.measureText(username).width > 345) username = username.slice(0, -1);
    ctx.fillText(username === row.username ? username : `${username.slice(0, -1)}…`, 378, y + 58);
    ctx.font = "700 22px Card Sans";
    ctx.textAlign = "right";
    ctx.fillText(row.value, 992, y + 58, 235);
    if (icon) ctx.drawImage(icon, 1004, y + 34, 28, 28);
    ctx.textAlign = "left";
    ctx.fillStyle = "#45474c";
    ctx.fillRect(16, y + rowHeight + 6, width - 32, 1);
  });
  return canvas.encode("png");
}
