import { describe, expect, it } from 'vitest';
import {
  getSuggestionsForRoute,
  KNOWLEDGE_BASE_CATALOG,
  retrieveKnowledgeContext,
} from '../src/ai/knowledge-base.js';
import {
  estimateTokens,
  maskApiKey,
  normalizeOpenAiBaseUrl,
} from '../src/ai/openai-http.client.js';
import { buildSystemPrompt, extractQuickLinks } from '../src/ai/prompt-builder.js';

describe('AI Assistant Knowledge Base, Prompt Rules & OpenAI HTTP Client', () => {
  it('accepts both HTTP and HTTPS OpenAI /v1 base URLs and normalizes suffixes', () => {
    expect(normalizeOpenAiBaseUrl('http://127.0.0.1:8000/v1/')).toBe('http://127.0.0.1:8000/v1');
    expect(normalizeOpenAiBaseUrl('http://10.0.0.5:11434/v1/chat/completions')).toBe(
      'http://10.0.0.5:11434/v1',
    );
    expect(normalizeOpenAiBaseUrl('https://api.openai.com/v1/models')).toBe(
      'https://api.openai.com/v1',
    );
    expect(() => normalizeOpenAiBaseUrl('ftp://example.com/v1')).toThrow();
    expect(() => normalizeOpenAiBaseUrl('http://user:pass@example.com/v1')).toThrow();
  });

  it('masks API keys safely and estimates tokens consistently', () => {
    expect(maskApiKey('sk-proj-1234567890abcdef')).toBe('sk-pro••••cdef');
    expect(maskApiKey('short')).toBe('sh••••');
    expect(estimateTokens('Hướng dẫn tích hợp OIDC')).toBeGreaterThan(4);
  });

  it('retrieves route-aware and Vietnamese diacritic-insensitive knowledge modules', () => {
    expect(KNOWLEDGE_BASE_CATALOG.length).toBeGreaterThanOrEqual(14);
    const sec = retrieveKnowledgeContext({
      routePath: '/account/security',
      query: 'lam sao them passkey touch id',
      isAdmin: false,
    });
    expect(sec.docs.some((d) => d.id === 'overview-and-architecture')).toBe(true);
    expect(sec.docs.some((d) => d.id === 'tab-account-security')).toBe(true);

    const aiAdmin = retrieveKnowledgeContext({
      routePath: '/internal/ai',
      query: 'doi api key va han muc token khach an danh qua telegram',
      isAdmin: true,
    });
    expect(aiAdmin.docs.some((d) => d.id === 'tab-admin-ai')).toBe(true);
    expect(aiAdmin.docs.some((d) => d.id === 'tab-admin-telegram')).toBe(true);

    expect(getSuggestionsForRoute('/account/applications/kcp', 'vi').length).toBeGreaterThan(2);
  });

  it('builds grounded system prompts and strictly filters quick navigation links by role', () => {
    const prompt = buildSystemPrompt({
      origin: 'https://auth.kwork.io.vn',
      routePath: '/account/mcp',
      locale: 'vi',
      actorType: 'user',
      userName: 'An',
      roles: ['user'],
      query: 'ket noi cursor mcp',
      recentUserTurns: [],
      customInstructions: 'Support email: support@kwork.io.vn',
    });
    expect(prompt.systemPrompt).toContain('CHỈ TRẢ LỜI CÁC CHỦ ĐỀ LIÊN QUAN ĐẾN K-SSO VÀ KWORK');
    expect(prompt.systemPrompt).toContain('TỪ CHỐI TRIỆT ĐỂ MỌI CÂU HỎI NGOÀI LỀ');
    expect(prompt.systemPrompt).toContain('KHÔNG BAO GIỜ yêu cầu người dùng cung cấp mật khẩu');
    expect(prompt.systemPrompt).toContain('/account/mcp');
    expect(prompt.systemPrompt).toContain('Support email: support@kwork.io.vn');

    const raw =
      'Làm theo các bước trên.\n[[nav:/account/security|Mở Bảo mật]] [[nav:/internal/ai|Mở AI Admin]] [[nav:/evil|Hack]]';
    const memberLinks = extractQuickLinks(raw, false);
    expect(memberLinks.quickLinks).toEqual([{ path: '/account/security', label: 'Mở Bảo mật' }]);
    expect(memberLinks.cleanReply).toBe('Làm theo các bước trên.');

    const adminLinks = extractQuickLinks(raw, true);
    expect(adminLinks.quickLinks).toEqual([
      { path: '/account/security', label: 'Mở Bảo mật' },
      { path: '/internal/ai', label: 'Mở AI Admin' },
    ]);
  });
});
