# Trading Chart : guide d'installation

Durée : environ 15 minutes, une seule fois. Un ordinateur est plus confortable pour les étapes 1 à 5, le téléphone suffit ensuite.

Résultat : l'app Trading Chart sur ton téléphone avec ta liste de surveillance, le graphique et ton indicateur 200 SMA ou 60 EMA, plus une alerte push et e-mail à chaque signal ACHAT ou VENTE sur les symboles que tu choisis (SPX par défaut).

## 1. Créer le dépôt GitHub

1. Crée un compte gratuit sur https://github.com si tu n'en as pas.
2. Bouton **New repository**. Nom : `spx200`. Visibilité : **Public** (nécessaire pour l'hébergement gratuit). Valide avec **Create repository**.

Le code et les cours de bourse seront visibles publiquement. Aucune donnée personnelle n'y figure : ton e-mail, tes mots de passe et ton abonnement push restent dans les secrets GitHub, qui ne sont jamais visibles.

## 2. Déposer les fichiers

1. Décompresse `TradingChart_App.zip` sur ton ordinateur.
2. Dans le dépôt : **Add file**, puis **Upload files**. Glisse **tout le contenu** du dossier décompressé (pas le dossier lui-même). Valide avec **Commit changes**.
3. Vérifie que le dossier `.github/workflows` apparaît dans le dépôt. Sur Mac, les dossiers commençant par un point sont masqués : si `.github` manque, fais **Add file**, **Create new file**, tape le nom `.github/workflows/update.yml`, colle le contenu du fichier `update.yml` et valide.

## 3. Activer l'hébergement

**Settings**, puis **Pages**. Dans **Source**, choisis **GitHub Actions**.

## 4. Configurer l'e-mail (secrets)

**Settings**, **Secrets and variables**, **Actions**, puis **New repository secret** pour chacun :

| Nom | Valeur (exemple Gmail) |
|---|---|
| `SMTP_HOST` | `smtp.gmail.com` |
| `SMTP_PORT` | `465` |
| `SMTP_USER` | ton adresse Gmail |
| `SMTP_PASSWORD` | un **mot de passe d'application** Gmail (voir ci-dessous) |
| `ALERT_EMAIL_TO` | l'adresse qui reçoit les alertes |

Mot de passe d'application Gmail : https://myaccount.google.com/apppasswords (la validation en deux étapes doit être active). Crée-en un nommé « SPX200 » et colle les 16 caractères. N'utilise jamais ton mot de passe Gmail principal. Autre messagerie : utilise son serveur SMTP, port 465 ou 587.

## 5. Premier lancement

Onglet **Actions**. Si GitHub le demande, active les workflows. Ouvre **Mise à jour des données**, puis **Run workflow**. Après 2 à 4 minutes, l'app est en ligne à l'adresse :

`https://<ton-identifiant>.github.io/spx200/`

## 6. Notifications push (sur le téléphone)

1. Ouvre l'adresse de l'app sur ton téléphone. Onglet **Alertes**, carte **Clé d'alerte**, bouton **Générer la clé**, puis **Copier la clé**.
2. Sur GitHub (le navigateur du téléphone suffit) : crée le secret `VAPID_PRIVATE_KEY` avec cette clé.
3. Relance **Mise à jour des données** (étape 5) et attends la fin.
4. Installe l'app sur l'écran d'accueil :
   * Android, Chrome : menu ⋮, **Installer l'application** ou **Ajouter à l'écran d'accueil**.
   * iPhone, Safari : bouton Partager, **Sur l'écran d'accueil**. Obligatoire sur iPhone pour recevoir les notifications (iOS 16.4 minimum).
5. Ouvre l'app **depuis son icône**, onglet **Alertes**, bouton **Activer les notifications**, accepte, puis **Copier le code**.
6. Sur GitHub : crée le secret `WEBPUSH_SUBSCRIPTION` avec ce code.

Plusieurs appareils : mets les codes entre crochets, séparés par une virgule : `[code1, code2]`.

## 7. Tester

**Actions**, **Mise à jour des données**, **Run workflow**, coche **Envoyer une alerte de test**. Tu dois recevoir une notification et un e-mail en moins de 5 minutes.

## Fonctionnement

* Mise à jour prévue deux fois par heure en semaine (six fois par heure autour des clôtures), toutes les 6 heures le week-end. Les cours viennent de Yahoo Finance, en différé.
* Signal confirmé : envoyé à la première mise à jour après la clôture du marché concerné, vers 22:20 heure de Paris pour les États-Unis, vers 18:20 pour Paris. GitHub saute une partie des tâches planifiées quand il est chargé : le retard peut atteindre plusieurs heures.
* Proximité : une alerte quand un symbole choisi clôture à moins de 2 % de son filtre (200 SMA ou 60 EMA), une seule fois par approche. Seuil réglable avec `"proximity_pct"` dans `config/symbols.json`.
* Surveillance : si les cours d'un symbole choisi ne peuvent plus être récupérés, tu es prévenu une fois par jour. Si le push ou l'e-mail échoue, l'autre canal te prévient, et l'alerte manquée en push est renvoyée dès que le téléphone est de nouveau enregistré. Sur Android, toutes les apps installées depuis `<compte>.github.io` partagent la même autorisation : si l'une d'elles a ses notifications désactivées, l'ouvrir coupe les alertes de celle-ci. L'onglet Alertes affiche l'état de chaque canal et l'historique des 20 dernières alertes.
* Pré-alerte : envoyée une fois dans la dernière heure de séance si le signal se formerait à la clôture au cours actuel. Ce n'est pas une confirmation.
* Rattrapage : si des mises à jour ont échoué, un signal des 10 dernières séances non encore notifié est envoyé au retour.

## Choisir les symboles et le filtre qui envoient une alerte

Deux filtres de tendance, avec la même règle de signal (deux clôtures consécutives du même côté de la ligne, clôture dans le sens du croisement) : la **200 SMA** (moyenne simple 200 jours) et la **60 EMA** (moyenne exponentielle 60 jours).

Onglet **Alertes**, carte **Symboles avec alerte et filtre** : pour chaque symbole, active **SMA 200**, **EMA 60** ou les deux (deux alertes séparées), puis **Copier la ligne** et **Ouvrir le fichier sur GitHub**. Dans `config/symbols.json`, remplace la ligne qui commence par `"alert_symbols"` par la ligne copiée, puis **Commit changes**. Exemple : `"alert_symbols": {"SPX": "sma200", "NDQ": "both"},` (valeurs possibles : `"sma200"`, `"ema60"`, `"both"`). L'ancien format en liste, `["SPX", "NDQ"]`, reste accepté et vaut 200 SMA.

Sur le graphique, le bouton **SMA 200 ⇄** sous le cours bascule l'affichage entre les deux filtres. Dans le Journal, **Réglages et sauvegarde** : choisis le filtre qui pilote CL2 et LQQ.

## Entretien

* **Être prévenu si GitHub ne tourne plus** : sur GitHub, avatar en haut à droite, **Settings**, **Notifications**, section **Actions** : coche **Only notify for failed workflows** et l'envoi par e-mail. GitHub t'écrira si une mise à jour échoue.

* **Changer la liste** : modifie `config/symbols.json` sur GitHub (code Yahoo dans `yahoo`, nombre de décimales dans `dp`). Les symboles introuvables sont listés en bas de l'onglet Liste.
* **Notifications push** : l'app vérifie que l'abonnement du téléphone est bien celui enregistré sur GitHub. Sinon, un bandeau rouge s'affiche : touche-le, copie le code et remplace le secret `WEBPUSH_SUBSCRIPTION`. Causes habituelles : app supprimée et réinstallée de l'écran d'accueil, données du site effacées, abonnement renouvelé par le navigateur (une notification te le signale alors). Ne réactive pas les notifications quand tout est vert : l'app garde désormais l'abonnement existant.
* **Inactivité** : GitHub suspend les tâches planifiées d'un dépôt public sans activité pendant 60 jours. L'app enregistre un petit fichier chaque mois pour l'éviter. Si GitHub t'envoie malgré tout un e-mail de suspension, réactive le workflow dans l'onglet Actions.
* **Mot de passe ou clé compromis** : remplace le secret concerné sur GitHub. Pour la clé d'alerte, génère-en une nouvelle puis refais l'étape 6.
