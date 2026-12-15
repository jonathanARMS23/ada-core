'use strict'
/**
 * coordinator/mcp-catalog.js — Catalogue MCP statique (source unique).
 *
 * Servi par la méthode RPC `mcp.registry` (control-handlers.js), consommé par le
 * Desktop et l'UI, et compté par scripts/generate-capability-matrix.js (chiffre
 * « serveurs MCP » du README). Fusion (2026-10-08, A09) de l'ancien gabarit
 * `mcp/mcp-servers.json` (jamais installé) : les entrées absentes du catalogue
 * y ont été ajoutées ; `env` ne porte que des clés (valeurs vides = à renseigner).
 * Lecture seule, validé à l'usage par `mcp.add` (validateMcpCommand).
 */

const MCP_CATALOG = [
    { id: 'filesystem', name: 'Filesystem', description: 'Accès fichiers local', command: 'npx', args: ['-y', '@modelcontextprotocol/server-filesystem', '/tmp'], env: {}, tags: ['filesystem', 'local'], version: '0.6.2' },
    { id: 'github', name: 'GitHub', description: 'API GitHub — issues, PRs, repos', command: 'npx', args: ['-y', '@modelcontextprotocol/server-github'], env: { GITHUB_TOKEN: '' }, tags: ['github', 'git'], version: '0.6.2' },
    { id: 'postgres', name: 'PostgreSQL', description: 'Accès base PostgreSQL', command: 'npx', args: ['-y', '@modelcontextprotocol/server-postgres', 'postgresql://localhost/mydb'], env: {}, tags: ['database', 'sql'], version: '0.6.2' },
    { id: 'fetch', name: 'Fetch', description: 'Requêtes HTTP depuis les agents', command: 'npx', args: ['-y', '@modelcontextprotocol/server-fetch'], env: {}, tags: ['http', 'web'], version: '0.6.2' },
    { id: 'brave-search', name: 'Brave Search', description: 'Recherche web via Brave', command: 'npx', args: ['-y', '@modelcontextprotocol/server-brave-search'], env: { BRAVE_API_KEY: '' }, tags: ['search', 'web'], version: '0.6.2' },
    { id: 'sqlite', name: 'SQLite', description: 'Accès base SQLite locale', command: 'npx', args: ['-y', '@modelcontextprotocol/server-sqlite', './data.db'], env: {}, tags: ['database', 'sql'], version: '0.6.2' },
    { id: 'memory', name: 'Memory', description: 'Mémoire persistante entre sessions', command: 'npx', args: ['-y', '@modelcontextprotocol/server-memory'], env: {}, tags: ['memory'], version: '0.6.2' },
    { id: 'git', name: 'Git', description: 'Opérations Git sur repos locaux', command: 'npx', args: ['-y', '@modelcontextprotocol/server-git', '--repository', '.'], env: {}, tags: ['git', 'vcs'], version: '0.6.2' },
    { id: 'slack', name: 'Slack', description: 'Messages et canaux Slack', command: 'npx', args: ['-y', '@modelcontextprotocol/server-slack'], env: { SLACK_BOT_TOKEN: '', SLACK_TEAM_ID: '' }, tags: ['slack', 'messaging'], version: '0.6.2' },
    { id: 'sequential-thinking', name: 'Sequential Thinking', description: 'Résolution structurée', command: 'npx', args: ['-y', '@modelcontextprotocol/server-sequential-thinking'], env: {}, tags: ['reasoning', 'ai'], version: '0.6.2' },
    { id: 'linear', name: 'Linear', description: 'Issues et projets Linear', command: 'npx', args: ['-y', 'linear-mcp-server'], env: { LINEAR_API_KEY: '' }, tags: ['linear', 'pm'], version: '1.0.0' },
    { id: 'notion', name: 'Notion', description: 'Pages et bases Notion', command: 'npx', args: ['-y', 'notion-mcp-server'], env: { NOTION_API_KEY: '' }, tags: ['notion', 'knowledge'], version: '1.0.0' },
  { id: 'supabase', name: 'Supabase', description: 'Projets, tables et SQL Supabase', command: 'npx', args: ['-y', '@supabase/mcp-server-supabase@latest'], env: { SUPABASE_URL: '', SUPABASE_SERVICE_KEY: '' }, tags: ['database', 'supabase'], version: 'latest' },
  { id: 'playwright', name: 'Playwright', description: 'Pilotage de navigateur et tests E2E', command: 'npx', args: ['-y', '@playwright/mcp@latest'], env: { PLAYWRIGHT_HEADLESS: 'true' }, tags: ['browser', 'testing'], version: 'latest' },
  { id: 'docker', name: 'Docker', description: 'Conteneurs et images Docker', command: 'npx', args: ['-y', 'mcp-server-docker'], env: {}, tags: ['docker', 'devops'], version: 'latest' },
  { id: 'sentry', name: 'Sentry', description: 'Issues et erreurs Sentry', command: 'npx', args: ['-y', '@sentry/mcp-server-sentry@latest'], env: { SENTRY_AUTH_TOKEN: '', SENTRY_ORG: '' }, tags: ['monitoring', 'sentry'], version: 'latest' },
  { id: 'aws', name: 'AWS Documentation', description: 'Documentation AWS', command: 'npx', args: ['-y', '@aws/mcp-server-aws-documentation'], env: { AWS_ACCESS_KEY_ID: '', AWS_SECRET_ACCESS_KEY: '', AWS_DEFAULT_REGION: 'eu-west-3' }, tags: ['aws', 'cloud'], version: 'latest' },
  { id: '21st-dev-magic', name: '21st.dev Magic', description: 'Génération de composants UI (clé API : https://21st.dev/magic/console)', command: 'npx', args: ['-y', '@21st-dev/magic@latest'], env: { API_KEY: '' }, tags: ['ui', 'design'], version: 'latest' },
]

module.exports = { MCP_CATALOG }
