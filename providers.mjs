/**
 * Manages external OpenAI-compatible providers (NVIDIA NIM, Google Gemini OpenAI endpoint,
 * Groq, OpenRouter, DeepSeek, custom endpoints) and discovers only models that actually
 * work for chat completions with the user's token.
 */

export function defaultProviders(seedKeys = {}) {
  return [
    {
      id: 'nvidia',
      name: 'NVIDIA NIM',
      baseUrl: 'https://integrate.api.nvidia.com/v1',
      apiKey: seedKeys.nvidia || '',
      enabled: Boolean(seedKeys.nvidia),
      models: [],
    },
    {
      id: 'google',
      name: 'Google Gemini',
      baseUrl: 'https://generativelanguage.googleapis.com/v1beta/openai',
      apiKey: seedKeys.google || '',
      enabled: Boolean(seedKeys.google),
      models: [],
    },
  ];
}

const NON_CHAT_PATTERNS = [
  'embed', 'rerank', 'retriever', 'detector', 'gliner', 'pii',
  'safety-guard', 'nemoguard', 'topic-control', 'riva-translate',
  '-tts', 'imagen', 'veo', '-image', 'robotics', 'whisper', 'parakeet',
  'aqa', 'computer-use', 'customtools', 'audio', 'speech',
];

function isChatCandidate(id) {
  const low = id.toLowerCase();
  return !NON_CHAT_PATTERNS.some((p) => low.includes(p));
}

async function probeChatModel(baseUrl, apiKey, modelId) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 7000);
  try {
    const res = await fetch(`${baseUrl}/chat/completions`, {
      method: 'POST',
      signal: ctrl.signal,
      headers: {
        Authorization: `Bearer ${apiKey}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        model: modelId,
        max_tokens: 1,
        messages: [{ role: 'user', content: 'hi' }],
      }),
    });
    if (res.status === 200 || res.status === 503) return true;
    if (res.status === 429) {
      const txt = (await res.text().catch(() => '')).toLowerCase();
      if (txt.includes('insufficient balance') || txt.includes('recharge') || txt.includes('no resource package')) {
        return false;
      }
      return true;
    }
    return false;
  } catch {
    return false;
  } finally {
    clearTimeout(timer);
  }
}

async function filterWorkingModels(baseUrl, apiKey, candidates, concurrency = 6) {
  const working = [];
  let idx = 0;
  async function worker() {
    while (idx < candidates.length) {
      const m = candidates[idx++];
      if (await probeChatModel(baseUrl, apiKey, m)) {
        working.push(m);
      }
    }
  }
  await Promise.all(Array.from({ length: Math.min(concurrency, candidates.length) }, worker));
  return working.sort((a, b) => a.localeCompare(b));
}

export async function discoverProviderModels(provider) {
  if (!provider?.baseUrl || !provider?.apiKey) {
    return { ok: false, error: 'Base URL e API Key são obrigatórios.', models: [] };
  }
  const base = provider.baseUrl.replace(/\/+$/, '');
  const res = await fetch(`${base}/models`, {
    headers: {
      Authorization: `Bearer ${provider.apiKey}`,
      'Content-Type': 'application/json',
    },
  });

  if (!res.ok) {
    const errText = await res.text().catch(() => res.statusText);
    return { ok: false, error: `HTTP ${res.status}: ${errText.slice(0, 200)}`, models: [] };
  }

  const json = await res.json();
  const rawList = Array.isArray(json.data) ? json.data : (Array.isArray(json.models) ? json.models : []);
  const extra = provider.id === 'zai' ? ['glm-4.5-flash', 'glm-4.7-flash'] : [];
  const candidates = [...new Set([
    ...extra,
    ...rawList
      .map((m) => (typeof m === 'string' ? m : (m.id || m.name || '')))
      .filter(Boolean)
      .map((id) => id.replace(/^models\//, ''))
      .filter(isChatCandidate),
  ])];

  const working = await filterWorkingModels(base, provider.apiKey, candidates);
  provider.models = working;
  provider.lastSyncedAt = new Date().toISOString();
  return { ok: true, models: working, tested: candidates.length };
}

export function normalizeSlotValue(slotVal) {
  if (!slotVal) return { provider: 'local', model: '' };
  if (typeof slotVal === 'string') return { provider: 'local', model: slotVal };
  return {
    provider: slotVal.provider || 'local',
    model: slotVal.model || '',
  };
}
