'use strict'
const { generate } = require('./coordinator/ollama-client.js')

module.exports = async function ollamaText({ prompt, agentPrompt, signal }) {
  const model = process.env.ADA_CORE_OLLAMA_MODEL
  if (!model || !/^[a-zA-Z0-9_.:/-]+$/.test(model) || /-cloud(?:$|:)|:cloud$/i.test(model)) {
    throw new Error('Modèle Ollama local requis dans ADA_CORE_OLLAMA_MODEL')
  }
  const url = new URL(process.env.ADA_CORE_OLLAMA_URL || 'http://127.0.0.1:11434')
  if (url.protocol !== 'http:' || !['127.0.0.1', '[::1]'].includes(url.hostname) || url.username || url.password ||
      url.pathname !== '/' || url.search || url.hash) throw new Error('Adresse Ollama HTTP locale requise')
  const result = await generate({
    model, prompt, system: agentPrompt || '', stream: false, options: { num_predict: 192 },
  }, { url: url.origin, signal, timeout: 120000 })
  if (result.done !== true || typeof result.response !== 'string' || !result.response.trim()) {
    throw new Error('Résultat Ollama non confirmé')
  }
  return {
    summary: result.response,
    tokens: (Number(result.prompt_eval_count) || 0) + (Number(result.eval_count) || 0),
    outputs: { finalMessage: result.response.slice(0, 2000), files: [] },
  }
}
