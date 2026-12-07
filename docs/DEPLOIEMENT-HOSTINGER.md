# Mettre Living HQ en ligne sur un VPS Hostinger

Résultat : le cockpit et vos agents tournent 24 h/24 sur **votre** serveur, en HTTPS, avec la clé
Claude stockée uniquement sur ce serveur. Durée : environ 30 à 45 minutes la première fois.

> Kit testé : pile complète (Caddy HTTPS, API, worker, Temporal, PostgreSQL, cockpit), connexion
> par jeton dans le navigateur, temps réel, bascule LIVE, sauvegarde et restauration. Non testé
> ici : la commande Hostinger elle-même et l'obtention d'un vrai certificat Let's Encrypt (qui
> exige un serveur joignable depuis Internet). Agents Claude Code (§9) : testés ici avec le vrai
> SDK contre une fausse API et dans un conteneur durci ; la construction de l'image sur le serveur
> et une vraie mission avec la clé Claude ne peuvent être prouvées que sur le VPS.

## 1. Commander le serveur

1. Sur hostinger.fr : **Hébergement → Hébergement VPS** (« Docker et accès root complet »).
   Ne prenez pas « Hébergement Web », « Cloud », « VPS géré par l'IA » ni « Applications ».
2. Formule : **KVM 2** (2 vCPU, 8 Go). KVM 1 fonctionne mais les mises à jour sont lentes.
3. Vérifiez le **prix au renouvellement** affiché au récapitulatif (les remises dépendent de la
   durée d'engagement).
4. Pendant la configuration :
   - Emplacement : **France** (ou le pays européen le plus proche) ;
   - Système : **Ubuntu 24.04** « simple » (sans panneau de contrôle ni application) ;
   - Mot de passe **root** : long et unique, gardez-le dans un gestionnaire de mots de passe.
     (Si vous savez faire, ajoutez plutôt une clé SSH.)
5. Attendez que le VPS soit « En cours d'exécution ». Notez son **adresse IP**.

**Pare-feu Hostinger** : dans hPanel → VPS → *Sécurité / Pare-feu*, s'il est activé, autorisez
les ports **22, 80 et 443** (TCP, et 443 UDP). Le script configure aussi le pare-feu du serveur.

## 2. Ouvrir un terminal sur le serveur

hPanel → votre VPS → bouton **« Terminal du navigateur »** (ou *Browser terminal*). Vous êtes
connecté en root. (Alternative : `ssh root@VOTRE_IP` depuis votre ordinateur.)

## 3. Récupérer le projet

Copiez-collez ces trois lignes, une à une :

```bash
apt-get update && apt-get install -y git
```

```bash
git clone -b claude/charming-fermat-8jkw0y https://github.com/mcofirty/Company-OS.git /opt/company-os
```

```bash
bash /opt/company-os/infra/deploy/install.sh
```

**Si GitHub demande un identifiant** (dépôt privé) :
- *Username* : votre nom d'utilisateur GitHub ;
- *Password* : **pas** votre mot de passe, mais un jeton. Sur github.com → *Settings → Developer
  settings → Personal access tokens → Fine-grained tokens → Generate new token* : accès au seul
  dépôt `Company-OS`, permission **Contents : Read-only**, expiration courte. Collez-le (rien ne
  s'affiche, c'est normal). Il n'est pas enregistré sur le serveur.

> Quand le travail sera fusionné dans la branche principale, remplacez
> `-b claude/charming-fermat-8jkw0y` par `-b main`.

## 4. Répondre aux questions du script

| Question | Que répondre |
|---|---|
| Adresse du cockpit / de l'API | **Entrée** pour accepter les adresses gratuites proposées (`hq.…sslip.io`, `api.…sslip.io`). Si vous avez un nom de domaine, indiquez par ex. `hq.mondomaine.fr` et `api.mondomaine.fr` après avoir créé chez votre registraire deux enregistrements **A** vers l'IP du VPS. |
| Nom de votre entreprise | Le nom de votre organisation LIVE. |
| Budget mensuel | Plafond dur des dépenses Claude de l'organisation (ex. `5`). |
| Clé Anthropic | Collez votre clé `sk-ant-…` (elle ne s'affiche pas). Utilisez une **clé dédiée avec une limite de dépense** dans la console Anthropic. Vous pouvez laisser vide et l'ajouter plus tard. |

Le script installe Docker et le pare-feu, génère les mots de passe, construit et démarre tout
(10 à 20 minutes la première fois), crée l'organisation de démonstration et votre organisation
LIVE, et programme une sauvegarde quotidienne.

À la fin, il affiche **l'adresse du cockpit et votre jeton d'accès**. Copiez le jeton dans votre
gestionnaire de mots de passe.

## 5. Se connecter

1. Ouvrez l'adresse du cockpit (`https://hq.…`). Si la page ne répond pas tout de suite, attendez
   une à deux minutes (obtention du certificat HTTPS).
2. « Connexion requise » → **« Saisir le jeton d'accès »** :
   - URL de l'API : l'adresse `https://api.…` affichée par le script ;
   - Jeton : celui affiché par le script.
3. En haut, sélecteur d'organisation → **LIVE · votre entreprise** → **« + Agent »**, puis
   **« Confier une mission »**.

Le cockpit Vercel (company-os-web-ten.vercel.app) peut aussi se connecter à ce serveur avec la
même URL et le même jeton (⚙).

## 6. Au quotidien

Toutes les commandes se lancent depuis le terminal du VPS.

**Mettre à jour** (sauvegarde automatique avant) :
```bash
bash /opt/company-os/infra/deploy/update.sh
```

**Ajouter ou changer la clé Claude** : éditez la ligne `ANTHROPIC_API_KEY=` puis mettez à jour.
```bash
nano /opt/company-os/.env.production
```
(Ou plus simple, avec vérification du collage : `bash /opt/company-os/infra/deploy/set-key.sh`.) Les missions bloquées
faute de clé se relancent depuis le cockpit (« ↻ Relancer »).

**État des services** :
```bash
cd /opt/company-os && docker compose -f infra/docker-compose.prod.yml -f infra/docker-compose.vps.yml --env-file .env.production ps
```

**Journaux** (remplacer `worker` par `api`, `caddy`, `web`…) :
```bash
cd /opt/company-os && docker compose -f infra/docker-compose.prod.yml -f infra/docker-compose.vps.yml --env-file .env.production logs --tail 100 worker
```

**Sauvegardes** : chaque nuit à 03:30 dans `/opt/company-os/backups` (14 jours). Pour une copie
hors du serveur, téléchargez-les régulièrement (ou activez les sauvegardes Hostinger du VPS).

### Brancher tes applications
Réglages → Connecteurs → choisis l'application : « Se connecter avec … » (Notion, Linear, Sentry),
jeton (GitHub, Stripe), ou passerelle (Zapier, Make, n8n) pour Gmail, WhatsApp, LinkedIn, Slack,
Google… Elles apparaissent ensuite dans la barre en haut du QG.

### Brancher vos outils (connecteurs)
Dans le cockpit : bouton **⇄ Connecteurs** → nom, adresse MCP (HTTPS) de l'outil, jeton d'accès →
« Connecter et découvrir les outils ». Choisissez pour chaque outil : *Lecture directe*, *Validation à
chaque appel* (défaut) ou *Désactivé*. Puis, sur la fiche d'un agent : **Modifier les outils**.
La clé qui chiffre les jetons (`CONNECTOR_SECRET_KEY`) est créée automatiquement dans
`/opt/company-os/.env.production` par `update.sh` : **ne la changez jamais** et gardez une copie de ce
fichier hors du serveur (sans elle, les jetons enregistrés sont illisibles).

### Être prévenu sur ton téléphone
Installe l'application **ntfy** (gratuite), abonne-toi à un sujet au nom difficile à deviner, puis dans
le cockpit : **Réglages → Notifications** → colle `https://ntfy.sh/ton-sujet` → Enregistrer → « Envoyer
un test ». Tu peux aussi ajouter un email.

### Missions récurrentes
**Missions → Récurrentes → « Mission récurrente »** : agent, consignes, fréquence (jour / semaine / mois),
heure, plafond de coût par exécution. Exemple : chaque lundi à 9 h, ton DG fait le rapport de la semaine.

## 6 bis. Mises à jour automatiques et sauvegardes depuis le cockpit

Après une mise à jour par `bash infra/deploy/update.sh` (la dernière à faire à la main), un **agent
hôte** tourne chaque minute (`/etc/cron.d/company-os-agent` → `infra/deploy/host-agent.sh`) :

- **mises à jour automatiques** : toutes les 10 minutes, si GitHub a du nouveau, sauvegarde puis mise à
  jour (`update.sh`). Désactiver : `AUTO_UPDATE=false` dans `.env.production` ;
- **Réglages › Serveur** dans le cockpit (administrateur) : état des mises à jour, liste des
  sauvegardes, « Sauvegarder maintenant », « Restaurer » (confirmation « RESTAURER », sauvegarde de
  l'état actuel faite avant).

L'API n'a aucun accès à Docker : elle dépose des demandes dans `ops/requests` et lit l'état publié
dans `ops/status`. L'agent n'exécute que ces trois actions, avec des noms de fichiers vérifiés.
Journaux : `/var/log/company-os-agent.log`, `-update.log`, `-restore.log`.

## 7. Restaurer après un incident

⚠️ Remplace la base actuelle par la sauvegarde choisie. Faites d'abord une sauvegarde de l'état
actuel (`bash infra/deploy/backup.sh`). Procédure testée (état identique après restauration).

```bash
cd /opt/company-os
C="docker compose -f infra/docker-compose.prod.yml -f infra/docker-compose.vps.yml --env-file .env.production"
ls -lt backups/          # choisir le fichier
$C stop api worker
$C exec -T postgres dropdb -U companyos companyos
$C exec -T postgres createdb -U companyos companyos
$C exec -T postgres pg_restore -U companyos -d companyos --no-owner < backups/LE_FICHIER.dump
$C up -d --wait
```

## 8. Sécurité, en bref

- Seuls les ports 22, 80 et 443 sont ouverts ; base de données et Temporal ne sont pas exposés.
- `.env.production` (jeton, mot de passe de base, clé Claude) n'est lisible que par root et n'est
  jamais envoyé sur GitHub. La clé Claude n'est transmise qu'au worker.
- Mises à jour de sécurité Ubuntu automatiques (`unattended-upgrades`).
- Si le jeton ou la clé fuit : changez-les dans `.env.production`, lancez `update.sh`, et
  révoquez l'ancienne clé dans la console Anthropic.
- Pour plusieurs utilisateurs avec comptes individuels : OIDC, voir `docs/RUNBOOKS.md` §2.

## 9. Agents Claude Code (équipe autonome)

Chaque agent Claude Code travaille dans **son propre conteneur** sur le serveur : terminal, fichiers,
mémoire et sessions conservés sur un volume, même après un redémarrage. Tout s'installe tout seul
lors d'une mise à jour (`update.sh`) : jetons, image, conteneurs. Rien à configurer.

- **Mettre en place l'équipe** : dans Telegram, envoyer `/equipe`, puis appuyer sur
  « 🚀 Mettre en place l'équipe » et « ✅ Exécuter ». Même chose dans le QG : Réglages › Agents
  Claude Code. Un chef d'orchestre (Maestro) et quatre spécialistes sont créés.
- **Donner du travail** : écrire à Maestro (`@Maestro …`). Il découpe la demande, la distribue,
  attend les résultats et rend une synthèse. Chaque mission est proposée avec son estimation et
  n'est lancée qu'après validation.
- **Suivre** : `/equipe` (état, activité, coûts sur 30 jours), `/missions`, `/budget`.
- **Sécurité** : les conteneurs n'ont ni clé API, ni accès à la base, ni accès direct à Internet.
  Les appels au modèle passent par le worker (mesurés et plafonnés) ; les sorties Internet passent
  par une liste blanche ; publier, déployer, pousser du code ou envoyer des données demande
  toujours une validation.

Réglages (facultatifs) dans `.env.production` : `AGENT_WORKSPACES` (0 à 6), `AGENT_MEMORY`,
`AGENT_CPUS`, `WORKSPACE_MAX_MINUTES`, `WORKSPACE_MAX_COST_USD`, `WORKSPACE_ALLOWED_HOSTS`. Après
modification : `bash infra/deploy/update.sh`.

Nombre d'agents : choisi automatiquement selon la mémoire du serveur (8 Go ou plus : 4 agents ;
4 Go : 2 ; moins : 1), car un agent au travail peut occuper 1 Go ou plus. Pour forcer un nombre,
ajouter `AGENT_WORKSPACES=4` dans `.env.production` puis relancer `update.sh`.

```bash
bash infra/deploy/agents.sh status   # état des environnements
bash infra/deploy/agents.sh stop     # tout arrêter (les fichiers restent)
bash infra/deploy/agents.sh ensure   # tout remettre en marche
```

Les environnements sont sauvegardés chaque nuit avec la base (`backups/agent-ws-N-….tar.gz`, 7 jours,
sans les dépendances réinstallables). Restaurer un environnement :

```bash
cd /opt/company-os
C="docker compose -f infra/docker-compose.prod.yml -f infra/docker-compose.vps.yml --env-file .env.production --profile agents"
$C exec -T ws-1 tar -xzf - -C /data < backups/agent-ws-1-LE_FICHIER.tar.gz
$C restart ws-1
```
