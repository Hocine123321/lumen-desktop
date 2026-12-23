export const VOICE_INPUT_SAMPLE_RATE = 16000;
export const VOICE_OUTPUT_SAMPLE_RATE = 24000;

export function downsamplePcm(
  input: Float32Array,
  inputRate: number,
  outputRate: number
): Float32Array {
  if (input.length === 0) return new Float32Array(0);
  if (!Number.isFinite(inputRate) || !Number.isFinite(outputRate) || inputRate <= 0 || outputRate <= 0) {
    return new Float32Array(0);
  }
  if (outputRate >= inputRate) return Float32Array.from(input);
  const ratio = inputRate / outputRate;
  const length = Math.max(1, Math.floor(input.length / ratio));
  const output = new Float32Array(length);
  for (let i = 0; i < length; i += 1) {
    const start = Math.min(input.length - 1, Math.floor(i * ratio));
    const end = Math.min(
      input.length,
      Math.max(start + 1, Math.floor((i + 1) * ratio))
    );
    let sum = 0;
    for (let j = start; j < end; j += 1) sum += input[j];
    output[i] = sum / Math.max(1, end - start);
  }
  return output;
}

export function floatToPcm16(input: Float32Array): Int16Array {
  const output = new Int16Array(input.length);
  for (let i = 0; i < input.length; i += 1) {
    const clamped = Math.max(-1, Math.min(1, input[i]));
    output[i] = clamped < 0 ? Math.round(clamped * 0x8000) : Math.round(clamped * 0x7fff);
  }
  return output;
}

export function encodePcm16Base64(samples: Int16Array): string {
  if (samples.length === 0) return '';
  const bytes = new Uint8Array(samples.buffer, samples.byteOffset, samples.byteLength);
  let binary = '';
  const chunkSize = 0x4000;
  for (let i = 0; i < bytes.length; i += chunkSize) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunkSize));
  }
  return btoa(binary);
}

export function decodePcm16Base64(data: string): Float32Array<ArrayBuffer> {
  if (!data) return new Float32Array(0);
  let binary: string;
  try {
    binary = atob(data);
  } catch {
    return new Float32Array(0);
  }
  const length = Math.floor(binary.length / 2);
  const output = new Float32Array(length);
  for (let i = 0; i < length; i += 1) {
    const low = binary.charCodeAt(i * 2);
    const high = binary.charCodeAt(i * 2 + 1);
    let value = (high << 8) | low;
    if (value >= 0x8000) value -= 0x10000;
    output[i] = value / 0x8000;
  }
  return output;
}

export function pcmRms(samples: Float32Array): number {
  if (samples.length === 0) return 0;
  let sum = 0;
  for (let i = 0; i < samples.length; i += 1) sum += samples[i] * samples[i];
  return Math.sqrt(sum / samples.length);
}

export function appendTranscript(previous: string, chunk: string): string {
  if (!chunk) return previous;
  if (!previous) return chunk;
  if (chunk === previous) return previous;
  if (chunk.startsWith(previous)) return chunk;
  if (previous.endsWith(chunk)) return previous;
  return previous + chunk;
}
