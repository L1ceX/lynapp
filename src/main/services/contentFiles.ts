import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { rename, rm } from "node:fs/promises";
import path from "node:path";
import { tr } from "../i18n";

function contentFileError(name: string, error: unknown): Error {
  const reason = error instanceof Error ? error.message : String(error);
  return new Error(tr(
    `Could not change ${name}: close the game if it is running and try again (${reason})`,
    `Не удалось изменить ${name}: закройте игру, если она запущена, и попробуйте снова (${reason})`
  ));
}

export async function replaceContentFile(
  destination: string,
  downloadedName: string,
  fileName: string,
  previousBase: string | undefined,
  writeTemp: (tmpPath: string) => Promise<void>
): Promise<void> {
  const token = randomUUID();
  const tmpPath = path.join(destination, `${downloadedName}.${token}.download`);
  const moved: Array<{ source: string; backup: string }> = [];
  const rollback = async (): Promise<void> => {
    for (const { source, backup } of moved) await rename(backup, source).catch(() => undefined);
    await rm(tmpPath, { force: true }).catch(() => undefined);
  };
  try {
    await writeTemp(tmpPath);
  } catch (error) {
    await rollback();
    throw error;
  }
  const seen = new Set([fileName.toLowerCase()]);
  for (const base of [previousBase, downloadedName]) {
    if (!base) continue;
    for (const old of [base, `${base}.disabled`]) {
      if (seen.has(old.toLowerCase())) continue;
      seen.add(old.toLowerCase());
      const source = path.join(destination, old);
      if (!existsSync(source)) continue;
      const backup = path.join(destination, `${old}.${token}.old`);
      try {
        await rename(source, backup);
      } catch (error) {
        await rollback();
        throw contentFileError(old, error);
      }
      moved.push({ source, backup });
    }
  }
  try {
    await rename(tmpPath, path.join(destination, fileName));
  } catch (error) {
    await rollback();
    throw contentFileError(fileName, error);
  }
  for (const { backup } of moved) await rm(backup, { force: true }).catch(() => undefined);
}
