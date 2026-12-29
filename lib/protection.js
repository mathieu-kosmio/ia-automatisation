/* =====================================================================
   Protection des formulaires publics (étude, diagnostic, newsletter)

   Aucun appel à Brevo ne part tant qu'une demande n'a pas franchi, dans
   l'ordre : limite par adresse IP, origine, champ piège, validation,
   preuve antirobot, déduplication, plafonds de volume.

   État conservé dans un fichier (STATE_DIR) : demandes des dernières 24 h
   et compteurs agrégés par jour. Les adresses email n'y figurent jamais en
   clair, seulement sous forme d'empreinte. Le service tourne en une seule
   instance : un fichier suffit, il n'y a pas d'état à partager.

   Variables d'environnement, toutes optionnelles :
     FORM_SECRET               secret des jetons et des empreintes (sinon dérivé des clés Brevo)
     STATE_DIR                 dossier de l'état (sinon dossier temporaire du système)
     LIMITE_PAR_HEURE          demandes acceptées par type et par heure (6)
     LIMITE_PAR_JOUR           demandes acceptées par type et par 24 h (20)
     LIMITE_GLOBALE_PAR_JOUR   demandes acceptées, tous types, par 24 h (40)
     LIMITE_PAR_IP             envois de formulaire par IP et par 10 minutes (5)
     PROXYS_DE_CONFIANCE       nombre de proxys devant le service (1 : Traefik)
     PREUVE_AGE_MIN_MS         âge minimal du jeton à l'envoi (3000)
     TURNSTILE_SITE_KEY, TURNSTILE_SECRET_KEY   active le contrôle Cloudflare Turnstile
   ===================================================================== */

'use strict';

const crypto = require('crypto');
const fs = require('fs');
const net = require('net');
const os = require('os');
const path = require('path');

const HEURE = 60 * 60 * 1000;
const JOUR = 24 * HEURE;
const DIX_MINUTES = 10 * 60 * 1000;

function entier(nom, defaut) {
  const brut = process.env[nom];
  const n = Number(brut);
  return brut !== undefined && brut !== '' && Number.isFinite(n) && n >= 0 ? Math.floor(n) : defaut;
}

module.exports = function creerProtection(options) {
  const log = options.log;

  const CONF = {
    parHeure: entier('LIMITE_PAR_HEURE', 6),
    parJour: entier('LIMITE_PAR_JOUR', 20),
    globalJour: entier('LIMITE_GLOBALE_PAR_JOUR', 40),
    parIp: entier('LIMITE_PAR_IP', 5),
    parIpJour: 15,
    defisParIp: 30,
    proxys: entier('PROXYS_DE_CONFIANCE', 1),
    ageMin: entier('PREUVE_AGE_MIN_MS', 3000),
    ageMax: entier('PREUVE_AGE_MAX_MS', 2 * HEURE),
    essaisMax: 3,
    turnstileSite: process.env.TURNSTILE_SITE_KEY || '',
    turnstileSecret: process.env.TURNSTILE_SECRET_KEY || '',
    turnstileUrl: process.env.TURNSTILE_VERIFY_URL || 'https://challenges.cloudflare.com/turnstile/v0/siteverify'
  };

  /* Sans FORM_SECRET, le secret est dérivé des clés Brevo : stable d'un
     démarrage à l'autre, jamais écrit sur disque, jamais envoyé au navigateur. */
  const SECRET = process.env.FORM_SECRET ||
    (options.graine ? crypto.createHmac('sha256', options.graine).update('perfia-formulaires-v1').digest('hex')
      : crypto.randomBytes(32).toString('hex'));

  function hmac(cle, texte) { return crypto.createHmac('sha256', cle).update(texte).digest(); }

  /* ---------- Adresse IP du client ---------- */
  /* X-Forwarded-For n'est lu que si la connexion vient d'un proxy du réseau
     privé, et on ne retient que l'entrée ajoutée par ce proxy (la dernière) :
     ce que le client écrit lui-même dans l'en-tête est ignoré. */
  function prive(a) {
    return a === '::1' || /^127\./.test(a) || /^10\./.test(a) || /^192\.168\./.test(a) ||
      /^172\.(1[6-9]|2\d|3[01])\./.test(a) || /^f[cd][0-9a-f]{2}:/i.test(a);
  }
  function ipClient(req) {
    let a = String(req.socket.remoteAddress || '').replace(/^::ffff:/i, '');
    if (CONF.proxys > 0 && prive(a)) {
      const xff = String(req.headers['x-forwarded-for'] || '').split(',')
        .map(function (s) { return s.trim(); }).filter(Boolean);
      const c = xff[xff.length - CONF.proxys];
      if (c && net.isIP(c)) a = c.replace(/^::ffff:/i, '');
    }
    return a || 'inconnu';
  }

  /* ---------- Limites par IP, en mémoire ---------- */
  const fenetres = new Map();
  function tropDeRequetes(seau, ip, duree, max) {
    const now = Date.now();
    const k = seau + '|' + ip;
    const rec = fenetres.get(k);
    if (fenetres.size > 20000) {
      fenetres.forEach(function (v, kk) { if (now - v.debut > v.duree) fenetres.delete(kk); });
    }
    if (!rec || now - rec.debut > duree) { fenetres.set(k, { debut: now, duree: duree, n: 1 }); return max < 1; }
    rec.n += 1;
    return rec.n > max;
  }
  function ipLimitee(ip) {
    const court = tropDeRequetes('envoi', ip, DIX_MINUTES, CONF.parIp);
    const long = tropDeRequetes('envoi-jour', ip, JOUR, CONF.parIpJour);
    return court || long;
  }
  function defiLimite(ip) { return tropDeRequetes('defi', ip, DIX_MINUTES, CONF.defisParIp); }

  /* ---------- Jeton antirobot ---------- */
  /* Signé par le serveur, à usage unique, refusé s'il a moins de quelques
     secondes (un formulaire ne se remplit pas en une seconde) ou plus de deux
     heures. La clé de signature change à chaque démarrage : un jeton ne peut
     donc pas être rejoué après un redémarrage, sans rien stocker. */
  const CLE_JETON = hmac(SECRET, 'jeton:' + crypto.randomBytes(16).toString('hex'));
  const jetonsUtilises = new Map();

  function signer(corps) { return hmac(CLE_JETON, corps).toString('base64url'); }
  function nouveauJeton() {
    const corps = Buffer.from(JSON.stringify({ i: crypto.randomBytes(12).toString('base64url'), t: Date.now() })).toString('base64url');
    return corps + '.' + signer(corps);
  }
  function verifierJeton(jeton) {
    if (typeof jeton !== 'string' || jeton.length > 300) return 'absente';
    const parts = jeton.split('.');
    if (parts.length !== 2) return 'invalide';
    const attendu = Buffer.from(signer(parts[0]));
    const recu = Buffer.from(parts[1]);
    if (attendu.length !== recu.length || !crypto.timingSafeEqual(attendu, recu)) return 'invalide';
    let d;
    try { d = JSON.parse(Buffer.from(parts[0], 'base64url').toString('utf8')); } catch (e) { return 'invalide'; }
    const now = Date.now();
    const age = now - Number(d.t);
    if (!(age >= 0) || age > CONF.ageMax) return 'expiree';
    if (age < CONF.ageMin) return 'trop-rapide';
    jetonsUtilises.forEach(function (fin, id) { if (fin < now) jetonsUtilises.delete(id); });
    if (jetonsUtilises.has(d.i)) return 'rejouee';
    jetonsUtilises.set(d.i, Number(d.t) + CONF.ageMax);
    return 'ok';
  }

  async function verifierTurnstile(reponse, ip) {
    if (typeof reponse !== 'string' || !reponse || reponse.length > 4096) return false;
    try {
      const r = await fetch(CONF.turnstileUrl, {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({ secret: CONF.turnstileSecret, response: reponse, remoteip: ip }).toString(),
        signal: AbortSignal.timeout(8000)
      });
      if (!r.ok) return false;
      const d = await r.json();
      return d && d.success === true;
    } catch (err) {
      log('turnstile injoignable', err && err.message);
      return false;
    }
  }

  /* Renvoie 'ok' ou le motif du refus. Tout doute vaut refus. */
  async function verifierPreuve(body, ip) {
    const j = verifierJeton(body && body.jeton);
    if (j !== 'ok') return j;
    if (CONF.turnstileSecret && !(await verifierTurnstile(body.turnstile, ip))) return 'turnstile';
    return 'ok';
  }

  function defi() {
    return { jeton: nouveauJeton(), attente: CONF.ageMin, turnstile: CONF.turnstileSecret ? CONF.turnstileSite : null };
  }

  /* ---------- État persistant ---------- */
  const DOSSIER = process.env.STATE_DIR || path.join(os.tmpdir(), 'perfia-formulaires');
  const FICHIER = path.join(DOSSIER, 'etat.json');
  let demandes = new Map();   /* clé -> { t, etapes, essais, enCours } */
  let compteurs = {};         /* 'AAAA-MM-JJ' -> { recues, acceptees, ... } */
  let alerteLe = 0;
  let aEcrire = false;
  let ecritureEnPanne = false;

  function charger() {
    try {
      const d = JSON.parse(fs.readFileSync(FICHIER, 'utf8'));
      const now = Date.now();
      Object.keys(d.demandes || {}).forEach(function (k) {
        const x = d.demandes[k];
        if (x && now - x.t < JOUR) demandes.set(k, { t: x.t, etapes: x.etapes || {}, essais: x.essais || 1, enCours: false });
      });
      compteurs = d.compteurs || {};
      alerteLe = d.alerteLe || 0;
      log('etat des formulaires relu :', demandes.size, 'demande(s) sur 24 h');
    } catch (err) {
      if (err.code !== 'ENOENT') log('etat des formulaires illisible, repart de zero :', err.message);
    }
  }

  function ecrire() {
    aEcrire = false;
    const now = Date.now();
    demandes.forEach(function (d, k) { if (now - d.t >= JOUR && !d.enCours) demandes.delete(k); });
    const jours = Object.keys(compteurs).sort();
    while (jours.length > 14) delete compteurs[jours.shift()];
    const d = {};
    demandes.forEach(function (x, k) { d[k] = { t: x.t, etapes: x.etapes, essais: x.essais }; });
    try {
      fs.mkdirSync(DOSSIER, { recursive: true, mode: 0o700 });
      const tmp = FICHIER + '.tmp';
      fs.writeFileSync(tmp, JSON.stringify({ demandes: d, compteurs: compteurs, alerteLe: alerteLe }), { mode: 0o600 });
      fs.renameSync(tmp, FICHIER);
      ecritureEnPanne = false;
    } catch (err) {
      if (!ecritureEnPanne) log('etat des formulaires non enregistre (les limites restent actives en memoire) :', err.message);
      ecritureEnPanne = true;
    }
  }

  /* ---------- Suivi agrégé, sans adresse email ---------- */
  function jour() { return new Date().toISOString().slice(0, 10); }
  function compter(nom) {
    const j = jour();
    if (!compteurs[j]) compteurs[j] = {};
    compteurs[j][nom] = (compteurs[j][nom] || 0) + 1;
    aEcrire = true;
  }
  function resume(j) {
    const c = compteurs[j || jour()] || {};
    return Object.keys(c).sort().map(function (k) { return k + '=' + c[k]; }).join(' ') || 'aucune demande';
  }
  let dernierResume = '';
  const minuteur = setInterval(function () {
    if (aEcrire) ecrire();
    const r = jour() + ' ' + resume();
    if (r !== dernierResume) { dernierResume = r; log('suivi formulaires', r); }
  }, 5 * 60 * 1000);
  minuteur.unref();

  /* ---------- Déduplication et plafonds ---------- */
  function normaliser(email) {
    const e = String(email).trim().toLowerCase();
    const at = e.lastIndexOf('@');
    let local = e.slice(0, at).split('+')[0];
    let domaine = e.slice(at + 1);
    if (domaine === 'googlemail.com') domaine = 'gmail.com';
    if (domaine === 'gmail.com') local = local.replace(/\./g, '');
    return local + '@' + domaine;
  }
  function cle(type, email) {
    return type + ':' + hmac(SECRET, 'email:' + normaliser(email)).toString('hex').slice(0, 32);
  }

  function plafondAtteint(type, now) {
    let h = 0, j = 0, g = 0;
    demandes.forEach(function (d, k) {
      if (now - d.t >= JOUR) return;
      g += 1;
      if (k.indexOf(type + ':') === 0) { j += 1; if (now - d.t < HEURE) h += 1; }
    });
    if (h >= CONF.parHeure) return 'heure';
    if (j >= CONF.parJour) return 'jour';
    if (g >= CONF.globalJour) return 'global';
    return null;
  }

  /* Tout se décide ici sans attente : deux demandes simultanées pour la même
     adresse ne peuvent pas obtenir toutes les deux 'nouveau'.
       nouveau  première demande de cette adresse pour ce type sur 24 h
       reprise  une demande précédente a échoué en route : seules les étapes manquantes sont à refaire
       doublon  déjà traitée ou en cours : rien à faire
       epuise   trois tentatives ont échoué : on n'insiste plus avant 24 h
       volume   plafond atteint : aucun appel Brevo */
  function reserver(type, email) {
    const now = Date.now();
    const k = cle(type, email);
    const d = demandes.get(k);
    if (d && now - d.t < JOUR) {
      if (d.enCours || d.etapes.fini) return { etat: 'doublon', id: k.slice(-8) };
      if (d.essais >= CONF.essaisMax) return { etat: 'epuise', id: k.slice(-8) };
      d.essais += 1;
      d.enCours = true;
      return { etat: 'reprise', cle: k, id: k.slice(-8), etapes: d.etapes };
    }
    const p = plafondAtteint(type, now);
    if (p) return { etat: 'volume', plafond: p, id: k.slice(-8) };
    const neuve = { t: now, etapes: {}, essais: 1, enCours: true };
    demandes.set(k, neuve);
    ecrire();
    return { etat: 'nouveau', cle: k, id: k.slice(-8), etapes: neuve.etapes };
  }
  function enregistrer() { ecrire(); }
  function liberer(reservation) {
    const d = reservation.cle && demandes.get(reservation.cle);
    if (d) d.enCours = false;
    ecrire();
  }

  /* Une alerte interne au plus par 24 h quand un plafond coupe les envois. */
  function alerteDue() {
    const now = Date.now();
    if (now - alerteLe < JOUR) return false;
    alerteLe = now;
    aEcrire = true;
    return true;
  }

  charger();

  return {
    conf: CONF,
    ipClient: ipClient,
    ipLimitee: ipLimitee,
    defiLimite: defiLimite,
    defi: defi,
    verifierPreuve: verifierPreuve,
    reserver: reserver,
    enregistrer: enregistrer,
    liberer: liberer,
    compter: compter,
    resume: resume,
    alerteDue: alerteDue,
    vider: function () { if (aEcrire) ecrire(); }
  };
};
