import os from 'node:os';
import fs from 'node:fs';
import path from 'node:path';
import { execFile } from 'node:child_process';

export class TelemetryManager {
  constructor(dataDir) {
    this.statsPath = path.join(dataDir, 'stats.json');
    this.stats = this._loadStats();
    this.prevCpu = this._readCpuTimes();
    this.latestHardware = {
      cpuPercent: 0,
      cpuCores: os.cpus().length,
      ramUsedGB: 0,
      ramTotalGB: Number((os.totalmem() / 1024 ** 3).toFixed(1)),
      ramPercent: 0,
      gpuName: 'GPU',
      gpuPercent: 0,
      vramUsedGB: 0,
      vramTotalGB: 0,
      vramPercent: 0,
      gpuTempC: 0,
      uptimeSec: 0,
    };
    this.hardwareHistory = [];
    this._sampleHardware();
    this.timer = setInterval(() => this._sampleHardware(), 3000);
    this.timer.unref?.();
  }

  _loadStats() {
    if (fs.existsSync(this.statsPath)) {
      try {
        const s = JSON.parse(fs.readFileSync(this.statsPath, 'utf8'));
        if (!s.byModel) s.byModel = {};
        if (!s.providerQuotas) s.providerQuotas = {};
        if (!s.byClient) {
          const codexReq = s.bySlot?.codex?.requests || 0;
          const codexIn = s.bySlot?.codex?.inputTokens || 0;
          const codexOut = s.bySlot?.codex?.outputTokens || 0;
          s.byClient = {
            claude: {
              requests: Math.max(0, (s.totalRequests || 0) - codexReq),
              inputTokens: Math.max(0, (s.totalInputTokens || 0) - codexIn),
              outputTokens: Math.max(0, (s.totalOutputTokens || 0) - codexOut),
            },
            codex: { requests: codexReq, inputTokens: codexIn, outputTokens: codexOut },
          };
        }
        return s;
      } catch {
        // ignore corrupt stats
      }
    }
    return {
      totalRequests: 0,
      totalInputTokens: 0,
      totalOutputTokens: 0,
      bySlot: {
        opus: { requests: 0, inputTokens: 0, outputTokens: 0 },
        sonnet: { requests: 0, inputTokens: 0, outputTokens: 0 },
        haiku: { requests: 0, inputTokens: 0, outputTokens: 0 },
        codex: { requests: 0, inputTokens: 0, outputTokens: 0 },
      },
      byProvider: {},
      byModel: {},
      providerQuotas: {},
      byClient: {
        claude: { requests: 0, inputTokens: 0, outputTokens: 0 },
        codex: { requests: 0, inputTokens: 0, outputTokens: 0 },
      },
      recentRequests: [],
    };
  }

  _saveStats() {
    try {
      fs.writeFileSync(this.statsPath, JSON.stringify(this.stats, null, 2), 'utf8');
    } catch {
      // ignore write error
    }
  }

  _readCpuTimes() {
    const cpus = os.cpus();
    let idle = 0;
    let total = 0;
    for (const c of cpus) {
      idle += c.times.idle;
      total += c.times.user + c.times.nice + c.times.sys + c.times.idle + c.times.irq;
    }
    return { idle, total };
  }

  _sampleHardware() {
    const cur = this._readCpuTimes();
    const idleDiff = cur.idle - this.prevCpu.idle;
    const totalDiff = cur.total - this.prevCpu.total;
    this.prevCpu = cur;
    const cpuPercent = totalDiff > 0 ? Math.max(0, Math.min(100, Math.round((1 - idleDiff / totalDiff) * 100))) : 0;

    const totalMem = os.totalmem();
    const freeMem = os.freemem();
    const usedMem = totalMem - freeMem;
    const ramUsedGB = Number((usedMem / 1024 ** 3).toFixed(1));
    const ramTotalGB = Number((totalMem / 1024 ** 3).toFixed(1));
    const ramPercent = Math.round((usedMem / totalMem) * 100);

    this.latestHardware = {
      ...this.latestHardware,
      cpuPercent,
      ramUsedGB,
      ramTotalGB,
      ramPercent,
      uptimeSec: Math.floor(process.uptime()),
    };

    execFile(
      'nvidia-smi',
      ['--query-gpu=name,utilization.gpu,memory.used,memory.total,temperature.gpu', '--format=csv,noheader,nounits'],
      { windowsHide: true, timeout: 2500 },
      (err, stdout) => {
        if (!err && stdout) {
          const line = stdout.trim().split(/\r?\n/)[0];
          const parts = line.split(',').map((s) => s.trim());
          if (parts.length >= 5) {
            const gpuPercent = Number(parts[1]) || 0;
            const vramUsedMB = Number(parts[2]) || 0;
            const vramTotalMB = Number(parts[3]) || 0;
            const gpuTempC = Number(parts[4]) || 0;
            this.latestHardware = {
              ...this.latestHardware,
              gpuName: parts[0],
              gpuPercent,
              vramUsedGB: Number((vramUsedMB / 1024).toFixed(2)),
              vramTotalGB: Number((vramTotalMB / 1024).toFixed(2)),
              vramPercent: vramTotalMB > 0 ? Math.round((vramUsedMB / vramTotalMB) * 100) : 0,
              gpuTempC,
            };
          }
        }

        this.hardwareHistory.push({
          t: new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' }),
          cpu: this.latestHardware.cpuPercent,
          ram: this.latestHardware.ramPercent,
          gpu: this.latestHardware.gpuPercent,
          vram: this.latestHardware.vramPercent,
        });
        if (this.hardwareHistory.length > 40) this.hardwareHistory.shift();
      }
    );
  }

  recordRequest({ slot, provider, client, modelFile, requestedModel, inputTokens, outputTokens, durationMs, status }) {
    const inTok = Math.max(0, Number(inputTokens) || 0);
    const outTok = Math.max(0, Number(outputTokens) || 0);
    const dur = Math.max(1, Number(durationMs) || 1);
    const tokPerSec = Number((outTok / (dur / 1000)).toFixed(1));
    const provKey = provider || 'local';
    const clientKey = client || 'claude';

    this.stats.totalRequests += 1;
    this.stats.totalInputTokens += inTok;
    this.stats.totalOutputTokens += outTok;

    const bucket = this.stats.bySlot[slot] || (this.stats.bySlot[slot] = { requests: 0, inputTokens: 0, outputTokens: 0 });
    bucket.requests += 1;
    bucket.inputTokens += inTok;
    bucket.outputTokens += outTok;

    if (!this.stats.byProvider) this.stats.byProvider = {};
    const pBucket = this.stats.byProvider[provKey] || (this.stats.byProvider[provKey] = { requests: 0, inputTokens: 0, outputTokens: 0 });
    pBucket.requests += 1;
    pBucket.inputTokens += inTok;
    pBucket.outputTokens += outTok;

    if (!this.stats.byClient) {
      this.stats.byClient = {
        claude: { requests: 0, inputTokens: 0, outputTokens: 0 },
        codex: { requests: 0, inputTokens: 0, outputTokens: 0 },
      };
    }
    const cBucket = this.stats.byClient[clientKey] || (this.stats.byClient[clientKey] = { requests: 0, inputTokens: 0, outputTokens: 0 });
    cBucket.requests += 1;
    cBucket.inputTokens += inTok;
    cBucket.outputTokens += outTok;

    if (!this.stats.byModel) this.stats.byModel = {};
    const mName = path.basename(modelFile || '');
    const mKey = `${provKey}:::${mName}`;
    const mBucket = this.stats.byModel[mKey] || (this.stats.byModel[mKey] = {
      provider: provKey,
      model: mName,
      requests: 0,
      errors: 0,
      inputTokens: 0,
      outputTokens: 0,
      totalDurationMs: 0,
      avgTokPerSec: 0,
      lastInputTokens: 0,
      maxInputTokens: 0,
      lastTime: '',
      clients: { claude: 0, codex: 0 },
    });
    mBucket.requests += 1;
    if (!mBucket.clients) mBucket.clients = { claude: 0, codex: 0 };
    mBucket.clients[clientKey] = (mBucket.clients[clientKey] || 0) + 1;
    if (status === 'error') mBucket.errors += 1;
    mBucket.inputTokens += inTok;
    mBucket.outputTokens += outTok;
    mBucket.totalDurationMs += dur;
    mBucket.avgTokPerSec = mBucket.totalDurationMs > 0 ? Number((mBucket.outputTokens / (mBucket.totalDurationMs / 1000)).toFixed(1)) : 0;
    if (inTok > 0) {
      mBucket.lastInputTokens = inTok;
      if (inTok > mBucket.maxInputTokens) mBucket.maxInputTokens = inTok;
    }
    mBucket.lastTime = new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' });

    this.stats.recentRequests.unshift({
      ts: new Date().toISOString(),
      time: new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' }),
      slot,
      provider: provKey,
      client: clientKey,
      model: path.basename(modelFile || ''),
      requestedModel,
      inputTokens: inTok,
      outputTokens: outTok,
      durationMs: dur,
      tokPerSec,
      status,
    });
    if (this.stats.recentRequests.length > 100) {
      this.stats.recentRequests.length = 100;
    }
    this._saveStats();
  }

  recordProviderQuota(provider, headers, status, cooldownUntil = 0) {
    if (!provider || provider === 'local') return;
    if (!this.stats.providerQuotas) this.stats.providerQuotas = {};
    const prev = this.stats.providerQuotas[provider] || {};
    const getH = (name) => headers?.get?.(name) ?? null;

    const remReq = getH('x-ratelimit-remaining-requests');
    const limReq = getH('x-ratelimit-limit-requests');
    const remTok = getH('x-ratelimit-remaining-tokens');
    const limTok = getH('x-ratelimit-limit-tokens');
    const resetReq = getH('x-ratelimit-reset-requests') || getH('retry-after');

    this.stats.providerQuotas[provider] = {
      remainingRequests: remReq !== null ? Number(remReq) : prev.remainingRequests ?? null,
      limitRequests: limReq !== null ? Number(limReq) : prev.limitRequests ?? null,
      remainingTokens: remTok !== null ? Number(remTok) : prev.remainingTokens ?? null,
      limitTokens: limTok !== null ? Number(limTok) : prev.limitTokens ?? null,
      resetRequests: resetReq || prev.resetRequests || null,
      lastStatus: status,
      cooldownUntil: cooldownUntil || (status === 200 ? 0 : prev.cooldownUntil || 0),
      updatedAt: new Date().toISOString(),
    };
    this._saveStats();
  }

  getMetrics() {
    const cutoff = Date.now() - 24 * 60 * 60 * 1000;
    const recent24h = {};
    for (const r of this.stats.recentRequests || []) {
      const ts = Date.parse(r.ts || '');
      if (!Number.isFinite(ts) || ts < cutoff) continue;
      const p = r.provider || 'local';
      if (!recent24h[p]) recent24h[p] = { requests: 0, tokens: 0, errors: 0 };
      recent24h[p].requests += 1;
      recent24h[p].tokens += (r.inputTokens || 0) + (r.outputTokens || 0);
      if (r.status === 'error') recent24h[p].errors += 1;
    }

    return {
      hardware: this.latestHardware,
      hardwareHistory: this.hardwareHistory,
      tokens: {
        totalRequests: this.stats.totalRequests,
        totalInputTokens: this.stats.totalInputTokens,
        totalOutputTokens: this.stats.totalOutputTokens,
        bySlot: this.stats.bySlot,
        byProvider: this.stats.byProvider || {},
        byModel: Object.values(this.stats.byModel || {}).sort((a, b) => (b.inputTokens + b.outputTokens) - (a.inputTokens + a.outputTokens)),
        providerQuotas: this.stats.providerQuotas || {},
        recent24h,
        byClient: this.stats.byClient || { claude: { requests: 0, inputTokens: 0, outputTokens: 0 }, codex: { requests: 0, inputTokens: 0, outputTokens: 0 } },
        recentRequests: this.stats.recentRequests,
      },
    };
  }
}
