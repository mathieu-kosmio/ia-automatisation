/* Validation des saisies des formulaires. Partagé par server.js et les tests. */
'use strict';

/* Adresse au format strict : partie locale de 64 caractères au plus, domaine
   fait de labels séparés par des points, extension alphabétique. */
function validEmail(e) {
  if (typeof e !== 'string' || e.length > 254) return false;
  const m = /^([a-z0-9!#$%&'*+/=?^_`{|}~.-]{1,64})@((?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,24})$/i.exec(e);
  return Boolean(m) && m[1][0] !== '.' && m[1].slice(-1) !== '.' && m[1].indexOf('..') === -1;
}

/* Un prénom : des lettres, éventuellement espaces, tirets, apostrophes, points. */
function validPrenom(s) {
  return typeof s === 'string' && /^[\p{L}\p{M}][\p{L}\p{M}'’ .-]{0,59}$/u.test(s);
}

/* Les textes repris dans un mail envoyé à un tiers ne doivent porter ni balise
   ni adresse web : le formulaire ne doit pas servir à diffuser des liens.
   Conséquence pour choix-ia.html : aucun texte de recommandation (nom, accroche,
   budget, raisons) ne doit contenir d'adresse du type « exemple.fr », sinon la
   demande est refusée. tests/formulaires.test.js le vérifie. */
function sansLien(s) {
  return !/[<>]|:\/\/|www\.|[a-z0-9-]\.[a-z]{2,}\b/i.test(String(s == null ? '' : s));
}

module.exports = { validEmail: validEmail, validPrenom: validPrenom, sansLien: sansLien };
