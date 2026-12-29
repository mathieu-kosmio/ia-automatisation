/* Recette des formulaires avec Brevo simulé : aucun appel réseau extérieur.
   Lancer : node --test tests/formulaires.test.js                            */
'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const net = require('node:net');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');

const RACINE = path.join(__dirname, '..');
const pause = (ms) => new Promise((r) => setTimeout(r, ms));

function portLibre() {
  return new Promise((ok) => {
    const s = net.createServer();
    s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => ok(p)); });
  });
}

/* Faux Brevo (et faux Turnstile) : enregistre chaque appel reçu. */
async function fauxBrevo() {
  const etat = { appels: [], existants: new Set(), mailsEnEchec: 0, turnstileOk: true, delai: 0 };
  const srv = http.createServer((req, res) => {
    let raw = '';
    req.on('data', (c) => { raw += c; });
    req.on('end', async () => {
      if (etat.delai) await pause(etat.delai);
      const repondre = (code, obj) => { res.writeHead(code, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(obj || {})); };
      if (req.url === '/turnstile') {
        etat.appels.push({ m: req.method, url: req.url, corps: Object.fromEntries(new URLSearchParams(raw)) });
        return repondre(200, { success: etat.turnstileOk && new URLSearchParams(raw).get('response') === 'reponse-valide' });
      }
      const corps = raw ? JSON.parse(raw) : null;
      etat.appels.push({ m: req.method, url: req.url, corps });
      if (req.url === '/v3/contacts' && req.method === 'POST') {
        if (etat.existants.has(corps.email)) return repondre(400, { code: 'duplicate_parameter', message: 'Contact already exist' });
        etat.existants.add(corps.email);
        return repondre(201, { id: 1 });
      }
      if (req.url === '/v3/smtp/email') {
        if (corps.to[0].email !== 'notif@test.local' && etat.mailsEnEchec > 0) { etat.mailsEnEchec -= 1; return repondre(500, { message: 'panne' }); }
        return repondre(201, { messageId: 'x' });
      }
      if (req.url === '/v3/contacts/doubleOptinConfirmation') return repondre(204);
      if (req.url === '/v3/account') return repondre(200, {});
      repondre(404, { message: 'inconnu' });
    });
  });
  await new Promise((ok) => srv.listen(0, '127.0.0.1', ok));
  etat.port = srv.address().port;
  etat.fermer = () => new Promise((ok) => srv.close(ok));
  etat.vers = (chemin) => etat.appels.filter((a) => a.url === chemin);
  etat.mails = (dest) => etat.vers('/v3/smtp/email').filter((a) => (dest === 'notif') === (a.corps.to[0].email === 'notif@test.local'));
  return etat;
}

let compteurIp = 0;
async function demarrer(env, dossier) {
  const brevo = await fauxBrevo();
  const port = await portLibre();
  const etatDir = dossier || fs.mkdtempSync(path.join(os.tmpdir(), 'perfia-test-'));
  const proc = spawn(process.execPath, ['server.js'], {
    cwd: RACINE,
    env: Object.assign({
      PATH: process.env.PATH, PORT: String(port), STATE_DIR: etatDir,
      BREVO_API_KEY: 'cle-de-test', BREVO_API_URL: 'http://127.0.0.1:' + brevo.port + '/v3',
      NEWSLETTER_BREVO_API_KEY: 'cle-nl-de-test', NEWSLETTER_LIST_ID: '5', NEWSLETTER_TEMPLATE_ID: '9',
      NOTIFY_EMAIL: 'notif@test.local', SITE_URL: 'http://127.0.0.1:' + port,
      PREUVE_AGE_MIN_MS: '150', LIMITE_PAR_IP: '5'
    }, env || {}),
    stdio: ['ignore', 'pipe', 'pipe']
  });
  let journal = '';
  proc.stdout.on('data', (c) => { journal += c; });
  proc.stderr.on('data', (c) => { journal += c; });
  const base = 'http://127.0.0.1:' + port;
  for (let i = 0; i < 100; i++) {
    try { if ((await fetch(base + '/api/health')).ok) break; } catch (e) { await pause(50); }
  }
  const s = { base, brevo, etatDir, journal: () => journal };
  s.arreter = async () => {
    proc.kill('SIGTERM');
    await new Promise((ok) => proc.on('exit', ok));
    await brevo.fermer();
  };
  s.jeton = async (ip) => {
    const r = await fetch(base + '/api/challenge', { headers: { 'X-Forwarded-For': ip || '198.51.100.250' } });
    return (await r.json()).jeton;
  };
  /* Envoi comme le fait la page : jeton demandé, court délai, puis POST. */
  s.envoyer = async (chemin, corps, opt) => {
    opt = opt || {};
    const ip = opt.ip || ('203.0.113.' + (compteurIp = (compteurIp % 250) + 1));
    const donnees = Object.assign({}, corps);
    if (opt.jeton !== null) {
      donnees.jeton = opt.jeton || await s.jeton(ip);
      if (!opt.sansAttente) await pause(200);
    }
    const headers = { 'Content-Type': 'application/json', 'X-Forwarded-For': opt.xff || ip };
    if (opt.origine !== null) headers.Origin = opt.origine || base;
    const r = await fetch(base + chemin, { method: 'POST', headers, body: JSON.stringify(donnees) });
    let j = null;
    try { j = await r.json(); } catch (e) { j = null; }
    return { code: r.status, corps: j };
  };
  return s;
}

const ETUDE = { kind: 'etude', firstname: 'Camille', email: 'camille@scierie-test.fr' };
const DIAG = {
  kind: 'choix-ia', firstname: 'Jean-Noël', email: 'jn@charpente-test.fr', company: 'Charpentes du Sud',
  result: {
    topName: 'Mistral Le Chat', topTag: 'Éditeur français, données traitées en Europe',
    topBudget: 'environ 15 € par personne et par mois pour la formule Pro, environ 25 € pour la formule équipe.',
    altNames: 'ChatGPT Business et Claude (offre Team)', gainAbo: 12, gainAuto: 40,
    reasons: ['Vos données restent traitées en Europe.'], answers: [{ q: 'Votre suite bureautique ?', a: 'Microsoft 365' }]
  }
};

test('demande légitime : étude, diagnostic et newsletter fonctionnent', async () => {
  const s = await demarrer();
  try {
    const r = await s.envoyer('/api/lead', ETUDE);
    assert.deepEqual([r.code, r.corps], [200, { ok: true }]);
    const contact = s.brevo.vers('/v3/contacts');
    assert.equal(contact.length, 1);
    assert.equal(contact[0].corps.updateEnabled, false);
    assert.equal(s.brevo.mails('notif').length, 1);
    assert.equal(s.brevo.mails('prospect').length, 1);
    assert.equal(s.brevo.mails('prospect')[0].corps.to[0].email, 'camille@scierie-test.fr');

    const d = await s.envoyer('/api/lead', DIAG);
    assert.equal(d.code, 200);
    assert.match(s.brevo.mails('prospect')[1].corps.subject, /Mistral Le Chat/);

    const n = await s.envoyer('/api/newsletter', { email: 'lea@menuiserie-test.fr', prenom: 'Léa', metier: 'Menuiserie, agencement', site: '' });
    assert.equal(n.code, 200);
    assert.equal(s.brevo.vers('/v3/contacts/doubleOptinConfirmation').length, 1);
    assert.doesNotMatch(s.journal(), /@/, 'aucune adresse email dans les journaux');
  } finally { await s.arreter(); }
});

test('sans preuve antirobot valide : aucun email ni contact', async () => {
  const s = await demarrer();
  try {
    assert.equal((await s.envoyer('/api/lead', ETUDE, { jeton: null })).code, 403);
    assert.equal((await s.envoyer('/api/lead', ETUDE, { jeton: 'abc.def' })).code, 403);
    assert.equal((await s.envoyer('/api/newsletter', { email: 'lea@menuiserie-test.fr' }, { jeton: null })).code, 403);
    const trop = await s.envoyer('/api/lead', ETUDE, { sansAttente: true });
    assert.deepEqual([trop.code, trop.corps.motif], [403, 'trop-rapide']);
    assert.equal(s.brevo.appels.length, 0);
  } finally { await s.arreter(); }
});

test('preuve expirée ou rejouée : demande refusée', async () => {
  const s = await demarrer({ PREUVE_AGE_MAX_MS: '600' });
  try {
    const j = await s.jeton();
    await pause(200);
    assert.equal((await s.envoyer('/api/lead', ETUDE, { jeton: j, sansAttente: true })).code, 200);
    const rejeu = await s.envoyer('/api/lead', Object.assign({}, ETUDE, { email: 'autre@scierie-test.fr' }), { jeton: j, sansAttente: true });
    assert.deepEqual([rejeu.code, rejeu.corps.motif], [403, 'rejouee']);

    const vieux = await s.jeton();
    await pause(700);
    const exp = await s.envoyer('/api/lead', Object.assign({}, ETUDE, { email: 'tard@scierie-test.fr' }), { jeton: vieux, sansAttente: true });
    assert.deepEqual([exp.code, exp.corps.motif], [403, 'expiree']);
    assert.equal(s.brevo.vers('/v3/contacts').length, 1);
  } finally { await s.arreter(); }
});

test('un jeton ne survit pas à un redémarrage, la déduplication si', async () => {
  const s = await demarrer();
  const j = await s.jeton();
  assert.equal((await s.envoyer('/api/lead', ETUDE)).code, 200);
  await s.arreter();
  const s2 = await demarrer({}, s.etatDir);
  try {
    await pause(200);
    assert.equal((await s2.envoyer('/api/lead', Object.assign({}, ETUDE, { email: 'b@scierie-test.fr' }), { jeton: j, sansAttente: true })).code, 403);
    assert.equal((await s2.envoyer('/api/lead', ETUDE)).code, 200);
    assert.equal(s2.brevo.appels.length, 0, 'la demande déjà traitée avant le redémarrage ne repart pas');
    assert.doesNotMatch(fs.readFileSync(path.join(s.etatDir, 'etat.json'), 'utf8'), /@/, 'aucune adresse dans le fichier d\'état');
  } finally { await s2.arreter(); }
});

test('soumissions répétées ou simultanées pour le même email : une seule traitée', async () => {
  const s = await demarrer();
  try {
    s.brevo.delai = 80;
    const variantes = ['paul.durand@gmail.com', 'pauldurand@gmail.com', 'Paul.Durand+bois@GMAIL.com', 'p.a.u.l.durand@googlemail.com', 'paul.durand@gmail.com'];
    const rs = await Promise.all(variantes.map((email) => s.envoyer('/api/lead', { kind: 'etude', firstname: 'Paul', email })));
    assert.deepEqual(rs.map((r) => r.code), [200, 200, 200, 200, 200]);
    const encore = await s.envoyer('/api/lead', { kind: 'etude', firstname: 'Autre prénom', email: 'paul.durand@gmail.com' });
    assert.equal(encore.code, 200);
    assert.equal(s.brevo.vers('/v3/contacts').length, 1);
    assert.equal(s.brevo.mails('notif').length, 1);
    assert.equal(s.brevo.mails('prospect').length, 1);
  } finally { await s.arreter(); }
});

test('volume dépassé : arrêt des appels Brevo, une seule alerte interne', async () => {
  const s = await demarrer({ LIMITE_PAR_HEURE: '3', LIMITE_PAR_JOUR: '3' });
  try {
    for (let i = 0; i < 3; i++) assert.equal((await s.envoyer('/api/lead', { kind: 'etude', firstname: 'Test', email: 'v' + i + '@scierie-test.fr' })).code, 200);
    const avant = s.brevo.appels.length;
    for (let i = 3; i < 6; i++) {
      const r = await s.envoyer('/api/lead', { kind: 'etude', firstname: 'Test', email: 'v' + i + '@scierie-test.fr' });
      assert.deepEqual([r.code, r.corps.error], [429, 'volume']);
    }
    await pause(150);
    const apres = s.brevo.appels.slice(avant);
    assert.equal(apres.length, 1, 'seule l\'alerte interne part');
    assert.match(apres[0].corps.subject, /plafond atteint/);
    assert.equal(apres[0].corps.to[0].email, 'notif@test.local');
    assert.equal(s.brevo.vers('/v3/contacts').length, 3);
  } finally { await s.arreter(); }
});

test('plafond global tous formulaires confondus', async () => {
  const s = await demarrer({ LIMITE_GLOBALE_PAR_JOUR: '2' });
  try {
    assert.equal((await s.envoyer('/api/lead', ETUDE)).code, 200);
    assert.equal((await s.envoyer('/api/lead', DIAG)).code, 200);
    assert.equal((await s.envoyer('/api/newsletter', { email: 'lea@menuiserie-test.fr' })).code, 429);
    assert.equal(s.brevo.vers('/v3/contacts/doubleOptinConfirmation').length, 0);
  } finally { await s.arreter(); }
});

test('contact existant non vérifié : aucun attribut ni abonnement modifié', async () => {
  const s = await demarrer();
  try {
    s.brevo.existants.add('camille@scierie-test.fr');
    assert.equal((await s.envoyer('/api/lead', ETUDE)).code, 200);
    const versContacts = s.brevo.appels.filter((a) => a.url.indexOf('/v3/contacts') === 0);
    assert.equal(versContacts.length, 1);
    assert.deepEqual([versContacts[0].m, versContacts[0].corps.updateEnabled], ['POST', false]);
    assert.match(s.brevo.mails('notif')[0].corps.htmlContent, /déjà présent dans Brevo/);
  } finally { await s.arreter(); }
});

test('échec Brevo puis nouvel essai : ni doublon de notification ni de contact', async () => {
  const s = await demarrer();
  try {
    s.brevo.mailsEnEchec = 1;
    assert.equal((await s.envoyer('/api/lead', ETUDE)).code, 502);
    assert.equal((await s.envoyer('/api/lead', ETUDE)).code, 200);
    assert.equal(s.brevo.vers('/v3/contacts').length, 1);
    assert.equal(s.brevo.mails('notif').length, 1);
    assert.equal(s.brevo.mails('prospect').length, 2, 'un essai en échec puis un envoi réussi');
    assert.equal((await s.envoyer('/api/lead', ETUDE)).code, 200);
    assert.equal(s.brevo.mails('prospect').length, 2);
  } finally { await s.arreter(); }
});

test('après trois échecs, on n\'insiste plus', async () => {
  const s = await demarrer();
  try {
    s.brevo.mailsEnEchec = 99;
    for (let i = 0; i < 5; i++) assert.equal((await s.envoyer('/api/lead', ETUDE)).code, 502);
    assert.equal(s.brevo.mails('prospect').length, 3);
    assert.equal(s.brevo.mails('notif').length, 1);
  } finally { await s.arreter(); }
});

test('champ piège, origine et format : rien ne part', async () => {
  const s = await demarrer();
  try {
    assert.deepEqual((await s.envoyer('/api/lead', Object.assign({ site: 'http://spam.example' }, ETUDE))).corps, { ok: true });
    assert.equal((await s.envoyer('/api/newsletter', { email: 'lea@menuiserie-test.fr', site: 'x' })).code, 200);
    assert.equal((await s.envoyer('/api/lead', ETUDE, { origine: null })).code, 403);
    assert.equal((await s.envoyer('/api/lead', ETUDE, { origine: 'https://autre-site.example' })).code, 403);
    const mauvais = [
      { kind: 'etude', firstname: 'Gagnez 500€ sur www.spam.example', email: 'a@scierie-test.fr' },
      { kind: 'etude', firstname: '<b>Paul</b>', email: 'a@scierie-test.fr' },
      { kind: 'etude', firstname: 'Paul', email: 'pas-une-adresse' },
      { kind: 'etude', firstname: 'Paul', email: 'a@b' },
      { kind: 'etude', firstname: 'Paul', email: ['a@scierie-test.fr'] },
      { kind: 'autre', firstname: 'Paul', email: 'a@scierie-test.fr' },
      { firstname: 'Paul', email: 'a@scierie-test.fr' },
      { kind: 'choix-ia', firstname: 'Paul', email: 'a@scierie-test.fr' },
      Object.assign({}, DIAG, { result: Object.assign({}, DIAG.result, { reasons: ['Offre spéciale sur https://spam.example'] }) }),
      Object.assign({}, DIAG, { result: Object.assign({}, DIAG.result, { topTag: 'Voir spam-site.ru maintenant' }) }),
      Object.assign({}, DIAG, { result: Object.assign({}, DIAG.result, { reasons: 'texte' }) })
    ];
    for (const m of mauvais) assert.equal((await s.envoyer('/api/lead', m)).code, 400, JSON.stringify(m).slice(0, 80));
    assert.equal((await s.envoyer('/api/newsletter', { email: 'lea@menuiserie-test.fr', metier: 'voir www.spam.example' })).code, 400);
    const r = await fetch(s.base + '/api/lead', { method: 'POST', headers: { 'Content-Type': 'text/plain', Origin: s.base }, body: JSON.stringify(ETUDE) });
    assert.equal(r.status, 403);
    assert.equal(s.brevo.appels.length, 0);
  } finally { await s.arreter(); }
});

test('limite par IP : l\'en-tête écrit par le client ne permet pas d\'y échapper', async () => {
  const s = await demarrer();
  try {
    const codes = [];
    for (let i = 0; i < 7; i++) {
      const r = await s.envoyer('/api/lead', { kind: 'etude', firstname: 'Test', email: 'ip' + i + '@scierie-test.fr' },
        { ip: '198.51.100.7', xff: '10.' + i + '.0.1, 198.51.100.7' });
      codes.push(r.code);
    }
    assert.deepEqual(codes, [200, 200, 200, 200, 200, 429, 429]);
    assert.equal(s.brevo.vers('/v3/contacts').length, 5);
  } finally { await s.arreter(); }
});

test('formulaires suspendus : aucun appel Brevo', async () => {
  const s = await demarrer({ FORMULAIRES_SUSPENDUS: '1' });
  try {
    assert.equal((await s.envoyer('/api/lead', ETUDE)).code, 503);
    assert.equal((await s.envoyer('/api/newsletter', { email: 'lea@menuiserie-test.fr' })).code, 503);
    assert.equal(s.brevo.appels.length, 0);
  } finally { await s.arreter(); }
});

test('Turnstile activé : réponse absente ou refusée bloque, réponse valide passe', async () => {
  const s2 = await demarrerAvecTurnstile();
  try {
    const d = await (await fetch(s2.base + '/api/challenge')).json();
    assert.equal(d.turnstile, 'cle-site');
    const sans = await s2.envoyer('/api/lead', ETUDE);
    assert.deepEqual([sans.code, sans.corps.motif], [403, 'turnstile']);
    assert.equal((await s2.envoyer('/api/lead', Object.assign({ turnstile: 'fausse' }, ETUDE))).code, 403);
    assert.equal(s2.brevo.vers('/v3/contacts').length, 0);
    assert.equal((await s2.envoyer('/api/lead', Object.assign({ turnstile: 'reponse-valide' }, ETUDE))).code, 200);
    assert.equal(s2.brevo.vers('/turnstile').slice(-1)[0].corps.secret, 'secret-ts');
    assert.equal(s2.brevo.mails('prospect').length, 1);
  } finally { await s2.arreter(); }
});

/* Variante de demarrer() où Turnstile est vérifié auprès du faux serveur. */
async function demarrerAvecTurnstile() {
  const relais = http.createServer((req, res) => {
    let raw = '';
    req.on('data', (c) => { raw += c; });
    req.on('end', async () => {
      const r = await fetch('http://127.0.0.1:' + relais.cible + '/turnstile', { method: 'POST', headers: { 'Content-Type': req.headers['content-type'] }, body: raw });
      res.writeHead(r.status, { 'Content-Type': 'application/json' });
      res.end(await r.text());
    });
  });
  await new Promise((ok) => relais.listen(0, '127.0.0.1', ok));
  const s = await demarrer({ TURNSTILE_SITE_KEY: 'cle-site', TURNSTILE_SECRET_KEY: 'secret-ts', TURNSTILE_VERIFY_URL: 'http://127.0.0.1:' + relais.address().port + '/' });
  relais.cible = s.brevo.port;
  const arreter = s.arreter;
  s.arreter = async () => { await arreter(); await new Promise((ok) => relais.close(ok)); };
  return s;
}

test('fichiers du serveur jamais servis', async () => {
  const s = await demarrer();
  try {
    for (const chemin of ['/lib/protection.js', '/tests/formulaires.test.js', '/server.js', '/%6cib/protection.js']) {
      assert.equal((await fetch(s.base + chemin)).status, 404, chemin);
    }
    assert.equal((await fetch(s.base + '/assets/formulaire.js')).status, 200);
    assert.equal((await fetch(s.base + '/api/challenge', { method: 'POST' })).status, 405);
  } finally { await s.arreter(); }
});

test('aucun texte du diagnostic n\'est refusé par le filtre anti-lien', () => {
  const { sansLien } = require('../lib/validation');
  const page = fs.readFileSync(path.join(RACINE, 'choix-ia.html'), 'utf8');
  /* Référentiels et moteur de scoring : c'est de là que viennent les textes envoyés. */
  const script = page.slice(page.indexOf('1. Référentiel : questions'), page.indexOf('4. Interface'));
  assert.ok(script.length > 10000, 'script du diagnostic retrouvé');
  const refuses = [];
  let n = 0;
  for (const m of script.matchAll(/'((?:[^'\\\n]|\\.)*)'|"((?:[^"\\\n]|\\.)*)"/g)) {
    const t = m[1] !== undefined ? m[1] : m[2];
    /* Seuls comptent les textes rédigés : ni le balisage ni les adresses de pages. */
    if (t.length < 20 || /^</.test(t) || /^[\w-]+\.html$/.test(t)) continue;
    n += 1;
    if (!sansLien(t)) refuses.push(t);
  }
  assert.ok(n > 100, 'textes examinés : ' + n);
  assert.deepEqual(refuses, []);
});
