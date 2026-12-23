const HEADER_NAME_PATTERN = /^[A-Za-z0-9!#$%&'*+\-.^_`|~]+$/;

export interface ParsedHeaderLines {
  headers: Record<string, string>;
  error: string | null;
}

export function isValidHeaderName(name: string): boolean {
  return HEADER_NAME_PATTERN.test(name);
}

export function isValidHeaderValue(value: string): boolean {
  return !/[\r\n]/.test(value);
}

export function headersToLines(headers?: Record<string, string>): string {
  return Object.entries(headers ?? {})
    .map(([name, value]) => `${name}: ${value}`)
    .join('\n');
}

export function parseHeaderLines(text: string): ParsedHeaderLines {
  const headers: Record<string, string> = {};
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;
    const separator = line.indexOf(':');
    if (separator <= 0) {
      return { headers: {}, error: 'Each header must be written as name: value.' };
    }
    const name = line.slice(0, separator).trim();
    const value = line.slice(separator + 1).trim();
    if (!isValidHeaderName(name)) {
      return {
        headers: {},
        error: "Header names must use letters, digits, and !#$%&'*+-.^_`|~."
      };
    }
    if (!isValidHeaderValue(value)) {
      return { headers: {}, error: 'Header values must be single-line.' };
    }
    headers[name] = value;
  }
  return { headers, error: null };
}
