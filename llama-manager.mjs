import { spawn, execSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

/**
 * Finds llama-server.exe in PATH or common winget / user locations.
 */
export function findLlamaServer(configuredPath) {
  if (configuredPath && fs.existsSync(configuredPath)) return configuredPath;
  try {
    const out = execSync('where llama-server', { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] })
      .split(/\r?\n/)
      .map((s) => s.trim())
      .find(Boolean);
    if (out && fs.existsSync(out)) return out;
  } catch {
    // ignore
  }
  const wingetLinks = path.join(process.env.LOCALAPPDATA || '', 'Microsoft', 'WinGet', 'Links', 'llama-server.exe');
  if (fs.existsSync(wingetLinks)) return wingetLinks;
  const wingetPkgs = path.join(process.env.LOCALAPPDATA || '', 'Microsoft', 'WinGet', 'Packages');
  if (fs.existsSync(wingetPkgs)) {
    for (const dir of fs.readdirSync(wingetPkgs)) {
      if (dir.startsWith('ggml.llamacpp')) {
        const candidate = path.join(wingetPkgs, dir, 'llama-server.exe');
        if (fs.existsSync(candidate)) return candidate;
      }
    }
  }
  return 'llama-server.exe';
}

/**
 * Scans modelsDir recursively for .gguf models (excluding mmproj / multimodal projectors).
 */
export function scanModels(modelsDir) {
  const results = [];
  if (!modelsDir || !fs.existsSync(modelsDir)) return results;

  function walk(dir) {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        if (entry.name.startsWith('_')) continue;
        walk(full);
      } else if (entry.isFile() && entry.name.toLowerCase().endsWith('.gguf')) {
        if (entry.name.toLowerCase().startsWith('mmproj')) continue;
        const stat = fs.statSync(full);
        results.push({
          name: entry.name,
          relativePath: path.relative(modelsDir, full),
          fullPath: full,
          sizeGB: Number((stat.size / (1024 ** 3)).toFixed(2)),
        });
      }
    }
  }

  walk(modelsDir);
  results.sort((a, b) => a.name.localeCompare(b.name));
  return results;
}

export function findMmprojForModel(modelsDir, modelFullPath) {
  const mmprojDir = path.join(modelsDir, '_mmproj');
  if (!fs.existsSync(mmprojDir)) return null;
  const base = path.basename(modelFullPath, '.gguf').toLowerCase();
  const files = fs.readdirSync(mmprojDir).filter((f) => f.toLowerCase().endsWith('.gguf'));
  for (const f of files) {
    // Strip "mmproj-" prefix and quantization suffix (e.g. "-F16", "-Q4_K_M")
    const core = f.replace(/^mmproj-/i, '').replace(/-(f16|f32|bf16|q[0-9]_[a-z0-9_]+)\.gguf$/i, '').toLowerCase();
    if (core && base.includes(core)) {
      return path.join(mmprojDir, f);
    }
  }
  return null;
}

export class LlamaManager {
  constructor(getConfig) {
    this.getConfig = getConfig;
    this.proc = null;
    this.currentModelPath = null;
    this.currentModelName = null;
    this.currentCtxSize = null;
    this.currentGpuLayers = null;
    this.currentMmproj = null;
    this.currentNCtx = null;
    this.lastActivityAt = Date.now();
    this.state = 'stopped'; // 'stopped' | 'starting' | 'ready' | 'error'
    this.lastError = null;
    this.logs = [];
    this.switchLock = Promise.resolve();
    this.idleTimer = setInterval(() => this._checkIdle(), 30_000);
    this.idleTimer.unref?.();
  }

  touchActivity() {
    this.lastActivityAt = Date.now();
  }

  _checkIdle() {
    const cfg = this.getConfig();
    const mins = Number(cfg.idleTimeoutMin ?? 15);
    if (mins > 0 && this.proc && this.state === 'ready') {
      if (Date.now() - this.lastActivityAt > mins * 60_000) {
        this.pushLog(`Inatividade de ${mins} min atingida — descarregando VRAM automaticamente.`);
        this.stop();
      }
    }
  }

  pushLog(line) {
    const clean = String(line || '').trimEnd();
    if (!clean) return;
    this.logs.push(`[${new Date().toLocaleTimeString()}] ${clean}`);
    if (this.logs.length > 80) this.logs.shift();
  }

  getStatus() {
    return {
      state: this.state,
      currentModelName: this.currentModelName,
      currentModelPath: this.currentModelPath,
      visionEnabled: Boolean(this.currentMmproj),
      nCtx: this.currentNCtx,
      lastError: this.lastError,
      logs: this.logs.slice(-30),
    };
  }

  async stop() {
    if (!this.proc) {
      this.state = 'stopped';
      this.currentModelPath = null;
      this.currentModelName = null;
      return;
    }
    const child = this.proc;
    this.proc = null;
    this.state = 'stopped';
    this.currentModelPath = null;
    this.currentModelName = null;
    this.currentCtxSize = null;
    this.currentGpuLayers = null;
    this.pushLog('Encerrando llama-server...');
    await new Promise((resolve) => {
      let done = false;
      const finish = () => {
        if (!done) {
          done = true;
          resolve();
        }
      };
      child.once('exit', finish);
      try {
        child.kill('SIGTERM');
      } catch {
        finish();
      }
      setTimeout(() => {
        try {
          child.kill('SIGKILL');
        } catch {
          // ignore
        }
        finish();
      }, 3000);
    });
  }

  async ensureModel(modelRelativeOrName) {
    this.touchActivity();
    const run = this.switchLock.then(() => this._ensureModelInternal(modelRelativeOrName));
    this.switchLock = run.catch(() => {});
    return run;
  }

  async _ensureModelInternal(modelRelativeOrName) {
    const cfg = this.getConfig();
    if (!modelRelativeOrName) {
      throw new Error('Nenhum modelo configurado para este slot.');
    }
    const fullPath = path.isAbsolute(modelRelativeOrName)
      ? modelRelativeOrName
      : path.join(cfg.modelsDir, modelRelativeOrName);

    if (!fs.existsSync(fullPath)) {
      throw new Error(`Arquivo de modelo não encontrado: ${fullPath}`);
    }

    if (
      this.proc &&
      this.state === 'ready' &&
      this.currentModelPath === fullPath &&
      this.currentCtxSize === cfg.ctxSize &&
      this.currentGpuLayers === cfg.gpuLayers
    ) {
      return `http://127.0.0.1:${cfg.llamaPort}`;
    }

    await this.stop();

    const exe = findLlamaServer(cfg.llamaServerPath);
    const ctxVal = Number.isFinite(Number(cfg.ctxSize)) ? Number(cfg.ctxSize) : 0;
    const args = [
      '-m', fullPath,
      '--host', '127.0.0.1',
      '--port', String(cfg.llamaPort),
      '-c', String(ctxVal),
      '-np', '1',
      '-fa', 'on',
      '-ctk', 'q8_0',
      '-ctv', 'q8_0',
      '--jinja',
    ];
    const ngl = Number(cfg.gpuLayers);
    if (Number.isFinite(ngl) && ngl >= 0 && ngl < 99) {
      args.push('-ngl', String(ngl));
    } else {
      args.push('--fit', 'on');
    }

    const mmprojPath = findMmprojForModel(cfg.modelsDir, fullPath);
    if (mmprojPath) {
      args.push('--mmproj', mmprojPath);
    }

    this.state = 'starting';
    this.lastError = null;
    this.currentModelPath = fullPath;
    this.currentModelName = path.basename(fullPath);
    this.currentCtxSize = cfg.ctxSize;
    this.currentGpuLayers = cfg.gpuLayers;
    this.currentMmproj = mmprojPath;
    const nglLabel = (Number.isFinite(ngl) && ngl >= 0 && ngl < 99) ? `ngl=${ngl}` : 'fit=auto';
    const ctxLabel = ctxVal === 0 ? 'max-nativo' : ctxVal;
    const mmLabel = mmprojPath ? `, vision=${path.basename(mmprojPath)}` : '';
    this.pushLog(`Iniciando llama-server com ${this.currentModelName} (ctx=${ctxLabel}, ${nglLabel}, fa=on, kv=q8_0${mmLabel})...`);

    const child = spawn(exe, args, { windowsHide: true });
    this.proc = child;

    child.on('error', (err) => {
      if (this.proc === child) {
        this.proc = null;
        this.state = 'error';
        this.lastError = `Erro ao iniciar ${exe}: ${err.message}`;
        this.pushLog(this.lastError);
      }
    });
    child.stdout.on('data', (d) => this.pushLog(d.toString()));
    child.stderr.on('data', (d) => this.pushLog(d.toString()));
    child.on('exit', (code) => {
      if (this.proc === child) {
        this.proc = null;
        if (this.state !== 'stopped') {
          this.state = 'error';
          this.lastError = `llama-server encerrou (código ${code})`;
        }
        this.pushLog(`llama-server finalizado (código ${code})`);
      }
    });

    const baseUrl = `http://127.0.0.1:${cfg.llamaPort}`;
    const deadline = Date.now() + 180_000;
    while (Date.now() < deadline) {
      if (this.proc !== child) {
        throw new Error(this.lastError || 'llama-server falhou ao iniciar.');
      }
      try {
        const res = await fetch(`${baseUrl}/health`);
        if (res.ok) {
          const json = await res.json().catch(() => ({}));
          if (!json.status || json.status === 'ok') {
            this.state = 'ready';
            try {
              const propsRes = await fetch(`${baseUrl}/props`);
              if (propsRes.ok) {
                const props = await propsRes.json();
                this.currentNCtx = props?.default_generation_settings?.n_ctx || null;
              }
            } catch {
              // ignore
            }
            this.pushLog(`Modelo pronto: ${this.currentModelName}${this.currentNCtx ? ` (n_ctx=${this.currentNCtx})` : ''}`);
            return baseUrl;
          }
        }
      } catch {
        // still starting
      }
      await new Promise((r) => setTimeout(r, 800));
    }

    throw new Error('Tempo limite ao carregar o modelo no llama-server.');
  }
}
