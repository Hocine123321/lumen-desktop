import { describe, expect, it } from 'vitest';
import {
  appendTranscript,
  decodePcm16Base64,
  downsamplePcm,
  encodePcm16Base64,
  floatToPcm16,
  pcmRms
} from '../../src/renderer/src/voiceAudio';

describe('voice audio helpers', () => {
  it('downsamples 48 kHz PCM to 16 kHz by averaging input windows', () => {
    const input = new Float32Array([1, 2, 3, 4, 5, 6]);
    expect(Array.from(downsamplePcm(input, 48000, 16000))).toEqual([2, 5]);
    expect(Array.from(downsamplePcm(new Float32Array([1, -1, 1, -1]), 16000, 16000))).toEqual([
      1, -1, 1, -1
    ]);
    expect(downsamplePcm(new Float32Array(0), 48000, 16000)).toHaveLength(0);
    expect(downsamplePcm(input, 0, 16000)).toHaveLength(0);
  });

  it('quantizes and clamps Float32 samples to PCM16', () => {
    const pcm = floatToPcm16(new Float32Array([1.5, -1.5, 0, 0.5, -0.5]));
    expect(Array.from(pcm)).toEqual([32767, -32768, 0, 16384, -16384]);
  });

  it('encodes and decodes mono PCM16 base64 audio', () => {
    expect(encodePcm16Base64(new Int16Array([1]))).toBe('AQA=');
    expect(encodePcm16Base64(new Int16Array(0))).toBe('');
    expect(Array.from(decodePcm16Base64('AQA='))).toEqual([1 / 32768]);
    expect(decodePcm16Base64('not base64!!')).toHaveLength(0);

    const source = new Int16Array([0, 1, -1, 32767, -32768, 1234, -2345]);
    const encoded = encodePcm16Base64(source);
    expect(encoded.length).toBeGreaterThan(0);
    const decoded = decodePcm16Base64(encoded);
    expect(decoded).toHaveLength(source.length);
    for (let i = 0; i < source.length; i += 1) {
      expect(decoded[i]).toBeCloseTo(source[i] / 32768, 6);
    }
  });

  it('measures RMS for local speech detection', () => {
    expect(pcmRms(new Float32Array(0))).toBe(0);
    expect(pcmRms(new Float32Array([0.5, -0.5]))).toBeCloseTo(0.5, 6);
    expect(pcmRms(new Float32Array([0.02, 0.02, 0.02]))).toBeCloseTo(0.02, 6);
  });

  it('accumulates incremental and cumulative transcript chunks', () => {
    expect(appendTranscript('', 'click ')).toBe('click ');
    expect(appendTranscript('click ', '')).toBe('click ');
    expect(appendTranscript('click ', 'OK')).toBe('click OK');
    expect(appendTranscript('click ', 'click OK')).toBe('click OK');
    expect(appendTranscript('click OK', 'OK')).toBe('click OK');
    expect(appendTranscript('click OK', 'click OK')).toBe('click OK');
  });
});
