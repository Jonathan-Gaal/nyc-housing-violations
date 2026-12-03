import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  GROQ_CHAT_COMPLETIONS_URL,
  ModelUnavailableError,
  callGroqStructured,
} from '@/lib/groqClient';

const request = {
  system: 'system text',
  userMessage: '<violation_records>[]</violation_records>',
  schemaName: 'record_report_statements',
  schema: { type: 'object' },
};

function jsonResponse(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
}

function contentResponse(content: string): Response {
  return jsonResponse(200, { choices: [{ message: { role: 'assistant', content } }] });
}

const fetchMock = vi.fn();

beforeEach(() => {
  fetchMock.mockReset();
  vi.stubGlobal('fetch', fetchMock);
  vi.stubEnv('GROQ_API_KEY', 'gsk_test');
  vi.stubEnv('GROQ_REPORT_MODEL', '');
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

describe('callGroqStructured', () => {
  it('(g) sends one strict json_schema request with the default model', async () => {
    fetchMock.mockResolvedValue(contentResponse('{"statements":[]}'));
    await expect(callGroqStructured(request)).resolves.toEqual({ statements: [] });

    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(url).toBe(GROQ_CHAT_COMPLETIONS_URL);
    expect(url).toBe('https://api.groq.com/openai/v1/chat/completions');
    expect((init.headers as Record<string, string>).authorization).toBe('Bearer gsk_test');
    const body = JSON.parse(init.body as string);
    expect(body.model).toBe('openai/gpt-oss-120b');
    expect(body.response_format.type).toBe('json_schema');
    expect(body.response_format.json_schema.strict).toBe(true);
    expect(body.response_format.json_schema.name).toBe('record_report_statements');
    expect(body.reasoning_effort).toBe('low');
    expect(body.max_completion_tokens).toBe(4000);
  });

  it('(g) honors the GROQ_REPORT_MODEL override', async () => {
    vi.stubEnv('GROQ_REPORT_MODEL', 'openai/gpt-oss-20b');
    fetchMock.mockResolvedValue(contentResponse('{"statements":[]}'));
    await callGroqStructured(request);
    const body = JSON.parse((fetchMock.mock.calls[0] as [string, RequestInit])[1].body as string);
    expect(body.model).toBe('openai/gpt-oss-20b');
  });

  it.each([503, 429])('(g) rejects with ModelUnavailableError on HTTP %i', async (status) => {
    fetchMock.mockResolvedValue(jsonResponse(status, { error: 'busy' }));
    await expect(callGroqStructured(request)).rejects.toBeInstanceOf(ModelUnavailableError);
  });

  it.each([undefined, '', 'your_groq_api_key_here'])(
    '(g) rejects without calling fetch when the key is %j',
    async (key) => {
      vi.stubEnv('GROQ_API_KEY', key as string);
      await expect(callGroqStructured(request)).rejects.toBeInstanceOf(ModelUnavailableError);
      expect(fetchMock).toHaveBeenCalledTimes(0);
    }
  );

  it('(g) rejects when the content is not JSON, so a failed call is never cached', async () => {
    fetchMock.mockResolvedValue(contentResponse('Sure! Here is a summary.'));
    await expect(callGroqStructured(request)).rejects.toBeInstanceOf(ModelUnavailableError);
  });

  it('(g) rejects when the reply was cut off by the token limit', async () => {
    fetchMock.mockResolvedValue(
      jsonResponse(200, { choices: [{ finish_reason: 'length', message: { content: '{"statements":[' } }] })
    );
    await expect(callGroqStructured(request)).rejects.toBeInstanceOf(ModelUnavailableError);
  });

  it('(g) rejects when there is no content', async () => {
    fetchMock.mockResolvedValue(jsonResponse(200, { choices: [{ message: { content: null } }] }));
    await expect(callGroqStructured(request)).rejects.toBeInstanceOf(ModelUnavailableError);
  });

  it('rejects with ModelUnavailableError on a network error and never leaks the key', async () => {
    fetchMock.mockRejectedValue(new TypeError('fetch failed'));
    const error = await callGroqStructured(request).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(ModelUnavailableError);
    expect(String((error as Error).message)).not.toContain('gsk_test');
  });
});
