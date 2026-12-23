/**
 * Translates Anthropic Messages API requests/responses to OpenAI Chat Completions
 * (served by llama-server) and converts streaming/non-streaming responses back.
 */

function normSlot(v) {
  if (!v) return { provider: 'local', model: '' };
  if (typeof v === 'string') return { provider: 'local', model: v };
  return { provider: v.provider || 'local', model: v.model || '' };
}

export function resolveSlot(requestedModel, slots) {
  const m = (requestedModel || '').toLowerCase();
  if (m.includes('opus') || m.includes('o3') || m.includes('o1') || m.includes('gpt-5.4')) {
    return { slot: 'opus', ...normSlot(slots.opus) };
  }
  if (m.includes('haiku') || m.includes('mini') || m.includes('nano') || m.includes('fast')) {
    return { slot: 'haiku', ...normSlot(slots.haiku) };
  }
  if (m.includes('sonnet') || m.includes('codex') || m.includes('gpt-4') || m.includes('gpt-5')) {
    return { slot: 'sonnet', ...normSlot(slots.sonnet) };
  }
  const fallback = normSlot(slots.sonnet) || normSlot(slots.opus) || normSlot(slots.haiku);
  return { slot: 'sonnet', ...fallback };
}

function extractTextContent(content) {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content
    .filter((b) => b && b.type === 'text' && typeof b.text === 'string')
    .map((b) => b.text)
    .join('\n');
}

function convertMessages(system, messages) {
  const out = [];
  if (system) {
    const sysText = typeof system === 'string' ? system : extractTextContent(system);
    if (sysText) out.push({ role: 'system', content: sysText });
  }

  for (const msg of messages || []) {
    if (typeof msg.content === 'string') {
      out.push({ role: msg.role, content: msg.content });
      continue;
    }
    if (!Array.isArray(msg.content)) continue;

    if (msg.role === 'assistant') {
      const textParts = [];
      const toolCalls = [];
      for (const block of msg.content) {
        if (block.type === 'text' && block.text) {
          textParts.push(block.text);
        } else if (block.type === 'tool_use') {
          toolCalls.push({
            id: block.id || `call_${Math.random().toString(36).slice(2, 10)}`,
            type: 'function',
            function: {
              name: block.name,
              arguments: JSON.stringify(block.input ?? {}),
            },
          });
        }
      }
      const entry = { role: 'assistant', content: textParts.join('\n') || (toolCalls.length ? null : '') };
      if (toolCalls.length > 0) entry.tool_calls = toolCalls;
      out.push(entry);
    } else if (msg.role === 'user') {
      const userParts = [];
      for (const block of msg.content) {
        if (block.type === 'tool_result') {
          if (userParts.length > 0) {
            out.push({ role: 'user', content: userParts.length === 1 && userParts[0].type === 'text' ? userParts[0].text : [...userParts] });
            userParts.length = 0;
          }
          const resultText = typeof block.content === 'string'
            ? block.content
            : extractTextContent(block.content);
          out.push({
            role: 'tool',
            tool_call_id: block.tool_use_id,
            content: resultText || '',
          });
        } else if (block.type === 'text') {
          userParts.push({ type: 'text', text: block.text || '' });
        } else if (block.type === 'image' && block.source?.type === 'base64') {
          userParts.push({
            type: 'image_url',
            image_url: { url: `data:${block.source.media_type};base64,${block.source.data}` },
          });
        }
      }
      if (userParts.length > 0) {
        out.push({
          role: 'user',
          content: userParts.length === 1 && userParts[0].type === 'text' ? userParts[0].text : userParts,
        });
      }
    }
  }
  return out;
}

function convertTools(tools, toolChoice) {
  if (!Array.isArray(tools) || tools.length === 0) return {};
  const mappedTools = tools.map((t) => ({
    type: 'function',
    function: {
      name: t.name,
      description: t.description || '',
      parameters: t.input_schema || { type: 'object', properties: {} },
    },
  }));
  let mappedChoice;
  if (toolChoice) {
    if (toolChoice.type === 'auto') mappedChoice = 'auto';
    else if (toolChoice.type === 'any') mappedChoice = 'required';
    else if (toolChoice.type === 'none') mappedChoice = 'none';
    else if (toolChoice.type === 'tool' && toolChoice.name) {
      mappedChoice = { type: 'function', function: { name: toolChoice.name } };
    }
  }
  return { tools: mappedTools, ...(mappedChoice !== undefined ? { tool_choice: mappedChoice } : {}) };
}

export function anthropicToOpenAI(body, modelId) {
  const payload = {
    model: modelId,
    messages: convertMessages(body.system, body.messages),
    stream: Boolean(body.stream),
  };
  if (body.max_tokens) payload.max_tokens = body.max_tokens;
  if (body.temperature !== undefined) payload.temperature = body.temperature;
  if (body.top_p !== undefined) payload.top_p = body.top_p;
  if (Array.isArray(body.stop_sequences) && body.stop_sequences.length > 0) {
    payload.stop = body.stop_sequences;
  }
  Object.assign(payload, convertTools(body.tools, body.tool_choice));
  if (payload.stream) {
    payload.stream_options = { include_usage: true };
  }
  return payload;
}

function mapStopReason(finishReason) {
  if (finishReason === 'tool_calls' || finishReason === 'function_call') return 'tool_use';
  if (finishReason === 'length') return 'max_tokens';
  if (finishReason === 'stop') return 'end_turn';
  return 'end_turn';
}

export function openAIToAnthropicResponse(data, requestedModel) {
  const choice = data.choices?.[0] || {};
  const msg = choice.message || {};
  const content = [];

  if (msg.reasoning_content) {
    content.push({ type: 'thinking', thinking: msg.reasoning_content });
  }
  if (msg.content) {
    content.push({ type: 'text', text: msg.content });
  }
  if (Array.isArray(msg.tool_calls)) {
    for (const tc of msg.tool_calls) {
      let parsedInput = {};
      try {
        parsedInput = tc.function?.arguments ? JSON.parse(tc.function.arguments) : {};
      } catch {
        parsedInput = { raw: tc.function?.arguments || '' };
      }
      content.push({
        type: 'tool_use',
        id: tc.id || `toolu_${Math.random().toString(36).slice(2, 10)}`,
        name: tc.function?.name || 'unknown',
        input: parsedInput,
      });
    }
  }
  if (content.length === 0) content.push({ type: 'text', text: '' });

  return {
    id: data.id || `msg_${Math.random().toString(36).slice(2, 14)}`,
    type: 'message',
    role: 'assistant',
    model: requestedModel,
    content,
    stop_reason: mapStopReason(choice.finish_reason),
    stop_sequence: null,
    usage: {
      input_tokens: data.usage?.prompt_tokens ?? 0,
      output_tokens: data.usage?.completion_tokens ?? 0,
    },
  };
}

export async function pipeOpenAIStreamToAnthropic(upstreamRes, res, requestedModel) {
  res.writeHead(200, {
    'Content-Type': 'text/event-stream; charset=utf-8',
    'Cache-Control': 'no-cache, no-transform',
    Connection: 'keep-alive',
  });

  const sendEvent = (event, data) => {
    res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
  };

  const msgId = `msg_${Math.random().toString(36).slice(2, 14)}`;
  sendEvent('message_start', {
    type: 'message_start',
    message: {
      id: msgId,
      type: 'message',
      role: 'assistant',
      model: requestedModel,
      content: [],
      stop_reason: null,
      stop_sequence: null,
      usage: { input_tokens: 0, output_tokens: 0 },
    },
  });

  let blockIndex = -1;
  let activeBlockType = null; // 'thinking' | 'text' | 'tool_use'
  const toolBlocks = new Map(); // openAI tool index -> { blockIndex }
  let stopReason = 'end_turn';
  let inputTokens = 0;
  let outputTokens = 0;

  const closeActiveBlock = () => {
    if (activeBlockType !== null && blockIndex >= 0) {
      sendEvent('content_block_stop', { type: 'content_block_stop', index: blockIndex });
      activeBlockType = null;
    }
  };

  const reader = upstreamRes.body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';

  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    buffer += decoder.decode(value, { stream: true });

    let idx;
    while ((idx = buffer.indexOf('\n')) !== -1) {
      const line = buffer.slice(0, idx).trim();
      buffer = buffer.slice(idx + 1);
      if (!line.startsWith('data:')) continue;
      const raw = line.slice(5).trim();
      if (raw === '[DONE]') continue;

      let chunk;
      try {
        chunk = JSON.parse(raw);
      } catch {
        continue;
      }

      if (chunk.usage?.prompt_tokens) {
        inputTokens = chunk.usage.prompt_tokens;
      }
      if (chunk.usage?.completion_tokens) {
        outputTokens = chunk.usage.completion_tokens;
      }

      const choice = chunk.choices?.[0];
      if (!choice) continue;
      if (choice.finish_reason) {
        stopReason = mapStopReason(choice.finish_reason);
      }

      const delta = choice.delta || {};
      if (delta.reasoning_content) {
        if (activeBlockType !== 'thinking') {
          closeActiveBlock();
          blockIndex += 1;
          activeBlockType = 'thinking';
          sendEvent('content_block_start', {
            type: 'content_block_start',
            index: blockIndex,
            content_block: { type: 'thinking', thinking: '' },
          });
        }
        sendEvent('content_block_delta', {
          type: 'content_block_delta',
          index: blockIndex,
          delta: { type: 'thinking_delta', thinking: delta.reasoning_content },
        });
      }

      if (delta.content) {
        if (activeBlockType !== 'text') {
          closeActiveBlock();
          blockIndex += 1;
          activeBlockType = 'text';
          sendEvent('content_block_start', {
            type: 'content_block_start',
            index: blockIndex,
            content_block: { type: 'text', text: '' },
          });
        }
        sendEvent('content_block_delta', {
          type: 'content_block_delta',
          index: blockIndex,
          delta: { type: 'text_delta', text: delta.content },
        });
      }

      if (Array.isArray(delta.tool_calls)) {
        for (const tc of delta.tool_calls) {
          const tcIdx = tc.index ?? 0;
          if (!toolBlocks.has(tcIdx)) {
            closeActiveBlock();
            blockIndex += 1;
            activeBlockType = 'tool_use';
            toolBlocks.set(tcIdx, { blockIndex });
            sendEvent('content_block_start', {
              type: 'content_block_start',
              index: blockIndex,
              content_block: {
                type: 'tool_use',
                id: tc.id || `toolu_${Math.random().toString(36).slice(2, 10)}`,
                name: tc.function?.name || 'tool',
                input: {},
              },
            });
          }
          const tb = toolBlocks.get(tcIdx);
          if (tc.function?.arguments) {
            sendEvent('content_block_delta', {
              type: 'content_block_delta',
              index: tb.blockIndex,
              delta: { type: 'input_json_delta', partial_json: tc.function.arguments },
            });
          }
        }
      }
    }
  }

  closeActiveBlock();
  sendEvent('message_delta', {
    type: 'message_delta',
    delta: { stop_reason: stopReason, stop_sequence: null },
    usage: { output_tokens: outputTokens },
  });
  sendEvent('message_stop', { type: 'message_stop' });
  res.end();
  return { inputTokens, outputTokens };
}
