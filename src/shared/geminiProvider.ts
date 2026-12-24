import { buildPlannerPrompt, buildReplanPrompt } from './plannerPrompt';
import { fetchWithProviderRetry } from './providerHttp';
import { generatedPlanSchema } from './schemas';
import type { DesktopObservation, Plan, ReplanContext } from './types';

export interface GeminiPlanRequest {
  apiKey: string;
  prompt: string;
  observation: DesktopObservation;
  replan?: ReplanContext;
  model?: string;
  fetchImpl?: typeof fetch;
}

interface GeminiResponse {
  candidates?: Array<{
    content?: {
      parts?: Array<{ text?: string }>;
    };
  }>;
}

function extractText(data: unknown): string {
  const response = data as GeminiResponse;
  const parts = response?.candidates?.[0]?.content?.parts;
  if (!parts) return '';
  return parts.map((part) => part.text ?? '').join('').trim();
}

export async function requestGeminiPlan({
  apiKey,
  prompt,
  observation,
  replan,
  model = 'gemini-4-neon',
  fetchImpl = fetch
}: GeminiPlanRequest): Promise<Plan> {
  const key = apiKey.trim();
  if (!key) {
    throw new Error('Gemini API key is required for the live provider.');
  }
  const requestPrompt = prompt.trim();
  if (!requestPrompt && !replan) {
    throw new Error('Enter a request before planning the desktop session.');
  }

  const endpoint = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(
    model
  )}:generateContent?key=${encodeURIComponent(key)}`;

  const instructions = replan
    ? buildReplanPrompt(requestPrompt, observation, replan)
    : buildPlannerPrompt(requestPrompt, observation);

  const response = await fetchWithProviderRetry(fetchImpl, endpoint, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      contents: [{ role: 'user', parts: [{ text: instructions }] }],
      generationConfig: {
        responseMimeType: 'application/json',
        temperature: 0.1
      }
    })
  });

  if (!response.ok) {
    let detail = '';
    try {
      detail = (await response.text()).slice(0, 200);
    } catch {
      detail = '';
    }
    throw new Error(`Gemini request failed (${response.status})${detail ? `: ${detail}` : ''}`);
  }

  const data: unknown = await response.json();
  const text = extractText(data);
  if (!text) {
    throw new Error('Gemini returned an empty plan.');
  }

  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    throw new Error('Gemini returned an invalid JSON plan.');
  }

  const parsed = generatedPlanSchema.parse(raw);
  return {
    id: `gemini-${Date.now()}`,
    title: parsed.title,
    summary: parsed.summary,
    warnings: parsed.warnings,
    steps: parsed.steps.map((step, index) => ({
      id: `gemini-${index + 1}`,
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
