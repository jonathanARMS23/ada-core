#!/usr/bin/env node
/**
 * workers/dashboard.js — Dashboard HTTP live pour les métriques AI-Dev-Assistant
 *
 * Usage :
 *   node dashboard.js              # port 7821
 *   node dashboard.js --port 8080  # port custom
 *
 * Endpoints :
 *   GET /         → dashboard HTML (auto-refresh 10s)
 *   GET /metrics              → JSON métriques complètes
 *   GET /metrics/prometheus   → Prometheus text format (scraping Grafana/Prometheus)
 *   GET /runs     → JSON liste des runs
 *   GET /health   → { ok: true }
 */

'use strict'

const http = require('node:http')
const { join } = require('node:path')

const CONFIG_DIR = require('./profile-dir.js').resolveConfigDir()

// Parse --port flag
const portArgIdx = process.argv.indexOf('--port')
const portFromFlag = portArgIdx !== -1
  ? process.argv[portArgIdx + 1]
  : (process.argv.find(a => a.startsWith('--port='))?.split('=')[1] ?? null)
const PORT = parseInt(portFromFlag || process.env.AI_DEV_DASHBOARD_PORT || '7821', 10)

const {
  loadRuns, loadRouterState, loadBankState,
  computeRunMetrics, computeRouterMetrics, computeBankMetrics,
  buildPrometheusMetrics, loadTokenMetrics,
} = require('./metrics.js')

// ── Helpers ───────────────────────────────────────────────────────────────────

function gatherData() {
  const runs   = loadRuns()
  const router = loadRouterState()
  const bank   = loadBankState()
  return {
    runMetrics:    computeRunMetrics(runs),
    routerMetrics: computeRouterMetrics(router),
    bankMetrics:   computeBankMetrics(bank),
    rawRuns:       runs,
  }
}

function badge(text, color) {
  const colors = {
    green:  '#22c55e',
    red:    '#ef4444',
    gray:   '#6b7280',
    yellow: '#f59e0b',
    blue:   '#3b82f6',
  }
  const bg = colors[color] || colors.gray
  return `<span style="background:${bg};color:#fff;padding:2px 8px;border-radius:4px;font-size:0.8em;font-weight:600">${text}</span>`
}

// ── HTML generator ────────────────────────────────────────────────────────────

function buildHtml(data) {
  const { runMetrics: run, routerMetrics: router, bankMetrics: bank } = data
  const runRate = run.total ? Math.round(run.completed / run.total * 100) : 0
  const ts = new Date().toISOString().slice(0, 19).replace('T', ' ')

  const css = `
    * { box-sizing: border-box; margin: 0; padding: 0; }
    body { font-family: system-ui, -apple-system, sans-serif; background: #0f172a; color: #e2e8f0; padding: 24px; }
    h1 { font-size: 1.5rem; font-weight: 700; margin-bottom: 4px; }
    .subtitle { color: #94a3b8; font-size: 0.85rem; margin-bottom: 24px; }
    h2 { font-size: 1.1rem; font-weight: 600; margin-bottom: 12px; color: #cbd5e1; border-bottom: 1px solid #1e293b; padding-bottom: 6px; }
    .section { background: #1e293b; border-radius: 10px; padding: 20px; margin-bottom: 20px; }
    table { width: 100%; border-collapse: collapse; font-size: 0.88rem; }
    th { text-align: left; color: #64748b; font-weight: 500; padding: 6px 10px; border-bottom: 1px solid #334155; }
    td { padding: 7px 10px; border-bottom: 1px solid #1a2536; }
    tr:last-child td { border-bottom: none; }
    .num { font-variant-numeric: tabular-nums; color: #93c5fd; }
    .label { color: #94a3b8; }
    .bar-wrap { background: #0f172a; border-radius: 4px; height: 8px; width: 100px; display:inline-block; vertical-align:middle; overflow:hidden; }
    .bar { height: 100%; border-radius: 4px; background: #3b82f6; }
  `

  // Runs section
  let runsRows = `
    <tr><td class="label">Total runs</td><td class="num">${run.total}</td></tr>
    <tr><td class="label">Complétés</td><td>${badge(run.completed + ' (' + runRate + '%)', run.completed > 0 ? 'green' : 'gray')}</td></tr>
    <tr><td class="label">Échoués</td><td>${badge(run.failed, run.failed > 0 ? 'red' : 'gray')}</td></tr>
    <tr><td class="label">Avec erreurs</td><td class="num">${run.errors}</td></tr>
    <tr><td class="label">En cours</td><td>${run.running > 0 ? badge(run.running, 'yellow') : '<span class="num">0</span>'}</td></tr>
    <tr><td class="label">Durée moyenne</td><td class="num">${run.avgDurationMin.toFixed(1)} min</td></tr>
  `

  // Top agents section
  let agentsRows = run.topAgents.length
    ? run.topAgents.map(([agent, count]) => `
        <tr>
          <td>${agent}</td>
          <td class="num">${count}</td>
          <td>${badge('actif', 'green')}</td>
        </tr>`).join('')
    : `<tr><td colspan="3" style="color:#64748b;font-style:italic">Aucune donnée — lancer des runs</td></tr>`

  // Thompson sampling section
  let thompsonRows = router.rows.length
    ? router.rows.map(r => {
        const winBadge = r.winRate >= 70 ? badge(r.winRate + '%', 'green')
          : r.winRate >= 40 ? badge(r.winRate + '%', 'yellow')
          : badge(r.winRate + '%', 'red')
        const barW = Math.round(r.winRate)
        return `
          <tr>
            <td>${r.phase}</td>
            <td>${r.agent}</td>
            <td>${winBadge}</td>
            <td class="num">${r.n}</td>
            <td><div class="bar-wrap"><div class="bar" style="width:${barW}%"></div></div></td>
            <td class="num">${r.alpha}</td>
            <td class="num">${r.beta}</td>
          </tr>`
      }).join('')
    : `<tr><td colspan="7" style="color:#64748b;font-style:italic">Aucune donnée de prior</td></tr>`

  // Bank section
  const bankBadge = bank.successRate >= 70 ? badge(bank.successRate + '%', 'green')
    : bank.successRate >= 40 ? badge(bank.successRate + '%', 'yellow')
    : badge(bank.successRate + '%', 'red')

  let bankPhaseRows = Object.entries(bank.byPhase).length
    ? Object.entries(bank.byPhase)
        .sort((a, b) => b[1].total - a[1].total)
        .map(([phase, p]) => {
          const rate = Math.round(p.success / p.total * 100)
          return `<tr><td>${phase}</td><td class="num">${p.total}</td><td>${badge(rate + '%', rate >= 70 ? 'green' : rate >= 40 ? 'yellow' : 'red')}</td></tr>`
        }).join('')
    : `<tr><td colspan="3" style="color:#64748b;font-style:italic">Aucune trajectoire</td></tr>`

  return `<!DOCTYPE html>
<html lang="fr">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <meta http-equiv="refresh" content="10">
  <title>AI-Dev-Assistant — Dashboard</title>
  <style>${css}</style>
</head>
<body>
  <h1>AI-Dev-Assistant</h1>
  <p class="subtitle">Dashboard métriques &mdash; Mise à jour : ${ts} &mdash; Auto-refresh 10s</p>

  <div class="section">
    <h2>Runs</h2>
    <table>
      <thead><tr><th>Stat</th><th>Valeur</th></tr></thead>
      <tbody>${runsRows}</tbody>
    </table>
  </div>

  <div class="section">
    <h2>Top Agents</h2>
    <table>
      <thead><tr><th>Agent</th><th>Phases complétées</th><th>Statut</th></tr></thead>
      <tbody>${agentsRows}</tbody>
    </table>
  </div>

  <div class="section">
    <h2>Thompson Sampling &mdash; Priors <span style="font-size:0.8em;color:#64748b">(${router.totalUpdates} updates)</span></h2>
    <table>
      <thead><tr><th>Phase</th><th>Agent</th><th>Win%</th><th>n</th><th>Barre</th><th>&alpha;</th><th>&beta;</th></tr></thead>
      <tbody>${thompsonRows}</tbody>
    </table>
  </div>

  <div class="section">
    <h2>ReasoningBank</h2>
    <table>
      <thead><tr><th>Stat</th><th>Valeur</th></tr></thead>
      <tbody>
        <tr><td class="label">Trajectoires totales</td><td class="num">${bank.total}</td></tr>
        <tr><td class="label">Succès</td><td>${badge(bank.success, 'green')}</td></tr>
        <tr><td class="label">Échecs</td><td>${badge(bank.failure, bank.failure > 0 ? 'red' : 'gray')}</td></tr>
        <tr><td class="label">Taux de succès</td><td>${bankBadge}</td></tr>
      </tbody>
    </table>
    <br>
    <table>
      <thead><tr><th>Phase</th><th>Trajectoires</th><th>Taux succès</th></tr></thead>
      <tbody>${bankPhaseRows}</tbody>
    </table>
  </div>

  <script>
    // Double sécurité : meta refresh + JS interval
    setInterval(() => location.reload(), 10000)
  </script>
</body>
</html>`
}

// ── HTTP server ───────────────────────────────────────────────────────────────

if (require.main === module) {
  const server = http.createServer((req, res) => {
    const url = req.url.split('?')[0]

    switch (url) {
      case '/health': {
        res.writeHead(200, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ ok: true, ts: new Date().toISOString() }))
        break
      }

      case '/metrics': {
        try {
          const data = gatherData()
          const payload = {
            runs:   data.runMetrics,
            router: data.routerMetrics,
            bank:   data.bankMetrics,
          }
          res.writeHead(200, { 'Content-Type': 'application/json' })
          res.end(JSON.stringify(payload, null, 2))
        } catch (err) {
          res.writeHead(500, { 'Content-Type': 'application/json' })
          res.end(JSON.stringify({ error: err.message }))
        }
        break
      }

      case '/metrics/prometheus': {
        try {
          const data      = gatherData()
          const tokenData = (() => { try { return loadTokenMetrics() } catch { return null } })()
          const body      = buildPrometheusMetrics(
            data.runMetrics, data.routerMetrics, data.bankMetrics, tokenData
          )
          // Content-Type standard Prometheus exposition format 0.0.4
          res.writeHead(200, { 'Content-Type': 'text/plain; version=0.0.4; charset=utf-8' })
          res.end(body)
        } catch (err) {
          res.writeHead(500, { 'Content-Type': 'text/plain' })
          res.end(`# ERROR: ${err.message}\n`)
        }
        break
      }

      case '/runs': {
        try {
          const data = gatherData()
          res.writeHead(200, { 'Content-Type': 'application/json' })
          res.end(JSON.stringify(data.rawRuns, null, 2))
        } catch (err) {
          res.writeHead(500, { 'Content-Type': 'application/json' })
          res.end(JSON.stringify({ error: err.message }))
        }
        break
      }

      case '/':
      case '/index.html': {
        try {
          const data = gatherData()
          const html = buildHtml(data)
          res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' })
          res.end(html)
        } catch (err) {
          res.writeHead(500, { 'Content-Type': 'text/plain' })
          res.end('Erreur lors de la génération du dashboard : ' + err.message)
        }
        break
      }

      default: {
        res.writeHead(404, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ error: 'Not found', path: url }))
      }
    }
  })

  server.listen(PORT, '127.0.0.1', () => {
    console.log(`\x1b[1m▶ AI-Dev-Assistant Dashboard\x1b[0m`)
    console.log(`  URL     : http://127.0.0.1:${PORT}`)
    console.log(`  /metrics: http://127.0.0.1:${PORT}/metrics`)
    console.log(`  /runs   : http://127.0.0.1:${PORT}/runs`)
    console.log(`  /health : http://127.0.0.1:${PORT}/health`)
    console.log(`\x1b[90m  Auto-refresh toutes les 10s — Ctrl+C pour arrêter\x1b[0m\n`)
  })

  server.on('error', (err) => {
    if (err.code === 'EADDRINUSE') {
      console.error(`\x1b[31mErreur : port ${PORT} déjà utilisé. Essayez --port <autre>\x1b[0m`)
    } else {
      console.error(`\x1b[31mErreur serveur : ${err.message}\x1b[0m`)
    }
    process.exit(1)
  })
} else {
  module.exports = { buildHtml, gatherData }
}
