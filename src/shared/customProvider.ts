import { isValidHeaderName, isValidHeaderValue } from './customProviderHeaders';
import { resolveCustomEndpoint } from './customProviderEndpoint';
import { buildPlannerPrompt, buildReplanPrompt } from './plannerPrompt';
import { fetchWithProviderRetry } from './providerHttp';
import { generatedPlanSchema } from './schemas';
import type {
  CustomProviderConnection,
  CustomProviderTestResult,
  DesktopObservation,
  Plan,
  ReplanContext
} from './types';

export interface CustomProviderPlanRequest {
  profile: CustomProviderConnection;
  prompt: string;
  observation: DesktopObservation;
  replan?: ReplanContext;
  fetchImpl?: typeof fetch;
}

export interface CustomProviderTestRequest {
  profile: CustomProviderConnection;
  fetchImpl?: typeof fetch;
}

interface PreparedCustomRequest {
  endpoint: string;
  headers: Record<string, string>;
  model: string;
}

interface CustomChatResponse {
  choices?: Array<{
    message?: { content?: string | Array<{ text?: string }> };
    text?: string;
  }>;
}

interface CustomGeminiResponse {
  candidates?: Array<{
    content?: { parts?: Array<{ text?: string }> };
  }>;
}

function buildHeaders(
  profile: CustomProviderConnection,
  customHeaders: Record<string, string>
): Record<string, string> {
  const headers: Record<string, string> = { 'Content-Type': 'application/json' };
  for (const [name, value] of Object.entries(customHeaders)) headers[name] = value;
  const hasHeader = (headerName: string): boolean =>
    Object.keys(headers).some((name) => name.toLowerCase() === headerName);
  const key = profile.apiKey.trim();
  if (!key) return headers;
  if (profile.format === 'openai') {
    if (!hasHeader('authorization')) headers.Authorization = `Bearer ${key}`;
  } else if (!hasHeader('x-goog-api-key') && !hasHeader('authorization')) {
    headers['x-goog-api-key'] = key;
  }
  return headers;
}

function prepareCustomRequest(profile: CustomProviderConnection): PreparedCustomRequest {
  const resolved = resolveCustomEndpoint(profile.baseUrl, profile.format, profile.model);
  if (!resolved.ok) {
    throw new Error(resolved.error);
  }
  const model = profile.model.trim();
  if (!model) {
    throw new Error('Enter a model ID for the custom provider.');
  }
  const customHeaders = profile.headers ?? {};
  for (const [name, value] of Object.entries(customHeaders)) {
    if (!isValidHeaderName(name)) {
      throw new Error(
        "Custom provider header names must use letters, digits, and !#$%&'*+-.^_`|~."
      );
    }
    if (!isValidHeaderValue(value)) {
      throw new Error('Custom provider header values must be single-line.');
    }
  }
  return {
    endpoint: resolved.endpoint,
    headers: buildHeaders(profile, customHeaders),
    model
  };
}

function buildBody(
  profile: CustomProviderConnection,
  model: string,
  prompt: string,
  test: boolean
): unknown {
  const temperature = test ? 0 : 0.1;
  if (profile.format === 'openai') {
    return {
      model,
      messages: [{ role: 'user', content: prompt }],
      temperature,
      stream: false
    };
  }
  return {
    contents: [{ role: 'user', parts: [{ text: prompt }] }],
    generationConfig: {
      ...(test ? {} : { responseMimeType: 'application/json' }),
      temperature
    }
  };
}

async function sendCustomRequest(
  profile: CustomProviderConnection,
  prepared: PreparedCustomRequest,
  prompt: string,
  test: boolean,
  fetchImpl: typeof fetch
): Promise<Response> {
  return fetchWithProviderRetry(fetchImpl, prepared.endpoint, {
    method: 'POST',
    headers: prepared.headers,
    body: JSON.stringify(buildBody(profile, prepared.model, prompt, test))
  });
}

function extractOpenAIText(data: unknown): string | null {
  const response = data as CustomChatResponse;
  const choice = response?.choices?.[0];
  if (!choice) return null;
  const content = choice.message?.content;
  if (typeof content === 'string') return content.trim();
  if (Array.isArray(content)) {
    return content
      .map((part) =>
        part && typeof part === 'object' && typeof part.text === 'string' ? part.text : ''
      )
      .join('')
      .trim();
  }
  if (typeof choice.text === 'string') return choice.text.trim();
  return null;
}

function extractGeminiText(data: unknown): string | null {
  const response = data as CustomGeminiResponse;
  const parts = response?.candidates?.[0]?.content?.parts;
  if (!Array.isArray(parts)) return null;
  return parts
    .map((part) =>
      part && typeof part === 'object' && typeof part.text === 'string' ? part.text : ''
    )
    .join('')
    .trim();
}

function extractContent(data: unknown, profile: CustomProviderConnection): string | null {
  return profile.format === 'openai' ? extractOpenAIText(data) : extractGeminiText(data);
}

function extractJson(text: string): string {
  let trimmed = text.trim();
  const fence = /^```(?:json)?\s*([\s\S]*?)\s*```$/i.exec(trimmed);
  if (fence) trimmed = fence[1].trim();
  const start = trimmed.indexOf('{');
  const end = trimmed.lastIndexOf('}');
  if (start !== -1 && end > start) return trimmed.slice(start, end + 1);
  return trimmed;
}

function redactSecrets(text: string, profile: CustomProviderConnection): string {
  const values = [
    profile.apiKey.trim(),
    profile.baseUrl.trim(),
    ...Object.values(profile.headers ?? {}).map((value) => value.trim())
  ]
    .filter((value) => value.length >= 4)
    .sort((a, b) => b.length - a.length);
  let redacted = text;
  for (const value of values) redacted = redacted.split(value).join('[redacted]');
  return redacted;
}

async function readErrorDetail(
  response: Response,
  profile: CustomProviderConnection
): Promise<string> {
  try {
    return redactSecrets(await response.text(), profile).slice(0, 200);
  } catch {
    return '';
  }
}

function customHttpError(
  status: number,
  detail: string,
  profile: CustomProviderConnection,
  endpoint: string
): string {
  if (status === 401) {
    return "Custom provider rejected the API key (401). Check the profile's API key.";
  }
  if (status === 403) {
    return "Custom provider denied access (403). Check the profile's permissions.";
  }
  if (status === 404) {
    const hint =
      profile.format === 'gemini'
        ? 'Check the base URL (usually ends in /v1beta) and model ID. Lumen appends /models/<model>:generateContent unless the URL already ends with :generateContent.'
        : 'Check the base URL (usually ends in /v1) and model ID. Lumen appends /chat/completions unless the URL already ends with it.';
    return `Custom provider endpoint was not found (404): POST ${endpoint} returned 404. ${hint}`;
  }
  if (status === 400) {
    return 'Custom provider rejected the request (400). Check the request format, base URL, and model ID.';
  }
  return `Custom provider request failed (${status})${detail ? `: ${detail}` : ''}`;
}

export async function requestCustomProviderPlan({
  profile,
  prompt,
  observation,
  replan,
  fetchImpl = fetch
}: CustomProviderPlanRequest): Promise<Plan> {
  const requestPrompt = prompt.trim();
  if (!requestPrompt && !replan) {
    throw new Error('Enter a request before planning the desktop session.');
  }
  const prepared = prepareCustomRequest(profile);
  const instructions = replan
    ? buildReplanPrompt(requestPrompt, observation, replan)
    : buildPlannerPrompt(requestPrompt, observation);

  let response: Response;
  try {
    response = await sendCustomRequest(profile, prepared, instructions, false, fetchImpl);
  } catch {
    throw new Error(
      'Could not reach the custom provider. Check the base URL and network connection.'
    );
  }

  if (!response.ok) {
    const detail = await readErrorDetail(response, profile);
    throw new Error(customHttpError(response.status, detail, profile, prepared.endpoint));
  }

  let data: unknown;
  try {
    data = await response.json();
  } catch {
    throw new Error('Custom provider returned an invalid response.');
  }
  const text = extractContent(data, profile);
  if (text === null) {
    throw new Error('Custom provider returned an invalid response.');
  }
  if (!text) {
    throw new Error('Custom provider returned an empty plan.');
  }

  let raw: unknown;
  try {
    raw = JSON.parse(extractJson(text));
  } catch {
    throw new Error('Custom provider returned an invalid JSON plan.');
  }

  const result = generatedPlanSchema.safeParse(raw);
  if (!result.success) {
    const first = result.error.issues[0];
    const where = first?.path.length ? `${first.path.join('.')}: ` : '';
    const issueMessage = `${where}${first?.message ?? 'invalid plan'}`;
    throw new Error(`Custom provider returned an invalid plan: ${issueMessage}.`);
  }
  const parsed = result.data;
  return {
    id: `custom-${Date.now()}`,
    title: parsed.title,
    summary: parsed.summary,
    warnings: parsed.warnings,
    steps: parsed.steps.map((step, index) => ({
      id: `custom-${index + 1}`,
      kind: step.kind,
      label: step.label,
      target: step.target,
      text: step.text,
      key: step.key,
      amount: step.amount,
      requiresApproval: step.requiresApproval,
      risk: step.risk,
      verification: step.verification
    }))
  };
}

export async function testCustomProvider({
  profile,
  fetchImpl = fetch
}: CustomProviderTestRequest): Promise<CustomProviderTestResult> {
  let prepared: PreparedCustomRequest;
  try {
    prepared = prepareCustomRequest(profile);
  } catch (error) {
    return {
      ok: false,
      message: error instanceof Error ? error.message : String(error)
    };
  }

  let response: Response;
  try {
    response = await sendCustomRequest(profile, prepared, 'Reply with OK.', true, fetchImpl);
  } catch {
    return {
      ok: false,
      message:
        'Connection failed: could not reach the custom provider. Check the base URL and network connection.'
    };
  }

  if (!response.ok) {
    const detail = await readErrorDetail(response, profile);
    return {
      ok: false,
      message: `Connection failed: ${customHttpError(response.status, detail, profile, prepared.endpoint)}`
    };
  }

  let data: unknown;
  try {
    data = await response.json();
  } catch {
    return {
      ok: false,
      message: 'Connection failed: custom provider returned an invalid response.'
    };
  }
  const text = extractContent(data, profile);
  if (text === null) {
    return {
      ok: false,
      message: 'Connection failed: the response did not match the selected request format.'
    };
  }
  if (!text) {
    return {
      ok: false,
      message:
        'Connection failed: the model returned an empty reply. Check the request format and model ID.'
    };
  }
  return { ok: true, message: `Connection succeeded (HTTP ${response.status}).` };
}
