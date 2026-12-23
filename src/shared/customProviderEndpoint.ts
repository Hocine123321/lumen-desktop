import type { CustomProviderFormat } from './types';

export type CustomEndpointResolution =
  | {
      ok: true;
      endpoint: string;
      /** True when the entered URL already was the full endpoint and Lumen uses it as-is. */
      fullEndpoint: boolean;
    }
  | { ok: false; error: string };

/**
 * Resolves the URL Lumen will POST to for a custom provider profile.
 * A base URL (for example https://router.requesty.ai/v1) gets the format's path appended;
 * a URL that already ends with that path (for example .../v1/chat/completions) is used as-is.
 */
export function resolveCustomEndpoint(
  baseUrlInput: string,
  format: CustomProviderFormat,
  modelInput = ''
): CustomEndpointResolution {
  const baseUrl = baseUrlInput.trim();
  if (!baseUrl) {
    return { ok: false, error: 'Enter a base URL for the custom provider.' };
  }
  let parsed: URL;
  try {
    parsed = new URL(baseUrl);
  } catch {
    return { ok: false, error: 'Enter a valid http(s) base URL for the custom provider.' };
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    return { ok: false, error: 'Enter a valid http(s) base URL for the custom provider.' };
  }
  const endpoint = new URL(parsed.toString());
  const trimmedPath = endpoint.pathname.replace(/\/+$/, '');
  const lowerPath = trimmedPath.toLowerCase();
  if (format === 'openai') {
    if (lowerPath.endsWith('/chat/completions')) {
      endpoint.pathname = trimmedPath;
      return { ok: true, endpoint: endpoint.toString(), fullEndpoint: true };
    }
    endpoint.pathname = `${trimmedPath}/chat/completions`;
    return { ok: true, endpoint: endpoint.toString(), fullEndpoint: false };
  }
  if (lowerPath.endsWith(':generatecontent')) {
    endpoint.pathname = trimmedPath;
    return { ok: true, endpoint: endpoint.toString(), fullEndpoint: true };
  }
  const model = modelInput.trim();
  if (!model) {
    return { ok: false, error: 'Enter a model ID for the custom provider.' };
  }
  endpoint.pathname = `${trimmedPath}/models/${encodeURIComponent(model)}:generateContent`;
  return { ok: true, endpoint: endpoint.toString(), fullEndpoint: false };
}
