import { randomBytes, randomUUID } from "node:crypto";
import { setImmediate } from "node:timers/promises";
import type {
  DialogueAddress,
  AttachmentRef,
  MaterialReference,
  StreamFile,
  Steer,
  PreparedAttachment,
  DialogueFile,
  ConversationMessage,
  Bot,
  BotConfig,
  ConfigSource,
  ConfigSnapshot,
  ModelEngine,
  ModelInfo,
  ModelSelection,
  OutgoingPart,
  SendOptions,
  InlineKeyboard,
  TelegramMessage,
  TelegramTransport,
  TelegramUpdate,
} from "./contracts.ts";
import {
  dialogueKey,
  ATTACHMENT_LIMITS,
  RESPONSE_FILE_LIMITS,
  AttachmentError,
  AttachmentFileError,
  PhotoInputError,
  ModelSelectionError,
  ResponseFileError,
  RequestStopped,
  isUserFacingRequestError,
} from "./contracts.ts";
import { BROADCAST_CALLBACK, BROADCAST_COMMAND, BroadcastController } from "./broadcast.ts";
import { formatAnswer, formatText } from "./telegram/format.ts";
import { DraftRateLimit, RequestPreview, STOP_CALLBACK } from "./telegram/preview.ts";
import { TelegramError, UnconfirmedDocument } from "./telegram/transport.ts";
import { dialogueOperations, isSteerPending, SqliteStore, StoredDialogueError, StoredFileUnavailableError } from "./store.ts";
import type { AttachmentTask, DialogueState, QueuedTask, TaskSource } from "./store.ts";
import { DEFAULT_TOPIC_TITLE, GENERIC_TOPIC_TITLE, safeTopicTitle, topicTitleInput } from "./topic-title.ts";
import { canStart, diskFull, GiB, type Resources } from "./resources.ts";

interface ActiveTurn {
  steer: Steer;
  files: DialogueFile[];
  config: BotConfig;
  pending: Set<Promise<void>>;
}

function preparedAttachment(ref: AttachmentRef, id: string, workspaceOnly = false): PreparedAttachment {
  return {name: ref.name, originalFileId: id, text: "", images: [],
    ...(ref.source === "photo" && !workspaceOnly ? {photo: true} : {})};
}

interface Dependencies {
  resources?: (config: BotConfig) => Resources;
  config: ConfigSource;
  store: SqliteStore;
  engine: ModelEngine;
  telegram: TelegramTransport;
}
const NO_SPACE = "На диске нет места. Прежние материалы сохранены.";
const REPEAT_CALLBACK = "repeat:";
const REASONING_LEVELS: readonly string[] = ["low", "medium", "high"];
const ASTRA = "gpt-6.3-astra";
function canChooseModel(id: number, config: BotConfig): boolean {
  return id === config.ownerId || id === config.astraUserId;
}
function modelLevels(id: number, model: string, config: BotConfig): readonly string[] {
  if (model === ASTRA) return canChooseModel(id, config) ? ["low", "medium"] : [];
  return id === config.ownerId || model === config.defaultModel ? REASONING_LEVELS : [];
}
const RECOVERY_PROMPT = "Обработка прервалась. Неизвестно, завершил ли Codex задание. Повторить его или перейти к следующему?";
const OPEN_TOPIC = "Откройте или создайте тему в личном чате и отправьте запрос в ней. Каждая тема хранит отдельный диалог.";
const BUSY =
  "Запрос ещё обрабатывается или доставляется. Дождитесь завершения и повторите сообщение.";
function taskText(sources: TaskSource[] = []): string {
  return sources.map(source => source.text).filter(text => text.trim()).join("\n\n");
}
function pendingSources(pending: NonNullable<DialogueState["pending"]>): TaskSource[] {
  return pending.sources ?? pending.captions?.map(text => ({ text })) ?? [];
}
function clearPendingPrompt(pending: NonNullable<DialogueState["pending"]>): void {
  delete pending.sources;
  delete pending.captions;
  delete pending.readyAt;
  delete pending.albumId;
}
function attachmentName(name: string): string {
  return name.replace(/[\x00-\x1f\x7f]/g, "_").slice(0, 180);
}
function attachmentWarnings(task: AttachmentTask): string[] {
  return (task.attachments ?? []).flatMap((ref, index) => {
    const reason = task.excludedAttachments?.[index];
    return reason ? [`«${attachmentName(ref.name)}»: ${reason}`] : [];
  });
}
export function createBot(deps: Dependencies): BotController {
  return new BotController(deps);
}
export class BotController implements Bot {
  private readonly deps: Dependencies;
  private readonly stylePrompts = new Map<number, {key: string; expires: number}>();
  private readonly slots = new Map<string, "starting" | "running">();
  private readonly jobs = new Map<string, Promise<void>>();
  private readonly controlJobs = new Set<Promise<void>>();
  private readonly controlAbort = new AbortController();
  private readonly broadcasts: BroadcastController;
  private readonly topicControls = new Map<string, AbortController>();
  private readonly topicTitles = new Map<string, AbortController>();
  // At most one background naming turn, outside the slots reserved for user requests.
  private turns = new Map<string, ActiveTurn>();
  private topicTitleQueue = Promise.resolve();
  private readonly preparing = new Set<string>();
  private readonly controllers = new Map<string, AbortController>();
  private readonly previews = new Map<string, RequestPreview>();
  private readonly draftRateLimit = new DraftRateLimit();
  private readonly previewCleanups = new Set<string>();
  private readonly albums = new Map<string, { timer: ReturnType<typeof setTimeout>; done: Promise<void>; resolve: () => void }>();
  private readonly offlineNotified = new Set<string>();
  private readonly unsubscribeConfig: (() => void) | undefined;
  private readonly unsubscribeWork: () => void;
  private retryTimer: ReturnType<typeof setTimeout> | undefined;
  private retryAt = Infinity;
  private resumeQueued = false;
  private recovering = false;
  private readonly dialogueRetries = new Map<string, number>();
  private readonly previewRetries = new Map<string, number>();
  private closed = false;
  private backgroundErrorReported = false;
  private pendingReload: ConfigSnapshot | undefined;
  private readonly pickerRevision = new Map<string, number>();
  private readonly picker = new Map<
    string,
    { model: string; effort?: string; key: string }
  >();
  constructor(deps: Dependencies) {
    this.deps = deps;
    this.broadcasts = new BroadcastController({ ...deps, signal: this.controlAbort.signal, wake: () => this.resume() });
    this.unsubscribeWork = deps.store.watchWork(() => this.resume());
    this.unsubscribeConfig = deps.config.watch?.((snapshot) => { this.pendingReload = snapshot; this.resume(); });
  }
  private allowed(userId: number, config: BotConfig): boolean {
    return userId === config.ownerId || config.allowedUserIds.includes(userId);
  }
  private busy(state: DialogueState): boolean {
    return Boolean(
      state.request || state.queue?.length ||
      dialogueOperations(state).length ||
      this.jobs.has(dialogueKey(state)),
    );
  }
  async handleUpdate(update: TelegramUpdate): Promise<void> {
    if (this.closed || update.update_id < this.deps.store.offset) return;
    try { await this.processUpdate(update); }
    catch (error) {
      if (diskFull(error)) {
        const message = update.callback_query?.message ?? update.message ?? update.edited_message;
        this.warnOwner();
        if (message?.chat.type === "private" && this.failedUpdate !== update.update_id) {
          this.failedUpdate = update.update_id;
          this.control(() => this.safeText({userId:message.chat.id,topicId:message.message_thread_id}, NO_SPACE + " Бот повторит запись."));
        }
        throw error; // Keep Telegram offset unchanged.
      }
      if (!(error instanceof StoredDialogueError)) throw error;
      this.deps.store.accept(update.update_id);
    }
  }
  private async processUpdate(update: TelegramUpdate): Promise<void> {
    const snapshot = this.deps.config.snapshot();
    const config = snapshot.valid ? snapshot.config : snapshot.lastValid;
    const stopped = update.stopped_message_generation;
    if (stopped) {
      const address = {userId: stopped.chat.id, topicId: stopped.message_thread_id};
      const preview = this.previews.get(dialogueKey(address));
      if (snapshot.valid && stopped.chat.type === "private" && address.topicId &&
          this.allowed(address.userId, snapshot.config) && preview?.draftId === stopped.draft_id)
        this.stopRequest(address, preview.requestId, update.update_id);
      else this.deps.store.accept(update.update_id);
      return;
    }
    const callback = update.callback_query;
    const message = callback?.message ?? update.edited_message ?? update.message;
    const from = callback?.from ?? message?.from;
    if (update.message && !callback && message?.chat.type === "private" && message.message_thread_id &&
        (message.forum_topic_created || message.forum_topic_edited)) {
      const address = {userId: message.chat.id, topicId: message.message_thread_id};
      const created = message.forum_topic_created;
      if (created && snapshot.valid && this.allowed(address.userId, snapshot.config)) {
        if (created.name === "Предыдущий диалог" && this.deps.store.get(address.userId).migration) {
          this.deps.store.moveLegacy(address.userId, address.topicId);
          this.deps.store.accept(update.update_id);
        } else if (created.name === "Предыдущий диалог") {
          // The createTopic response can arrive before the migration service event.
          this.deps.store.accept(update.update_id);
        } else {
          const eligible = created.name === DEFAULT_TOPIC_TITLE || created.is_name_implicit === true;
          this.deps.store.acceptTopicCreation(update.update_id, address, eligible);
        }
      } else if (message.forum_topic_edited?.name !== undefined) {
        const state = this.deps.store.get(address);
        this.topicTitles.get(dialogueKey(address))?.abort();
        if (state.autoNameTopic) {
          delete state.autoNameTopic;
          this.deps.store.accept(update.update_id, state);
        } else this.deps.store.accept(update.update_id);
      } else this.deps.store.accept(update.update_id);
      return;
    }
    if (
      !config ||
      !message ||
      message.chat.type !== "private" ||
      from?.id !== message.chat.id ||
      !this.allowed(from.id, config)
    ) {
      this.deps.store.accept(update.update_id);
      return;
    }
    const userId = from.id;
    const address: DialogueAddress = {userId, ...(message.message_thread_id ? {topicId: message.message_thread_id} : {})};
    if (!snapshot.valid) {
      this.deps.store.accept(update.update_id);
      if (
        update.message && !callback &&
        userId === config.ownerId &&
        /^\/status(?:@\w+)?(?:\s|$)/.test(message.text ?? "")
      )
        this.control(() => this.safeText(
          address,
          `Работа приостановлена: ${snapshot.error}`,
          true,
        ));
      return;
    }
    if (callback) {
      const data = callback.data;
      if (data?.startsWith("queue:")) {
        const answer = this.queueCallback(address, data, update.update_id);
        this.control(() => this.deps.telegram.answerCallback(callback.id, answer, this.controlAbort.signal));
        return;
      }
      if (data?.startsWith(STOP_CALLBACK)) {
        const stopped = this.stopRequest(address, data.slice(STOP_CALLBACK.length), update.update_id);
        this.control(() => this.deps.telegram.answerCallback(callback.id, stopped ? "Задание остановлено" : "Задание уже завершилось", this.controlAbort.signal));
        return;
      }
      if (data?.startsWith(REPEAT_CALLBACK)) {
        const text = this.repeatTask(address, data, config, update.update_id);
        this.control(() => this.deps.telegram.answerCallback(callback.id, text, this.controlAbort.signal));
        return;
      }
      if (data?.startsWith(BROADCAST_CALLBACK)) {
        const answer = this.broadcasts.confirm(address, config.ownerId, data, update.update_id);
        if (answer) this.control(() => this.deps.telegram.answerCallback(callback.id, answer, this.controlAbort.signal));
        return;
      }
      if (callback.data?.startsWith("delete:")) {
        this.deleteCallback(address, callback.id, callback.data, update.update_id);
        return;
      }
      this.deps.store.accept(update.update_id);
      if (data?.startsWith("pick:")) {
        this.bumpPicker(address);
        this.control(() => this.modelCallback(address, callback.id, data, config));
      }
      return;
    }
    if (update.edited_message) {
      if (address.topicId) this.editTask(address, message, update.update_id);
      else this.deps.store.accept(update.update_id);
      return;
    }
    const styleText = message.text?.trim() ?? "";
    const style = /^\/style(?:@\w+)?(?:\s+([\s\S]*))?$/i.exec(styleText);
    if (userId !== config.styleUserId) {
      this.stylePrompts.delete(userId);
      if (style) {
        this.deps.store.accept(update.update_id);
        return;
      }
    }
    const pending = this.stylePrompts.get(userId);
    if (style || (pending && pending.key === dialogueKey(address) && styleText)) {
      this.stylePrompts.delete(userId);
      const reply = (result: string) => this.control(() => this.safeText(address, result));
      if (style && !style[1]) {
        this.deps.store.accept(update.update_id);
        this.stylePrompts.set(userId, {key: dialogueKey(address), expires: Date.now() + 300_000});
        reply("В течение 5 минут пришлите сюда одним сообщением, как мне с вами общаться. Стиль изменится во всех ваших темах. /style reset — сбросить стиль. /cancel — отменить.");
        return;
      }
      if (!style && styleText === "/cancel") {
        this.deps.store.accept(update.update_id);
        reply("Стиль не изменился.");
        return;
      }
      if (style || (pending && pending.expires > Date.now() && !styleText.startsWith("/"))) {
        const value = style?.[1] === "reset" ? "" : style?.[1] ?? styleText;
        this.deps.store.acceptChatStyle(update.update_id, userId, value);
        reply(value ? "Сохранил стиль для всех ваших тем." : "Вернул обычный стиль во всех ваших темах.");
        return;
      }
    }
    const broadcast = BROADCAST_COMMAND.exec(message.text ?? "");
    if (broadcast) {
      this.deps.store.accept(update.update_id);
      const text = message.text?.slice(broadcast[0].length + 1) ?? "";
      this.control(() => this.broadcasts.preview(address, config, text));
      return;
    }
    if (message.forum_topic_edited) {
      this.deps.store.accept(update.update_id);
      return;
    }
    this.startLegacyMigrations(userId);
    if (!address.topicId) {
      this.deps.store.accept(update.update_id);
      const command = /^\/(start|help|status|users)(?:@\w+)?(?:\s|$)/.exec(message.text ?? "")?.[1];
      if (command) this.control(() => this.command(command, {userId, history: []}, config));
      else this.control(() => this.safeText(address, OPEN_TOPIC));
      return;
    }
    const photo = message.photo?.at(-1), document = message.document;
    const ref: AttachmentRef | undefined = document
      ? {
          fileId: document.file_id,
          name: document.file_name ?? "document",
          mime: document.mime_type ?? "application/octet-stream",
          ...(document.file_size === undefined ? {} : { size: document.file_size }),
          source: "document",
        }
      : photo
        ? {
            fileId: photo.file_id,
            name: `photo-${message.message_id}.jpg`,
            mime: "image/jpeg",
            ...(photo.file_size === undefined ? {} : { size: photo.file_size }),
            source: "photo",
          }
        : undefined;
    if (!message.text && !ref) {
      this.deps.store.accept(update.update_id);
      this.control(() => this.safeText(address, "Отправьте текст, фото или файл."));
      return;
    }
    const state = this.deps.store.get(address);
    if (from.username) state.username = from.username;
    const command = /^\/(\w+)(?:@\w+)?(?:\s|$)/
      .exec(message.text ?? "")?.[1]
      ?.toLowerCase();
    if (command) {
      if (command === "retry") {
        this.retryAttachments(state, config, update.update_id);
        return;
      }
      if (command === "delete") {
        if (state.deleting) {
          this.deps.store.accept(update.update_id);
          this.control(() => this.safeText(address, state.deleting?.error ?? "Удаление ещё выполняется."));
        } else {
          const token = randomBytes(8).toString("hex");
          state.deleteConfirmation = {token, expires: Date.now() + 300_000};
          this.deps.store.accept(update.update_id, state);
          this.control(() => this.confirmDelete(state, token));
        }
        return;
      }
      if (command === "new" && !state.deleting) {
        this.beginClear(state, update.update_id, false);
        return;
      }
      if (command === "text" && !this.busy(state) && state.lastResponse) {
        this.invalidatePicker(address);
        state.delivery = { parts: formatText(state.lastResponse), next: 0 };
        this.deps.store.accept(update.update_id, state);
        this.launch(address, () => this.deliver(address));
        return;
      }
      this.deps.store.accept(update.update_id, state);
      if (command === "model" && !this.busy(state))
        this.invalidatePicker(address);
      this.control(() => this.command(command, state, config));
      return;
    }
    if (state.deleting || state.reset || state.legacyBinding) {
      this.deps.store.accept(update.update_id, state);
      this.control(() => this.safeText(address, BUSY));
      return;
    }
    if (state.pending?.readyAt && (!message.media_group_id || message.media_group_id !== state.pending.albumId)) {
      this.cancelAlbum(state);
      const sources = pendingSources(state.pending);
      if (taskText(sources)) this.dispatch(state, sources, config);
      else clearPendingPrompt(state.pending);
    }
    if (ref) {
      const fileTooLarge = ref.size !== undefined && (
        !Number.isSafeInteger(ref.size) || ref.size < 0 || (!config.localTelegram && ref.size > ATTACHMENT_LIMITS.fileBytes)
      );
      if (fileTooLarge) {
        this.cancelAlbum(address);
        if (message.media_group_id) {
          state.pending ??= {refs: []};
          state.pending.blockedAlbumId = message.media_group_id;
        }
        if (state.pending) {
          clearPendingPrompt(state.pending);
          state.pending.awaitingTask = true;
        }
        this.deps.store.accept(update.update_id, state);
        const reason = "Проверьте размер файла. Облачный Telegram Bot API принимает загрузки до 20 МБ.";
        const remaining = state.pending?.refs.length ? " Отправьте текст задания, чтобы продолжить с принятыми файлами." : "";
        this.control(() => this.safeText(address, `Файл «${attachmentName(ref.name)}» отклонён. ${reason}${remaining}`));
        return;
      }
      state.pending ??= { refs: [] };
      state.pending.refs.push(ref);
    }
    const blockedAlbum = message.media_group_id && message.media_group_id === state.pending?.blockedAlbumId;
    const text = message.text ?? (blockedAlbum ? undefined : message.caption);
    if (state.pending) {
      const collectingAlbum = ref && !blockedAlbum && (message.media_group_id || state.pending.readyAt);
      if (text?.trim() || collectingAlbum) delete state.pending.awaitingTask;
      if (text?.trim() || collectingAlbum)
        (state.pending.sources ??= pendingSources(state.pending)).push({ messageId: message.message_id, text: text ?? "" });
      if (collectingAlbum && message.media_group_id) {
        state.pending.albumId = message.media_group_id;
        state.pending.readyAt = Date.now() + ATTACHMENT_LIMITS.albumQuietMs;
      }
      if (state.pending.readyAt) {
        this.deps.store.accept(update.update_id, state);
        this.scheduleAlbum(address, state.pending.readyAt);
        return;
      }
    }
    if (!text?.trim()) {
      this.deps.store.accept(update.update_id, state);
      this.control(() => this.safeText(address, "Материалы сохранены. Отправьте текст задания; /new — удалить материалы."));
      return;
    }
    this.dispatch(state, state.pending?.sources ?? [{ messageId: message.message_id, text }], config, update.update_id);
  }
  private dispatch(
    state: DialogueState,
    sources: TaskSource[],
    config: BotConfig,
    updateId?: number,
  ): void {
    const task = {
      id: randomUUID(),
      sources,
      text: taskText(sources),
      ...(state.pending?.refs.length ? {attachments: state.pending.refs, savedAttachments: state.pending.savedFiles ?? {}} : {}),
    };
    delete state.pending;
    if (this.atCapacity(config) || this.busy(state)) {
      delete state.clearQueueToken;
      const active = state.request;
      const target = active && !active.stopped && !active.revoked && active.phase !== "unknown"
        ? {targetRequestId: active.id} : {};
      (state.queue ??= []).push({...task, ...target, noticePending: true});
      if (updateId === undefined) this.deps.store.put(state);
      else this.deps.store.accept(updateId, state);
      if (this.full) this.control(() => this.safeText(state, NO_SPACE + " Задание ждёт в очереди."));
      this.control(() => this.queueNotice(state, task.id));
      return;
    }
    this.activate(state, task);
    this.startRequest(state, config, updateId, true);
  }
  private async queueNotice(address: DialogueAddress, id: string): Promise<void> {
    const snapshot = this.deps.config.snapshot();
    if (this.closed || !snapshot.valid || !this.allowed(address.userId, snapshot.config)) return;
    const queue = this.deps.store.findDialogue(address)?.queue;
    const index = queue?.findIndex(task => task.id === id) ?? -1;
    const item = queue?.[index];
    if (!item) return;
    const pending = isSteerPending(item);
    const choice = item.steer === "unknown" || item.steer === "separate";
    const text = item.steer === "unknown" ? "Неизвестно, принял ли Codex уточнение. Если отправить отдельно, оно может повториться."
      : choice ? "Не удалось уточнить исходное задание. Отправить сообщение отдельно?"
      : pending ? "Передаю уточнение."
      : `Место в очереди: ${index + 1}.`;
    await this.deps.telegram.sendText(address.userId, text, {
      signal: this.topicSignal(address), message_thread_id: address.topicId,
      ...(!pending ? {reply_markup: {inline_keyboard: [
        ...(choice ? [[{text: "Отправить отдельно", callback_data: "queue:send:" + id}]]
          : item.targetRequestId ? [[{text: "Уточнить текущее", callback_data: "queue:steer:" + id}]] : []),
        [{text: "Отменить", callback_data: "queue:cancel:" + id},
        {text: "Очистить очередь", callback_data: "queue:clear:" + id},
      ]]}} : {}),
    });
    this.previews.get(dialogueKey(address))?.refresh();
    const current = this.deps.store.findDialogue(address);
    const task = current?.queue?.find(item => item.id === id);
    if (current && task?.noticePending && task.steer === item.steer) {
      delete task.noticePending;
      this.deps.store.put(current);
    }
  }
  private activate(state: DialogueState, {sources, noticePending, steer, targetRequestId, ...task}: QueuedTask): void {
    state.latestTask = {sources, historyIndex: state.history.length};
    state.request = {...task, started: Date.now(), phase: "preparing"};
  }
  private releaseWaiting(address: DialogueAddress, requestId: string): void {
    const state = this.deps.store.get(address);
    for (const task of state.queue ?? []) {
      if (task.targetRequestId !== requestId || task.steer !== "waiting") continue;
      task.steer = "separate";
      task.noticePending = true;
      this.deps.store.put(state);
      this.control(() => this.queueNotice(address, task.id));
    }
  }

  private sendWaiting(address: DialogueAddress, requestId: string): void {
    const turn = this.turns.get(requestId);
    const signal = this.controllers.get(dialogueKey(address))?.signal;
    if (!turn || !signal || signal.aborted) return;
    const state = this.deps.store.get(address);
    for (const task of state.queue ?? []) {
      if (task.targetRequestId !== requestId || task.steer !== "waiting") continue;
      task.steer = "sending";
      this.deps.store.put(state);
      const job = this.transferClarification(address, task, requestId, turn, signal);
      turn.pending.add(job);
      this.control(() => job.finally(() => turn.pending.delete(job)));
    }
  }

  private async transferClarification(address: DialogueAddress, task: QueuedTask, requestId: string,
    turn: ActiveTurn, signal: AbortSignal): Promise<void> {
    let outcome: Awaited<ReturnType<Steer>>;
    try {
      const attachments: PreparedAttachment[] = [];
      for (const ref of task.attachments ?? []) {
        const saved = task.savedAttachments;
        const id = await this.loadAttachment(address, requestId, task.id, ref,
          saved && Object.hasOwn(saved, ref.fileId) ? saved[ref.fileId] : undefined, turn.config, signal);
        attachments.push(preparedAttachment(ref, id));
      }
      this.ensureActive(address, requestId, signal);
      const ids = new Set(attachments.map(a => a.originalFileId));
      const files = ids.size ? this.deps.store.listFiles(address).filter(file => ids.has(file.id)) : [];
      if (files.length !== ids.size) throw new StoredFileUnavailableError();
      if (files.length) {
        turn.files.push(...files);
        this.deps.store.workspace(address, requestId, turn.files);
      }
      outcome = await this.abortable(turn.steer({text: task.text, attachments, files,
        readFile: id => {
          if (!ids.has(id)) throw new StoredFileUnavailableError();
          return this.deps.store.readFile(address, id);
        },
      }), signal).catch(() => "unknown" as const);
    } catch (error) {
      if (diskFull(error) && !this.closed && !signal.aborted) {
        this.warnOwner();
        this.control(() => this.safeText(address, NO_SPACE));
      }
      outcome = "unavailable";
    }
    if (this.closed) return;
    const current = this.deps.store.get(address);
    const item = current.queue?.find(q => q.id === task.id);
    if (item?.steer !== "sending") return;
    if (outcome === "accepted") {
      if (current.request?.id === requestId) {
        current.request.text += "\n\n" + task.text;
        current.latestTask?.sources.push(...task.sources);
        if (item.attachments?.length) {
          (current.request.attachments ??= []).push(...item.attachments);
          current.request.savedAttachments = {...current.request.savedAttachments, ...item.savedAttachments};
        }
      }
      current.queue = current.queue!.filter(q => q !== item);
      if (!current.queue.length) delete current.queue;
      this.deps.store.put(current);
      this.control(() => this.safeText(address, "Codex принял уточнение."));
    } else {
      item.steer = outcome === "unknown" ? "unknown" : "separate";
      item.noticePending = true;
      this.deps.store.put(current);
      this.control(() => this.queueNotice(address, item.id));
    }
  }

  private queueCallback(address: DialogueAddress, data: string, updateId: number): string {
    const state = this.deps.store.get(address);
    const [, action, id] = data.split(":");
    const queue = state.queue;
    const index = queue?.findIndex(task => task.id === id) ?? -1;
    let answer: string | undefined;
    const request = state.request;
    if (request?.phase === "unknown" && id === request.id &&
        (data === "queue:retry:" + id || data === "queue:skip:" + id)) {
      const delivery = state.delivery;
      if (delivery?.buttonAt !== undefined) {
        delivery.parts.splice(delivery.buttonAt, 1);
        delete delivery.buttonAt;
        if (delivery.next >= delivery.parts.length) delete state.delivery;
      }
      if (action === "retry") {
        state.request = {...request, id: randomUUID(), started: Date.now(), phase: "preparing"};
        answer = "Повторю задание.";
      } else {
        this.hideFiles(state, Object.values(request.savedAttachments ?? {}));
        if (!request.repeat) delete state.latestTask;
        delete state.request;
        answer = "Задание пропущено.";
      }
    } else if (queue?.length && id && data === `queue:${action}:${id}`) {
      const task = queue[index];
      const transmitting = queue.some(isSteerPending);
      if (action === "steer" && task?.targetRequestId && !task.steer) {
        const active = request?.id === task.targetRequestId && !request.stopped && !request.revoked && request.phase !== "unknown";
        task.steer = active ? "waiting" : "separate";
        delete state.clearQueueToken;
        if (!active) task.noticePending = true;
        this.deps.store.accept(updateId, state);
        if (active) this.sendWaiting(state, task.targetRequestId);
        else this.control(() => this.queueNotice(address, id));
        return active ? "Передаю уточнение." : "Исходное задание завершилось.";
      }
      if (action === "send" && (task?.steer === "unknown" || task?.steer === "separate")) {
        delete task.steer;
        delete task.targetRequestId;
        delete task.noticePending;
        answer = "Задание в очереди.";
      } else if (action === "cancel" && task && !isSteerPending(task)) {
        this.hideFiles(state, Object.values(task.savedAttachments ?? {}));
        queue.splice(index, 1);
        if (!queue.length) delete state.queue;
        delete state.clearQueueToken;
        answer = "Задание отменено.";
      } else if (action === "clear" && index >= 0 && !transmitting) {
        const token = state.clearQueueToken = randomUUID();
        this.deps.store.accept(updateId, state);
        this.control(() => this.safeText(state, `Отменить все ожидающие задания (${queue.length})?`, false, {
          inline_keyboard: [[
            {text: "Да, очистить", callback_data: "queue:yes:" + token},
            {text: "Оставить", callback_data: "queue:no:" + token},
          ]],
        }));
        return "Подтвердите очистку очереди.";
      } else if (!transmitting && id === state.clearQueueToken && (action === "yes" || action === "no")) {
        if (action === "yes") {
          this.hideFiles(state, queue.flatMap(task => Object.values(task.savedAttachments ?? {})));
          delete state.queue;
        }
        delete state.clearQueueToken;
        answer = action === "yes" ? "Очередь очищена." : "Очередь сохранена.";
      }
    }
    this.deps.store.accept(updateId, answer ? state : undefined);
    return answer ?? "Кнопка устарела.";
  }
  private retryAttachments(state: DialogueState, config: BotConfig, updateId: number): void {
    const blocked = this.busy(state) || state.pending?.readyAt ? BUSY : undefined;
    const retry = state.attachmentRetry;
    if (blocked || !retry) {
      this.deps.store.accept(updateId);
      this.control(() => this.safeText(state, blocked ?? "В этом топике нет задания с вложениями для повтора."));
      return;
    }
    const {sources, ...task} = retry;
    delete state.attachmentRetry;
    state.latestTask = {sources, historyIndex: state.history.length};
    state.request = {...task, id: randomUUID(), started: Date.now()};
    this.startRequest(state, config, updateId);
  }
  private rememberAttachmentRetry(state: DialogueState): boolean {
    const request = state.request;
    if (!request?.attachments?.some((_, index) => !request.excludedAttachments?.[index]))
      return false;
    const {text, attachments, savedAttachments, excludedAttachments} = request;
    this.hideFiles(state, Object.values(state.attachmentRetry?.savedAttachments ?? {}));
    state.attachmentRetry = {text, attachments, savedAttachments: savedAttachments ?? {},
      ...(request.workspacePhotosOnly ? {workspacePhotosOnly:true} : {}),
      ...(excludedAttachments ? {excludedAttachments} : {}), sources: state.latestTask?.sources ?? [{text}]};
    return true;
  }
  private failedUpdate?: number;
  private full = false;
  private warned = false;
  private warnAgainAfter = 0;
  private warnOwner(): void {
    const snapshot = this.deps.config.snapshot();
    if (this.warned || Date.now() < this.warnAgainAfter || !snapshot.valid) return;
    this.warned = true;
    this.warnAgainAfter = Date.now() + 60_000;
    this.control(async () => {
      try {
        await this.deps.telegram.sendText(snapshot.config.ownerId,
          "На диске мало места. Проверьте разделы с базой, файлами и рабочим каталогом бота.",
          {signal:this.controlAbort.signal});
      } catch {
        this.warned = false;
      }
    });
  }
  private async saveResult<T>(save: () => T | Promise<T>): Promise<T> {
    try { return await save(); }
    catch (error) {
      if (!diskFull(error)) throw error;
      this.warnOwner();
      throw new ResponseFileError(NO_SPACE);
    }
  }
  private releasing = false;
  private reclaimed = false;
  private atCapacity(config: BotConfig): boolean {
    if (!this.deps.resources) return false;
    if (this.releasing) return true;
    let host: Resources;
    try { host = this.deps.resources(config); }
    catch { return true; }
    this.full = host.disk === 0;
    if (host.disk < GiB) this.warnOwner();
    else if (host.disk >= 2 * GiB && Date.now() >= this.warnAgainAfter) this.warned = false;
    // Once Codex starts a turn, the host already accounts for its container.
    let starting = 0;
    for (const phase of this.slots.values()) if (phase === "starting") starting++;
    if (canStart(host, starting)) { this.reclaimed = false; return false; }
    if (this.deps.engine.releaseIdle && !this.reclaimed) {
      this.releasing = true;
      this.reclaimed = true;
      this.control(async () => {
        try { await this.deps.engine.releaseIdle!(); }
        finally { this.releasing = false; this.resume(); }
      });
    }
    return true;
  }
  private busyCount(): number {
    return this.slots.size;
  }
  private editTask(address: DialogueAddress, message: TelegramMessage, updateId: number): void {
    const state = this.deps.store.get(address);
    const task = state.latestTask;
    const pending = state.pending?.sources?.find(source => source.messageId === message.message_id);
    const source = pending ?? task?.sources.find(source => source.messageId === message.message_id);
    const text = message.text ?? message.caption ?? "";
    if (!source || source.text === text) {
      this.deps.store.accept(updateId);
      return;
    }
    const previous = taskText(task?.sources);
    source.text = text;
    const edited = taskText(task?.sources);
    if (!pending && task?.completed && !state.request && previous !== edited) {
      state.delivery ??= { parts: [], next: 0 };
      state.delivery.parts.push({
        kind: "text",
        text: edited ? "Формулировка задания изменена." : "Текст задания удалён. Добавьте его снова или отправьте новое задание.",
      });
      this.armRepeat(state);
    }
    this.deps.store.accept(updateId, state);
    this.resume();
  }
  private repeatTask(address: DialogueAddress, data: string, config: BotConfig, updateId: number): string | undefined {
    const state = this.deps.store.get(address);
    const task = state.latestTask;
    const text = taskText(task?.sources);
    if (!address.topicId || !task?.completed || !text || !task.button || data !== REPEAT_CALLBACK + task.button) {
      this.deps.store.accept(updateId);
      return "Кнопка устарела. Используйте кнопку под последним ответом.";
    }
    const blocked = this.busy(state) || state.pending?.readyAt ? BUSY : undefined;
    if (blocked) {
      this.deps.store.accept(updateId);
      return blocked;
    }
    delete task.button;
    state.request = { id: randomUUID(), text, started: Date.now(), repeat: true };
    this.startRequest(state, config, updateId);
  }
  private startRequest(state: DialogueState, config: BotConfig, updateId?: number, admitted = false): void {
    state.request!.phase = "preparing";
    this.invalidatePicker(state);
    if (updateId === undefined) this.deps.store.put(state);
    else this.deps.store.accept(updateId, state);
    if (!admitted && this.atCapacity(config)) {
      this.control(() => this.safeText(state, (this.full ? NO_SPACE + " " : "") + "Задание ждёт в очереди."));
      return;
    }
    this.slots.set(dialogueKey(state), "starting");
    this.launch(state, () => this.process(state, config));
  }
  private armRepeat(state: DialogueState): void {
    const task = state.latestTask;
    if (!task?.completed || !state.delivery?.parts.length) return;
    if (taskText(task.sources)) {
      task.button = randomUUID();
      state.delivery.buttonAt = state.delivery.parts.length - 1;
    } else {
      delete task.button;
      delete state.delivery.buttonAt;
    }
  }
  private cancelAlbum(address: DialogueAddress): void {
    const album = this.albums.get(dialogueKey(address));
    if (!album) return;
    clearTimeout(album.timer);
    this.albums.delete(dialogueKey(address));
    album.resolve();
  }
  private scheduleAlbum(address: DialogueAddress, readyAt: number): void {
    const userId = address.userId;
    this.cancelAlbum(address);
    let resolve!: () => void;
    const done = new Promise<void>((r) => { resolve = r; });
    const timer = setTimeout(() => {
      this.albums.delete(dialogueKey(address));
      try { this.background(() => {
        const snapshot = this.deps.config.snapshot();
        const state = this.deps.store.get(address);
        if (!snapshot.valid || !this.allowed(userId, snapshot.config) || !state.pending) return;
        const sources = pendingSources(state.pending);
        if (taskText(sources)) this.dispatch(state, sources, snapshot.config);
        else {
          clearPendingPrompt(state.pending);
          this.deps.store.put(state);
          this.control(() => this.safeText(address, "Материалы сохранены. Отправьте текст задания; /new — удалить материалы."));
        }
      }); } finally { resolve(); }
    }, Math.max(0, readyAt - Date.now()));
    this.albums.set(dialogueKey(address), { timer, done, resolve });
  }
  private control(work: () => Promise<void>): void {
    // Controls start after durable acceptance, but never occupy a user's request slot.
    const task = work().catch(() => {}).finally(() => this.controlJobs.delete(task));
    this.controlJobs.add(task);
  }
  // A full SQLite volume may reject even the failure record. Re-read before
  // writing so later updates, including queued tasks, cannot be overwritten.
  private readonly interrupted = new Map<string, {address:DialogueAddress; due:number}>();
  private recoverWrites(now: number): void {
    for (const [key, pending] of this.interrupted) {
      if (pending.due > now) { this.wakeAt(pending.due); continue; }
      try {
        const state = this.readSaved(pending.address);
        if (state?.request?.phase === "running")
          this.failRequest(state, state.request.threadId, "unknown");
        this.dialogueRetries.delete(key);
        this.interrupted.delete(key);
      } catch (error) {
        if (!diskFull(error)) throw error;
        pending.due = now + 1000;
        this.wakeAt(pending.due);
      }
    }
  }
  private launch(address: DialogueAddress, work: () => Promise<void>, failed: (error: unknown) => void = () => {}): void {
    if (this.closed || this.jobs.has(dialogueKey(address))) return;
    // Defer work so the busy marker is installed before any adapter callback can re-enter.
    const task = Promise.resolve()
      .then(work)
      .catch(error => {
        if (diskFull(error)) {
          const key = dialogueKey(address);
          this.warnOwner();
          if (!this.interrupted.has(key)) this.control(() => this.safeText(address, NO_SPACE));
          this.interrupted.set(key, {address:{userId:address.userId,topicId:address.topicId},due:Date.now()+1000});
          this.dialogueRetries.set(key, Date.now()+1000);
        }
        failed(error);
      })
      .finally(() => {
        this.slots.delete(dialogueKey(address));
        this.jobs.delete(dialogueKey(address));
        this.controllers.delete(dialogueKey(address));
        this.resume();
      });
    this.jobs.set(dialogueKey(address), task);
  }
  private stopRequest(address: DialogueAddress, requestId: string, updateId: number): boolean {
    const key = dialogueKey(address);
    const state = this.deps.store.get(address);
    const controller = this.controllers.get(key);
    if (this.previews.get(key)?.requestId !== requestId || state.request?.id !== requestId ||
        state.request.stopped || state.request.revoked || !controller || controller.signal.aborted) {
      this.deps.store.accept(updateId);
      return false;
    }
    state.request.stopped = true;
    this.deps.store.accept(updateId, state);
    controller.abort(new RequestStopped());
    return true;
  }

  private async finishStopped(address: DialogueAddress, requestId: string): Promise<void> {
    const state = this.deps.store.get(address);
    if (state.request?.id !== requestId || !state.request.stopped) return;
    const threadId = state.request.threadId;
    const restored = threadId && threadId === state.threadId &&
      await this.deps.engine.restoreStoppedThread?.(threadId, requestId, address).catch(() => false);
    const current = this.deps.store.get(address);
    if (current.request?.id !== requestId || !current.request.stopped) return;
    if (current.request.repeat) {
      this.hideFiles(current, [...(current.request.fileIds ?? []), ...(current.request.imageIds ?? [])]);
      if (!current.request.revoked) {
        current.delivery = {parts: [{kind: "text", text: "Задание остановлено."}], next: 0};
        this.armRepeat(current);
      }
    }
    this.rememberAttachmentRetry(current);
    delete current.request;
    if (threadId && threadId !== current.threadId && !restored) {
      this.retireThread(current, threadId);
    }
    this.deps.store.put(current);
    if (threadId && !restored) void this.cleanRetiredThreads(address).catch(() => {});
  }

  private async cleanPreviews(address: DialogueAddress, messageId?: number): Promise<void> {
    const telegram = this.deps.telegram;
    if (!telegram.deleteMessage) return;
    const entries = this.deps.store.get(address).previewCleanup ?? [];
    for (const {id, retryAt} of entries) {
      if (messageId !== undefined && id !== messageId) continue;
      if (this.closed || (retryAt && retryAt > Date.now())) continue;
      let retryIn = 0;
      try { await telegram.deleteMessage(address.userId, id, this.controlAbort.signal); }
      catch (error) {
        if (error instanceof TelegramError) retryIn = error.permanent ? 0 : (error.retryAfter ?? 5) * 1000;
        else retryIn = 5000;
      }
      if (this.closed) return;
      const state = this.deps.store.get(address);
      const entry = state.previewCleanup?.find(message => message.id === id);
      if (!entry) continue;
      if (retryIn) entry.retryAt = Date.now() + retryIn;
      else state.previewCleanup = state.previewCleanup!.filter(message => message.id !== id);
      if (!state.previewCleanup?.length) delete state.previewCleanup;
      this.deps.store.put(state);
    }
  }

  private async loadAttachment(address: DialogueAddress, requestId: string, ownerId: string,
    ref: AttachmentRef, savedId: string | undefined, config: BotConfig, signal: AbortSignal): Promise<string> {
    const {name,mime} = ref;
    let id = savedId;
    if (id) {
      if (!this.deps.store.listFiles(address).some(file => file.id === id)) throw new StoredFileUnavailableError();
    } else if (config.localTelegram) {
      if (!this.deps.telegram.downloadStream) throw new AttachmentError("Загрузка вложений недоступна.");
      id = (await this.deps.store.saveStream(address,ownerId,{
        name,mime,chunks:this.deps.telegram.downloadStream(ref.fileId,ref.size,signal),
      },signal,ref.fileId)).id;
    } else {
      if (!this.deps.telegram.downloadFile) throw new AttachmentError("Загрузка вложений недоступна.");
      const download = AbortSignal.any([signal, AbortSignal.timeout(60_000)]);
      const bytes = await this.abortable(this.deps.telegram.downloadFile(ref.fileId, ATTACHMENT_LIMITS.fileBytes, download), download)
        .catch(error => {
          if (download.aborted && !signal.aborted) throw new AttachmentError("Не удалось загрузить вложение вовремя.");
          throw error;
        });
      this.ensureActive(address, requestId, signal);
      if (bytes.byteLength > ATTACHMENT_LIMITS.fileBytes)
        throw new AttachmentFileError("Лимит на файл составляет 20 МБ. Пришлите файл меньшего размера.");
      id = this.deps.store.saveAttachment(address, ownerId, ref.fileId, {name,mime,bytes}).id;
    }
    return id;
  }

  private async process(address: DialogueAddress, config: BotConfig): Promise<void> {
    const userId = address.userId;
    const key = dialogueKey(address);
    let state = this.deps.store.get(address);
    const request = state.request;
    if (!request) return;
    const controller = new AbortController();
    this.controllers.set(key, controller);
    let preview: RequestPreview | undefined;
    let fallbackMessageId: number | undefined;
    const sendTyping = () => {
      const s = this.deps.config.snapshot();
      if (s.valid && this.allowed(userId, s.config))
        void this.deps.telegram
          .typing(userId, controller.signal, address.topicId)
          .catch(() => {});
    };
    let typing: ReturnType<typeof setInterval> | undefined;
    const selection = this.modelSelection(state, config);
    try {
      this.ensureActive(address, request.id, controller.signal);
      if (address.topicId && this.deps.telegram.sendDraft) {
        const live = new RequestPreview({telegram: this.deps.telegram, chatId: userId, topicId: address.topicId,
          draftId: this.deps.store.nextDraftId(), requestId: request.id, rateLimit: this.draftRateLimit,
          signal: controller.signal,
          isAllowed: () => {
            const snapshot = this.deps.config.snapshot();
            return snapshot.valid && this.allowed(userId, snapshot.config);
          },
          rememberFallback: (id) => {
            const current = this.deps.store.get(address);
            (current.previewCleanup ??= []).push({id});
            this.deps.store.put(current);
            fallbackMessageId = id;
          },
        });
        preview = live;
        this.previews.set(key, live);
        live.stage(request.attachments?.length ? "Загружаю вложения" : "Готовлю ответ");
      } else {
        sendTyping();
        typing = setInterval(sendTyping, 4000);
      }
      const previousTask = request.repeat ? state.latestTask : undefined;
      const previousResult = previousTask?.completed;
      if (request.repeat && !previousResult) throw new Error("Repeat context unavailable");
      const original = previousTask ? state.history[previousTask.historyIndex] : undefined;
      if (request.repeat && original?.role !== "user") throw new Error("Repeat task unavailable");
      let attachments = original?.attachments;
      const materials: MaterialReference[] = [];
      if (request.attachments?.length) {
        this.preparing.add(dialogueKey(address));
        attachments = [];
        for (const [index, ref] of request.attachments.entries()) {
          if (request.excludedAttachments?.[index]) continue;
          this.ensureActive(address, request.id, controller.signal);
          const saved = this.deps.store.get(address).request?.savedAttachments;
          const savedId = saved && Object.hasOwn(saved, ref.fileId) ? saved[ref.fileId] : undefined;
          try {
            const name = ref.name;
            const id = await this.loadAttachment(address, request.id, request.id, ref, savedId, config, controller.signal);
            materials.push({id,name});
            attachments.push(preparedAttachment(ref, id, request.workspacePhotosOnly));
          } catch (error) {
            const reason = error instanceof StoredFileUnavailableError ? "Сохранённая копия недоступна. Пришлите файл заново."
              : error instanceof AttachmentFileError ? error.message : undefined;
            if (!reason) throw error;
            this.excludeAttachment(address, index, reason);
          }
        }
        this.ensureActive(address, request.id, controller.signal);
        if (!attachments.length)
          throw new AttachmentError("В задании нет вложений, которые удалось загрузить.");
      }
      this.preparing.delete(dialogueKey(address));
      this.ensureActive(address, request.id, controller.signal);
      state = this.deps.store.get(address);
      this.deps.store.preserveLegacyPreviews(state);
      const inputMaterials = original?.materials ?? materials;
      const incoming: ConversationMessage = {
        role: "user" as const, text: request.text,
        ...(attachments ? {attachments} : {}),
        ...(inputMaterials.length ? {materials: inputMaterials} : {}),
      };
      preview?.stage("Готовлю ответ");
      const live = preview;
      const visible = previousResult && new Set(previousResult.inputFileIds);
      const inactive = new Set([
        ...(state.inactiveFileIds ?? []),
        ...(state.queue ?? []).flatMap(task => Object.values(task.savedAttachments ?? {})),
        ...Object.values(state.attachmentRetry?.savedAttachments ?? {}),
      ]);
      const files = this.deps.store.listFiles(address).filter(file =>
        visible ? visible.has(file.id) : !inactive.has(file.id));
      const availableIds = new Set(files.map(file => file.id));
      const inputFileIds = [...availableIds];
      // From this commit on, a crash cannot prove that Codex did not receive the turn.
      state.request!.phase = "running";
      this.deps.store.put(state);
      const response = await this.abortable(this.deps.engine.run({
        requestId: request.id,
        onTurn: steer => {
          this.ensureActive(address, request.id, controller.signal);
          this.turns.set(request.id, {steer, files:[...files], config, pending:new Set()});
          this.slots.set(key, "running");
          this.resume();
          this.sendWaiting(address, request.id);
        },
        userId,
        topicId: address.topicId,
        text: request.text,
        ...(attachments ? { attachments } : {}),
        ...selection,
        chatStyle: this.deps.store.chatStyle(userId),
        ...(!previousTask && state.threadId ? {threadId: state.threadId} : {}),
        history: previousTask ? state.history.slice(0, previousTask.historyIndex) : state.history,
        ...(state.summary ? {summary: state.summary} : {}),
        files,
        ...(live ? {onProgress: (progress) => live.progress(progress)} : {}),
        workspace: () => {
          this.ensureActive(address,request.id,controller.signal);
          return this.deps.store.workspace(address,request.id,files);
        },
        readFile: id => {
          if (!availableIds.has(id)) throw new ResponseFileError("Файл недоступен в контексте задания.");
          return this.deps.store.readFile(address, id);
        },
        ...(config.localTelegram ? {onStreamFile: (file:StreamFile) => {
          this.ensureActive(address,request.id,controller.signal);
          return this.saveResult(() => this.deps.store.saveStream(address,request.id,file,controller.signal));
        }} : {}),
        onFile: async (file) => {
          this.ensureActive(address,request.id,controller.signal);
          return this.saveResult(() => this.deps.store.saveResponseFile(address,request.id,file));
        },
        signal: controller.signal,
        onThread: (id) => {
          this.ensureActive(address, request.id, controller.signal);
          const current = this.deps.store.get(address);
          if (current.request?.id === request.id) {
            current.request.threadId = id;
            this.deps.store.put(current);
          } else {
            // The engine awaits this callback before creating native files.
            throw new Error("Dialogue allocation cancelled");
          }
        },
      }), controller.signal);
      // A completion frame can precede the acknowledgement. Freeze the set
      // before saving history so a late click cannot join the completed turn.
      const turn = this.turns.get(request.id);
      this.turns.delete(request.id);
      if (turn?.pending.size) await Promise.allSettled(turn.pending);
      if (this.closed) return;
      const current = this.deps.store.get(address);
      if (current.request?.id !== request.id) return;
      if (current.request.stopped) throw new RequestStopped();
      incoming.text = current.request.text;
      const added = current.request.attachments?.slice(request.attachments?.length ?? 0) ?? [];
      for (const ref of added) {
        const id = current.request.savedAttachments?.[ref.fileId];
        if (!id) continue;
        inputFileIds.push(id);
        incoming.materials = [...(incoming.materials ?? []), {id, name:ref.name}];
        incoming.attachments = [...(incoming.attachments ?? []), preparedAttachment(ref, id)];
      }
      const fileIds = current.request.fileIds ?? [];
      const savedIds = new Set(fileIds);
      const resultFiles: MaterialReference[] = fileIds.length
        ? this.deps.store.listFiles(address).filter(file => savedIds.has(file.id)).map(({id, name}) => ({id, name}))
        : [];
      const imageIds: string[] = [];
      const imageParts: NonNullable<DialogueState["delivery"]>["parts"] = [];
      let imageWarning = "";
      for (const image of response.images) {
        try {
          const {id, name} = this.deps.store.saveResponseImage(address, request.id, image);
          resultFiles.push({id, name});
          imageIds.push(id);
          if (image.bytes.byteLength > RESPONSE_FILE_LIMITS.photoBytes) imageParts.push({kind:"file",id});
          else imageParts.push(...formatAnswer({text:"",images:[image]}));
        }
        catch (error) {
          if (diskFull(error)) {
            this.warnOwner();
            imageWarning = "\n\n" + NO_SPACE;
            break;
          }
          if (!(error instanceof ResponseFileError)) throw error;
          imageWarning = "\n\nГотова только часть изображений. " + error.message;
        }
      }
      const outputFileIds = [...fileIds, ...imageIds];
      const answerText = response.text + imageWarning;
      let retired: string | undefined;
      if (previousResult && (response.incomplete || imageWarning)) {
        if (current.threadId !== response.threadId) retired = response.threadId;
        this.hideFiles(current, outputFileIds);
      } else {
        if (previousTask && previousResult) {
          if (current.threadId !== response.threadId) retired = current.threadId;
          current.history.length = previousTask.historyIndex;
          this.hideFiles(current, previousResult.outputFileIds);
        }
        current.threadId = response.threadId;
        current.history.push(incoming, {
          role: "assistant", text: response.text,
          ...(imageIds.length ? {imageIds} : {}),
          ...(resultFiles.length ? {materials: resultFiles} : {}),
        });
        current.lastResponse = answerText;
        if (current.latestTask)
          current.latestTask.completed = { inputFileIds, outputFileIds };
      }
      if (retired) this.retireThread(current, retired);
      const revoked = current.request.revoked;
      const autoName = current.autoNameTopic && !revoked && !response.incomplete && !imageWarning;
      if (autoName) delete current.autoNameTopic;
      const deliveryWarnings = attachmentWarnings(current.request);
      delete current.request;
      if (!revoked) {
        current.delivery = { parts: [
          ...formatAnswer({text:answerText,images:[]}),
          ...imageParts,
          ...deliveryWarnings.map(text => ({kind: "text" as const, text: "Вложение исключено. " + text})),
          ...fileIds.map(id => ({kind: "file" as const, id})),
        ], next: 0 };
        this.armRepeat(current);
      }
      this.deps.store.put(current);
      if (retired) this.control(() => this.cleanRetiredThreads(address));
      if (autoName && address.topicId) this.nameTopic({userId, topicId: address.topicId}, request.text);
    } catch (error) {
      if (this.closed) return;
      const current = this.deps.store.get(address);
      if (current.request?.id !== request.id) return;
      if (current.request.stopped) {
        await this.finishStopped(address, request.id);
        return;
      }
      const abandoned = current.request.threadId !== current.threadId ? current.request.threadId : undefined;
      if (diskFull(error)) this.warnOwner();
      const message = diskFull(error) ? NO_SPACE : isUserFacingRequestError(error) ? error.message
        : "Не удалось обработать запрос. Пожалуйста, повторите позже.";
      if (error instanceof PhotoInputError) current.request.workspacePhotosOnly = true;
      const uncertain = diskFull(error) && current.request.phase === "running";
      this.failRequest(current, abandoned, uncertain ? "unknown" : {message});
      if (uncertain) this.control(() => this.safeText(address, NO_SPACE));
      if (abandoned) await this.cleanRetiredThreads(address);
    } finally {
      this.turns.delete(request.id);
      if (!this.closed) this.releaseWaiting(address, request.id);
      this.preparing.delete(dialogueKey(address));
      clearInterval(typing);
      this.controllers.delete(key);
      await preview?.close();
      if (fallbackMessageId !== undefined) await this.cleanPreviews(address, fallbackMessageId).catch(() => {});
      this.previews.delete(key);
    }
    this.slots.delete(key);
    this.reclaimed = false;
    this.resume();
    if (!this.closed) await this.deliver(address);
  }
  private async cleanRetiredThreads(address: DialogueAddress): Promise<void> {
    for (const id of this.deps.store.get(address).retiredThreadIds ?? []) {
      try { await this.deps.engine.deleteThread(id); } catch { continue; }
      const current = this.deps.store.get(address);
      if (!current.retiredThreadIds?.includes(id)) continue;
      current.retiredThreadIds = current.retiredThreadIds.filter(threadId => threadId !== id);
      if (!current.retiredThreadIds.length) delete current.retiredThreadIds;
      this.deps.store.put(current);
    }
  }
  private hideFiles(state: DialogueState, ids: string[]): void {
    if (ids.length) state.inactiveFileIds = [...new Set([...(state.inactiveFileIds ?? []), ...ids])];
  }
  private retireThread(state: DialogueState, id: string): void {
    state.retiredThreadIds = [...new Set([...(state.retiredThreadIds ?? []), id])];
  }
  private excludeAttachment(address: DialogueAddress, index: number, reason: string): void {
    const current = this.deps.store.get(address);
    if (!current.request) return;
    (current.request.excludedAttachments ??= {})[index] = reason;
    this.deps.store.put(current);
  }
  private failRequest(state: DialogueState, threadId: string | undefined, failure: "unknown" | {message: string}): void {
    const request = state.request;
    if (!request) return;
    const fileIds = request.fileIds ?? [];
    const imageIds = request.imageIds ?? [];
    const interrupted = failure === "unknown" && !request.revoked;
    const retry = !interrupted && this.rememberAttachmentRetry(state);
    if (request.repeat) this.hideFiles(state, [...fileIds, ...imageIds]);
    else if (!interrupted) delete state.latestTask;
    if (threadId && threadId !== state.threadId) {
      this.retireThread(state, threadId);
    }
    if (interrupted) {
      request.phase = "unknown";
      delete request.threadId;
      delete request.fileIds;
      delete request.imageIds;
    } else delete state.request;
    if (!request.revoked) {
      const saved = imageIds.length ? this.deps.store.listFiles(state) : [];
      const deferredImages: string[] = [];
      const images = imageIds.flatMap(id => {
        const file = saved.find(item => item.id === id);
        if (!file) return [];
        if (file.size > RESPONSE_FILE_LIMITS.photoBytes) { deferredImages.push(id); return []; }
        try { return [{...file, bytes: this.deps.store.readFile(state, id)}]; }
        catch (error) {
          if (!(error instanceof ResponseFileError)) throw error;
          if (!(error instanceof StoredFileUnavailableError)) deferredImages.push(id);
          return [];
        }
      });
      const recoveredFiles = [...deferredImages, ...fileIds];
      const prefix = recoveredFiles.length || images.length ? "Готова только часть задания; созданные файлы приложены. " : "";
      const missing = imageIds.length > images.length + deferredImages.length ? " Часть сохранённых изображений недоступна." : "";
      const notice = prefix + (failure === "unknown" ? "" : failure.message) + missing +
        (retry ? " Чтобы повторить это задание с вложениями, отправьте /retry." : "");
      state.delivery = {
        parts: [
          ...(notice ? [{kind: "text" as const, text: notice}] : []),
          ...attachmentWarnings(request).map(text => ({kind: "text" as const, text: "Вложение исключено. " + text})),
          ...formatAnswer({text: "", images}),
          ...recoveredFiles.map(id => ({kind: "file" as const, id})),
        ],
        next: 0,
      };
      if (interrupted) {
        state.delivery.buttonAt = state.delivery.parts.length;
        state.delivery.parts.push({kind: "text", text: RECOVERY_PROMPT});
      } else this.armRepeat(state);
    }
    this.deps.store.put(state);
  }
  private nameTopic(address: DialogueAddress & {topicId: number}, text: string): void {
    const key = dialogueKey(address);
    const abort = new AbortController();
    this.topicTitles.set(key, abort);
    const signal = AbortSignal.any([abort.signal, this.controlAbort.signal, AbortSignal.timeout(30_000)]);
    const canRename = () => {
      const snapshot = this.deps.config.snapshot();
      return !signal.aborted && snapshot.valid && this.allowed(address.userId, snapshot.config);
    };
    const task = this.topicTitleQueue.then(async () => {
      try {
        // Start the first answer send before spending time on the title.
        await setImmediate(undefined, {signal});
        if (!canRename()) return;
        const input = topicTitleInput(text);
        const title = input && /\p{L}/u.test(input)
          ? safeTopicTitle(await this.abortable(this.deps.engine.generateTopicTitle(input, signal), signal))
          : GENERIC_TOPIC_TITLE;
        if (title && canRename())
          await this.abortable(this.deps.telegram.renameTopic(address.userId, address.topicId, title, signal), signal);
      } finally {
        this.topicTitles.delete(key);
      }
    }).catch(() => {});
    this.topicTitleQueue = task;
    this.control(() => task);
  }
  private ensureActive(address: DialogueAddress, requestId: string, signal: AbortSignal): void {
    const userId = address.userId;
    signal.throwIfAborted();
    const snapshot = this.deps.config.snapshot();
    const request = this.deps.store.get(address).request;
    if (!snapshot.valid || !this.allowed(userId, snapshot.config) || request?.id !== requestId || request.revoked || request.stopped)
      throw new AttachmentError("Обработка приостановлена. Повторите текст задания позже; материалы сохранены.");
  }
  private abortable<T>(work: Promise<T>, signal: AbortSignal): Promise<T> {
    return new Promise<T>((resolve, reject) => {
      const abort = () => reject(signal.reason);
      signal.addEventListener("abort", abort, { once: true });
      work.then(resolve, reject).finally(() => signal.removeEventListener("abort", abort));
      if (signal.aborted) abort();
    });
  }
  private recoveryButtons(id: string): InlineKeyboard {
    return {inline_keyboard: [[
      {text: "Повторить", callback_data: "queue:retry:" + id},
      {text: "Пропустить", callback_data: "queue:skip:" + id},
    ]]};
  }
  private async deliver(address: DialogueAddress): Promise<void> {
    const userId = address.userId;
    while (!this.closed) {
      const snapshot = this.deps.config.snapshot();
      if (!snapshot.valid) return;
      const state = this.deps.store.get(address),
        delivery = state.delivery;
      if (!delivery) return;
      if (delivery.retryAt && delivery.retryAt > Date.now()) return;
      if (!this.allowed(userId, snapshot.config)) {
        delete state.delivery;
        this.deps.store.put(state);
        return;
      }
      const part = delivery.parts[delivery.next];
      if (!part) {
        delete state.delivery;
        this.deps.store.put(state);
        return;
      }
      const controller = new AbortController();
      this.controllers.set(dialogueKey(address), controller);
      const options: SendOptions = { signal: controller.signal, message_thread_id: address.topicId };
      const task = state.latestTask;
      if (state.request?.phase === "unknown" && delivery.buttonAt === delivery.next) {
        options.reply_markup = this.recoveryButtons(state.request.id);
      } else if (delivery.buttonAt === delivery.next && task?.button) {
        const text = taskText(task.sources);
        const edited = text !== state.history[task.historyIndex]?.text;
        options.reply_markup = { inline_keyboard: [[{
          text: edited ? "Запустить снова" : "Другой вариант",
          callback_data: REPEAT_CALLBACK + task.button,
        }]] };
      }
      try {
        if (part.kind === "file") {
          const file = this.deps.store.listFiles(address).find(file=>file.id===part.id);
          if (!file) throw new StoredFileUnavailableError();
          if (snapshot.config.localTelegram) {
            if (!this.deps.telegram.sendStoredFile) throw new Error("File delivery unavailable");
            const blob = await this.deps.store.fileBlob(address,file.id);
            controller.signal.throwIfAborted();
            await this.abortable(this.deps.telegram.sendStoredFile(userId,{name:file.name,blob},options),controller.signal);
          } else {
            if (file.size > RESPONSE_FILE_LIMITS.fileBytes) throw new TelegramError(413,"cloud upload limit");
            if (!this.deps.telegram.sendFile) throw new Error("File delivery unavailable");
            await this.abortable(this.deps.telegram.sendFile(userId,{...file,bytes:this.deps.store.readFile(address,file.id)}, options), controller.signal);
          }
        } else await this.abortable(this.deps.telegram.sendPart(userId, part, options), controller.signal);
      } catch (error) {
        const missing = error instanceof StoredFileUnavailableError;
        const permanent = error && typeof error === "object" && "permanent" in error && error.permanent;
        if (part.kind === "file" && (missing || (permanent && "code" in error && (error.code === 400 || error.code === 413)))) {
          const current = this.deps.store.get(address);
          if (current.delivery) {
            const text = missing ? "Сохранённый файл ответа недоступен. Попросите создать его заново."
              : "Не удалось доставить один из файлов. " +
                (error instanceof TelegramError ? error.fileReason : "Telegram отклонил отправку.") +
                " Код " + error.code + ". Файл сохранён в диалоге. Попросите отправить его повторно.";
            current.delivery.parts[current.delivery.next] = {kind: "text", text};
            this.deps.store.put(current);
          }
          continue;
        }
        if (permanent) {
          const current = this.deps.store.get(address);
          delete current.delivery;
          this.deps.store.put(current);
        } else {
          const current = this.deps.store.get(address);
          if (current.delivery) {
            const failures = (current.delivery.failures ?? 0) + 1;
            const retryAfter =
              error &&
              typeof error === "object" &&
              "retryAfter" in error &&
              typeof error.retryAfter === "number"
                ? error.retryAfter * 1000
                : 0;
            current.delivery.failures = failures;
            current.delivery.retryAt =
              Date.now() +
              Math.max(
                retryAfter,
                Math.min(30000, 1000 * 2 ** Math.min(failures - 1, 5)),
              );
            this.deps.store.put(current);
            if (part.kind === "file" && snapshot.config.localTelegram && failures === 1 && !controller.signal.aborted) {
              const reason = error instanceof UnconfirmedDocument ? error.message
                : error instanceof TelegramError ? error.fileReason : "Не удалось передать сохранённый файл.";
              await this.safeText(address, reason + " Доставка файла не подтверждена. Файл сохранён, повторю отправку.");
            }
          }
        }
        return;
      } finally {
        this.controllers.delete(dialogueKey(address));
      }
      // Reload state: access/config watcher may have cancelled this exact outbox while send was pending.
      const current = this.deps.store.get(address);
      if (current.delivery) {
        delete current.delivery.retryAt;
        delete current.delivery.failures;
        current.delivery.next++;
        if (current.delivery.next >= current.delivery.parts.length)
          delete current.delivery;
        this.deps.store.put(current);
      }
    }
  }
  private topicSignal(address: DialogueAddress): AbortSignal {
    const key = dialogueKey(address);
    let controller = this.topicControls.get(key);
    if (!controller) { controller = new AbortController(); this.topicControls.set(key, controller); }
    return AbortSignal.any([this.controlAbort.signal, controller.signal]);
  }
  private async safeText(
    address: DialogueAddress,
    text: string,
    diagnostic = false,
    keyboard?: InlineKeyboard,
  ): Promise<void> {
    const userId = address.userId;
    const snapshot = this.deps.config.snapshot(),
      config = snapshot.valid ? snapshot.config : snapshot.lastValid;
    if (
      this.closed ||
      !config ||
      !this.allowed(userId, config) ||
      (!snapshot.valid && !(diagnostic && userId === config.ownerId))
    )
      return;
    const preview = this.previews.get(dialogueKey(address));
    try {
      await this.deps.telegram.sendText(userId, text, { signal: this.topicSignal(address), message_thread_id: address.topicId, ...(keyboard ? {reply_markup: keyboard} : {}) });
      preview?.refresh();
    } catch {}
  }
  private async command(
    command: string,
    state: DialogueState,
    config: BotConfig,
  ): Promise<void> {
    const address = state;
    const id = state.userId;
    switch (command) {
      case "start":
      case "help":
        await this.safeText(
          address,
          OPEN_TOPIC + " Создание и переименование доступны в интерфейсе Telegram. /delete — удалить текущую тему и данные после подтверждения; штатное удаление темы не гарантирует немедленную очистку данных бота. Отправьте текст для Codex или фото и файлы. Текст задания можно добавить в подписи или отправить отдельным сообщением после материалов. После ошибки или остановки задания с вложениями отправьте /retry. Если исход неизвестен, выберите «Повторить» или «Пропустить» в /status. Для получения документа попросите PDF, Word, Excel, презентацию или другой файл. Для создания изображения напишите, например, «Нарисуй кота-космонавта»; образцы присылайте в этот диалог. Действуют возможности модели и лимиты подписки. /new — сброс диалога и материалов; /text — последний ответ текстом; /status — состояние." +
            (id === config.styleUserId ? " /style — задать стиль общения во всех ваших темах. /style reset — вернуть обычный стиль." : "") +
            (canChooseModel(id, config) ? " /model для выбора модели и уровня рассуждения." : " /model для выбора уровня рассуждения.") +
            (id === config.ownerId
              ? " /users — список доступа; /broadcast <текст> — объявление одобренным пользователям."
              : ""),
        );
        break;
      case "status": {
        const recovery = state.request?.phase === "unknown" ? this.recoveryButtons(state.request.id) : undefined;
        let text = !state.topicId ? OPEN_TOPIC : recovery ? RECOVERY_PROMPT : this.busy(state)
          ? "Запрос обрабатывается или доставляется."
          : "Ваш диалог готов к новому запросу.";
        if (id === config.ownerId) {
          let health;
          try {
            health = await this.deps.engine.health(this.controlAbort.signal);
          } catch {
            health = { available: false };
          }
          text += `\nАктивных запросов: ${this.busyCount()}. Codex: ${health.available ? "доступен" : "недоступен"}.`;
        }
        if (state.queue?.length) text += `\nВ очереди: ${state.queue.length}.`;
        const incomplete = this.deps.store.incompleteDeletions(state.userId);
        if (incomplete) text += `\nНезавершённых удалений: ${incomplete}. Полная очистка ещё не подтверждена; бот повторяет попытки.`;
        await this.safeText(address, text, false, recovery);
        for (const task of state.queue ?? []) await this.queueNotice(address, task.id);
        break;
      }
      case "users":
        if (id === config.ownerId)
          await this.safeText(
            address,
            [...new Set([config.ownerId, ...config.allowedUserIds])]
              .map((userId) => {
                const username = this.deps.store.username(userId);
                return `${userId}${username ? ` @${username}` : ""}${userId === config.ownerId ? " (владелец)" : ""}`;
              })
              .join("\n"),
          );
        break;
      case "new":
        await this.safeText(address, BUSY);
        break;
      case "text":
        await this.safeText(
          address,
          this.busy(state) ? BUSY : "В текущем диалоге ещё нет ответа.",
        );
        break;
      case "model":
        if (this.busy(state)) await this.safeText(address, BUSY);
        else await this.showModels(address, config);
        break;
      default:
        await this.safeText(address, "Неизвестная команда. Список команд: /help.");
    }
  }
  private async confirmDelete(state: DialogueState, token: string): Promise<void> {
    if (this.deps.store.get(state).deleteConfirmation?.token !== token) return;
    const preview = this.previews.get(dialogueKey(state));
    try {
      await this.deps.telegram.sendText(state.userId,
        "Удалить эту тему со всеми сообщениями, контекстом и материалами? Это действие необратимо.", {
          signal: this.topicSignal(state), message_thread_id: state.topicId,
          reply_markup: {inline_keyboard: [[
            {text: "Удалить тему", callback_data: `delete:yes:${token}`},
            {text: "Отмена", callback_data: `delete:no:${token}`},
          ]]},
        });
      preview?.refresh();
    } catch {}
  }
  private deleteCallback(address: DialogueAddress, callbackId: string, data: string, updateId: number): void {
    const match = /^delete:(yes|no):([a-f0-9]{16})$/.exec(data);
    const state = this.deps.store.get(address), confirmation = state.deleteConfirmation;
    let text = "Подтверждение устарело. Повторите /delete в нужной теме.";
    if (address.topicId && match && confirmation && confirmation.token === match[2] && confirmation.expires > Date.now() && !state.deleting) {
      if (match[1] === "yes") {
        this.beginClear(state, updateId, true);
        text = "Удаление начато.";
      } else {
        delete state.deleteConfirmation;
        this.deps.store.accept(updateId, state);
        text = "Удаление отменено.";
      }
    } else this.deps.store.accept(updateId);
    this.control(() => this.deps.telegram.answerCallback(callbackId, text, this.controlAbort.signal));
  }
  private async deleteDialogue(address: DialogueAddress): Promise<void> {
    const state = this.deps.store.get(address), deleting = state.deleting;
    if (!deleting || !address.topicId) return;
    try {
      if (!deleting.telegramDeleted) {
        await this.deps.telegram.deleteTopic(address.userId, address.topicId, this.controlAbort.signal);
        deleting.telegramDeleted = true;
        delete deleting.error;
        this.deps.store.put(state);
      }
      for (const id of deleting.threadIds) await this.deps.engine.deleteThread(id);
      this.deps.store.remove(address);
    } catch {
      const firstFailure = !deleting.error;
      deleting.error = deleting.telegramDeleted
        ? "Тема удалена из Telegram, очистка сохранённых данных ещё не завершена. Бот повторит очистку."
        : "Не удалось удалить тему из Telegram. Полное удаление не завершено; бот повторит попытку.";
      deleting.retryAt = Date.now() + 5000;
      this.deps.store.put(state);
      if (firstFailure && !deleting.telegramDeleted) await this.safeText(address, deleting.error);
    }
  }
  private beginClear(state: DialogueState, updateId: number, deleting: boolean): void {
    const threadIds = [...new Set([state.threadId, state.request?.threadId, ...(state.retiredThreadIds ?? []), ...(state.reset?.threadIds ?? [])].filter((id): id is string => Boolean(id)))];
    const cleared: DialogueState = {
      userId: state.userId, topicId: state.topicId, history: [],
      ...(!deleting && state.autoNameTopic ? {autoNameTopic: true} : {}),
      ...(state.username ? {username: state.username} : {}),
      ...(state.selection ? {selection: state.selection} : {}),
      ...(state.previewCleanup ? {previewCleanup: state.previewCleanup} : {}),
      ...(deleting ? {deleting: {id: randomUUID(), threadIds}} : {reset: {id: randomUUID(), threadIds}}),
    };
    // Durable cancellation precedes abort: every late callback sees the tombstone.
    this.deps.store.accept(updateId, cleared);
    this.topicTitles.get(dialogueKey(state))?.abort();
    this.cancelAlbum(state);
    this.topicControls.get(dialogueKey(state))?.abort();
    this.topicControls.delete(dialogueKey(state));
    this.invalidatePicker(state);
    this.controllers.get(dialogueKey(state))?.abort(new Error("Dialogue cleared"));
    this.resume();
  }
  private async reset(address: DialogueAddress): Promise<void> {
    let state = this.deps.store.get(address);
    if (!state.reset) return;
    const operationId = state.reset.id;
    try {
      for (const id of state.reset.threadIds)
        await this.deps.engine.deleteThread(id);
    } catch {
      state = this.deps.store.get(address);
      if (!state.reset || state.reset.id !== operationId) return;
      state.reset.retryAt = Date.now() + 5000;
      this.deps.store.put(state);
      await this.safeText(address, "Не удалось полностью очистить диалог. Повторяем очистку; тема временно занята.");
      return;
    }
    state = this.deps.store.get(address);
    if (!state.reset || state.reset.id !== operationId) return;
    this.deps.store.deleteFiles(address);
    delete state.reset;
    delete state.threadId;
    delete state.retiredThreadIds;
    delete state.lastResponse;
    delete state.summary;
    state.history = [];
    delete state.pending;
    state.delivery = {
      parts: [
        { kind: "text", text: "Диалог сброшен. Отправьте новый запрос." },
      ],
      next: 0,
    };
    this.deps.store.put(state);
    await this.deliver(address);
  }
  private async models(): Promise<ModelInfo[]> {
    return this.deps.engine.listModels(this.controlAbort.signal);
  }
  private modelSelection(state: DialogueState, config: BotConfig): ModelSelection {
    const choice = state.selection;
    if (choice && modelLevels(state.userId, choice.model, config).includes(choice.effort)) return choice;
    if (canChooseModel(state.userId, config)) return {model: ASTRA, effort: "low"};
    return {model: config.defaultModel, effort: config.defaultEffort};
  }
  private pickerIdle(address: DialogueAddress): boolean {
    const snapshot = this.deps.config.snapshot();
    return (
      snapshot.valid &&
      !this.closed &&
      this.allowed(address.userId, snapshot.config) &&
      !this.busy(this.deps.store.get(address))
    );
  }
  private pick(address: DialogueAddress, model: string, effort?: string): string {
    const token = randomBytes(8).toString("hex");
    this.picker.set(token, { key: dialogueKey(address), model, ...(effort ? { effort } : {}) });
    return `pick:${token}`;
  }
  private bumpPicker(address: DialogueAddress): void {
    const key = dialogueKey(address);
    this.pickerRevision.set(key, (this.pickerRevision.get(key) ?? 0) + 1);
  }
  private clearPicker(address: DialogueAddress): void {
    for (const [token, choice] of this.picker) if (choice.key === dialogueKey(address)) this.picker.delete(token);
  }
  private invalidatePicker(address: DialogueAddress): void {
    this.bumpPicker(address);
    this.clearPicker(address);
  }
  private sendEffortPicker(address: DialogueAddress, model: ModelInfo, config: BotConfig, current?: string): Promise<number> {
    const efforts = modelLevels(address.userId, model.id, config).filter(effort => model.supportedEfforts.includes(effort));
    if (!efforts.length) throw new ModelSelectionError("Для этой модели нет доступных уровней рассуждения.");
    return this.deps.telegram.sendText(address.userId,
      `Модель ${model.id}.${current ? ` Текущий уровень: ${current}.` : ""} Выберите уровень рассуждения.`, {
        signal: this.topicSignal(address),
        message_thread_id: address.topicId,
        reply_markup: {inline_keyboard: efforts.map(effort => [
          {text: effort, callback_data: this.pick(address, model.id, effort)},
        ])},
      });
  }
  private async showModels(address: DialogueAddress, config: BotConfig): Promise<void> {
    const userId = address.userId;
    const signal = this.topicSignal(address);
    const revision = this.pickerRevision.get(dialogueKey(address));
    try {
      const models = (await this.models()).filter(model =>
        modelLevels(userId, model.id, config).some(effort => model.supportedEfforts.includes(effort)));
      if (revision !== this.pickerRevision.get(dialogueKey(address)) || !this.pickerIdle(address)) return;
      const selection = this.modelSelection(this.deps.store.get(address), config);
      this.clearPicker(address);
      if (!canChooseModel(userId, config)) {
        const model = models.find(item => item.id === config.defaultModel);
        if (!model) throw new ModelSelectionError("Модель GPT‑6.2 Sol сейчас недоступна в Codex.");
        await this.sendEffortPicker(address, model, config, selection.effort);
        return;
      }
      if (!models.length) throw new ModelSelectionError("Сейчас нет моделей с доступными уровнями рассуждения.");
      await this.deps.telegram.sendText(
        userId,
        `Текущая модель: ${selection.model}, рассуждение: ${selection.effort}. Выберите модель:`,
        {
          signal,
          message_thread_id: address.topicId,
          reply_markup: {
            inline_keyboard: models
              .slice(0, 100)
              .map((m) => [
                { text: m.displayName ?? m.id, callback_data: this.pick(address, m.id) },
              ]),
          },
        },
      );
    } catch (error) {
      await this.safeText(
        address,
        error instanceof ModelSelectionError ? error.message : "Каталог моделей сейчас недоступен. Повторите /model позже.",
      );
    }
  }
  private async modelCallback(
    address: DialogueAddress,
    callbackId: string,
    data: string,
    config: BotConfig,
  ): Promise<void> {
    const revision = this.pickerRevision.get(dialogueKey(address));
    if (!this.pickerIdle(address)) {
      try {
        await this.deps.telegram.answerCallback(callbackId, BUSY, this.controlAbort.signal);
      } catch {}
      return;
    }
    try {
      const token = /^pick:([a-f0-9]{16})$/.exec(data)?.[1],
        choice = token ? this.picker.get(token) : undefined;
      if (!choice || choice.key !== dialogueKey(address) ||
          !modelLevels(address.userId, choice.model, config).length)
        throw new Error("Invalid selection");
      const models = await this.models(),
        model = models.find((m) => m.id === choice.model);
      if (!model || revision !== this.pickerRevision.get(dialogueKey(address)) || !this.pickerIdle(address))
        throw new Error("Invalid selection");
      if (!choice.effort) {
        this.clearPicker(address);
        const current = this.modelSelection(this.deps.store.get(address), config);
        await this.sendEffortPicker(address, model, config, current.model === model.id ? current.effort : undefined);
      } else {
        if (!modelLevels(address.userId, model.id, config).includes(choice.effort) || !model.supportedEfforts.includes(choice.effort))
          throw new Error("Invalid selection");
        const current = this.deps.store.get(address);
        current.selection = { model: model.id, effort: choice.effort };
        this.deps.store.put(current);
        this.clearPicker(address);
        await this.safeText(address, `Выбраны ${model.id}, ${choice.effort}.`);
      }
      await this.deps.telegram.answerCallback(callbackId, undefined, this.controlAbort.signal);
    } catch {
      try {
        await this.deps.telegram.answerCallback(
          callbackId,
          "Выбор недоступен. Повторите /model.",
          this.controlAbort.signal,
        );
      } catch {}
    }
  }
  private reloaded(snapshot: ConfigSnapshot): void {
    const allowed = snapshot.valid ? [snapshot.config.ownerId,...snapshot.config.allowedUserIds] : [];
    void this.deps.engine.restrict?.(allowed).catch(() => console.error("Docker cleanup failed"));
    if (!snapshot.valid) {
      for (const controller of this.topicTitles.values()) controller.abort();
      for (const [id, controller] of this.controllers) {
        const [userId, topicId] = id.split(":").map(Number);
        if (this.preparing.has(id)) controller.abort(new AttachmentError("Обработка приостановлена. Материалы сохранены."));
        else if (!this.readSaved({userId: userId!, topicId: topicId!})?.request) controller.abort();
      }
      return;
    }
    for (const [key, controller] of this.topicTitles)
      if (!this.allowed(Number(key.split(":")[0]), snapshot.config)) controller.abort();
  }
  private reconcilePending(config: BotConfig): void {
    for (const address of this.deps.store.revokedWorkAddresses([config.ownerId, ...config.allowedUserIds])) {
      const state = this.readSaved(address);
      if (!state) continue;
      this.cancelAlbum(address);
      this.topicControls.get(dialogueKey(address))?.abort();
      this.topicControls.delete(dialogueKey(address));
      if (state.pending) {
        clearPendingPrompt(state.pending);
        state.pending.awaitingTask = true;
      }
      this.hideFiles(state, (state.queue ?? []).flatMap(task => Object.values(task.savedAttachments ?? {})));
      delete state.queue;
      delete state.clearQueueToken;
      if (state.request && (state.request.phase === "unknown" || !this.controllers.has(dialogueKey(address)))) {
        if (state.request.threadId && state.request.threadId !== state.threadId)
          this.retireThread(state, state.request.threadId);
        delete state.request;
      } else if (state.request) state.request.revoked = true;
      delete state.delivery;
      this.deps.store.put(state);
      if (!state.request || this.preparing.has(dialogueKey(address))) this.controllers.get(dialogueKey(address))?.abort();
    }
    for (const address of this.deps.store.albumAddresses()) {
      if (!this.allowed(address.userId, config) || this.albums.has(dialogueKey(address))) continue;
      const readyAt = this.readSaved(address)?.pending?.readyAt;
      if (readyAt) this.scheduleAlbum(address, readyAt);
    }
  }
  private startLegacyMigrations(userId?: number): void {
    const snapshot = this.deps.config.snapshot();
    if (!snapshot.valid || this.closed) return;
    const addresses = userId === undefined ? this.deps.store.legacyAddresses() : [{userId}];
    for (const address of addresses) {
      if (!this.allowed(address.userId, snapshot.config)) continue;
      const state = this.readSaved(address);
      if (!state || state.migration?.phase === "creating") continue;
      // Persist intent before Telegram. Ambiguous failures wait for the service update,
      // never blindly call non-idempotent createForumTopic a second time.
      state.migration = {phase: "creating"};
      this.deps.store.put(state);
      this.control(async () => {
        try {
          const topicId = await this.deps.telegram.createTopic(state.userId, "Предыдущий диалог", this.controlAbort.signal);
          this.deps.store.moveLegacy(state.userId, topicId);
        } catch (error) {
          const current = this.deps.store.get(state.userId);
          if (!current.migration) return;
          if (error && typeof error === "object" && "code" in error && typeof error.code === "number" && error.code >= 400 && error.code < 500) {
            current.migration.phase = "retry";
            this.deps.store.put(current);
          }
          await this.safeText({userId: state.userId}, "Не удалось завершить перенос прежнего диалога. История и материалы сохранены. Если тема «Предыдущий диалог» уже появилась, не создавайте её повторно. Если её нет, создайте тему с этим именем для завершения переноса.");
        }
      });
    }
  }
  private async bindLegacy(address: DialogueAddress): Promise<void> {
    const state = this.deps.store.get(address);
    if (!state.legacyBinding) return;
    try {
      if (state.threadId) {
        await this.deps.engine.bindLegacyThread(state.threadId, address);
      }
      const current = this.deps.store.get(address);
      if (!current.legacyBinding || current.threadId !== state.threadId) return;
      delete current.legacyBinding;
      delete current.bindingRetryAt;
      this.deps.store.put(current);
    } catch {
      const current = this.deps.store.get(address);
      if (!current.legacyBinding) return;
      current.bindingRetryAt = Date.now() + 30_000;
      this.deps.store.put(current);
      // Keep the original snapshot intact; a later recovery retries the binding.
      await this.safeText(address, "Прежний контекст сохранён, но перенос ещё не завершён. Повторите после перезапуска бота.");
    }
  }
  private background(work: () => void): void {
    try { work(); this.backgroundErrorReported = false; }
    catch (error) {
      if (error instanceof StoredDialogueError) return;
      if (!this.backgroundErrorReported) console.error("Не удалось восстановить фоновые операции. Данные сохранены; повторим попытку.");
      this.backgroundErrorReported = true;
      this.pendingReload = this.deps.config.snapshot();
      this.wakeAt(Date.now() + 1000);
    }
  }
  private resume(): void {
    if (this.closed || this.recovering || this.resumeQueued) return;
    this.resumeQueued = true;
    queueMicrotask(() => {
      this.resumeQueued = false;
      if (this.closed || this.recovering) return;
      clearTimeout(this.retryTimer);
      this.retryTimer = undefined;
      this.retryAt = Infinity;
      this.background(() => {
        const reload = this.pendingReload;
        this.pendingReload = undefined;
        if (reload) this.reloaded(reload);
        const snapshot = this.deps.config.snapshot();
        if (!snapshot.valid) return;
        this.reconcilePending(snapshot.config);
        const now = Date.now();
        this.recoverWrites(now);
        const dialogue = this.resumeSaved("dialogue", now);
        const queue = this.resumeSaved("queue", now);
        const preview = this.deps.telegram.deleteMessage ? this.resumeSaved("preview", now) : Infinity;
        const broadcast = this.broadcasts.resume(now) ?? Infinity;
        this.wakeAt(Math.min(dialogue, queue, preview, broadcast));
      });
    });
  }
  private wakeAt(at: number): void {
    if (this.closed || !Number.isFinite(at) || at >= this.retryAt) return;
    clearTimeout(this.retryTimer);
    this.retryAt = at;
    this.retryTimer = setTimeout(() => this.resume(), Math.min(2_147_483_647, Math.max(0, at - Date.now())));
    this.retryTimer.unref();
  }
  private resumeSaved(kind: "dialogue" | "queue" | "preview", now: number): number {
    const preview = kind === "preview";
    const retries = preview ? this.previewRetries : this.dialogueRetries;
    let next = Infinity;
    for (const address of this.deps.store.scheduledDialogues(kind)) {
      if (address.dueAt >= next && address.dueAt > now) break;
      const key = dialogueKey(address);
      if (preview ? this.previews.has(key) || this.previewCleanups.has(key) : this.jobs.has(key)) continue;
      const due = Math.max(address.dueAt, retries.get(key) ?? 0);
      if (due > now) { next = Math.min(next, due); continue; }
      if (kind === "queue") {
        const snapshot = this.deps.config.snapshot();
        if (!snapshot.valid) continue;
        if (this.atCapacity(snapshot.config)) return Math.min(next, now + 1000);
        this.slots.set(key, "starting");
      }
      const failed = (error: unknown) => {
        if (error instanceof StoredDialogueError) { retries.delete(key); return; }
        if (!retries.has(key)) console.error("Не удалось выполнить фоновую операцию. Данные сохранены; повторим попытку.");
        retries.set(key, Date.now() + 1000);
      };
      if (preview) {
        this.previewCleanups.add(key);
        this.control(async () => {
          await Promise.resolve();
          try {
            if (this.closed || !this.deps.config.snapshot().valid) return;
            await this.cleanPreviews(address);
            retries.delete(key);
          }
          catch (error) { failed(error); }
          finally { this.previewCleanups.delete(key); this.resume(); }
        });
      } else {
        this.launch(address, async () => {
          await this.runSaved(address);
          retries.delete(key);
        }, failed);
      }
    }
    return next;
  }
  private async runSaved(address: DialogueAddress): Promise<void> {
    if (this.closed || !this.deps.config.snapshot().valid) return;
    const state = this.deps.store.get(address);
    const now = Date.now();
    switch (dialogueOperations(state).find(operation => operation.dueAt <= now)?.kind) {
      case "binding": await this.bindLegacy(address); break;
      case "delete": await this.deleteDialogue(address); break;
      case "reset": await this.reset(address); break;
      case "delivery": await this.deliver(address); break;
      case "queue": {
        const snapshot = this.deps.config.snapshot();
        if (!snapshot.valid || !this.allowed(address.userId, snapshot.config)) return;
        if (state.request?.phase === "preparing") {
          await this.process(address, snapshot.config);
          break;
        }
        delete state.clearQueueToken;
        this.activate(state, state.queue!.shift()!);
        if (!state.queue!.length) delete state.queue;
        this.invalidatePicker(state);
        this.deps.store.put(state);
        await this.process(address, snapshot.config);
        break;
      }
    }
  }
  private readSaved(address: DialogueAddress): DialogueState | undefined {
    try { return this.deps.store.findDialogue(address); }
    catch (error) { if (!(error instanceof StoredDialogueError)) throw error; }
  }
  async discardOfflineUpdates(updates: TelegramUpdate[]): Promise<void> {
    for (const update of updates) {
      if (update.update_id < this.deps.store.offset) continue;
      if (update.message?.forum_topic_created || update.message?.forum_topic_edited ||
          update.callback_query?.data?.startsWith("queue:") || update.callback_query?.data?.startsWith(STOP_CALLBACK)) {
        await this.handleUpdate(update);
        continue;
      }
      if (BROADCAST_COMMAND.test(update.message?.text ?? "")) {
        this.deps.store.accept(update.update_id);
        continue;
      }
      const snapshot = this.deps.config.snapshot(),
        message = update.message,
        from = message?.from;
      if (
        snapshot.valid &&
        message?.chat.type === "private" &&
        from?.id === message.chat.id &&
        this.allowed(from.id, snapshot.config) &&
        (message.text || message.photo?.length || message.document) &&
        !this.offlineNotified.has(dialogueKey({userId:from.id,topicId:message.message_thread_id}))
      ) {
        this.offlineNotified.add(dialogueKey({userId:from.id,topicId:message.message_thread_id}));
        if (!message.message_thread_id) {
          this.deps.store.accept(update.update_id);
          this.control(() => this.safeText({userId: from.id}, OPEN_TOPIC));
          continue;
        }
        const address = {userId: from.id, topicId: message.message_thread_id};
        let state: DialogueState;
        try { state = this.deps.store.get(address); }
        catch (error) {
          if (!(error instanceof StoredDialogueError)) throw error;
          this.deps.store.accept(update.update_id);
          continue;
        }
        const notice: OutgoingPart = {
          kind: "text",
          text: "Бот был недоступен. Пожалуйста, повторите пропущенный запрос.",
        };
        if (state.request && !state.delivery) {
          this.deps.store.accept(update.update_id);
          this.control(() => this.safeText(address, notice.text));
          continue;
        }
        if (state.delivery) state.delivery.parts.push(notice);
        else state.delivery = { parts: [notice], next: 0 };
        this.deps.store.accept(update.update_id, state);
      } else this.deps.store.accept(update.update_id);
    }
    this.resume();
  }
  async recover(): Promise<void> {
    this.recovering = true;
    try {
      for (const address of this.deps.store.recoveryAddresses()) {
        try {
          const state = this.deps.store.findDialogue(address);
          if (!state) continue;
          for (const task of state.queue ?? []) {
            if (isSteerPending(task)) {
              task.steer = task.steer === "sending" ? "unknown" : "separate";
              task.noticePending = true;
              this.deps.store.put(state);
            }
            if (task.noticePending) this.control(() => this.queueNotice(address, task.id));
          }
          if (state.request?.attachments?.length && !state.request.savedAttachments && state.pending) {
            // Older versions kept the active batch and its saved file IDs in pending.
            state.request.savedAttachments = state.pending.savedFiles ?? {};
            delete state.pending;
            this.deps.store.put(state);
          }
          if (state.pending && !state.pending.readyAt) {
            clearPendingPrompt(state.pending);
            if (!state.request && !state.delivery)
              state.delivery = { parts: [{ kind: "text", text: "Материалы сохранены. После перезапуска повторите текст задания." }], next: 0 };
            this.deps.store.put(state);
          }
          if (state.request) {
            if (state.request.stopped) {
              await this.finishStopped(state, state.request.id);
              continue;
            }
            if (!state.request.revoked && (state.request.phase === "preparing" || state.request.phase === "unknown")) continue;
            const threadId = state.request.threadId ?? (state.request.repeat ? undefined : state.threadId);
            this.failRequest(state, threadId, "unknown");
          }
          if (state.retiredThreadIds?.length) await this.cleanRetiredThreads(state);
        } catch (error) {
          if (!(error instanceof StoredDialogueError)) throw error;
        }
      }
      this.startLegacyMigrations();
    } finally {
      this.recovering = false;
    }
    this.resume();
  }
  private async drainDialogues(): Promise<void> {
    await Promise.resolve();
    while (this.jobs.size || this.controlJobs.size || this.albums.size)
      await Promise.all([...this.jobs.values(), ...this.controlJobs, ...[...this.albums.values()].map((a) => a.done)]);
  }
  async drain(): Promise<void> {
    await Promise.resolve();
    await Promise.all([this.drainDialogues(), this.broadcasts.drain()]);
  }
  async shutdown(): Promise<void> {
    this.closed = true;
    // Shutdown must work even when a saved snapshot cannot be read.
    for (const album of this.albums.values()) { clearTimeout(album.timer); album.resolve(); }
    this.albums.clear();
    clearTimeout(this.retryTimer);
    this.unsubscribeConfig?.();
    this.unsubscribeWork();
    this.controlAbort.abort(new Error("Bot shutting down"));
    for (const controller of this.controllers.values())
      controller.abort(new Error("Bot shutting down"));
    await this.drain();
  }
}
