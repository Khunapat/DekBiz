import Anthropic from '@anthropic-ai/sdk';
import { withRetry } from './errors.js';

/**
 * Claude provider. Same interface as GeminiProvider:
 * complete({ system, messages, tools, runTool }) -> { text }
 */
export class AnthropicProvider {
  constructor({ apiKey, model = 'claude-opus-5', effort = 'low', usage = null }) {
    if (!apiKey) throw new Error('ANTHROPIC_API_KEY is required');
    this.client = new Anthropic({ apiKey });
    this.usage = usage;
    this.models = [model];
    this.model = model;
    this.effort = effort;
    this.label = `Claude ${model}`;
  }

  /** Run one API call and count it. */
  async tracked(fn) {
    try {
      const resp = await fn();
      this.usage?.record(this.model).catch(() => {});
      return resp;
    } catch (err) {
      this.usage?.record(this.model, err).catch(() => {});
      throw err;
    }
  }

  async complete({ system, messages, tools, runTool, maxIters = 6 }) {
    const history = messages.map((m) => ({ role: m.role, content: m.text }));

    for (let i = 0; i < maxIters; i++) {
      const response = await this.tracked(() => withRetry(() => this.client.beta.messages.create({
        model: this.model,
        max_tokens: 2048,
        betas: ['server-side-fallback-2026-07-01'],
        fallbacks: 'default',
        output_config: { effort: this.effort },
        system: [{ type: 'text', text: system, cache_control: { type: 'ephemeral' } }],
        tools,
        messages: history,
      })));

      if (response.stop_reason === 'refusal') return { text: "Sorry, I can't answer that one." };

      const textBlocks = response.content.filter((b) => b.type === 'text').map((b) => b.text.trim()).filter(Boolean);
      const toolUses = response.content.filter((b) => b.type === 'tool_use');
      if (toolUses.length === 0 || response.stop_reason === 'end_turn') return { text: textBlocks.join('\n') };

      history.push({ role: 'assistant', content: response.content });
      const results = [];
      for (const tu of toolUses) {
        let result;
        try {
          result = await runTool(tu.name, tu.input);
        } catch (err) {
          result = { error: String(err?.message || err) };
        }
        results.push({ type: 'tool_result', tool_use_id: tu.id, content: JSON.stringify(result) });
      }
      history.push({ role: 'user', content: results });
    }
    return { text: '' };
  }
}

/**
 * Structured extraction: returns an object matching `schema`.
 * Images / PDFs arrive as base64 inlineData parts (same shape as Gemini).
 */
AnthropicProvider.prototype.extract = async function extract({ system, parts, schema }) {
  const content = parts.map((p) => {
    if (p.inlineData) {
      const isPdf = p.inlineData.mimeType === 'application/pdf';
      return {
        type: isPdf ? 'document' : 'image',
        source: { type: 'base64', media_type: p.inlineData.mimeType, data: p.inlineData.data },
      };
    }
    return { type: 'text', text: p.text };
  });
  content.push({ type: 'text', text: 'Record the result by calling the record tool exactly once.' });

  const response = await this.tracked(() => withRetry(() => this.client.beta.messages.create({
    model: this.model,
    max_tokens: 2048,
    betas: ['server-side-fallback-2026-07-01'],
    fallbacks: 'default',
    output_config: { effort: 'low' },
    system,
    tools: [{ name: 'record', description: 'Record the extracted fields.', input_schema: schema, strict: true }],
    messages: [{ role: 'user', content }],
  })));
  const call = response.content.find((b) => b.type === 'tool_use' && b.name === 'record');
  if (!call) throw new Error('model did not return structured output');
  return call.input;
};
