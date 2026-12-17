import { ApiError } from '../common/errors.js';

export interface OpenAiChatMessage {
  role: 'system' | 'user' | 'assistant';
  content: string;
}

export interface OpenAiChatResult {
  content: string;
  model: string;
  promptTokens: number;
  completionTokens: number;
  totalTokens: number;
  estimated: boolean;
  latencyMs: number;
}

export function normalizeOpenAiBaseUrl(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) return '';
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new ApiError('invalid_input', 'AI endpoint URL must be a valid HTTP or HTTPS URL.', 400);
  }
  if ((parsed.protocol !== 'http:' && parsed.protocol !== 'https:') || !parsed.hostname) {
    throw new ApiError('invalid_input', 'AI endpoint URL must start with http:// or https://.', 400);
  }
  if (parsed.username || parsed.password || parsed.hash) {
    throw new ApiError('invalid_input', 'AI endpoint URL cannot contain credentials or URL fragments.', 400);
  }
  let pathname = parsed.pathname.replace(/\/+$/, '');
  if (pathname.endsWith('/chat/completions')) {
    pathname = pathname.slice(0, -'/chat/completions'.length);
  } else if (pathname.endsWith('/models')) {
    pathname = pathname.slice(0, -'/models'.length);
  }
  return `${parsed.origin}${pathname}`;
}

export function maskApiKey(raw: string): string {
  const clean = raw.trim();
  if (!clean) return '';
  if (clean.length <= 8) return `${clean.slice(0, 2)}••••`;
  const prefix = clean.slice(0, Math.min(6, clean.length - 4));
  const suffix = clean.slice(-4);
  return `${prefix}••••${suffix}`;
}

export function estimateTokens(text: string): number {
  if (!text) return 0;
  // Vietnamese/mixed UTF-8 averages ~3.2-3.8 chars per token across modern BPE tokenizers.
  return Math.max(1, Math.ceil(text.length / 3.5));
}

function extractMessageContent(payload: unknown): string {
  if (!payload || typeof payload !== 'object') return '';
  const data = payload as {
    choices?: Array<{
      message?: {
        content?: string | Array<{ type?: string; text?: string }>;
      };
      text?: string;
    }>;
  };
  const first = data.choices?.[0];
  if (!first) return '';
  const rawContent = first.message?.content;
  if (typeof rawContent === 'string') return rawContent.trim();
  if (Array.isArray(rawContent)) {
    return rawContent
      .map((part) => (part && typeof part.text === 'string' ? part.text : ''))
      .join('')
      .trim();
  }
  if (typeof first.text === 'string') return first.text.trim();
  return '';
}

function safeUpstreamErrorMessage(status: number, bodyText: string): string {
  try {
    const parsed = JSON.parse(bodyText) as { error?: { message?: string } | string; message?: string };
    const msg =
      typeof parsed.error === 'string'
        ? parsed.error
        : typeof parsed.error?.message === 'string'
          ? parsed.error.message
          : typeof parsed.message === 'string'
            ? parsed.message
            : '';
    if (msg) return `HTTP ${status}: ${msg.slice(0, 200)}`;
  } catch {
    // Non-JSON upstream error body.
  }
  return `AI upstream returned HTTP ${status}.`;
}

export async function openAiChatCompletions(options: {
  baseUrl: string;
  apiKey?: string;
  model: string;
  messages: OpenAiChatMessage[];
  temperature: number;
  maxTokens: number;
  timeoutMs: number;
}): Promise<OpenAiChatResult> {
  const base = normalizeOpenAiBaseUrl(options.baseUrl);
  if (!base) {
    throw new ApiError('ai_not_configured', 'AI endpoint URL has not been configured.', 503);
  }
  const url = `${base}/chat/completions`;
  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
    Accept: 'application/json',
  };
  if (options.apiKey?.trim()) {
    headers.Authorization = `Bearer ${options.apiKey.trim()}`;
  }

  const startedAt = performance.now();
  let response: Response;
  try {
    response = await fetch(url, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        model: options.model,
        messages: options.messages,
        temperature: options.temperature,
        max_tokens: options.maxTokens,
        stream: false,
      }),
      signal: AbortSignal.timeout(options.timeoutMs),
    });
  } catch (err) {
    const latencyMs = Math.round(performance.now() - startedAt);
    const isTimeout = err instanceof Error && (err.name === 'TimeoutError' || err.name === 'AbortError');
    throw new ApiError(
      'ai_upstream_error',
      isTimeout
        ? `AI service timed out after ${Math.round(options.timeoutMs / 1000)}s.`
        : `Could not reach AI endpoint (${latencyMs}ms).`,
      502,
    );
  }

  const latencyMs = Math.round(performance.now() - startedAt);
  const rawBody = await response.text().catch(() => '');
  if (!response.ok) {
    throw new ApiError('ai_upstream_error', safeUpstreamErrorMessage(response.status, rawBody), 502);
  }

  let parsed: Record<string, unknown>;
  try {
    parsed = JSON.parse(rawBody) as Record<string, unknown>;
  } catch {
    throw new ApiError('ai_upstream_error', 'AI upstream returned invalid JSON.', 502);
  }

  const content = extractMessageContent(parsed);
  if (!content) {
    throw new ApiError('ai_upstream_error', 'AI upstream returned an empty response.', 502);
  }

  const usage = parsed.usage as
    | { prompt_tokens?: number; completion_tokens?: number; total_tokens?: number }
    | undefined;
  const hasRealUsage =
    usage &&
    typeof usage.prompt_tokens === 'number' &&
    typeof usage.completion_tokens === 'number' &&
    Number.isFinite(usage.prompt_tokens) &&
    Number.isFinite(usage.completion_tokens);

  const promptTokens = hasRealUsage
    ? Math.max(0, Math.round(usage.prompt_tokens!))
    : estimateTokens(options.messages.map((m) => m.content).join('\n'));
  const completionTokens = hasRealUsage
    ? Math.max(0, Math.round(usage.completion_tokens!))
    : estimateTokens(content);
  const totalTokens =
    hasRealUsage && typeof usage.total_tokens === 'number' && Number.isFinite(usage.total_tokens)
      ? Math.max(promptTokens + completionTokens, Math.round(usage.total_tokens))
      : promptTokens + completionTokens;

  return {
    content,
    model: typeof parsed.model === 'string' && parsed.model.trim() ? parsed.model.trim() : options.model,
    promptTokens,
    completionTokens,
    totalTokens,
    estimated: !hasRealUsage,
    latencyMs,
  };
}

export async function openAiChatCompletionsStream(
  options: {
    baseUrl: string;
    apiKey?: string;
    model: string;
    messages: OpenAiChatMessage[];
    temperature: number;
    maxTokens: number;
    timeoutMs: number;
    signal?: AbortSignal;
  },
  onDelta: (chunk: string) => void,
): Promise<OpenAiChatResult> {
  const base = normalizeOpenAiBaseUrl(options.baseUrl);
  if (!base) {
    throw new ApiError('ai_not_configured', 'AI endpoint URL has not been configured.', 503);
  }
  const url = `${base}/chat/completions`;
  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
    Accept: 'text/event-stream, application/json',
  };
  if (options.apiKey?.trim()) {
    headers.Authorization = `Bearer ${options.apiKey.trim()}`;
  }

  const startedAt = performance.now();
  const buildSignal = () =>
    options.signal
      ? AbortSignal.any([options.signal, AbortSignal.timeout(options.timeoutMs)])
      : AbortSignal.timeout(options.timeoutMs);

  const attemptFetch = async (includeUsageOption: boolean): Promise<Response> => {
    const bodyPayload: Record<string, unknown> = {
      model: options.model,
      messages: options.messages,
      temperature: options.temperature,
      max_tokens: options.maxTokens,
      stream: true,
    };
    if (includeUsageOption) {
      bodyPayload.stream_options = { include_usage: true };
    }
    return fetch(url, {
      method: 'POST',
      headers,
      body: JSON.stringify(bodyPayload),
      signal: buildSignal(),
    });
  };

  let response: Response;
  try {
    response = await attemptFetch(true);
    if (response.status === 400) {
      // Some OpenAI-compatible HTTP proxies reject stream_options; retry cleanly without it.
      await response.text().catch(() => '');
      response = await attemptFetch(false);
    }
  } catch (err) {
    const latencyMs = Math.round(performance.now() - startedAt);
    if (options.signal?.aborted) {
      throw new ApiError('ai_aborted', 'Response generation was cancelled.', 499);
    }
    const isTimeout = err instanceof Error && (err.name === 'TimeoutError' || err.name === 'AbortError');
    throw new ApiError(
      'ai_upstream_error',
      isTimeout
        ? `AI service timed out after ${Math.round(options.timeoutMs / 1000)}s.`
        : `Could not reach AI endpoint (${latencyMs}ms).`,
      502,
    );
  }

  if (!response.ok) {
    const rawBody = await response.text().catch(() => '');
    throw new ApiError('ai_upstream_error', safeUpstreamErrorMessage(response.status, rawBody), 502);
  }

  const contentType = response.headers.get('content-type') ?? '';
  // Fallback if upstream ignored stream:true and returned standard JSON
  if (contentType.includes('application/json') || !response.body) {
    const rawBody = await response.text().catch(() => '');
    let parsed: Record<string, unknown>;
    try {
      parsed = JSON.parse(rawBody) as Record<string, unknown>;
    } catch {
      throw new ApiError('ai_upstream_error', 'AI upstream returned invalid JSON.', 502);
    }
    const content = extractMessageContent(parsed);
    if (!content) {
      throw new ApiError('ai_upstream_error', 'AI upstream returned an empty response.', 502);
    }
    onDelta(content);
    const usage = parsed.usage as
      | { prompt_tokens?: number; completion_tokens?: number; total_tokens?: number }
      | undefined;
    const hasRealUsage =
      usage &&
      typeof usage.prompt_tokens === 'number' &&
      typeof usage.completion_tokens === 'number';
    const promptTokens = hasRealUsage
      ? Math.max(0, Math.round(usage.prompt_tokens!))
      : estimateTokens(options.messages.map((m) => m.content).join('\n'));
    const completionTokens = hasRealUsage
      ? Math.max(0, Math.round(usage.completion_tokens!))
      : estimateTokens(content);
    const totalTokens =
      hasRealUsage && typeof usage.total_tokens === 'number'
        ? Math.max(promptTokens + completionTokens, Math.round(usage.total_tokens))
        : promptTokens + completionTokens;
    return {
      content,
      model: typeof parsed.model === 'string' && parsed.model.trim() ? parsed.model.trim() : options.model,
      promptTokens,
      completionTokens,
      totalTokens,
      estimated: !hasRealUsage,
      latencyMs: Math.round(performance.now() - startedAt),
    };
  }

  const reader = response.body.getReader();
  const decoder = new TextDecoder('utf-8');
  let buffer = '';
  let fullContent = '';
  let resolvedModel = options.model;
  let realUsage: { prompt: number; completion: number; total?: number } | null = null;

  const processLine = (rawLine: string) => {
    const line = rawLine.trim();
    if (!line || !line.startsWith('data:')) return;
    const dataStr = line.slice(5).trim();
    if (!dataStr || dataStr === '[DONE]') return;
    let chunk: {
      model?: string;
      choices?: Array<{
        delta?: { content?: string | Array<{ text?: string }> };
        message?: { content?: string };
        text?: string;
      }>;
      usage?: { prompt_tokens?: number; completion_tokens?: number; total_tokens?: number };
    };
    try {
      chunk = JSON.parse(dataStr) as typeof chunk;
    } catch {
      return;
    }
    if (typeof chunk.model === 'string' && chunk.model.trim()) {
      resolvedModel = chunk.model.trim();
    }
    const first = chunk.choices?.[0];
    let deltaText = '';
    if (typeof first?.delta?.content === 'string') {
      deltaText = first.delta.content;
    } else if (Array.isArray(first?.delta?.content)) {
      deltaText = first.delta.content.map((p) => (typeof p?.text === 'string' ? p.text : '')).join('');
    } else if (typeof first?.text === 'string') {
      deltaText = first.text;
    }
    if (deltaText) {
      fullContent += deltaText;
      onDelta(deltaText);
    }
    if (
      chunk.usage &&
      typeof chunk.usage.prompt_tokens === 'number' &&
      typeof chunk.usage.completion_tokens === 'number'
    ) {
      realUsage = {
        prompt: Math.max(0, Math.round(chunk.usage.prompt_tokens)),
        completion: Math.max(0, Math.round(chunk.usage.completion_tokens)),
        total:
          typeof chunk.usage.total_tokens === 'number'
            ? Math.round(chunk.usage.total_tokens)
            : undefined,
      };
    }
  };

  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      let nl = buffer.indexOf('\n');
      while (nl !== -1) {
        processLine(buffer.slice(0, nl));
        buffer = buffer.slice(nl + 1);
        nl = buffer.indexOf('\n');
      }
    }
    buffer += decoder.decode();
    if (buffer.trim()) {
      for (const tail of buffer.split('\n')) processLine(tail);
    }
  } catch (err) {
    if (options.signal?.aborted) {
      throw new ApiError('ai_aborted', 'Response generation was cancelled.', 499);
    }
    const isTimeout = err instanceof Error && (err.name === 'TimeoutError' || err.name === 'AbortError');
    throw new ApiError(
      'ai_upstream_error',
      isTimeout ? 'AI stream timed out.' : 'AI stream interrupted unexpectedly.',
      502,
    );
  } finally {
    reader.releaseLock();
  }

  const trimmed = fullContent.trim();
  if (!trimmed) {
    throw new ApiError('ai_upstream_error', 'AI upstream returned an empty stream.', 502);
  }

  const usage = realUsage as { prompt: number; completion: number; total?: number } | null;
  const latencyMs = Math.round(performance.now() - startedAt);
  const promptTokens = usage
    ? usage.prompt
    : estimateTokens(options.messages.map((m) => m.content).join('\n'));
  const completionTokens = usage ? usage.completion : estimateTokens(trimmed);
  const totalTokens =
    usage?.total !== undefined
      ? Math.max(promptTokens + completionTokens, usage.total)
      : promptTokens + completionTokens;

  return {
    content: trimmed,
    model: resolvedModel,
    promptTokens,
    completionTokens,
    totalTokens,
    estimated: !usage,
    latencyMs,
  };
}

export async function openAiListModels(options: {
  baseUrl: string;
  apiKey?: string;
  timeoutMs?: number;
}): Promise<string[]> {
  const base = normalizeOpenAiBaseUrl(options.baseUrl);
  if (!base) {
    throw new ApiError('ai_not_configured', 'AI endpoint URL has not been configured.', 400);
  }
  const url = `${base}/models`;
  const headers: Record<string, string> = { Accept: 'application/json' };
  if (options.apiKey?.trim()) {
    headers.Authorization = `Bearer ${options.apiKey.trim()}`;
  }

  let response: Response;
  try {
    response = await fetch(url, {
      method: 'GET',
      headers,
      signal: AbortSignal.timeout(options.timeoutMs ?? 15_000),
    });
  } catch {
    throw new ApiError('ai_upstream_error', 'Could not reach AI /models endpoint.', 502);
  }

  const rawBody = await response.text().catch(() => '');
  if (!response.ok) {
    throw new ApiError('ai_upstream_error', safeUpstreamErrorMessage(response.status, rawBody), 502);
  }

  try {
    const parsed = JSON.parse(rawBody) as { data?: Array<{ id?: string }> };
    const ids = (parsed.data ?? [])
      .map((item) => (typeof item?.id === 'string' ? item.id.trim() : ''))
      .filter(Boolean);
    return [...new Set(ids)].sort((a, b) => a.localeCompare(b));
  } catch {
    throw new ApiError('ai_upstream_error', 'AI /models endpoint returned invalid JSON.', 502);
  }
}
