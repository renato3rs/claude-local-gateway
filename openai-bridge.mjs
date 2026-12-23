/**
 * Bridges OpenAI /v1/chat/completions and OpenAI Responses API (/v1/responses, used by Codex CLI)
 * to our hybrid local/external upstream router.
 */

export function responsesToChatPayload(body, modelId) {
  const messages = [];
  if (body.instructions) {
    messages.push({ role: 'system', content: String(body.instructions) });
  }

  const input = body.input;
  if (typeof input === 'string') {
    messages.push({ role: 'user', content: input });
  } else if (Array.isArray(input)) {
    for (const item of input) {
      if (!item) continue;
      if (item.type === 'function_call') {
        messages.push({
          role: 'assistant',
          content: null,
          tool_calls: [{
            id: item.call_id || item.id || `call_${Math.random().toString(36).slice(2, 10)}`,
            type: 'function',
            function: {
              name: item.name,
              arguments: typeof item.arguments === 'string' ? item.arguments : JSON.stringify(item.arguments ?? {}),
            },
          }],
        });
      } else if (item.type === 'function_call_output') {
        messages.push({
          role: 'tool',
          tool_call_id: item.call_id,
          content: typeof item.output === 'string' ? item.output : JSON.stringify(item.output ?? ''),
        });
      } else if (item.role) {
        let content = '';
        if (typeof item.content === 'string') {
          content = item.content;
        } else if (Array.isArray(item.content)) {
          content = item.content
            .map((p) => (typeof p === 'string' ? p : (p.text || p.input_text || '')))
            .filter(Boolean)
            .join('\n');
        }
        messages.push({ role: item.role === 'developer' ? 'system' : item.role, content });
      }
    }
  }

  const payload = {
    model: modelId,
    messages: messages.length ? messages : [{ role: 'user', content: '' }],
    stream: Boolean(body.stream),
  };
  if (body.max_output_tokens) payload.max_tokens = body.max_output_tokens;
  if (body.temperature !== undefined) payload.temperature = body.temperature;
  if (body.top_p !== undefined) payload.top_p = body.top_p;

  if (Array.isArray(body.tools) && body.tools.length > 0) {
    const fnTools = body.tools
      .filter((t) => t.type === 'function')
      .map((t) => ({
        type: 'function',
        function: {
          name: t.name || t.function?.name,
          description: t.description || t.function?.description || '',
          parameters: t.parameters || t.function?.parameters || { type: 'object', properties: {} },
        },
      }));
    if (fnTools.length > 0) payload.tools = fnTools;
  }
  if (body.tool_choice !== undefined) payload.tool_choice = body.tool_choice;
  if (payload.stream) payload.stream_options = { include_usage: true };
  return payload;
}

export function chatToResponsesObject(data, requestedModel) {
  const choice = data.choices?.[0] || {};
  const msg = choice.message || {};
  const output = [];

  if (msg.content) {
    output.push({
      id: `msg_${Math.random().toString(36).slice(2, 12)}`,
      type: 'message',
      status: 'completed',
      role: 'assistant',
      content: [{ type: 'output_text', text: msg.content, annotations: [] }],
    });
  }
  if (Array.isArray(msg.tool_calls)) {
    for (const tc of msg.tool_calls) {
      output.push({
        id: `fc_${Math.random().toString(36).slice(2, 12)}`,
        type: 'function_call',
        status: 'completed',
        call_id: tc.id || `call_${Math.random().toString(36).slice(2, 10)}`,
        name: tc.function?.name || 'tool',
        arguments: tc.function?.arguments || '{}',
      });
    }
  }
  if (output.length === 0) {
    output.push({
      id: `msg_${Math.random().toString(36).slice(2, 12)}`,
      type: 'message',
      status: 'completed',
      role: 'assistant',
      content: [{ type: 'output_text', text: '', annotations: [] }],
    });
  }

  const inTok = data.usage?.prompt_tokens ?? 0;
  const outTok = data.usage?.completion_tokens ?? 0;
  return {
    id: `resp_${Math.random().toString(36).slice(2, 14)}`,
    object: 'response',
    created_at: Math.floor(Date.now() / 1000),
    status: 'completed',
    model: requestedModel,
    output,
    usage: {
      input_tokens: inTok,
      output_tokens: outTok,
      total_tokens: inTok + outTok,
    },
  };
}

export async function pipeOpenAIStreamPassthrough(upstreamRes, res) {
  res.writeHead(200, {
    'Content-Type': 'text/event-stream; charset=utf-8',
    'Cache-Control': 'no-cache, no-transform',
    Connection: 'keep-alive',
  });
  const reader = upstreamRes.body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  let inputTokens = 0;
  let outputTokens = 0;

  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    const textChunk = decoder.decode(value, { stream: true });
    res.write(textChunk);
    buffer += textChunk;
    let idx;
    while ((idx = buffer.indexOf('\n')) !== -1) {
      const line = buffer.slice(0, idx).trim();
      buffer = buffer.slice(idx + 1);
      if (!line.startsWith('data:')) continue;
      const raw = line.slice(5).trim();
      if (raw === '[DONE]') continue;
      try {
        const parsed = JSON.parse(raw);
        if (parsed.usage?.prompt_tokens) inputTokens = parsed.usage.prompt_tokens;
        if (parsed.usage?.completion_tokens) outputTokens = parsed.usage.completion_tokens;
      } catch {
        // ignore
      }
    }
  }
  res.end();
  return { inputTokens, outputTokens };
}

export async function pipeOpenAIStreamToResponses(upstreamRes, res, requestedModel) {
  res.writeHead(200, {
    'Content-Type': 'text/event-stream; charset=utf-8',
    'Cache-Control': 'no-cache, no-transform',
    Connection: 'keep-alive',
  });

  const sendEvent = (event, data) => {
    res.write(`event: ${event}\ndata: ${JSON.stringify({ type: event, ...data })}\n\n`);
  };

  const respId = `resp_${Math.random().toString(36).slice(2, 14)}`;
  const msgItemId = `msg_${Math.random().toString(36).slice(2, 12)}`;
  sendEvent('response.created', {
    response: { id: respId, object: 'response', status: 'in_progress', model: requestedModel, output: [] },
  });

  let textItemStarted = false;
  let fullText = '';
  let inputTokens = 0;
  let outputTokens = 0;
  const outputItems = [];
  const toolCalls = new Map();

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
      if (chunk.usage?.prompt_tokens) inputTokens = chunk.usage.prompt_tokens;
      if (chunk.usage?.completion_tokens) outputTokens = chunk.usage.completion_tokens;

      const delta = chunk.choices?.[0]?.delta;
      if (!delta) continue;

      if (delta.content) {
        if (!textItemStarted) {
          textItemStarted = true;
          sendEvent('response.output_item.added', {
            output_index: outputItems.length,
            item: { id: msgItemId, type: 'message', status: 'in_progress', role: 'assistant', content: [] },
          });
          sendEvent('response.content_part.added', {
            item_id: msgItemId,
            output_index: outputItems.length,
            content_index: 0,
            part: { type: 'output_text', text: '', annotations: [] },
          });
        }
        fullText += delta.content;
        sendEvent('response.output_text.delta', {
          item_id: msgItemId,
          output_index: outputItems.length,
          content_index: 0,
          delta: delta.content,
        });
      }

      if (Array.isArray(delta.tool_calls)) {
        for (const tc of delta.tool_calls) {
          const tcIdx = tc.index ?? 0;
          if (!toolCalls.has(tcIdx)) {
            const fcId = `fc_${Math.random().toString(36).slice(2, 12)}`;
            const entry = {
              outputIndex: outputItems.length + (textItemStarted ? 1 : 0) + toolCalls.size,
              id: fcId,
              call_id: tc.id || `call_${Math.random().toString(36).slice(2, 10)}`,
              name: tc.function?.name || 'tool',
              arguments: '',
            };
            toolCalls.set(tcIdx, entry);
            sendEvent('response.output_item.added', {
              output_index: entry.outputIndex,
              item: { id: fcId, type: 'function_call', status: 'in_progress', call_id: entry.call_id, name: entry.name, arguments: '' },
            });
          }
          const entry = toolCalls.get(tcIdx);
          if (tc.function?.arguments) {
            entry.arguments += tc.function.arguments;
            sendEvent('response.function_call_arguments.delta', {
              item_id: entry.id,
              output_index: entry.outputIndex,
              delta: tc.function.arguments,
            });
          }
        }
      }
    }
  }

  if (textItemStarted) {
    sendEvent('response.output_text.done', { item_id: msgItemId, output_index: 0, content_index: 0, text: fullText });
    const part = { type: 'output_text', text: fullText, annotations: [] };
    sendEvent('response.content_part.done', { item_id: msgItemId, output_index: 0, content_index: 0, part });
    const msgItem = { id: msgItemId, type: 'message', status: 'completed', role: 'assistant', content: [part] };
    sendEvent('response.output_item.done', { output_index: 0, item: msgItem });
    outputItems.push(msgItem);
  }

  for (const entry of toolCalls.values()) {
    sendEvent('response.function_call_arguments.done', { item_id: entry.id, output_index: entry.outputIndex, arguments: entry.arguments });
    const fcItem = { id: entry.id, type: 'function_call', status: 'completed', call_id: entry.call_id, name: entry.name, arguments: entry.arguments };
    sendEvent('response.output_item.done', { output_index: entry.outputIndex, item: fcItem });
    outputItems.push(fcItem);
  }

  sendEvent('response.completed', {
    response: {
      id: respId,
      object: 'response',
      status: 'completed',
      model: requestedModel,
      output: outputItems,
      usage: { input_tokens: inputTokens, output_tokens: outputTokens, total_tokens: inputTokens + outputTokens },
    },
  });
  res.end();
  return { inputTokens, outputTokens };
}
