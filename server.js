/* =====================================================================
   Site Parcours IA Filière Bois — serveur statique + capture de leads
   Kosmio × Xylofutur

   Sert les fichiers du site et expose POST /api/lead et POST
   /api/newsletter, qui parlent à Brevo côté serveur. Les clés API restent
   dans les variables d'environnement et ne sont jamais envoyées au navigateur.

   Aucun appel à Brevo ne part avant les contrôles de lib/protection.js
   (limite par IP, champ piège, preuve antirobot, déduplication, plafonds).

   Variables d'environnement :
     BREVO_API_KEY   obligatoire
     BREVO_LIST_ID   optionnel, 17 par défaut
     SITE_URL        optionnel, https://ia-automatisation.kosm.io par défaut
     NOTIFY_EMAIL    optionnel, mathieu@kosm.io par défaut
     PORT            optionnel, 80 par défaut
     NEWSLETTER_BREVO_API_KEY  clé du compte Brevo de la newsletter (distinct de celui des formulaires)
     NEWSLETTER_LIST_ID      liste Brevo de L'Hebdo PerfIA
     NEWSLETTER_TEMPLATE_ID  modèle Brevo du mail de confirmation (double opt-in)
     FORMULAIRES_SUSPENDUS   1 pour couper les formulaires sans redéployer (aucun appel Brevo)
     Limites, secret, dossier d'état, Turnstile : voir lib/protection.js
   ===================================================================== */

const http = require('http');
const fs = require('fs');
const path = require('path');

const ROOT = __dirname;
const PORT = Number(process.env.PORT || 80);
const BREVO_API_KEY = process.env.BREVO_API_KEY || '';
const BREVO_LIST_ID = Number(process.env.BREVO_LIST_ID || 17);
const SITE_URL = (process.env.SITE_URL || 'https://ia-automatisation.kosm.io').replace(/\/$/, '');
const NOTIFY_EMAIL = process.env.NOTIFY_EMAIL || 'mathieu@kosm.io';
const NEWSLETTER_BREVO_API_KEY = process.env.NEWSLETTER_BREVO_API_KEY || '';
const NEWSLETTER_LIST_ID = Number(process.env.NEWSLETTER_LIST_ID || 0);
const NEWSLETTER_TEMPLATE_ID = Number(process.env.NEWSLETTER_TEMPLATE_ID || 0);
const SENDER = { name: 'Mathieu Pesin - Kosmio', email: 'mathieu@kosm.io' };
const BREVO_API_URL = (process.env.BREVO_API_URL || 'https://api.brevo.com/v3').replace(/\/$/, '');
const SUSPENDU = /^(1|true|oui)$/i.test(process.env.FORMULAIRES_SUSPENDUS || '');

const MAX_BODY = 64 * 1024;

/* ---------- Fichiers jamais servis ---------- */
const DENY = [/^\/config\.js$/i, /^\/server\.js$/i, /^\/Dockerfile$/i, /^\/(lib|tests)(\/|$)/i, /(^|\/)\.git(\/|$)/i, /(^|\/)\./];

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.ico': 'image/x-icon',
  '.pdf': 'application/pdf',
  '.mp4': 'video/mp4',
  '.vtt': 'text/vtt; charset=utf-8',
  '.md': 'text/plain; charset=utf-8',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
  '.txt': 'text/plain; charset=utf-8',
  '.xml': 'application/xml; charset=utf-8'
};

/* ---------- Utilitaires ---------- */
function esc(s) {
  return String(s == null ? '' : s)
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
}
function clean(s, max) {
  return String(s == null ? '' : s).replace(/[\u0000-\u001f\u007f]/g, ' ').trim().slice(0, max || 200);
}
const { validEmail, validPrenom, sansLien } = require('./lib/validation');
function log() {
  console.log('[' + new Date().toISOString() + ']', Array.prototype.join.call(arguments, ' '));
}

const garde = require('./lib/protection')({
  log: log,
  graine: BREVO_API_KEY + NEWSLETTER_BREVO_API_KEY
});

/* ---------- Brevo ---------- */
async function brevo(pathname, method, payload, cle) {
  const r = await fetch(BREVO_API_URL + pathname, {
    method: method,
    headers: { 'api-key': cle || BREVO_API_KEY, 'Content-Type': 'application/json', 'accept': 'application/json' },
    body: payload ? JSON.stringify(payload) : undefined,
    signal: AbortSignal.timeout(15000)
  });
  const text = r.ok ? '' : await r.text().catch(function () { return ''; });
  return { ok: r.ok || r.status === 204, status: r.status, text: text };
}

/* Création seule, jamais de mise à jour : l'adresse saisie dans le formulaire
   n'est pas vérifiée, elle ne doit donc modifier ni les attributs ni les
   abonnements d'un contact déjà présent dans Brevo.
   Renvoie 'cree', 'existant' (laissé intact) ou null en cas d'échec. */
function dejaPresent(r) {
  return r.status === 400 && /duplicate_parameter|already/i.test(r.text);
}
async function creerContact(email, attributes) {
  let r = await brevo('/contacts', 'POST', {
    email: email, attributes: attributes, listIds: [BREVO_LIST_ID], updateEnabled: false
  });
  if (r.ok) return 'cree';
  if (dejaPresent(r)) return 'existant';

  /* Attribut personnalisé inexistant côté Brevo : on retente au strict nécessaire */
  if (r.status === 400 && /attribute/i.test(r.text)) {
    log('Brevo attributs refusés, repli sur FIRSTNAME/SOURCE :', r.text.slice(0, 200));
    r = await brevo('/contacts', 'POST', {
      email: email,
      attributes: { FIRSTNAME: attributes.FIRSTNAME, SOURCE: attributes.SOURCE },
      listIds: [BREVO_LIST_ID], updateEnabled: false
    });
    if (r.ok) return 'cree';
    if (dejaPresent(r)) return 'existant';
  }

  log('Brevo contact échec', r.status, r.text.slice(0, 200));
  return null;
}

/* Un sujet et un nom d'affichage ne sont pas du HTML : on retire simplement
   les chevrons pour qu'aucune saisie ne ressemble à du balisage. */
function plain(s) {
  return String(s == null ? '' : s).replace(/[<>]/g, '').slice(0, 200);
}

async function sendMail(to, toName, subject, html, tags, replyTo) {
  const body = {
    sender: SENDER,
    to: [{ email: to, name: plain(toName) || to }],
    subject: plain(subject),
    htmlContent: html,
    tags: tags || []
  };
  if (replyTo) body.replyTo = { email: replyTo.email, name: plain(replyTo.name) };
  const r = await brevo('/smtp/email', 'POST', body);
  if (!r.ok) log('Brevo mail échec', r.status, r.text.slice(0, 200));
  return r.ok;
}

/* ---------- Composition des emails ---------- */
function wrap(inner) {
  return '<div style="font-family:Arial,Helvetica,sans-serif;font-size:15px;line-height:1.6;color:#1F2D3D;max-width:640px;">' +
    inner +
    '<hr style="border:none;border-top:1px solid #C9BFB1;margin:28px 0;">' +
    '<p style="font-size:13px;color:#5D6C73;">Mathieu Pesin · Kosmio × Xylofutur<br>Accompagnement IA filière bois · ' +
    '<a href="mailto:mathieu@kosm.io" style="color:#5D6C73;">mathieu@kosm.io</a></p>' +
    '<p style="font-size:11px;color:#999;">Vous recevez ce message à la suite de votre demande sur ' + esc(SITE_URL) +
    '. <a href="mailto:mathieu@kosm.io?subject=Desabonnement" style="color:#999;">Se désabonner</a>.</p>' +
    '</div>';
}

function etudeHtml(firstname) {
  return wrap(
    '<div style="background:#00B194;padding:24px 32px;border-radius:8px;">' +
    '<h1 style="color:#fff;font-size:22px;margin:0;">Votre étude est prête</h1></div>' +
    '<p>Bonjour ' + esc(firstname) + ',</p>' +
    '<p>Merci pour votre intérêt. Voici les ressources promises :</p>' +
    '<p style="margin:24px 0;"><a href="' + esc(SITE_URL) + '/Articles/bonus-dirigeant-etude-01.pdf" ' +
    'style="display:inline-block;background:#00B194;color:#fff;padding:14px 28px;border-radius:4px;text-decoration:none;font-weight:600;">' +
    'Télécharger le PDF et le bonus dirigeant →</a></p>' +
    '<p>Vous pouvez aussi <a href="' + esc(SITE_URL) + '/Articles/article_ia_filiere_bois_v3.html" style="color:#009982;">lire l\'étude en ligne</a>.</p>' +
    '<p>Si vous souhaitez en discuter, je vous propose un échange de 30 minutes, sans engagement : ' +
    '<a href="https://cal.com/kosmio/ia-automatisation" style="color:#009982;font-weight:600;">réserver un créneau →</a></p>'
  );
}

function recoHtml(firstname, res) {
  const why = (res.reasons || []).map(function (t) {
    return '<li style="margin-bottom:8px;">' + esc(t) + '</li>';
  }).join('');
  return wrap(
    '<p>Bonjour ' + esc(firstname) + ',</p>' +
    '<p>Voici la synthèse de votre diagnostic, tel que vous venez de le remplir sur le site.</p>' +
    '<h2 style="font-size:18px;margin:24px 0 8px;">Notre recommandation : ' + esc(res.topName) + '</h2>' +
    '<p style="color:#5D6C73;margin:0 0 12px;">' + esc(res.topTag) + '</p>' +
    (why ? '<ul style="padding-left:18px;margin:0 0 16px;">' + why + '</ul>' : '') +
    '<p><strong>Budget indicatif :</strong> ' + esc(res.topBudget) + '</p>' +
    '<p><strong>Les deux autres options étudiées :</strong> ' + esc(res.altNames) + '. Elles ne sont pas de mauvais outils, ' +
    'elles répondent moins bien à votre situation précise.</p>' +
    '<h2 style="font-size:18px;margin:28px 0 8px;">Le temps en jeu</h2>' +
    '<p>Avec un simple abonnement bien utilisé, de l\'ordre de <strong>' + esc(res.gainAbo) + ' heures par mois</strong> ' +
    'pour votre entreprise. En automatisant réellement les processus concernés, de l\'ordre de ' +
    '<strong>' + esc(res.gainAuto) + ' heures par mois</strong>. Ce sont des ordres de grandeur issus de nos interventions ' +
    'dans la filière, à confirmer en regardant vos processus réels.</p>' +
    '<h2 style="font-size:18px;margin:28px 0 8px;">Les trois conditions à réunir</h2>' +
    '<ol style="padding-left:18px;">' +
    '<li style="margin-bottom:8px;">Vérifier ce que vous payez déjà. Une partie des fonctions est peut-être incluse dans votre abonnement bureautique actuel.</li>' +
    '<li style="margin-bottom:8px;">Commencer petit et en mensuel résiliable, avec deux ou trois personnes volontaires, avant tout engagement annuel.</li>' +
    '<li style="margin-bottom:8px;">Poser une règle écrite d\'une page : ce qu\'on confie à l\'outil, ce qu\'on ne lui confie jamais, qui relit avant envoi.</li>' +
    '</ol>' +
    '<p style="margin-top:28px;">Le choix de l\'outil compte moins que ce que vous allez en faire. Si vous voulez qu\'on regarde ensemble ' +
    'lesquels de vos processus méritent d\'être automatisés, mon agenda est ouvert : ' +
    '<a href="https://cal.com/kosmio/ia-automatisation" style="color:#009982;font-weight:600;">cal.com/kosmio/ia-automatisation</a></p>'
  );
}

function notifyHtml(kind, firstname, email, company, res, contact) {
  let rows = '';
  if (res && Array.isArray(res.answers)) {
    rows = res.answers.map(function (a) {
      return '<tr>' +
        '<td style="padding:6px 10px;border-bottom:1px solid #eee;color:#5D6C73;width:55%;">' + esc(a.q) + '</td>' +
        '<td style="padding:6px 10px;border-bottom:1px solid #eee;"><strong>' + esc(a.a || 'non renseigné') + '</strong></td>' +
        '</tr>';
    }).join('');
  }
  return '<div style="font-family:Arial,sans-serif;font-size:14px;color:#1F2D3D;">' +
    '<p><strong>' + esc(firstname) + '</strong> (' + esc(email) + ')' + (company ? ' · ' + esc(company) : '') + '</p>' +
    '<p>Origine : ' + esc(kind) + '</p>' +
    (contact === 'existant' ? '<p style="color:#B85C38;">Contact déjà présent dans Brevo : ni ses attributs ni ses listes ' +
      'n\'ont été modifiés, l\'adresse saisie n\'étant pas vérifiée.</p>' : '') +
    (contact ? '' : '<p style="color:#B85C38;">Le contact n\'a pas pu être créé dans Brevo.</p>') +
    (res ? '<p>Recommandation : <strong>' + esc(res.topName) + '</strong><br>' +
      'Autres options : ' + esc(res.altNames) + '<br>' +
      'Gain estimé : ' + esc(res.gainAbo) + ' h/mois avec abonnement, ' + esc(res.gainAuto) + ' h/mois automatisé.</p>' +
      '<h3 style="font-size:15px;">Réponses</h3><table style="border-collapse:collapse;font-size:13px;width:100%;">' + rows + '</table>'
      : '') +
    '</div>';
}

/* ---------- Contrôles communs aux formulaires ---------- */
function json(res, code, obj) {
  const b = JSON.stringify(obj);
  res.writeHead(code, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(b),
    'Cache-Control': 'no-store'
  });
  res.end(b);
}

/* Un navigateur joint toujours Origin à un POST : son absence, ou un autre
   site, signale un envoi qui ne vient pas de nos pages. */
function origineAcceptee(req) {
  let h;
  try { h = new URL(String(req.headers.origin || '')).host; } catch (e) { return false; }
  return h === req.headers.host || h === new URL(SITE_URL).host;
}

/* Lit le corps JSON d'un formulaire après les contrôles qui ne demandent pas
   de le lire. Répond lui-même en cas de refus ; sinon appelle suite(body). */
function recevoir(req, res, ip, suite) {
  garde.compter('recues');
  if (SUSPENDU) { garde.compter('suspendues'); return json(res, 503, { error: 'service suspendu' }); }
  if (garde.ipLimitee(ip)) { garde.compter('ip'); return json(res, 429, { error: 'trop de demandes' }); }
  if (!/^application\/json\b/i.test(req.headers['content-type'] || '') || !origineAcceptee(req)) {
    garde.compter('invalides');
    return json(res, 403, { error: 'requete refusee' });
  }

  let raw = '';
  let done = false;
  req.setEncoding('utf8');
  req.on('data', function (c) {
    if (done) return;
    raw += c;
    if (raw.length > MAX_BODY) {
      done = true;
      garde.compter('invalides');
      json(res, 413, { error: 'requete trop volumineuse' });
      req.destroy();
    }
  });
  req.on('end', function () {
    if (done) return;
    done = true;
    let body;
    try { body = JSON.parse(raw || '{}'); } catch (e) { body = null; }
    if (!body || typeof body !== 'object' || Array.isArray(body)) {
      garde.compter('invalides');
      return json(res, 400, { error: 'json invalide' });
    }
    /* Champ piège, invisible pour une personne : un robot qui le remplit
       reçoit une réponse de succès et rien ne part. */
    if (body.site !== undefined && body.site !== '') {
      garde.compter('piege');
      return json(res, 200, { ok: true });
    }
    Promise.resolve(suite(body)).catch(function (err) {
      log('erreur formulaire', err && err.message);
      if (!res.headersSent) json(res, 502, { error: 'envoi impossible' });
    });
  });
}

/* Preuve antirobot, puis déduplication et plafonds. Renvoie la réservation
   à traiter, ou null si la réponse est déjà partie. */
async function admettre(res, ip, type, email, body) {
  const preuve = await garde.verifierPreuve(body, ip);
  if (preuve !== 'ok') {
    garde.compter('preuve');
    json(res, 403, { error: 'preuve', motif: preuve });
    return null;
  }
  const r = garde.reserver(type, email);
  if (r.etat === 'doublon') { garde.compter('dedupliquees'); json(res, 200, { ok: true }); return null; }
  if (r.etat === 'epuise') { garde.compter('dedupliquees'); json(res, 502, { error: 'envoi impossible' }); return null; }
  if (r.etat === 'volume') {
    garde.compter('volume');
    log('plafond atteint (' + r.plafond + ') pour', type, ': aucun appel Brevo');
    json(res, 429, { error: 'volume' });
    if (BREVO_API_KEY && garde.alerteDue()) {
      sendMail(NOTIFY_EMAIL, 'Mathieu Pesin', 'Formulaires PerfIA : plafond atteint, envois coupés',
        '<div style="font-family:Arial,sans-serif;font-size:14px;color:#1F2D3D;">' +
        '<p>Le plafond « ' + esc(r.plafond) + ' » du formulaire « ' + esc(type) + ' » est atteint sur ' + esc(SITE_URL) +
        '. Les demandes supplémentaires sont refusées sans appel à Brevo jusqu\'à ce que le volume retombe.</p>' +
        '<p>Compteurs du jour : ' + esc(garde.resume()) + '</p>' +
        '<p>Un volume inhabituel de demandes acceptées signale un abus qui franchit les contrôles : ' +
        'voir les journaux du service et lib/protection.js.</p></div>',
        ['formulaires', 'alerte']).catch(function () {});
    }
    return null;
  }
  garde.compter(r.etat === 'reprise' ? 'reprises' : 'acceptees');
  return r;
}

/* ---------- Point d'entrée capture ---------- */
function handleLead(req, res, ip) {
  if (!BREVO_API_KEY) {
    log('BREVO_API_KEY absente');
    return json(res, 503, { error: 'service indisponible' });
  }
  recevoir(req, res, ip, async function (body) {
    const firstname = clean(body.firstname, 80);
    const email = clean(body.email, 254).toLowerCase();
    const company = clean(body.company, 120).replace(/[<>]/g, '');
    const kind = body.kind;

    if ((kind !== 'etude' && kind !== 'choix-ia') || typeof body.firstname !== 'string' || typeof body.email !== 'string' ||
        (body.company !== undefined && typeof body.company !== 'string') ||
        !validPrenom(firstname) || !validEmail(email)) {
      garde.compter('invalides');
      return json(res, 400, { error: 'prenom ou email invalide' });
    }

    /* Données de résultat, nettoyées et bornées. Tout ce qui part dans le
       mail au visiteur est refusé s'il contient une balise ou une adresse web. */
    let result = null;
    if (kind === 'choix-ia') {
      const r = body.result;
      const texte = function (v) { return v === undefined || typeof v === 'string' || typeof v === 'number'; };
      if (!r || typeof r !== 'object' || Array.isArray(r) || typeof r.topName !== 'string' ||
          !texte(r.topTag) || !texte(r.topBudget) || !texte(r.altNames) ||
          (r.reasons !== undefined && !Array.isArray(r.reasons)) || (r.answers !== undefined && !Array.isArray(r.answers))) {
        garde.compter('invalides');
        return json(res, 400, { error: 'resultat invalide' });
      }
      result = {
        topName: clean(r.topName, 80),
        topTag: clean(r.topTag, 160),
        topBudget: clean(r.topBudget, 300),
        altNames: clean(r.altNames, 160),
        gainAbo: String(Math.max(0, Math.min(9999, Math.round(Number(r.gainAbo)) || 0))),
        gainAuto: String(Math.max(0, Math.min(9999, Math.round(Number(r.gainAuto)) || 0))),
        reasons: (r.reasons || []).slice(0, 5).map(function (t) { return clean(typeof t === 'string' ? t : '', 400); }),
        answers: (r.answers || []).slice(0, 20).map(function (a) {
          return { q: clean(a && typeof a.q === 'string' ? a.q : '', 200), a: clean(a && typeof a.a === 'string' ? a.a : '', 300) };
        })
      };
      const diffuses = [result.topName, result.topTag, result.topBudget, result.altNames].concat(result.reasons);
      if (!result.topName || !diffuses.every(sansLien)) {
        garde.compter('invalides');
        return json(res, 400, { error: 'resultat invalide' });
      }
    }

    const demande = await admettre(res, ip, kind, email, body);
    if (!demande) return;
    const etapes = demande.etapes;

    try {
      /* Chaque étape réussie est enregistrée : un nouvel essai après un échec
         ne refait que ce qui manque, sans doublon de notification ni de mail. */
      if (!etapes.contact) {
        const attrs = {
          FIRSTNAME: firstname,
          SOURCE: kind === 'choix-ia' ? 'outil-choix-ia' : 'site-public-lead-magnet'
        };
        if (company) attrs.COMPANY = company;
        if (result) {
          attrs.RECO = result.topName;
          attrs.UTM = ('reco=' + result.topName + '; gain=' + result.gainAbo + 'h').slice(0, 250);
        }
        const c = await creerContact(email, attrs);
        if (c) { etapes.contact = c; garde.enregistrer(); }
      }

      /* La notification interne part avant le mail au prospect : même si
         celui-ci échoue, le lead ne doit jamais être perdu. */
      if (!etapes.notif) {
        const ok = result
          ? await sendMail(NOTIFY_EMAIL, 'Mathieu Pesin',
            'Nouveau diagnostic IA · ' + (company || firstname) + ' · ' + result.topName,
            notifyHtml('outil choix IA', firstname, email, company, result, etapes.contact),
            ['outil-choix-ia', 'notification'], { email: email, name: firstname })
          : await sendMail(NOTIFY_EMAIL, 'Mathieu Pesin',
            'Nouvelle demande d\'étude · ' + (company || firstname),
            notifyHtml('étude PDF', firstname, email, company, null, etapes.contact),
            ['etude-01', 'notification'], { email: email, name: firstname });
        if (ok) { etapes.notif = true; garde.enregistrer(); }
      }

      if (!etapes.mail) {
        const ok = result
          ? await sendMail(email, firstname, 'Votre recommandation : ' + result.topName,
            recoHtml(firstname, result), ['outil-choix-ia', 'lead-magnet'])
          : await sendMail(email, firstname, firstname + ', votre étude IA et filière bois est prête',
            etudeHtml(firstname), ['etude-01', 'lead-magnet']);
        if (ok) { etapes.mail = true; garde.compter('envoyees'); }
      }
      if (etapes.contact && etapes.notif && etapes.mail) etapes.fini = true;

      log('lead', kind, 'id=' + demande.id,
        'contact=' + (etapes.contact || 'echec'),
        'notif=' + (etapes.notif ? 'ok' : 'echec'),
        'envoi=' + (etapes.mail ? 'ok' : 'echec'));

      /* Ce qui est promis au visiteur, c'est de recevoir le document.
         Si l'envoi a échoué, on le dit plutôt que d'afficher un faux succès. */
      if (!etapes.mail) { garde.compter('echecs'); return json(res, 502, { error: 'envoi impossible' }); }
      return json(res, 200, { ok: true });
    } catch (err) {
      garde.compter('echecs');
      log('erreur lead', 'id=' + demande.id, err && err.message);
      return json(res, 502, { error: 'envoi impossible' });
    } finally {
      garde.liberer(demande);
    }
  });
}

/* ---------- Newsletter ---------- */
/* Inscription en double opt-in : Brevo envoie le mail de confirmation et
   n'ajoute le contact à la liste qu'après son clic. Ce mail part lui aussi
   vers une adresse non vérifiée : il passe par les mêmes contrôles. */
function handleNewsletter(req, res, ip) {
  if (!NEWSLETTER_BREVO_API_KEY || !NEWSLETTER_LIST_ID || !NEWSLETTER_TEMPLATE_ID) {
    log('newsletter non configuree');
    return json(res, 503, { error: 'service indisponible' });
  }
  recevoir(req, res, ip, async function (body) {
    const email = clean(body.email, 254).toLowerCase();
    const prenom = clean(body.prenom, 80);
    const metier = clean(body.metier, 80);
    if (typeof body.email !== 'string' || !validEmail(email) ||
        (body.prenom !== undefined && typeof body.prenom !== 'string') || (prenom && !validPrenom(prenom)) ||
        (body.metier !== undefined && typeof body.metier !== 'string') || !sansLien(metier)) {
      garde.compter('invalides');
      return json(res, 400, { error: 'email invalide' });
    }
    const attributes = {};
    if (prenom) attributes.PRENOM = prenom;
    if (metier) attributes.SECTEUR = metier;

    const demande = await admettre(res, ip, 'newsletter', email, body);
    if (!demande) return;
    try {
      const r = await brevo('/contacts/doubleOptinConfirmation', 'POST', {
        email: email, attributes: attributes, includeListIds: [NEWSLETTER_LIST_ID],
        templateId: NEWSLETTER_TEMPLATE_ID, redirectionUrl: SITE_URL + '/newsletter-confirmee.html'
      }, NEWSLETTER_BREVO_API_KEY);
      if (!r.ok) {
        garde.compter('echecs');
        log('newsletter echec', 'id=' + demande.id, r.status, r.text.slice(0, 200));
        return json(res, 502, { error: 'envoi impossible' });
      }
      demande.etapes.mail = true;
      demande.etapes.fini = true;
      garde.compter('envoyees');
      log('newsletter demande envoyee', 'id=' + demande.id);
      return json(res, 200, { ok: true });
    } catch (err) {
      garde.compter('echecs');
      log('erreur newsletter', 'id=' + demande.id, err && err.message);
      return json(res, 502, { error: 'envoi impossible' });
    } finally {
      garde.liberer(demande);
    }
  });
}

/* Numéros déjà envoyés, gardés une heure en mémoire. La liste sert aussi à d'autres
   envois PerfIA : seules les campagnes nommées « L'Hebdo PerfIA… » sont publiées. */
let editions = { le: 0, liste: [] };
async function listeEditions(res) {
  if (!NEWSLETTER_BREVO_API_KEY || !NEWSLETTER_LIST_ID) return json(res, 200, []);
  if (Date.now() - editions.le > 60 * 60 * 1000) {
    editions.le = Date.now();
    try {
      const r = await fetch('https://api.brevo.com/v3/emailCampaigns?type=classic&status=sent&limit=100&sort=desc&excludeHtmlContent=true',
        { headers: { 'api-key': NEWSLETTER_BREVO_API_KEY, accept: 'application/json' } });
      if (!r.ok) throw new Error('HTTP ' + r.status);
      const d = await r.json();
      editions.liste = (d.campaigns || []).filter(function (c) {
        return /^L['’]Hebdo PerfIA/.test(c.name || '') && c.recipients && (c.recipients.lists || []).indexOf(NEWSLETTER_LIST_ID) !== -1 && /^https?:\/\//.test(c.shareLink || '');
      }).slice(0, 30).map(function (c) { return { titre: c.subject, date: c.sentDate, url: c.shareLink }; });
    } catch (err) { log('editions indisponibles', err && err.message); }
  }
  return json(res, 200, editions.liste);
}

/* ---------- Fichiers statiques ---------- */
function serveStatic(req, res, pathname) {
  /* Un encodage invalide (/%zz) ou un octet nul (/%00) lèverait une exception
     non rattrapée et arrêterait le processus : on répond 400. */
  let rel;
  try { rel = decodeURIComponent(pathname); } catch (e) { rel = null; }
  if (rel === null || rel.indexOf('\0') !== -1) { res.writeHead(400); return res.end('Bad request'); }
  if (rel.endsWith('/')) rel += 'index.html';
  const file = path.join(ROOT, rel);
  if (!file.startsWith(ROOT + path.sep) && file !== path.join(ROOT, 'index.html')) {
    res.writeHead(403); return res.end('Forbidden');
  }

  /* La liste d'exclusion porte sur le chemin décodé et normalisé, sinon
     /%2egit/config, /%73erver.js ou /.//server.js la contournent. */
  const relPath = '/' + path.relative(ROOT, file).split(path.sep).join('/');
  for (const rx of DENY) {
    if (rx.test(relPath)) { res.writeHead(404); return res.end('Not found'); }
  }

  fs.stat(file, function (err, st) {
    if (err || !st.isFile()) {
      const notFound = path.join(ROOT, '404.html');
      return fs.readFile(notFound, function (e2, buf) {
        if (e2) { res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' }); return res.end('Page introuvable'); }
        res.writeHead(404, { 'Content-Type': MIME['.html'] }); res.end(buf);
      });
    }
    const type = MIME[path.extname(file).toLowerCase()] || 'application/octet-stream';
    const cache = /\.(css|js|svg|png|jpe?g|webp|woff2?|ico|mp4|vtt)$/i.test(file)
      ? 'public, max-age=86400'
      : 'no-cache';
    /* Lecture partielle (Range) : indispensable pour la vidéo sur Safari et pour se déplacer dans la timeline */
    const m = /^bytes=(\d*)-(\d*)$/.exec(req.headers.range || '');
    if (m && (m[1] || m[2])) {
      let start = m[1] ? parseInt(m[1], 10) : st.size - parseInt(m[2], 10);
      let end = m[1] && m[2] ? parseInt(m[2], 10) : st.size - 1;
      if (start < 0) start = 0;
      if (end >= st.size) end = st.size - 1;
      if (start > end || start >= st.size) {
        res.writeHead(416, { 'Content-Range': 'bytes */' + st.size }); return res.end();
      }
      res.writeHead(206, { 'Content-Type': type, 'Cache-Control': cache, 'Accept-Ranges': 'bytes',
        'Content-Range': 'bytes ' + start + '-' + end + '/' + st.size, 'Content-Length': end - start + 1 });
      return fs.createReadStream(file, { start: start, end: end }).pipe(res);
    }
    res.writeHead(200, { 'Content-Type': type, 'Cache-Control': cache, 'Accept-Ranges': 'bytes', 'Content-Length': st.size });
    fs.createReadStream(file).pipe(res);
  });
}

/* ---------- Serveur ---------- */
let sante = { le: 0, verdict: null };
const server = http.createServer(function (req, res) {
  const url = new URL(req.url, 'http://localhost');
  const pathname = url.pathname;
  const ip = garde.ipClient(req);

  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');

  if (pathname === '/api/challenge') {
    /* Jeton à joindre à l'envoi d'un formulaire, demandé par assets/formulaire.js. */
    if (req.method !== 'GET') { res.writeHead(405); return res.end('Method not allowed'); }
    if (garde.defiLimite(ip)) return json(res, 429, { error: 'trop de demandes' });
    return json(res, 200, garde.defi());
  }
  if (pathname === '/api/lead') {
    if (req.method === 'POST') return handleLead(req, res, ip);
    res.writeHead(405); return res.end('Method not allowed');
  }
  if (pathname === '/api/newsletter') {
    if (req.method === 'POST') return handleNewsletter(req, res, ip);
    res.writeHead(405); return res.end('Method not allowed');
  }
  if (pathname === '/api/newsletter/editions' && req.method === 'GET') return listeEditions(res);
  if (pathname === '/api/health') {
    /* Sans parametre : reponse immediate, utilisee par le healthcheck Docker.
       Avec ?check=brevo : interroge Brevo pour savoir si la cle est acceptee.
       Aucune valeur de cle n'est renvoyee, seulement le verdict de Brevo. */
    if (url.searchParams.get('check') !== 'brevo') {
      return json(res, 200, { ok: true, brevo: Boolean(BREVO_API_KEY) });
    }
    if (!BREVO_API_KEY) return json(res, 200, { ok: true, cle: 'absente' });
    /* Le verdict est gardé une minute : cette adresse publique ne doit pas
       permettre de multiplier les appels à Brevo. */
    if (sante.verdict && Date.now() - sante.le < 60 * 1000) return json(res, 200, sante.verdict);
    return brevo('/account', 'GET', null).then(function (r) {
      let detail = '';
      try { detail = JSON.parse(r.text || '{}').message || ''; } catch (e) { detail = ''; }
      sante = { le: Date.now(), verdict: {
        ok: true,
        cle: 'presente',
        brevoStatus: r.status,
        brevoAccepte: r.ok,
        brevoMessage: detail.slice(0, 200)
      } };
      json(res, 200, sante.verdict);
    }).catch(function (e) {
      json(res, 200, { ok: true, cle: 'presente', erreurReseau: String(e && e.message).slice(0, 200) });
    });
  }

  if (req.method !== 'GET' && req.method !== 'HEAD') { res.writeHead(405); return res.end('Method not allowed'); }
  serveStatic(req, res, pathname);
});

server.listen(PORT, function () {
  log('site en ecoute sur le port ' + PORT + ', Brevo ' + (BREVO_API_KEY ? 'configure' : 'NON CONFIGURE') +
    (SUSPENDU ? ', FORMULAIRES SUSPENDUS' : '') +
    ', antirobot ' + (garde.conf.turnstileSecret ? 'jeton + Turnstile' : 'jeton'));
});

/* À l'arrêt du conteneur, les compteurs en attente sont écrits. */
['SIGTERM', 'SIGINT'].forEach(function (sig) {
  process.on(sig, function () { garde.vider(); process.exit(0); });
});
