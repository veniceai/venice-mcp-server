import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { isAuthorizedBearerHeader, isLoopbackHost, isValidSessionId, validateHttpAuthConfig } from '../src/transports/http.js'
import { decodeDataUrl, fetchUploadSource, pinnedRequestOptions, validateRemoteUrl } from '../src/tools/remote-fetch.js'

const publicLookup = async () => ['93.184.216.34']
const pngBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])
const inlineOpts = { label: 'image_url', fallbackContentType: 'image/png', fallbackFilename: 'image.png', timeoutMs: 1000 }

describe('HTTP MCP bearer auth', () => {
  it('allows requests when the auth token is unset or blank', () => {
    assert.equal(isAuthorizedBearerHeader(undefined, undefined), true)
    assert.equal(isAuthorizedBearerHeader(undefined, ''), true)
    assert.equal(isAuthorizedBearerHeader(undefined, '   '), true)
  })

  it('requires an exact bearer token when configured', () => {
    assert.equal(isAuthorizedBearerHeader(undefined, 'secret'), false)
    assert.equal(isAuthorizedBearerHeader('Basic secret', 'secret'), false)
    assert.equal(isAuthorizedBearerHeader('Bearer wrong', 'secret'), false)
    assert.equal(isAuthorizedBearerHeader('Bearer secret', 'secret'), true)
  })

  it('accepts any auth-scheme casing and extra spaces after the scheme', () => {
    for (const header of ['bearer secret', 'BEARER secret', 'BeArEr secret', 'Bearer  secret']) {
      assert.equal(isAuthorizedBearerHeader(header, 'secret'), true, header)
    }
  })

  it('compares against the trimmed configured token', () => {
    for (const header of ['Bearer 0123456789abcdef', 'Bearer  0123456789abcdef']) {
      assert.equal(isAuthorizedBearerHeader(header, ' 0123456789abcdef'), true, header)
      assert.equal(isAuthorizedBearerHeader(header, '0123456789abcdef \t'), true, header)
    }
    assert.equal(isAuthorizedBearerHeader('Bearer 0123456789abcdeX', ' 0123456789abcdef'), false)
  })

  it('keeps the scheme strict about the exact token', () => {
    assert.equal(isAuthorizedBearerHeader('bearer  wrong', 'secret'), false)
    assert.equal(isAuthorizedBearerHeader('Bearer', 'secret'), false)
    assert.equal(isAuthorizedBearerHeader('Bearer ', 'secret'), false)
    assert.equal(isAuthorizedBearerHeader('Token secret', 'secret'), false)
    assert.equal(isAuthorizedBearerHeader('Bearer secret extra', 'secret'), false)
  })

  it('requires a strong token when HTTP mode is exposed beyond loopback', () => {
    assert.equal(isLoopbackHost('127.0.0.1'), true)
    assert.equal(isLoopbackHost('localhost'), true)
    assert.equal(isLoopbackHost('0.0.0.0'), false)

    assert.doesNotThrow(() => validateHttpAuthConfig('127.0.0.1', undefined, false))
    assert.throws(() => validateHttpAuthConfig('0.0.0.0', undefined, false), /VENICE_MCP_AUTH_TOKEN is required/)
    assert.throws(() => validateHttpAuthConfig('0.0.0.0', 'short', false), /at least 16 characters/)
    assert.doesNotThrow(() => validateHttpAuthConfig('0.0.0.0', '0123456789abcdef', false))
    assert.doesNotThrow(() => validateHttpAuthConfig('0.0.0.0', undefined, true))
  })

  it('accepts only server-generated UUID-shaped session ids', () => {
    assert.equal(isValidSessionId('550e8400-e29b-41d4-a716-446655440000'), true)
    assert.equal(isValidSessionId('caller-chosen-session'), false)
    assert.equal(isValidSessionId('../etc/passwd'), false)
  })
})

describe('remote upload fetch security', () => {
  it('rejects unsupported URL schemes', async () => {
    await assert.rejects(
      validateRemoteUrl(new URL('file:///etc/passwd'), publicLookup),
      /unsupported scheme/,
    )
  })

  it('rejects local hostnames and private resolved addresses', async () => {
    await assert.rejects(
      validateRemoteUrl(new URL('http://localhost/file.png'), publicLookup),
      /local hostname/,
    )
    await assert.rejects(
      validateRemoteUrl(new URL('https://metadata.example/file.png'), async () => ['169.254.169.254']),
      /private or local address/,
    )
    await assert.rejects(
      validateRemoteUrl(new URL('https://internal.example/file.png'), async () => ['10.0.0.5']),
      /private or local address/,
    )
  })

  it('rejects IPv4-compatible, mapped, translated, and NAT64 embeddings of private addresses', async () => {
    await assert.rejects(
      validateRemoteUrl(new URL('http://[::7f00:1]/file.png'), publicLookup),
      /private or local address/,
    )
    await assert.rejects(
      validateRemoteUrl(new URL('https://internal.example/file.png'), async () => ['::7f00:1']),
      /private or local address/,
    )
    await assert.rejects(
      validateRemoteUrl(new URL('http://[::ffff:127.0.0.1]/file.png'), publicLookup),
      /private or local address/,
    )
    await assert.rejects(
      validateRemoteUrl(new URL('http://[::ffff:0:7f00:1]/file.png'), publicLookup),
      /private or local address/,
    )
    await assert.rejects(
      validateRemoteUrl(new URL('https://internal.example/file.png'), async () => ['::ffff:0:7f00:1']),
      /private or local address/,
    )
    await assert.rejects(
      validateRemoteUrl(new URL('https://internal.example/file.png'), async () => ['64:ff9b::7f00:1']),
      /private or local address/,
    )
    await assert.rejects(
      validateRemoteUrl(new URL('http://[64:ff9b:1::7f00:1]/file.png'), publicLookup),
      /private or local address/,
    )
    await assert.rejects(
      validateRemoteUrl(new URL('http://[64:ff9b:1:7f00:0:100::]/file.png'), publicLookup),
      /private or local address/,
    )
  })

  it('rejects local-use NAT64 /56, /64, and non-zero-u embeddings of private addresses', async () => {
    // RFC 8215 lets operators carve /56 and /64 translators out of 64:ff9b:1::/48,
    // so IPv4 can sit at a different offset than the /48 or last-32 layouts.
    await assert.rejects(
      validateRemoteUrl(new URL('http://[64:ff9b:1:aaaa:7f:0:100:0]/file.png'), publicLookup),
      /private or local address/,
    )
    await assert.rejects(
      validateRemoteUrl(new URL('http://[64:ff9b:1:7f00:100:100:5db8:d822]/file.png'), publicLookup),
      /private or local address/,
    )
    // /56 layout carrying 10.0.0.1 while the /48 and /64 offsets read as 0.x and the
    // last 32 bits are public, so only the /56 decode can catch it.
    await assert.rejects(
      validateRemoteUrl(new URL('https://internal.example/file.png'), async () => ['64:ff9b:1:a:0:1:5db8:d822']),
      /private or local address/,
    )
  })

  it('rejects public local-use NAT64 embeddings whose alternative layouts decode as private', async () => {
    // Intentional fail-closed false positive, not accidental behaviour. Under a /64
    // translator this is public 93.184.216.34, but the /48 offset reads 10.0.93.184 and
    // the address alone does not say which prefix length its translator used. Accepting
    // it because one candidate is public would let a caller pick the layout, so the
    // rejection is the documented cost of keeping the check fail-closed.
    await assert.rejects(
      validateRemoteUrl(new URL('http://[64:ff9b:1:a00:5d:b8d8:2200:0]/file.png'), publicLookup),
      /private or local address/,
    )
  })

  it('rejects 6to4, Teredo, ISATAP, and site-local embeddings of private addresses', async () => {
    await assert.rejects(
      validateRemoteUrl(new URL('http://[2002:7f00:1::]/file.png'), publicLookup),
      /private or local address/,
    )
    await assert.rejects(
      validateRemoteUrl(new URL('https://internal.example/file.png'), async () => ['2002:a9fe:a9fe::']),
      /private or local address/,
    )
    await assert.rejects(
      validateRemoteUrl(new URL('https://internal.example/file.png'), async () => ['2001:0:0:0:0:0:80ff:feff']),
      /private or local address/,
    )
    await assert.rejects(
      validateRemoteUrl(new URL('http://[fe80::1]/file.png'), publicLookup),
      /private or local address/,
    )
    await assert.rejects(
      validateRemoteUrl(new URL('http://[fec0::1]/file.png'), publicLookup),
      /private or local address/,
    )
    await assert.rejects(
      validateRemoteUrl(new URL('https://internal.example/file.png'), async () => ['0:0:0:0:0:5efe:7f00:1']),
      /private or local address/,
    )
  })

  it('allows public IPv4 embeddings through compatible, NAT64, and 6to4 forms', async () => {
    await validateRemoteUrl(new URL('http://[::8c52:d822]/file.png'), publicLookup)
    await validateRemoteUrl(new URL('https://cdn.example/file.png'), async () => ['::5db8:d822'])
    await validateRemoteUrl(new URL('https://cdn.example/file.png'), async () => ['64:ff9b:1::5db8:d822'])
    await validateRemoteUrl(new URL('http://[2002:5db8:d822::]/file.png'), publicLookup)
    // DNS64 through a /64 translator carved out of the local-use prefix: every layout
    // decodes to a public address, so the extra offsets must not over-block.
    await validateRemoteUrl(new URL('https://cdn.example/file.png'), async () => ['64:ff9b:1:aaaa:5d:b8d8:2200:0'])
  })

  it('revalidates redirect targets before following them', async () => {
    const fetchImpl = async () =>
      new Response(null, {
        status: 302,
        headers: { location: 'http://127.0.0.1/private.png' },
      })

    await assert.rejects(
      fetchUploadSource('https://example.com/image.png', {
        label: 'image_url',
        fallbackContentType: 'image/png',
        fallbackFilename: 'image.png',
        timeoutMs: 1000,
        fetchImpl: fetchImpl as typeof fetch,
        lookupAddresses: publicLookup,
      }),
      /private or local address/,
    )
  })

  it('rejects responses larger than the configured byte limit', async () => {
    const fetchImpl = async () =>
      new Response('abcdef', {
        status: 200,
        headers: { 'content-type': 'image/png', 'content-length': '6' },
      })

    await assert.rejects(
      fetchUploadSource('https://example.com/image.png', {
        label: 'image_url',
        fallbackContentType: 'image/png',
        fallbackFilename: 'image.png',
        timeoutMs: 1000,
        maxBytes: 5,
        allowedContentTypes: ['image/'],
        fetchImpl: fetchImpl as typeof fetch,
        lookupAddresses: publicLookup,
      }),
      /larger than 5 bytes/,
    )
  })

  it('rejects unexpected content types when a tool constrains them', async () => {
    const fetchImpl = async () =>
      new Response('hello', {
        status: 200,
        headers: { 'content-type': 'text/html' },
      })

    await assert.rejects(
      fetchUploadSource('https://example.com/image.png', {
        label: 'image_url',
        fallbackContentType: 'image/png',
        fallbackFilename: 'image.png',
        timeoutMs: 1000,
        allowedContentTypes: ['image/'],
        fetchImpl: fetchImpl as typeof fetch,
        lookupAddresses: publicLookup,
      }),
      /unsupported content-type/,
    )
  })

  it('rejects generic octet-stream bodies that do not match allowed file signatures', async () => {
    const fetchImpl = async () =>
      new Response('not an image', {
        status: 200,
        headers: { 'content-type': 'application/octet-stream' },
      })

    await assert.rejects(
      fetchUploadSource('https://example.com/image.png', {
        label: 'image_url',
        fallbackContentType: 'image/png',
        fallbackFilename: 'image.png',
        timeoutMs: 1000,
        allowedContentTypes: ['image/'],
        fetchImpl: fetchImpl as typeof fetch,
        lookupAddresses: publicLookup,
      }),
      /unsupported content-type/,
    )
  })

  it('allows generic octet-stream only when magic bytes match an allowed family', async () => {
    const fetchImpl = async () =>
      new Response(pngBytes, {
        status: 200,
        headers: { 'content-type': 'application/octet-stream' },
      })

    const source = await fetchUploadSource('https://example.com/image.png', {
      label: 'image_url',
      fallbackContentType: 'image/png',
      fallbackFilename: 'image.png',
      timeoutMs: 1000,
      allowedContentTypes: ['image/'],
      fetchImpl: fetchImpl as typeof fetch,
      lookupAddresses: publicLookup,
    })

    assert.equal(source.buffer.subarray(0, 4).equals(pngBytes.subarray(0, 4)), true)
  })

  it('uses a validated resolved address for the actual default request', async () => {
    const pinned: string[] = []
    const source = await fetchUploadSource('https://assets.example/image.png', {
      label: 'image_url',
      fallbackContentType: 'image/png',
      fallbackFilename: 'image.png',
      timeoutMs: 1000,
      allowedContentTypes: ['image/'],
      lookupAddresses: publicLookup,
      pinnedFetchImpl: async (url, address) => {
        pinned.push(`${url.hostname}:${address}`)
        return new Response(pngBytes, {
          status: 200,
          headers: { 'content-type': 'application/octet-stream' },
        })
      },
    })

    assert.deepEqual(pinned, ['assets.example:93.184.216.34'])
    assert.equal(source.filename, 'image.png')
  })

  it('strips IPv6 brackets and omits SNI for an IP literal URL', () => {
    const options = pinnedRequestOptions(new URL('https://[2606:4700::1111]:8443/a.png'), '2606:4700::1111', new AbortController().signal)

    assert.equal(options.hostname, '2606:4700::1111')
    assert.equal(options.servername, undefined)
    assert.deepEqual(options.headers, { Host: '[2606:4700::1111]:8443' })
  })

  it('sends the DNS hostname as SNI for a regular hostname URL', () => {
    const options = pinnedRequestOptions(new URL('https://assets.example/a.png'), '93.184.216.34', new AbortController().signal)

    assert.equal(options.hostname, 'assets.example')
    assert.equal(options.servername, 'assets.example')
  })
})

describe('inline data URL uploads', () => {
  it('decodes a base64 data URL without touching the network', async () => {
    const url = `data:image/png;base64,${pngBytes.toString('base64')}`
    const source = await fetchUploadSource(url, { ...inlineOpts })

    assert.equal(source.buffer.equals(pngBytes), true)
    assert.equal(source.contentType, 'image/png')
    assert.equal(source.filename, 'image.png')
  })

  it('decodes a percent-encoded plain data URL', async () => {
    const source = await fetchUploadSource('data:text/plain,hello%20world', {
      ...inlineOpts,
      fallbackContentType: 'text/plain',
      allowedContentTypes: ['text/'],
    })

    assert.equal(source.buffer.toString('utf8'), 'hello world')
    assert.equal(source.contentType, 'text/plain')
  })

  it('falls back to magic bytes when the data URL omits a media type', async () => {
    const source = await fetchUploadSource(`data:;base64,${pngBytes.toString('base64')}`, {
      ...inlineOpts,
      allowedContentTypes: ['image/'],
    })

    assert.equal(source.buffer.equals(pngBytes), true)
  })

  it('honours the byte budget and empty-body rules for inline sources', async () => {
    await assert.rejects(
      fetchUploadSource(`data:image/png;base64,${pngBytes.toString('base64')}`, { ...inlineOpts, maxBytes: 4 }),
      /larger than 4 bytes/,
    )
    await assert.rejects(fetchUploadSource('data:image/png;base64,', inlineOpts), /empty response body/)
  })

  it('rejects an inline payload whose declared type is not allowed', async () => {
    await assert.rejects(
      fetchUploadSource('data:text/html,hi', { ...inlineOpts, allowedContentTypes: ['image/'] }),
      /unsupported content-type/,
    )
  })

  it('decodes only data URLs and leaves everything else to the network path', () => {
    assert.equal(decodeDataUrl('https://example.com/x.png'), undefined)
    assert.equal(decodeDataUrl('file:///etc/passwd'), undefined)
    assert.equal(decodeDataUrl('data:,plain')?.buffer.toString('utf8'), 'plain')
  })

  it('decodes binary bytes from a base64 data URL', () => {
    const payload = Buffer.from([0xfb, 0xff, 0x3e, 0x3d])
    const decoded = decodeDataUrl(`data:application/octet-stream;base64,${payload.toString('base64')}`)
    assert.equal(decoded?.buffer.equals(payload), true)
  })

  it('percent-decodes base64 before decoding its binary payload', () => {
    const payload = Buffer.from([0xfb, 0xff, 0x3e, 0x3d])
    const encoded = encodeURIComponent(payload.toString('base64'))
    assert.match(encoded, /%2B/)
    assert.match(encoded, /%2F/)
    assert.match(encoded, /%3D/)
    assert.deepEqual(decodeDataUrl(`data:application/octet-stream;base64,${encoded}`)?.buffer, payload)
  })

  it('preserves all percent-encoded byte values without UTF-8 conversion', () => {
    const payload = Buffer.from(Array.from({ length: 256 }, (_, i) => i))
    const encoded = [...payload].map((byte) => `%${byte.toString(16).padStart(2, '0')}`).join('')
    assert.deepEqual(decodeDataUrl(`data:application/octet-stream,${encoded}`)?.buffer, payload)
    assert.deepEqual(decodeDataUrl('data:text/plain;charset=iso-8859-1,caf%E9')?.buffer, Buffer.from('636166e9', 'hex'))
  })

  it('decodes percent escapes once while preserving plus signs and invalid escapes', () => {
    const decoded = decodeDataUrl('data:text/plain,%2520+%00%ff%GG%2%')
    assert.deepEqual(decoded?.buffer, Buffer.concat([Buffer.from('%20+'), Buffer.from([0, 255]), Buffer.from('%GG%2%')]))
    assert.deepEqual(decodeDataUrl('data:text/plain,café')?.buffer, Buffer.from('café'))
  })

  it('accepts case-insensitive data schemes and excludes URL fragments', () => {
    assert.deepEqual(decodeDataUrl('DaTa:text/plain,hello%23world#fragment')?.buffer, Buffer.from('hello#world'))
    assert.deepEqual(decodeDataUrl('data:text/plain;BASE64,aGk=#fragment')?.buffer, Buffer.from('hi'))
    assert.deepEqual(decodeDataUrl('data:text/plain,a?b#fragment')?.buffer, Buffer.from('a?b'))
  })

  it('accepts unpadded and whitespace-containing base64', () => {
    assert.deepEqual(decodeDataUrl('data:text/plain;base64,aGk')?.buffer, Buffer.from('hi'))
    assert.deepEqual(decodeDataUrl('data:text/plain;base64,aG%20k%3D%0A')?.buffer, Buffer.from('hi'))
    assert.deepEqual(decodeDataUrl('data:text/plain; base64,aGk=')?.buffer, Buffer.from('hi'))
  })

  it('rejects malformed base64 instead of silently uploading partial bytes', async () => {
    for (const payload of ['a', 'aGk===', 'aGk!stuff', '%FF', 'aGk%GG', '-_8=']) {
      await assert.rejects(
        fetchUploadSource(`data:image/png;base64,${payload}`, inlineOpts),
        /malformed base64 payload/,
      )
    }
    assert.throws(() => decodeDataUrl('data:text/plain'), /missing comma/)
  })
})

describe('declared content-type downgrade', () => {
  const spoof = (body: Buffer) => async () =>
    new Response(body, { status: 200, headers: { 'content-type': 'application/octet-stream' } })
  const opts = {
    label: 'image_url',
    fallbackContentType: 'image/png',
    fallbackFilename: 'image.png',
    timeoutMs: 1000,
    allowedContentTypes: ['image/'],
    lookupAddresses: publicLookup,
  }

  it('accepts octet-stream whose first bytes match an allowed signature, even when the rest does not', async () => {
    // 'RIFF' at 0 and 'WEBP' at 8, but the rest is nothing like a WebP.
    const fake = Buffer.concat([Buffer.from('RIFF'), Buffer.alloc(4), Buffer.from('WEBP'), Buffer.from('<<< not webp')])
    assert.equal(fake.subarray(8, 12).toString('ascii'), 'WEBP')

    const source = await fetchUploadSource('https://example.com/x.png', { ...opts, fetchImpl: spoof(fake) as typeof fetch })
    assert.equal(source.buffer.equals(fake), true)
  })

  it('accepts octet-stream with an allowed PNG signature', async () => {
    const fetchImpl = async () =>
      new Response(pngBytes, { status: 200, headers: { 'content-type': 'application/octet-stream' } })

    const source = await fetchUploadSource('https://example.com/x.png', { ...opts, fetchImpl: fetchImpl as typeof fetch })
    assert.equal(source.buffer.equals(pngBytes), true)
  })

  it('still fails an octet-stream body with no allowed signature at all', async () => {
    const fetchImpl = async () =>
      new Response('plain text here', { status: 200, headers: { 'content-type': 'application/octet-stream' } })

    await assert.rejects(
      fetchUploadSource('https://example.com/x.png', { ...opts, fetchImpl: fetchImpl as typeof fetch }),
      /unsupported content-type/,
    )
  })

  it('accepts octet-stream verbatim when the allowlist names it', async () => {
    const fetchImpl = async () =>
      new Response('anything', { status: 200, headers: { 'content-type': 'application/octet-stream' } })

    const source = await fetchUploadSource('https://example.com/x.bin', {
      ...opts,
      allowedContentTypes: ['application/octet-stream'],
      fetchImpl: fetchImpl as typeof fetch,
    })
    assert.equal(source.buffer.toString('utf8'), 'anything')
  })
})
