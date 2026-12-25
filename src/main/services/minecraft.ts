import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { copyFile, cp, lstat, mkdir, readFile, readdir, realpath, rename, rm, rmdir, stat, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import type { AccountState, GameVersionInfo, GameVersionType, LauncherInstance, ModLoader, QuickPlayTarget } from "@shared/types";
import { getLauncherRoot } from "../paths";
import { getRequiredJavaMajor as fallbackJavaMajor } from "./java";
import { readUrlBytes, type BytesCallback } from "./transfer";
import { createZipFromDir, extractZip } from "./zip";
import { tr } from "../i18n";

const execFileAsync = promisify(execFile);
const versionManifestUrl = "https://piston-meta.mojang.com/mc/game/version_manifest_v2.json";
const assetObjectRoot = "https://resources.download.minecraft.net";

interface DownloadInfo {
  sha1?: string;
  size?: number;
  url: string;
  path?: string;
}

interface VersionManifest {
  versions: Array<{
    id: string;
    type: string;
    url: string;
    releaseTime: string;
  }>;
}

interface Rule {
  action: "allow" | "disallow";
  os?: {
    name?: string;
    arch?: string;
  };
  features?: Record<string, boolean>;
}

type ArgumentEntry =
  | string
  | {
      rules?: Rule[];
      value: string | string[];
    };

interface VersionJson {
  id: string;
  type: string;
  mainClass: string;
  inheritsFrom?: string;
  javaVersion?: {
    component?: string;
    majorVersion?: number;
  };
  assets?: string;
  assetIndex: {
    id: string;
    sha1?: string;
    url: string;
  };
  downloads: {
    client: DownloadInfo;
  };
  libraries: Array<{
    name?: string;
    url?: string;
    downloads?: {
      artifact?: DownloadInfo;
      classifiers?: Record<string, DownloadInfo>;
    };
    natives?: {
      windows?: string;
      linux?: string;
      osx?: string;
    };
    rules?: Rule[];
  }>;
  arguments?: {
    game?: ArgumentEntry[];
    jvm?: ArgumentEntry[];
  };
  minecraftArguments?: string;
  prebuiltClientJar?: string;
}

interface AssetIndex {
  objects: Record<
    string,
    {
      hash: string;
      size: number;
    }
  >;
  virtual?: boolean;
  map_to_resources?: boolean;
}

export interface PreparedMinecraftLaunch {
  mainClass: string;
  args: string[];
  classpath: string;
  nativesDir: string;
  launchDirectory: string;
  logPath: string;
  warning?: string;
}

function getMinecraftRoot(): string {
  return path.join(getLauncherRoot(), "minecraft");
}

function getVersionsRoot(): string {
  return path.join(getMinecraftRoot(), "versions");
}

function getLibrariesRoot(): string {
  return path.join(getMinecraftRoot(), "libraries");
}

function getAssetsRoot(): string {
  return path.join(getMinecraftRoot(), "assets");
}

function hasNonAscii(value: string): boolean {
  return /[^\x00-\x7F]/.test(value);
}

let cachedWindowsAcp: number | null | undefined;

async function getWindowsAcp(): Promise<number | null> {
  if (process.platform !== "win32") return 65001;
  if (cachedWindowsAcp !== undefined) return cachedWindowsAcp;
  try {
    const { stdout } = await execFileAsync("reg", ["query", "HKLM\\SYSTEM\\CurrentControlSet\\Control\\Nls\\CodePage", "/v", "ACP"], {
      windowsHide: true,
      timeout: 3000
    });
    const match = /\bACP\s+REG_\w+\s+(\d+)/i.exec(stdout);
    const parsed = match ? Number(match[1]) : NaN;
    cachedWindowsAcp = Number.isFinite(parsed) ? parsed : null;
  } catch {
    cachedWindowsAcp = null;
  }
  return cachedWindowsAcp;
}

function canPassViaWindowsAcp(value: string, acp: number | null): boolean {
  if (!hasNonAscii(value) || acp === 65001) return true;
  if (acp === 1251) return /^[\x20-\x7E\u0400-\u04FF]+$/.test(value);
  return false;
}

function getNativesRoot(instanceId: string, versionId: string): string {
  const safeInstance = instanceId.replace(/[^\w.-]/g, "_") || "instance";
  const safeVersion = versionId.replace(/[^\w.-]/g, "_") || "version";
  const primary = path.join(getMinecraftRoot(), "natives", safeInstance, safeVersion);
  if (process.platform === "win32" && hasNonAscii(primary) && !hasNonAscii(os.tmpdir())) {
    return path.join(os.tmpdir(), "lynapp", "natives", safeInstance, safeVersion);
  }
  return primary;
}

async function resolveLaunchInstanceDir(instanceId: string, instanceDir: string): Promise<string> {
  if (process.platform !== "win32" || !hasNonAscii(instanceDir)) {
    return instanceDir;
  }
  const safeInstance = instanceId.replace(/[^\w.-]/g, "_") || "instance";
  const linksDir = path.join(getMinecraftRoot(), "instance-links");
  if (hasNonAscii(linksDir)) {
    return instanceDir;
  }
  const linkPath = path.join(linksDir, safeInstance);
  try {
    await mkdir(linksDir, { recursive: true });
    const targetReal = await realpath(instanceDir).catch(() => path.resolve(instanceDir));
    let needsCreate = true;
    try {
      const st = await lstat(linkPath);
      if (st.isSymbolicLink()) {
        const linkReal = await realpath(linkPath).catch(() => "");
        if (linkReal && linkReal.toLowerCase() === targetReal.toLowerCase()) {
          needsCreate = false;
        } else {
          await rmdir(linkPath);
        }
      } else {
        return instanceDir;
      }
    } catch {
    }
    if (needsCreate) {
      await symlink(targetReal, linkPath, "junction");
    }
    return linkPath;
  } catch {
    return instanceDir;
  }
}

function getVersionDir(versionId: string): string {
  return path.join(getVersionsRoot(), versionId);
}

function pathExists(filePath: string): boolean {
  return existsSync(filePath);
}

async function sha1File(filePath: string): Promise<string> {
  const hash = createHash("sha1");
  hash.update(await readFile(filePath));
  return hash.digest("hex");
}

async function isValidDownload(filePath: string, expectedSha1?: string): Promise<boolean> {
  if (!pathExists(filePath)) {
    return false;
  }

  if (!expectedSha1) {
    try {
      return (await stat(filePath)).size > 0;
    } catch {
      return false;
    }
  }

  return (await sha1File(filePath)).toLowerCase() === expectedSha1.toLowerCase();
}

let downloadTmpCounter = 0;

async function downloadFile(url: string, filePath: string, expectedSha1?: string, signal?: AbortSignal, onBytes?: BytesCallback, timeoutMs?: number): Promise<void> {
  signal?.throwIfAborted();
  if (await isValidDownload(filePath, expectedSha1)) {
    return;
  }

  await mkdir(path.dirname(filePath), { recursive: true });
  if (!url) {
    throw new Error(tr(`Missing download URL for ${path.basename(filePath)}`, `Отсутствует ссылка для загрузки ${path.basename(filePath)}`));
  }

  const { buffer } = await readUrlBytes(url, { "user-agent": "lynapp/1.1.0-beta.10" }, signal, (received, total) => onBytes?.(received, total), timeoutMs);
  if (expectedSha1 && createHash("sha1").update(buffer).digest("hex").toLowerCase() !== expectedSha1.toLowerCase()) {
    throw new Error(tr(`Downloaded file checksum mismatch: ${filePath}`, `Контрольная сумма скачанного файла не совпадает: ${filePath}`));
  }
  const tmpPath = `${filePath}.${process.pid}.${(downloadTmpCounter += 1)}.tmp`;
  try {
    await writeFile(tmpPath, buffer);
    await rename(tmpPath, filePath);
  } catch (error) {
    await rm(tmpPath, { force: true }).catch(() => undefined);
    throw error;
  }
}

async function downloadJson<T>(url: string, filePath: string, expectedSha1?: string, signal?: AbortSignal, validate?: (data: unknown) => boolean): Promise<T> {
  const readValid = async (): Promise<T | null> => {
    try {
      const parsed = JSON.parse(await readFile(filePath, "utf8")) as T;
      if (validate && !validate(parsed)) {
        return null;
      }
      return parsed;
    } catch {
      return null;
    }
  };
  await downloadFile(url, filePath, expectedSha1, signal);
  const first = await readValid();
  if (first !== null) {
    return first;
  }
  await rm(filePath, { force: true }).catch(() => undefined);
  await downloadFile(url, filePath, expectedSha1, signal);
  const second = await readValid();
  if (second !== null) {
    return second;
  }
  await rm(filePath, { force: true }).catch(() => undefined);
  throw new Error(tr(`Downloaded JSON failed validation: ${url}`, `Скачанный JSON не прошёл проверку: ${url}`));
}

function isVersionJsonLike(data: unknown): boolean {
  if (!data || typeof data !== "object") {
    return false;
  }
  const record = data as Record<string, unknown>;
  return Array.isArray(record["libraries"])
    && typeof record["mainClass"] === "string"
    && (record["mainClass"] as string).length > 0
    && !!record["downloads"]
    && typeof record["downloads"] === "object";
}

function isLoaderProfileLike(data: unknown): boolean {
  if (!data || typeof data !== "object") {
    return false;
  }
  return Array.isArray((data as Record<string, unknown>)["libraries"]);
}

function isAssetIndexLike(data: unknown): boolean {
  if (!data || typeof data !== "object") {
    return false;
  }
  const objects = (data as Record<string, unknown>)["objects"];
  return !!objects && typeof objects === "object";
}

async function fetchText(url: string, signal?: AbortSignal): Promise<string> {
  signal?.throwIfAborted();
  const response = await fetch(url, {
    signal,
    headers: {
      "user-agent": "lynapp/1.1.0-beta.10"
    }
  });

  if (!response.ok) {
    throw new Error(tr(`Request failed with HTTP ${response.status}: ${url}`, `Ошибка запроса, HTTP ${response.status}: ${url}`));
  }

  return response.text();
}

function parseMavenVersions(metadataXml: string): string[] {
  return [...metadataXml.matchAll(/<version>([^<]+)<\/version>/g)].map((match) => match[1]);
}

export function compareLoaderVersions(a: string, b: string): number {
  const split = (value: string): { nums: number[]; pre: string } => {
    const dash = value.search(/-(?=[a-z])/i);
    const core = dash >= 0 ? value.slice(0, dash) : value;
    return { nums: core.split(/[.-]/).map((part) => Number.parseInt(part, 10) || 0), pre: dash >= 0 ? value.slice(dash + 1) : "" };
  };
  const left = split(a);
  const right = split(b);
  for (let i = 0; i < Math.max(left.nums.length, right.nums.length); i += 1) {
    const diff = (left.nums[i] ?? 0) - (right.nums[i] ?? 0);
    if (diff !== 0) return diff;
  }
  if (left.pre === right.pre) return 0;
  if (!left.pre) return 1;
  if (!right.pre) return -1;
  return left.pre.localeCompare(right.pre);
}

export function sortLoaderVersionsDesc(versions: string[]): string[] {
  return [...versions].sort((a, b) => compareLoaderVersions(b, a));
}

export function pickLatestLoaderVersion(versions: string[]): string | undefined {
  const sorted = sortLoaderVersionsDesc(versions);
  return sorted.find((item) => !/-(beta|alpha|rc|pre)/i.test(item)) ?? sorted[0];
}

const loaderVersionsCache = new Map<string, { at: number; versions: string[] }>();

async function getCachedLoaderVersions(key: string, loader: () => Promise<string[]>): Promise<string[]> {
  const cached = loaderVersionsCache.get(key);
  if (cached && Date.now() - cached.at < manifestCacheTtlMs) {
    return cached.versions;
  }

  let versions: string[];
  try {
    versions = await loader();
  } catch (error) {
    if (cached) {
      return cached.versions;
    }
    throw error;
  }
  if (versions.length) {
    loaderVersionsCache.set(key, { at: Date.now(), versions });
  } else if (cached) {
    return cached.versions;
  }
  return versions;
}

async function listFabricLoaderVersions(gameVersion: string): Promise<string[]> {
  const response = await fetch(`https://meta.fabricmc.net/v2/versions/loader/${gameVersion}`, {
    headers: { "user-agent": "lynapp/1.1.0-beta.10" }
  });
  if (response.status === 400 || response.status === 404) {
    return [];
  }
  if (!response.ok) {
    throw new Error(tr(`Fabric loader versions returned ${response.status}`, `Сервер Fabric вернул ошибку при загрузке версий: ${response.status}`));
  }
  const list = (await response.json()) as Array<{ loader?: { version?: string } }>;
  return list.map((item) => item.loader?.version).filter((item): item is string => Boolean(item));
}

async function listQuiltLoaderVersions(gameVersion: string): Promise<string[]> {
  const response = await fetch(`https://meta.quiltmc.org/v3/versions/loader/${gameVersion}`, {
    headers: { "user-agent": "lynapp/1.1.0-beta.10" }
  });
  if (response.status === 400 || response.status === 404) {
    return [];
  }
  if (!response.ok) {
    throw new Error(tr(`Quilt loader versions returned ${response.status}`, `Сервер Quilt вернул ошибку при загрузке версий: ${response.status}`));
  }
  const list = (await response.json()) as Array<{ loader?: { version?: string }; version?: string }>;
  return list.map((item) => item.loader?.version ?? item.version).filter((item): item is string => Boolean(item));
}

async function listForgeLoaderVersions(gameVersion: string): Promise<string[]> {
  const metadata = await fetchText("https://maven.minecraftforge.net/net/minecraftforge/forge/maven-metadata.xml");
  return sortLoaderVersionsDesc(parseMavenVersions(metadata).filter((item) => item.startsWith(`${gameVersion}-`)));
}

async function listNeoForgeLoaderVersions(gameVersion: string): Promise<string[]> {
  const prefix = neoForgePrefixForGameVersion(gameVersion);
  if (!prefix) {
    return [];
  }
  const metadata = await fetchText("https://maven.neoforged.net/releases/net/neoforged/neoforge/maven-metadata.xml");
  return sortLoaderVersionsDesc(parseMavenVersions(metadata).filter((item) => item.startsWith(prefix)));
}

function parseGameVersion(version: string): [number, number, number] {
  const match = /^(\d+)\.(\d+)(?:\.(\d+))?/.exec(version.trim());
  if (!match) return [0, 0, 0];
  return [Number(match[1]), Number(match[2]), Number(match[3] ?? "0")];
}

function isGameVersionAtLeast(version: string, major: number, minor: number, patch: number): boolean {
  const [a, b, c] = parseGameVersion(version);
  if (a !== major) return a > major;
  if (b !== minor) return b > minor;
  return c >= patch;
}

async function getFabricGameVersions(): Promise<string[]> {
  try {
    const response = await fetch("https://meta.fabricmc.net/v2/versions/game", {
      headers: { "user-agent": "lynapp/1.1.0-beta.10" }
    });
    if (!response.ok) return [];
    const list = (await response.json()) as Array<{ version?: string }>;
    return list.map((item) => item.version).filter((item): item is string => Boolean(item));
  } catch {
    return [];
  }
}

async function getQuiltGameVersions(): Promise<string[]> {
  try {
    const response = await fetch("https://meta.quiltmc.org/v3/versions/game", {
      headers: { "user-agent": "lynapp/1.1.0-beta.10" }
    });
    if (!response.ok) return [];
    const list = (await response.json()) as Array<{ version?: string }>;
    return list.map((item) => item.version).filter((item): item is string => Boolean(item));
  } catch {
    return [];
  }
}

async function getForgeGameVersions(releases: string[]): Promise<string[]> {
  try {
    const metadata = await fetchText("https://maven.minecraftforge.net/net/minecraftforge/forge/maven-metadata.xml");
    const forgeVersions = parseMavenVersions(metadata);
    return releases.filter((release) => forgeVersions.some((item) => item.startsWith(`${release}-`)));
  } catch {
    return [];
  }
}

async function getNeoForgeGameVersions(releases: string[]): Promise<string[]> {
  try {
  const metadata = await fetchText("https://maven.neoforged.net/releases/net/neoforged/neoforge/maven-metadata.xml");
    const builds = parseMavenVersions(metadata);
    return releases.filter((release) => {
      const prefix = neoForgePrefixForGameVersion(release);
      return prefix ? builds.some((item) => item.startsWith(prefix)) : false;
    });
  } catch {
    return [];
  }
}

export type LoaderSupportMap = Record<Exclude<ModLoader, "vanilla">, string[]>;

let loaderSupportCache: { at: number; map: LoaderSupportMap } | null = null;

async function getLoaderSupportMap(): Promise<LoaderSupportMap> {
  if (loaderSupportCache && Date.now() - loaderSupportCache.at < manifestCacheTtlMs) {
    return loaderSupportCache.map;
  }

  const manifest = await getManifest();
  const releases = manifest.versions.filter((item) => item.type === "release").map((item) => item.id);
  const everything = manifest.versions.map((item) => item.id);
  const [fabricLive, quiltLive, forgeLive, neoforgeLive] = await Promise.all([
    getFabricGameVersions(),
    getQuiltGameVersions(),
    getForgeGameVersions(releases),
    getNeoForgeGameVersions(releases)
  ]);

  const fabricSet = new Set(fabricLive);
  const quiltSet = new Set(quiltLive);
  const map: LoaderSupportMap = {
    fabric: fabricLive.length ? everything.filter((item) => fabricSet.has(item)) : releases.filter((item) => isGameVersionAtLeast(item, 1, 14, 0)),
    quilt: quiltLive.length ? everything.filter((item) => quiltSet.has(item)) : releases.filter((item) => isGameVersionAtLeast(item, 1, 14, 0)),
    forge: forgeLive.length ? forgeLive : releases,
    neoforge: neoforgeLive.length ? neoforgeLive : releases.filter((item) => isGameVersionAtLeast(item, 1, 20, 2))
  };

  loaderSupportCache = { at: Date.now(), map };
  return map;
}

async function mapLimit<T>(items: T[], limit: number, worker: (item: T) => Promise<void>): Promise<void> {
  let index = 0;

  async function run(): Promise<void> {
    while (index < items.length) {
      const item = items[index];
      index += 1;
      await worker(item);
    }
  }

  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, () => run()));
}

const enabledFeatures: Record<string, boolean> = {
  is_demo_user: false,
  has_custom_resolution: false,
  has_quick_plays_support: false,
  is_quick_play_singleplayer: false,
  is_quick_play_multiplayer: false,
  is_quick_play_realms: false
};

function mojangOsName(): "windows" | "linux" | "osx" {
  if (process.platform === "win32") return "windows";
  if (process.platform === "darwin") return "osx";
  return "linux";
}

function matchesArch(expected: string): boolean {
  if (process.arch === "ia32") return expected === "x86" || expected === "ia32";
  if (process.arch === "x64") return expected === "x64" || expected === "x86_64" || expected === "amd64";
  if (process.arch === "arm64") return expected === "arm64" || expected === "aarch64";
  return expected === process.arch;
}

function ruleApplies(rule: Rule): boolean {
  if (rule.os) {
    if (rule.os.name && rule.os.name !== mojangOsName()) {
      return false;
    }

    if (rule.os.arch && !matchesArch(rule.os.arch)) {
      return false;
    }
  }

  if (rule.features) {
    for (const [feature, expected] of Object.entries(rule.features)) {
      if ((enabledFeatures[feature] ?? false) !== expected) {
        return false;
      }
    }
  }

  return true;
}

function isAllowed(rules?: Rule[]): boolean {
  if (!rules?.length) {
    return true;
  }

  let allowed = false;

  for (const rule of rules) {
    if (ruleApplies(rule)) {
      allowed = rule.action === "allow";
    }
  }

  return allowed;
}

function normalizePath(input: string): string {
  return input.replace(/\//g, path.sep);
}

function parseMavenName(name: string): { group: string; artifact: string; version: string; classifier?: string; ext: string } {
  const at = name.indexOf("@");
  const coords = at >= 0 ? name.slice(0, at) : name;
  const ext = (at >= 0 ? name.slice(at + 1) : "").trim() || "jar";
  const [group = "", artifact = "", version = "", classifier] = coords.split(":");
  return { group, artifact, version, classifier: classifier || undefined, ext };
}

function mavenPath(name: string): string {
  const { group, artifact, version, classifier, ext } = parseMavenName(name);
  const fileName = `${artifact}-${version}${classifier ? `-${classifier}` : ""}.${ext}`;
  return path.join(...group.split("."), artifact, version, fileName);
}

function mavenUrl(baseUrl: string, name: string): string {
  return `${baseUrl.replace(/\/$/, "")}/${mavenPath(name).replace(/\\/g, "/")}`;
}

const legacyLibrariesRoot = "https://libraries.minecraft.net";

function mavenClassifierPath(name: string, classifier: string): string {
  const { group, artifact, version } = parseMavenName(name);
  const fileName = `${artifact}-${version}-${classifier}.jar`;
  return path.join(...group.split("."), artifact, version, fileName);
}

function legacyMavenUrl(name: string, classifier?: string): string {
  const rel = classifier ? mavenClassifierPath(name, classifier) : mavenPath(name);
  return `${legacyLibrariesRoot}/${rel.replace(/\\/g, "/")}`;
}

function libraryIdentity(library: VersionJson["libraries"][number]): string | null {
  if (!library.name) {
    return null;
  }

  const [group, artifact, , classifierWithExt] = library.name.split(":");
  if (!group || !artifact) {
    return null;
  }

  const classifier = classifierWithExt?.replace(/@.+$/, "");
  return `${group}:${artifact}${classifier ? `:${classifier}` : ""}`;
}

function mergeLoaderLibraries(
  vanillaLibraries: VersionJson["libraries"],
  loaderLibraries: VersionJson["libraries"]
): VersionJson["libraries"] {
  const result = [...vanillaLibraries];
  const indexes = new Map<string, number>();

  result.forEach((library, index) => {
    const identity = libraryIdentity(library);
    if (identity) {
      indexes.set(identity, index);
    }
  });

  for (const library of loaderLibraries) {
    const identity = libraryIdentity(library);
    const existingIndex = identity ? indexes.get(identity) : undefined;

    if (existingIndex === undefined) {
      if (identity) {
        indexes.set(identity, result.length);
      }
      result.push(library);
      continue;
    }

    result[existingIndex] = library;
  }

  return result;
}

function getNativesClassifier(template?: string): string | null {
  if (!template) {
    return null;
  }

  const arch = process.arch === "ia32" ? "32" : process.arch === "arm64" ? "arm64" : "64";
  return template.replace("${arch}", arch);
}

async function extractNativeJar(jarPath: string, destination: string): Promise<void> {
  await mkdir(destination, { recursive: true });

  try {
    await extractZip(jarPath, destination, {
      skipEntry: (entryPath) => entryPath === "META-INF" || entryPath.startsWith("META-INF/")
    });
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    throw new Error(tr(`Native library extraction failed: ${message}`, `Не удалось распаковать нативные библиотеки: ${message}`));
  }
}

function addArgument(target: string[], value: string | string[], variables: Record<string, string>): void {
  const values = Array.isArray(value) ? value : [value];

  for (const item of values) {
    target.push(replaceVariables(item, variables));
  }
}

function collectArguments(entries: ArgumentEntry[] | undefined, variables: Record<string, string>): string[] {
  const result: string[] = [];

  for (const entry of entries ?? []) {
    if (typeof entry === "string") {
      addArgument(result, entry, variables);
      continue;
    }

    if (isAllowed(entry.rules)) {
      addArgument(result, entry.value, variables);
    }
  }

  return result;
}

function replaceVariables(input: string, variables: Record<string, string>): string {
  return input.replace(/\$\{([^}]+)\}/g, (_match, key: string) => variables[key] ?? "");
}

function getOfflineUuid(name: string): string {
  const bytes = createHash("md5").update(`OfflinePlayer:${name}`).digest();
  bytes[6] = (bytes[6] & 0x0f) | 0x30;
  bytes[8] = (bytes[8] & 0x3f) | 0x80;
  return bytes.toString("hex");
}

function getPlayerName(account: AccountState): string {
  return account.profileName || "Player";
}

function getAccessToken(account: AccountState): string {
  if (account.status === "offline") {
    return "0";
  }

  if (account.kind === "ely") {
    if (account.status !== "signed-in" || !account.elyAccessToken) {
      throw new Error(tr("Log in with Ely.by again before launching Minecraft.", "Перед запуском Minecraft войдите через Ely.by ещё раз."));
    }
    return account.elyAccessToken;
  }

  if (account.status !== "signed-in" || !account.minecraftAccessToken) {
    throw new Error(tr("Sign in with Microsoft or select an offline profile before launching Minecraft.", "Перед запуском Minecraft войдите через Microsoft или выберите офлайн-профиль."));
  }

  return account.minecraftAccessToken;
}

function getPlayerUuid(account: AccountState, playerName: string): string {
  if (account.kind === "ely" && account.minecraftUuid) {
    return account.minecraftUuid.replace(/-/g, "");
  }
  if (account.minecraftUuid) {
    return account.minecraftUuid.replace(/-/g, "");
  }
  return getOfflineUuid(playerName);
}

const manifestCacheTtlMs = 6 * 60 * 60 * 1000;
const manifestMemoryTtlMs = 10 * 60 * 1000;
let manifestMemory: { at: number; manifest: VersionManifest } | null = null;

async function getManifest(): Promise<VersionManifest> {
  if (manifestMemory && Date.now() - manifestMemory.at < manifestMemoryTtlMs) {
    return manifestMemory.manifest;
  }
  const manifestPath = path.join(getVersionsRoot(), "version_manifest_v2.json");

  try {
    const response = await fetch(versionManifestUrl, {
      headers: {
        "user-agent": "lynapp/1.1.0-beta.10"
      }
    });
    if (!response.ok) {
      throw new Error(tr(`Version manifest returned HTTP ${response.status}`, `Список версий Mojang вернул HTTP ${response.status}`));
    }
    const manifest = (await response.json()) as VersionManifest;
    if (!Array.isArray(manifest.versions)) {
      throw new Error(tr("Version manifest has an unexpected shape", "Список версий Mojang имеет неожиданный формат"));
    }
    await mkdir(path.dirname(manifestPath), { recursive: true });
    await writeFile(manifestPath, JSON.stringify(manifest), "utf8");
    manifestMemory = { at: Date.now(), manifest };
    return manifest;
  } catch {
    try {
      const manifest = JSON.parse(await readFile(manifestPath, "utf8")) as VersionManifest;
      manifestMemory = { at: Date.now(), manifest };
      return manifest;
    } catch {
      throw new Error(tr("Could not load the Minecraft version list (offline and no cache yet)", "Не удалось загрузить список версий Minecraft (нет сети и сохранённой копии)"));
    }
  }
}

async function getVersionJson(gameVersion: string, signal?: AbortSignal): Promise<VersionJson> {
  const manifest = await getManifest();
  const version = manifest.versions.find((item) => item.id === gameVersion);

  if (!version) {
    throw new Error(tr(`Minecraft version not found in Mojang manifest: ${gameVersion}`, `Версия Minecraft не найдена в списке Mojang: ${gameVersion}`));
  }

  return downloadJson<VersionJson>(version.url, path.join(getVersionDir(gameVersion), `${gameVersion}.json`), undefined, signal, isVersionJsonLike);
}

async function prepareClientJar(vanillaVersion: VersionJson, targetId: string, signal?: AbortSignal): Promise<string> {
  const clientPath = path.join(getVersionDir(targetId), `${targetId}.jar`);
  await downloadFile(vanillaVersion.downloads.client.url, clientPath, vanillaVersion.downloads.client.sha1, signal, undefined, 10 * 60 * 1000);
  return clientPath;
}

export interface LaunchProgress {
  phase: string;
  done: number;
  total: number;
  received?: number;
  totalBytes?: number | null;
}

async function prepareLibraries(version: VersionJson, nativesDir: string, signal?: AbortSignal, onProgress?: (progress: LaunchProgress) => void): Promise<string[]> {
  const classpath: string[] = [];
  const allowed = version.libraries.filter((library) => isAllowed(library.rules));
  let done = 0;

  for (const library of version.libraries) {
    signal?.throwIfAborted();
    if (!isAllowed(library.rules)) {
      continue;
    }

    const artifact = library.downloads?.artifact;

    if (artifact?.path) {
      const artifactPath = path.join(getLibrariesRoot(), normalizePath(artifact.path));
      const artifactUrl = artifact.url || (library.url && library.name ? mavenUrl(library.url, library.name) : (library.name ? legacyMavenUrl(library.name) : ""));
      await downloadFile(artifactUrl, artifactPath, artifact.sha1, signal);
      classpath.push(artifactPath);
    } else if (library.name && library.url) {
      const artifactPath = path.join(getLibrariesRoot(), mavenPath(library.name));
      await downloadFile(mavenUrl(library.url, library.name), artifactPath, undefined, signal);
      classpath.push(artifactPath);
    } else if (library.name && !library.natives) {
      const artifactPath = path.join(getLibrariesRoot(), mavenPath(library.name));
      await downloadFile(legacyMavenUrl(library.name), artifactPath, undefined, signal);
      classpath.push(artifactPath);
    }

    const classifier = getNativesClassifier(library.natives?.[mojangOsName()]);
    const nativeDownload = classifier ? library.downloads?.classifiers?.[classifier] : undefined;

    if (classifier && nativeDownload && (nativeDownload.path || nativeDownload.url)) {
      const nativePath = nativeDownload.path
        ? path.join(getLibrariesRoot(), normalizePath(nativeDownload.path))
        : path.join(getLibrariesRoot(), mavenClassifierPath(library.name ?? "", classifier));
      if (!nativeDownload.path && !library.name) {
        throw new Error(tr(`Native library is missing and has no download URL (${classifier})`, `Нативная библиотека отсутствует, и для неё нет ссылки на загрузку (${classifier})`));
      }
      const nativeUrl = nativeDownload.url ?? legacyMavenUrl(library.name ?? "", classifier);
      await downloadFile(nativeUrl, nativePath, nativeDownload.sha1, signal);
      await extractNativeJar(nativePath, nativesDir);
    } else if (classifier && !nativeDownload && library.name) {
      const nativePath = path.join(getLibrariesRoot(), mavenClassifierPath(library.name, classifier));
      const nativeUrl = library.url
        ? `${library.url.replace(/\/$/, "")}/${mavenClassifierPath(library.name, classifier).replace(/\\/g, "/")}`
        : legacyMavenUrl(library.name, classifier);
      await downloadFile(nativeUrl, nativePath, undefined, signal);
      await extractNativeJar(nativePath, nativesDir);
    }

    done += 1;
    onProgress?.({ phase: "libraries", done, total: allowed.length });
  }

  return classpath;
}

type PartialVersionJson = Partial<VersionJson> & {
  id?: string;
  inheritsFrom?: string;
  libraries?: VersionJson["libraries"];
};

function mergeArguments(
  parent?: VersionJson["arguments"],
  child?: VersionJson["arguments"]
): VersionJson["arguments"] | undefined {
  if (!parent && !child) {
    return undefined;
  }

  const game = [...(parent?.game ?? []), ...(child?.game ?? [])];
  const jvm = [...(parent?.jvm ?? []), ...(child?.jvm ?? [])];
  if (!game.length && !jvm.length) {
    return undefined;
  }
  return { game, jvm };
}

function mergeVersionProfile(parent: VersionJson, profile: PartialVersionJson, id: string): VersionJson {
  return {
    ...parent,
    id,
    type: profile.type ?? parent.type,
    mainClass: profile.mainClass ?? parent.mainClass,
    assets: profile.assets ?? parent.assets,
    assetIndex: profile.assetIndex ?? parent.assetIndex,
    downloads: profile.downloads ?? parent.downloads,
    libraries: mergeLoaderLibraries(parent.libraries, profile.libraries ?? []),
    arguments: mergeArguments(parent.arguments, profile.arguments),
    minecraftArguments: profile.minecraftArguments ?? parent.minecraftArguments,
    inheritsFrom: profile.inheritsFrom ?? parent.inheritsFrom
  };
}

async function getFabricLoaderVersion(requested?: string, signal?: AbortSignal): Promise<string> {
  if (requested?.trim()) {
    return requested.trim();
  }

  const response = await fetch("https://meta.fabricmc.net/v2/versions/loader", {
    signal,
    headers: { "user-agent": "lynapp/1.1.0-beta.10" }
  });
  if (!response.ok) {
    throw new Error(tr(`Fabric loader versions returned ${response.status}`, `Сервер Fabric вернул ошибку при загрузке версий: ${response.status}`));
  }

  const versions = (await response.json()) as Array<{ version: string; stable: boolean }>;
  const latest = versions.find((item) => item.stable) ?? versions[0];
  if (!latest) {
    throw new Error(tr("Fabric loader version list is empty.", "Список версий загрузчика Fabric пуст."));
  }

  return latest.version;
}

async function applyFabricProfile(version: VersionJson, instance: LauncherInstance, signal?: AbortSignal): Promise<VersionJson> {
  const loaderVersion = await getFabricLoaderVersion(instance.loaderVersion, signal);
  const profileUrl = `https://meta.fabricmc.net/v2/versions/loader/${instance.gameVersion}/${loaderVersion}/profile/json`;
  const profilePath = path.join(getVersionsRoot(), `fabric-${instance.gameVersion}-${loaderVersion}.json`);
  const profile = await downloadJson<PartialVersionJson>(profileUrl, profilePath, undefined, signal, isLoaderProfileLike);

  return mergeVersionProfile(version, profile, `fabric-${instance.gameVersion}-${loaderVersion}`);
}

async function getQuiltLoaderVersion(gameVersion: string, requested?: string, signal?: AbortSignal): Promise<string> {
  if (requested?.trim()) {
    return requested.trim();
  }

  const response = await fetch(`https://meta.quiltmc.org/v3/versions/loader/${gameVersion}`, {
    signal,
    headers: { "user-agent": "lynapp/1.1.0-beta.10" }
  });
  if (!response.ok) {
    throw new Error(tr(`Quilt loader versions returned ${response.status}`, `Сервер Quilt вернул ошибку при загрузке версий: ${response.status}`));
  }

  const versions = (await response.json()) as Array<{ loader?: { version?: string }; version?: string }>;
  const all = versions.map((item) => item.loader?.version ?? item.version).filter((item): item is string => Boolean(item));
  const latest = all.find((item) => !item.includes("-")) ?? all[0];
  if (!latest) {
    throw new Error(tr(`No Quilt loader found for Minecraft ${gameVersion}.`, `Загрузчик Quilt для Minecraft ${gameVersion} не найден.`));
  }

  return latest;
}

async function applyQuiltProfile(version: VersionJson, instance: LauncherInstance, signal?: AbortSignal): Promise<VersionJson> {
  const loaderVersion = await getQuiltLoaderVersion(instance.gameVersion, instance.loaderVersion, signal);
  const profileUrl = `https://meta.quiltmc.org/v3/versions/loader/${instance.gameVersion}/${loaderVersion}/profile/json`;
  const profilePath = path.join(getVersionsRoot(), `quilt-${instance.gameVersion}-${loaderVersion}.json`);
  const profile = await downloadJson<PartialVersionJson>(profileUrl, profilePath, undefined, signal, isLoaderProfileLike);

  return mergeVersionProfile(version, profile, `quilt-${instance.gameVersion}-${loaderVersion}`);
}

function consoleJavaPath(javaPath: string): string {
  if (process.platform !== "win32" || path.basename(javaPath).toLowerCase() !== "javaw.exe") {
    return javaPath;
  }

  const candidate = path.join(path.dirname(javaPath), "java.exe");
  return pathExists(candidate) ? candidate : javaPath;
}

async function ensureLauncherProfiles(): Promise<void> {
  const profilePath = path.join(getMinecraftRoot(), "launcher_profiles.json");
  if (pathExists(profilePath)) {
    try {
      JSON.parse(await readFile(profilePath, "utf8"));
      return;
    } catch {
    }
  }

  await mkdir(getMinecraftRoot(), { recursive: true });
  await writeFile(
    profilePath,
    JSON.stringify(
      {
        profiles: {},
        settings: {},
        version: 3
      },
      null,
      2
    ),
    "utf8"
  );
}

function installerErrorDetails(error: unknown): string {
  if (!(error instanceof Error)) {
    return String(error);
  }

  const richError = error as Error & { stdout?: string; stderr?: string };
  const output = `${richError.stdout ?? ""}\n${richError.stderr ?? ""}`
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);

  return output.slice(-20).join("\n") || error.message;
}

async function runClientInstaller(javaPath: string, installerPath: string, loader: "forge" | "neoforge", signal?: AbortSignal): Promise<void> {
  signal?.throwIfAborted();
  await mkdir(getMinecraftRoot(), { recursive: true });
  await ensureLauncherProfiles();

  const installFlag = loader === "neoforge" ? "--install-client" : "--installClient";
  try {
    await execFileAsync(consoleJavaPath(javaPath), ["-jar", installerPath, installFlag, getMinecraftRoot()], {
      cwd: getMinecraftRoot(),
      windowsHide: true,
      timeout: 15 * 60 * 1000,
      maxBuffer: 20 * 1024 * 1024,
      signal
    });
  } catch (error) {
    if (signal?.aborted) {
      throw error;
    }
    throw new Error(tr(`${loader} client installer failed:\n${installerErrorDetails(error)}`, `Установщик ${loader} завершился с ошибкой:\n${installerErrorDetails(error)}`));
  }
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function matchesVersionToken(text: string, token: string): boolean {
  const clean = token.trim().toLowerCase();
  if (!clean) return false;
  const re = new RegExp(`(?:^|[^0-9.])${escapeRegExp(clean)}(?:$|[^0-9.])`, "i");
  return re.test(text);
}

function hasInstalledProfileLibraries(profile: PartialVersionJson): boolean {
  for (const library of profile.libraries ?? []) {
    if (!isAllowed(library.rules)) continue;
    const artifact = library.downloads?.artifact;
    if (artifact?.path && !artifact.url) {
      if (!pathExists(path.join(getLibrariesRoot(), normalizePath(artifact.path)))) {
        return false;
      }
    } else if (!artifact && !library.url && !library.natives && library.name && /^(net\.minecraftforge|net\.neoforged):/.test(library.name)) {
      if (!pathExists(path.join(getLibrariesRoot(), mavenPath(library.name)))) {
        return false;
      }
    }
  }
  return true;
}

function scoreInstalledProfile(
  loader: "forge" | "neoforge",
  gameVersion: string,
  loaderVersion: string,
  id: string,
  profile: PartialVersionJson
): number {
  const text = `${id} ${profile.inheritsFrom ?? ""}`.toLowerCase();
  const lowerLoaderVersion = loaderVersion.toLowerCase();
  const shortLoaderVersion = lowerLoaderVersion.includes("-")
    ? lowerLoaderVersion.split("-").slice(1).join("-")
    : lowerLoaderVersion;
  const strippedSuffix = shortLoaderVersion.endsWith(`-${gameVersion.toLowerCase()}`)
    ? shortLoaderVersion.slice(0, -gameVersion.length - 1)
    : "";

  if (loader === "forge") {
    if (!text.includes("forge") || text.includes("neoforge")) {
      return -1;
    }
  } else if (!text.includes("neoforge")) {
    return -1;
  }

  if (profile.inheritsFrom && profile.inheritsFrom !== gameVersion) {
    return -1;
  }

  const hasExactLoader = matchesVersionToken(id, lowerLoaderVersion)
    || matchesVersionToken(id, shortLoaderVersion)
    || (strippedSuffix ? matchesVersionToken(id, strippedSuffix) : false);
  if (!hasExactLoader) {
    return -1;
  }

  if (!hasInstalledProfileLibraries(profile)) {
    return -1;
  }

  let score = 0;
  if (matchesVersionToken(text, gameVersion)) score += 20;
  if (matchesVersionToken(id, lowerLoaderVersion)) score += 30;
  if (shortLoaderVersion && matchesVersionToken(id, shortLoaderVersion)) score += 15;
  if (profile.mainClass) score += 5;

  return score;
}

async function loadInstalledLoaderProfile(
  loader: "forge" | "neoforge",
  gameVersion: string,
  loaderVersion: string,
  vanillaVersion: VersionJson
): Promise<VersionJson> {
  await mkdir(getVersionsRoot(), { recursive: true });
  const entries = await readdir(getVersionsRoot(), { withFileTypes: true });
  let best: { id: string; profile: PartialVersionJson; score: number; mtimeMs: number } | null = null;

  for (const entry of entries) {
    if (!entry.isDirectory()) {
      continue;
    }

    const jsonPath = path.join(getVersionsRoot(), entry.name, `${entry.name}.json`);
    if (!pathExists(jsonPath)) {
      continue;
    }

    try {
      const profile = JSON.parse(await readFile(jsonPath, "utf8")) as PartialVersionJson;
      const id = profile.id ?? entry.name;
      const score = scoreInstalledProfile(loader, gameVersion, loaderVersion, id, profile);
      const fileStat = await stat(jsonPath);

      if (score >= 0 && (!best || score > best.score || (score === best.score && fileStat.mtimeMs > best.mtimeMs))) {
        best = { id, profile, score, mtimeMs: fileStat.mtimeMs };
      }
    } catch {
      continue;
    }
  }

  if (!best) {
    throw new Error(tr(`${loader} installed profile was not found after installer finished.`, `После установки ${loader} профиль версии не найден.`));
  }

  const parent = best.profile.inheritsFrom ? await getVersionJson(best.profile.inheritsFrom) : vanillaVersion;
  return mergeVersionProfile(parent, best.profile, best.id);
}

async function getForgeLoaderVersion(gameVersion: string, requested?: string, signal?: AbortSignal): Promise<string> {
  if (requested?.trim()) {
    const value = requested.trim();
    const prefixed = value.startsWith(`${gameVersion}-`) ? value : `${gameVersion}-${value}`;
    try {
      const metadata = await fetchText("https://maven.minecraftforge.net/net/minecraftforge/forge/maven-metadata.xml", signal);
      const versions = parseMavenVersions(metadata).filter((version) => version.startsWith(`${gameVersion}-`));
      const match = versions.find((v) => v === value || v === prefixed || v === `${prefixed}-${gameVersion}`)
        ?? versions.find((v) => v.startsWith(`${prefixed}-`));
      if (match) return match;
    } catch {
    }
    return prefixed;
  }

  const metadata = await fetchText("https://maven.minecraftforge.net/net/minecraftforge/forge/maven-metadata.xml", signal);
  const versions = parseMavenVersions(metadata).filter((version) => version.startsWith(`${gameVersion}-`));
  const latest = pickLatestLoaderVersion(versions);
  if (!latest) {
    throw new Error(tr(`No Forge loader found for Minecraft ${gameVersion}.`, `Загрузчик Forge для Minecraft ${gameVersion} не найден.`));
  }

  return latest;
}

async function applyForgeProfile(version: VersionJson, instance: LauncherInstance, javaPath: string, signal?: AbortSignal, onProgress?: (progress: LaunchProgress) => void): Promise<VersionJson> {
  const loaderVersion = await getForgeLoaderVersion(instance.gameVersion, instance.loaderVersion, signal);
  const short = loaderVersion.includes("-") ? loaderVersion.split("-").slice(1).join("-") : loaderVersion;
  const stripped = short.endsWith(`-${instance.gameVersion}`) ? short.slice(0, -instance.gameVersion.length - 1) : "";
  try {
    const existing = await loadInstalledLoaderProfile("forge", instance.gameVersion, loaderVersion, version);
    if (matchesVersionToken(existing.id, loaderVersion) || matchesVersionToken(existing.id, short) || (stripped && matchesVersionToken(existing.id, stripped))) {
      return existing;
    }
  } catch {
  }
  const installerUrl = `https://maven.minecraftforge.net/net/minecraftforge/forge/${loaderVersion}/forge-${loaderVersion}-installer.jar`;
  const installerPath = path.join(getMinecraftRoot(), "installers", `forge-${loaderVersion}-installer.jar`);

  try {
    await downloadFile(installerUrl, installerPath, undefined, signal, undefined, 15 * 60 * 1000);
  } catch (error) {
    if (error instanceof Error && /HTTP 404/.test(error.message)) {
      return applyLegacyForgeProfile(version, instance, loaderVersion, signal);
    }
    throw error;
  }
  onProgress?.({ phase: "loader", done: 0, total: 0 });
  await prepareClientJar(version, instance.gameVersion, signal);
  await runClientInstaller(javaPath, installerPath, "forge", signal);
  return loadInstalledLoaderProfile("forge", instance.gameVersion, loaderVersion, version);
}

async function applyLegacyForgeProfile(version: VersionJson, instance: LauncherInstance, loaderVersion: string, signal?: AbortSignal): Promise<VersionJson> {
  const profileId = `${instance.gameVersion}-forge-${loaderVersion}`;
  const builtJar = path.join(getVersionDir(profileId), `${profileId}.jar`);
  if (pathExists(builtJar)) {
    return { ...version, id: profileId, prebuiltClientJar: builtJar };
  }
  const zipUrl = `https://maven.minecraftforge.net/net/minecraftforge/forge/${loaderVersion}/forge-${loaderVersion}-client.zip`;
  const zipPath = path.join(getMinecraftRoot(), "installers", `forge-${loaderVersion}-client.zip`);
  try {
    await downloadFile(zipUrl, zipPath, undefined, signal, undefined, 15 * 60 * 1000);
  } catch (error) {
    if (error instanceof Error && /HTTP 404/.test(error.message)) {
      throw new Error(tr(`Forge ${loaderVersion} has no installer on record. Very old Forge versions cannot be installed automatically.`, `Для Forge ${loaderVersion} нет установщика. Очень старые версии Forge нельзя установить автоматически.`));
    }
    throw error;
  }
  const vanillaJar = path.join(getVersionDir(instance.gameVersion), `${instance.gameVersion}.jar`);
  await downloadFile(version.downloads.client.url, vanillaJar, version.downloads.client.sha1, signal, undefined, 10 * 60 * 1000);
  const workDir = path.join(getMinecraftRoot(), "installers", `legacy-${loaderVersion}`);
  const vanillaDir = path.join(workDir, "vanilla");
  const forgeDir = path.join(workDir, "forge");
  await rm(workDir, { recursive: true, force: true }).catch(() => undefined);
  await mkdir(vanillaDir, { recursive: true });
  await mkdir(forgeDir, { recursive: true });
  try {
    await extractZip(vanillaJar, vanillaDir);
    await extractZip(zipPath, forgeDir);
    await cp(forgeDir, vanillaDir, { recursive: true });
    await rm(path.join(vanillaDir, "META-INF"), { recursive: true, force: true });
    const members = await readdir(vanillaDir);
    const profileDir = getVersionDir(profileId);
    await mkdir(profileDir, { recursive: true });
    const zipStage = path.join(profileDir, `${profileId}.jar.tmp.zip`);
    await createZipFromDir(vanillaDir, zipStage, { entries: members });
    await rm(path.join(profileDir, `${profileId}.jar`), { force: true }).catch(() => undefined);
    await rename(zipStage, builtJar);
  } finally {
    await rm(workDir, { recursive: true, force: true }).catch(() => undefined);
  }
  return { ...version, id: profileId, prebuiltClientJar: builtJar };
}

function neoForgePrefixForGameVersion(gameVersion: string): string | null {
  if (gameVersion === "1.20.1") {
    return null;
  }

  const legacy = /^1\.(\d+)(?:\.(\d+))?$/.exec(gameVersion);

  if (legacy) {
    return `${legacy[1]}.${legacy[2] ?? "0"}.`;
  }

  const modern = /^(\d+)\.(\d+)(?:\.\d+)?$/.exec(gameVersion.trim());

  if (modern) {
    return `${modern[1]}.${modern[2]}.`;
  }

  return null;
}

async function getNeoForgeLoaderVersion(gameVersion: string, requested?: string, signal?: AbortSignal): Promise<string> {
  if (requested?.trim()) {
    return requested.trim();
  }

  const prefix = neoForgePrefixForGameVersion(gameVersion);
  if (!prefix) {
    throw new Error(tr(`NeoForge version mapping is unknown for Minecraft ${gameVersion}.`, `Неизвестно, какая версия NeoForge подходит для Minecraft ${gameVersion}.`));
  }

  const metadata = await fetchText("https://maven.neoforged.net/releases/net/neoforged/neoforge/maven-metadata.xml", signal);
  const versions = parseMavenVersions(metadata).filter((version) => version.startsWith(prefix));
  const latest = pickLatestLoaderVersion(versions);
  if (!latest) {
    throw new Error(tr(`No NeoForge loader found for Minecraft ${gameVersion}.`, `Загрузчик NeoForge для Minecraft ${gameVersion} не найден.`));
  }

  return latest;
}

async function applyNeoForgeProfile(version: VersionJson, instance: LauncherInstance, javaPath: string, signal?: AbortSignal, onProgress?: (progress: LaunchProgress) => void): Promise<VersionJson> {
  const loaderVersion = await getNeoForgeLoaderVersion(instance.gameVersion, instance.loaderVersion, signal);
  try {
    const existing = await loadInstalledLoaderProfile("neoforge", instance.gameVersion, loaderVersion, version);
    if (matchesVersionToken(existing.id, loaderVersion)) {
      return existing;
    }
  } catch {
  }
  const installerUrl = `https://maven.neoforged.net/releases/net/neoforged/neoforge/${loaderVersion}/neoforge-${loaderVersion}-installer.jar`;
  const installerPath = path.join(getMinecraftRoot(), "installers", `neoforge-${loaderVersion}-installer.jar`);

  await downloadFile(installerUrl, installerPath, undefined, signal, undefined, 15 * 60 * 1000);
  onProgress?.({ phase: "loader", done: 0, total: 0 });
  await prepareClientJar(version, instance.gameVersion, signal);
  await runClientInstaller(javaPath, installerPath, "neoforge", signal);
  return loadInstalledLoaderProfile("neoforge", instance.gameVersion, loaderVersion, version);
}

async function applyLoaderProfile(version: VersionJson, instance: LauncherInstance, javaPath: string, signal?: AbortSignal, onProgress?: (progress: LaunchProgress) => void): Promise<VersionJson> {
  switch (instance.loader) {
    case "vanilla":
      return version;
    case "fabric":
      return applyFabricProfile(version, instance, signal);
    case "quilt":
      return applyQuiltProfile(version, instance, signal);
    case "forge":
      return applyForgeProfile(version, instance, javaPath, signal, onProgress);
    case "neoforge":
      return applyNeoForgeProfile(version, instance, javaPath, signal, onProgress);
    default:
      return version;
  }
}

async function placeLegacyAssets(assetIndex: AssetIndex, objectsDir: string, targetDir: string): Promise<void> {
  await mapLimit(Object.entries(assetIndex.objects), 8, async ([name, asset]) => {
    const target = path.join(targetDir, ...name.split("/"));
    try {
      const existing = await stat(target);
      if (existing.size === asset.size) return;
    } catch {
    }
    await mkdir(path.dirname(target), { recursive: true });
    await copyFile(path.join(objectsDir, asset.hash.slice(0, 2), asset.hash), target);
  });
}

async function prepareAssets(version: VersionJson, instanceDir: string, signal?: AbortSignal, onProgress?: (progress: LaunchProgress) => void, concurrency = 12): Promise<string> {
  const indexesDir = path.join(getAssetsRoot(), "indexes");
  const objectsDir = path.join(getAssetsRoot(), "objects");
  const indexPath = path.join(indexesDir, `${version.assetIndex.id}.json`);
  const assetIndex = await downloadJson<AssetIndex>(version.assetIndex.url, indexPath, version.assetIndex.sha1, signal, isAssetIndexLike);
  const entries = [...new Map(Object.values(assetIndex.objects).map((asset) => [asset.hash, asset])).values()];
  let done = 0;

  await mapLimit(entries, Math.min(16, Math.max(1, concurrency)), async (asset) => {
    signal?.throwIfAborted();
    const prefix = asset.hash.slice(0, 2);
    const assetPath = path.join(objectsDir, prefix, asset.hash);
    const url = `${assetObjectRoot}/${prefix}/${asset.hash}`;
    await downloadFile(url, assetPath, asset.hash, signal);
    done += 1;
    onProgress?.({ phase: "assets", done, total: entries.length });
  });

  if (assetIndex.map_to_resources) {
    const resourcesDir = path.join(instanceDir, "resources");
    await placeLegacyAssets(assetIndex, objectsDir, resourcesDir);
    return resourcesDir;
  }
  if (assetIndex.virtual) {
    const virtualDir = path.join(getAssetsRoot(), "virtual", version.assetIndex.id);
    await placeLegacyAssets(assetIndex, objectsDir, virtualDir);
    return virtualDir;
  }
  return getAssetsRoot();
}

function isQuickPlaySupported(gameVersion: string, version: VersionJson): boolean {
  const raw = JSON.stringify(version.arguments?.game ?? []);
  if (raw.includes("quickPlay")) return true;
  const m = /^1\.(\d+)/.exec(gameVersion);
  if (m && Number(m[1]) >= 20) return true;
  if (/^\d{2}\.\d+/.test(gameVersion)) return true;
  return false;
}

function appendQuickPlayArgs(gameArgs: string[], gameVersion: string, version: VersionJson, quickPlay?: QuickPlayTarget): void {
  if (!quickPlay || !quickPlay.value.trim()) return;
  const val = quickPlay.value.trim();
  if (quickPlay.kind === "singleplayer") {
    if (isQuickPlaySupported(gameVersion, version)) {
      gameArgs.push("--quickPlaySingleplayer", val);
    }
    return;
  }
  if (isQuickPlaySupported(gameVersion, version)) {
    gameArgs.push("--quickPlayMultiplayer", val);
  } else {
    const bracketed = val.match(/^\[([^\]]+)\](?::(\d+))?$/);
    const colonCount = (val.match(/:/g) ?? []).length;
    let host = val;
    let port = 25565;
    if (bracketed) {
      host = bracketed[1];
      if (bracketed[2]) port = Number(bracketed[2]);
    } else if (colonCount === 1) {
      const lastColon = val.lastIndexOf(":");
      const parsed = Number(val.slice(lastColon + 1));
      if (lastColon > 0 && Number.isInteger(parsed) && parsed > 0 && parsed <= 65535) {
        host = val.slice(0, lastColon);
        port = parsed;
      }
    }
    if (!Number.isInteger(port) || port <= 0 || port > 65535) port = 25565;
    gameArgs.push("--server", host, "--port", String(port));
  }
}

function buildLaunchArgs(
  version: VersionJson,
  instance: LauncherInstance,
  account: AccountState,
  javaMemory: { memoryMb: number; extraJvmArgs: string[] },
  paths: {
    classpath: string;
    nativesDir: string;
    gameAssets: string;
    launchDirectory: string;
  },
  quickPlay?: QuickPlayTarget
): string[] {
  const playerName = getPlayerName(account);
  const uuid = getPlayerUuid(account, playerName);
  const accessToken = getAccessToken(account);
  const offline = account.status === "offline";
  const gameDirArg = process.platform === "win32" && hasNonAscii(paths.launchDirectory) ? "." : paths.launchDirectory;
  const variables: Record<string, string> = {
    auth_player_name: playerName,
    version_name: version.id,
    game_directory: gameDirArg,
    assets_root: getAssetsRoot(),
    assets_index_name: version.assetIndex.id || version.assets || version.id,
    auth_uuid: uuid,
    auth_access_token: accessToken,
    clientid: offline ? "" : "lynapp",
    auth_xuid: offline ? "" : account.xboxUhs ?? "0",
    user_type: offline ? "legacy" : "msa",
    version_type: version.type,
    natives_directory: paths.nativesDir,
    launcher_name: "lynapp",
        launcher_version: "1.1.0-beta.10",
    classpath: paths.classpath,
    classpath_separator: path.delimiter,
    library_directory: getLibrariesRoot(),
    user_properties: "{}",
    game_assets: paths.gameAssets,
    auth_session: offline ? accessToken : `token:${accessToken}:${uuid}`
  };
  const jvmArgs = version.arguments?.jvm?.length ? collectArguments(version.arguments.jvm, variables) : [];
  if (!jvmArgs.includes("-cp") && !jvmArgs.includes("-classpath")) {
    jvmArgs.unshift(...["-Djava.library.path=${natives_directory}", "-cp", "${classpath}"].map((item) => replaceVariables(item, variables)));
  }
  const modernGameArgs = version.arguments?.game?.length ? collectArguments(version.arguments.game, variables) : [];
  const legacyGameArgs = (version.minecraftArguments ?? "").split(" ").filter(Boolean).map((item) => replaceVariables(item, variables));
  const gameArgs = modernGameArgs.includes("--username") || !legacyGameArgs.length
    ? modernGameArgs
    : [...legacyGameArgs, ...modernGameArgs];

  appendQuickPlayArgs(gameArgs, instance.gameVersion, version, quickPlay);

  return [`-Xms${javaMemory.memoryMb}M`, `-Xmx${javaMemory.memoryMb}M`, ...javaMemory.extraJvmArgs, ...jvmArgs, version.mainClass, ...gameArgs];
}

function getInjectorRoot(): string {
  return path.join(getMinecraftRoot(), "authlib-injector");
}

async function ensureAuthlibInjector(signal?: AbortSignal): Promise<string> {
  const dir = getInjectorRoot();
  await mkdir(dir, { recursive: true });
  const jarPath = path.join(dir, "authlib-injector.jar");
  if (pathExists(jarPath)) {
    const info = await stat(jarPath).catch(() => null);
    if (info?.isFile() && info.size > 0) {
      return jarPath;
    }
  }
  const response = await fetch("https://api.github.com/repos/yushijinhun/authlib-injector/releases/latest", {
    signal,
    headers: { "user-agent": "lynapp/1.1.0-beta.10", accept: "application/vnd.github+json" }
  });
  if (!response.ok) {
    throw new Error(tr(`authlib-injector release lookup failed (HTTP ${response.status})`, `Не удалось найти выпуск authlib-injector (HTTP ${response.status})`));
  }
  const body = (await response.json()) as { assets?: Array<{ name?: string; browser_download_url?: string }> };
  const asset = (body.assets ?? []).find((item) => item.browser_download_url && /\.jar$/i.test(item.name ?? ""));
  if (!asset?.browser_download_url) {
    throw new Error(tr("authlib-injector jar was not found in the latest release", "В последнем выпуске authlib-injector нет jar-файла"));
  }
  await downloadFile(asset.browser_download_url, jarPath, undefined, signal);
  return jarPath;
}

async function isElyAuthAvailable(signal?: AbortSignal): Promise<boolean> {
  const timeout = AbortSignal.timeout(7000);
  const combined = signal ? AbortSignal.any([signal, timeout]) : timeout;
  const headers = { "user-agent": "lynapp/1.1.0-beta.10" };
  try {
    const root = await fetch("https://ely.by/", { signal: combined, headers });
    if (!root.ok) return false;
    const location = root.headers.get("x-authlib-injector-api-location");
    if (!location) return true;
    const api = await fetch(new URL(location, "https://ely.by/").toString(), { signal: combined, headers });
    return api.ok;
  } catch (error) {
    if (signal?.aborted) throw error;
    return false;
  }
}

export class MinecraftService {
  
  async getRequiredJavaMajor(gameVersion: string): Promise<number> {
    try {
      const version = await getVersionJson(gameVersion);
      const major = version.javaVersion?.majorVersion;
      if (typeof major === "number" && Number.isFinite(major) && major >= 8 && major <= 30) {
        return Math.floor(major);
      }
    } catch {
    }
    return fallbackJavaMajor(gameVersion);
  }

  async listGameVersions(): Promise<GameVersionInfo[]> {
    const manifest = await getManifest();
    const kinds: Record<string, GameVersionType> = { release: "release", snapshot: "snapshot", old_beta: "beta", old_alpha: "alpha" };
    return manifest.versions
      .filter((item) => kinds[item.type])
      .map((item) => ({ id: item.id, type: kinds[item.type] }));
  }

  async listReleaseVersions(): Promise<string[]> {
    const manifest = await getManifest();
    return manifest.versions.filter((item) => item.type === "release").map((item) => item.id);
  }

  async assertVersionExists(gameVersion: string): Promise<void> {
    const manifest = await getManifest();

    if (!manifest.versions.some((item) => item.id === gameVersion)) {
      throw new Error(tr(`Minecraft version "${gameVersion}" does not exist. Pick one from the list.`, `Версии Minecraft «${gameVersion}» не существует. Выберите версию из списка.`));
    }
  }

  async getLoaderSupport(): Promise<LoaderSupportMap> {
    return getLoaderSupportMap();
  }

  async listLoaderVersions(loader: ModLoader, gameVersion: string): Promise<string[]> {
    switch (loader) {
      case "fabric":
        return getCachedLoaderVersions(`fabric:${gameVersion}`, () => listFabricLoaderVersions(gameVersion));
      case "quilt":
        return getCachedLoaderVersions(`quilt:${gameVersion}`, () => listQuiltLoaderVersions(gameVersion));
      case "forge":
        return getCachedLoaderVersions(`forge:${gameVersion}`, () => listForgeLoaderVersions(gameVersion));
      case "neoforge":
        return getCachedLoaderVersions(`neoforge:${gameVersion}`, () => listNeoForgeLoaderVersions(gameVersion));
      default:
        return [];
    }
  }

  async assertLoaderCompatible(loader: ModLoader, gameVersion: string): Promise<void> {
    if (loader === "vanilla") return;
    const support = await getLoaderSupportMap();

    if (!support[loader]?.includes(gameVersion)) {
      throw new Error(tr(`Loader "${loader}" does not support Minecraft ${gameVersion}. Pick a compatible combination.`, `Загрузчик «${loader}» не поддерживает Minecraft ${gameVersion}. Выберите совместимое сочетание.`));
    }

    const versions = await this.listLoaderVersions(loader, gameVersion);
    if (!versions.length) {
      throw new Error(tr(`No ${loader} releases for Minecraft ${gameVersion} yet. Try another loader or version.`, `Для Minecraft ${gameVersion} пока нет выпусков ${loader}. Выберите другой загрузчик или версию.`));
    }
  }

  async prepareLaunch(
    instance: LauncherInstance,
    account: AccountState,
  javaMemory: { memoryMb: number; extraJvmArgs: string[] },
    javaPath: string,
    signal?: AbortSignal,
    onProgress?: (progress: LaunchProgress) => void,
    concurrency = 12,
    quickPlay?: QuickPlayTarget
  ): Promise<PreparedMinecraftLaunch> {
    await mkdir(instance.directory, { recursive: true });
    const launchDirectory = await resolveLaunchInstanceDir(instance.id, instance.directory);

    const vanillaVersion = await getVersionJson(instance.gameVersion, signal);
    const version = await applyLoaderProfile(vanillaVersion, instance, javaPath, signal, onProgress);
    const nativesDir = getNativesRoot(instance.id, version.id);
    await mkdir(nativesDir, { recursive: true });
    const clientJar = version.prebuiltClientJar ?? await prepareClientJar(vanillaVersion, version.id, signal);
    const libraryClasspath = await prepareLibraries(version, nativesDir, signal, onProgress);
    const gameAssets = await prepareAssets(version, launchDirectory, signal, onProgress, concurrency);

    const classpath = [...new Set([...libraryClasspath, clientJar])].join(path.delimiter);
    let effectiveQuickPlay = quickPlay;
    const warnings: string[] = [];
    if (
      process.platform === "win32" &&
      quickPlay?.kind === "singleplayer" &&
      hasNonAscii(quickPlay.value)
    ) {
      const acp = await getWindowsAcp();
      if (!canPassViaWindowsAcp(quickPlay.value, acp)) {
        effectiveQuickPlay = undefined;
        warnings.push(
          tr(
            "Quick Play skipped because the Windows system codepage cannot pass a non-ASCII world name to Java; open the world from the in-game menu",
            "Быстрый вход пропущен: системная кодировка Windows не передаёт нелатинское имя мира в Java — выберите мир в меню игры"
          )
        );
      }
    }
    const args = buildLaunchArgs(version, instance, account, javaMemory, {
      classpath,
      nativesDir,
      gameAssets,
      launchDirectory
    }, effectiveQuickPlay);
    if (account.kind === "ely") {
      if (await isElyAuthAvailable(signal)) {
        const injector = await ensureAuthlibInjector(signal);
        args.unshift(`-javaagent:${injector}=ely.by`);
      } else {
        warnings.push(tr("Ely.by is unavailable, the game runs with your nickname but without the Ely.by skin and login on Ely.by servers", "Ely.by недоступен, игра запущена с вашим ником, но без скина Ely.by и входа на серверы с авторизацией Ely.by"));
      }
    }
    const warning = warnings.length ? warnings.join("; ") : undefined;
    const logPath = path.join(instance.directory, ".launcher", "logs", "latest.log");
    await mkdir(path.dirname(logPath), { recursive: true });

    return {
      mainClass: version.mainClass,
      args,
      classpath,
      nativesDir,
      launchDirectory,
      logPath,
      warning
    };
  }
}
