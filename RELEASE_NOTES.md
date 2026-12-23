# Claude Local Gateway v1.0.0 — Release Notes

Primeira release pública do **Claude Local Gateway**, um servidor local unificado (zero dependências npm externas) que conecta **Claude Desktop** e **Codex (Desktop & CLI)** tanto a **modelos locais `.gguf` (`llama.cpp` Vulkan)** quanto a **APIs externas** (Google Gemini, NVIDIA NIM, Z.ai, Groq, OpenRouter e compatíveis OpenAI).

---

## O que foi construído nesta versão

### 1. Gateway Unificado (Anthropic + OpenAI + Responses API)
- Implementação completa de `GET /v1/models`, `POST /v1/messages`, `POST /v1/messages/count_tokens`, `POST /v1/chat/completions` e `POST /v1/responses` (com streaming SSE e tool calling).
- **Separação de modelos por cliente:** slots independentes para o **Claude Desktop** (`Opus`, `Sonnet`, `Haiku`) e slot exclusivo para o **Codex** (`Codex`), cada um com seu próprio modelo reserva.

### 2. Motor Local `llama.cpp` Inteligente
- Carregamento sob demanda de arquivos `.gguf` com `-np 1`, Flash Attention (`-fa on`), KV Cache Q8 (`-ctk q8_0 -ctv q8_0`), `--fit on` (distribuição automática VRAM + RAM) e contexto máximo nativo (`-c 0`).
- **Suporte automático a Visão:** detecta arquivos `mmproj-*.gguf` em `_mmproj` e passa `--mmproj` automaticamente.
- **Auto-descarga da VRAM** configurável por inatividade e cancelamento imediato de geração via `AbortController` quando o cliente interrompe a chamada.

### 3. Provedores Externos, Failover e Cotas
- Gerenciador em linha única para **Google Gemini**, **NVIDIA NIM**, **Z.ai (GLM)**, **Groq**, **OpenRouter**, **DeepSeek** e provedores personalizados.
- **Descoberta com teste real:** valida cada modelo com o token informado e filtra modelos inativos ou sem saldo (`429 Insufficient balance`).
- **Auto-Failover (`FAST_POOL`) + Cooldown 429:** em caso de falha ou limite de cota, alterna automaticamente para a reserva do slot e para os demais provedores ativos.
- **Rota rápida de compactação:** redireciona conversas extensas para um modelo rápido configurável.

### 4. Painel Web Futurista & System Tray
- Interface escura em glassmorphism (`http://127.0.0.1:4000`) com gráficos SVG em tempo real de **Tokens por Requisição**, **Hardware (CPU, RAM, GPU, VRAM, °C)**, **Donut por Provedor**, **Claude vs Codex**, indicador ao vivo **`Em uso (claude/codex)`** e tabela detalhada por modelo/contexto.
- Aplicativo de bandeja do Windows (`tray.ps1`) com inicialização oculta, opção de iniciar com o Windows e descarga rápida da VRAM.

---

## Instalação (Windows 10/11 64-bit)

1. Baixe o executável anexado abaixo: **`ClaudeLocalGateway-Setup.exe`**
2. Durante a instalação, selecione a pasta onde ficam seus modelos `.gguf`.
3. O instalador configura automaticamente **Node.js LTS**, **`llama.cpp` (`llama-server`)**, **Visual C++ Redistributable** e a variável `LOCAL_GATEWAY_KEY`.
4. Siga o passo a passo com prints no [README.md](./README.md) para conectar o **Claude Desktop** e o **Codex**.

### Verificação do Instalador
- **Arquivo:** `ClaudeLocalGateway-Setup.exe`
- **SHA-256:** `B87CE7BB900E6E2AA9E58C9E9DA94D58D26F155BDE1306FFAD8999113F49CE61`
