import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { apiKeyWarning, loadConfig } from '../src/config.js'

describe('loadConfig', () => {
  it('uses sensible defaults when env is empty', () => {
    const cfg = loadConfig({})
    assert.equal(cfg.baseUrl, 'https://api.venice.ai/api')
    assert.equal(cfg.apiKey, undefined)
    assert.equal(cfg.siwxToken, undefined)
    assert.equal(cfg.defaultChatModel, 'deepseek-v4-1-flash-1017')
    assert.equal(cfg.defaultImageModel, 'flux-2-pro')
    assert.equal(cfg.defaultTtsModel, 'tts-kokoro')
    assert.equal(cfg.defaultAsrModel, 'openai/whisper-large-v3')
    assert.equal(cfg.timeoutMs, 60_000)
    assert.equal(cfg.maxVideoResponseBytes, 25 * 1024 * 1024)
    assert.equal(cfg.maxImageResponseBytes, 32 * 1024 * 1024)
    assert.equal(cfg.maxAudioResponseBytes, 32 * 1024 * 1024)
    assert.equal(cfg.enableNsfw, true)
    assert.equal(cfg.serverName, '@veniceai/mcp-server')
  })

  it('baseUrl is always the Venice API root', () => {
    assert.equal(loadConfig({}).baseUrl, 'https://api.venice.ai/api')
  })

  it('reads API key + SIWX token independently', () => {
    const cfg = loadConfig({ VENICE_API_KEY: 'vk_abc', VENICE_SIWX_TOKEN: 'siwx_xyz' })
    assert.equal(cfg.apiKey, 'vk_abc')
    assert.equal(cfg.siwxToken, 'siwx_xyz')
  })

  it('treats a blank or unfilled placeholder API key as unset', () => {
    for (const value of [
      '',
      '   ',
      '${VENICE_API_KEY}',
      ' ${VENICE_API_KEY} ',
      '${env:VENICE_API_KEY}',
      '${user_config.venice_api_key}',
      '{env:VENICE_API_KEY}',
      '<VENICE_API_KEY>',
      '<your-venice-api-key>',
      '$VENICE_API_KEY',
    ]) {
      assert.equal(loadConfig({ VENICE_API_KEY: value }).apiKey, undefined, JSON.stringify(value))
    }
  })

  it('keeps a real API key exactly as given', () => {
    for (const value of ['vk_abc', 'VENICE-INFERENCE-KEY-0123', 'a$b{c}<d>', ' vk_padded ']) {
      assert.equal(loadConfig({ VENICE_API_KEY: value }).apiKey, value)
    }
  })

  it('warns about an unfilled API key placeholder and says where to set the key', () => {
    const warning = apiKeyWarning(' ${VENICE_API_KEY} ') ?? ''
    assert.match(warning, /unfilled placeholder \$\{VENICE_API_KEY\}, so this server is running without an API key/)
    assert.match(warning, /Cursor dashboard under Plugins/)
    assert.match(warning, /https:\/\/venice\.ai\/settings\/api/)
    assert.match(apiKeyWarning('<your-venice-api-key>') ?? '', /unfilled placeholder <your-venice-api-key>/)
  })

  it('stays quiet about a real, blank or missing API key', () => {
    for (const value of ['vk_abc', '', '   ', undefined]) {
      assert.equal(apiKeyWarning(value), undefined, JSON.stringify(value))
    }
  })

  it('names the MCP client in the User-Agent unless VENICE_SEND_CLIENT_INFO=0', () => {
    assert.equal(loadConfig({}).sendClientInfo, true)
    assert.equal(loadConfig({ VENICE_SEND_CLIENT_INFO: '1' }).sendClientInfo, true)
    assert.equal(loadConfig({ VENICE_SEND_CLIENT_INFO: '0' }).sendClientInfo, false)
  })

  it('respects VENICE_DISABLE_NSFW=1', () => {
    assert.equal(loadConfig({ VENICE_DISABLE_NSFW: '1' }).enableNsfw, false)
    assert.equal(loadConfig({ VENICE_DISABLE_NSFW: '0' }).enableNsfw, true)
    assert.equal(loadConfig({ VENICE_DISABLE_NSFW: '' }).enableNsfw, true)
  })

  it('parses numeric timeout', () => {
    assert.equal(loadConfig({ VENICE_HTTP_TIMEOUT_MS: '12345' }).timeoutMs, 12345)
  })

  it('falls back to default timeout for invalid values', () => {
    assert.equal(loadConfig({ VENICE_HTTP_TIMEOUT_MS: 'nope' }).timeoutMs, 60_000)
    assert.equal(loadConfig({ VENICE_HTTP_TIMEOUT_MS: '0' }).timeoutMs, 60_000)
    assert.equal(loadConfig({ VENICE_HTTP_TIMEOUT_MS: '-1' }).timeoutMs, 60_000)
  })

  it('parses the completed-video response byte limit', () => {
    assert.equal(loadConfig({ VENICE_MAX_VIDEO_RESPONSE_BYTES: '12345' }).maxVideoResponseBytes, 12_345)
  })

  it('falls back to the video byte-limit default for invalid values', () => {
    const fallback = 25 * 1024 * 1024
    assert.equal(loadConfig({ VENICE_MAX_VIDEO_RESPONSE_BYTES: 'nope' }).maxVideoResponseBytes, fallback)
    assert.equal(loadConfig({ VENICE_MAX_VIDEO_RESPONSE_BYTES: '0' }).maxVideoResponseBytes, fallback)
    assert.equal(loadConfig({ VENICE_MAX_VIDEO_RESPONSE_BYTES: '1.5' }).maxVideoResponseBytes, fallback)
  })

  it('parses the completed-audio response byte limit', () => {
    assert.equal(loadConfig({ VENICE_MAX_AUDIO_RESPONSE_BYTES: '12345' }).maxAudioResponseBytes, 12_345)
  })

  it('falls back to the audio byte-limit default for invalid values', () => {
    const fallback = 32 * 1024 * 1024
    assert.equal(loadConfig({ VENICE_MAX_AUDIO_RESPONSE_BYTES: 'nope' }).maxAudioResponseBytes, fallback)
    assert.equal(loadConfig({ VENICE_MAX_AUDIO_RESPONSE_BYTES: '0' }).maxAudioResponseBytes, fallback)
    assert.equal(loadConfig({ VENICE_MAX_AUDIO_RESPONSE_BYTES: '1.5' }).maxAudioResponseBytes, fallback)
  })

  it('parses the image response byte limit with a fallback for invalid values', () => {
    assert.equal(loadConfig({ VENICE_MAX_IMAGE_RESPONSE_BYTES: '4096' }).maxImageResponseBytes, 4096)
    assert.equal(loadConfig({ VENICE_MAX_IMAGE_RESPONSE_BYTES: '-1' }).maxImageResponseBytes, 32 * 1024 * 1024)
  })

  it('parses the audio response byte limit with a fallback for invalid values', () => {
    assert.equal(loadConfig({ VENICE_MAX_AUDIO_RESPONSE_BYTES: '4096' }).maxAudioResponseBytes, 4096)
    assert.equal(loadConfig({ VENICE_MAX_AUDIO_RESPONSE_BYTES: '-1' }).maxAudioResponseBytes, 32 * 1024 * 1024)
  })

  it('overrides default models from env', () => {
    const cfg = loadConfig({
      VENICE_DEFAULT_CHAT_MODEL: 'gpt-5.5',
      VENICE_DEFAULT_IMAGE_MODEL: 'flux-2-max',
      VENICE_DEFAULT_TTS_MODEL: 'venice-tts-2',
      VENICE_DEFAULT_ASR_MODEL: 'venice-asr-2',
    })
    assert.equal(cfg.defaultChatModel, 'gpt-5.5')
    assert.equal(cfg.defaultImageModel, 'flux-2-max')
    assert.equal(cfg.defaultTtsModel, 'venice-tts-2')
    assert.equal(cfg.defaultAsrModel, 'venice-asr-2')
  })

})

describe('server version', () => {
  it('comes from package.json so releases only bump one place', () => {
    const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')) as { version: string }
    assert.equal(loadConfig({}).serverVersion, pkg.version)
  })
})
