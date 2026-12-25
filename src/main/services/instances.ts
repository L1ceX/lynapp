import { randomUUID } from "node:crypto";
import { closeSync, existsSync, openSync } from "node:fs";
import { cp, lstat, mkdir, open, readFile, realpath, readdir, rename, rm, rmdir, stat, writeFile } from "node:fs/promises";
import { execFile, spawn } from "node:child_process";
import os from "node:os";
import { promisify } from "node:util";
import path from "node:path";
import type { CreateInstancePayload, UpdateInstancePayload } from "@shared/ipc";
import type { AccountState, LaunchResult, LauncherInstance, QuickPlayTarget } from "@shared/types";
import { getInstancesRoot, getLauncherRoot } from "../paths";
import { JsonStore, getActiveAccount, getMaxAllocatableMemoryMb, type LauncherData } from "../store";
import type { AuthService } from "./auth";
import { JavaService } from "./java";
import { MinecraftService } from "./minecraft";
import { tr } from "../i18n";

function sanitizeFilePart(value: string): string {
  return value
    .replace(/[<>:"/\\|?*\x00-\x1F]/g, "-")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 64) || "Instance";
}

const RESERVED_WIN_NAMES = new Set([
  "CON", "PRN", "AUX", "NUL",
  "COM1", "COM2", "COM3", "COM4", "COM5", "COM6", "COM7", "COM8", "COM9",
  "LPT1", "LPT2", "LPT3", "LPT4", "LPT5", "LPT6", "LPT7", "LPT8", "LPT9"
]);

function sanitizeFolderName(value: string): string {
  let clean = value
    .replace(/[<>:"/\\|?*\x00-\x1F]/g, " ")
    .replace(/\s+/g, " ")
    .replace(/^[ .]+|[ .]+$/g, "")
    .slice(0, 64)
    .replace(/[ .]+$/g, "");
  if (!clean) return "Instance";
  if (RESERVED_WIN_NAMES.has(clean.toUpperCase())) clean += "_";
  return clean;
}

function sameFsPath(a: string, b: string): boolean {
  return process.platform === "win32" ? a.toLowerCase() === b.toLowerCase() : a === b;
}

function pickInstanceDirectory(name: string, ignoreExisting?: string, reservedDirs: string[] = []): string {
  const root = getInstancesRoot();
  const base = sanitizeFolderName(name);
  const isFree = (candidate: string): boolean => {
    if (ignoreExisting && sameFsPath(candidate, ignoreExisting)) return true;
    if (existsSync(candidate)) return false;
    return !reservedDirs.some((r) => sameFsPath(r, candidate));
  };
  let directory = path.join(root, base);
  if (isFree(directory)) {
    return directory;
  }
  for (let n = 1; n < 1000; n += 1) {
    directory = path.join(root, `${base} (${n})`);
    if (isFree(directory)) {
      return directory;
    }
  }
  return path.join(root, `${base} (${randomUUID().slice(0, 6)})`);
}

async function removeInstanceLink(id: string): Promise<void> {
  const safeId = id.replace(/[^\w.-]/g, "_") || "instance";
  const linkPath = path.join(getLauncherRoot(), "minecraft", "instance-links", safeId);
  try {
    const st = await lstat(linkPath);
    if (st.isSymbolicLink()) {
      await rmdir(linkPath);
    }
  } catch {
  }
}

const COPY_SKIP = new Set(["logs", "crash-reports", path.join(".launcher", "logs"), path.join(".launcher", "natives"), path.join(".launcher", "instance.json")]);

function parseJvmFlags(input: string | undefined): string[] {
  if (!input?.trim()) {
    return [];
  }
  const args: string[] = [];
  let current = "";
  let inQuotes = false;
  let hasToken = false;
  for (let i = 0; i < input.length; i += 1) {
    const ch = input[i];
    if (ch === "\"") {
      inQuotes = !inQuotes;
      hasToken = true;
      continue;
    }
    if (!inQuotes && /\s/.test(ch)) {
      if (hasToken && current) {
        args.push(current);
      }
      current = "";
      hasToken = false;
      continue;
    }
    current += ch;
    hasToken = true;
  }
  if (hasToken && current) {
    args.push(current);
  }
  return args;
}

async function readNewestCrash(instanceDir: string, logMtimeMs = 0): Promise<{ file: string; description: string; text: string } | null> {
  let entries: Array<{ name: string; mtime: number }> = [];
  try {
    const dir = path.join(instanceDir, "crash-reports");
    const names = await readdir(dir);
    for (const name of names) {
      if (!/^crash-.*\.(txt|log)$/i.test(name)) continue;
      try {
        const st = await stat(path.join(dir, name));
        entries.push({ name, mtime: st.mtimeMs });
      } catch {
      }
    }
  } catch {
    return null;
  }
  if (!entries.length) return null;
  entries.sort((a, b) => b.mtime - a.mtime);
  const newest = entries[0];
  if (logMtimeMs > 0 && newest.mtime + 60000 < logMtimeMs) return null;
  try {
    const text = await readFile(path.join(instanceDir, "crash-reports", newest.name), "utf8");
    const head = text.slice(0, 20000);
    const desc = head.match(/^Description:\s*(.+)$/im)?.[1]?.trim() ?? "";
    const exc = head.match(/^([a-zA-Z0-9_.$]+(?:Exception|Error)(?::\s*(.+))?)$/im);
    const mixin = head.match(/Callback method \S+ in \S+?:(\S+) from mod (\S+) failed injection/i);
    const sinytra = /sinytra connector is present/i.test(head);
    const parts = [
      mixin ? `Mod '${mixin[2]}' mixin crash (${mixin[1]})` : desc,
      mixin ? "Remove or update the mod, or drop Sinytra Connector test" : exc?.[0]?.trim(),
      !mixin && sinytra ? "Sinytra Connector is present, verify it is not the cause" : ""
    ].filter(Boolean);
    return { file: newest.name, description: parts.slice(0, 2).join(" / ").slice(0, 220) || "Crash report saved", text: text.slice(0, 120000) };
  } catch {
    return null;
  }
}

function redactSessionTokens(text: string): string {
  return text.replace(/token:[A-Za-z0-9._-]{16,}(?::[0-9A-Fa-f-]{32,36})?/g, "token:<redacted>");
}

function redactLaunchArgs(args: string[]): string[] {
  const secretKeys = new Set(["--accessToken", "--clientId", "--xuid", "--uuid", "--session"]);
  const accessToken = args[args.indexOf("--accessToken") + 1] ?? "";
  const token = args.includes("--accessToken") && accessToken.length >= 16 ? accessToken : null;
  return args.map((arg, index) => (secretKeys.has(args[index - 1]) || arg.startsWith("token:") || (token && arg.includes(token)) ? "<redacted>" : arg));
}

async function writeInstanceManifest(instance: LauncherInstance): Promise<void> {
  const launcherDir = path.join(instance.directory, ".launcher");
  await mkdir(launcherDir, { recursive: true });
  await writeFile(path.join(launcherDir, "instance.json"), JSON.stringify(instance, null, 2), "utf8");
}

const execFileAsync = promisify(execFile);

async function killProcessTree(pid: number): Promise<void> {
  if (process.platform === "win32") {
    await new Promise<void>((resolve) => {
      execFile("taskkill", ["/PID", String(pid), "/T", "/F"], { windowsHide: true }, () => resolve());
    });
    try {
      process.kill(pid);
    } catch {
    }
    return;
  }

  try {
    process.kill(-pid, "SIGTERM");
  } catch {
    try {
      process.kill(pid, "SIGTERM");
    } catch {
      return;
    }
  }
  await new Promise((resolve) => setTimeout(resolve, 150));
  try {
    process.kill(-pid, "SIGKILL");
  } catch {
    try {
      process.kill(pid, "SIGKILL");
    } catch {
    }
  }
}

async function isJavaProcessAlive(pid: number): Promise<boolean> {
  let accessDenied = false;
  try {
    process.kill(pid, 0);
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code !== "EPERM") {
      return false;
    }
    accessDenied = true;
  }
  if (process.platform !== "win32") {
    if (process.platform === "linux") {
      try {
        const comm = (await readFile(`/proc/${pid}/comm`, "utf8")).trim().toLowerCase();
        if (comm) return /java/.test(comm);
      } catch {
      }
    }
    return true;
  }
  try {
    const { stdout } = await execFileAsync("tasklist", ["/FI", `PID eq ${pid}`, "/NH", "/FO", "CSV"], { windowsHide: true, timeout: 5000 });
    const image = (stdout.split(",")[0] ?? "").replace(/"/g, "").trim().toLowerCase();
    return image === "java.exe" || image === "javaw.exe";
  } catch {
    return !accessDenied;
  }
}

export class InstanceService {
  constructor(
    private readonly store: JsonStore,
    private readonly java: JavaService,
    private readonly minecraft: MinecraftService,
    private readonly auth?: AuthService
  ) {}

  private readonly launchAborts = new Map<string, AbortController>();
  private readonly managedPids = new Set<number>();

  onGameExit?: (id: string) => void;

  async list(): Promise<LauncherInstance[]> {
    const data = await this.store.getData();
    return data.instances;
  }

  async create(payload: CreateInstancePayload): Promise<LauncherInstance> {
    const gameVersion = payload.gameVersion?.trim() || "1.21.1";
    const loader = payload.loader || "vanilla";
    await this.minecraft.assertVersionExists(gameVersion);
    await this.minecraft.assertLoaderCompatible(loader, gameVersion);
    const now = new Date().toISOString();
    const id = randomUUID();
    const existing = await this.store.getData();
    const name = sanitizeFilePart(payload.name || `${payload.loader} ${gameVersion}`);
    const directory = pickInstanceDirectory(name, undefined, existing.instances.map((item) => item.directory));

    const instance: LauncherInstance = {
      id,
      name,
      gameVersion,
      loader: payload.loader || "vanilla",
      loaderVersion: payload.loaderVersion?.trim() || undefined,
      directory,
      icon: payload.loader === "vanilla" ? "grass" : "anvil",
      createdAt: now,
      updatedAt: now,
      mods: []
    };

    await mkdir(path.join(directory, "mods"), { recursive: true });
    await mkdir(path.join(directory, "resourcepacks"), { recursive: true });
    await mkdir(path.join(directory, "shaderpacks"), { recursive: true });
    await mkdir(path.join(directory, "datapacks"), { recursive: true });
    await mkdir(path.join(directory, "modpacks"), { recursive: true });
    await mkdir(path.join(directory, "config"), { recursive: true });
    await mkdir(path.join(directory, "saves"), { recursive: true });
    await writeInstanceManifest(instance);

    return this.store.update((data) => {
      data.instances.unshift(instance);
      data.activeInstanceId = instance.id;
      return instance;
    });
  }

  async duplicate(id: string): Promise<LauncherInstance> {
    const data = await this.store.getData();
    const source = data.instances.find((item) => item.id === id);
    if (!source) {
      throw new Error(tr("Instance not found", "Инстанция не найдена"));
    }
    if (this.launchAborts.has(id)) {
      throw new Error(tr(`${source.name} is launching. Cancel launch before copying.`, `${source.name} запускается. Отмените запуск перед копированием.`));
    }
    const pid = data.runningProcesses[id];
    if (pid !== undefined && (await isJavaProcessAlive(pid))) {
      throw new Error(tr(`${source.name} is running. Stop it before copying.`, `${source.name} запущена. Остановите её перед копированием.`));
    }
    if (!existsSync(source.directory)) {
      throw new Error(tr("The instance folder is missing", "Папка инстанции не найдена"));
    }

    const names = new Set(data.instances.map((item) => item.name.toLowerCase()));
    const suffix = tr("copy", "копия");
    const baseName = source.name.replace(/(?:\s*\((?:copy|копия)(?:\s+\d+)?\))+\s*$/i, "").trim() || source.name;
    let name = sanitizeFilePart(`${baseName} (${suffix})`);
    for (let n = 2; n < 100 && names.has(name.toLowerCase()); n += 1) {
      name = sanitizeFilePart(`${baseName} (${suffix} ${n})`);
    }

    const newId = randomUUID();
    const directory = pickInstanceDirectory(name, undefined, data.instances.map((item) => item.directory));
    try {
      await cp(source.directory, directory, {
        recursive: true,
        errorOnExist: true,
        force: false,
        preserveTimestamps: true,
        filter: (src) => {
          const rel = path.relative(source.directory, src);
          return !COPY_SKIP.has(rel) && path.basename(src) !== "session.lock";
        }
      });
    } catch (error) {
      await rm(directory, { recursive: true, force: true, maxRetries: 5, retryDelay: 150 }).catch(() => undefined);
      const reason = error instanceof Error ? error.message : String(error);
      throw new Error(tr(`Could not copy the instance: ${reason}`, `Не удалось скопировать инстанцию: ${reason}`));
    }

    const now = new Date().toISOString();
    const copy: LauncherInstance = {
      ...source,
      id: newId,
      name,
      directory,
      createdAt: now,
      updatedAt: now,
      mods: source.mods.map((mod) => ({ ...mod }))
    };
    await writeInstanceManifest(copy);

    return this.store.update((current) => {
      const index = current.instances.findIndex((item) => item.id === id);
      current.instances.splice(index >= 0 ? index + 1 : 0, 0, copy);
      current.activeInstanceId = copy.id;
      return copy;
    });
  }

  async updateInstance(payload: UpdateInstancePayload): Promise<LauncherInstance> {
    const data = await this.store.getData();
    const current = data.instances.find((item) => item.id === payload.id);
    if (!current) {
      throw new Error(tr("Instance not found", "Инстанция не найдена"));
    }
    if (this.launchAborts.has(payload.id)) {
      throw new Error(tr(`${current.name} is launching. Wait or cancel launch first.`, `${current.name} сейчас запускается. Дождитесь или отмените запуск.`));
    }
    const nextGameVersion = payload.patch.gameVersion !== undefined
      ? payload.patch.gameVersion.trim() || "1.21.1"
      : current.gameVersion;
    const nextLoader = payload.patch.loader ?? current.loader;
    const versionChanged = nextGameVersion !== current.gameVersion;
    const loaderKindChanged = nextLoader !== current.loader;
    const loaderChanged = loaderKindChanged
      || (payload.patch.loaderVersion ?? current.loaderVersion) !== current.loaderVersion;
    if (payload.patch.gameVersion !== undefined) {
      payload.patch.gameVersion = nextGameVersion;
    }
    if ((versionChanged || loaderKindChanged) && payload.patch.loaderVersion === undefined) {
      payload.patch.loaderVersion = "";
    }
    if (versionChanged || loaderChanged) {
      await this.minecraft.assertVersionExists(nextGameVersion);
      await this.minecraft.assertLoaderCompatible(nextLoader, nextGameVersion);
    }

    let renamedDirectory: string | undefined;
    if (payload.patch.name !== undefined) {
      const nextName = sanitizeFilePart(payload.patch.name);
      const pid = data.runningProcesses[payload.id];
      const running = pid !== undefined && (await isJavaProcessAlive(pid));
      if (nextName !== current.name && !running && existsSync(current.directory)) {
        const root = await realpath(getInstancesRoot()).catch(() => path.resolve(getInstancesRoot()));
        const resolvedCur = await realpath(current.directory).catch(() => path.resolve(current.directory));
        const normRoot = process.platform === "win32" ? root.toLowerCase() : root;
        const normCur = process.platform === "win32" ? resolvedCur.toLowerCase() : resolvedCur;
        if (normCur !== normRoot && normCur.startsWith(normRoot + path.sep)) {
          const reservedDirs = data.instances.filter((item) => item.id !== payload.id).map((item) => item.directory);
          const targetDir = pickInstanceDirectory(nextName, current.directory, reservedDirs);
          if (targetDir !== current.directory) {
            try {
              if (sameFsPath(targetDir, current.directory)) {
                const tmpDir = path.join(path.dirname(current.directory), `.renaming-${randomUUID().slice(0, 8)}`);
                await rename(current.directory, tmpDir);
                try {
                  await rename(tmpDir, targetDir);
                } catch (err) {
                  await rename(tmpDir, current.directory).catch(() => undefined);
                  throw err;
                }
              } else {
                await rename(current.directory, targetDir);
              }
              await removeInstanceLink(current.id);
              renamedDirectory = targetDir;
            } catch {
            }
          }
        }
      }
    }

    const updated = await this.store.update((data) => {
      const instance = data.instances.find((item) => item.id === payload.id);
      if (!instance) {
        throw new Error(tr("Instance not found", "Инстанция не найдена"));
      }

      const patch = payload.patch;
      if (patch.name !== undefined) instance.name = patch.name;
      if (renamedDirectory) instance.directory = renamedDirectory;
      if (patch.gameVersion !== undefined) instance.gameVersion = patch.gameVersion;
      if (patch.loader !== undefined) instance.loader = patch.loader;
      if (patch.loaderVersion !== undefined) instance.loaderVersion = patch.loaderVersion;
      if ("javaPath" in patch) instance.javaPath = patch.javaPath;
      if ("maxMemoryMb" in patch) instance.maxMemoryMb = patch.maxMemoryMb;
      if ("extraJvmArgs" in patch) instance.extraJvmArgs = patch.extraJvmArgs;
      instance.name = sanitizeFilePart(instance.name);
      instance.loaderVersion = instance.loader === "vanilla" ? undefined : (instance.loaderVersion?.trim() || undefined);
      instance.updatedAt = new Date().toISOString();
      return instance;
    });

    await writeInstanceManifest(updated);
    return updated;
  }

  async remove(id: string): Promise<boolean> {
    const data = await this.store.getData();
    const target = data.instances.find((item) => item.id === id);
    if (!target) {
      return false;
    }

    if (this.launchAborts.has(id)) {
      throw new Error(tr(`${target.name} is launching. Cancel launch before deleting.`, `${target.name} сейчас запускается. Сначала отмените запуск.`));
    }
    const pid = data.runningProcesses[id];
    if (pid !== undefined && (await isJavaProcessAlive(pid))) {
      throw new Error(tr(`${target.name} is running. Stop it before deleting.`, `${target.name} запущена. Остановите её перед удалением.`));
    }

    const directory = target.directory;
    const root = await realpath(getInstancesRoot()).catch(() => path.resolve(getInstancesRoot()));
    const resolvedDir = await realpath(directory).catch(() => path.resolve(directory));
    const normRoot = process.platform === "win32" ? root.toLowerCase() : root;
    const normDir = process.platform === "win32" ? resolvedDir.toLowerCase() : resolvedDir;
    if (normDir === normRoot || !normDir.startsWith(normRoot + path.sep)) {
      throw new Error(tr("Refusing to delete a folder outside the instances directory", "Удаление отменено: папка находится вне каталога инстанций"));
    }
    await rm(directory, { recursive: true, force: true, maxRetries: 5, retryDelay: 150 });

    const safeId = id.replace(/[^\w.-]/g, "_") || "instance";
    const linkPath = path.join(getLauncherRoot(), "minecraft", "instance-links", safeId);
    try {
      const st = await lstat(linkPath);
      if (st.isSymbolicLink()) {
        await rmdir(linkPath);
      }
    } catch {
    }
    const nativesPath = path.join(getLauncherRoot(), "minecraft", "natives", safeId);
    await rm(nativesPath, { recursive: true, force: true, maxRetries: 5, retryDelay: 150 }).catch(() => undefined);
    if (process.platform === "win32") {
      await rm(path.join(os.tmpdir(), "lynapp", "natives", safeId), { recursive: true, force: true, maxRetries: 3, retryDelay: 100 }).catch(() => undefined);
    }

    return this.store.update((current) => {
      const before = current.instances.length;
      current.instances = current.instances.filter((item) => item.id !== id);
      delete current.runningProcesses[id];

      if (current.activeInstanceId === id) {
        current.activeInstanceId = current.instances[0]?.id ?? null;
      }

      return current.instances.length !== before;
    });
  }

  async launch(id: string, onProgress?: (progress: import("./minecraft").LaunchProgress) => void, quickPlay?: QuickPlayTarget): Promise<LaunchResult> {
    if (this.launchAborts.has(id)) {
      return {
        ok: false,
        message: tr("already launching", "уже запускается")
      };
    }
    const controller = new AbortController();
    this.launchAborts.set(id, controller);
    const signal = controller.signal;

    try {
      const data = await this.store.getData();
      const instance = data.instances.find((item) => item.id === id);

      if (!instance) {
        return {
          ok: false,
          message: tr("Instance not found", "Инстанция не найдена")
        };
      }

      const existingPid = data.runningProcesses[id];
      if (existingPid !== undefined && (await isJavaProcessAlive(existingPid))) {
        return {
          ok: false,
          message: tr("already running", "уже запущена")
        };
      }
      if (existingPid !== undefined) {
        const stale = existingPid;
        await this.store.update((current) => {
          if (current.runningProcesses[id] === stale) {
            delete current.runningProcesses[id];
          }
        }).catch(() => undefined);
      }

      try {
        await mkdir(path.join(instance.directory, ".launcher", "logs"), { recursive: true });
        await writeFile(path.join(instance.directory, ".launcher", "logs", "latest.log"), `lynapp Minecraft log\nStarted: ${new Date().toISOString()}\nInstance: ${instance.name}\n`, "utf8");
      } catch {
      }

      let activeAccount = getActiveAccount(data);
      if (!activeAccount) {
        return {
          ok: false,
          message: tr("Add an account first (Microsoft login or offline profile)", "Сначала добавьте аккаунт (вход через Microsoft или офлайн-профиль)")
        };
      }
      if (this.auth && activeAccount.kind !== "offline") {
        const exp = activeAccount.expiresAt ? Date.parse(activeAccount.expiresAt) : NaN;
        const needsMicrosoftRefresh = activeAccount.kind === "microsoft" && (Number.isNaN(exp) || exp - Date.now() < 5 * 60 * 1000);
        if (needsMicrosoftRefresh || activeAccount.kind === "ely") {
          const fresh = await this.auth.ensureFreshSession().catch(() => null);
          if (fresh) {
            activeAccount = fresh;
          }
        }
      }
      if (
        activeAccount.kind === "microsoft" &&
        activeAccount.expiresAt &&
        !Number.isNaN(Date.parse(activeAccount.expiresAt)) &&
        Date.parse(activeAccount.expiresAt) < Date.now()
      ) {
        return {
          ok: false,
          message: tr(`Microsoft session for ${activeAccount.profileName ?? "account"} expired. Log in again via Add account.`, `Сессия Microsoft для ${activeAccount.profileName ?? "аккаунта"} истекла. Войдите снова через «Добавить аккаунт».`)
        };
      }

      try {
        if (signal.aborted) {
          return {
            ok: false,
            message: tr("launch cancelled", "запуск отменён")
          };
        }
        return await this.runLaunch(id, instance, data, activeAccount, signal, onProgress, quickPlay);
      } catch (error) {
        if (signal.aborted) {
          return {
            ok: false,
            message: tr("launch cancelled", "запуск отменён")
          };
        }
        throw error;
      }
    } finally {
      if (this.launchAborts.get(id) === controller) {
        this.launchAborts.delete(id);
      }
    }
  }

  async cancelLaunch(id: string): Promise<LaunchResult> {
    const data = await this.store.getData();
    const instance = data.instances.find((item) => item.id === id);

    if (!instance) {
      return {
        ok: false,
        message: tr("Instance not found", "Инстанция не найдена")
      };
    }

    const controller = this.launchAborts.get(id);
    if (controller) {
      controller.abort();
    }

    const pid = data.runningProcesses[id];
    if (pid !== undefined) {
      if (await isJavaProcessAlive(pid)) {
        await killProcessTree(pid);
        await this.store.update((current) => {
          if (current.runningProcesses[id] === pid) {
            delete current.runningProcesses[id];
          }
        });
        if (!this.managedPids.has(pid)) {
          this.onGameExit?.(id);
        }
        return {
          ok: true,
          message: tr("stopped", "остановлена")
        };
      }
      const stalePid = pid;
      await this.store.update((current) => {
        if (current.runningProcesses[id] === stalePid) {
          delete current.runningProcesses[id];
        }
      }).catch(() => undefined);
    }

    return {
      ok: true,
      message: tr("launch cancelled", "запуск отменён")
    };
  }

  private async runLaunch(id: string, instance: LauncherInstance, data: LauncherData, activeAccount: AccountState, signal: AbortSignal, onProgress?: (progress: import("./minecraft").LaunchProgress) => void, quickPlay?: QuickPlayTarget): Promise<LaunchResult> {
    const requiredMajor = await this.minecraft.getRequiredJavaMajor(instance.gameVersion);
    const javaRuntime = await this.java.ensureRuntime(requiredMajor, [
      data.settings.javaPaths?.[String(requiredMajor)],
      data.settings.javaPath
    ], signal, (received, total) => onProgress?.({ phase: "java", done: 0, total: 0, received, totalBytes: total }));
    const javaPath = javaRuntime.path;
    const rawMemory = instance.maxMemoryMb || data.settings.maxMemoryMb;
    const maxMemoryMb = Math.min(getMaxAllocatableMemoryMb(), Math.max(512, Math.round(rawMemory) || 4096));
    const extraJvmArgs = parseJvmFlags(instance.extraJvmArgs?.trim() ? instance.extraJvmArgs : data.settings.extraJvmArgs);

    const updatedInstance = await this.store.update((current) => {
      const target = current.instances.find((item) => item.id === id);

      if (!target) {
        throw new Error(tr("Instance not found", "Инстанция не найдена"));
      }

      const now = new Date().toISOString();
      target.updatedAt = now;
      target.lastPlayedAt = now;
      current.activeInstanceId = target.id;
      return target;
    });

    await writeInstanceManifest(updatedInstance);

    const launch = await this.minecraft.prepareLaunch(updatedInstance, activeAccount, {
      memoryMb: maxMemoryMb,
      extraJvmArgs
    }, javaPath, signal, onProgress, data.settings.concurrentDownloads, quickPlay);
    const launchPlanPath = path.join(instance.directory, ".launcher", "logs", "latest-launch-plan.log");
    await mkdir(path.dirname(launchPlanPath), { recursive: true });
    await writeFile(
      launchPlanPath,
      [
        `Instance: ${instance.name}`,
        `Game version: ${instance.gameVersion}`,
        `Loader: ${instance.loader}${instance.loaderVersion ? ` ${instance.loaderVersion}` : ""}`,
        `Java: ${javaRuntime.message}`,
        `Java path: ${javaPath}`,
        `Main class: ${launch.mainClass}`,
        `Natives: ${launch.nativesDir}`,
        `Working directory: ${launch.launchDirectory}`,
        launch.launchDirectory !== instance.directory ? `Instance directory: ${instance.directory}` : "",
        `Command: "${javaPath}" ${redactLaunchArgs(launch.args).map((arg) => (arg.includes(" ") ? `"${arg}"` : arg)).join(" ")}`,
        launch.warning ? `Warning: ${launch.warning}` : ""
      ].filter(Boolean).join("\n"),
      "utf8"
    );

    const logHeader = [
      `lynapp Minecraft log`,
      `Started: ${new Date().toISOString()}`,
      `Instance: ${instance.name}`,
      `Game version: ${instance.gameVersion}`,
      `Java: ${javaPath}`,
      launch.warning ? `Warning: ${launch.warning}` : "",
      ""
    ].join("\n");
    await writeFile(launch.logPath, logHeader, "utf8");

    if (signal.aborted) {
      throw new Error(tr("launch cancelled", "запуск отменён"));
    }

    const logFd = openSync(launch.logPath, "a");
    let child: ReturnType<typeof spawn>;
    try {
      child = spawn(javaPath, launch.args, {
        cwd: launch.launchDirectory,
        detached: true,
        stdio: ["ignore", logFd, logFd],
        windowsHide: false
      });
    } catch (error) {
      closeSync(logFd);
      return {
        ok: false,
        message: error instanceof Error ? tr(`Could not start Java: ${error.message}`, `Не удалось запустить Java: ${error.message}`) : tr("Could not start Java", "Не удалось запустить Java")
      };
    }
    closeSync(logFd);

    const startedChild = child;
    let trackedPid: number | undefined;
    startedChild.on("error", () => {
      const pid = trackedPid;
      if (pid === undefined) {
        return;
      }
      void this.store
        .update((current) => {
          if (current.runningProcesses[id] === pid) {
            delete current.runningProcesses[id];
          }
        })
        .catch(() => undefined);
    });

    const spawnError = await new Promise<Error | null>((resolve) => {
      startedChild.once("spawn", () => resolve(null));
      startedChild.once("error", (error) => resolve(error));
    });

    if (spawnError || !startedChild.pid) {
      const reason = spawnError?.message;
      return {
        ok: false,
        message: reason
          ? tr(`Could not start Java: ${reason}`, `Не удалось запустить Java: ${reason}`)
          : tr("Minecraft process failed to start", "Не удалось запустить процесс Minecraft")
      };
    }

    startedChild.unref();
    const startedPid = startedChild.pid;
    trackedPid = startedPid;
    this.managedPids.add(startedPid);
    startedChild.on("exit", () => {
      this.managedPids.delete(startedPid);
      void this.store
        .update((current) => {
          if (current.runningProcesses[id] === startedPid) {
            delete current.runningProcesses[id];
          }
        })
        .catch(() => undefined)
        .then(() => this.onGameExit?.(id));
    });

    if (signal.aborted) {
      await killProcessTree(startedPid);
      throw new Error(tr("launch cancelled", "запуск отменён"));
    }

    await this.store.update((current) => {
      current.runningProcesses[id] = startedPid;
    });

    if (signal.aborted) {
      await killProcessTree(startedPid);
      await this.store.update((current) => {
        if (current.runningProcesses[id] === startedPid) {
          delete current.runningProcesses[id];
        }
      }).catch(() => undefined);
      throw new Error(tr("launch cancelled", "запуск отменён"));
    }

    return {
      ok: true,
      message: tr(`${javaRuntime.message}. Minecraft process started${launch.warning ? ` (${launch.warning})` : ""}.`, `${javaRuntime.message}. Процесс Minecraft запущен${launch.warning ? ` (${launch.warning})` : ""}.`),
      logPath: launch.logPath,
      pid: startedPid,
      java: javaRuntime
    };
  }

  async getRunning(): Promise<string[]> {
    const data = await this.store.getData();
    const snapshot = Object.entries(data.runningProcesses);
    const alive: string[] = [];
    const dead: Array<[string, number]> = [];

    for (const [id, pid] of snapshot) {
      if (await isJavaProcessAlive(pid)) {
        alive.push(id);
      } else {
        dead.push([id, pid]);
      }
    }

    if (dead.length) {
      await this.store.update((current) => {
        for (const [id, pid] of dead) {
          if (current.runningProcesses[id] === pid) {
            delete current.runningProcesses[id];
          }
        }
      });
    }

    return alive;
  }

  async stop(id: string): Promise<LaunchResult> {
    const data = await this.store.getData();
    const instance = data.instances.find((item) => item.id === id);

    if (!instance) {
      return {
        ok: false,
        message: tr("Instance not found", "Инстанция не найдена")
      };
    }

    const pid = data.runningProcesses[id];
    if (pid === undefined || !(await isJavaProcessAlive(pid))) {
      await this.store.update((current) => {
        if (pid === undefined || current.runningProcesses[id] === pid) {
          delete current.runningProcesses[id];
        }
      }).catch(() => undefined);
      if (pid !== undefined && !this.managedPids.has(pid)) {
        this.onGameExit?.(id);
      }
      return {
        ok: false,
        message: tr("not running", "не запущена")
      };
    }

    await killProcessTree(pid);

    await this.store.update((current) => {
      if (current.runningProcesses[id] === pid) {
        delete current.runningProcesses[id];
      }
    });

    if (!this.managedPids.has(pid)) {
      this.onGameExit?.(id);
    }

    return {
      ok: true,
      message: tr("stopped", "остановлена")
    };
  }

  async pruneRunning(): Promise<void> {
    await this.getRunning();
  }

  async getLogs(id: string): Promise<{ log: string; plan: string; hasLog: boolean; crash: { file: string; description: string; text: string } | null }> {
    const data = await this.store.getData();
    const instance = data.instances.find((item) => item.id === id);
    if (!instance) {
      throw new Error(tr("Instance not found", "Инстанция не найдена"));
    }
    const tailKb = 200 * 1024;
    const readTail = async (file: string): Promise<{ text: string; found: boolean; mtimeMs: number }> => {
      let handle: import("node:fs/promises").FileHandle | null = null;
      try {
        handle = await open(file, "r");
        const st = await handle.stat();
        const size = st.size;
        if (size <= 0) {
          return { text: "", found: true, mtimeMs: st.mtimeMs };
        }
        const start = Math.max(0, size - tailKb);
        const buf = Buffer.alloc(Math.min(size, tailKb));
        await handle.read(buf, 0, buf.length, start);
        let text = buf.toString("utf8");
        if (start > 0) {
          const cut = text.indexOf("\n");
          text = cut >= 0 ? text.slice(cut + 1) : text;
        }
        return { text, found: true, mtimeMs: st.mtimeMs };
      } catch {
        return { text: "", found: false, mtimeMs: 0 };
      } finally {
        await handle?.close().catch(() => undefined);
      }
    };
    const logPath = path.join(instance.directory, ".launcher", "logs", "latest.log");
    const planPath = path.join(instance.directory, ".launcher", "logs", "latest-launch-plan.log");
    const log = await readTail(logPath);
    const plan = await readTail(planPath);
    return { log: redactSessionTokens(log.text), plan: redactSessionTokens(plan.text), hasLog: log.found, crash: await readNewestCrash(instance.directory, log.mtimeMs) };
  }
}
