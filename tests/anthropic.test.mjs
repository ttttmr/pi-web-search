import test from 'node:test';
import assert from 'node:assert/strict';
import { callApiStream } from '../src/api.ts';
import { createMockCtx as mockCtx } from './helpers.mjs';
import { makeResponse } from './fixtures.mjs';

test('Anthropic stream exposes server web search, result URLs, and citation details', async (t) => {
  t.mock.method(globalThis, 'fetch', async (_url, init) => {
    const body = JSON.parse(init.body);
    assert.deepEqual(body.tools[0], { type: 'web_search_20260209', name: 'web_search', max_uses: 10, allowed_callers: ['direct'] });
    assert.equal(body.tool_choice, undefined);
    return makeResponse([
      { data: { type: 'content_block_start', index: 0, content_block: { type: 'server_tool_use', id: 'srv_1', name: 'web_search', input: { query: 'OpenAI docs' } } } },
      { data: { type: 'content_block_start', index: 1, content_block: { type: 'web_search_tool_result', tool_use_id: 'srv_1', content: [{ type: 'web_search_result', title: 'OpenAI docs', url: 'https://platform.openai.com/docs/guides/tools-web-search', page_age: null, encrypted_content: 'x' }] } } },
      { data: { type: 'content_block_start', index: 2, content_block: { type: 'text', text: '' } } },
      { data: { type: 'content_block_delta', index: 2, delta: { type: 'text_delta', text: 'OpenAI docs explain web search.' } } },
      { data: { type: 'content_block_delta', index: 2, delta: { type: 'citations_delta', citation: { type: 'web_search_result_location', cited_text: 'OpenAI docs', title: 'OpenAI docs', url: 'https://platform.openai.com/docs/guides/tools-web-search', encrypted_index: 'abc' } } } },
    ]);
  });

  const result = await callApiStream(mockCtx(), {
    id: 'claude-test',
    provider: 'proxy-provider',
    api: 'anthropic-messages',
    baseUrl: 'https://example.test/anthropic',
    maxTokens: 4096,
    headers: {},
  }, { contents: [{ parts: [{ text: 'Search OpenAI docs' }] }] });

  assert.equal(result.providerKind, 'anthropic');
  assert.equal(result.nativeSearchUsed, true);
  assert.deepEqual(result.nativeSearchEvents, [
    'anthropic.content_block_start.server_tool_use.web_search',
    'anthropic.content_block_start.web_search_tool_result',
  ]);
  assert.deepEqual(result.searchQueries, ['OpenAI docs']);
  assert.equal(result.nativeSearchCalls[0].id, 'srv_1');
  assert.equal(result.searchResults.some((item) => item.url === 'https://platform.openai.com/docs/guides/tools-web-search'), true);
  assert.equal(result.citations.some((item) => item.citedText === 'OpenAI docs'), true);
  assert.equal(result.sources[0].url, 'https://platform.openai.com/docs/guides/tools-web-search');
});

test('Anthropic stream falls back to env API key when resolved auth has no credential', async (t) => {
  const previousAnthropicApiKey = process.env.ANTHROPIC_API_KEY;
  process.env.ANTHROPIC_API_KEY = 'env-fallback-key';
  t.mock.method(globalThis, 'fetch', async (_url, init) => {
    assert.equal(init.headers['x-api-key'], 'env-fallback-key');
    return makeResponse([
      { data: { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'Fallback auth accepted' } } },
    ]);
  });

  try {
    const result = await callApiStream(mockCtx(undefined), {
      id: 'claude-test',
      provider: 'anthropic',
      api: 'anthropic-messages',
      baseUrl: 'https://example.test/anthropic',
      maxTokens: 4096,
      headers: {},
    }, { contents: [{ parts: [{ text: 'Search with fallback auth' }] }] });

    assert.equal(result.text, 'Fallback auth accepted');
  } finally {
    if (previousAnthropicApiKey === undefined) delete process.env.ANTHROPIC_API_KEY;
    else process.env.ANTHROPIC_API_KEY = previousAnthropicApiKey;
  }
});

test('Anthropic stream does not replace existing auth headers with env API key fallback', async (t) => {
  const previousAnthropicApiKey = process.env.ANTHROPIC_API_KEY;
  process.env.ANTHROPIC_API_KEY = 'env-fallback-key';
  t.mock.method(globalThis, 'fetch', async (_url, init) => {
    assert.equal(init.headers['x-api-key'], 'header-key');
    return makeResponse([
      { data: { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'Header auth accepted' } } },
    ]);
  });

  try {
    const result = await callApiStream(mockCtx(undefined, undefined, { 'x-api-key': 'header-key' }), {
      id: 'claude-test',
      provider: 'anthropic',
      api: 'anthropic-messages',
      baseUrl: 'https://example.test/anthropic',
      maxTokens: 4096,
      headers: {},
    }, { contents: [{ parts: [{ text: 'Search with header auth' }] }] });

    assert.equal(result.text, 'Header auth accepted');
  } finally {
    if (previousAnthropicApiKey === undefined) delete process.env.ANTHROPIC_API_KEY;
    else process.env.ANTHROPIC_API_KEY = previousAnthropicApiKey;
  }
});

test('Anthropic stream sends the Claude Code system prompt for OAuth credentials', async (t) => {
  t.mock.method(globalThis, 'fetch', async (_url, init) => {
    const body = JSON.parse(init.body);
    assert.equal(init.headers.Authorization, 'Bearer sk-ant-oat01-test');
    // Anthropic rejects OAuth requests from a claude-cli older than 2.1.280
    // ("Claude Code 2.1.251 does not support this model"), so the default UA
    // has to keep up with that floor.
    const [, cliVersion] = /^claude-cli\/(\d+\.\d+\.\d+)$/.exec(init.headers['user-agent']) ?? [];
    assert.ok(cliVersion, `expected a claude-cli user-agent, got ${init.headers['user-agent']}`);
    const [major, minor, patch] = cliVersion.split('.').map(Number);
    const floor = [2, 1, 280];
    const meetsFloor = major !== floor[0] ? major > floor[0] : minor !== floor[1] ? minor > floor[1] : patch >= floor[2];
    assert.ok(meetsFloor, `claude-cli/${cliVersion} is below the 2.1.280 floor`);
    assert.deepEqual(body.system, [
      { type: 'text', text: "You are Claude Code, Anthropic's official CLI for Claude." },
    ]);
    return makeResponse([
      { data: { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'OAuth accepted' } } },
    ]);
  });

  const result = await callApiStream(mockCtx('sk-ant-oat01-test'), {
    id: 'claude-test',
    provider: 'anthropic',
    api: 'anthropic-messages',
    baseUrl: 'https://example.test/anthropic',
    maxTokens: 4096,
    headers: {},
  }, { contents: [{ parts: [{ text: 'Search with OAuth auth' }] }] });

  assert.equal(result.text, 'OAuth accepted');
});

test('Anthropic stream omits the system prompt for API key credentials', async (t) => {
  t.mock.method(globalThis, 'fetch', async (_url, init) => {
    const body = JSON.parse(init.body);
    assert.equal(init.headers['x-api-key'], 'sk-ant-api03-test');
    assert.equal(body.system, undefined);
    return makeResponse([
      { data: { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'API key accepted' } } },
    ]);
  });

  const result = await callApiStream(mockCtx('sk-ant-api03-test'), {
    id: 'claude-test',
    provider: 'anthropic',
    api: 'anthropic-messages',
    baseUrl: 'https://example.test/anthropic',
    maxTokens: 4096,
    headers: {},
  }, { contents: [{ parts: [{ text: 'Search with API key auth' }] }] });

  assert.equal(result.text, 'API key accepted');
});

test('Anthropic stream honours a registry-provided base URL override', async (t) => {
  let requestedUrl;
  t.mock.method(globalThis, 'fetch', async (url) => {
    requestedUrl = url;
    return makeResponse([
      { data: { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'ok' } } },
    ]);
  });

  await callApiStream(mockCtx('sk-ant-api03-test', undefined, undefined, 'https://proxy.test/anthropic'), {
    id: 'claude-test',
    provider: 'anthropic',
    api: 'anthropic-messages',
    baseUrl: 'https://example.test/anthropic',
    maxTokens: 4096,
    headers: {},
  }, { contents: [{ parts: [{ text: 'Search' }] }] });

  assert.equal(requestedUrl, 'https://proxy.test/anthropic/v1/messages');
});

const anthropicModel = {
  id: 'claude-test',
  provider: 'proxy-provider',
  api: 'anthropic-messages',
  baseUrl: 'https://example.test/anthropic',
  maxTokens: 4096,
  headers: {},
};

test('url_context reads pages with Anthropic web_fetch and reports retrieved and failed URLs', async (t) => {
  const { urlContext } = await import('../src/url_context.ts');
  t.mock.method(globalThis, 'fetch', async (_url, init) => {
    const body = JSON.parse(init.body);
    // Page reading only: no search tool, fetch restricted to direct callers.
    assert.deepEqual(body.tools, [{ type: 'web_fetch_20260209', name: 'web_fetch', max_uses: 20, allowed_callers: ['direct'] }]);
    assert.match(body.messages[0].content, /https:\/\/example\.com/);
    return makeResponse([
      { data: { type: 'content_block_start', index: 0, content_block: { type: 'server_tool_use', id: 'srv_1', name: 'web_fetch', input: { url: 'https://example.com' } } } },
      { data: { type: 'content_block_start', index: 1, content_block: { type: 'web_fetch_tool_result', tool_use_id: 'srv_1', content: { type: 'web_fetch_result', url: 'https://example.com', retrieved_at: '2026-12-30T00:00:00Z', content: { type: 'document', title: 'Example Domain', source: { type: 'text', media_type: 'text/plain', data: 'This domain is for use in documentation examples.' } } } } } },
      { data: { type: 'content_block_start', index: 2, content_block: { type: 'server_tool_use', id: 'srv_2', name: 'web_fetch', input: { url: 'https://blocked.example' } } } },
      { data: { type: 'content_block_start', index: 3, content_block: { type: 'web_fetch_tool_result', tool_use_id: 'srv_2', content: { type: 'web_fetch_tool_error', error_code: 'url_not_accessible' } } } },
      { data: { type: 'content_block_start', index: 4, content_block: { type: 'text', text: '' } } },
      { data: { type: 'content_block_delta', index: 4, delta: { type: 'text_delta', text: 'The page is a documentation example.' } } },
    ]);
  });

  const result = await urlContext(
    'tool-1',
    { query: 'What is this page for?', urls: ['https://example.com', 'https://blocked.example'] },
    new AbortController().signal,
    undefined,
    mockCtx('test-key', anthropicModel),
  );

  const text = result.content[0].text;
  assert.match(text, /documentation example/);
  assert.match(text, /https:\/\/example\.com/);
  assert.match(text, /blocked\.example/);
  assert.match(text, /url_not_accessible/);
  assert.doesNotMatch(text, /No verified URL context metadata/);
  assert.equal(result.details.providerKind, 'anthropic');
});

test('web_search adds Anthropic web_fetch only when extra URLs are passed', async (t) => {
  const seen = [];
  t.mock.method(globalThis, 'fetch', async (_url, init) => {
    seen.push(JSON.parse(init.body).tools.map((tool) => tool.name));
    return makeResponse([
      { data: { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'ok' } } },
    ]);
  });

  await callApiStream(mockCtx(), anthropicModel, { contents: [{ parts: [{ text: 'Search only' }] }] });
  await callApiStream(mockCtx(), anthropicModel, { contents: [{ parts: [{ text: 'Search and read' }] }] }, undefined, undefined, undefined, ['https://example.com']);

  assert.deepEqual(seen, [['web_search'], ['web_search', 'web_fetch']]);
});
