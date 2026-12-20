import {constants} from 'node:fs';
import {open} from 'node:fs/promises';
import {AttachmentError} from '../contracts.ts';

export interface LocalTelegram {
  baseUrl: string;
  filesDir: string;
}

export function localTelegram(baseUrl:string, filesDir:string): LocalTelegram {
  const match = /^http:\/\/127\.0\.0\.1:([1-9]\d{0,4})$/.exec(baseUrl);
  if (!match || Number(match[1]) > 65535 || !filesDir.startsWith('/') ||
      filesDir.slice(1).split('/').some(invalid))
    throw new Error('Invalid configuration: TELEGRAM_LOCAL_URL or TELEGRAM_FILES_DIR');
  return {baseUrl,filesDir};
}

function invalid(part:string) {
  return !part || part === '.' || part === '..' || part.includes('\0');
}

// Pin each ancestor on Linux. No pathname from Telegram is opened directly.
export async function* localBytes(root:string, token:string, path:string, size:number, signal?:AbortSignal) {
  const prefix = root + '/' + token + '/';
  const parts = path.slice(prefix.length).split('/');
  if (!path.startsWith(prefix) || parts.length !== 2 || parts.some(invalid) ||
      !['documents','photos'].includes(parts[0]!))
    throw new AttachmentError('Bot API вернул путь вне папки вложений этого бота.');
  const flags = constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK;
  let handle = await open('/',flags | constants.O_DIRECTORY);
  try {
    const file = parts.pop()!;
    for (const dir of [...root.slice(1).split('/'),token,...parts]) {
      const parent = handle;
      handle = await open('/proc/self/fd/'+parent.fd+'/'+dir,flags | constants.O_DIRECTORY);
      await parent.close();
    }
    const parent = handle;
    handle = await open('/proc/self/fd/'+parent.fd+'/'+file,flags);
    await parent.close();
    const info = await handle.stat();
    if (!info.isFile() || info.nlink !== 1)
      throw new AttachmentError('Bot API вернул ссылку или специальный файл.');
    const incomplete = new AttachmentError('Размер вложения не совпадает с данными Telegram. Загрузка прервана.');
    if (info.size !== size) throw incomplete;
    let received = 0;
    for await (const chunk of handle.createReadStream({signal,autoClose:false})) {
      received += chunk.length;
      if (received > size) throw incomplete;
      yield chunk as Buffer;
    }
    if (received !== size || (await handle.stat()).mtimeMs !== info.mtimeMs) throw incomplete;
  } finally { await handle.close(); }
}
