import {
  decodePcm16Base64,
  downsamplePcm,
  encodePcm16Base64,
  floatToPcm16,
  pcmRms,
  VOICE_INPUT_SAMPLE_RATE,
  VOICE_OUTPUT_SAMPLE_RATE
} from './voiceAudio';

export interface VoiceAudioEngineCallbacks {
  onAudioChunk: (base64: string) => void;
  onSpeechStart: () => void;
  onPlaybackChange: (playing: boolean) => void;
  onError: (message: string) => void;
}

const MIC_CHUNK_SIZE = 4096;
const SPEECH_RMS_THRESHOLD = 0.02;
const SPEECH_TRIGGER_FRAMES = 2;
const PLAYBACK_IDLE_MS = 280;

export class VoiceAudioEngine {
  private context: AudioContext | null = null;
  private stream: MediaStream | null = null;
  private source: MediaStreamAudioSourceNode | null = null;
  private processor: ScriptProcessorNode | null = null;
  private silentGain: GainNode | null = null;
  private playbackGain: GainNode | null = null;
  private playbackCursor = 0;
  private activeSources = new Set<AudioBufferSourceNode>();
  private playbackIdleTimer: number | null = null;
  private playing = false;
  private streaming = false;
  private speechFrames = 0;
  private disposed = false;

  constructor(private readonly callbacks: VoiceAudioEngineCallbacks) {}

  async startCapture(): Promise<void> {
    if (this.context && this.stream) return;
    if (!navigator.mediaDevices?.getUserMedia) {
      throw new Error('Microphone capture is not available in this window.');
    }
    let stream: MediaStream | null = null;
    let context: AudioContext | null = null;
    try {
      stream = await navigator.mediaDevices.getUserMedia({
        audio: {
          channelCount: 1,
          echoCancellation: true,
          noiseSuppression: true,
          autoGainControl: true
        }
      });
      if (this.disposed) {
        for (const track of stream.getTracks()) track.stop();
        return;
      }
      const AudioContextCtor = (
        window as unknown as { AudioContext?: typeof AudioContext }
      ).AudioContext;
      if (!AudioContextCtor) {
        throw new Error('Web Audio is not available in this window.');
      }
      context = new AudioContextCtor();
      await context.resume().catch(() => undefined);
      const source = context.createMediaStreamSource(stream);
      const processor = context.createScriptProcessor(MIC_CHUNK_SIZE, 1, 1);
      const silentGain = context.createGain();
      silentGain.gain.value = 0;
      const playbackGain = context.createGain();
      playbackGain.gain.value = 1;
      playbackGain.connect(context.destination);
      processor.onaudioprocess = (event) => this.handleAudioProcess(event);
      source.connect(processor);
      processor.connect(silentGain);
      silentGain.connect(context.destination);
      this.stream = stream;
      this.context = context;
      this.source = source;
      this.processor = processor;
      this.silentGain = silentGain;
      this.playbackGain = playbackGain;
      this.speechFrames = 0;
      this.playbackCursor = context.currentTime;
    } catch (error) {
      if (context) void context.close().catch(() => undefined);
      if (stream) {
        for (const track of stream.getTracks()) track.stop();
      }
      throw error;
    }
  }

  setStreaming(active: boolean): void {
    this.streaming = active;
    if (!active) this.speechFrames = 0;
  }

  playChunk(data: string, mimeType?: string): void {
    const context = this.context;
    const playbackGain = this.playbackGain;
    if (!context || !playbackGain || this.disposed) return;
    const samples = decodePcm16Base64(data);
    if (samples.length === 0) return;
    const sampleRate = this.playbackSampleRate(mimeType);
    try {
      const buffer = context.createBuffer(1, samples.length, sampleRate);
      buffer.copyToChannel(samples, 0);
      const source = context.createBufferSource();
      source.buffer = buffer;
      source.connect(playbackGain);
      const startAt = Math.max(context.currentTime + 0.03, this.playbackCursor);
      this.playbackCursor = startAt + buffer.duration;
      this.activeSources.add(source);
      if (this.playbackIdleTimer !== null) {
        window.clearTimeout(this.playbackIdleTimer);
        this.playbackIdleTimer = null;
      }
      source.onended = () => {
        this.activeSources.delete(source);
        if (this.activeSources.size === 0) this.schedulePlaybackIdleCheck();
      };
      source.start(startAt);
      if (!this.playing) {
        this.playing = true;
        this.callbacks.onPlaybackChange(true);
      }
    } catch (error) {
      this.callbacks.onError(
        `Audio playback failed: ${error instanceof Error ? error.message : String(error)}`
      );
    }
  }

  stopPlayback(): void {
    for (const source of this.activeSources) {
      source.onended = null;
      try {
        source.stop();
      } catch {
        // The source may not have started yet.
      }
    }
    this.activeSources.clear();
    this.playbackCursor = this.context ? this.context.currentTime : 0;
    if (this.playbackIdleTimer !== null) {
      window.clearTimeout(this.playbackIdleTimer);
      this.playbackIdleTimer = null;
    }
    if (this.playing) {
      this.playing = false;
      this.callbacks.onPlaybackChange(false);
    }
  }

  stopCapture(): void {
    this.stopPlayback();
    if (this.processor) {
      this.processor.onaudioprocess = null;
      try {
        this.processor.disconnect();
      } catch {
        // Already disconnected.
      }
    }
    if (this.source) {
      try {
        this.source.disconnect();
      } catch {
        // Already disconnected.
      }
    }
    if (this.silentGain) {
      try {
        this.silentGain.disconnect();
      } catch {
        // Already disconnected.
      }
    }
    if (this.playbackGain) {
      try {
        this.playbackGain.disconnect();
      } catch {
        // Already disconnected.
      }
    }
    if (this.stream) {
      for (const track of this.stream.getTracks()) track.stop();
    }
    if (this.context) void this.context.close().catch(() => undefined);
    this.processor = null;
    this.source = null;
    this.silentGain = null;
    this.playbackGain = null;
    this.stream = null;
    this.context = null;
    this.streaming = false;
    this.speechFrames = 0;
    this.playbackCursor = 0;
  }

  dispose(): void {
    this.disposed = true;
    this.stopCapture();
  }

  private handleAudioProcess(event: AudioProcessingEvent): void {
    const input = event.inputBuffer.getChannelData(0);
    const context = this.context;
    if (!context || input.length === 0) return;
    if (!this.streaming) {
      this.speechFrames = 0;
      return;
    }
    const level = pcmRms(input);
    if (level >= SPEECH_RMS_THRESHOLD) {
      this.speechFrames += 1;
      if (this.speechFrames === SPEECH_TRIGGER_FRAMES) this.callbacks.onSpeechStart();
    } else {
      this.speechFrames = 0;
    }
    const downsampled = downsamplePcm(input, context.sampleRate, VOICE_INPUT_SAMPLE_RATE);
    const pcm = floatToPcm16(downsampled);
    if (pcm.length === 0) return;
    this.callbacks.onAudioChunk(encodePcm16Base64(pcm));
  }

  private playbackSampleRate(mimeType?: string): number {
    if (!mimeType) return VOICE_OUTPUT_SAMPLE_RATE;
    const match = /rate=(\d+)/i.exec(mimeType);
    const parsed = match ? Number(match[1]) : VOICE_OUTPUT_SAMPLE_RATE;
    if (!Number.isFinite(parsed) || parsed < 8000 || parsed > 96000) {
      return VOICE_OUTPUT_SAMPLE_RATE;
    }
    return parsed;
  }

  private schedulePlaybackIdleCheck(): void {
    if (this.playbackIdleTimer !== null) return;
    this.playbackIdleTimer = window.setTimeout(() => {
      this.playbackIdleTimer = null;
      if (this.activeSources.size > 0) return;
      if (this.playing) {
        this.playing = false;
        this.callbacks.onPlaybackChange(false);
      }
    }, PLAYBACK_IDLE_MS);
  }
}
