export interface TelegramUser {
  id: number;
  is_bot?: boolean;
  first_name?: string;
  last_name?: string;
  username?: string;
}

export interface TelegramChat {
  id: number;
  type: string;
  title?: string;
  username?: string;
  first_name?: string;
}

export interface TelegramMessage {
  message_id: number;
  from?: TelegramUser;
  chat: TelegramChat;
  date: number;
  text?: string;
}

export interface TelegramCallbackQuery {
  id: string;
  from: TelegramUser;
  message?: TelegramMessage;
  data?: string;
}

export interface TelegramUpdate {
  update_id: number;
  message?: TelegramMessage;
  callback_query?: TelegramCallbackQuery;
}

export interface InlineKeyboardButton {
  text: string;
  callback_data: string;
}

export interface InlineKeyboardMarkup {
  inline_keyboard: InlineKeyboardButton[][];
}

export interface TelegramBotIdentity {
  id: string;
  username: string;
  firstName: string;
}

interface TelegramApiEnvelope<T> {
  ok: boolean;
  result?: T;
  description?: string;
  error_code?: number;
}

export function escapeTelegramHtml(input: string): string {
  return input
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;');
}

export function maskBotToken(token: string): string {
  const clean = token.trim();
  if (clean.length <= 12) return '••••••';
  return `${clean.slice(0, 7)}••••${clean.slice(-4)}`;
}

async function callTelegramApi<T>(
  token: string,
  method: string,
  payload?: Record<string, unknown>,
  signal?: AbortSignal,
  timeoutMs = 15_000,
): Promise<T> {
  const url = `https://api.telegram.org/bot${encodeURIComponent(token.trim())}/${method}`;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  const onAbort = () => controller.abort();
  signal?.addEventListener('abort', onAbort, { once: true });

  try {
    const response = await fetch(url, {
      method: payload ? 'POST' : 'GET',
      headers: payload ? { 'content-type': 'application/json' } : undefined,
      body: payload ? JSON.stringify(payload) : undefined,
      signal: controller.signal,
    });
    const raw = await response.json().catch(() => null) as TelegramApiEnvelope<T> | null;
    if (!raw || !raw.ok || raw.result === undefined) {
      const desc = raw?.description || `Telegram API HTTP ${response.status}`;
      throw new Error(desc);
    }
    return raw.result;
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener('abort', onAbort);
  }
}

export async function telegramGetMe(token: string, signal?: AbortSignal): Promise<TelegramBotIdentity> {
  const me = await callTelegramApi<TelegramUser>(token, 'getMe', undefined, signal, 10_000);
  return {
    id: String(me.id),
    username: me.username ?? '',
    firstName: me.first_name ?? 'Telegram Bot',
  };
}

export function telegramGetUpdates(
  token: string,
  offset: number | undefined,
  timeoutSeconds: number,
  signal?: AbortSignal,
): Promise<TelegramUpdate[]> {
  return callTelegramApi<TelegramUpdate[]>(
    token,
    'getUpdates',
    {
      ...(offset !== undefined ? { offset } : {}),
      timeout: timeoutSeconds,
      limit: 25,
      allowed_updates: ['message', 'callback_query'],
    },
    signal,
    (timeoutSeconds + 12) * 1000,
  );
}

export async function telegramDeleteWebhook(token: string, signal?: AbortSignal): Promise<void> {
  await callTelegramApi<boolean>(token, 'deleteWebhook', { drop_pending_updates: false }, signal, 10_000);
}

export async function telegramSetWebhook(
  token: string,
  url: string,
  secretToken: string,
  signal?: AbortSignal,
): Promise<void> {
  await callTelegramApi<boolean>(
    token,
    'setWebhook',
    {
      url,
      secret_token: secretToken,
      allowed_updates: ['message', 'callback_query'],
    },
    signal,
    12_000,
  );
}

export async function telegramSetMyCommands(
  token: string,
  commands: Array<{ command: string; description: string }>,
  signal?: AbortSignal,
): Promise<void> {
  await callTelegramApi<boolean>(token, 'setMyCommands', { commands }, signal, 10_000);
}

export async function telegramSendMessage(
  token: string,
  chatId: string | number,
  htmlText: string,
  replyMarkup?: InlineKeyboardMarkup,
  signal?: AbortSignal,
): Promise<void> {
  const truncated = htmlText.length > 3900
    ? `${htmlText.slice(0, 3860)}\n\n<i>…(rút gọn do giới hạn Telegram)</i>`
    : htmlText;
  await callTelegramApi<unknown>(
    token,
    'sendMessage',
    {
      chat_id: chatId,
      text: truncated,
      parse_mode: 'HTML',
      disable_web_page_preview: true,
      ...(replyMarkup ? { reply_markup: replyMarkup } : {}),
    },
    signal,
    12_000,
  );
}

export async function telegramAnswerCallback(
  token: string,
  callbackQueryId: string,
  text?: string,
  showAlert = false,
): Promise<void> {
  await callTelegramApi<boolean>(
    token,
    'answerCallbackQuery',
    {
      callback_query_id: callbackQueryId,
      ...(text ? { text: text.slice(0, 190), show_alert: showAlert } : {}),
    },
    undefined,
    8_000,
  ).catch(() => undefined);
}
