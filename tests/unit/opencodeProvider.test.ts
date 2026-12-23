import { describe, expect, it } from 'vitest';
import {
  DEFAULT_OPENCODE_MODEL,
  OPENCODE_CHAT_ENDPOINT,
  OPENCODE_MODELS_ENDPOINT
} from '../../src/shared/opencode';
import { listOpenCodeModels, requestOpenCodePlan } from '../../src/shared/opencodeProvider';
import { settingsSchema } from '../../src/shared/schemas';
import type { DesktopObservation } from '../../src/shared/types';

const observation: DesktopObservation = {
  activeWindow: {
    id: '1',
    pid: 42,
    title: 'Lumen target',
    app: 'Xmessage',
    bounds: { x: 0, y: 0, width: 400, height: 200 }
  },
  targets: [
    {
      role: 'text',
      label: 'OK',
      bounds: { x: 80, y: 100, width: 40, height: 24 },
      source: 'ocr',
      confidence: 0.9
    }
  ],
  accessibility: 'empty',
  ocr: 'ready',
  notice: 'No accessibility applications are registered; using OCR fallback.'
};

const planFixture = {
  title: 'Click OK',
  summary: 'Click the OK button and verify the screen changed.',
  warnings: [],
  steps: [
    {
      kind: 'click',
      label: 'Click OK',
      target: { role: 'button', label: 'OK', exact: true },
      requiresApproval: false,
      risk: 'low',
      verification: { kind: 'changed', timeoutMs: 1500 }
    }
  ]
};

function jsonResponse(payload: unknown, status = 200): Response {
  return {
    ok: status >= 200 && status < 300,
    status,
    json: async () => payload,
    text: async () => JSON.stringify(payload)
  } as unknown as Response;
}

function chatResponse(content: string | Array<{ text: string }>, status = 200): Response {
  return jsonResponse({ choices: [{ message: { content } }] }, status);
}

function errorResponse(status: number, body = ''): Response {
  return {
    ok: false,
    status,
    text: async () => body,
    json: async () => {
      throw new Error('no json');
    }
  } as unknown as Response;
}

function invalidJsonResponse(): Response {
  return {
    ok: true,
    status: 200,
    json: async () => {
      throw new SyntaxError('bad body');
    },
    text: async () => ''
  } as unknown as Response;
}

describe('OpenCode Console text planner adapter', () => {
  it('sends the default non-OpenAI model, key, and shared planner prompt', async () => {
    let seenUrl = '';
    let seenInit: RequestInit | undefined;
    const fetchImpl = (async (url: string | URL | Request, init?: RequestInit) => {
      seenUrl = String(url);
      seenInit = init;
      return chatResponse(JSON.stringify(planFixture));
    }) as unknown as typeof fetch;

    const plan = await requestOpenCodePlan({
      apiKey: ' test-key ',
      prompt: 'Click OK.',
      observation,
      fetchImpl
    });

    expect(seenUrl).toBe(OPENCODE_CHAT_ENDPOINT);
    expect(seenUrl).toBe('https://opencode.ai/inference/openai/v1/chat/completions');
    expect(seenUrl.toLowerCase()).not.toContain('openai.com');
    expect(seenInit?.method).toBe('POST');
    const headers = seenInit?.headers as Record<string, string>;
    expect(headers.Authorization).toBe('Bearer test-key');
    expect(headers['Content-Type']).toBe('application/json');

    const body = JSON.parse(String(seenInit?.body)) as {
      model: string;
      messages: Array<{ role: string; content: string }>;
      temperature: number;
      stream: boolean;
    };
    expect(body.model).toBe(DEFAULT_OPENCODE_MODEL);
    expect(body.model).toBe('qwen3.8-omni-flash');
    expect(body.model.toLowerCase()).not.toContain('gpt');
    expect(body.temperature).toBe(0.1);
    expect(body.stream).toBe(false);
    expect(body.messages).toHaveLength(1);
    expect(body.messages[0].role).toBe('user');

    const sentPrompt = body.messages[0].content;
    expect(sentPrompt).toContain('User request: Click OK.');
    expect(sentPrompt).toContain('"label":"OK"');
    expect(sentPrompt).toContain('Lumen target');
    expect(sentPrompt).toContain('Do not use OpenAI models.');

    expect(plan.title).toBe('Click OK');
    expect(plan.summary).toBe('Click the OK button and verify the screen changed.');
    expect(plan.warnings).toEqual([]);
    expect(plan.steps[0].kind).toBe('click');
    expect(plan.steps[0].target).toEqual({ role: 'button', label: 'OK', exact: true });
    expect(plan.steps[0].verification?.kind).toBe('changed');
    expect(plan.id).toMatch(/^opencode-/);
    expect(plan.steps[0].id).toBe('opencode-1');
  });

  it('sends a custom model and accepts array content with fenced JSON', async () => {
    let seenBody = '';
    const fetchImpl = (async (_url: string | URL | Request, init?: RequestInit) => {
      seenBody = String(init?.body ?? '');
      return chatResponse([
        { text: '```json\n' },
        { text: JSON.stringify(planFixture) },
        { text: '\n```' }
      ]);
    }) as unknown as typeof fetch;

    const plan = await requestOpenCodePlan({
      apiKey: 'test-key',
      prompt: 'Click OK.',
      observation,
      model: 'qwen3.8-max',
      fetchImpl
    });

    const body = JSON.parse(seenBody) as { model: string };
    expect(body.model).toBe('qwen3.8-max');
    expect(plan.title).toBe('Click OK');
    expect(plan.steps).toHaveLength(1);
  });

  it('extracts a plan embedded in surrounding text', async () => {
    const fetchImpl = (async () =>
      chatResponse(`Here is the plan: ${JSON.stringify(planFixture)} — done.`)) as unknown as typeof fetch;

    const plan = await requestOpenCodePlan({
      apiKey: 'test-key',
      prompt: 'Click OK.',
      observation,
      fetchImpl
    });

    expect(plan.title).toBe('Click OK');
    expect(plan.steps[0].label).toBe('Click OK');
  });

  it('requires a key, a prompt, and a model before calling the network', async () => {
    let calls = 0;
    const fetchImpl = (async () => {
      calls += 1;
      return chatResponse(JSON.stringify(planFixture));
    }) as unknown as typeof fetch;

    await expect(
      requestOpenCodePlan({ apiKey: ' ', prompt: 'Click OK.', observation, fetchImpl })
    ).rejects.toThrow('OpenCode API key is required for the live provider.');
    await expect(
      requestOpenCodePlan({ apiKey: 'test-key', prompt: ' ', observation, fetchImpl })
    ).rejects.toThrow('Enter a request before planning the desktop session.');
    await expect(
      requestOpenCodePlan({
        apiKey: 'test-key',
        prompt: 'Click OK.',
        observation,
        model: '   ',
        fetchImpl
      })
    ).rejects.toThrow('Enter an OpenCode model ID before planning.');
    expect(calls).toBe(0);
  });

  it('reports empty, invalid JSON, invalid schema, and invalid body responses clearly', async () => {
    const key = 'opencode-secret-key-123';
    const emptyFetch = (async () => chatResponse('   ')) as unknown as typeof fetch;
    await expect(
      requestOpenCodePlan({ apiKey: key, prompt: 'Click OK.', observation, fetchImpl: emptyFetch })
    ).rejects.toThrow('OpenCode returned an empty plan.');

    const invalidJsonFetch = (async () => chatResponse('not json')) as unknown as typeof fetch;
    await expect(
      requestOpenCodePlan({
        apiKey: key,
        prompt: 'Click OK.',
        observation,
        fetchImpl: invalidJsonFetch
      })
    ).rejects.toThrow('OpenCode returned an invalid JSON plan.');

    const invalidSchemaFetch = (async () =>
      chatResponse(
        JSON.stringify({
          title: 'Bad target',
          summary: 'Uses a raw string target.',
          warnings: [],
          steps: [
            {
              kind: 'click',
              label: 'Click somewhere',
              target: 'Chart toolbar',
              requiresApproval: false,
              risk: 'low'
            }
          ]
        })
      )) as unknown as typeof fetch;
    await expect(
      requestOpenCodePlan({
        apiKey: key,
        prompt: 'Click OK.',
        observation,
        fetchImpl: invalidSchemaFetch
      })
    ).rejects.toThrow(/OpenCode returned an invalid plan: /);

    const invalidBodyFetch = (async () => invalidJsonResponse()) as unknown as typeof fetch;
    await expect(
      requestOpenCodePlan({
        apiKey: key,
        prompt: 'Click OK.',
        observation,
        fetchImpl: invalidBodyFetch
      })
    ).rejects.toThrow('OpenCode returned an invalid response.');
  });

  it('reports HTTP 401, 403, 400, 404, and other failures without leaking the key', async () => {
    const key = 'opencode-secret-key-456';
    const request = (status: number, body = ''): Promise<unknown> =>
      requestOpenCodePlan({
        apiKey: key,
        prompt: 'Click OK.',
        observation,
        model: 'qwen3.8-omni-flash',
        fetchImpl: (async () => errorResponse(status, body)) as unknown as typeof fetch
      });

    await expect(request(401, 'unauthorized')).rejects.toThrow(
      'OpenCode rejected the API key (401). Check the OpenCode API key in Settings.'
    );
    await expect(request(403, 'forbidden')).rejects.toThrow(
      "OpenCode denied access (403). Check the key's workspace access and model permissions."
    );
    await expect(request(400, 'bad request')).rejects.toThrow(
      'OpenCode model "qwen3.8-omni-flash" was rejected (400). Check the model ID or refresh the model list.'
    );
    await expect(request(404, 'missing')).rejects.toThrow(
      'OpenCode model "qwen3.8-omni-flash" was rejected (404). Check the model ID or refresh the model list.'
    );
    await expect(request(500, 'upstream exploded')).rejects.toThrow(
      'OpenCode request failed (500): upstream exploded'
    );

    const redactedError = await request(500, `bad key ${key}`).catch((error: unknown) => error);
    expect(redactedError).toBeInstanceOf(Error);
    expect((redactedError as Error).message).toContain('[redacted]');
    expect((redactedError as Error).message).not.toContain(key);

    const authError = await request(401, key).catch((error: unknown) => error);
    expect((authError as Error).message).not.toContain(key);
  });
});

describe('OpenCode Console model list', () => {
  it('requests the models endpoint, filters chat models, and sorts them', async () => {
    let seenUrl = '';
    let seenInit: RequestInit | undefined;
    const fetchImpl = (async (url: string | URL | Request, init?: RequestInit) => {
      seenUrl = String(url);
      seenInit = init;
      return jsonResponse({
        object: 'list',
        data: [
          { id: 'z-chat', type: 'chat', name: 'Z Chat', owned_by: 'opencode' },
          { id: 'a-chat', owned_by: 'workspace' },
          { id: 'embed', type: 'embedding' },
          { id: 'image', type: 'image' },
          { id: 'video', type: 'video' },
          { id: 'transcribe', type: 'transcription' },
          { id: 'speech', type: 'speech' },
          { id: 'decision', type: 'decision' },
          { id: 'm-chat', type: 'chat', name: 'Named Model', owned_by: 'acme' },
          { id: 'z-chat', type: 'chat', name: 'Duplicate' }
        ]
      });
    }) as unknown as typeof fetch;

    const models = await listOpenCodeModels({ apiKey: ' test-key ', fetchImpl });

    expect(seenUrl).toBe(OPENCODE_MODELS_ENDPOINT);
    expect(seenUrl).toBe('https://opencode.ai/inference/v1/models');
    expect(seenInit?.method).toBe('GET');
    expect((seenInit?.headers as Record<string, string>).Authorization).toBe('Bearer test-key');
    expect(models).toEqual([
      { id: 'a-chat', name: 'a-chat', ownedBy: 'workspace' },
      { id: 'm-chat', name: 'Named Model', ownedBy: 'acme' },
      { id: 'z-chat', name: 'Z Chat', ownedBy: 'opencode' }
    ]);
  });

  it('caps the refreshed list at 500 models', async () => {
    const data = Array.from({ length: 505 }, (_unused, index) => ({
      id: `model-${String(index).padStart(4, '0')}`,
      type: 'chat'
    }));
    const fetchImpl = (async () => jsonResponse({ object: 'list', data })) as unknown as typeof fetch;

    const models = await listOpenCodeModels({ apiKey: 'test-key', fetchImpl });

    expect(models).toHaveLength(500);
    expect(models[0]?.id).toBe('model-0000');
    expect(models[499]?.id).toBe('model-0499');
  });

  it('requires a key before refreshing', async () => {
    let calls = 0;
    const fetchImpl = (async () => {
      calls += 1;
      return jsonResponse({ data: [] });
    }) as unknown as typeof fetch;

    await expect(listOpenCodeModels({ apiKey: '  ', fetchImpl })).rejects.toThrow(
      'OpenCode API key is required to refresh models.'
    );
    expect(calls).toBe(0);
  });

  it('reports model list HTTP and payload errors without leaking the key', async () => {
    const key = 'opencode-secret-key-789';
    const list = (fetchImpl: typeof fetch): Promise<unknown> =>
      listOpenCodeModels({ apiKey: key, fetchImpl });

    await expect(
      list((async () => errorResponse(401, 'unauthorized')) as unknown as typeof fetch)
    ).rejects.toThrow(
      'OpenCode rejected the API key (401). Check the OpenCode API key in Settings.'
    );
    await expect(
      list((async () => errorResponse(403, 'forbidden')) as unknown as typeof fetch)
    ).rejects.toThrow(
      "OpenCode denied access (403). Check the key's workspace access and model permissions."
    );
    await expect(
      list((async () => errorResponse(500, 'upstream exploded')) as unknown as typeof fetch)
    ).rejects.toThrow('OpenCode request failed (500): upstream exploded');

    const redactedError = await list(
      (async () => errorResponse(500, `bad key ${key}`)) as unknown as typeof fetch
    ).catch((error: unknown) => error);
    expect(redactedError).toBeInstanceOf(Error);
    expect((redactedError as Error).message).not.toContain(key);

    await expect(
      list((async () => invalidJsonResponse()) as unknown as typeof fetch)
    ).rejects.toThrow('OpenCode returned an invalid response.');
    await expect(
      list((async () => jsonResponse({ data: 'nope' })) as unknown as typeof fetch)
    ).rejects.toThrow('OpenCode returned an invalid models list.');
    await expect(
      list((async () => jsonResponse({})) as unknown as typeof fetch)
    ).rejects.toThrow('OpenCode returned an invalid models list.');
  });
});

describe('OpenCode settings schema', () => {
  const legacySettings = {
    provider: 'gemini',
    mode: 'read-only',
    driver: 'auto',
    overlayEnabled: true,
    budgetMinutes: 20,
    geminiApiKey: ''
  };

  it('defaults the OpenCode key and model for older settings files', () => {
    const parsed = settingsSchema.parse(legacySettings);
    expect(parsed.provider).toBe('gemini');
    expect(parsed.opencodeApiKey).toBe('');
    expect(parsed.opencodeModel).toBe(DEFAULT_OPENCODE_MODEL);
    expect(parsed.opencodeModel).toBe('qwen3.8-omni-flash');
    expect(parsed.updateChannel).toBe('stable');
    expect(parsed.autoUpdate).toBe(true);
  });

  it('accepts the OpenCode provider and keeps saved OpenCode values', () => {
    const parsed = settingsSchema.parse({
      ...legacySettings,
      provider: 'opencode',
      opencodeApiKey: 'saved-key',
      opencodeModel: 'qwen3.8-max'
    });
    expect(parsed.provider).toBe('opencode');
    expect(parsed.opencodeApiKey).toBe('saved-key');
    expect(parsed.opencodeModel).toBe('qwen3.8-max');
  });
});
