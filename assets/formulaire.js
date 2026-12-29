/* =====================================================================
   Envoi des formulaires du site (étude, diagnostic, newsletter)

   Le serveur n'accepte un formulaire qu'accompagné d'un jeton qu'il a
   lui-même délivré quelques secondes plus tôt, et qui ne sert qu'une fois.
   Ce fichier demande ce jeton dès qu'un champ de formulaire est activé,
   puis le joint à l'envoi : PerfiaForm.envoyer(url, donnees, formulaire).

   Si le serveur annonce une clé Turnstile, le contrôle Cloudflare est
   affiché sous le formulaire au moment de l'envoi et sa réponse est jointe.
   ===================================================================== */
(function () {
  'use strict';

  var defi = null;      /* { jeton, attente, turnstile, le } */
  var demande = null;
  var scriptTurnstile = null;

  function demander() {
    if (demande) return demande;
    demande = fetch('/api/challenge', { headers: { accept: 'application/json' }, cache: 'no-store' })
      .then(function (r) { if (!r.ok) throw new Error('HTTP ' + r.status); return r.json(); })
      .then(function (d) { d.le = Date.now(); defi = d; demande = null; return d; })
      .catch(function (e) { demande = null; throw e; });
    return demande;
  }

  /* Un jeton prêt à servir : assez ancien pour être accepté, pas périmé. */
  function pret() {
    var p = (defi && Date.now() - defi.le < 90 * 60 * 1000) ? Promise.resolve(defi) : demander();
    return p.then(function (d) {
      var reste = d.attente + 300 - (Date.now() - d.le);
      if (reste <= 0) return d;
      return new Promise(function (ok) { setTimeout(function () { ok(d); }, reste); });
    });
  }

  function chargerTurnstile() {
    if (window.turnstile) return Promise.resolve();
    if (!scriptTurnstile) {
      scriptTurnstile = new Promise(function (ok, ko) {
        var s = document.createElement('script');
        s.src = 'https://challenges.cloudflare.com/turnstile/v0/api.js?render=explicit';
        s.async = true;
        s.onload = function () { ok(); };
        s.onerror = function () { scriptTurnstile = null; ko(new Error('turnstile indisponible')); };
        document.head.appendChild(s);
      });
    }
    return scriptTurnstile;
  }

  function turnstile(cle, formulaire) {
    return chargerTurnstile().then(function () {
      return new Promise(function (ok, ko) {
        var boite = document.createElement('div');
        boite.style.marginTop = '12px';
        (formulaire || document.body).appendChild(boite);
        var id = window.turnstile.render(boite, {
          sitekey: cle,
          appearance: 'interaction-only',
          callback: function (reponse) {
            ok(reponse);
            setTimeout(function () { try { window.turnstile.remove(id); } catch (e) {} boite.remove(); }, 0);
          },
          'error-callback': function () { boite.remove(); ko(new Error('turnstile refuse')); }
        });
      });
    });
  }

  /* Renvoie la réponse du serveur. Si le jeton est refusé (page restée
     ouverte pendant une mise à jour du site, par exemple), un second essai
     part avec un jeton neuf. */
  function envoyer(url, donnees, formulaire, dernierEssai) {
    return pret().then(function (d) {
      defi = null;
      var controle = d.turnstile ? turnstile(d.turnstile, formulaire) : Promise.resolve(null);
      return controle.then(function (reponse) {
        var corps = {};
        Object.keys(donnees).forEach(function (k) { corps[k] = donnees[k]; });
        corps.jeton = d.jeton;
        if (reponse) corps.turnstile = reponse;
        return fetch(url, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(corps)
        });
      });
    }).then(function (r) {
      if (r.status !== 403 || dernierEssai) return r;
      return r.clone().json().then(function (j) {
        return j && j.error === 'preuve' ? envoyer(url, donnees, formulaire, true) : r;
      }, function () { return r; });
    });
  }

  document.addEventListener('focusin', function (e) {
    if (e.target && e.target.form && !defi) demander().catch(function () {});
  });

  window.PerfiaForm = { envoyer: envoyer };
})();
