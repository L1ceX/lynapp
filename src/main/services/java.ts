import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { chmod, mkdir, readdir, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import type { JavaInstallation, JavaRuntimeState } from "@shared/types";
import { getLauncherRoot, getSystemJavaCandidates, getTarPath } from "../paths";
import { readUrlBytes, type BytesCallback } from "./transfer";
import { extractZip } from "./zip";
import { tr } from "../i18n";

const execFileAsync = promisify(execFile);

interface JavaCandidate {
  javawPath: string;
  major: number;
  source: JavaRuntimeState["source"];
}

function parseMinecraftVersion(version: string): { minor: number; patch: number } {
  const match = version.match(/^1\.(\d+)(?:\.(\d+))?/);

  if (!match) {
    return { minor: 21, patch: 0 };
  }

  return {
    minor: Number(match[1]),
    patch: Number(match[2] ?? "0")
  };
}

export function getRequiredJavaMajor(gameVersion: string): number {
  const trimmed = gameVersion.trim();
  const modern = /^(\d+)\.(\d+)/.exec(trimmed);
  if (modern && !trimmed.startsWith("1.")) {
    if (Number(modern[1]) >= 26) {
      return 25;
    }
    return 21;
  }
  const parsed = parseMinecraftVersion(trimmed);

  if (parsed.minor > 20 || (parsed.minor === 20 && parsed.patch >= 5)) {
    return 21;
  }

  if (parsed.minor >= 18) {
    return 17;
  }

  if (parsed.minor === 17) {
    return 16;
  }

  return 8;
}

export const managedJavaMajors = [25, 21, 17, 8];

function getRuntimeRoot(): string {
  return path.join(getLauncherRoot(), "runtimes");
}

function getRuntimeInstallDir(major: number): string {
  return path.join(getRuntimeRoot(), `temurin-jre-${major}`);
}

function getCacheDir(): string {
  return path.join(getLauncherRoot(), "cache", "java");
}

function toJavaExe(javawPath: string): string {
  if (process.platform !== "win32") {
    return javawPath;
  }
  return path.join(path.dirname(javawPath), "java.exe");
}

function normalizePathCompare(filePath: string): string {
  return process.platform === "win32" ? filePath.toLowerCase() : filePath;
}

function isTargetJavaBinary(parentDir: string, entryName: string): boolean {
  if (process.platform === "win32") {
    return entryName.toLowerCase() === "javaw.exe";
  }
  return entryName === "java" && path.basename(parentDir) === "bin";
}

function parseJavaMajor(output: string): number | null {
  const versionMatch = output.match(/version "(?<version>[^"]+)"/);
  const version = versionMatch?.groups?.version;

  if (!version) {
    return null;
  }

  if (version.startsWith("1.")) {
    const legacy = Number(version.split(".")[1]);
    return Number.isFinite(legacy) ? legacy : null;
  }

  const majorMatch = version.match(/^(\d+)/);
  const major = majorMatch ? Number(majorMatch[1]) : NaN;
  return Number.isFinite(major) ? major : null;
}

function getAdoptiumArch(): string {
  switch (os.arch()) {
    case "arm64":
      return "aarch64";
    case "ia32":
      return "x86";
    case "x64":
    default:
      return "x64";
  }
}

async function pathExists(filePath: string): Promise<boolean> {
  return existsSync(filePath);
}

async function readMajorFromBinary(executable: string): Promise<number | null> {
  try {
    const result = await execFileAsync(executable, ["-version"], {
      windowsHide: true,
      timeout: 8000
    });
    return parseJavaMajor(`${result.stdout}\n${result.stderr}`);
  } catch (error) {
    const err = error && typeof error === "object" ? (error as { stdout?: unknown; stderr?: unknown }) : null;
    const output = `${String(err?.stdout ?? "")}\n${String(err?.stderr ?? "")}`;
    return parseJavaMajor(output);
  }
}

async function readJavaMajor(javawPath: string): Promise<number | null> {
  const javaExe = toJavaExe(javawPath);
  const candidates = [javaExe, javawPath].filter((item, index, list) => list.indexOf(item) === index);
  for (const executable of candidates) {
    if (!(await pathExists(executable))) continue;
    const major = await readMajorFromBinary(executable);
    if (major !== null) return major;
  }
  return null;
}

async function findJavawUnder(root: string, maxDepth = 5): Promise<string | null> {
  if (maxDepth < 0 || !(await pathExists(root))) {
    return null;
  }

  let entries;
  try {
    entries = await readdir(root, { withFileTypes: true });
  } catch {
    return null;
  }

  for (const entry of entries) {
    const fullPath = path.join(root, entry.name);

    if (entry.isFile() && isTargetJavaBinary(root, entry.name)) {
      return fullPath;
    }
  }

  for (const entry of entries) {
    if (!entry.isDirectory()) {
      continue;
    }

    const found = await findJavawUnder(path.join(root, entry.name), maxDepth - 1);

    if (found) {
      return found;
    }
  }

  return null;
}

async function listRuntimeJavawPaths(): Promise<string[]> {
  const root = getRuntimeRoot();

  if (!(await pathExists(root))) {
    return [];
  }

  let entries;
  try {
    entries = await readdir(root, { withFileTypes: true });
  } catch {
    return [];
  }
  const paths: string[] = [];

  for (const entry of entries) {
    if (!entry.isDirectory()) {
      continue;
    }

    if (entry.name.includes(".tmp-") || entry.name.includes(".old-")) {
      continue;
    }

    const javaw = await findJavawUnder(path.join(root, entry.name));

    if (javaw) {
      paths.push(javaw);
    }
  }

  return paths;
}

async function collectCandidatePaths(preferredPaths: Array<string | undefined>): Promise<string[]> {
  const seen = new Set<string>();
  const result: string[] = [];

  for (const candidate of [...preferredPaths, ...(await listRuntimeJavawPaths()), ...getSystemJavaCandidates()]) {
    if (!candidate || seen.has(candidate)) {
      continue;
    }

    seen.add(candidate);
    result.push(candidate);
  }

  return result;
}

async function resolveCandidate(javawPath: string, source: JavaRuntimeState["source"]): Promise<JavaCandidate | null> {
  if (!(await pathExists(javawPath))) {
    return null;
  }

  const major = await readJavaMajor(javawPath);

  if (!major) {
    return null;
  }

  return {
    javawPath,
    major,
    source
  };
}

function getSource(javawPath: string, preferredPaths: string[]): JavaRuntimeState["source"] {
  const normalized = normalizePathCompare(javawPath);

  if (preferredPaths.some((item) => item && normalizePathCompare(item) === normalized)) {
    return "configured";
  }

  if (normalized.startsWith(normalizePathCompare(getRuntimeRoot()))) {
    return "downloaded";
  }

  return "system";
}

function getAdoptiumOs(): string {
  if (process.platform === "win32") return "windows";
  if (process.platform === "darwin") return "mac";
  return "linux";
}

function getAdoptiumDownloadUrl(major: number): string {
  const arch = getAdoptiumArch();
  return `https://api.adoptium.net/v3/binary/latest/${major}/ga/${getAdoptiumOs()}/${arch}/jre/hotspot/normal/eclipse?project=jdk`;
}

function isCompatibleJavaMajor(actualMajor: number, requiredMajor: number): boolean {
  return actualMajor === requiredMajor || (requiredMajor === 16 && actualMajor === 17);
}

function getDownloadMajor(requiredMajor: number): number {
  return requiredMajor === 16 ? 17 : requiredMajor;
}

function getRuntimeMessage(major: number, requiredMajor: number, verb: "Using" | "Downloaded"): string {
  const verbRu = verb === "Using" ? "Используется" : "Скачана";
  if (major === requiredMajor) {
    return tr(`${verb} Java ${major}`, `${verbRu} Java ${major}`);
  }

  return tr(`${verb} Java ${major} for Minecraft Java ${requiredMajor} requirement`, `${verbRu} Java ${major} (Minecraft требует Java ${requiredMajor})`);
}

function getExecErrorMessage(error: unknown): string {
  if (error && typeof error === "object") {
    const stderr = "stderr" in error ? String((error as { stderr?: unknown }).stderr ?? "").trim() : "";
    const stdout = "stdout" in error ? String((error as { stdout?: unknown }).stdout ?? "").trim() : "";

    if (stderr) {
      return stderr;
    }

    if (stdout) {
      return stdout;
    }
  }

  return error instanceof Error ? error.message : String(error);
}

async function downloadRuntimeZip(major: number, signal?: AbortSignal, onBytes?: BytesCallback): Promise<string> {
  signal?.throwIfAborted();
  await mkdir(getCacheDir(), { recursive: true });

  const ext = process.platform === "win32" ? "zip" : "tar.gz";
  const archivePath = path.join(getCacheDir(), `temurin-jre-${major}.${ext}`);

  try {
    const existing = await stat(archivePath);
    if (existing.size > 0) {
      return archivePath;
    }
    await rm(archivePath, { force: true }).catch(() => undefined);
  } catch {
  }

  const tempPath = `${archivePath}.${process.pid}.${randomUUID()}.tmp`;
  try {
    const { buffer } = await readUrlBytes(getAdoptiumDownloadUrl(major), { "user-agent": "lynapp/1.1.0-beta.10" }, signal, (received, total) =>
      onBytes?.(received, total), 15 * 60 * 1000
    );
    await writeFile(tempPath, buffer);
    await rm(archivePath, { force: true }).catch(() => undefined);
    await rename(tempPath, archivePath);
    return archivePath;
  } catch (error) {
    await rm(tempPath, { force: true }).catch(() => undefined);
    throw error;
  }
}

async function expandZip(archivePath: string, destination: string, signal?: AbortSignal): Promise<void> {
  signal?.throwIfAborted();
  await mkdir(path.dirname(destination), { recursive: true });
  await rm(destination, { recursive: true, force: true });
  await mkdir(destination, { recursive: true });

  try {
    if (archivePath.toLowerCase().endsWith(".zip")) {
      await extractZip(archivePath, destination);
    } else {
      await execFileAsync(getTarPath(), ["-xzf", archivePath, "-C", destination], {
        windowsHide: true,
        timeout: 120000,
        signal
      });
    }
  } catch (error) {
    if (signal?.aborted) {
      throw error;
    }
    throw new Error(tr(`Java archive extraction failed: ${getExecErrorMessage(error)}`, `Не удалось распаковать архив Java: ${getExecErrorMessage(error)}`));
  }
}

async function readInstalledMarker(runtimeDir: string): Promise<string | null> {
  const markerPath = path.join(runtimeDir, ".lian-runtime.json");

  if (!(await pathExists(markerPath))) {
    return null;
  }

  try {
    const marker = JSON.parse(await readFile(markerPath, "utf8")) as { javawPath?: string };
    return marker.javawPath ?? null;
  } catch {
    return null;
  }
}

async function writeInstalledMarker(runtimeDir: string, major: number, javawPath: string): Promise<void> {
  await writeFile(
    path.join(runtimeDir, ".lian-runtime.json"),
    JSON.stringify(
      {
        major,
        javawPath,
        installedAt: new Date().toISOString()
      },
      null,
      2
    ),
    "utf8"
  );
}

export class JavaService {
  private readonly activeInstalls = new Map<
    number,
    {
      promise: Promise<{ javawPath: string; major: number }>;
      controller: AbortController;
      subscribers: number;
      listeners: Set<BytesCallback>;
    }
  >();

  async listCandidatePaths(preferredPaths: Array<string | undefined> = []): Promise<string[]> {
    return collectCandidatePaths(preferredPaths);
  }

  async ensureRuntime(requiredMajor: number, preferredPaths: Array<string | undefined> = [], signal?: AbortSignal, onBytes?: BytesCallback): Promise<JavaRuntimeState> {
    const candidates = await collectCandidatePaths(preferredPaths);
    const preferred = preferredPaths.filter(Boolean) as string[];

    for (const candidatePath of candidates) {
      const candidate = await resolveCandidate(candidatePath, getSource(candidatePath, preferred));

    if (candidate && isCompatibleJavaMajor(candidate.major, requiredMajor)) {
      return {
        requiredMajor,
        major: candidate.major,
        path: candidate.javawPath,
        source: candidate.source,
        installedNow: false,
        message: getRuntimeMessage(candidate.major, requiredMajor, "Using")
      };
    }
  }

    const downloadMajor = getDownloadMajor(requiredMajor);
    const runtimeDir = getRuntimeInstallDir(downloadMajor);
    const markerJavaw = await readInstalledMarker(runtimeDir);

    if (markerJavaw) {
      const markerCandidate = await resolveCandidate(markerJavaw, "downloaded");

      if (markerCandidate && isCompatibleJavaMajor(markerCandidate.major, requiredMajor)) {
        return {
          requiredMajor,
          major: markerCandidate.major,
          path: markerCandidate.javawPath,
          source: "downloaded",
          installedNow: false,
          message: getRuntimeMessage(markerCandidate.major, requiredMajor, "Using")
        };
      }
    }

    const installed = await this.installFresh(downloadMajor, signal, onBytes);

    if (!isCompatibleJavaMajor(installed.major, requiredMajor)) {
      throw new Error(tr(`Downloaded Java ${downloadMajor}, but archive contains Java ${installed.major}.`, `Скачана Java ${downloadMajor}, но в архиве оказалась Java ${installed.major}.`));
    }

    return {
      requiredMajor,
      major: installed.major,
      path: installed.javawPath,
      source: "downloaded",
      installedNow: true,
      message: getRuntimeMessage(installed.major, requiredMajor, "Downloaded")
    };
  }

  async installMajor(requiredMajor: number): Promise<string> {
    const downloadMajor = getDownloadMajor(requiredMajor);
    const installed = await this.installFresh(downloadMajor);

    if (!isCompatibleJavaMajor(installed.major, requiredMajor)) {
      throw new Error(tr(`Downloaded Java ${downloadMajor}, but archive contains Java ${installed.major}.`, `Скачана Java ${downloadMajor}, но в архиве оказалась Java ${installed.major}.`));
    }

    return installed.javawPath;
  }

  async findCompatiblePath(major: number, extraPaths: Array<string | undefined> = []): Promise<string | null> {
    const candidates = await collectCandidatePaths(extraPaths);
    const preferred = extraPaths.filter(Boolean) as string[];

    for (const candidatePath of candidates) {
      const candidate = await resolveCandidate(candidatePath, getSource(candidatePath, preferred));

      if (candidate && isCompatibleJavaMajor(candidate.major, major)) {
        return candidate.javawPath;
      }
    }

    return null;
  }

  async describeInstallation(major: number, preferredPath?: string): Promise<JavaInstallation> {
    const candidates = await collectCandidatePaths([preferredPath]);
    const preferred = preferredPath ? [preferredPath] : [];

    for (const candidatePath of candidates) {
      const candidate = await resolveCandidate(candidatePath, getSource(candidatePath, preferred));

      if (candidate && isCompatibleJavaMajor(candidate.major, major)) {
        return {
          major,
          path: candidate.javawPath,
          valid: true,
          source: candidate.source,
          message:
            candidate.source === "downloaded"
              ? tr(`Java ${candidate.major} managed by lynapp`, `Java ${candidate.major}, установлена lynapp`)
              : candidate.source === "configured"
                ? tr(`Custom Java ${candidate.major}`, `Своя Java ${candidate.major}`)
                : tr(`System Java ${candidate.major}`, `Системная Java ${candidate.major}`)
        };
      }
    }

    return {
      major,
      path: preferredPath ?? "",
      valid: false,
      source: "missing",
      message: tr(`Java ${major} is not installed`, `Java ${major} не установлена`)
    };
  }

  async getInstallations(preferredPaths: Record<string, string> = {}): Promise<JavaInstallation[]> {
    const result: JavaInstallation[] = [];

    for (const major of managedJavaMajors) {
      result.push(await this.describeInstallation(major, preferredPaths[String(major)]));
    }

    return result;
  }

  async inspectPickedPath(pickedPath: string): Promise<{ javawPath: string; major: number | null }> {
    let javawPath = pickedPath;

    if (process.platform === "win32" && /java\.exe$/i.test(pickedPath) && !/javaw\.exe$/i.test(pickedPath)) {
      const sibling = path.join(path.dirname(pickedPath), "javaw.exe");

      if (await pathExists(sibling)) {
        javawPath = sibling;
      }
    }

    if (!(await pathExists(javawPath))) {
      throw new Error(tr("Selected file was not found.", "Выбранный файл не найден."));
    }

    return { javawPath, major: await readJavaMajor(javawPath) };
  }

  private async installFresh(downloadMajor: number, signal?: AbortSignal, onBytes?: BytesCallback): Promise<{ javawPath: string; major: number }> {
    signal?.throwIfAborted();
    let flight = this.activeInstalls.get(downloadMajor);
    if (!flight) {
      const controller = new AbortController();
      const listeners = new Set<BytesCallback>();
      const broadcast: BytesCallback = (received, total) => {
        for (const cb of listeners) cb(received, total);
      };
      const promise = this.doInstallFresh(downloadMajor, controller.signal, broadcast).finally(() => {
        if (this.activeInstalls.get(downloadMajor) === flight) {
          this.activeInstalls.delete(downloadMajor);
        }
      });
      flight = { promise, controller, subscribers: 0, listeners };
      this.activeInstalls.set(downloadMajor, flight);
    }
    const active = flight;
    active.subscribers += 1;
    if (onBytes) active.listeners.add(onBytes);
    let released = false;
    const release = (): void => {
      if (released) return;
      released = true;
      if (onBytes) active.listeners.delete(onBytes);
      active.subscribers = Math.max(0, active.subscribers - 1);
      if (active.subscribers === 0) {
        active.controller.abort();
      }
    };
    if (!signal) {
      try {
        return await active.promise;
      } finally {
        release();
      }
    }
    return await new Promise<{ javawPath: string; major: number }>((resolve, reject) => {
      const onAbort = (): void => {
        release();
        reject(signal.reason ?? new Error(tr("launch cancelled", "запуск отменён")));
      };
      if (signal.aborted) {
        onAbort();
        return;
      }
      signal.addEventListener("abort", onAbort, { once: true });
      active.promise.then(
        (res) => {
          signal.removeEventListener("abort", onAbort);
          release();
          resolve(res);
        },
        (err) => {
          signal.removeEventListener("abort", onAbort);
          release();
          reject(err);
        }
      );
    });
  }

  private async doInstallFresh(downloadMajor: number, signal?: AbortSignal, onBytes?: BytesCallback): Promise<{ javawPath: string; major: number }> {
    const runtimeDir = getRuntimeInstallDir(downloadMajor);
    const zipPath = await downloadRuntimeZip(downloadMajor, signal, onBytes);
    const tempDir = `${runtimeDir}.tmp-${process.pid}-${randomUUID()}`;

    try {
      await expandZip(zipPath, tempDir, signal);
    } catch (error) {
      await rm(tempDir, { recursive: true, force: true }).catch(() => undefined);
      if (!signal?.aborted) {
        await rm(zipPath, { force: true }).catch(() => undefined);
      }
      throw error;
    }

    const javawPath = await findJavawUnder(tempDir);

    if (!javawPath) {
      const expectedBinary = process.platform === "win32" ? "javaw.exe" : "bin/java";
      await rm(tempDir, { recursive: true, force: true }).catch(() => undefined);
      await rm(zipPath, { force: true }).catch(() => undefined);
      throw new Error(tr(`Downloaded Java ${downloadMajor}, but ${expectedBinary} was not found in the archive.`, `Скачана Java ${downloadMajor}, но в архиве нет ${expectedBinary}.`));
    }

    if (process.platform !== "win32") {
      await chmod(javawPath, 0o755).catch(() => undefined);
    }

    const major = await readJavaMajor(javawPath);

    if (!major) {
      await rm(tempDir, { recursive: true, force: true }).catch(() => undefined);
      await rm(zipPath, { force: true }).catch(() => undefined);
      throw new Error(tr(`Downloaded Java ${downloadMajor}, but its version could not be detected.`, `Скачана Java ${downloadMajor}, но её версию не удалось определить.`));
    }

    const backupDir = `${runtimeDir}.old-${process.pid}-${randomUUID()}`;
    let movedExisting = false;
    try {
      if (await pathExists(runtimeDir)) {
        await rename(runtimeDir, backupDir);
        movedExisting = true;
      }
      await rename(tempDir, runtimeDir);
    } catch (error) {
      if (movedExisting && !(await pathExists(runtimeDir))) {
        await rename(backupDir, runtimeDir).catch(() => undefined);
      }
      await rm(tempDir, { recursive: true, force: true }).catch(() => undefined);
      const code = (error as NodeJS.ErrnoException)?.code;
      if (code === "EBUSY" || code === "EPERM" || code === "EACCES") {
        throw new Error(tr("Cannot replace Java runtime while Minecraft or another Java process is using it. Close the game and try again.", "Не удалось обновить Java, пока запущен Minecraft или другой процесс Java. Закройте игру и повторите попытку."));
      }
      throw error;
    }
    if (movedExisting) {
      await rm(backupDir, { recursive: true, force: true, maxRetries: 3, retryDelay: 150 }).catch(() => undefined);
    }

    const finalJavawPath = path.join(runtimeDir, path.relative(tempDir, javawPath));
    await writeInstalledMarker(runtimeDir, major, finalJavawPath);
    return { javawPath: finalJavawPath, major };
  }
}
