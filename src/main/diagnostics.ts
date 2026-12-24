import {
  appendFile,
  mkdir,
  readFile,
  rename,
  stat,
  writeFile
} from 'node:fs/promises';
import path from 'node:path';
import type { DiagnosticEntry, DiagnosticInfo, DiagnosticLevel } from '../shared/types';

const DEFAULT_MAX_ENTRIES = 2000;
const DEFAULT_MAX_FILE_BYTES = 2 * 1024 * 1024;
const MAX_MESSAGE_LENGTH = 4000;

export function redactSecrets(value: string, secrets: Iterable<string>): string {
  let result = value;
  const list = [...secrets]
    .map((secret) => secret.trim())
    .filter((secret) => secret.length >= 4)
    .sort((a, b) => b.length - a.length);
  for (const secret of list) {
    result = result.split(secret).join('[redacted]');
  }
  result = result.replace(/(Bearer\s+)[A-Za-z0-9._~+/=-]{6,}/gi, '$1[redacted]');
  result = result.replace(
    /([?&](?:key|api_key|apikey|access_token|token)=)[^&\s"'`]+/gi,
    '$1[redacted]'
  );
  result = result.replace(
    /((?:x-goog-api-key|authorization|api-key)\s*[:=]\s*)([^\s,;]+)/gi,
    '$1[redacted]'
  );
  return result;
}

function sanitizeLine(value: string): string {
  return value.replace(/\r?\n/g, ' ').trim();
}

export function formatDiagnosticLine(entry: DiagnosticEntry): string {
  const level = entry.level.toUpperCase().padEnd(5);
  const data = entry.data ? ` | ${sanitizeLine(entry.data)}` : '';
  return `[${entry.timestamp}] ${level} [${entry.category}] ${sanitizeLine(entry.message)}${data}`;
}

export interface DiagnosticLogOptions {
  directory: string;
  fileName?: string;
  maxEntries?: number;
  maxFileBytes?: number;
  now?: () => Date;
  idFactory?: () => string;
}

export class DiagnosticLog {
  private readonly directory: string;
  private readonly filePath: string;
  private readonly maxEntries: number;
  private readonly maxFileBytes: number;
  private readonly now: () => Date;
  private readonly idFactory: () => string;
  private entries: DiagnosticEntry[] = [];
  private secrets = new Set<string>();
  private listeners = new Set<(entry: DiagnosticEntry) => void>();
  private queue: Promise<void> = Promise.resolve();
  private sequence = 0;

  constructor(options: DiagnosticLogOptions) {
    this.directory = options.directory;
    this.filePath = path.join(options.directory, options.fileName ?? 'lumen.log');
    this.maxEntries = Math.max(1, options.maxEntries ?? DEFAULT_MAX_ENTRIES);
    this.maxFileBytes = Math.max(4096, options.maxFileBytes ?? DEFAULT_MAX_FILE_BYTES);
    this.now = options.now ?? (() => new Date());
    this.idFactory =
      options.idFactory ??
      (() => {
        this.sequence += 1;
        return `${Date.now()}-${this.sequence}`;
      });
  }

  setSecrets(values: Iterable<string>): void {
    this.secrets = new Set(
      [...values].map((value) => value.trim()).filter((value) => value.length >= 4)
    );
  }

  subscribe(listener: (entry: DiagnosticEntry) => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  log(
    level: DiagnosticLevel,
    category: string,
    message: string,
    data?: string
  ): DiagnosticEntry {
    const timestamp = this.now().toISOString();
    const cleanCategory = sanitizeLine(category).slice(0, 60) || 'app';
    const cleanMessage = sanitizeLine(this.redact(message)).slice(0, MAX_MESSAGE_LENGTH);
    const cleanData =
      data === undefined || data === ''
        ? undefined
        : sanitizeLine(this.redact(data)).slice(0, MAX_MESSAGE_LENGTH);
    const entry: DiagnosticEntry = {
      id: this.idFactory(),
      timestamp,
      level,
      category: cleanCategory,
      message: cleanMessage,
      ...(cleanData ? { data: cleanData } : {})
    };
    this.entries.unshift(entry);
    while (this.entries.length > this.maxEntries) this.entries.pop();
    const line = formatDiagnosticLine(entry);
    this.queue = this.queue
      .then(() => this.appendLine(line))
      .catch(() => undefined);
    for (const listener of [...this.listeners]) {
      try {
        listener(entry);
      } catch {
        // A listener must not break logging.
      }
    }
    return entry;
  }

  list(limit = 500): DiagnosticEntry[] {
    const count = Math.max(1, Math.min(this.maxEntries, Math.floor(limit) || 500));
    return this.entries.slice(0, count).map((entry) => ({ ...entry }));
  }

  info(): DiagnosticInfo {
    return {
      directory: this.directory,
      file: this.filePath,
      entryCount: this.entries.length
    };
  }

  async flush(): Promise<void> {
    await this.queue;
  }

  async ensureFile(): Promise<void> {
    await mkdir(this.directory, { recursive: true });
    try {
      await writeFile(this.filePath, '', { encoding: 'utf8', flag: 'a', mode: 0o600 });
    } catch {
      // The directory may still be usable for append.
    }
  }

  async clear(): Promise<void> {
    this.entries = [];
    await this.queue;
    await mkdir(this.directory, { recursive: true });
    await writeFile(this.filePath, '', { encoding: 'utf8', mode: 0o600 }).catch(() => undefined);
  }

  async exportText(): Promise<string> {
    await this.flush();
    try {
      return await readFile(this.filePath, 'utf8');
    } catch {
      return this.entries
        .slice()
        .reverse()
        .map(formatDiagnosticLine)
        .join('\n');
    }
  }

  private redact(value: string): string {
    return redactSecrets(value, this.secrets);
  }

  private async appendLine(line: string): Promise<void> {
    await mkdir(this.directory, { recursive: true });
    try {
      const info = await stat(this.filePath);
      if (info.size + line.length + 1 > this.maxFileBytes) await this.rotate();
    } catch {
      // The file does not exist yet.
    }
    await appendFile(this.filePath, `${line}\n`, { encoding: 'utf8', mode: 0o600 });
  }

  private async rotate(): Promise<void> {
    try {
      await rename(this.filePath, `${this.filePath}.1`);
    } catch {
      await writeFile(this.filePath, '', 'utf8').catch(() => undefined);
    }
  }
}
