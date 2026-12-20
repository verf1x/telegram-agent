import {
  openAsBlob, chmodSync, closeSync, constants, fstatSync, fsyncSync, lstatSync, mkdirSync, openSync, readFileSync,
  readdirSync, renameSync, linkSync, rmSync, rmdirSync, unlinkSync, writeFileSync,
} from "node:fs";
import { open } from "node:fs/promises";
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

export const workPrefix = ".work-";

// Linux O_PATH lets us reopen even a mode-000 directory. Pin each directory
// before chmod so a link in untrusted work can never redirect it to the host.
function restoreAccess(path: string | Buffer): void {
  const O_PATH = 0o10000000;
  const fd = openSync(path, O_PATH | constants.O_DIRECTORY | constants.O_NOFOLLOW);
  try {
    const pinned = "/proc/self/fd/" + fd;
    chmodSync(pinned, 0o700);
    for (const child of readdirSync(pinned, {withFileTypes:true, encoding:"buffer"})) {
      if (child.isDirectory()) restoreAccess(Buffer.concat([Buffer.from(pinned + "/"), child.name]));
    }
  } finally { closeSync(fd); }
}

export function materialName(file: {id: string; name: string}): string {
  const id = fileKey.test(file.id) ? file.id : Buffer.from(file.id).toString("base64url");
  return id + (/\.[a-z0-9]{1,12}$/i.exec(file.name)?.[0].toLowerCase() ?? "");
}

export type MountedMaterial = {
  id:string;
  name:string;
  file_key:string;
  size:number;
  prepared:number;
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
    mkdirSync(this.folder(workPrefix, id), { mode: 0o700 });
    syncDirectory(this.directory);
  }

  recoverWork(active: Set<string>, pending: Set<string>): void {
    this.links.clear();
    // Views contain only derived links. A backup may have expanded them to copies.
    for (const entry of readdirSync(this.directory)) {
      if (entry.startsWith(".view-") && fileKey.test(entry.slice(6)))
        rmSync(join(this.directory, entry), {recursive:true, force:true});
      // Only a crash before INSERT leaves an unregistered empty directory.
      // Queued removals have their own retry path and must not block startup.
      const id = entry.slice(workPrefix.length);
      if (entry.startsWith(workPrefix) && fileKey.test(id) && !active.has(id) && !pending.has(entry)) {
        try { rmdirSync(join(this.directory, entry)); }
        catch { console.error("Не удалось удалить пустую рабочую папку. Проверьте комплект хранилища."); }
      }
    }
    for (const id of active) {
      if (!lstatSync(this.folder(workPrefix, id)).isDirectory()) throw new MaterialStorageError();
    }
  }

  removeWork(id: string): void {
    rmSync(this.folder(".view-", id), {recursive:true, force:true});
    const work = this.folder(workPrefix, id);
    try { rmSync(work, {recursive:true, force:true}); }
    catch (error) {
      if (!hasCode(error, "EACCES")) throw error;
      restoreAccess(work);
      rmSync(work, {recursive:true, force:true});
    }
    syncDirectory(this.directory);
  }

  workspace(id: string, files: MountedMaterial[]) {
    const work = this.folder(workPrefix, id);
    if (!lstatSync(work).isDirectory()) throw new MaterialStorageError();
    const target = join(work, "materials");
    const mount = lstatSync(target, {throwIfNoEntry:false});
    if (mount && !mount.isDirectory()) throw new MaterialStorageError();
    if (!mount) mkdirSync(target, {mode:0o700});
    const originals = this.folder(".view-", id);
    // Keep the mounted directory inode when a dialogue resumes.
    const view = lstatSync(originals, {throwIfNoEntry:false});
    if (view && !view.isDirectory()) throw new MaterialStorageError();
    if (!view) mkdirSync(originals, {mode:0o700});
    const obsolete = new Set(readdirSync(originals));
    obsolete.delete("index.json");
    const index = [];
    for (const file of files) {
      const path = this.path(file.file_key);
      const info = lstatSync(path);
      if (!this.trusted(file.file_key, info) || info.size !== file.size) throw new MaterialStorageError();
      const name = materialName(file.prepared ? {id:file.id,name:'preview.json'} : file);
      index.push({id:file.id,name:file.name,path:'/work/materials/'+name,prepared:Boolean(file.prepared)});
      const destination = join(originals, name);
      if (!obsolete.delete(name)) linkSync(path, destination);
      else if (info.nlink !== 2 || this.links.get(file.file_key) !== destination) throw new MaterialStorageError();
      this.links.set(file.file_key, destination);
    }
    // An active turn can read its previous files throughout a clarification.
    for (const name of obsolete) unlinkSync(join(originals, name));
    const temp = join(originals, ".index.tmp");
    writeFileSync(temp, JSON.stringify(index), {flag:"wx",mode:0o600});
    renameSync(temp, join(originals, "index.json"));
    return {work, originals};
  }

  private path(key: string): string {
    if (!fileKey.test(key) || !lstatSync(this.directory).isDirectory()) throw new MaterialStorageError();
    return join(this.directory, key);
  }

  async putStream(key:string, chunks:AsyncIterable<Uint8Array>, onCreated:()=>void):Promise<number> {
    const file = await open(this.path(key),"wx",0o600);
    try {
      onCreated();
      await file.writeFile(chunks);
      await file.sync();
      syncDirectory(this.directory);
      return (await file.stat()).size;
    } finally { await file.close(); }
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

  blob(key:string,size:number,mime:string):Promise<Blob> {
    const path = this.path(key);
    const info = lstatSync(path);
    if (!this.trusted(key,info) || info.size !== size) throw new MaterialStorageError();
    return openAsBlob(path,{type:mime});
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
      if (key.startsWith(workPrefix)) {
        this.removeWork(key.slice(workPrefix.length));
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
