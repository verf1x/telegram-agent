import {localBytes, localTelegram} from './local.ts';
import {AttachmentError} from '../contracts.ts';
import type { ChatId, DraftOptions, GeneratedFile, OutgoingPart, SendOptions, TelegramTransport, TelegramUpdate } from '../contracts.ts';
import { AttachmentFileError, ATTACHMENT_LIMITS, RESPONSE_FILE_LIMITS } from '../contracts.ts';
import { formatText } from './format.ts';

export class TelegramError extends Error {
  readonly retryAfter: number | undefined;
  readonly permanent: boolean;
  readonly code: number;
  readonly richUnsupported: boolean;
  readonly topicMissing: boolean;
  readonly fileReason: string;
  constructor(code: number, description: string, retryAfter?: number, richUnsupported = false) {
    // Descriptions and network causes can include the URL, hence the bot token.
    super(`Telegram API: ${code || 'network error'}`);
    this.name = 'TelegramError';
    this.code = code;
    this.fileReason = code === 413 || /file (is )?too (big|large)|FILE_TOO_BIG/i.test(description)
      ? "Размер файла превышает предел Telegram."
      : /file_id|file identifier|FILE_REFERENCE/i.test(description) ? "Telegram не принял идентификатор файла."
      : code === 429 ? "Telegram ограничил частоту запросов."
      : code === 404 || code === 410 ? "Файл недоступен на сервере Telegram."
      : code === 400 ? "Telegram отклонил параметры запроса."
      : code >= 500 ? "Сервер Telegram временно недоступен."
      : code ? "Telegram отклонил запрос." : "Соединение с Bot API прервалось.";
    this.retryAfter = retryAfter;
    this.permanent = code >= 400 && code < 500 && ![408,409,429].includes(code);
    this.richUnsupported = richUnsupported;
    this.topicMissing = code === 400 && /TOPIC_ID_INVALID|TOPIC_DELETED|message thread not found|topic (not found|does not exist)/i.test(description);
  }
}

export class UnconfirmedDocument extends Error {
  constructor() { super("Telegram не подтвердил номер сообщения или размер отправленного файла."); }
}

export class TelegramApi implements TelegramTransport {
  readonly #token: string;
  readonly #baseUrl: string;
  readonly #fetch: typeof fetch;
  readonly #filesDir?:string;
  constructor(token: string, options: {filesDir?:string;baseUrl?:string;fetch?:typeof fetch} = {}) {
    this.#token = token;
    if (options.filesDir !== undefined)
      this.#filesDir = localTelegram(options.baseUrl ?? '',options.filesDir).filesDir;
    this.#baseUrl = (options.baseUrl ?? 'https://api.telegram.org').replace(/\/$/,'');
    this.#fetch = options.fetch ?? fetch;
  }
  async #call<T>(method: string, data: Record<string,unknown> | FormData, signal?: AbortSignal, timeoutMs=30_000): Promise<T> {
    const timeout = AbortSignal.timeout(timeoutMs);
    const combined = signal ? AbortSignal.any([signal,timeout]) : timeout;
    try {
      const response = await this.#fetch(`${this.#baseUrl}/bot${this.#token}/${method}`, {
        method:'POST', signal:combined, redirect:'error',
        ...(data instanceof FormData ? {body:data} : {headers:{'content-type':'application/json'},body:JSON.stringify(data)}),
      });
      const body = await response.json().catch(error=>{
        if (!response.ok) throw new TelegramError(response.status,'');
        throw error;
      }) as {ok?:boolean;result:T;error_code?:number;description?:string;parameters?:{retry_after?:number}};
      if (!response.ok || !body.ok) {
        const code = body.error_code ?? response.status;
        const description = body.description ?? '';
        const richUnsupported = method === 'sendRichMessage' && (
          code === 404 || code === 501 || (code === 400 && /parse|entity|format|rich.?message|markdown|formula|block|table|method.*not.*(found|supported)/i.test(description))
        );
        throw new TelegramError(code,description,body.parameters?.retry_after,richUnsupported);
      }
      return body.result;
    } catch (error) {
      if (error instanceof TelegramError) throw error;
      if (signal?.aborted) throw new DOMException('Telegram request aborted','AbortError');
      throw new TelegramError(0,'network error');
    }
  }
  async requireTopics(signal?: AbortSignal): Promise<void> {
    const bot = await this.#call<{has_topics_enabled?:boolean;allows_users_to_create_topics?:boolean}>('getMe',{},signal);
    if (!bot.has_topics_enabled || !bot.allows_users_to_create_topics)
      throw new Error('Включите Threaded Mode и управление темами пользователями в BotFather.');
  }
  getUpdates(options: {offset?:number;timeout:number;signal?:AbortSignal}): Promise<TelegramUpdate[]> {
    return this.#call('getUpdates',{offset:options.offset,timeout:options.timeout,allowed_updates:['message','edited_message','callback_query','stopped_message_generation']},options.signal,(options.timeout + 15) * 1000);
  }
  async sendDraft(chatId: ChatId, draftId: number, text: string, topicId: number, options: DraftOptions = {}): Promise<void> {
    // Match the final sendRichMessage. Plain paragraph content keeps incomplete Markdown literal.
    const type = options.thinking ? 'thinking' : 'paragraph';
    const accepted = await this.#call<boolean>('sendRichMessageDraft',{
      chat_id:chatId,message_thread_id:topicId,draft_id:draftId,can_stop:true,
      rich_message:{blocks:[{type,text}],skip_entity_detection:true},
    },options.signal,2500);
    if (accepted !== true) throw new TelegramError(0,'draft was not accepted');
  }
  async deleteMessage(chatId: ChatId, messageId: number, signal?: AbortSignal): Promise<void> {
    await this.#call('deleteMessage',{chat_id:chatId,message_id:messageId},signal,2500);
  }
  async *downloadStream(fileId:string, expected?:number, signal?:AbortSignal): AsyncGenerator<Uint8Array> {
    try {
      if (!this.#filesDir) throw new AttachmentError('Не настроена папка локального Bot API.');
      const file = await this.#call<{file_path:string;file_size?:number}>('getFile',{file_id:fileId},signal,1_200_000);
      const size = file.file_size ?? expected;
      if (size === undefined || !Number.isSafeInteger(size) || size < 0 || (expected !== undefined && expected !== size))
        throw new AttachmentError('Telegram не подтвердил размер вложения.');
      yield* localBytes(this.#filesDir,this.#token,file.file_path,size,signal);
    } catch (error) {
      signal?.throwIfAborted();
      if (error instanceof AttachmentError) throw error;
      if (error instanceof TelegramError) throw new AttachmentError(
        'Не удалось загрузить вложение. '+error.fileReason+(error.code ? ' Код '+error.code+'.' : ''));
      throw new AttachmentError('Не удалось прочитать вложение из папки локального Bot API.');
    }
  }
  async downloadFile(fileId: string, maxBytes: number, signal?: AbortSignal): Promise<Uint8Array> {
    const limit = Math.min(maxBytes,ATTACHMENT_LIMITS.fileBytes);
    if (!Number.isSafeInteger(limit) || limit <= 0) throw new AttachmentFileError('Недопустимый размер вложения.');
    // One deadline covers metadata, headers and the complete response stream.
    const deadline = AbortSignal.timeout(60_000);
    const combined = signal ? AbortSignal.any([signal,deadline]) : deadline;
    let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
    try {
      const file = await this.#call<{file_path?:string;file_size?:number}>('getFile',{file_id:fileId},combined);
      if (file.file_size !== undefined && (!Number.isSafeInteger(file.file_size) || file.file_size < 0 || file.file_size > limit)) throw new AttachmentFileError('Файл слишком большой. Разделите материалы на части.');
      const path = file.file_path;
      // Telegram paths are relative identifiers, never user-selected URLs or
      // filesystem paths. A narrow alphabet also excludes encoded traversal.
      if (typeof path !== 'string' || path.length > 1024 || !/^[a-zA-Z0-9_-]+(?:\/[a-zA-Z0-9_.-]+)+$/.test(path) || path.split('/').some(part=>part === '.' || part === '..')) throw new AttachmentFileError('Не удалось получить файл Telegram. Отправьте его повторно.');
      const response = await this.#fetch(`${this.#baseUrl}/file/bot${this.#token}/${path}`,{signal:combined,redirect:'error'});
      if (!response.ok || !response.body) { await response.body?.cancel(); throw new TelegramError(response.status,'download failed'); }
      const declared = response.headers.get('content-length');
      if (declared !== null && (!/^\d+$/.test(declared) || Number(declared) > limit || !Number.isSafeInteger(Number(declared)))) { await response.body.cancel(); throw new AttachmentFileError('Файл слишком большой. Разделите материалы на части.'); }
      reader = response.body.getReader();
      const chunks: Uint8Array[] = [];
      let size = 0;
      while (true) {
        const chunk = await reader.read();
        if (chunk.done) break;
        size += chunk.value.byteLength;
        if (size > limit) throw new AttachmentFileError('Файл слишком большой. Разделите материалы на части.');
        chunks.push(chunk.value);
      }
      return Buffer.concat(chunks,size);
    } catch (error) {
      if (signal?.aborted) throw new DOMException('Telegram request aborted','AbortError');
      if (error instanceof AttachmentFileError) throw error;
      if (error instanceof TelegramError) {
        if ([400, 404, 410, 413].includes(error.code)) {
          throw new AttachmentFileError('Telegram отклонил загрузку. Пришлите файл заново или уменьшите его размер.');
        }
        throw error;
      }
      throw new TelegramError(0,'download failed');
    } finally { await reader?.cancel().catch(()=>{}); reader?.releaseLock(); }
  }
  async sendText(chatId: ChatId, text: string, options: SendOptions = {}): Promise<number> {
    let id = 0;
    const parts = formatText(text);
    for (const [index, part] of parts.entries()) {
      if (part.kind === 'image') continue;
      const replyMarkup = index === parts.length - 1 ? options.reply_markup : undefined;
      const sent = await this.#call<{message_id:number}>('sendMessage',{chat_id:chatId,message_thread_id:options.message_thread_id,text:part.text,reply_markup:replyMarkup},options.signal);
      id = sent.message_id;
    }
    return id;
  }
  async sendFile(chatId: ChatId, file: GeneratedFile, options: SendOptions = {}): Promise<number> {
    if (!this.#filesDir && file.bytes.byteLength > RESPONSE_FILE_LIMITS.fileBytes) throw new TelegramError(413,'file too large');
    return this.sendStoredFile(chatId,{name:file.name,blob:new Blob([Buffer.from(file.bytes)],{type:file.mime})},options);
  }
  async sendStoredFile(chatId:ChatId,file:{name:string;blob:Blob},options:SendOptions={}):Promise<number> {
    if (!this.#filesDir && file.blob.size > RESPONSE_FILE_LIMITS.fileBytes) throw new TelegramError(413,'file too large');
    const form = new FormData();
    form.set('chat_id',String(chatId));
    if (options.message_thread_id !== undefined) form.set('message_thread_id',String(options.message_thread_id));
    form.set('document',file.blob,file.name.replace(/[\x00-\x1f\x7f/\\]/g,'_').slice(0,180) || 'document');
    form.set('disable_content_type_detection','true');
    if (options.reply_markup) form.set('reply_markup',JSON.stringify(options.reply_markup));
    const sent = await this.#call<{message_id:number;document?:{file_size?:number}}>('sendDocument',form,options.signal,this.#filesDir ? 1_200_000 : 120_000);
    if (!Number.isSafeInteger(sent?.message_id) || sent.message_id <= 0 ||
        (this.#filesDir && sent.document?.file_size !== file.blob.size))
      throw new UnconfirmedDocument();
    return sent.message_id;
  }
  async sendPart(chatId: ChatId, part: OutgoingPart, options: SendOptions = {}): Promise<number> {
    if (part.kind === 'text') return this.sendText(chatId,part.text,options);
    if (part.kind === 'rich') {
      try {
        const sent = await this.#call<{message_id:number}>('sendRichMessage',{chat_id:chatId,message_thread_id:options.message_thread_id,rich_message:{markdown:part.text},...(options.reply_markup ? {reply_markup:options.reply_markup} : {})},options.signal);
        return sent.message_id;
      } catch (error) {
        if (error instanceof TelegramError && error.richUnsupported) return this.sendText(chatId,part.text,options);
        throw error;
      }
    }
    if (part.kind !== 'image') throw new TelegramError(400,'invalid outgoing part');
    const bytes = Buffer.from(part.base64,'base64');
    if (part.mime !== 'image/png' || bytes.length < 24 || bytes.subarray(0,8).toString('hex') !== '89504e470d0a1a0a') throw new TelegramError(400,'invalid generated PNG');
    if (!this.#filesDir && bytes.length > RESPONSE_FILE_LIMITS.fileBytes) throw new TelegramError(413,'generated PNG exceeds image upload size');
    const width = bytes.readUInt32BE(16), height = bytes.readUInt32BE(20);
    if (!width || !height) throw new TelegramError(400,'invalid generated PNG dimensions');
    const photo = bytes.length <= 10 * 1024 * 1024 && width + height <= 10000 && Math.max(width,height) / Math.min(width,height) <= 20;
    const field = photo ? 'photo' : 'document';
    const form = new FormData();
    form.set('chat_id',String(chatId));
    if (options.message_thread_id !== undefined) form.set('message_thread_id',String(options.message_thread_id));
    form.set(field,new Blob([bytes],{type:'image/png'}),part.name.replace(/[^a-zA-Z0-9_.-]/g,'_').slice(0,120) || 'image.png');
    if (options.reply_markup) form.set('reply_markup',JSON.stringify(options.reply_markup));
    const sent = await this.#call<{message_id:number}>(photo ? 'sendPhoto' : 'sendDocument',form,options.signal,60_000);
    return sent.message_id;
  }
  async typing(chatId: ChatId, signal?: AbortSignal, topicId?: number): Promise<void> { await this.#call('sendChatAction',{chat_id:chatId,message_thread_id:topicId,action:'typing'},signal); }
  async createTopic(chatId: ChatId, name: string, signal?: AbortSignal): Promise<number> {
    const topic = await this.#call<{message_thread_id:number}>('createForumTopic',{chat_id:chatId,name},signal);
    return topic.message_thread_id;
  }
  async renameTopic(chatId: ChatId, topicId: number, name: string, signal?: AbortSignal): Promise<void> {
    await this.#call('editForumTopic',{chat_id:chatId,message_thread_id:topicId,name},signal);
  }
  async deleteTopic(chatId: ChatId, topicId: number, signal?: AbortSignal): Promise<void> {
    try { await this.#call('deleteForumTopic',{chat_id:chatId,message_thread_id:topicId},signal); }
    catch (error) { if (!(error instanceof TelegramError && error.topicMissing)) throw error; }
  }
  async answerCallback(id: string, text?: string, signal?: AbortSignal): Promise<void> { await this.#call('answerCallbackQuery',{callback_query_id:id,...(text ? {text} : {})},signal); }
}
