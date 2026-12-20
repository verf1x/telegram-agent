import {
  chmodSync, closeSync, constants, fstatSync, fsyncSync, lstatSync, mkdirSync, openSync, readFileSync,
  readdirSync, linkSync, rmSync, unlinkSync, writeFileSync,
} from "node:fs";
import type { Stats } from "node:fs";
import { dirname, join, resolve } from "node:path";

const fileKey = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/;

export class MaterialStorageError extends Error {
  constructor() { super("Не удалось открыть хранилище материалов. Проверьте права и комплект резервной копии."); }
}

function hasCode(error: unknown, code: string): boolean {
  return error instanceof Error && "code" in error && error.code === code;
}

export function isUnavailablePayload(error: unknown): boolean {
  return error instanceof MaterialStorageError || ["ENOENT", "ENOTDIR", "ELOOP"].some(code => hasCode(error, code));
}

function syncDirectory(path: string): void {
  const fd = openSync(path, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
  try { fsyncSync(fd); }
  finally { closeSync(fd); }
}

export function materialName(file: {id: string; name: string}): string {
  const id = fileKey.test(file.id) ? file.id : Buffer.from(file.id).toString("base64url");
  return id + (/\.[a-z0-9]{1,12}$/i.exec(file.name)?.[0].toLowerCase() ?? "");
}

export class DirectoryPayloads {
  private readonly directory: string;
  private readonly links = new Map<string, string>();
  constructor(directory: string) { this.directory = resolve(directory); }

  bind(id: string, hasFiles: boolean): void {
    if (!fileKey.test(id)) throw new MaterialStorageError();
    mkdirSync(this.directory, { recursive: true, mode: 0o700 });
    if (!lstatSync(this.directory).isDirectory()) throw new MaterialStorageError();

    const marker = ".store-" + id;
    const entries = readdirSync(this.directory);
    if (!entries.includes(marker)) {
      if (hasFiles || entries.length) throw new MaterialStorageError();
      const fd = openSync(join(this.directory, marker), "wx", 0o600);
      try { fsyncSync(fd); }
      finally { closeSync(fd); }
    } else if (!lstatSync(join(this.directory, marker)).isFile()) throw new MaterialStorageError();
    chmodSync(this.directory, 0o700);
    syncDirectory(this.directory);
    syncDirectory(dirname(this.directory));
  }

  private folder(prefix: string, id: string): string {
    if (!fileKey.test(id) || !lstatSync(this.directory).isDirectory()) throw new MaterialStorageError();
    return join(this.directory, prefix + id);
  }

  createWork(id: string): void {
    mkdirSync(this.folder(".work-", id), { mode: 0o700 });
    syncDirectory(this.directory);
  }

  recoverWork(active: Set<string>): void {
    this.links.clear();
    // Views contain only derived links. A backup may have expanded them to copies.
    for (const entry of readdirSync(this.directory)) {
      if (entry.startsWith(".view-") && fileKey.test(entry.slice(6)))
        rmSync(join(this.directory, entry), {recursive:true, force:true});
      if (entry.startsWith(".work-") && fileKey.test(entry.slice(6)) && !active.has(entry.slice(6)))
        this.removeWork(entry.slice(6));
    }
    for (const id of active) {
      if (!lstatSync(this.folder(".work-", id)).isDirectory()) throw new MaterialStorageError();
    }
  }

  removeWork(id: string): void {
    for (const prefix of [".view-", ".work-"])
      rmSync(this.folder(prefix, id), {recursive:true, force:true});
    syncDirectory(this.directory);
  }

  workspace(id: string, files: Array<{id:string; name:string; file_key:string; size:number}>) {
    const work = this.folder(".work-", id);
    if (!lstatSync(work).isDirectory()) throw new MaterialStorageError();
    const originals = this.folder(".view-", id);
    rmSync(originals, {recursive:true, force:true});
    mkdirSync(originals, {mode:0o700});
    for (const file of files) {
      const path = this.path(file.file_key);
      const info = lstatSync(path);
      if (!info.isFile() || info.nlink !== 1 || info.size !== file.size) throw new MaterialStorageError();
      const destination = join(originals, materialName(file));
      linkSync(path, destination);
      this.links.set(file.file_key, destination);
    }
    return {work, originals};
  }

  private path(key: string): string {
    if (!fileKey.test(key) || !lstatSync(this.directory).isDirectory()) throw new MaterialStorageError();
    return join(this.directory, key);
  }

  put(key: string, bytes: Uint8Array, onCreated: () => void): void {
    const fd = openSync(this.path(key), "wx", 0o600);
    try {
      onCreated();
      writeFileSync(fd, bytes);
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    // Make the directory entry durable before committing the database reference.
    syncDirectory(this.directory);
  }

  private trusted(key: string, file: Stats): boolean {
    if (!file.isFile()) return false;
    if (file.nlink === 1) return true;
    const link = this.links.get(key);
    if (!link || file.nlink !== 2 || !lstatSync(dirname(link)).isDirectory()) return false;
    const view = lstatSync(link);
    return view.dev === file.dev && view.ino === file.ino;
  }

  available(key: string, size: number): boolean {
    try {
      const file = lstatSync(this.path(key));
      return this.trusted(key, file) && file.size === size;
    } catch (error) {
      // Keep transient filesystem errors eligible for retry when the bytes are requested.
      return !isUnavailablePayload(error);
    }
  }

  read(key: string): Uint8Array {
    const fd = openSync(this.path(key), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      if (!this.trusted(key, fstatSync(fd))) throw new MaterialStorageError();
      return readFileSync(fd);
    } finally { closeSync(fd); }
  }

  remove(keys: string[]): void {
    if (!keys.length) return;
    for (const key of keys) {
      if (key.startsWith(".work-")) {
        this.removeWork(key.slice(6));
        continue;
      }
      this.links.delete(key);
      try { unlinkSync(this.path(key)); }
      catch (error) { if (!hasCode(error, "ENOENT")) throw error; }
    }
    syncDirectory(this.directory);
  }

  recover(referenced: ReadonlySet<string>, pendingDeletion: ReadonlySet<string>): void {
    const entries = this.fileKeys();
    const present = new Set(entries);
    if ([...referenced].some(key => !present.has(key)))
      console.error("Часть сохранённых файлов недоступна. Бот продолжит работу с доступными материалами.");

    // Keep pending deletions with their dialogue. An interrupted write leaves no reference.
    const orphans = entries.filter(key => !referenced.has(key) && !pendingDeletion.has(key));
    try { this.remove(orphans); }
    catch { console.error("Не удалось убрать файлы незавершённых записей. Бот повторит очистку при запуске."); }
  }

  fileKeys(): string[] {
    return readdirSync(this.directory).filter(key => fileKey.test(key));
  }
}
