// The only module in the app that talks to an LLM provider (spec 024).
// Groq's OpenAI-compatible chat completions endpoint, called with the
// built-in fetch (no SDK, see spec 024's Dependency decision). Server-only:
// never import this from a 'use client' file. The `server-only` package is
// not installed, so that rule is enforced by review and spec 026's
// constraints rather than an import guard.
//
// The reply is untrusted: callGroqStructured returns `unknown`, and
// lib/buildingReport.ts's grounding filter decides what survives.

export const GROQ_CHAT_COMPLETIONS_URL = 'https://api.groq.com/openai/v1/chat/completions';
export const DEFAULT_REPORT_MODEL_ID = 'openai/gpt-oss-120b';
export const MODEL_REQUEST_TIMEOUT_MS = 30_000;
// gpt-oss models are reasoning models: reasoning tokens count against this
// limit, so it is generous and reasoning_effort is 'low' to keep replies from
// being cut off (spec 024).
export const DEFAULT_MAX_COMPLETION_TOKENS = 4_000;
export const REPORT_REASONING_EFFORT = 'low';

const PLACEHOLDER_MARKERS = ['your_groq_api_key_here'];

export class ModelUnavailableError extends Error {
  constructor(reason: string) {
    // Carries the status or error kind only, never the key or request body.
    super(`Report model unavailable: ${reason}`);
    this.name = 'ModelUnavailableError';
  }
}

export interface GroqStructuredRequest {
  system: string;
  userMessage: string;
  schemaName: string;
  schema: Record<string, unknown>;
  maxCompletionTokens?: number;
}

export function isGroqApiKeyPlaceholder(key: string | undefined): boolean {
  if (!key || key.trim().length === 0) return true;
  return PLACEHOLDER_MARKERS.some((marker) => key.includes(marker));
}

export function getReportModelId(): string {
  const override = process.env.GROQ_REPORT_MODEL;
  return override && override.trim().length > 0 ? override.trim() : DEFAULT_REPORT_MODEL_ID;
}

function readCompletedContent(payload: unknown): string | null {
  if (typeof payload !== 'object' || payload === null) return null;
  const choices = (payload as { choices?: unknown }).choices;
  if (!Array.isArray(choices) || choices.length === 0) return null;
  const choice = choices[0] as { message?: unknown; finish_reason?: unknown } | null;
  if (choice?.finish_reason === 'length') return null;
  const message = choice?.message;
  if (typeof message !== 'object' || message === null) return null;
  const content = (message as { content?: unknown }).content;
  return typeof content === 'string' && content.length > 0 ? content : null;
}

export async function callGroqStructured(request: GroqStructuredRequest): Promise<unknown> {
  const apiKey = process.env.GROQ_API_KEY;
  if (isGroqApiKeyPlaceholder(apiKey)) {
    throw new ModelUnavailableError('GROQ_API_KEY is not configured');
  }

  let response: Response;
  try {
    response = await fetch(GROQ_CHAT_COMPLETIONS_URL, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${apiKey}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify({
        model: getReportModelId(),
        temperature: 0,
        reasoning_effort: REPORT_REASONING_EFFORT,
        max_completion_tokens: request.maxCompletionTokens ?? DEFAULT_MAX_COMPLETION_TOKENS,
        messages: [
          { role: 'system', content: request.system },
          { role: 'user', content: request.userMessage },
        ],
        response_format: {
          type: 'json_schema',
          json_schema: { name: request.schemaName, strict: true, schema: request.schema },
        },
      }),
      signal: AbortSignal.timeout(MODEL_REQUEST_TIMEOUT_MS),
    });
  } catch (error) {
    const kind = error instanceof Error && error.name === 'TimeoutError' ? 'timeout' : 'network error';
    throw new ModelUnavailableError(kind);
  }

  if (!response.ok) {
    throw new ModelUnavailableError(`HTTP ${response.status}`);
  }

  const content = readCompletedContent(await response.json().catch(() => null));
  if (content === null) {
    throw new ModelUnavailableError('empty or cut-off reply');
  }
  try {
    return JSON.parse(content) as unknown;
  } catch {
    throw new ModelUnavailableError('unparseable reply');
  }
}
