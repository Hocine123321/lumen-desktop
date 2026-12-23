import { describe, expect, it } from 'vitest';
import {
  buildVoiceSetup,
  buildVoiceUrl,
  GEMINI_LIVE_MODEL,
  GEMINI_LIVE_WS_BASE,
  parseVoiceServerMessage,
  redactVoiceKey,
  VoiceSession,
  VOICE_CONNECTED_MESSAGE,
  VOICE_MISSING_KEY_MESSAGE,
  type VoiceSocket
} from '../../src/main/voice';
import type { VoiceEvent, VoiceStartResult } from '../../src/shared/types';

class MockSocket implements VoiceSocket {
  sent: string[] = [];
  closed: Array<{ code?: number; reason?: string }> = [];
  onopen: ((event: unknown) => void) | null = null;
  onmessage: ((event: { data: unknown }) => void) | null = null;
  onerror: ((event: unknown) => void) | null = null;
  onclose: ((event: { code?: number; reason?: string }) => void) | null = null;

  constructor(readonly url: string) {}

  send(data: string): void {
    this.sent.push(data);
  }

  close(code?: number, reason?: string): void {
    this.closed.push({ code, reason });
  }
}

interface CreateSessionOptions {
  apiKey?: string;
  setupTimeoutMs?: number;
}

function createSession(
  overrides: CreateSessionOptions = {}
): {
  session: VoiceSession;
  events: VoiceEvent[];
  sockets: MockSocket[];
  connect: () => Promise<VoiceStartResult>;
} {
  const sockets: MockSocket[] = [];
  const events: VoiceEvent[] = [];
  const session = new VoiceSession({
    apiKey: overrides.apiKey ?? 'test-key',
    setupTimeoutMs: overrides.setupTimeoutMs,
    createSocket: (url: string): VoiceSocket => {
      const socket = new MockSocket(url);
      sockets.push(socket);
      return socket;
    },
    onEvent: (event: VoiceEvent) => {
      events.push(event);
    }
  });
  const connect = async (): Promise<VoiceStartResult> => {
    const pending = session.start();
    const socket = sockets[0];
    if (!socket) throw new Error('No VoiceSocket was created.');
    socket.onopen?.(undefined);
    expect(socket.sent).toHaveLength(1);
    socket.onmessage?.({ data: JSON.stringify({ setupComplete: {} }) });
    return pending;
  };
  return { session, events, sockets, connect };
}

describe('Gemini Live voice protocol', () => {
  it('builds the documented Live messaging setup payload', () => {
    const payload = buildVoiceSetup('Use short replies.') as unknown as {
      setup: {
        model: string;
        generationConfig: { responseModalities: string[] };
        inputAudioTranscription: Record<string, unknown>;
        outputAudioTranscription: Record<string, unknown>;
        systemInstruction: { parts: Array<{ text: string }> };
        realtimeInputConfig: {
          automaticActivityDetection: {
            disabled: boolean;
            startOfSpeechSensitivity: string;
            endOfSpeechSensitivity: string;
            prefixPaddingMs: number;
            silenceDurationMs: number;
          };
          activityHandling: string;
        };
      };
    };
    expect(payload.setup.model).toBe(GEMINI_LIVE_MODEL);
    expect(payload.setup.model).toBe('models/gemini-live-1');
    expect(payload.setup.generationConfig).toEqual({ responseModalities: ['AUDIO'] });
    expect(payload.setup.inputAudioTranscription).toEqual({});
    expect(payload.setup.outputAudioTranscription).toEqual({});
    expect(payload.setup.systemInstruction.parts[0].text).toBe('Use short replies.');
    expect(payload.setup.realtimeInputConfig.automaticActivityDetection).toEqual({
      disabled: false,
      startOfSpeechSensitivity: 'START_SENSITIVITY_HIGH',
      endOfSpeechSensitivity: 'END_SENSITIVITY_HIGH',
      prefixPaddingMs: 20,
      silenceDurationMs: 600
    });
    expect(payload.setup.realtimeInputConfig.activityHandling).toBe(
      'START_OF_ACTIVITY_INTERRUPTS'
    );
  });

  it('builds the Live WebSocket URL with an encoded key', () => {
    expect(buildVoiceUrl('a b+c/d')).toBe(`${GEMINI_LIVE_WS_BASE}?key=a%20b%2Bc%2Fd`);
    expect(buildVoiceUrl('abc', 'wss://voice.test/ws?x=1')).toBe(
      'wss://voice.test/ws?x=1&key=abc'
    );
  });

  it('parses setup completion and server content into normalized events', () => {
    expect(parseVoiceServerMessage('not json')).toEqual([]);
    expect(parseVoiceServerMessage('')).toEqual([]);
    expect(parseVoiceServerMessage('{"goAway":{"timeLeft":"20s"}}')).toEqual([]);
    expect(parseVoiceServerMessage('{"setupComplete":{}}')).toEqual([
      { type: 'status', state: 'ready' }
    ]);
    const events = parseVoiceServerMessage(
      JSON.stringify({
        serverContent: {
          modelTurn: {
            parts: [
              { inlineData: { data: 'AAAA', mimeType: 'audio/pcm;rate=24000' } },
              { inlineData: { data: 'BBBB', mimeType: 'text/plain' } },
              { inlineData: { data: '' } },
              { text: 'ignored text part' }
            ]
          },
          interrupted: true,
          inputTranscription: { text: 'click ', finished: false },
          interimInputTranscription: { text: 'rep' },
          outputTranscription: { text: 'Ready', finished: true },
          voiceActivity: { type: 'ACTIVITY_END' },
          turnComplete: true
        }
      })
    );
    expect(events.filter((event) => event.type === 'audio')).toEqual([
      { type: 'audio', data: 'AAAA', mimeType: 'audio/pcm;rate=24000' }
    ]);
    expect(events).toContainEqual({
      type: 'input-transcript',
      text: 'click ',
      interim: false,
      finished: false
    });
    expect(events).toContainEqual({
      type: 'input-transcript',
      text: 'rep',
      interim: true,
      finished: false
    });
    expect(events).toContainEqual({
      type: 'output-transcript',
      text: 'Ready',
      finished: true
    });
    expect(events).toContainEqual({ type: 'interrupted' });
    expect(events).toContainEqual({ type: 'voice-activity', activity: 'end' });
    expect(events).toContainEqual({ type: 'turn-complete' });
  });

  it('accepts top-level transcription fields used by some Live revisions', () => {
    expect(
      parseVoiceServerMessage(JSON.stringify({ inputTranscription: { text: 'hello' } }))
    ).toContainEqual({
      type: 'input-transcript',
      text: 'hello',
      interim: false,
      finished: false
    });
  });

  it('redacts literal and encoded API keys', () => {
    const key = 'secret key+/';
    const redacted = redactVoiceKey(
      `wss://voice.test/ws?key=${encodeURIComponent(key)} and ${key}`,
      key
    );
    expect(redacted).toBe('wss://voice.test/ws?key=[redacted] and [redacted]');
  });
});

describe('VoiceSession over the Gemini Live WebSocket', () => {
  it('reports a missing key before creating a socket', async () => {
    let created = 0;
    const session = new VoiceSession({
      apiKey: '   ',
      createSocket: () => {
        created += 1;
        return new MockSocket('unused');
      }
    });
    const result = await session.start();
    expect(result).toEqual({ ok: false, detail: VOICE_MISSING_KEY_MESSAGE });
    expect(created).toBe(0);
  });

  it('connects, sends setup on open, and resolves after setupComplete', async () => {
    const { session, sockets, connect, events } = createSession();
    const result = await connect();
    expect(result).toEqual({ ok: true, detail: VOICE_CONNECTED_MESSAGE });
    expect(sockets).toHaveLength(1);
    expect(sockets[0].url).toBe(buildVoiceUrl('test-key'));
    expect(events).toEqual([{ type: 'status', state: 'ready' }]);
    session.stop();
  });

  it('streams base64 audio frames and audioStreamEnd', async () => {
    const { session, sockets, connect } = createSession();
    await connect();
    session.sendAudio('AQID');
    session.endAudio();
    expect(JSON.parse(sockets[0].sent[1])).toEqual({
      realtimeInput: {
        audio: { data: 'AQID', mimeType: 'audio/pcm;rate=16000' }
      }
    });
    expect(JSON.parse(sockets[0].sent[2])).toEqual({
      realtimeInput: { audioStreamEnd: true }
    });
    session.stop();
  });

  it('forwards normalized audio and transcript events from the server', async () => {
    const { session, sockets, connect, events } = createSession();
    await connect();
    events.length = 0;
    sockets[0].onmessage?.({
      data: JSON.stringify({
        serverContent: {
          modelTurn: {
            parts: [{ inlineData: { data: 'AQID', mimeType: 'audio/pcm;rate=24000' } }]
          },
          inputTranscription: { text: 'show me', finished: true },
          outputTranscription: { text: 'On it.', finished: false },
          interrupted: true,
          voiceActivity: { type: 'ACTIVITY_START' },
          turnComplete: true
        }
      })
    });
    expect(events).toContainEqual({
      type: 'audio',
      data: 'AQID',
      mimeType: 'audio/pcm;rate=24000'
    });
    expect(events).toContainEqual({
      type: 'input-transcript',
      text: 'show me',
      interim: false,
      finished: true
    });
    expect(events).toContainEqual({
      type: 'output-transcript',
      text: 'On it.',
      finished: false
    });
    expect(events).toContainEqual({ type: 'interrupted' });
    expect(events).toContainEqual({ type: 'voice-activity', activity: 'start' });
    expect(events).toContainEqual({ type: 'turn-complete' });
    session.stop();
  });

  it('fails start when the socket closes before setup completes', async () => {
    const { session, sockets } = createSession();
    const pending = session.start();
    sockets[0].onclose?.({ code: 1006, reason: 'network lost' });
    await expect(pending).resolves.toEqual({
      ok: false,
      detail: 'Gemini Live closed the connection before setup completed (code 1006: network lost).'
    });
  });

  it('times out setup and closes the socket', async () => {
    const { session, sockets } = createSession({ setupTimeoutMs: 15 });
    const pending = session.start();
    await new Promise<void>((resolve) => {
      setTimeout(() => resolve(), 60);
    });
    const result = await pending;
    expect(result.ok).toBe(false);
    expect(result.detail).toContain('Timed out waiting for Gemini Live setup');
    expect(sockets[0].closed[0]?.code).toBe(1000);
  });

  it('reports an active-session drop, redacts the key, and ignores late audio', async () => {
    const { session, sockets, connect, events } = createSession({
      apiKey: 'super-secret-key'
    });
    await connect();
    events.length = 0;
    sockets[0].onclose?.({
      code: 1011,
      reason: 'internal error with super-secret-key'
    });
    expect(events).toEqual([
      {
        type: 'error',
        message:
          'Gemini Live connection closed (code 1011: internal error with [redacted]). Start voice again to reconnect.'
      },
      { type: 'status', state: 'closed' }
    ]);
    session.sendAudio('AQID');
    session.endAudio();
    expect(sockets[0].sent).toHaveLength(1);
  });

  it('emits only closed status for a normal server close', async () => {
    const { session, sockets, connect, events } = createSession();
    await connect();
    events.length = 0;
    sockets[0].onclose?.({ code: 1000, reason: 'done' });
    expect(events).toEqual([{ type: 'status', state: 'closed' }]);
  });

  it('redacts the API key when the connection cannot be created', async () => {
    const session = new VoiceSession({
      apiKey: 'secret key+/',
      createSocket: (url) => {
        throw new Error(`failed to open ${url}`);
      }
    });
    const result = await session.start();
    expect(result.ok).toBe(false);
    expect(result.detail).toContain('Could not open the Gemini Live connection');
    expect(result.detail).not.toContain('secret key+/');
    expect(result.detail).not.toContain(encodeURIComponent('secret key+/'));
    expect(result.detail).toContain('key=[redacted]');
  });

  it('stops the socket and drops later frames', async () => {
    const { session, sockets, connect } = createSession();
    await connect();
    session.stop();
    expect(sockets[0].closed).toEqual([{ code: 1000, reason: 'client stop' }]);
    session.sendAudio('AQID');
    session.endAudio();
    expect(sockets[0].sent).toHaveLength(1);
  });
});
