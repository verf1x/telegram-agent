import { readFileSync, realpathSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';

const [, , path, id] = process.argv;
if (!path || !/^[1-9]\d*$/.test(id ?? '') || !Number.isSafeInteger(Number(id))) {
  throw new Error('Укажите путь к существующей базе и Telegram ID пользователя.');
}
const style = readFileSync(new URL('../prompts/tsundere.txt', import.meta.url), 'utf8').trim();
if (!style) throw new Error('Файл роли пуст.');
const db = new DatabaseSync(realpathSync(path));
try {
  if (!db.prepare('SELECT 1 FROM dialogues WHERE user_id=?').get(Number(id))) {
    throw new Error('У пользователя нет диалогов в этой базе.');
  }
  const result = db.prepare('INSERT INTO metadata(key,value) VALUES(?,?) ON CONFLICT(key) DO NOTHING')
    .run(`chat_style:${id}`, style);
  console.log(result.changes ? 'Стиль сохранён.' : 'У пользователя уже есть стиль. Оставил его без изменений.');
} finally {
  db.close();
}
