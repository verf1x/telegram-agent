/** Shared seams. Implementations must keep each user's dialog independent. */
export type UserId = number;
export type ChatId = number;

export interface DialogueAddress { userId: UserId; topicId?: number | undefined; }
export function dialogueKey(address: DialogueAddress): string {
  return `${address.userId}:${address.topicId ?? 0}`;
}

export interface TelegramUser {
  id: UserId;
  is_bot?: boolean;
  first_name?: string;
  username?: string;
}

export interface TelegramMessage {
  message_id: number;
  date: number;
  chat: { id: ChatId; type: string };
  from?: TelegramUser;
  text?: string;
  caption?: string;
  media_group_id?: string;
  message_thread_id?: number | undefined;
  forum_topic_created?: { name: string; is_name_implicit?: true };
  forum_topic_edited?: { name?: string };
  photo?: Array<{ file_id: string; width: number; height: number; file_size?: number }>;
  document?: { file_id: string; file_name?: string; mime_type?: string; file_size?: number };
}

export const ATTACHMENT_LIMITS = {
  files: 10,
  fileBytes: 20_000_000,
  batchBytes: 50_000_000,
  imageBytes: 6_000_000,
  textBytes: 500_000,
  albumQuietMs: 1500,
} as const;

/** Telegram references are durable; they are not local filesystem paths. */
export interface AttachmentRef {
  fileId: string;
  name: string;
  mime: string;
  size?: number;
  source: "photo" | "document";
}

export interface DownloadedAttachment {
  name: string;
  mime: string;
  bytes: Uint8Array;
}

/** Normalized images, decoded only inside the isolated reader. */
export interface InputImage {
  name: string;
  mime: "image/jpeg" | "image/png";
  base64: string;
}

export interface PreparedAttachment {
  name: string;
  text: string;
  images: InputImage[];
  /** The original is available in the document workspace when preparation did not produce inline content. */
  originalFileId?: string;
}

export interface AttachmentReader {
  prepare(files: DownloadedAttachment[], signal: AbortSignal): Promise<PreparedAttachment[]>;
}

export class AttachmentError extends Error {
  constructor(message: string) { super(message); this.name = "AttachmentError"; }
}

export class AttachmentFileError extends AttachmentError {}
export class AttachmentBatchError extends AttachmentError {}
export class AttachmentReaderUnavailableError extends AttachmentError {}

export class ModelContextError extends AttachmentError {
  constructor() {
    super("Задание превышает окно контекста модели. Сократите текст или разделите вложения.");
    this.name = "ModelContextError";
  }
}

export const GENERATED_IMAGE_LIMITS = {
  nativeImages: 4,
  imageBytes: 12_000_000,
  totalBytes: 24_000_000,
  dimension: 8192,
  pixels: 64_000_000,
} as const;

/** Only fixed, application-owned messages may be exposed to Telegram. */
export class ImageGenerationError extends Error {
  constructor(message: string) { super(message); this.name = "ImageGenerationError"; }
}

export interface TelegramCallbackQuery {
  id: string;
  from: TelegramUser;
  message?: TelegramMessage;
  data?: string;
}

/** Unknown update kinds are acknowledged by update_id and otherwise ignored. */
export interface TelegramUpdate {
  update_id: number;
  message?: TelegramMessage;
  edited_message?: TelegramMessage;
  callback_query?: TelegramCallbackQuery;
  stopped_message_generation?: {
    chat: TelegramMessage["chat"];
    message_thread_id?: number;
    draft_id: number;
  };
}

export interface InlineKeyboard {
  inline_keyboard: Array<Array<{ text: string; callback_data: string }>>;
}

/** JSON-safe: saved before delivery and replayed after restart in the same order. */
export type OutgoingPart =
  | { kind: "rich" | "text"; text: string }
  | { kind: "image"; base64: string; name: string; mime: string };

export interface SendOptions {
  message_thread_id?: number | undefined;
  reply_markup?: InlineKeyboard;
  signal?: AbortSignal;
}

export interface DraftOptions {
  thinking?: boolean;
  signal?: AbortSignal;
}

export interface StreamFile { chunks: AsyncIterable<Uint8Array>; name: string; mime: string; }
export interface GeneratedFile { bytes: Uint8Array; name: string; mime: string; }
export interface MaterialReference { id: string; name: string; }
export interface DialogueFile extends MaterialReference { mime: string; size: number; prepared?: true; }
export const RESPONSE_FILE_LIMITS = { files: 10, fileBytes: 50_000_000, dialogueBytes: 500_000_000 } as const;
export class ResponseFileError extends Error {
  constructor(message: string) { super(message); this.name = "ResponseFileError"; }
}

export interface TelegramTransport {
  sendStoredFile?(chatId:ChatId,file:{name:string;blob:Blob},options?:SendOptions):Promise<number>;
  sendFile?(chatId: ChatId, file: GeneratedFile, options?: SendOptions): Promise<number>;
  getUpdates(options: {
    offset?: number;
    timeout: number;
    signal?: AbortSignal;
  }): Promise<TelegramUpdate[]>;
  sendText(chatId: ChatId, text: string, options?: SendOptions): Promise<number>;
  sendDraft?(chatId: ChatId, draftId: number, text: string, topicId: number, options?: DraftOptions): Promise<void>;
  deleteMessage?(chatId: ChatId, messageId: number, signal?: AbortSignal): Promise<void>;
  sendPart(chatId: ChatId, part: OutgoingPart, options?: SendOptions): Promise<number>;
  typing(chatId: ChatId, signal?: AbortSignal, topicId?: number | undefined): Promise<void>;
  createTopic(chatId: ChatId, name: string, signal?: AbortSignal): Promise<number>;
  renameTopic(chatId: ChatId, topicId: number, name: string, signal?: AbortSignal): Promise<void>;
  deleteTopic(chatId: ChatId, topicId: number, signal?: AbortSignal): Promise<void>;
  answerCallback(id: string, text?: string, signal?: AbortSignal): Promise<void>;
  downloadStream?(fileId:string, expected?:number, signal?:AbortSignal): AsyncIterable<Uint8Array>;
  downloadFile?(fileId: string, maxBytes: number, signal?: AbortSignal): Promise<Uint8Array>;
}

/** Validated output bytes from isolated computations or native image generation. */
export interface GeneratedImage {
  bytes: Uint8Array;
  name: string;
  mime: string;
}

export const DEFAULT_MODEL_SELECTION = { model: "gpt-6.2-sol", effort: "medium" } as const;

/** Only fixed, application-owned messages may be exposed to Telegram. */
export class ModelSelectionError extends Error {
  constructor(message: string) { super(message); this.name = "ModelSelectionError"; }
}

export function isUserFacingRequestError(error: unknown) {
  return error instanceof AttachmentError ||
    error instanceof ImageGenerationError ||
    error instanceof ModelSelectionError ||
    error instanceof ResponseFileError;
}

export interface ModelSelection {
  model: string;
  effort: string;
}

/** Completed conversation only; used to rebuild a thread after interrupted work. */
export interface ConversationMessage {
  role: "user" | "assistant";
  text: string;
  attachments?: PreparedAttachment[];
  materials?: MaterialReference[];
  /** IDs of saved generated images in delivery order. */
  imageIds?: string[];
}

export interface SummaryRequest extends ModelSelection {
  summary?: string;
  text: string;
  signal: AbortSignal;
}

export interface ModelInfo {
  id: string;
  displayName?: string;
  supportedEfforts: string[];
  defaultEffort?: string;
}

export interface EngineHealth {
  available: boolean;
  detail?: string;
}

export interface ModelRequest extends ModelSelection {
  requestId?: string;
  userId: UserId;
  topicId?: number | undefined;
  threadId?: string;
  text: string;
  history?: ConversationMessage[];
  summary?: string;
  attachments?: PreparedAttachment[];
  files?: DialogueFile[];
  workspace?: () => {work:string; originals:string} | undefined;
  readFile?: (id: string) => Uint8Array;
  /** Persist each completed file before the agent continues or the request ends. */
  onStreamFile?: (file:StreamFile) => Promise<DialogueFile>;
  onFile?: (file: GeneratedFile) => Promise<DialogueFile>;
  onProgress?: (progress: ModelProgress) => void;
  signal: AbortSignal;
  /** Await persistence of the thread before continuing the request. */
  onThread: (threadId: string) => void | Promise<void>;
}

export type ModelProgress =
  | { kind: "text"; delta: string }
  | { kind: "stage"; stage: "responding" | "computing" | "documents" | "images" | "searching" };

export class RequestStopped extends Error {
  constructor() { super("User stopped the task"); }
}

export interface ModelResponse {
  text: string;
  threadId: string;
  images: GeneratedImage[];
  fileIds?: string[];
  contextPressure?: boolean;
  /** A failed turn or tool can still produce files or images worth delivering. */
  incomplete?: true;
}

export interface ModelEngine {
  restrict?(allowed:readonly number[]):Promise<void>;
  run(request: ModelRequest): Promise<ModelResponse>;
  restoreStoppedThread?(threadId: string, requestId: string, address: DialogueAddress): Promise<boolean>;
  summarize(request: SummaryRequest): Promise<string>;
  generateTopicTitle(text: string, signal: AbortSignal): Promise<string | undefined>;
  listModels(signal?: AbortSignal): Promise<ModelInfo[]>;
  deleteThread(threadId: string): Promise<void>;
  bindLegacyThread(threadId: string, address: DialogueAddress): Promise<void>;
  health(signal?: AbortSignal): Promise<EngineHealth>;
  close(): Promise<void>;
}

export interface BotConfig {
  localTelegram?: import("./telegram/local.ts").LocalTelegram;
  botToken: string;
  ownerId: UserId;
  allowedUserIds: UserId[];
  databasePath: string;
  runtimeDir: string;
  maxConcurrentRequests: number;
  requestTimeoutMs: number;
  dialogueFileBytes?: number;
  pollTimeoutSeconds: number;
  defaultModel: typeof DEFAULT_MODEL_SELECTION.model;
  defaultEffort: typeof DEFAULT_MODEL_SELECTION.effort;
}

/** Invalid snapshots pause new work and delivery. lastValid permits owner diagnostics. */
export type ConfigSnapshot =
  | { valid: true; config: BotConfig }
  | { valid: false; error: string; lastValid?: BotConfig };

export interface ConfigSource {
  snapshot(): ConfigSnapshot;
  /** Subscribe to validated reloads; the returned function stops this subscription. */
  watch?(listener: (snapshot: ConfigSnapshot) => void): () => void;
}

export interface Bot {
  /** Accept one Telegram update; request processing may continue after acceptance. */
  handleUpdate(update: TelegramUpdate): Promise<void>;
  /** Recover interrupted work and saved deliveries; never rerun model requests. */
  recover(): Promise<void>;
  /** Wait for all currently accepted processing and delivery work. */
  drain(): Promise<void>;
}
