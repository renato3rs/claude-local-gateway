import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { exec } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { LlamaManager, scanModels } from './llama-manager.mjs';
import { TelemetryManager } from './metrics.mjs';
import { defaultProviders, discoverProviderModels, normalizeSlotValue } from './providers.mjs';
import {
  resolveSlot,
  anthropicToOpenAI,
  openAIToAnthropicResponse,
  pipeOpenAIStreamToAnthropic,
} from './anthropic-bridge.mjs';
import {
  responsesToChatPayload,
  chatToResponsesObject,
  pipeOpenAIStreamPassthrough,
  pipeOpenAIStreamToResponses,
} from './openai-bridge.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const CONFIG_PATH = path.join(__dirname, 'config.json');
const UI_PATH = path.join(__dirname, 'ui.html');

function pickDefault(models, preferredNames, fallbackIndex = 0) {
  for (const pref of preferredNames) {
    const hit = models.find((m) => m.name.toLowerCase().includes(pref.toLowerCase()));
    if (hit) return hit.relativePath;
  }
  return models[fallbackIndex]?.relativePath || models[0]?.relativePath || '';
}

function loadOrCreateConfig() {
  let cfg;
  if (fs.existsSync(CONFIG_PATH)) {
    cfg = JSON.parse(fs.readFileSync(CONFIG_PATH, 'utf8'));
  } else {
    const defaultModelsDir = 'E:\\IA MODELOS';
    const models = scanModels(defaultModelsDir);
    cfg = {
      port: 4000,
      llamaPort: 4001,
      apiKey: 'local-gw-' + crypto.randomBytes(20).toString('hex'),
      modelsDir: defaultModelsDir,
      llamaServerPath: '',
      ctxSize: 0,
      gpuLayers: -1,
      slots: {
        opus: { provider: 'local', model: pickDefault(models, ['Qwen3.6-27B', 'Qwen3.8-27B-UD-Q4_K_M', 'gemma-4-26B']) },
        sonnet: { provider: 'local', model: pickDefault(models, ['Qwen2.5-Coder-14B', 'Qwen_Qwen3-14B', 'phi-4']) },
        haiku: { provider: 'local', model: pickDefault(models, ['Meta-Llama-3.1-8B', 'Qwen_Qwen3.5-9B', 'gemma-3-12b']) },
      },
    };
  }
  if (!Array.isArray(cfg.providers)) {
    cfg.providers = defaultProviders({});
  }
  cfg.slots = {
    opus: normalizeSlotValue(cfg.slots?.opus),
    sonnet: normalizeSlotValue(cfg.slots?.sonnet),
    haiku: normalizeSlotValue(cfg.slots?.haiku),
    codex: cfg.slots?.codex ? normalizeSlotValue(cfg.slots.codex) : normalizeSlotValue(cfg.slots?.sonnet),
  };
  if (cfg.idleTimeoutMin === undefined) cfg.idleTimeoutMin = 15;
  if (!cfg.fallbacks) {
    cfg.fallbacks = {
      opus: { provider: '', model: '' },
      sonnet: { provider: '', model: '' },
      haiku: { provider: '', model: '' },
      codex: { provider: '', model: '' },
    };
  } else if (!cfg.fallbacks.codex) {
    cfg.fallbacks.codex = { provider: '', model: '' };
  }
  if (!cfg.compactTarget) cfg.compactTarget = { provider: '', model: '' };
  if (cfg.compactThresholdTokens === undefined) cfg.compactThresholdTokens = 80000;
  fs.writeFileSync(CONFIG_PATH, JSON.stringify(cfg, null, 2), 'utf8');
  return cfg;
}

let config = loadOrCreateConfig();
const saveConfig = () => fs.writeFileSync(CONFIG_PATH, JSON.stringify(config, null, 2), 'utf8');
const llama = new LlamaManager(() => config);
const telemetry = new TelemetryManager(__dirname);

function sendJson(res, status, data) {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' });
  res.end(JSON.stringify(data));
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8');
      if (!raw) return resolve({});
      try {
        resolve(JSON.parse(raw));
      } catch (e) {
        reject(e);
      }
    });
    req.on('error', reject);
  });
}

function isAuthorized(req) {
  const xApiKey = req.headers['x-api-key'];
  const auth = req.headers['authorization'];
  const bearer = auth && auth.startsWith('Bearer ') ? auth.slice(7).trim() : null;
  return xApiKey === config.apiKey || bearer === config.apiKey;
}

const DISCOVERED_MODELS = [
  { id: 'claude-opus-4-5', type: 'model', object: 'model', display_name: 'Claude Opus 4.5 (Local)' },
  { id: 'claude-sonnet-4-5', type: 'model', object: 'model', display_name: 'Claude Sonnet 4.5 (Local)' },
  { id: 'claude-haiku-4-5', type: 'model', object: 'model', display_name: 'Claude Haiku 4.5 (Local)' },
  { id: 'claude-3-7-sonnet-20250219', type: 'model', object: 'model', display_name: 'Claude 3.7 Sonnet (Local)' },
  { id: 'claude-3-5-haiku-20241022', type: 'model', object: 'model', display_name: 'Claude 3.5 Haiku (Local)' },
  { id: 'gpt-5-codex', type: 'model', object: 'model', display_name: 'Codex -> Sonnet Slot' },
  { id: 'gpt-5.4', type: 'model', object: 'model', display_name: 'GPT-5.4 -> Opus Slot' },
  { id: 'codex-mini-latest', type: 'model', object: 'model', display_name: 'Codex Mini -> Haiku Slot' },
];

const providerCooldowns = new Map(); // providerId -> timestamp until cooled down
const activeRequests = new Map(); // reqId -> { client, slot, provider, model, startedAt }

const FAST_POOL = [
  { provider: 'zai', model: 'glm-4.7-flash' },
  { provider: 'zai', model: 'glm-4.5-flash' },
  { provider: 'google', model: 'gemini-flash-lite-latest' },
  { provider: 'google', model: 'gemini-3-flash-preview' },
  { provider: 'nvidia', model: 'nvidia/nemotron-3.5-super-vl-120b-a12b' },
  { provider: 'nvidia', model: 'nvidia/nemotron-3.5-lightning-30b-a3b' },
];

function buildCandidateChain(slot, resolved, body, config) {
  const approxTokens = Math.ceil(
    (JSON.stringify(body.messages || body.input || []).length + JSON.stringify(body.system || body.instructions || '').length) / 4
  );
  const lastMsg = Array.isArray(body.messages) && body.messages.length ? JSON.stringify(body.messages[body.messages.length - 1]) : '';
  const isCompactPrompt = /compact|summarize the conversation|summary of the conversation/i.test(lastMsg);
  const useCompact = Boolean(config.compactTarget?.model) && (approxTokens >= (config.compactThresholdTokens || 80000) || isCompactPrompt);

  const raw = [];
  if (useCompact) raw.push({ ...config.compactTarget, reason: 'compact' });
  raw.push({ provider: resolved.provider, model: resolved.model, reason: 'primary' });
  const fb = config.fallbacks?.[slot];
  if (fb?.model) raw.push({ provider: fb.provider, model: fb.model, reason: 'fallback' });

  // Append active external providers from FAST_POOL as automatic safety net
  const activeProvs = new Map((config.providers || []).filter((p) => p.enabled && p.apiKey).map((p) => [p.id, p]));
  for (const item of FAST_POOL) {
    const prov = activeProvs.get(item.provider);
    if (!prov) continue;
    if (Array.isArray(prov.models) && prov.models.length > 0 && !prov.models.includes(item.model)) continue;
    raw.push({ ...item, reason: 'auto-pool' });
  }

  const seen = new Set();
  const now = Date.now();
  const deduped = [];
  for (const c of raw) {
    if (!c.provider || !c.model) continue;
    const key = `${c.provider}:::${c.model}`;
    if (seen.has(key)) continue;
    seen.add(key);
    const until = providerCooldowns.get(c.provider) || 0;
    if (until > now && c.reason === 'auto-pool') continue;
    deduped.push(c);
  }
  return deduped;
}

async function routeChatRequest({ req, res, body, client = 'claude', requestedModel, buildPayload, onStream, onJson }) {
  const t0 = Date.now();
  const resolved = client === 'codex' && config.slots?.codex?.model
    ? { slot: 'codex', ...normalizeSlotValue(config.slots.codex) }
    : resolveSlot(requestedModel, config.slots);
  const slot = resolved.slot;
  const candidates = buildCandidateChain(slot, resolved, body, config);

  const upstreamAbort = new AbortController();
  req.on('close', () => {
    if (!res.writableEnded) upstreamAbort.abort();
  });

  let lastErrStatus = 500;
  let lastErrMsg = 'Nenhum provedor disponível.';
  const reqId = `${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;

  try {
    for (const cand of candidates) {
      const { provider, model, reason } = cand;
      activeRequests.set(reqId, { client, slot, provider, model, startedAt: Date.now() });
      llama.pushLog(`Requisição ${requestedModel} [${client}/${slot}/${reason}] -> [${provider}] ${model}`);
      try {
        let targetUrl;
        const upstreamHeaders = { 'Content-Type': 'application/json' };
        if (provider === 'local') {
          const llamaBase = await llama.ensureModel(model);
          targetUrl = `${llamaBase}/v1/chat/completions`;
        } else {
          const prov = (config.providers || []).find((p) => p.id === provider && p.enabled);
          if (!prov || !prov.apiKey) {
            throw new Error(`Provedor "${provider}" não configurado ou desativado.`);
          }
          targetUrl = `${prov.baseUrl.replace(/\/+$/, '')}/chat/completions`;
          upstreamHeaders.Authorization = `Bearer ${prov.apiKey}`;
        }

        const openAIPayload = buildPayload(model);
        const upstreamRes = await fetch(targetUrl, {
          method: 'POST',
          signal: upstreamAbort.signal,
          headers: upstreamHeaders,
          body: JSON.stringify(openAIPayload),
        });

        if (!upstreamRes.ok) {
          lastErrStatus = upstreamRes.status;
          lastErrMsg = `${provider} error (${upstreamRes.status}): ${(await upstreamRes.text()).slice(0, 300)}`;
          let cooldownUntil = 0;
          if (upstreamRes.status === 429 && provider !== 'local') {
            cooldownUntil = Date.now() + 60_000;
            providerCooldowns.set(provider, cooldownUntil);
          }
          telemetry.recordProviderQuota(provider, upstreamRes.headers, upstreamRes.status, cooldownUntil);
          llama.pushLog(`Falha em [${provider}] ${model}: ${lastErrMsg}`);
          continue;
        }

        telemetry.recordProviderQuota(provider, upstreamRes.headers, upstreamRes.status, 0);
        if (provider === 'local') llama.touchActivity();

        if (body.stream) {
          const usage = await onStream(upstreamRes, res, requestedModel);
          telemetry.recordRequest({
            slot,
            provider,
            client,
            modelFile: model,
            requestedModel,
            inputTokens: usage?.inputTokens || 0,
            outputTokens: usage?.outputTokens || 0,
            durationMs: Date.now() - t0,
            status: 'ok',
          });
          return;
        }

        const data = await upstreamRes.json();
        const { payload, inputTokens, outputTokens } = onJson(data, requestedModel);
        telemetry.recordRequest({
          slot,
          provider,
          client,
          modelFile: model,
          requestedModel,
          inputTokens,
          outputTokens,
          durationMs: Date.now() - t0,
          status: 'ok',
        });
        return sendJson(res, 200, payload);
      } catch (candErr) {
        if (upstreamAbort.signal.aborted) throw candErr;
        lastErrStatus = 502;
        lastErrMsg = candErr.message;
        llama.pushLog(`Erro em [${provider}] ${model}: ${lastErrMsg}`);
      }
    }
  } finally {
    activeRequests.delete(reqId);
  }

  telemetry.recordRequest({
    slot,
    provider: candidates[0]?.provider || 'local',
    client,
    modelFile: candidates[0]?.model || '',
    requestedModel,
    inputTokens: 0,
    outputTokens: 0,
    durationMs: Date.now() - t0,
    status: 'error',
  });
  return sendJson(res, lastErrStatus, {
    type: 'error',
    error: { type: 'api_error', message: lastErrMsg },
  });
}

const server = http.createServer(async (req, res) => {
  try {
    const url = new URL(req.url || '/', `http://127.0.0.1:${config.port}`);
    // Collapse accidental /v1/v1/... if a client appends /v1 twice
    const pathname = url.pathname.replace(/^\/v1\/v1(\/|$)/, '/v1$1');

    if (req.method === 'GET' && pathname === '/') {
      const html = fs.readFileSync(UI_PATH, 'utf8');
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(html);
      return;
    }

    if (req.method === 'GET' && pathname === '/api/status') {
      const models = scanModels(config.modelsDir);
      const safeProviders = (config.providers || []).map((p) => ({
        id: p.id,
        name: p.name,
        baseUrl: p.baseUrl,
        enabled: Boolean(p.enabled),
        hasKey: Boolean(p.apiKey),
        apiKeyMasked: p.apiKey ? `${p.apiKey.slice(0, 6)}...${p.apiKey.slice(-4)}` : '',
        models: p.models || [],
        lastSyncedAt: p.lastSyncedAt || null,
      }));
      return sendJson(res, 200, {
        gatewayUrl: `http://127.0.0.1:${config.port}`,
        config: { ...config, providers: safeProviders },
        models,
        llama: llama.getStatus(),
        activeRequests: [...activeRequests.values()],
        metrics: telemetry.getMetrics(),
      });
    }

    if (req.method === 'POST' && pathname === '/api/providers') {
      const body = await readBody(req);
      const id = String(body.id || '').trim().toLowerCase().replace(/[^a-z0-9_-]/g, '');
      if (!id || id === 'local') {
        return sendJson(res, 400, { error: 'ID de provedor inválido.' });
      }
      if (body.action === 'delete') {
        config.providers = (config.providers || []).filter((p) => p.id !== id);
        const fallbackLocal = scanModels(config.modelsDir)[0]?.relativePath || '';
        for (const slotName of ['opus', 'sonnet', 'haiku', 'codex']) {
          if (config.slots[slotName]?.provider === id) {
            config.slots[slotName] = { provider: 'local', model: fallbackLocal };
          }
        }
        saveConfig();
        return sendJson(res, 200, { ok: true });
      }
      let prov = (config.providers || []).find((p) => p.id === id);
      if (!prov) {
        prov = { id, name: body.name || id, baseUrl: body.baseUrl || '', apiKey: '', enabled: true, models: [] };
        config.providers.push(prov);
      }
      if (body.name !== undefined) prov.name = String(body.name).trim();
      if (body.baseUrl !== undefined) prov.baseUrl = String(body.baseUrl).trim();
      if (body.apiKey && !String(body.apiKey).includes('...')) prov.apiKey = String(body.apiKey).trim();
      if (body.enabled !== undefined) prov.enabled = Boolean(body.enabled);
      saveConfig();
      return sendJson(res, 200, { ok: true });
    }

    if (req.method === 'POST' && pathname === '/api/providers/discover') {
      const body = await readBody(req);
      const prov = (config.providers || []).find((p) => p.id === body.id);
      if (!prov) return sendJson(res, 404, { error: 'Provedor não encontrado.' });
      const result = await discoverProviderModels(prov);
      if (result.ok) saveConfig();
      return sendJson(res, result.ok ? 200 : 400, result);
    }

    if (req.method === 'GET' && pathname === '/api/metrics') {
      return sendJson(res, 200, telemetry.getMetrics());
    }

    if (req.method === 'POST' && pathname === '/api/config') {
      const body = await readBody(req);
      if (body.modelsDir) config.modelsDir = body.modelsDir;
      if (body.ctxSize !== undefined) config.ctxSize = Number(body.ctxSize);
      if (body.gpuLayers !== undefined) config.gpuLayers = Number(body.gpuLayers);
      if (body.idleTimeoutMin !== undefined) config.idleTimeoutMin = Math.max(0, Number(body.idleTimeoutMin));
      if (body.compactThresholdTokens !== undefined) config.compactThresholdTokens = Math.max(10000, Number(body.compactThresholdTokens));
      if (body.compactTarget !== undefined) {
        config.compactTarget = body.compactTarget?.model ? normalizeSlotValue(body.compactTarget) : { provider: '', model: '' };
      }
      if (body.fallbacks) {
        for (const s of ['opus', 'sonnet', 'haiku', 'codex']) {
          if (body.fallbacks[s] !== undefined) {
            config.fallbacks[s] = body.fallbacks[s]?.model ? normalizeSlotValue(body.fallbacks[s]) : { provider: '', model: '' };
          }
        }
      }
      if (body.slots) {
        config.slots = {
          opus: body.slots.opus !== undefined ? normalizeSlotValue(body.slots.opus) : config.slots.opus,
          sonnet: body.slots.sonnet !== undefined ? normalizeSlotValue(body.slots.sonnet) : config.slots.sonnet,
          haiku: body.slots.haiku !== undefined ? normalizeSlotValue(body.slots.haiku) : config.slots.haiku,
          codex: body.slots.codex !== undefined ? normalizeSlotValue(body.slots.codex) : config.slots.codex,
        };
      }
      saveConfig();
      return sendJson(res, 200, { ok: true, config });
    }

    if (req.method === 'POST' && pathname === '/api/key/regenerate') {
      config.apiKey = 'local-gw-' + crypto.randomBytes(20).toString('hex');
      saveConfig();
      return sendJson(res, 200, { apiKey: config.apiKey });
    }

    if (req.method === 'POST' && pathname === '/api/codex/set-env') {
      await new Promise((resolve, reject) => {
        exec(`setx LOCAL_GATEWAY_KEY "${config.apiKey}"`, { windowsHide: true }, (err) => {
          if (err) reject(err);
          else resolve();
        });
      });
      return sendJson(res, 200, { ok: true, varName: 'LOCAL_GATEWAY_KEY' });
    }

    if (req.method === 'POST' && pathname === '/api/preload') {
      const body = await readBody(req);
      const slot = body.slot || 'haiku';
      const slotCfg = normalizeSlotValue(config.slots[slot]);
      if (slotCfg.provider !== 'local') {
        return sendJson(res, 200, { ok: true, slot, provider: slotCfg.provider, model: slotCfg.model });
      }
      await llama.ensureModel(slotCfg.model);
      return sendJson(res, 200, { ok: true, slot, provider: 'local', model: slotCfg.model });
    }

    if (req.method === 'POST' && pathname === '/api/stop-llama') {
      await llama.stop();
      return sendJson(res, 200, { ok: true });
    }

    // --- Anthropic Gateway Endpoints ---
    if (req.method === 'GET' && pathname === '/v1/models') {
      if (!isAuthorized(req)) {
        return sendJson(res, 401, {
          type: 'error',
          error: { type: 'authentication_error', message: 'Invalid gateway API key' },
        });
      }
      return sendJson(res, 200, {
        data: DISCOVERED_MODELS,
        has_more: false,
        first_id: DISCOVERED_MODELS[0].id,
        last_id: DISCOVERED_MODELS[DISCOVERED_MODELS.length - 1].id,
      });
    }

    if (req.method === 'POST' && pathname === '/v1/messages/count_tokens') {
      if (!isAuthorized(req)) {
        return sendJson(res, 401, {
          type: 'error',
          error: { type: 'authentication_error', message: 'Invalid gateway API key' },
        });
      }
      const body = await readBody(req);
      const chars = JSON.stringify(body.messages || []).length + JSON.stringify(body.system || '').length;
      return sendJson(res, 200, { input_tokens: Math.max(1, Math.ceil(chars / 4)) });
    }

    if (req.method === 'POST' && pathname === '/v1/messages') {
      if (!isAuthorized(req)) {
        return sendJson(res, 401, {
          type: 'error',
          error: { type: 'authentication_error', message: 'Invalid gateway API key' },
        });
      }
      const body = await readBody(req);
      const requestedModel = body.model || 'claude-sonnet-4-5';
      return await routeChatRequest({
        req,
        res,
        body,
        requestedModel,
        buildPayload: (model) => anthropicToOpenAI(body, model),
        onStream: pipeOpenAIStreamToAnthropic,
        onJson: (data, reqModel) => {
          const payload = openAIToAnthropicResponse(data, reqModel);
          return { payload, inputTokens: payload.usage.input_tokens, outputTokens: payload.usage.output_tokens };
        },
      });
    }

    if (req.method === 'POST' && pathname === '/v1/chat/completions') {
      if (!isAuthorized(req)) {
        return sendJson(res, 401, { error: { message: 'Invalid API key', type: 'invalid_request_error' } });
      }
      const body = await readBody(req);
      const requestedModel = body.model || 'gpt-5-codex';
      return await routeChatRequest({
        req,
        res,
        body,
        client: 'codex',
        requestedModel,
        buildPayload: (model) => ({
          ...body,
          model,
          ...(body.stream ? { stream_options: { include_usage: true } } : {}),
        }),
        onStream: (up, r) => pipeOpenAIStreamPassthrough(up, r),
        onJson: (data) => ({
          payload: data,
          inputTokens: data.usage?.prompt_tokens ?? 0,
          outputTokens: data.usage?.completion_tokens ?? 0,
        }),
      });
    }

    if (req.method === 'POST' && pathname === '/v1/responses') {
      if (!isAuthorized(req)) {
        return sendJson(res, 401, { error: { message: 'Invalid API key', type: 'invalid_request_error' } });
      }
      const body = await readBody(req);
      const requestedModel = body.model || 'gpt-5-codex';
      return await routeChatRequest({
        req,
        res,
        body,
        client: 'codex',
        requestedModel,
        buildPayload: (model) => responsesToChatPayload(body, model),
        onStream: pipeOpenAIStreamToResponses,
        onJson: (data, reqModel) => {
          const payload = chatToResponsesObject(data, reqModel);
          return { payload, inputTokens: payload.usage.input_tokens, outputTokens: payload.usage.output_tokens };
        },
      });
    }

    sendJson(res, 404, { type: 'error', error: { type: 'not_found_error', message: `Unknown route: ${pathname}` } });
  } catch (err) {
    llama.pushLog(`Erro na requisição: ${err.message}`);
    if (!res.headersSent) {
      sendJson(res, 500, {
        type: 'error',
        error: { type: 'api_error', message: err.message || 'Internal error' },
      });
    } else {
      res.end();
    }
  }
});

server.listen(config.port, '127.0.0.1', () => {
  const url = `http://127.0.0.1:${config.port}`;
  console.log(`Claude Local Gateway ativo em ${url}`);
  console.log(`Chave de API: ${config.apiKey}`);
  if (process.env.NO_OPEN !== '1') {
    exec(`cmd /c start "" "${url}"`, { windowsHide: true });
  }
});

process.on('SIGINT', async () => {
  await llama.stop();
  process.exit(0);
});
process.on('SIGTERM', async () => {
  await llama.stop();
  process.exit(0);
});
