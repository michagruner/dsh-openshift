#!/usr/bin/env node
'use strict';

// Render only references and public endpoint/model metadata. The API key stays
// in the container environment and is resolved per request by DSH credentials.
const fs = require('node:fs');

function required(name) {
  const value = process.env[name];
  if (value === undefined || value.trim() === '') {
    throw new Error(`${name} must be set and non-empty`);
  }
  return value.trim();
}

function positiveInteger(name, fallback) {
  const raw = process.env[name] ?? fallback;
  if (!/^[1-9][0-9]*$/.test(raw)) {
    throw new Error(`${name} must be a positive integer`);
  }
  const value = Number(raw);
  if (!Number.isSafeInteger(value)) {
    throw new Error(`${name} is too large`);
  }
  return value;
}

// Validate the reference's value here as well as in the shell entrypoint, but
// never serialize it: DSH resolves VLLM_API_KEY per request.
required('VLLM_API_KEY');

const baseURL = new URL(required('VLLM_BASE_URL'));
if (baseURL.protocol !== 'http:' && baseURL.protocol !== 'https:') {
  throw new Error('VLLM_BASE_URL must use http:// or https://');
}
if (baseURL.username || baseURL.password || baseURL.search || baseURL.hash) {
  throw new Error('VLLM_BASE_URL must not contain credentials, a query, or a fragment');
}

const model = required('VLLM_MODEL');
const modelName = (process.env.VLLM_MODEL_NAME ?? '').trim() || model;
const contextWindow = positiveInteger('VLLM_CONTEXT_WINDOW', '32768');
const maxTokens = positiveInteger('VLLM_MAX_TOKENS', '8192');
const timeoutMs = positiveInteger('VLLM_TIMEOUT_MS', '600000');
if (maxTokens > contextWindow) {
  throw new Error('VLLM_MAX_TOKENS must not exceed VLLM_CONTEXT_WINDOW');
}
if (timeoutMs > 2_147_483_647) {
  throw new Error('VLLM_TIMEOUT_MS exceeds the Node timer limit');
}

// JSON string literals are valid YAML double-quoted scalars and safely encode
// slashes, colons, quotes, and non-ASCII model names.
const yamlString = value => JSON.stringify(value);
const lines = [
  '# Generated once by laptop-compose/entrypoint.sh.',
  '# Edit this file or use Settings -> Models afterwards; it is not overwritten.',
  '# The key is referenced by name and never written into this file.',
  '- id: llm-pi-ai',
  '  config:',
  '    providers:',
  '      vllm:',
  '        api: openai-completions',
  `        baseURL: ${yamlString(baseURL.toString())}`,
  '        apiKeyEnv: VLLM_API_KEY',
  '        transport: sse',
  `        timeoutMs: ${timeoutMs}`,
  `        streamIdleTimeoutMs: ${timeoutMs}`,
  '        retryPolicy:',
  '          mode: normal',
  '          maxRetries: 2',
  '        compat:',
  '          supportsDeveloperRole: false',
  '          supportsStore: false',
  '          supportsStrictMode: false',
  '          supportsReasoningEffort: false',
  '          supportsUsageInStreaming: true',
  '          maxTokensField: max_tokens',
  '        models:',
  '          - id: ' + yamlString(model),
  '            name: ' + yamlString(modelName),
  `            contextWindow: ${contextWindow}`,
  `            maxTokens: ${maxTokens}`,
  '            reasoningEfforts: false',
  '',
  '# This local example intentionally exposes only the vLLM route. Re-enable',
  '# these inherited rows if you later configure DeepSeek credentials.',
  '- id: llm-deepseek',
  '  disabled: true',
  '- id: llm-deepseek-account',
  '  disabled: true',
  '',
];

fs.writeFileSync(1, lines.join('\n'));
