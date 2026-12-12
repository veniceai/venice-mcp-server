import { describe, it, before, after } from 'node:test'
import assert from 'node:assert/strict'
import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process'
import path from 'node:path'
import { startMockVenice, type MockVeniceServer } from './helpers/mock-venice-server.js'

const REPO_ROOT = path.resolve(new URL('..', import.meta.url).pathname)

/**
 * Wraps a child process speaking JSON-RPC over stdio.
 */
class StdioRpcClient {
  private buf = ''
  private nextId = 1
  private pending = new Map<number, (msg: unknown) => void>()
  constructor(private child: ChildProcessWithoutNullStreams) {
    child.stdout.setEncoding('utf8')
    child.stdout.on('data', (chunk: string) => {
      this.buf += chunk
      let nl: number
      // Each JSON-RPC message is delimited by \n in our SDK output.
      while ((nl = this.buf.indexOf('\n')) >= 0) {
        const line = this.buf.slice(0, nl).trim()
        this.buf = this.buf.slice(nl + 1)
        if (!line) continue
        try {
          const msg = JSON.parse(line) as { id?: number }
          if (msg.id !== undefined && this.pending.has(msg.id)) {
            const resolve = this.pending.get(msg.id)!
            this.pending.delete(msg.id)
            resolve(msg)
          }
        } catch {
          // ignore non-JSON output (e.g. log lines on stderr)
        }
      }
    })
    child.stderr.on('data', () => {
      // discard
    })
  }

  async request(method: string, params?: unknown): Promise<unknown> {
    const id = this.nextId++
    const msg = { jsonrpc: '2.0', id, method, params: params ?? {} }
    return new Promise((resolve, reject) => {
      const timeout = setTimeout(() => {
        this.pending.delete(id)
        reject(new Error(`RPC timeout: ${method}`))
      }, 5000)
      this.pending.set(id, (m) => {
        clearTimeout(timeout)
        resolve(m)
      })
      this.child.stdin.write(JSON.stringify(msg) + '\n')
    })
  }

  notify(method: string, params?: unknown): void {
    const msg = { jsonrpc: '2.0', method, params: params ?? {} }
    this.child.stdin.write(JSON.stringify(msg) + '\n')
  }

  close(): void {
    this.child.stdin.end()
    this.child.kill('SIGTERM')
  }
}

interface RpcResult {
  jsonrpc: string
  id: number
  result?: unknown
  error?: { code: number; message: string }
}

const billingRows = Array.from({ length: 23 }, (_, i) => ({
  timestamp: '2026-08-01T00:00:00.000Z',
  amount: -0.01,
  sku: `model-${i}`,
  notes: 'Detailed usage note. '.repeat(60),
}))

const billingCsv = (rows: typeof billingRows) =>
  `timestamp,amount,sku,notes\r\n${rows.map((r) => `${r.timestamp},${r.amount},${r.sku},"line one\n${r.notes}"`).join('\r\n')}`

const textModelCatalog = {
  data: [
    { id: 'deepseek-v4-1-flash-1017', type: 'text' },
    {
      id: 'e2ee-qwen3-5-122b-a10b',
      type: 'text',
      model_spec: { capabilities: { supportsE2EE: true, supportsTeeAttestation: true } },
    },
  ],
}

describe('integration — JSON-RPC over stdio with mock Venice', () => {
  let venice: MockVeniceServer
  let mcp: ChildProcessWithoutNullStreams
  let rpc: StdioRpcClient

  before(async () => {
    venice = await startMockVenice([
      { match: 'GET /v1/models', reply: textModelCatalog },
      { match: 'GET /v1/models?type=all', reply: textModelCatalog },
      {
        match: 'GET /v1/crypto/rpc/networks',
        reply: ({ headers }) => ({
          networks: ['base-mainnet', 'ethereum-mainnet'],
          receivedAuth: headers.authorization ?? headers['sign-in-with-x'] ?? null,
        }),
      },
      {
        match: 'POST /v1/crypto/rpc/ethereum-mainnet',
        reply: ({ body }) => body,
      },
      {
        match: 'GET /v1/characters/alan-watts',
        reply: { object: 'character', data: { slug: 'alan-watts', name: 'Alan Watts' } },
      },
      {
        match: 'GET /v1/characters/alan-watts/reviews?page=2&pageSize=10',
        reply: { object: 'list', data: [], pagination: { page: 2, pageSize: 10, total: 0, totalPages: 0 } },
      },
      {
        match: 'GET /v1/models?type=tts',
        reply: {
          data: [{
            id: 'tts-mock',
            type: 'tts',
            model_spec: {
              voices: ['mock-voice'],
              supported_formats: ['mp3'],
              default_format: 'mp3',
              voice_cloning: { mode: 'zero_shot' },
            },
          }],
          object: 'list',
          type: 'tts',
        },
      },
      {
        match: 'GET /v1/models/traits',
        reply: { data: { default: 'deepseek-v4-1-flash-1017' }, object: 'list', type: 'text' },
      },
      {
        match: 'GET /v1/models/compatibility_mapping',
        reply: { data: { 'gpt-4o': 'deepseek-v4-1-flash-1017' }, object: 'list', type: 'text' },
      },
      {
        match: 'GET /v1/models?type=image',
        reply: {
          data: [{
            created: 1764086377,
            id: 'flux-2-pro',
            model_spec: {
              pricing: { generation: { usd: 0.03, diem: 0.03 } },
              constraints: {
                promptCharacterLimit: 3000,
                aspectRatios: ['1:1', '16:9'],
              },
              supportsWebSearch: false,
              name: 'Flux 2 Pro',
              privacy: 'anonymized',
            },
            object: 'model',
            owned_by: 'venice.ai',
            type: 'image',
          }],
          object: 'list',
          type: 'image',
        },
      },
      {
        match: 'POST /v1/chat/completions',
        reply: ({ headers, body }) => ({
          choices: [
            {
              message: {
                content:
                  `auth=${headers.authorization ?? 'none'};` +
                  `siwx=${headers['sign-in-with-x'] ?? 'none'};` +
                  `model=${(body as { model?: string }).model};`,
              },
            },
          ],
          usage: { prompt_tokens: 1, completion_tokens: 9 },
        }),
      },
      {
        match: 'POST /v1/image/generate',
        reply: {
          __status: 200,
          __body: { id: 'mock-img-id', images: ['bW9jay1iYXNlNjQ='] },
          __headers: { 'x-venice-enhanced-prompt': 'an%20enhanced%20sunset' },
        },
      },
      {
        match: 'POST /v1/video/retrieve',
        reply: ({ body }) =>
          (body as { queue_id?: string }).queue_id === 'processing'
            ? {
                __status: 200,
                __body: { status: 'PROCESSING', average_execution_time: 60_000, execution_duration: 10_000 },
              }
            : (body as { queue_id?: string }).queue_id === 'json-completed'
              ? {
                  __status: 200,
                  __body: { status: 'COMPLETED', download_url: 'https://stub/v.mp4' },
                }
              : {
                  __status: 200,
                  __body: Buffer.from('integration-mp4'),
                  __headers: { 'content-type': 'video/mp4' },
                },
      },
      {
        match: 'GET /v1/billing/usage-history?currency=USD&pageSize=10',
        reply: {
          data: [{ timestamp: '2026-08-01T00:00:00.000Z', amount: -0.01, currency: 'USD' }],
          nextCursor: 'integration-cursor',
        },
      },
      {
        match: 'GET /v1/billing/usage-history*',
        reply: ({ path, headers }) => {
          const params = new URL(path, 'http://fixture').searchParams
          const csv = headers.accept === 'text/csv'
          if (params.get('cursor') === 'oversized') {
            return {
              __status: 200,
              __body: csv
                ? `notes\n"${'🙂'.repeat(20_000)}"`
                : { data: [{ notes: '🙂'.repeat(20_000) }], nextCursor: 'must-not-escape' },
              __headers: { 'content-type': csv ? 'text/csv' : 'application/json', 'x-next-cursor': 'must-not-escape' },
            }
          }
          const offset = Number(params.get('cursor')?.replace('page_', '') ?? 0)
          const data = billingRows.slice(offset, offset + 10)
          const nextCursor = offset + data.length < billingRows.length ? `page_${offset + data.length}` : null
          return {
            __status: 200,
            __body: csv ? billingCsv(data) : { data, nextCursor },
            __headers: {
              'content-type': csv ? 'text/csv' : 'application/json',
              ...(nextCursor ? { 'x-next-cursor': nextCursor } : {}),
            },
          }
        },
      },
      {
        match: 'POST /v1/audio/retrieve',
        reply: ({ body }) => {
          const queueId = (body as { queue_id?: string }).queue_id
          if (queueId === 'music-processing') {
            return {
              __status: 200,
              __body: {
                status: 'PROCESSING',
                average_execution_time: 60_000,
                execution_duration: 12_000,
              },
            }
          }
          if (queueId === 'music-wav') {
            return {
              __status: 200,
              __body: Buffer.from('integration-wav'),
              __headers: { 'content-type': 'audio/wav' },
            }
          }
          if (queueId === 'music-flac') {
            return {
              __status: 200,
              __body: Buffer.from('integration-flac'),
              __headers: { 'content-type': 'audio/flac' },
            }
          }
          if (queueId === 'music-m4a') {
            return {
              __status: 200,
              __body: Buffer.from('integration-m4a'),
              __headers: { 'content-type': 'audio/mp4' },
            }
          }
          if (queueId === 'music-oversized') {
            return {
              __status: 200,
              __body: Buffer.alloc(129, 1),
              __headers: { 'content-type': 'audio/mpeg' },
            }
          }
          return {
            __status: 200,
            __body: Buffer.from('integration-mp3'),
            __headers: { 'content-type': 'audio/mpeg' },
          }
        },
      },
      {
        match: 'POST /v1/audio/complete',
        reply: ({ body }) => ({
          success: (body as { queue_id?: string }).queue_id !== 'music-cleanup-fails',
        }),
      },
      {
        match: 'GET /v1/tee/attestation*',
        reply: {
          verified: true,
          nonce: 'a'.repeat(64),
          model: 'e2ee-model',
          tee_provider: 'near-ai',
          intel_quote: 'quote',
          signing_key: `04${'1'.repeat(128)}`,
          signing_address: `0x${'2'.repeat(40)}`,
        },
      },
      {
        match: 'GET /v1/tee/signature*',
        reply: { model: 'e2ee-model', request_id: 'chatcmpl-test', signature: '0xsigned' },
      },
      {
        match: 'POST /v1/insufficient',
        reply: {
          __status: 402,
          __body: {
            reason: 'insufficient_balance',
            currentBalanceUsd: 0,
            minimumBalanceUsd: 0.1,
            suggestedTopUpUsd: 10,
            topUpInstructions: {
              step1: 'POST /api/v1/x402/top-up',
              step2: 'Sign USDC',
              step3: 'POST signed',
              receiverWallet: '0xVENICE',
              network: 'base',
            },
          },
        },
      },
      {
        match: 'POST /v1/x402/top-up',
        reply: {
          __status: 402,
          __body: {
            reason: 'authentication',
            authOptions: {
              apiKey: { getKey: 'https://venice.ai/settings/api', docs: 'https://docs.venice.ai/api-reference' },
              x402Wallet: { topUp: 'POST /api/v1/x402/top-up', docs: 'https://docs.venice.ai/x402' },
            },
          },
        },
      },
    ])

    mcp = spawn(
      'node',
      [path.join(REPO_ROOT, 'dist/cli.js')],
      {
        env: {
          ...process.env,
          VENICE_TEST_BASE_URL: venice.url,
          VENICE_API_KEY: 'vk_integration',
          VENICE_MAX_AUDIO_RESPONSE_BYTES: '32',
        },
        stdio: ['pipe', 'pipe', 'pipe'],
      }
    )
    rpc = new StdioRpcClient(mcp)

    // Initialize the MCP session
    const init = (await rpc.request('initialize', {
      protocolVersion: '2024-11-05',
      capabilities: {},
      clientInfo: { name: 'integration-test', version: '1.0' },
    })) as RpcResult
    assert.equal(init.error, undefined)
    rpc.notify('notifications/initialized')
  })

  after(async () => {
    if (rpc) rpc.close()
    if (venice) await venice.close()
  })

  it('initialize returns server info + capabilities', async () => {
    // already tested in before(); verify capabilities advertised
    const tools = (await rpc.request('tools/list')) as RpcResult
    assert.ok(Array.isArray((tools.result as { tools: unknown[] }).tools))
  })

  it('lists 45 tools over JSON-RPC', async () => {
    const r = (await rpc.request('tools/list')) as RpcResult
    const list = (r.result as { tools: Array<{ name: string }> }).tools
    assert.equal(list.length, 45)
    // Spot-check a few
    const names = list.map((t) => t.name)
    assert.ok(names.includes('venice_chat'))
    assert.ok(names.includes('venice_model_details'))
    assert.ok(names.includes('venice_video_status'))
    assert.ok(names.includes('venice_model_traits'))
    assert.ok(names.includes('venice_model_compatibility_mapping'))
    assert.ok(names.includes('venice_x402_balance'))
    assert.ok(names.includes('venice_crypto_networks'))
    assert.ok(names.includes('venice_get_character'))
    assert.ok(names.includes('venice_character_reviews'))
    assert.ok(names.includes('venice_billing_usage_history'))
    assert.equal(names.includes('venice_web3_key_challenge'), false)
    assert.equal(names.includes('venice_web3_key_mint'), false)
    assert.ok(names.includes('venice_tee_attestation'))
    assert.ok(names.includes('venice_tee_signature'))
  })

  it('advertises all four annotation hints on every tool', async () => {
    const r = (await rpc.request('tools/list')) as RpcResult
    const list = (r.result as { tools: Array<{ name: string; annotations?: Record<string, unknown> }> }).tools
    for (const t of list) {
      for (const hint of ['readOnlyHint', 'destructiveHint', 'idempotentHint', 'openWorldHint']) {
        assert.equal(typeof t.annotations?.[hint], 'boolean', `${t.name} is missing ${hint}`)
      }
    }
  })

  it('lists 3 resources', async () => {
    const r = (await rpc.request('resources/list')) as RpcResult
    const list = (r.result as { resources: Array<{ uri: string }> }).resources
    assert.equal(list.length, 3)
    const uris = list.map((r) => r.uri)
    assert.ok(uris.includes('venice://models'))
    assert.ok(uris.includes('venice://styles'))
    assert.ok(uris.includes('venice://voices'))
  })

  it('lists 9 prompts', async () => {
    const r = (await rpc.request('prompts/list')) as RpcResult
    const list = (r.result as { prompts: Array<{ name: string }> }).prompts
    assert.equal(list.length, 9)
  })

  it('venice_chat tool call hits Venice API and returns content', async () => {
    const r = (await rpc.request('tools/call', {
      name: 'venice_chat',
      arguments: { messages: [{ role: 'user', content: 'hi' }] },
    })) as RpcResult
    assert.equal(r.error, undefined)
    const text = (r.result as { content: Array<{ text: string }> }).content[0].text
    assert.match(text, /auth=Bearer vk_integration/)
    assert.match(text, /model=deepseek-v4-1-flash-1017/)
    const call = venice.calls.filter((candidate) => candidate.path === '/v1/chat/completions').at(-1)!
    assert.equal((call.body as { stream: boolean }).stream, false)
    assert.equal(call.headers.accept, 'application/json')
  })

  it('forwards tool-call thought signatures through MCP input validation', async () => {
    const messages = [
      { role: 'user', content: 'Check the weather' },
      {
        role: 'assistant',
        content: null,
        tool_calls: [{
          id: 'call_weather',
          type: 'function',
          thought_signature: 'original-signature+/=',
          function: { name: 'weather', arguments: '{}' },
        }],
      },
      { role: 'tool', tool_call_id: 'call_weather', content: 'Sunny' },
    ]
    const r = (await rpc.request('tools/call', { name: 'venice_chat', arguments: { messages } })) as RpcResult
    assert.equal(r.error, undefined)
    assert.equal((r.result as { isError?: boolean }).isError, undefined)
    const call = venice.calls.filter((candidate) => candidate.path === '/v1/chat/completions').at(-1)!
    assert.deepEqual((call.body as { messages: unknown[] }).messages, messages)
  })

  it('rejects enable_e2ee over MCP without contacting chat completions', async () => {
    const beforeCalls = venice.calls.filter((candidate) => candidate.path === '/v1/chat/completions').length
    const r = (await rpc.request('tools/call', {
      name: 'venice_chat',
      arguments: {
        messages: [{ role: 'user', content: 'hello' }],
        venice_parameters: { enable_e2ee: true },
      },
    })) as RpcResult
    assert.equal(r.error, undefined)
    const result = r.result as { isError?: boolean; content: Array<{ text: string }> }
    assert.equal(result.isError, true)
    assert.match(result.content[0].text, /enable_e2ee/)
    const afterCalls = venice.calls.filter((candidate) => candidate.path === '/v1/chat/completions').length
    assert.equal(afterCalls, beforeCalls)
  })

  it('calls auth-free TEE endpoints with exact query fields', async () => {
    const attestation = (await rpc.request('tools/call', {
      name: 'venice_tee_attestation',
      arguments: { model: 'e2ee-model', nonce: 'a'.repeat(64) },
    })) as RpcResult
    assert.equal(attestation.error, undefined)
    const attestationCall = venice.calls.find((candidate) => candidate.path.startsWith('/v1/tee/attestation?'))!
    assert.match(attestationCall.path, /model=e2ee-model/)
    assert.match(attestationCall.path, new RegExp(`nonce=${'a'.repeat(64)}`))
    assert.equal(attestationCall.headers.authorization, undefined)
    assert.equal(attestationCall.headers['sign-in-with-x'], undefined)

    const signature = (await rpc.request('tools/call', {
      name: 'venice_tee_signature',
      arguments: { model: 'e2ee-model', request_id: 'chatcmpl-test' },
    })) as RpcResult
    assert.equal(signature.error, undefined)
    const signatureCall = venice.calls.find((candidate) => candidate.path.startsWith('/v1/tee/signature?'))!
    assert.match(signatureCall.path, /model=e2ee-model/)
    assert.match(signatureCall.path, /request_id=chatcmpl-test/)
    assert.equal(signatureCall.headers.authorization, undefined)
  })

  it('venice_image_generate returns base64 image content', async () => {
    const r = (await rpc.request('tools/call', {
      name: 'venice_image_generate',
      arguments: {
        prompt: 'a sunset',
        enhance_prompt: true,
        aspect_ratio: 'cinematic-model-value',
        resolution: '2K-model-value',
      },
    })) as RpcResult
    assert.equal(r.error, undefined)
    const result = r.result as {
      content: Array<{ type: string; data?: string }>
      structuredContent?: { id?: string; count?: number }
    }
    const img = result.content.find((c) => c.type === 'image')
    assert.ok(img, 'expected image content')
    assert.equal(img!.data, 'bW9jay1iYXNlNjQ=')
    assert.equal(result.structuredContent?.id, 'mock-img-id')
    assert.equal(
      (result.structuredContent as { enhanced_prompt?: string }).enhanced_prompt,
      'an enhanced sunset',
    )
    const request = venice.calls.find((call) => call.path === '/v1/image/generate')
    assert.equal((request?.body as { aspect_ratio?: string }).aspect_ratio, 'cinematic-model-value')
    assert.equal((request?.body as { resolution?: string }).resolution, '2K-model-value')
  })

  it('venice_video_status supports JSON processing and binary completed responses', async () => {
    const processing = (await rpc.request('tools/call', {
      name: 'venice_video_status',
      arguments: { queue_id: 'processing', model: 'mock-video-model' },
    })) as RpcResult
    const processingResult = processing.result as {
      structuredContent: { status: string }
      content: Array<{ text?: string }>
    }
    assert.equal(processingResult.structuredContent.status, 'PROCESSING')
    assert.match(processingResult.content[0].text ?? '', /PROCESSING/)

    const completed = (await rpc.request('tools/call', {
      name: 'venice_video_status',
      arguments: { queue_id: 'completed', model: 'mock-video-model' },
    })) as RpcResult
    const completedResult = completed.result as {
      structuredContent: { status: string }
      content: Array<{ type: string; resource?: { mimeType?: string; blob?: string } }>
    }
    assert.equal(completedResult.structuredContent.status, 'COMPLETED')
    const resource = completedResult.content.find((item) => item.type === 'resource')
    assert.equal(resource?.resource?.mimeType, 'video/mp4')
    assert.equal(resource?.resource?.blob, Buffer.from('integration-mp4').toString('base64'))

    const jsonCompleted = (await rpc.request('tools/call', {
      name: 'venice_video_status',
      arguments: { queue_id: 'json-completed', model: 'mock-video-model' },
    })) as RpcResult
    const jsonResult = jsonCompleted.result as {
      structuredContent: { status: string; url?: string }
      content: Array<{ type: string; uri?: string }>
    }
    assert.equal(jsonResult.structuredContent.status, 'COMPLETED')
    assert.equal(jsonResult.structuredContent.url, 'https://stub/v.mp4')
    assert.equal(jsonResult.content.find((item) => item.type === 'resource_link')?.uri, 'https://stub/v.mp4')
  })

  it('discovers crypto networks without forwarding configured auth', async () => {
    const r = (await rpc.request('tools/call', {
      name: 'venice_crypto_networks',
      arguments: {},
    })) as RpcResult
    assert.equal(r.error, undefined)
    const result = r.result as {
      structuredContent?: { networks?: string[]; count?: number }
    }
    assert.deepEqual(result.structuredContent?.networks, ['base-mainnet', 'ethereum-mainnet'])
    assert.equal(result.structuredContent?.count, 2)
    const call = venice.calls.find((entry) => entry.path === '/v1/crypto/rpc/networks')
    assert.equal(call?.headers.authorization, undefined)
    assert.equal(call?.headers['sign-in-with-x'], undefined)
  })

  it('forwards crypto JSON-RPC batches through MCP unchanged', async () => {
    const request = [
      { jsonrpc: '2.0', method: 'eth_chainId', params: [], id: 1 },
      { jsonrpc: '2.0', method: 'eth_blockNumber', params: [], id: 2 },
    ]
    const r = (await rpc.request('tools/call', {
      name: 'venice_crypto_rpc',
      arguments: { network: 'ethereum-mainnet', request },
    })) as RpcResult
    assert.equal(r.error, undefined)
    const call = venice.calls.find((entry) => entry.path === '/v1/crypto/rpc/ethereum-mainnet')
    assert.deepEqual(call?.body, request)
  })

  it('calls character get and reviews routes with API-key auth', async () => {
    for (const call of [
      { name: 'venice_get_character', arguments: { slug: 'alan-watts' } },
      { name: 'venice_character_reviews', arguments: { slug: 'alan-watts', page: 2, pageSize: 10 } },
    ]) {
      const r = (await rpc.request('tools/call', call)) as RpcResult
      assert.equal(r.error, undefined)
    }
    const characterCalls = venice.calls.filter((entry) => entry.path.startsWith('/v1/characters/'))
    assert.equal(characterCalls.length, 2)
    for (const call of characterCalls) {
      assert.equal(call.headers.authorization, 'Bearer vk_integration')
      assert.equal(call.headers['sign-in-with-x'], undefined)
    }
  })

  it('rejects dot-segment slugs and networks before contacting Venice', async () => {
    const callsBefore = venice.calls.length
    for (const call of [
      { name: 'venice_get_character', arguments: { slug: '..' } },
      { name: 'venice_character_reviews', arguments: { slug: '.' } },
      { name: 'venice_crypto_rpc', arguments: { network: '..', rpc_method: 'eth_chainId' } },
    ]) {
      const r = (await rpc.request('tools/call', call)) as RpcResult
      const result = r.result as { isError?: boolean } | undefined
      assert.ok(r.error !== undefined || result?.isError === true, `${call.name} should reject ${JSON.stringify(call.arguments)}`)
    }
    assert.equal(venice.calls.length, callsBefore)
  })

  it('walks billing usage history through MCP with nextCursor metadata', async () => {
    const r = (await rpc.request('tools/call', {
      name: 'venice_billing_usage_history',
      arguments: { currency: 'USD', page_size: 10 },
    })) as RpcResult
    assert.equal(r.error, undefined)
    const result = r.result as {
      content: Array<{ text: string }>
      structuredContent?: { count?: number; nextCursor?: string }
    }
    assert.match(result.content[0].text, /2026-08-01/)
    assert.equal(result.structuredContent?.count, 1)
    assert.equal(result.structuredContent?.nextCursor, 'integration-cursor')
    const upstreamCall = venice.calls.find(
      (call) => call.path === '/v1/billing/usage-history?currency=USD&pageSize=10',
    )
    assert.equal(upstreamCall?.headers.authorization, 'Bearer vk_integration')
    assert.equal(upstreamCall?.headers['sign-in-with-x'], undefined)
  })

  for (const format of ['json', 'csv']) {
    it(`walks complete ${format} billing pages over MCP without losing rows`, async () => {
      const beforeCalls = venice.calls.length
      let cursor: string | null = null
      let offset = 0
      do {
        const r = (await rpc.request('tools/call', {
          name: 'venice_billing_usage_history',
          arguments: cursor ? { cursor } : { format },
        })) as RpcResult
        assert.equal(r.error, undefined)
        const result = r.result as {
          isError?: boolean
          content: Array<{ text: string }>
          structuredContent: { nextCursor: string | null; truncated: boolean }
        }
        assert.equal(result.isError, undefined)
        assert.equal(result.structuredContent.truncated, false)
        const expected = billingRows.slice(offset, offset + 10)
        if (format === 'json') assert.deepEqual(JSON.parse(result.content[0].text).data, expected)
        else assert.equal(result.content[0].text, billingCsv(expected))
        offset += expected.length
        cursor = result.structuredContent.nextCursor
        assert.ok(offset <= billingRows.length)
      } while (cursor)
      assert.equal(offset, billingRows.length)
      const calls = venice.calls.slice(beforeCalls)
      assert.deepEqual(calls.map((call) => call.path), [
        '/v1/billing/usage-history?pageSize=10',
        '/v1/billing/usage-history?cursor=page_10',
        '/v1/billing/usage-history?cursor=page_20',
      ])
      for (const call of calls) assert.equal(call.headers.authorization, 'Bearer vk_integration')
    })

    it(`rejects an oversized ${format} billing body over HTTP and MCP without its cursor`, async () => {
      const r = (await rpc.request('tools/call', {
        name: 'venice_billing_usage_history',
        arguments: { cursor: format === 'csv' ? 'csv:oversized' : 'oversized' },
      })) as RpcResult
      assert.equal(r.error, undefined)
      const result = r.result as { isError?: boolean; content: Array<{ text: string }>; structuredContent?: unknown }
      assert.equal(result.isError, true)
      assert.equal(result.structuredContent, undefined)
      assert.match(result.content[0].text, /64 KiB/)
      assert.doesNotMatch(JSON.stringify(result), /must-not-escape/)
    })
  }

  it('venice_music_status supports JSON processing and embedded audio responses', async () => {
    const processing = (await rpc.request('tools/call', {
      name: 'venice_music_status',
      arguments: { queue_id: 'music-processing', model: 'mock-music-model' },
    })) as RpcResult
    const processingResult = processing.result as {
      structuredContent: {
        status: string
        average_execution_time: number
        execution_duration: number
      }
      content: Array<{ text?: string }>
    }
    assert.equal(processingResult.structuredContent.status, 'PROCESSING')
    assert.equal(processingResult.structuredContent.average_execution_time, 60_000)
    assert.equal(processingResult.structuredContent.execution_duration, 12_000)
    assert.match(processingResult.content[0].text ?? '', /12s elapsed/)
    assert.match(processingResult.content[0].text ?? '', /60s ETA/)

    const mp3 = (await rpc.request('tools/call', {
      name: 'venice_music_status',
      arguments: { queue_id: 'music-mp3', model: 'mock-music-model' },
    })) as RpcResult
    const mp3Result = mp3.result as {
      structuredContent: { status: string; mime_type: string; representation: string }
      content: Array<{
        type: string
        resource?: { uri: string; mimeType?: string; blob?: string }
      }>
    }
    assert.equal(mp3Result.structuredContent.status, 'COMPLETED')
    assert.equal(mp3Result.structuredContent.mime_type, 'audio/mpeg')
    assert.equal(mp3Result.structuredContent.representation, 'MCP embedded blob resource')
    const mp3Resource = mp3Result.content.find((item) => item.type === 'resource')?.resource
    assert.equal(mp3Resource?.uri, 'venice://music/music-mp3')
    assert.equal(mp3Resource?.mimeType, 'audio/mpeg')
    assert.equal(mp3Resource?.blob, Buffer.from('integration-mp3').toString('base64'))
    assert.equal(mp3Result.content.some((item) => item.type === 'audio'), false)

    const wav = (await rpc.request('tools/call', {
      name: 'venice_music_status',
      arguments: {
        queue_id: 'music-wav',
        model: 'mock-music-model',
        delete_media_on_completion: true,
      },
    })) as RpcResult
    const wavResult = wav.result as {
      structuredContent: { status: string; mime_type: string; server_media_deleted: boolean }
      content: Array<{ type: string; resource?: { mimeType?: string; blob?: string } }>
    }
    assert.equal(wavResult.structuredContent.status, 'COMPLETED')
    assert.equal(wavResult.structuredContent.mime_type, 'audio/wav')
    assert.equal(wavResult.structuredContent.server_media_deleted, true)
    const wavResource = wavResult.content.find((item) => item.type === 'resource')?.resource
    assert.equal(wavResource?.mimeType, 'audio/wav')
    assert.equal(wavResource?.blob, Buffer.from('integration-wav').toString('base64'))
    const wavRetrieve = venice.calls.find(
      (call) =>
        call.path === '/v1/audio/retrieve' &&
        (call.body as { queue_id?: string }).queue_id === 'music-wav',
    )
    assert.equal(
      (wavRetrieve?.body as { delete_media_on_completion?: boolean }).delete_media_on_completion,
      false,
    )
    assert.ok(
      venice.calls.some(
        (call) =>
          call.path === '/v1/audio/complete' &&
          (call.body as { queue_id?: string }).queue_id === 'music-wav',
      ),
    )

    for (const [queueId, mimeType] of [
      ['music-flac', 'audio/flac'],
      ['music-m4a', 'audio/mp4'],
    ] as const) {
      const response = (await rpc.request('tools/call', {
        name: 'venice_music_status',
        arguments: { queue_id: queueId, model: 'mock-music-model' },
      })) as RpcResult
      const result = response.result as {
        content: Array<{ type: string; resource?: { mimeType?: string; blob?: string } }>
      }
      const resource = result.content.find((item) => item.type === 'resource')?.resource
      assert.equal(resource?.mimeType, mimeType)
      assert.equal(resource?.blob, Buffer.from(`integration-${queueId.slice(6)}`).toString('base64'))
    }
  })

  it('venice_music_status preserves audio when HTTP 200 cleanup reports success=false', async () => {
    const response = (await rpc.request('tools/call', {
      name: 'venice_music_status',
      arguments: {
        queue_id: 'music-cleanup-fails',
        model: 'mock-music-model',
        delete_media_on_completion: true,
      },
    })) as RpcResult
    const result = response.result as {
      isError?: boolean
      structuredContent: { status: string; server_media_deleted: boolean }
      content: Array<{
        type: string
        resource?: { mimeType?: string; blob?: string }
        text?: string
      }>
    }

    assert.equal(result.isError, undefined)
    assert.equal(result.structuredContent.status, 'COMPLETED')
    assert.equal(result.structuredContent.server_media_deleted, false)
    const resource = result.content.find((item) => item.type === 'resource')?.resource
    assert.equal(resource?.mimeType, 'audio/mpeg')
    assert.equal(resource?.blob, Buffer.from('integration-mp3').toString('base64'))
    const text = result.content.find((item) => item.type === 'text')
    assert.match(text?.text ?? '', /cleanup was not confirmed.*venice_music_complete/)
    assert.match(text?.text ?? '', /did not report success/)
  })

  it('venice_music_status bounds completed audio without deleting the queued media', async () => {
    const oversized = (await rpc.request('tools/call', {
      name: 'venice_music_status',
      arguments: {
        queue_id: 'music-oversized',
        model: 'mock-music-model',
        delete_media_on_completion: true,
      },
    })) as RpcResult
    const result = oversized.result as {
      isError?: boolean
      structuredContent: {
        error: string
        retry_safe: boolean
        server_media_deleted: boolean
      }
      content: Array<{ text?: string }>
    }
    assert.equal(result.isError, true)
    assert.equal(result.structuredContent.error, 'audio_response_too_large')
    assert.equal(result.structuredContent.retry_safe, true)
    assert.equal(result.structuredContent.server_media_deleted, false)
    assert.match(result.content[0].text ?? '', /VENICE_MAX_AUDIO_RESPONSE_BYTES/)
    const oversizedRetrieve = venice.calls.find(
      (call) =>
        call.path === '/v1/audio/retrieve' &&
        (call.body as { queue_id?: string }).queue_id === 'music-oversized',
    )
    assert.equal(
      (oversizedRetrieve?.body as { delete_media_on_completion?: boolean })
        .delete_media_on_completion,
      false,
    )
    assert.equal(
      venice.calls.some(
        (call) =>
          call.path === '/v1/audio/complete' &&
          (call.body as { queue_id?: string }).queue_id === 'music-oversized',
      ),
      false,
    )
  })

  it('venice_model_details returns the exact full catalog row from the mock API', async () => {
    const r = (await rpc.request('tools/call', {
      name: 'venice_model_details',
      arguments: { model_id: 'flux-2-pro', type: 'image' },
    })) as RpcResult
    assert.equal(r.error, undefined)
    const result = r.result as {
      content: Array<{ text: string }>
      structuredContent?: {
        id?: string
        model_spec?: {
          constraints?: { aspectRatios?: string[] }
          pricing?: { generation?: { usd?: number } }
        }
      }
    }
    assert.match(result.content[0].text, /"name": "Flux 2 Pro"/)
    assert.equal(result.structuredContent?.id, 'flux-2-pro')
    assert.deepEqual(result.structuredContent?.model_spec?.constraints?.aspectRatios, ['1:1', '16:9'])
    assert.equal(result.structuredContent?.model_spec?.pricing?.generation?.usd, 0.03)
    assert.ok(
      venice.calls.some(
        (call) =>
          call.method === 'GET' &&
          call.path === '/v1/models?type=image'
      )
    )
  })

  it('reads venice://models resource', async () => {
    const r = (await rpc.request('resources/read', { uri: 'venice://models' })) as RpcResult
    assert.equal(r.error, undefined)
    const text = (r.result as { contents: Array<{ text: string }> }).contents[0].text
    assert.match(text, /deepseek-v4-1-flash-1017/)
    assert.ok(venice.calls.some((call) => call.method === 'GET' && call.path === '/v1/models?type=all'))
  })

  it('reads venice://voices from live TTS model metadata', async () => {
    const r = (await rpc.request('resources/read', { uri: 'venice://voices' })) as RpcResult
    assert.equal(r.error, undefined)
    const text = (r.result as { contents: Array<{ text: string }> }).contents[0].text
    assert.match(text, /tts-mock/)
    assert.match(text, /mock-voice/)
    assert.equal(venice.calls.at(-1)?.path, '/v1/models?type=tts')
  })

  it('calls auth-free catalog metadata tools', async () => {
    const traits = (await rpc.request('tools/call', {
      name: 'venice_model_traits',
      arguments: {},
    })) as RpcResult
    assert.match(JSON.stringify(traits.result), /deepseek-v4-1-flash-1017/)

    const compatibility = (await rpc.request('tools/call', {
      name: 'venice_model_compatibility_mapping',
      arguments: {},
    })) as RpcResult
    assert.match(JSON.stringify(compatibility.result), /gpt-4o/)
  })
})

describe('integration — x402-only mode (no API key)', () => {
  let venice: MockVeniceServer
  let mcp: ChildProcessWithoutNullStreams
  let rpc: StdioRpcClient

  before(async () => {
    venice = await startMockVenice([
      {
        match: 'POST /v1/chat/completions',
        reply: ({ headers }) =>
          headers['sign-in-with-x']
            ? {
                choices: [{ message: { content: `siwx=${headers['sign-in-with-x']}` } }],
              }
            : {
                __status: 402,
                __body: {
                  reason: 'authentication',
                  authOptions: {
                    apiKey: { getKey: 'https://venice.ai/settings/api', docs: '' },
                    x402Wallet: { topUp: 'POST /api/v1/x402/top-up', docs: '' },
                  },
                },
              },
      },
    ])

    mcp = spawn('node', [path.join(REPO_ROOT, 'dist/cli.js')], {
      env: {
        ...process.env,
        VENICE_TEST_BASE_URL: venice.url,
        VENICE_SIWX_TOKEN: 'siwx_integration_token',
        // explicitly NO API key
        VENICE_API_KEY: undefined,
      } as unknown as NodeJS.ProcessEnv,
      stdio: ['pipe', 'pipe', 'pipe'],
    })
    rpc = new StdioRpcClient(mcp)
    await rpc.request('initialize', {
      protocolVersion: '2024-11-05',
      capabilities: {},
      clientInfo: { name: 'integration-test', version: '1.0' },
    })
    rpc.notify('notifications/initialized')
  })

  after(async () => {
    if (rpc) rpc.close()
    if (venice) await venice.close()
  })

  it('forwards SIWX token instead of Authorization', async () => {
    const r = (await rpc.request('tools/call', {
      name: 'venice_chat',
      arguments: { messages: [{ role: 'user', content: 'hi' }] },
    })) as RpcResult
    const text = (r.result as { content: Array<{ text: string }> }).content[0].text
    assert.match(text, /siwx=siwx_integration_token/)

    const characterChat = (await rpc.request('tools/call', {
      name: 'venice_chat_with_character',
      arguments: {
        character_slug: 'venice',
        messages: [{ role: 'user', content: 'hi' }],
      },
    })) as RpcResult
    const characterText = (characterChat.result as { content: Array<{ text: string }> }).content[0].text
    assert.match(characterText, /siwx=siwx_integration_token/)
  })

  it('rejects every API_KEY_ONLY discovery/read tool locally without contacting upstream', async () => {
    const cases: Array<[string, Record<string, unknown>]> = [
      ['venice_list_characters', { limit: 3 }],
      ['venice_billing_balance', {}],
      ['venice_billing_usage_analytics', { lookback: '7d' }],
      ['venice_billing_usage_history', { page_size: 10 }],
      ['venice_list_api_keys', {}],
      ['venice_get_api_key', { id: 'key-1' }],
      ['venice_api_key_rate_limits', {}],
      ['venice_api_key_rate_limit_logs', {}],
    ]
    const callsBefore = venice.calls.length
    for (const [name, arguments_] of cases) {
      const r = (await rpc.request('tools/call', {
        name,
        arguments: arguments_,
      })) as RpcResult
      assert.equal(r.error, undefined, `${name} protocol error`)
      const result = r.result as { isError?: boolean; content: Array<{ text: string }> }
      assert.equal(result.isError, true, `${name} should fail`)
      assert.match(result.content[0].text, /VENICE_API_KEY is required/, `${name} safe error`)
    }
    assert.equal(venice.calls.length, callsBefore)
  })

  it('rejects all character discovery locally without an API key', async () => {
    const callsBefore = venice.calls.length
    for (const call of [
      { name: 'venice_list_characters', arguments: {} },
      { name: 'venice_get_character', arguments: { slug: 'alan-watts' } },
      { name: 'venice_character_reviews', arguments: { slug: 'alan-watts' } },
    ]) {
      const r = (await rpc.request('tools/call', call)) as RpcResult
      assert.equal(r.error, undefined)
      const result = r.result as { isError?: boolean; content: Array<{ text: string }> }
      assert.equal(result.isError, true)
      assert.match(result.content[0].text, /VENICE_API_KEY is required/)
    }
    assert.equal(venice.calls.length, callsBefore)
  })
})

describe('integration — no auth at all (402 surfaces auth options)', () => {
  let venice: MockVeniceServer
  let mcp: ChildProcessWithoutNullStreams
  let rpc: StdioRpcClient

  before(async () => {
    venice = await startMockVenice([
      {
        match: 'POST /v1/chat/completions',
        reply: {
          __status: 402,
          __body: {
            reason: 'authentication',
            authOptions: {
              apiKey: { getKey: 'https://venice.ai/settings/api', docs: 'https://docs.venice.ai/api-reference' },
              x402Wallet: { topUp: 'POST /api/v1/x402/top-up', docs: 'https://docs.venice.ai/x402' },
            },
          },
        },
      },
    ])
    mcp = spawn('node', [path.join(REPO_ROOT, 'dist/cli.js')], {
      env: {
        ...process.env,
        VENICE_TEST_BASE_URL: venice.url,
        VENICE_API_KEY: undefined,
        VENICE_SIWX_TOKEN: undefined,
      } as unknown as NodeJS.ProcessEnv,
      stdio: ['pipe', 'pipe', 'pipe'],
    })
    rpc = new StdioRpcClient(mcp)
    await rpc.request('initialize', {
      protocolVersion: '2024-11-05',
      capabilities: {},
      clientInfo: { name: 'test', version: '1' },
    })
    rpc.notify('notifications/initialized')
  })

  after(async () => {
    if (rpc) rpc.close()
    if (venice) await venice.close()
  })

  it('returns isError=true with both auth options visible to the agent', async () => {
    const r = (await rpc.request('tools/call', {
      name: 'venice_chat',
      arguments: { messages: [{ role: 'user', content: 'hi' }] },
    })) as RpcResult
    const result = r.result as { isError?: boolean; content: Array<{ text: string }> }
    assert.equal(result.isError, true)
    const text = result.content[0].text
    assert.match(text, /402 Payment Required/)
    assert.match(text, /Option A — API key/)
    assert.match(text, /Option B — x402 wallet/)
  })
})

describe('stdio startup with an unfilled API key placeholder', () => {
  it('warns on stderr before serving', async () => {
    const child = spawn('node', [path.join(REPO_ROOT, 'dist/cli.js')], {
      env: { ...process.env, VENICE_API_KEY: '${VENICE_API_KEY}', VENICE_SIWX_TOKEN: undefined } as unknown as NodeJS.ProcessEnv,
      stdio: ['pipe', 'pipe', 'pipe'],
    })
    const stderr = await new Promise<string>((resolve, reject) => {
      let out = ''
      const timer = setTimeout(() => {
        child.kill()
        reject(new Error(`no placeholder warning on stderr: ${out}`))
      }, 10_000)
      child.stderr.on('data', (chunk: Buffer) => {
        out += chunk.toString('utf8')
        if (/unfilled placeholder[^\n]*\n/.test(out)) {
          clearTimeout(timer)
          child.kill()
          resolve(out)
        }
      })
    })
    assert.match(stderr, /\[venice-mcp\] WARNING: VENICE_API_KEY is the unfilled placeholder \$\{VENICE_API_KEY\}/)
  })
})
