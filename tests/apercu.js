/* Aperçu local du site avec Brevo simulé : aucun mail ne part, aucun contact n'est créé.
   Lancer : node tests/apercu.js   puis ouvrir http://localhost:8090
   Les appels que le site aurait faits à Brevo se lisent sur http://localhost:8091/appels */
'use strict';

const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const fs = require('node:fs');
const { spawn } = require('node:child_process');

const appels = [];
http.createServer((req, res) => {
  let raw = '';
  req.on('data', (c) => { raw += c; });
  req.on('end', () => {
    res.setHeader('Content-Type', 'application/json; charset=utf-8');
    if (req.url === '/appels') return res.end(JSON.stringify(appels, null, 2));
    let corps = null;
    try { corps = raw ? JSON.parse(raw) : null; } catch (e) { corps = raw; }
    appels.push({ methode: req.method, url: req.url, corps: corps });
    console.log('[faux Brevo]', req.method, req.url);
    if (req.url === '/v3/emailCampaigns' || req.url.indexOf('/v3/emailCampaigns?') === 0) return res.end(JSON.stringify({ campaigns: [] }));
    res.statusCode = req.url === '/v3/contacts/doubleOptinConfirmation' ? 204 : 201;
    res.end(res.statusCode === 204 ? undefined : '{}');
  });
}).listen(8091, '127.0.0.1');

const proc = spawn(process.execPath, ['server.js'], {
  cwd: path.join(__dirname, '..'),
  stdio: 'inherit',
  env: Object.assign({}, process.env, {
    PORT: '8090', SITE_URL: 'http://localhost:8090', NOTIFY_EMAIL: 'notif@test.local',
    STATE_DIR: fs.mkdtempSync(path.join(os.tmpdir(), 'perfia-apercu-')),
    BREVO_API_KEY: 'cle-de-test', BREVO_API_URL: 'http://127.0.0.1:8091/v3',
    NEWSLETTER_BREVO_API_KEY: 'cle-nl-de-test', NEWSLETTER_LIST_ID: '5', NEWSLETTER_TEMPLATE_ID: '9'
  })
});
proc.on('exit', (code) => process.exit(code || 0));
['SIGTERM', 'SIGINT'].forEach((s) => process.on(s, () => proc.kill(s)));
