<div align="center">

<img src="gateway.ico" width="84" alt="Claude Local Gateway Icon" />

# Claude Local Gateway

**Gateway híbrido local (`.gguf` via `llama.cpp` Vulkan) + APIs externas (Google Gemini, NVIDIA NIM, Z.ai, Groq, OpenRouter) compatível com Claude Desktop e Codex.**

[![Platform](https://img.shields.io/badge/Windows-10%20%2F%2011%20(64--bit)-0078D6?logo=windows&logoColor=white)](#1-instalação-rápida-via-instalador-windows)
[![Node.js](https://img.shields.io/badge/Node.js-20%2B%20Zero%20Deps-339933?logo=nodedotjs&logoColor=white)](#arquitetura)
[![llama.cpp](https://img.shields.io/badge/llama.cpp-Vulkan%20GPU%20%2B%20RAM%20Auto--Fit-22d3ee)](#recursos-principais)
[![Claude Desktop](https://img.shields.io/badge/Claude%20Desktop-Anthropic%20%2Fv1%2Fmessages-fb923c)](#3-configuração-no-claude-desktop)
[![Codex](https://img.shields.io/badge/Codex-OpenAI%20%2Fv1%2Fresponses-34d399)](#4-configuração-no-codex-desktop--cli)

</div>

---

## Visão Geral

O **Claude Local Gateway** transforma o seu PC em um roteador unificado de IA rodando em `http://127.0.0.1:4000`, sem dependências npm externas, com **painel web futurista em tempo real** e **ícone na bandeja do Windows (System Tray)**.

Você escolhe independentemente qual modelo responde por:
- **Claude Desktop:** slots **`Opus`**, **`Sonnet`** e **`Haiku`** (com reservas/fallbacks individuais).
- **Codex (Desktop & CLI):** slot **`Codex (exclusivo)`** separado (com reserva própria).

Tudo no mesmo servidor: você pode deixar o **Claude** rodando um modelo local `.gguf` na sua GPU e o **Codex** usando uma API externa gratuita — ou vice-versa!

![Painel Claude Local Gateway](docs/screenshots/dashboard-full.png)

---

## Recursos Principais

- **Híbrido (Local + Nuvem):**
  - **Modelos Locais (`.gguf`):** gerencia o `llama-server` (`llama.cpp` Vulkan) automaticamente sob demanda, com `-np 1`, Flash Attention (`-fa on`), KV Cache Q8 (`-ctk q8_0 -ctv q8_0`), `--fit on` (ajuste automático VRAM + RAM) e contexto máximo nativo (`-c 0`).
  - **Visão Automática (`_mmproj`):** detecta arquivos `mmproj-*.gguf` na subpasta `_mmproj` e ativa `--mmproj` automaticamente.
  - **APIs Externas:** **Google Gemini**, **NVIDIA NIM**, **Z.ai (GLM)**, **Groq**, **OpenRouter**, **DeepSeek** ou qualquer endpoint OpenAI-compatível.
  - **Descoberta Inteligente de Modelos:** ao cadastrar uma API, o gateway testa os modelos com a sua chave e lista **apenas os modelos funcionais** (descartando modelos sem saldo ou que não são de chat).
- **Blindagem contra Erros e Limites:**
  - **Fallback por Slot + `FAST_POOL`:** se o modelo principal falhar (`429`, `503`, timeout ou limite de contexto), o servidor cai automaticamente para o modelo reserva e para a cadeia de provedores ativos.
  - **Cooldown automático de 60s** para provedores que atingirem `429`.
  - **Rota rápida para Compactação:** redireciona conversas longas (ex.: `> 80K` tokens) ou pedidos de compactação para um modelo rápido configurado.
  - **Auto-descarga da VRAM:** libera a GPU automaticamente após X minutos de inatividade.
- **Painel de Telemetria em Tempo Real:**
  - **Hardware ao vivo:** CPU %, RAM, GPU %, VRAM usada/total e temperatura (°C) via `nvidia-smi`.
  - **Gráficos SVG nativos:** consumo de tokens por requisição (Entrada vs Saída), histórico de hardware, **Donut por Provedor**, distribuição **Por Slot** e **Claude vs Codex**.
  - **Indicador ao vivo (`Em uso (claude/codex)`)**, tabela detalhada por modelo (com ocupação de contexto) e cotas de API (`24h`, total e headers `x-ratelimit-*`).
- **System Tray no Windows:** roda oculto na bandeja do relógio (`tray.ps1`), com opção de *Iniciar com o Windows* e *Descarregar VRAM*.

---

## Arquitetura

```mermaid
flowchart LR
    C["Claude Desktop<br/>(/v1/messages)"] --> GW["Claude Local Gateway<br/>http://127.0.0.1:4000"]
    X["Codex Desktop / CLI<br/>(/v1/responses • /v1/chat/completions)"] --> GW
    GW -->|"provider = local"| LL["llama-server (Vulkan)<br/>Modelos .gguf + _mmproj"]
    GW -->|"provider = google / nvidia / zai / ..."| EXT["APIs Externas<br/>(Failover + Cooldown 429)"]
    GW --> UI["Painel Web + Telemetria<br/>CPU • RAM • GPU • VRAM • Tokens"]
```

---

## 1. Instalação Rápida (Instalador Windows)

1. Baixe **`ClaudeLocalGateway-Setup.exe`** na aba **[Releases](../../releases/latest)**.
2. Execute o instalador e escolha a pasta de instalação (padrão: `%LOCALAPPDATA%\ClaudeLocalGateway`).
3. Na tela **Pasta dos Modelos de IA (.gguf)**, selecione onde estão (ou ficarão) os seus arquivos `.gguf` (ex.: `E:\IA MODELOS`).
4. O instalador verifica e instala automaticamente via `winget` caso faltem no PC:
   - **Node.js LTS**
   - **`llama.cpp` (`llama-server`)** + **Visual C++ Redistributable**
5. Ao concluir, o servidor inicia na bandeja do sistema e abre **`http://127.0.0.1:4000`** no navegador.

> **Rodando pelo código-fonte:** basta ter Node.js 20+ instalado e executar `node server.mjs` (ou `start-gateway.bat`). Não requer `npm install`.

---

## 2. Configurando o Painel (`http://127.0.0.1:4000`)

1. *(Opcional)* No card **Provedores Externos (API)**:
   - Escolha um provedor (**Google Gemini**, **NVIDIA NIM**, **Z.ai (GLM)**, **+ Groq**, **+ OpenRouter**, **+ DeepSeek** ou **+ Outro provedor...**), cole sua **API Key** e clique em **Salvar & Buscar**.
   - Para excluir uma API que não quiser mais usar, selecione-a e clique em **Remover**.
2. No card **Modelos por Cliente**:
   - **Claude Desktop:** escolha os modelos de **Opus**, **Sonnet** e **Haiku** (e suas reservas).
   - **Codex:** escolha o **Modelo exclusivo do Codex** (e sua reserva).
3. Clique em **Salvar configurações**.

---

## 3. Configuração no Claude Desktop

1. Abra o **Claude Desktop** → **Configuração** → **Conexão**.
2. No seletor principal, escolha **Gateway**.
3. Preencha conforme a imagem abaixo:
   - **Tipo de credencial:** `Chave de API estática`
   - **URL base do gateway:** `http://127.0.0.1:4000` *(sem `/v1` no final)*
   - **Chave de API do gateway:** cole a chave `local-gw-...` exibida no painel
   - **Esquema de autenticação:** `x-api-key` *(ou `bearer`)*
4. Clique em **Aplicar alterações** e depois em **Testar conexão**.

![Configuração no Claude Desktop](docs/screenshots/claude-desktop-setup.jpg)

---

## 4. Configuração no Codex (Desktop & CLI)

### No Codex Desktop (App Windows)
1. Abra as configurações de provedor (**Adicionar um provedor**).
2. Preencha exatamente como os campos do card **Conexão: Claude Desktop & Codex** no painel:
   - **Nome:** `Local Gateway`
   - **URL base:** `http://127.0.0.1:4000/v1` *(com `/v1` no final)*
   - **Autenticação:** `Variável de ambiente` → **`LOCAL_GATEWAY_KEY`**
3. No painel `http://127.0.0.1:4000`, clique no botão **`Salvar LOCAL_GATEWAY_KEY no Windows`** (o instalador também já cria essa variável na instalação) e reinicie o app do Codex se ele já estava aberto.

![Configuração no Codex Desktop](docs/screenshots/codex-desktop-setup.png)

### Ou direto no `~/.codex/config.toml` (Desktop / CLI)
No painel, clique em **`Copiar config.toml (Codex)`** e cole em `C:\Users\<seu-usuario>\.codex\config.toml`:

```toml
model_provider = "local-gateway-key"

[model_providers.local-gateway-key]
name = "Local Gateway"
base_url = "http://127.0.0.1:4000/v1"
experimental_bearer_token = "local-gw-sua-chave-aqui"
wire_api = "responses"
```

---

## 5. Requisitos de Hardware (Modelos Locais vs API)

| Modo de uso | Requisitos recomendados |
|---|---|
| **100% APIs Externas** (Google, Z.ai, NVIDIA, Groq, OpenRouter) | Qualquer PC/notebook Windows 10/11 (64-bit) com 4 GB+ de RAM (não usa GPU nem abre `llama-server`). |
| **Modelos Locais 4B–9B (`Q4_K_M`)** | GPU com 6–8 GB de VRAM + 16 GB de RAM. |
| **Modelos Locais 12B–14B (`Q4_K_M`)** | GPU com 12 GB de VRAM + 16–32 GB de RAM (roda 100% na GPU). |
| **Modelos MoE 26B–35B (`A3B`/`A4B`)** | GPU 12 GB+ de VRAM + 64 GB de RAM (offload automático VRAM + RAM). |

---

## Solução de Problemas

- **Aviso de site bloqueado no Claude Desktop (`Hosts de saída permitidos`):** em **Configuração**, pesquise por **`Hosts`** na barra superior esquerda e libere os domínios necessários em **Recursos**.
- **Respostas lentas em modelos locais grandes:** modelos maiores que a VRAM usam a RAM do sistema. Para máxima velocidade, use modelos que caibam na VRAM (ex.: 8B–14B em GPU de 12 GB) ou aponte o slot para uma API externa.
