'use strict'

const { once } = require('node:events')
const http = require('node:http')
const test = require('ava')

const createPingUrl = require('..')

test('cache an URL', async t => {
  const cache = new Map()
  const pingUrl = createPingUrl({ store: cache })
  const targetUrl = 'https://example.com'
  await pingUrl(targetUrl)
  t.true(cache.has(targetUrl))
})

test('default key is the url', async t => {
  const cache = new Map()
  const pingUrl = createPingUrl({ store: cache })

  const targetUrlOne = 'https://example.com/?bar=foo&foo=bar'
  const targetUrlTwo = 'https://example.com/?foo=bar&bar=foo'

  await pingUrl(targetUrlOne)
  await pingUrl(targetUrlTwo)

  t.is(cache.size, 2)
})

test('decoded URL', async t => {
  const cache = new Map()
  const pingUrl = createPingUrl({ store: cache })
  const targetUrl =
    'https://acegikmo.medium.com/the-ever-so-lovely-bézier-curve-eb27514da3bf'

  const value = await pingUrl(targetUrl)
  t.is(
    value.url,
    'https://acegikmo.medium.com/the-ever-so-lovely-b%C3%A9zier-curve-eb27514da3bf'
  )
})

test('follows redirects', async t => {
  const cache = new Map()
  const pingUrl = createPingUrl({ store: cache })

  const value = await pingUrl('https://google.com')
  t.is(value.url, 'https://www.google.com/')
})

test('decorate support', async t => {
  const cache = new Map()
  const pingUrl = createPingUrl({ store: cache }, { value: ({ url }) => url })
  const value = await pingUrl('https://google.com')
  t.is(value, 'https://www.google.com/')
})

test('expose .isReachable', async t => {
  t.truthy(createPingUrl.isReachable)
})

test('.isReachable treats a bare redirect as unfinished', t => {
  t.true(createPingUrl.isReachable({ statusCode: 200 }))
  t.false(createPingUrl.isReachable({ statusCode: 404 }))
  t.false(createPingUrl.isReachable({ statusCode: 302 }))
  t.true(createPingUrl.isReachable({ statusCode: 302, followRedirect: false }))
})

const JSON_BODY = '{"a":1}'

const serveJson = async t => {
  const server = http.createServer((req, res) => {
    if (req.url === '/missing') res.statusCode = 404
    res.end(JSON_BODY)
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  t.teardown(() => server.close())
  return `http://127.0.0.1:${server.address().port}`
}

test('an option got does not know makes the URL not reachable', async t => {
  const url = await serveJson(t)
  const pingUrl = createPingUrl({ store: new Map() })

  const { statusCode } = await pingUrl(url, { unknownOption: true })

  t.is(statusCode, 404)
})

test('a failure is cached without expiration when there is no ttl', async t => {
  const url = await serveJson(t)
  const cache = new Map()
  const pingUrl = createPingUrl({ store: cache })

  await pingUrl(url, { unknownOption: true })
  const { statusCode } = await pingUrl(url)

  t.is(statusCode, 404)
  t.is(JSON.parse(cache.get(url)).expires, null)
})

test('a call in flight for the same URL is shared whatever the options', async t => {
  const url = await serveJson(t)
  const pingUrl = createPingUrl({ store: new Map() })

  const [, { statusCode }] = await Promise.all([
    pingUrl(url, { unknownOption: true }),
    pingUrl(url)
  ])

  t.is(statusCode, 404)
})

test('the body is a buffer whatever responseType says', async t => {
  const url = await serveJson(t)
  const cache = new Map()
  const pingUrl = createPingUrl({ store: cache })
  const opts = { maxBody: Infinity, responseType: 'json' }

  const miss = await pingUrl(url, opts)
  const hit = await pingUrl(url, opts)

  t.deepEqual(miss.body, Buffer.from(JSON_BODY))
  t.deepEqual(hit.body, Buffer.from(JSON_BODY))
})

test('the body holds at most maxBody bytes', async t => {
  const url = await serveJson(t)
  const pingUrl = createPingUrl({ store: new Map() })

  const { body } = await pingUrl(url, { maxBody: 3 })

  t.deepEqual(body, Buffer.from(JSON_BODY.slice(0, 3)))
})

for (const [option, gotOpts] of Object.entries({
  cache: { cache: new Map() },
  'init hook': { hooks: { init: [() => {}] } },
  'afterResponse hook': { hooks: { afterResponse: [res => res] } }
})) {
  test(`maxBody does not cut the body with the ${option}`, async t => {
    const url = await serveJson(t)
    const pingUrl = createPingUrl({ store: new Map() })

    const { body } = await pingUrl(url, { maxBody: 3, ...gotOpts })

    t.deepEqual(body, Buffer.from(JSON_BODY))
  })
}

const replaceBody = response => Object.assign(response, { body: 'replaced' })

const bodyChangingHooks = {
  init: {
    gotOpts: {
      maxBody: 100,
      hooks: { init: [opts => (opts.responseType = 'json')] }
    },
    expected: JSON.parse(JSON_BODY)
  },
  beforeRequest: {
    gotOpts: {
      maxBody: Infinity,
      hooks: {
        beforeRequest: [
          () => ({ statusCode: 200, headers: {}, body: 'replaced' })
        ]
      }
    },
    expected: 'replaced'
  },
  beforeError: {
    path: '/missing',
    gotOpts: {
      maxBody: Infinity,
      hooks: {
        beforeError: [
          error => {
            replaceBody(error.response)
            return error
          }
        ]
      }
    },
    expected: 'replaced'
  },
  afterResponse: {
    gotOpts: { hooks: { afterResponse: [replaceBody] } },
    expected: 'replaced'
  }
}

for (const [hook, testCase] of Object.entries(bodyChangingHooks)) {
  test(`the body is not a buffer when the ${hook} hook changes it`, async t => {
    const { path = '', gotOpts, expected } = testCase
    const url = await serveJson(t)
    const pingUrl = createPingUrl({ store: new Map() })

    const { body } = await pingUrl(url + path, gotOpts)

    t.deepEqual(body, expected)
  })
}

test('resolveBodyOnly has no effect', async t => {
  const url = await serveJson(t)
  const pingUrl = createPingUrl({ store: new Map() })

  const { statusCode } = await pingUrl(url, {
    maxBody: Infinity,
    resolveBodyOnly: true
  })

  t.is(statusCode, 200)
})

test('a failed request has no body', async t => {
  const url = await serveJson(t)
  const pingUrl = createPingUrl({ store: new Map() })

  const { body } = await pingUrl(url, { maxBody: 100, unknownOption: true })

  t.is(body, undefined)
})
