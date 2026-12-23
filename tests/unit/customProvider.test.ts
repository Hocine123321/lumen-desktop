import { describe, expect, it } from 'vitest';
import { requestCustomProviderPlan, testCustomProvider } from '../../src/shared/customProvider';
import { resolveCustomEndpoint } from '../../src/shared/customProviderEndpoint';
import {
  headersToLines,
  isValidHeaderName,
  isValidHeaderValue,
  parseHeaderLines
} from '../../src/shared/customProviderHeaders';
import { settingsSchema } from '../../src/shared/schemas';
import type {
  CustomProviderConnection,
  CustomProviderProfile,
  DesktopObservation
} from '../../src/shared/types';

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

const openAiProfile: CustomProviderProfile = {
  id: 'profile-openai',
  name: 'Local OpenAI-style planner',
  baseUrl: 'https://planner.example.test/v1/',
  apiKey: 'secret-key-123',
  model: 'model-a',
  format: 'openai',
  headers: { 'X-Test': 'local-header-secret' }
};

const geminiProfile: CustomProviderProfile = {
  id: 'profile-gemini',
  name: 'Local Gemini-style planner',
  baseUrl: 'https://gemini.example.test/v1beta/',
  apiKey: 'secret-key-456',
  model: 'gemini-test-model',
  format: 'gemini',
  headers: { 'X-Custom': 'custom-header-secret' }
};

function jsonResponse(payload: unknown, status = 200): Response {
  return {
    ok: status >= 200 && status < 300,
    status,
    json: async () => payload,
    text: async () => JSON.stringify(payload)
  } as unknown as Response;
}

function openAiResponse(content: string | Array<{ text: string }>, status = 200): Response {
  return jsonResponse({ choices: [{ message: { content } }] }, status);
}

function geminiResponse(content: string | Array<{ text: string }>, status = 200): Response {
  const parts = typeof content === 'string' ? [{ text: content }] : content;
  return jsonResponse({ candidates: [{ content: { parts } }] }, status);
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

describe('Custom AI provider planner requests', () => {
  it('sends an OpenAI-style chat-completions plan request', async () => {
    let seenUrl = '';
    let seenInit: RequestInit | undefined;
    const fetchImpl = (async (url: string | URL | Request, init?: RequestInit) => {
      seenUrl = String(url);
      seenInit = init;
      return openAiResponse(JSON.stringify(planFixture));
    }) as unknown as typeof fetch;

    const plan = await requestCustomProviderPlan({
      profile: openAiProfile,
      prompt: 'Click OK.',
      observation,
      fetchImpl
    });

    expect(seenUrl).toBe('https://planner.example.test/v1/chat/completions');
    expect(seenInit?.method).toBe('POST');
    const headers = seenInit?.headers as Record<string, string>;
    expect(headers['Content-Type']).toBe('application/json');
    expect(headers.Authorization).toBe('Bearer secret-key-123');
    expect(headers['X-Test']).toBe('local-header-secret');

    const body = JSON.parse(String(seenInit?.body)) as {
      model: string;
      messages: Array<{ role: string; content: string }>;
      temperature: number;
      stream: boolean;
    };
    expect(body.model).toBe('model-a');
    expect(body.stream).toBe(false);
    expect(body.temperature).toBe(0.1);
    expect(body.messages).toHaveLength(1);
    expect(body.messages[0].role).toBe('user');
    expect(body.messages[0].content).toContain('User request: Click OK.');
    expect(body.messages[0].content).toContain('"label":"OK"');
    expect(body.messages[0].content).toContain('Lumen target');
    expect(body.messages[0].content).toContain('Do not use OpenAI models.');

    expect(plan.title).toBe('Click OK');
    expect(plan.warnings).toEqual([]);
    expect(plan.steps[0].kind).toBe('click');
    expect(plan.steps[0].target).toEqual({ role: 'button', label: 'OK', exact: true });
    expect(plan.steps[0].verification?.kind).toBe('changed');
    expect(plan.id).toMatch(/^custom-/);
    expect(plan.steps[0].id).toBe('custom-1');
  });

  it('sends a Gemini-style generateContent plan request', async () => {
    let seenUrl = '';
    let seenInit: RequestInit | undefined;
    const fetchImpl = (async (url: string | URL | Request, init?: RequestInit) => {
      seenUrl = String(url);
      seenInit = init;
      return geminiResponse(`Here is the plan: ${JSON.stringify(planFixture)} — done.`);
    }) as unknown as typeof fetch;

    const plan = await requestCustomProviderPlan({
      profile: geminiProfile,
      prompt: 'Click OK.',
      observation,
      fetchImpl
    });

    expect(seenUrl).toBe(
      'https://gemini.example.test/v1beta/models/gemini-test-model:generateContent'
    );
    expect(seenInit?.method).toBe('POST');
    const headers = seenInit?.headers as Record<string, string>;
    expect(headers['Content-Type']).toBe('application/json');
    expect(headers['x-goog-api-key']).toBe('secret-key-456');
    expect(headers['X-Custom']).toBe('custom-header-secret');

    const body = JSON.parse(String(seenInit?.body)) as {
      contents: Array<{ role: string; parts: Array<{ text: string }> }>;
      generationConfig: { responseMimeType?: string; temperature?: number };
    };
    expect(body.contents).toHaveLength(1);
    expect(body.contents[0].role).toBe('user');
    expect(body.contents[0].parts[0].text).toContain('User request: Click OK.');
    expect(body.contents[0].parts[0].text).toContain('Lumen target');
    expect(body.generationConfig.responseMimeType).toBe('application/json');
    expect(body.generationConfig.temperature).toBe(0.1);

    expect(plan.title).toBe('Click OK');
    expect(plan.steps[0].label).toBe('Click OK');
  });

  it('accepts array content, fenced JSON, and surrounding text', async () => {
    const fencedFetch = (async () =>
      openAiResponse([
        { text: '```json\n' },
        { text: JSON.stringify(planFixture) },
        { text: '\n```' }
      ])) as unknown as typeof fetch;
    const fencedPlan = await requestCustomProviderPlan({
      profile: openAiProfile,
      prompt: 'Click OK.',
      observation,
      fetchImpl: fencedFetch
    });
    expect(fencedPlan.title).toBe('Click OK');

    const geminiFencedFetch = (async () =>
      geminiResponse([
        { text: '```json\n' },
        { text: JSON.stringify(planFixture) },
        { text: '\n```' }
      ])) as unknown as typeof fetch;
    const geminiFencedPlan = await requestCustomProviderPlan({
      profile: geminiProfile,
      prompt: 'Click OK.',
      observation,
      fetchImpl: geminiFencedFetch
    });
    expect(geminiFencedPlan.title).toBe('Click OK');
  });

  it('lets optional headers override defaults and supports keyless profiles', async () => {
    let seenHeaders: Record<string, string> = {};
    const fetchImpl = (async (_url: string | URL | Request, init?: RequestInit) => {
      seenHeaders = init?.headers as Record<string, string>;
      return openAiResponse(JSON.stringify(planFixture));
    }) as unknown as typeof fetch;

    const overridden: CustomProviderProfile = {
      ...openAiProfile,
      apiKey: '',
      headers: {
        Authorization: 'Token override',
        'Content-Type': 'application/json; charset=utf-8'
      }
    };
    await requestCustomProviderPlan({
      profile: overridden,
      prompt: 'Click OK.',
      observation,
      fetchImpl
    });
    expect(seenHeaders.Authorization).toBe('Token override');
    expect(seenHeaders['Content-Type']).toBe('application/json; charset=utf-8');

    let keylessHeaders: Record<string, string> = {};
    const keylessFetch = (async (_url: string | URL | Request, init?: RequestInit) => {
      keylessHeaders = init?.headers as Record<string, string>;
      return openAiResponse(JSON.stringify(planFixture));
    }) as unknown as typeof fetch;
    await requestCustomProviderPlan({
      profile: { ...openAiProfile, apiKey: '', headers: {} },
      prompt: 'Click OK.',
      observation,
      fetchImpl: keylessFetch
    });
    expect(keylessHeaders.Authorization).toBeUndefined();

    const geminiOverrideHeaders = (async (_url: string | URL | Request, init?: RequestInit) => {
      seenHeaders = init?.headers as Record<string, string>;
      return geminiResponse(JSON.stringify(planFixture));
    }) as unknown as typeof fetch;
    await requestCustomProviderPlan({
      profile: {
        ...geminiProfile,
        headers: { 'x-goog-api-key': 'header-key' }
      },
      prompt: 'Click OK.',
      observation,
      fetchImpl: geminiOverrideHeaders
    });
    expect(seenHeaders['x-goog-api-key']).toBe('header-key');
    expect(seenHeaders['X-Custom']).toBeUndefined();
  });

  it('validates the request before calling the network', async () => {
    let calls = 0;
    const fetchImpl = (async () => {
      calls += 1;
      return openAiResponse(JSON.stringify(planFixture));
    }) as unknown as typeof fetch;
    const request = (
      overrides: Partial<CustomProviderConnection>,
      prompt = 'Click OK.'
    ): Promise<unknown> =>
      requestCustomProviderPlan({
        profile: {
          baseUrl: overrides.baseUrl ?? openAiProfile.baseUrl,
          apiKey: overrides.apiKey ?? openAiProfile.apiKey,
          model: overrides.model ?? openAiProfile.model,
          format: overrides.format ?? openAiProfile.format,
          headers: overrides.headers ?? openAiProfile.headers
        },
        prompt,
        observation,
        fetchImpl
      });

    await expect(request({}, ' ')).rejects.toThrow(
      'Enter a request before planning the desktop session.'
    );
    await expect(request({ baseUrl: '  ' })).rejects.toThrow(
      'Enter a base URL for the custom provider.'
    );
    await expect(request({ baseUrl: 'not a url' })).rejects.toThrow(
      'Enter a valid http(s) base URL for the custom provider.'
    );
    await expect(request({ baseUrl: 'ftp://planner.example.test/v1' })).rejects.toThrow(
      'Enter a valid http(s) base URL for the custom provider.'
    );
    await expect(request({ model: '  ' })).rejects.toThrow(
      'Enter a model ID for the custom provider.'
    );
    await expect(request({ headers: { 'Bad Header': 'value' } })).rejects.toThrow(
      "Custom provider header names must use letters, digits, and !#$%&'*+-.^_`|~."
    );
    await expect(request({ headers: { 'X-Test': 'line one\nline two' } })).rejects.toThrow(
      'Custom provider header values must be single-line.'
    );
    expect(calls).toBe(0);
  });

  it('reports HTTP failures and redacts profile secrets from details', async () => {
    const key = openAiProfile.apiKey;
    const secret = key.trim();
    const request = (status: number, body = ''): Promise<unknown> =>
      requestCustomProviderPlan({
        profile: openAiProfile,
        prompt: 'Click OK.',
        observation,
        fetchImpl: (async () => errorResponse(status, body)) as unknown as typeof fetch
      });

    await expect(request(401, 'unauthorized')).rejects.toThrow(
      "Custom provider rejected the API key (401). Check the profile's API key."
    );
    await expect(request(403, 'forbidden')).rejects.toThrow(
      "Custom provider denied access (403). Check the profile's permissions."
    );
    await expect(request(404, 'missing')).rejects.toThrow(
      'Custom provider endpoint was not found (404): POST https://planner.example.test/v1/chat/completions returned 404. Check the base URL (usually ends in /v1) and model ID. Lumen appends /chat/completions unless the URL already ends with it.'
    );
    await expect(request(400, 'bad request')).rejects.toThrow(
      'Custom provider rejected the request (400). Check the request format, base URL, and model ID.'
    );
    await expect(request(500, 'upstream exploded')).rejects.toThrow(
      'Custom provider request failed (500): upstream exploded'
    );

    const redactedError = await request(
      500,
      `failed at ${openAiProfile.baseUrl} with ${secret} and local-header-secret`
    ).catch((error: unknown) => error);
    expect(redactedError).toBeInstanceOf(Error);
    const message = (redactedError as Error).message;
    expect(message).toContain('[redacted]');
    expect(message).not.toContain(secret);
    expect(message).not.toContain(openAiProfile.baseUrl);
    expect(message).not.toContain('local-header-secret');

    const authError = await request(401, secret).catch((error: unknown) => error);
    expect((authError as Error).message).not.toContain(secret);
  });

  it('reports empty, invalid JSON, invalid schema, and invalid response bodies', async () => {
    const run = (fetchImpl: typeof fetch): Promise<unknown> =>
      requestCustomProviderPlan({
        profile: openAiProfile,
        prompt: 'Click OK.',
        observation,
        fetchImpl
      });

    await expect(
      run((async () => openAiResponse('   ')) as unknown as typeof fetch)
    ).rejects.toThrow('Custom provider returned an empty plan.');
    await expect(
      run((async () => openAiResponse('not json')) as unknown as typeof fetch)
    ).rejects.toThrow('Custom provider returned an invalid JSON plan.');
    await expect(
      run(
        (async () =>
          openAiResponse(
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
          )) as unknown as typeof fetch
      )
    ).rejects.toThrow(/Custom provider returned an invalid plan: /);
    await expect(
      run((async () => invalidJsonResponse()) as unknown as typeof fetch)
    ).rejects.toThrow('Custom provider returned an invalid response.');
    await expect(
      run((async () => jsonResponse({})) as unknown as typeof fetch)
    ).rejects.toThrow('Custom provider returned an invalid response.');
    await expect(
      run((async () => jsonResponse({ candidates: [] })) as unknown as typeof fetch)
    ).rejects.toThrow('Custom provider returned an invalid response.');
  });

  it('reports a clear network failure without leaking the profile', async () => {
    const fetchImpl = (async () => {
      throw new Error(`connect failed for ${openAiProfile.baseUrl}`);
    }) as unknown as typeof fetch;

    await expect(
      requestCustomProviderPlan({
        profile: openAiProfile,
        prompt: 'Click OK.',
        observation,
        fetchImpl
      })
    ).rejects.toThrow(
      'Could not reach the custom provider. Check the base URL and network connection.'
    );
  });
});

describe('Custom provider endpoint resolution', () => {
  it('appends the request path to an API base URL', () => {
    expect(
      resolveCustomEndpoint('https://planner.example.test/v1/', 'openai', 'model-a')
    ).toEqual({
      ok: true,
      endpoint: 'https://planner.example.test/v1/chat/completions',
      fullEndpoint: false
    });
    expect(
      resolveCustomEndpoint('https://gemini.example.test/v1beta/', 'gemini', 'gemini-test-model')
    ).toEqual({
      ok: true,
      endpoint: 'https://gemini.example.test/v1beta/models/gemini-test-model:generateContent',
      fullEndpoint: false
    });
  });

  it('uses a full OpenAI-style endpoint as-is without doubling the path', () => {
    expect(
      resolveCustomEndpoint(
        'https://router.requesty.ai/v1/chat/completions',
        'openai',
        'deepseek/deepseek-v4.1-flash'
      )
    ).toEqual({
      ok: true,
      endpoint: 'https://router.requesty.ai/v1/chat/completions',
      fullEndpoint: true
    });
    expect(
      resolveCustomEndpoint(
        'https://router.requesty.ai/v1/chat/completions/',
        'openai',
        'deepseek/deepseek-v4.1-flash'
      )
    ).toEqual({
      ok: true,
      endpoint: 'https://router.requesty.ai/v1/chat/completions',
      fullEndpoint: true
    });
  });

  it('uses a full Gemini-style endpoint as-is even before a model ID is entered', () => {
    expect(
      resolveCustomEndpoint(
        'https://gemini.example.test/v1beta/models/gemini-test-model:generateContent/',
        'gemini',
        ''
      )
    ).toEqual({
      ok: true,
      endpoint:
        'https://gemini.example.test/v1beta/models/gemini-test-model:generateContent',
      fullEndpoint: true
    });
  });

  it('accepts an OpenAI base URL before a model ID is entered for previews', () => {
    expect(resolveCustomEndpoint('https://router.requesty.ai/v1', 'openai', '')).toEqual({
      ok: true,
      endpoint: 'https://router.requesty.ai/v1/chat/completions',
      fullEndpoint: false
    });
    expect(resolveCustomEndpoint('https://gemini.example.test/v1beta', 'gemini', '')).toEqual({
      ok: false,
      error: 'Enter a model ID for the custom provider.'
    });
  });

  it('validates the base URL', () => {
    expect(resolveCustomEndpoint('  ', 'openai', 'model-a')).toEqual({
      ok: false,
      error: 'Enter a base URL for the custom provider.'
    });
    expect(resolveCustomEndpoint('not a url', 'openai', 'model-a')).toEqual({
      ok: false,
      error: 'Enter a valid http(s) base URL for the custom provider.'
    });
    expect(resolveCustomEndpoint('ftp://planner.example.test/v1', 'openai', 'model-a')).toEqual({
      ok: false,
      error: 'Enter a valid http(s) base URL for the custom provider.'
    });
  });
});

describe('Custom provider full endpoint requests', () => {
  it('does not double /chat/completions for an OpenAI-style full endpoint', async () => {
    let seenUrl = '';
    const fetchImpl = (async (url: string | URL | Request) => {
      seenUrl = String(url);
      return openAiResponse(JSON.stringify(planFixture));
    }) as unknown as typeof fetch;
    const profile: CustomProviderProfile = {
      ...openAiProfile,
      baseUrl: 'https://router.requesty.ai/v1/chat/completions',
      model: 'deepseek/deepseek-v4.1-flash'
    };
    await requestCustomProviderPlan({
      profile,
      prompt: 'Click OK.',
      observation,
      fetchImpl
    });
    expect(seenUrl).toBe('https://router.requesty.ai/v1/chat/completions');

    const testResult = await testCustomProvider({
      profile,
      fetchImpl: (async (url: string | URL | Request) => {
        seenUrl = String(url);
        return openAiResponse('OK');
      }) as unknown as typeof fetch
    });
    expect(testResult.ok).toBe(true);
    expect(seenUrl).toBe('https://router.requesty.ai/v1/chat/completions');
  });

  it('does not double :generateContent for a Gemini-style full endpoint', async () => {
    let seenUrl = '';
    const fetchImpl = (async (url: string | URL | Request) => {
      seenUrl = String(url);
      return geminiResponse(JSON.stringify(planFixture));
    }) as unknown as typeof fetch;
    const profile: CustomProviderProfile = {
      ...geminiProfile,
      baseUrl:
        'https://gemini.example.test/v1beta/models/gemini-test-model:generateContent'
    };
    await requestCustomProviderPlan({
      profile,
      prompt: 'Click OK.',
      observation,
      fetchImpl
    });
    expect(seenUrl).toBe(
      'https://gemini.example.test/v1beta/models/gemini-test-model:generateContent'
    );
  });

  it('reports the requested URL and a format-specific hint on 404', async () => {
    const error = await requestCustomProviderPlan({
      profile: geminiProfile,
      prompt: 'Click OK.',
      observation,
      fetchImpl: (async () => errorResponse(404, 'missing')) as unknown as typeof fetch
    }).catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(Error);
    const message = (error as Error).message;
    expect(message).toContain(
      'POST https://gemini.example.test/v1beta/models/gemini-test-model:generateContent returned 404.'
    );
    expect(message).toContain('usually ends in /v1beta');
    expect(message).toContain(':generateContent');
  });
});

describe('Custom AI provider connection test', () => {
  it('reports success for an OpenAI-style endpoint', async () => {
    let seenUrl = '';
    let seenInit: RequestInit | undefined;
    const fetchImpl = (async (url: string | URL | Request, init?: RequestInit) => {
      seenUrl = String(url);
      seenInit = init;
      return openAiResponse('OK');
    }) as unknown as typeof fetch;

    const result = await testCustomProvider({ profile: openAiProfile, fetchImpl });

    expect(result).toEqual({ ok: true, message: 'Connection succeeded (HTTP 200).' });
    expect(seenUrl).toBe('https://planner.example.test/v1/chat/completions');
    const headers = seenInit?.headers as Record<string, string>;
    expect(headers.Authorization).toBe('Bearer secret-key-123');
    const body = JSON.parse(String(seenInit?.body)) as {
      model: string;
      messages: Array<{ role: string; content: string }>;
      temperature: number;
      stream: boolean;
    };
    expect(body.model).toBe('model-a');
    expect(body.messages[0].content).toBe('Reply with OK.');
    expect(body.temperature).toBe(0);
    expect(body.stream).toBe(false);
  });

  it('reports success for a Gemini-style endpoint', async () => {
    let seenUrl = '';
    let seenInit: RequestInit | undefined;
    const fetchImpl = (async (url: string | URL | Request, init?: RequestInit) => {
      seenUrl = String(url);
      seenInit = init;
      return geminiResponse('OK');
    }) as unknown as typeof fetch;

    const result = await testCustomProvider({ profile: geminiProfile, fetchImpl });

    expect(result).toEqual({ ok: true, message: 'Connection succeeded (HTTP 200).' });
    expect(seenUrl).toBe(
      'https://gemini.example.test/v1beta/models/gemini-test-model:generateContent'
    );
    const headers = seenInit?.headers as Record<string, string>;
    expect(headers['x-goog-api-key']).toBe('secret-key-456');
    const body = JSON.parse(String(seenInit?.body)) as {
      contents: Array<{ role: string; parts: Array<{ text: string }> }>;
      generationConfig: { responseMimeType?: string; temperature?: number };
    };
    expect(body.contents[0].parts[0].text).toBe('Reply with OK.');
    expect(body.generationConfig.responseMimeType).toBeUndefined();
    expect(body.generationConfig.temperature).toBe(0);
  });

  it('reports validation failures without calling the network', async () => {
    let calls = 0;
    const fetchImpl = (async () => {
      calls += 1;
      return openAiResponse('OK');
    }) as unknown as typeof fetch;

    await expect(
      testCustomProvider({
        profile: { ...openAiProfile, baseUrl: ' ' },
        fetchImpl
      })
    ).resolves.toEqual({
      ok: false,
      message: 'Enter a base URL for the custom provider.'
    });
    await expect(
      testCustomProvider({
        profile: { ...openAiProfile, baseUrl: 'not a url' },
        fetchImpl
      })
    ).resolves.toEqual({
      ok: false,
      message: 'Enter a valid http(s) base URL for the custom provider.'
    });
    await expect(
      testCustomProvider({
        profile: { ...openAiProfile, model: ' ' },
        fetchImpl
      })
    ).resolves.toEqual({
      ok: false,
      message: 'Enter a model ID for the custom provider.'
    });
    expect(calls).toBe(0);
  });

  it('reports HTTP failures with Connection failed and redacts secrets', async () => {
    const key = openAiProfile.apiKey.trim();
    const test = (status: number, body = '') =>
      testCustomProvider({
        profile: openAiProfile,
        fetchImpl: (async () => errorResponse(status, body)) as unknown as typeof fetch
      });

    await expect(test(401, 'unauthorized')).resolves.toEqual({
      ok: false,
      message:
        "Connection failed: Custom provider rejected the API key (401). Check the profile's API key."
    });
    await expect(test(403, 'forbidden')).resolves.toEqual({
      ok: false,
      message:
        "Connection failed: Custom provider denied access (403). Check the profile's permissions."
    });
    await expect(test(404, 'missing')).resolves.toEqual({
      ok: false,
      message:
        'Connection failed: Custom provider endpoint was not found (404): POST https://planner.example.test/v1/chat/completions returned 404. Check the base URL (usually ends in /v1) and model ID. Lumen appends /chat/completions unless the URL already ends with it.'
    });
    await expect(test(500, 'upstream exploded')).resolves.toEqual({
      ok: false,
      message: 'Connection failed: Custom provider request failed (500): upstream exploded'
    });

    const redacted = await test(500, `bad ${key} local-header-secret`);
    expect(redacted.ok).toBe(false);
    expect(redacted.message).toContain('[redacted]');
    expect(redacted.message).not.toContain(key);
    expect(redacted.message).not.toContain('local-header-secret');
  });

  it('reports invalid, mismatched, and empty replies clearly', async () => {
    const test = (fetchImpl: typeof fetch) =>
      testCustomProvider({ profile: openAiProfile, fetchImpl });

    await expect(
      test((async () => invalidJsonResponse()) as unknown as typeof fetch)
    ).resolves.toEqual({
      ok: false,
      message: 'Connection failed: custom provider returned an invalid response.'
    });
    await expect(
      test((async () => jsonResponse({ candidates: [] })) as unknown as typeof fetch)
    ).resolves.toEqual({
      ok: false,
      message: 'Connection failed: the response did not match the selected request format.'
    });
    await expect(
      test((async () => openAiResponse('')) as unknown as typeof fetch)
    ).resolves.toEqual({
      ok: false,
      message:
        'Connection failed: the model returned an empty reply. Check the request format and model ID.'
    });
    await expect(
      testCustomProvider({
        profile: { ...geminiProfile },
        fetchImpl: (async () => jsonResponse({ candidates: [] })) as unknown as typeof fetch
      })
    ).resolves.toEqual({
      ok: false,
      message: 'Connection failed: the response did not match the selected request format.'
    });
  });

  it('reports network failures clearly', async () => {
    const fetchImpl = (async () => {
      throw new Error('offline');
    }) as unknown as typeof fetch;

    await expect(testCustomProvider({ profile: openAiProfile, fetchImpl })).resolves.toEqual({
      ok: false,
      message:
        'Connection failed: could not reach the custom provider. Check the base URL and network connection.'
    });
  });
});

describe('Custom provider header parsing', () => {
  it('parses name: value lines, ignores blank lines, and keeps colons in values', () => {
    const parsed = parseHeaderLines(
      'X-Test: value:with:colons\nAuthorization: Bearer abc\n\n'
    );
    expect(parsed.error).toBeNull();
    expect(parsed.headers).toEqual({
      'X-Test': 'value:with:colons',
      Authorization: 'Bearer abc'
    });
    expect(parseHeaderLines('').headers).toEqual({});
  });

  it('rejects malformed lines and header names', () => {
    expect(parseHeaderLines('BadHeader').error).toBe(
      'Each header must be written as name: value.'
    );
    expect(parseHeaderLines(': value').error).toBe(
      'Each header must be written as name: value.'
    );
    expect(parseHeaderLines('Bad Header: value').error).toBe(
      "Header names must use letters, digits, and !#$%&'*+-.^_`|~."
    );
    expect(isValidHeaderName('X-Test_1')).toBe(true);
    expect(isValidHeaderName('Bad Header')).toBe(false);
    expect(isValidHeaderValue('value')).toBe(true);
    expect(isValidHeaderValue('line one\nline two')).toBe(false);
  });

  it('formats headers back into editable lines', () => {
    const headers = { Authorization: 'Bearer abc', 'X-Test': 'one:two' };
    const lines = headersToLines(headers);
    expect(lines).toBe('Authorization: Bearer abc\nX-Test: one:two');
    expect(parseHeaderLines(lines).headers).toEqual(headers);
    expect(headersToLines()).toBe('');
  });
});

describe('Custom provider settings schema', () => {
  const legacySettings = {
    provider: 'gemini',
    mode: 'read-only',
    driver: 'auto',
    overlayEnabled: true,
    budgetMinutes: 20,
    geminiApiKey: ''
  };

  it('defaults the custom profile list and selection for older settings files', () => {
    const parsed = settingsSchema.parse(legacySettings);
    expect(parsed.provider).toBe('gemini');
    expect(parsed.customProviders).toEqual([]);
    expect(parsed.customProviderId).toBe('');
  });

  it('accepts the custom provider and stores profiles with defaults', () => {
    const parsed = settingsSchema.parse({
      ...legacySettings,
      provider: 'custom',
      customProviderId: 'profile-1',
      customProviders: [
        {
          id: 'profile-1',
          name: 'Local planner',
          baseUrl: 'https://planner.example.test/v1',
          model: 'model-a',
          format: 'openai'
        },
        {
          id: 'profile-2',
          name: 'Gemini planner',
          baseUrl: 'https://gemini.example.test/v1beta',
          apiKey: 'saved-key',
          model: 'gemini-test-model',
          format: 'gemini',
          headers: { 'X-Test': 'value' }
        }
      ]
    });
    expect(parsed.provider).toBe('custom');
    expect(parsed.customProviderId).toBe('profile-1');
    expect(parsed.customProviders).toEqual([
      {
        id: 'profile-1',
        name: 'Local planner',
        baseUrl: 'https://planner.example.test/v1',
        apiKey: '',
        model: 'model-a',
        format: 'openai',
        headers: {}
      },
      {
        id: 'profile-2',
        name: 'Gemini planner',
        baseUrl: 'https://gemini.example.test/v1beta',
        apiKey: 'saved-key',
        model: 'gemini-test-model',
        format: 'gemini',
        headers: { 'X-Test': 'value' }
      }
    ]);
  });

  it('rejects unknown request formats and incomplete profiles', () => {
    expect(() =>
      settingsSchema.parse({
        ...legacySettings,
        customProviders: [
          {
            id: 'profile-1',
            name: 'Bad planner',
            baseUrl: 'https://example.test',
            model: 'model-a',
            format: 'anthropic'
          }
        ]
      })
    ).toThrow();
    expect(() =>
      settingsSchema.parse({
        ...legacySettings,
        customProviders: [{ id: 'profile-1', name: '', baseUrl: '', model: '', format: 'openai' }]
      })
    ).toThrow();
  });
});
