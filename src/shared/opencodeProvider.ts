import { DEFAULT_OPENCODE_MODEL, OPENCODE_CHAT_ENDPOINT, OPENCODE_MODELS_ENDPOINT } from './opencode';
import { buildPlannerPrompt, buildReplanPrompt } from './plannerPrompt';
import { fetchWithProviderRetry } from './providerHttp';
import { generatedPlanSchema } from './schemas';
import type { DesktopObservation, OpenCodeModel, Plan, ReplanContext } from './types';

export interface OpenCodePlanRequest {
  apiKey: string;
  prompt: string;
  observation: DesktopObservation;
  replan?: ReplanContext;
  model?: string;
  fetchImpl?: typeof fetch;
}

interface OpenCodeChatResponse {
  choices?: Array<{
    message?: {
      content?: string | Array<{ text?: string }>;
    };
  }>;
}

function extractText(data: unknown): string {
  const response = data as OpenCodeChatResponse;
  const content = response?.choices?.[0]?.message?.content;
  if (typeof content === 'string') return content.trim();
  if (!Array.isArray(content)) return '';
  return content
    .map((part) =>
      part && typeof part === 'object' && typeof part.text === 'string' ? part.text : ''
    )
    .join('')
    .trim();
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

function redact(text: string, key: string): string {
  return key ? text.split(key).join('[redacted]') : text;
}

function chatHttpError(status: number, detail: string, modelId: string): string {
  if (status === 401) {
    return 'OpenCode rejected the API key (401). Check the OpenCode API key in Settings.';
  }
  if (status === 403) {
    return "OpenCode denied access (403). Check the key's workspace access and model permissions.";
  }
  if (status === 400 || status === 404) {
    return `OpenCode model "${modelId}" was rejected (${status}). Check the model ID or refresh the model list.`;
  }
  return `OpenCode request failed (${status})${detail ? `: ${detail}` : ''}`;
}

function modelsHttpError(status: number, detail: string): string {
  if (status === 401) {
    return 'OpenCode rejected the API key (401). Check the OpenCode API key in Settings.';
  }
  if (status === 403) {
    return "OpenCode denied access (403). Check the key's workspace access and model permissions.";
  }
  return `OpenCode request failed (${status})${detail ? `: ${detail}` : ''}`;
}

async function readErrorDetail(response: Response, key: string): Promise<string> {
  try {
    return redact(await response.text(), key).slice(0, 200);
  } catch {
    return '';
  }
}

export async function requestOpenCodePlan({
  apiKey,
  prompt,
  observation,
  replan,
  model = DEFAULT_OPENCODE_MODEL,
  fetchImpl = fetch
}: OpenCodePlanRequest): Promise<Plan> {
  const key = apiKey.trim();
  if (!key) {
    throw new Error('OpenCode API key is required for the live provider.');
  }
  const requestPrompt = prompt.trim();
  if (!requestPrompt && !replan) {
    throw new Error('Enter a request before planning the desktop session.');
  }
  const modelId = model.trim();
  if (!modelId) {
    throw new Error('Enter an OpenCode model ID before planning.');
  }

  const instructions = replan
    ? buildReplanPrompt(requestPrompt, observation, replan)
    : buildPlannerPrompt(requestPrompt, observation);
  const response = await fetchWithProviderRetry(fetchImpl, OPENCODE_CHAT_ENDPOINT, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${key}`
    },
    body: JSON.stringify({
      model: modelId,
      messages: [{ role: 'user', content: instructions }],
      temperature: 0.1,
      stream: false
    })
  });

  if (!response.ok) {
    const detail = await readErrorDetail(response, key);
    throw new Error(chatHttpError(response.status, detail, modelId));
  }

  let data: unknown;
  try {
    data = await response.json();
  } catch {
    throw new Error('OpenCode returned an invalid response.');
  }
  const text = extractText(data);
  if (!text) {
    throw new Error('OpenCode returned an empty plan.');
  }

  let raw: unknown;
  try {
    raw = JSON.parse(extractJson(text));
  } catch {
    throw new Error('OpenCode returned an invalid JSON plan.');
  }

  const result = generatedPlanSchema.safeParse(raw);
  if (!result.success) {
    const first = result.error.issues[0];
    const where = first?.path.length ? `${first.path.join('.')}: ` : '';
    const issueMessage = `${where}${first?.message ?? 'invalid plan'}`;
    throw new Error(`OpenCode returned an invalid plan: ${issueMessage}.`);
  }
  const parsed = result.data;
  return {
    id: `opencode-${Date.now()}`,
    title: parsed.title,
    summary: parsed.summary,
    warnings: parsed.warnings,
    steps: parsed.steps.map((step, index) => ({
      id: `opencode-${index + 1}`,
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

export async function listOpenCodeModels({
  apiKey,
  fetchImpl = fetch
}: {
  apiKey: string;
  fetchImpl?: typeof fetch;
}): Promise<OpenCodeModel[]> {
  const key = apiKey.trim();
  if (!key) {
    throw new Error('OpenCode API key is required to refresh models.');
  }

  const response = await fetchImpl(OPENCODE_MODELS_ENDPOINT, {
    method: 'GET',
    headers: { Authorization: `Bearer ${key}` }
  });

  if (!response.ok) {
    const detail = await readErrorDetail(response, key);
    throw new Error(modelsHttpError(response.status, detail));
  }

  let data: unknown;
  try {
    data = await response.json();
  } catch {
    throw new Error('OpenCode returned an invalid response.');
  }
  const items = (data as { data?: unknown } | null)?.data;
  if (!Array.isArray(items)) {
    throw new Error('OpenCode returned an invalid models list.');
  }

  const seen = new Set<string>();
  const models: OpenCodeModel[] = [];
  for (const item of items) {
    if (!item || typeof item !== 'object') continue;
    const record = item as {
      id?: unknown;
      name?: unknown;
      owned_by?: unknown;
      type?: unknown;
    };
    if (typeof record.type === 'string' && record.type !== 'chat') continue;
    if (typeof record.id !== 'string' || !record.id.trim()) continue;
    const id = record.id.trim();
    if (seen.has(id)) continue;
    seen.add(id);
    const name =
      typeof record.name === 'string' && record.name.trim() ? record.name.trim() : id;
    const ownedBy =
      typeof record.owned_by === 'string' && record.owned_by.trim()
        ? record.owned_by.trim()
        : undefined;
    models.push(ownedBy ? { id, name, ownedBy } : { id, name });
  }

  models.sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  return models.slice(0, 500);
}
