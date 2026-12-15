'use strict'

const MODEL = 'gpt-4.1-mini'
const URL = 'https://api.openai.com/v1/responses'

async function requestText({ instruction, key }, transport = fetch) {
  const response = await transport(URL, {
    method: 'POST',
    redirect: 'error',
    signal: AbortSignal.timeout(20000),
    headers: { authorization: `Bearer ${key}`, 'content-type': 'application/json' },
    body: JSON.stringify({ model: MODEL, input: instruction, tools: [], store: false, max_output_tokens: 256 }),
  })
  if (!response.ok) {
    await response.body?.cancel()
    return { outcome: 'unconfirmed' }
  }
  // Bound the amount of provider data read, even if a response is malformed.
  const reader = response.body.getReader()
  const chunks = []
  let size = 0
  try {
    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      size += value.length
      if (size > 65536) {
        await reader.cancel()
        return { outcome: 'unconfirmed' }
      }
      chunks.push(value)
    }
  } finally {
    reader.releaseLock()
  }
  const body = JSON.parse(Buffer.concat(chunks).toString('utf8'))
  if (body.status !== 'completed' || typeof body.id !== 'string' || !Array.isArray(body.output)) {
    return { outcome: 'unconfirmed' }
  }
  const text = body.output.filter(item => item?.type === 'message')
    .flatMap(item => Array.isArray(item.content) ? item.content : [])
    .filter(item => item?.type === 'output_text' && typeof item.text === 'string')
    .map(item => item.text).join('\n')
  return { outcome: 'completed', text, responseId: body.id }
}

async function main() {
  let input = ''
  process.stdin.setEncoding('utf8')
  for await (const chunk of process.stdin) {
    input += chunk
    if (input.length > 16384) throw new Error('input limit')
  }
  const result = await requestText(JSON.parse(input))
  process.stdout.write(JSON.stringify(result))
}

module.exports = { requestText }
if (require.main === module) main().catch(() => {
  process.stdout.write(JSON.stringify({ outcome: 'unconfirmed' }))
})
