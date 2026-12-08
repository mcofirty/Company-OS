# PROGRESS — registre de reprise

## Convention de mise à jour
Pour chaque changement : horodatage UTC, commit (si disponible), tâches terminées, commandes et résultats exacts, écarts connus, prochaine action.

## Session 2026-11-27 (24) — Telegram, délégation des recrutements, droits lisibles

### Réalisé
- Gmail natif gratuit (ADR-075) : Réglages › Gmail (adresse + mot de passe d'application),
  outil « Gmail » (lister, lire, brouillon, envoyer après validation) ; migration
  `20261129090000_mail_accounts`. Estimation + plafond des missions Telegram (ADR-074).
- Telegram : conversation directe (ADR-073) — réponse en quelques secondes (indicateur « écrit… »),
  mission lancée seulement pour un vrai travail ; pont déplacé dans le worker ; migration
  `20261128090000_telegram_chat`.
- Canal Telegram (ADR-072) : Réglages › Telegram (jeton @BotFather, agent qui répond, code de
  liaison) ; messages → missions / suites ; réponses automatiques ; validations par boutons ;
  `/statut`, `/nouveau`, `/aide`. Migration `20261127090000_telegram`.
- Recrutements : le DG demande (`request_hire`), la RH recrute pour toute l'entreprise et rattache
  au demandeur.
- Droits des agents : éditeur repensé (blocs par outil, Consulter / Agir, badges, recherche) et
  actions des connecteurs traduites en français ; refus expliqués aux agents.

### Tests (exécutés le 2026-11-27)
- `pnpm lint && pnpm typecheck` : OK. `pnpm test` : 218/218 (dont Gmail : lecture, brouillon, envoi après validation, réglages ; conversation directe ; telegram : liaison, bot privé,
  mission, réponse, suite, validation par bouton ; délégation DG → DRH).
- e2e ciblés (hq, mobile, live, connecteurs, cockpit-v2) : OK après la refonte des droits.

### Prochaine tâche
- Déployer (`cd /opt/company-os && git pull && bash infra/deploy/update.sh`), créer le bot
  Telegram et le relier depuis Réglages › Telegram.

## Session 2026-11-27 (23) — Cockpit téléphone, recrutement par l'assistant, performances 3D

### Réalisé
- Cockpit téléphone complet (ADR-071) : 5 onglets + bouton ＋, fiches et pages en plein écran,
  style iOS en verre dépoli ; le QG 3D n'est plus chargé sur téléphone.
- Recrutement par un agent : champs tolérants (troncature) ; agent rattaché au dirigeant → autre
  pôle et rôle manager possibles (validation humaine).
- 3D : décor fixe fusionné par matériau (3 800 → 750 appels de dessin ; rendu logiciel 2,8 s →
  19 ms par image) ; lampes de nuit masquées de jour (compilation des shaders allégée).

### Tests (exécutés le 2026-11-27)
- `pnpm lint && pnpm typecheck` : OK. `pnpm test` : 206/206 (dont recrutement multi-pôles / manager).
- `pnpm e2e` : 26/27 (6,7 min) avec `mobile.spec.ts` ; l'échec « M4 — alerte acquittée » (clic
  d'acquittement non pris en compte en 5 s) passe en relance 2/2 : instabilité connue, à surveiller.
- Rappel e2e local : arrêter tout `pnpm dev` lancé à la main (sans `CONNECTOR_SECRET_KEY`), sinon
  Playwright le réutilise et les tests connecteurs / notifications échouent.

### Prochaine tâche
- Déployer sur le VPS (`cd /opt/company-os && git pull && bash infra/deploy/update.sh`) et tester sur téléphone.

## Session 2026-11-27 (22) — QG « Campus » et portraits 2D

### Réalisé
- Carte v4 « Campus » (ADR-070) : 57×37 tuiles ; plateau central en zones pastel (12 postes par pôle),
  salles fermées tout autour avec portes, trois locaux libres (6 postes) pour les nouveaux pôles ;
  murs bloquants pour les déplacements ; mêmes identifiants d'ancres et de salles.
- 3D : parquet clair unique, tapis arrondis à motifs (pois, losanges, rayures) teintés par la couleur
  du pôle, murs bas coupés (façade nord haute avec baies, néon et logo à l'accueil, mur d'indicateurs
  réels dans le bureau de la direction), mobilier des salles (étagères, billard, écrans, gradins,
  amphithéâtre, cuisine, baies serveurs), extérieur (pelouse, arbres, potager, serre, terrain, route).
  Locaux libres : mobilier masqué et marquage « + » tant qu'aucun pôle n'y est installé.
- 2D de secours : murs du nouveau plan, équivalents simples des nouveaux meubles.
- Portraits 2D vectoriels (style « illustration plate ») dans la fiche, l'équipe, l'organigramme,
  l'en-tête de l'inspecteur et la vue téléphone ; expression selon l'état réel.
- Recrutement : postes attribués dans la limite de la capacité du pôle ; déplacement de pôle vers un
  local plus petit sans poste inexistant.

### Tests (exécutés le 2026-11-27)
- `pnpm lint && pnpm typecheck` : OK. `pnpm test` : 204/204 (dont plan v4 : murs, portes, postes ;
  portraits 2D : humeur, déterminisme, injection impossible).
- `pnpm e2e` : voir ci-dessous.

### Prochaine tâche
- Retour utilisateur sur le Campus en production (`cd /opt/company-os && git pull && bash infra/deploy/update.sh`).

## Session 2026-11-26 (21) — Exploitation autonome, agents organisés, affichage vivant

### Réalisé
- Serveur : agent hôte (cron) — mises à jour automatiques depuis GitHub avec sauvegarde, sauvegardes et
  restauration depuis Réglages › Serveur (ADR-067). S'active à la prochaine exécution de `update.sh`.
- Téléphone : rapport du matin (heure / fuseau, un envoi par jour) ; boutons « Valider / Refuser » dans
  les notifications de validation (liens signés HMAC, une demande, une décision, jusqu'à l'échéance).
- Fiabilité : reprise automatique des erreurs techniques (2 essais, 1 puis 5 min, sans notification),
  workflow qui ne laisse plus une mission « en cours » après l'échec d'une activité (ADR-068).
- Agents (ADR-069) : objectifs de pôle avec barre d'avancement, contrôle qualité par un second agent,
  retours de l'humain retenus pour la suite, tableau des coûts (agent, pôle, niveau, économie Auto),
  missions en chaîne avec validation humaine finale.
- Affichage : personnage 3D partagé (portrait de fiche), tenues aux couleurs du pôle, expressions selon
  l'état réel ; logos d'applis sur les écrans ; personnalisation (néon, logo, style de zone, déplacer /
  échanger des pôles) ; mode présentation ; vue téléphone repensée.
- Migrations : daily_report, auto_retry, agent_ops, branding.

### Tests (exécutés le 2026-11-26)
- `pnpm lint && pnpm typecheck` : OK. `pnpm test` : 199/199 (dont ops, notifications, auto-retry,
  agent-ops). `pnpm e2e` : 26/26 (25 + scénario live relancé après correction du formulaire de
  mission, plantage détecté par ce test).

### Prochaine tâche
- Retour utilisateur en production ; vérifier l'activation de l'agent hôte sur le VPS.

## Session 2026-11-22 (20) — Fiches enrichies et optimisation automatique du modèle

### Réalisé
- Fiche agent (uniquement à côté de l'avatar) : indicateurs réels (7 jours, coût du mois / budget,
  temps moyen), activité en direct (outil, étape, modèle retenu, dernier livrable), relations,
  actions rapides (suite, pause, mission récurrente, duplication), 2 fiches épinglées.
- `POST /v1/agents/:id/duplicate` ; indicateurs `insights` dans `GET /v1/agents/:id`.
- Optimisation automatique du modèle (ADR-066) : choix « Auto » / Tier 1-2-3 par agent et par mission,
  routage au démarrage de l'exécution, raison affichée. Migration `20261122090000_model_routing`.
- 3D : mode économe par défaut, rendu suspendu hors du Bureau, décor start-up (mur d'écrans aux vrais
  indicateurs, mur végétal, néon, arcade, baby-foot, gradins…).

### Tests (exécutés le 2026-11-22)
- `pnpm lint && pnpm typecheck` : OK. `pnpm test` : 187/187 (dont `routing.test.ts`,
  `model-routing.test.ts`, `agent-insights.test.ts`). `pnpm e2e` : 26/26 (25 + cockpit-v2 relancé après
  mise à jour du libellé de modèle).

### Prochaine tâche
- Retour utilisateur en production (coûts observés par niveau).

## Session 2026-11-21 (19) — QG en 3D « studio » et interface en verre

### Réalisé
- Rendu 3D par défaut (`apps/web/src/world/StudioScene.ts`, Three.js) : plateau ouvert aux couleurs des
  pôles, cloisons basses, mobilier (îlots, écrans, chaises, table de réunion, café, plantes, serveurs),
  personnages 3D (apparence stable par avatar), marche lissée sur le plan `HQ_MAP`, poses (frappe au
  clavier, assis, café, discussion, lecture, étirements, arrosage), écrans aux couleurs de l'état réel,
  halo des agents bloqués, faisceau d'arrivée, pastilles de pôle (présence au poste, local libre
  cliquable), bulle de réunion, étiquette « Prénom · état » au survol, liens agent → outil.
- Vues Plongée / 3/4 / Rapprochée, rotation à la souris, déplacement clic droit ou Maj, molette, nuit.
- Interface en verre (ADR-065) : barre du haut, rail, équipe / inspecteur, fil d'activité, onglets et
  pôles flottent au-dessus du monde ; curseur « Transparence », touche H, bouton 3D / 2D ; préférences
  locales (`apps/web/src/lib/display.ts`). Repli automatique en 2D sans WebGL.
- Contrat commun `HqWorldView` (`apps/web/src/world/types.ts`) pour les deux rendus.

### Tests (exécutés le 2026-11-21)
- `pnpm lint && pnpm typecheck` : OK. `pnpm test` : 177/177. `pnpm e2e` : 26/26 (Chromium + SwiftShader,
  délai par test porté à 45 s pour le rendu 3D logiciel). `apps/web` : `next build` OK.
- Plateau ouvert (plan v3) : zones sans cloisons, îlots dos à dos, coins réunion/lounge, atriums (arbre,
  cabines, mange-debout, ping-pong) ; mode économe automatique sans carte graphique (pas d'ombres ni de
  flou, cadence réduite).

### Prochaine tâche
- Retour utilisateur sur le rendu 3D en production (performances sur son PC).

## Session 2026-11-20 (18) — Nouveaux pôles, réunions convoquées, vie de bureau

### Réalisé
- Plan du QG v2 : aile d'extension (3 locaux libres « Espace libre », 6 postes chacun), 6 postes par pôle.
- Nouveaux pôles (admin) : `POST /v1/departments` (premier local libre), renommer / recolorer
  (`POST /v1/departments/:id`) ; événement `department.updated` ; boutons « ＋ Pôle », clic sur un local
  libre, « Renommer / couleur » dans la fiche du pôle ; étiquettes de salle = nom du pôle.
- Réunions convoquées (opérateur+) : `POST /v1/meetings` (sujet, ordre du jour, 2-8 participants,
  animateur, durée, compte rendu IA facultatif) ; les agents en mission ne sont jamais interrompus (signalés
  absents) ; `POST /v1/meetings/:id/end` (notes, décision) ; clôture automatique à l'heure prévue par
  l'horloge du worker ; en live, mission « Compte rendu — … » pour l'animateur si demandé.
- Vie de bureau cosmétique (ADR-064) : agent actif sans mission → café, discussion, lecture, étirements,
  plantes ; déterministe ; retour immédiat au poste dès qu'une mission arrive.
- Correctifs UX : actions de la barre des pôles cliquables au-dessus du bandeau d'accueil, rangée de
  pôles défilante ; réunion convoquée affichée comme ligne simple dans le fil d'activité.
- Migration `20261120090000_meetings_convened`.

### Tests (exécutés le 2026-11-20)
- `pnpm lint && pnpm typecheck` : OK. `pnpm test` : 170/170 (dont `apps/api/src/org-growth.test.ts`,
  vie de bureau dans `packages/world`). `pnpm e2e` : 26/26 (dont `tests/e2e/growth.spec.ts`).
  `apps/web` : `pnpm build` OK.

### Prochaine tâche
- Retour utilisateur sur le rendu en production.

## Session 2026-11-19 (17) — Barre d'applications et catalogue (OAuth, passerelles)

### Réalisé
- Barre d'applications en haut du QG (logos, halo quand un agent l'utilise, tâches au clic).
- Catalogue : 50+ applications ; OAuth MCP de bout en bout ; adresses secrètes de passerelle chiffrées ;
  repli SSE ; migration `20261119090000_connector_apps_oauth` ; `API_PUBLIC_URL` (compose).

### Tests (exécutés le 2026-11-19)
- `pnpm lint && pnpm typecheck` : OK. `pnpm test` : 165/165 (dont OAuth complet contre un serveur
  d'autorisation de test conforme : métadonnées, enregistrement, PKCE). `pnpm e2e` : 25/25.

## Session 2026-11-18 (16) — Agents pilotables, missions récurrentes, notifications, cockpit v2

### Réalisé
- Agents : nouvelle version (objectif, consignes, modèle) avec historique ; niveaux de modèle avec coût
  estimé ; budgets modifiables ; remise à zéro mensuelle des budgets (correctif).
- Missions récurrentes (worker, fuseau horaire, plafond par exécution, « Lancer maintenant »).
- Délégation qui attend (`team.wait`), attentes exclues du délai de run (correctif), mémoire du pôle,
  « Demander une suite ».
- Notifications ntfy (téléphone + email), réglables dans Réglages > Notifications, bouton de test.
- Cockpit v2 (ADR-062) : onglets, pages Missions / Livrables / Réglages, organigramme en page, KPI
  cliquables, incidents et alertes 24 h + « Tout marquer comme lu », fil d'activité par mission, bulles et
  halo sur la carte, dock d'outils mis à jour en direct (correctif), bandeau de retour, premier démarrage,
  thème sombre, vue téléphone.
- Migrations : `20261118090000_budget_period`, `20261118100000_schedules_notifications`.

### Tests (exécutés le 2026-11-18)
- `pnpm lint && pnpm typecheck` : OK. `pnpm test` : 161/161. `pnpm e2e` : 25/25 (dont
  `cockpit-v2.spec.ts`). Build web de production (`NEXT_PUBLIC_LIVE_ONLY=true`) : OK.

### Écarts connus
- Thème sombre : la carte isométrique garde ses couleurs (pixel art) ; seuls les panneaux changent.
- Notifications : l'email passe par la fonction email de ntfy (limites du service ntfy.sh).

### Prochaine tâche exacte
OAuth des connecteurs MCP ; tableau de bord des coûts par agent et par jour.

## Session 2026-11-17 (15) — Arrêt des missions en cours, suppression fiable

### Réalisé
- Correctif : la suppression était refusée dès qu'une mission était « en cours » (y compris une mission
  restée bloquée dans cet état) et la confirmation reposait sur une fenêtre native (bloquable, erreur
  hors écran). Désormais : une mission en cours ou en attente de validation peut être ARRÊTÉE
  (run clos, actions et validations en attente rejetées, agent libéré) ; le worker relit l'état et
  s'arrête à l'étape suivante ; la suppression arrête la mission si besoin.
- Confirmations dans la page (motif obligatoire, erreur affichée sur place) : « ■ Arrêter la mission »,
  « ⊘ Annuler », « 🗑 Supprimer l'agent ». Bouton « ⑂ Organigramme » ajouté dans le panneau Équipe.

### Tests (exécutés le 2026-11-17)
- `pnpm lint && pnpm typecheck` : OK. `pnpm test` : 151/151. `pnpm e2e` : 24/24.

## Session 2026-11-17 (14) — Suppression d'agents

### Réalisé
- `deleteAgent` + `POST /v1/agents/:id/delete` (admin, motif obligatoire) + bouton « 🗑 Supprimer l'agent »
  dans l'inspecteur (ADR-055).

### Tests (exécutés le 2026-11-17)
- `pnpm lint && pnpm typecheck` : OK. `pnpm test` : 150/150. `pnpm e2e` : 24/24.

## Session 2026-11-17 (13) — Production « réel uniquement »

### Réalisé
- `purgeDemoData` + `pnpm --filter @company-os/db purge:demo` : organisations démo, leurs données et
  les outils fictifs inutilisés supprimés en une transaction ; lancé par `update.sh` après sauvegarde.
- Outils fictifs jamais recréés sur un serveur réel ; `/bench` en 404 (`NEXT_PUBLIC_LIVE_ONLY`) ;
  mentions « démo » retirées des écrans live (ADR-054).

### Tests (exécutés le 2026-11-17)
- `pnpm lint && pnpm typecheck` : OK. `pnpm test` : 149/149. `pnpm e2e` : 24/24.
- Image web de production construite avec `NEXT_PUBLIC_LIVE_ONLY=true` : `/bench` = 404, `/` = 200.

## Session 2026-11-17 (12) — Fiche agent, organigramme, équipes des managers

### Réalisé
- Fiche agent à côté du personnage (suit l'avatar) : portrait pixel-art, pôle, chef de pôle, rattachement,
  statut réel, mission, compétences, outils, tâches habituelles, équipe, « Lui confier une mission »,
  « Voir le pôle » ; fiche éditable par un admin (migration `20261117090000_agent_profile`).
- Organigramme (⑂) : arbre réel des rattachements, glisser-déposer, « Rend compte à », nommer /
  retirer manager, recrutements proposés en pointillés ; refus serveur des cycles (ADR-052).
- Outil « Équipe » des managers (live) : `team.list`, `team.assign` (subordonnés directs),
  `team.recruit` (validation humaine, droits ⊆ manager).

### Tests (exécutés le 2026-11-17)
- `pnpm lint && pnpm typecheck` : OK. `pnpm test` : 148/148. `pnpm e2e` : 24/24.

### Prochaine tâche exacte
Rapports périodiques du DG (synthèse planifiée des équipes) ; OAuth des connecteurs MCP.

## Session 2026-11-16 (11) — Connecteurs MCP en libre-service (Phase B) + refonte graphique

### Réalisé
- Connecteurs MCP (docs/05 §11, ADR-051) : migration `20261116120000_mcp_connectors` (`connectors`,
  `connector_tools`, `tools.archived_at`), client MCP (SDK officiel, anti-SSRF), jetons chiffrés
  AES-256-GCM, politiques par outil (lecture / validation / désactivé), gateway dynamique, définitions
  d'outils transmises au modèle, événements `tool.connector.updated` et `agent.grants.updated`.
- API : `GET/POST /v1/connectors`, `/sync`, `/tools/:action/policy`, `/remove`, `POST /v1/agents/:id/grants`.
- Cockpit : panneau « Connecteurs » (⇄), « Modifier les outils » sur la fiche agent, timeline.
- Correctif : `HIDE_DEMO_ORG` n'était pas transmis à l'authentification (désormais appliqué).
- Refonte graphique (avatars détaillés, décor de bureau, ADR-050), FPS −7 % sur /bench.
- Production : `CONNECTOR_SECRET_KEY` générée par install.sh / update.sh, passée à l'API et au worker.

### Tests (exécutés le 2026-11-16)
- `pnpm lint && pnpm typecheck` : OK. `pnpm test` : 143/143 (dont 6 API + 3 worker connecteurs contre un
  vrai serveur MCP local). `pnpm e2e` : 22/22 (dont `connectors.spec.ts`).

### Écarts connus
- OAuth MCP (connexion « Se connecter avec… ») non géré : jeton d'accès uniquement.
- Le DNS est vérifié avant l'appel ; un changement DNS entre vérification et connexion (rebinding)
  reste théoriquement possible.

### Prochaine tâche exacte
OAuth pour les serveurs MCP qui l'exigent ; rapports périodiques du DG.

## Session 2026-11-16 (10) — Outils réels en LIVE, démo masquée (Phase A)

### Réalisé
- Catalogue : `availability` demo/live ; outils réels `web` (recherche + lecture de pages, outils serveur
  Anthropic `web_search`/`web_fetch`), `company` (état réel : agents, budgets, missions, validations),
  `library` (enregistrer/lister/lire des documents). Les outils fictifs (CRM, email…) ne sont plus
  proposés ni exécutables en LIVE (`DEMO_TOOL_DISABLED`, ADR-048).
- Migration `20261116090000_live_real_tools` : table `documents`, `organizations.allow_demo_tools`.
- Worker : recherches/lectures web enregistrées comme invocations (`web.search`/`web.fetch`), coût des
  recherches (10 $/1000) ajouté au coût LLM et à la réservation de budget ; gestion de `pause_turn`.
- API : `GET /v1/documents?taskId&query`, `GET /v1/documents/:id` ; `/v1/tools` filtré par mode ;
  `HIDE_DEMO_ORG` (ADR-049). Cockpit : section « Documents produits » (lire, télécharger .md).
- Production : `HIDE_DEMO_ORG=true` par défaut, `install.sh` ne charge plus la démo.

### Tests (exécutés le 2026-11-16)
- `pnpm lint && pnpm typecheck` : OK. `pnpm test` : 134/134. `pnpm e2e` : 21/21.

### Écarts connus
- Un agent live créé avant cette version avec des outils fictifs (ex. CRM) verra ses appels refusés :
  le recréer avec Web / Entreprise / Bibliothèque.
- Section documents non couverte en e2e (exige un vrai appel LLM) ; couverte par les tests API/worker.

### Prochaine tâche exacte
Phase B : page « Connecteurs » en libre-service (serveurs MCP : URL + jeton, découverte des outils,
politique par outil lecture/validation/désactivé, secrets chiffrés, droits, audit).

## Session 2026-11-15 (9) — Kit de déploiement VPS (Hostinger)

### Réalisé
- `infra/deploy/install.sh` : installation complète sur Ubuntu 24.04 (Docker, pare-feu UFW 22/80/443,
  mises à jour de sécurité), secrets générés (`openssl rand`), clé Anthropic saisie sans affichage,
  `.env.production` en 600, construction et démarrage, organisations démo + LIVE, sauvegarde
  quotidienne (cron, 14 jours). Relançable sans perte de configuration.
- `infra/docker-compose.vps.yml` + `infra/deploy/Caddyfile` : HTTPS automatique (Let's Encrypt)
  devant cockpit et API, aucun autre port publié ; adresses gratuites `sslip.io` par défaut.
- `update.sh` (sauvegarde puis mise à jour), `backup.sh`, service `admin` (CLI ponctuelles) ; la clé
  Anthropic n'est transmise qu'au worker.
- Guide pas à pas : `docs/DEPLOIEMENT-HOSTINGER.md` (commande, terminal, questions, connexion,
  mise à jour, restauration, sécurité).

### Tests (exécutés le 2026-11-15)
- `shellcheck` sans avertissement sur les scripts ; `docker compose config` valide.
- Pile complète démarrée avec la surcouche VPS (certificats locaux) : santé OK, cockpit 200 en
  HTTPS, API 401 sans jeton et rôle admin avec jeton, port interne non exposé, seed + organisation
  LIVE, sauvegarde OK ; navigateur : connexion par jeton, temps réel via le proxy, bascule LIVE,
  aucune erreur ; restauration après sinistre : état identique (12 agents, séquence 24).
- Bugs trouvés et corrigés pendant ces tests : relecture du fichier de configuration qui cassait
  avec un nom d'entreprise contenant une espace ; directive `email` vide refusée par Caddy.

### Écarts connus
- Non testés ici : la commande Hostinger, un vrai certificat Let's Encrypt (serveur joignable
  requis), le clonage d'un dépôt privé (jeton GitHub en lecture seule demandé par git).
- Temporal en mode serveur de développement (SQLite) sur le VPS : suffisant pour un usage
  personnel, Temporal Cloud/cluster pour une production exigeante.

### Prochaine tâche exacte
Accompagner l'installation sur le VPS de l'utilisateur, puis vérification réelle avec Claude.

## Session 2026-11-15 (8) — Annulation et relance des missions

### Réalisé
- Nouvel événement **`task.cancelled`** (`reason`, `retriedAs`) dans les contrats Zod et
  `specs/events.schema.json`, appliqué par le réducteur partagé.
- **Annuler** une tâche en file ou bloquée (`POST /v1/tasks/:id/cancel`, motif obligatoire,
  opérateur+) : l'agent au repos est libéré (règle `activityAfterCancel` identique serveur/client).
  Une tâche en cours ou en attente de validation n'est pas interrompue (son workflow suit son cours).
- **Relancer** une tâche bloquée ou en échec (`POST /v1/tasks/:id/retry`) : nouvelle tâche
  identique (même agent, même mission) ; la bloquée est annulée et reliée (« voir la nouvelle
  tâche »). Cas d'usage : missions bloquées faute de clé, relancées après son ajout.
- Cockpit : boutons « ↻ Relancer » et « ⊘ Annuler » dans l'inspecteur de tâche (selon les droits),
  événement lisible dans la timeline ; libellés KPI sur deux lignes au lieu d'être tronqués à 1440 px.

### Tests (exécutés le 2026-11-15)
- `pnpm lint` OK · `pnpm typecheck` OK · `pnpm test` : **129 tests passés** (17 fichiers), dont
  annulation (file, bloquée, double annulation, motif, tâche en cours refusée), relance (liaison,
  agent en file, refus après annulation), viewer 403, projection serveur = rejeu client.
- `pnpm e2e` : **21 tests passés** ; le scénario live inclut désormais relance puis annulation.

### Écarts connus
- Toujours aucun appel réel à Claude vérifié (pas de clé dans cet environnement).
- Annulation d'une tâche en cours / en attente de validation non proposée (nécessite l'arrêt
  propre du workflow Temporal et l'expiration de la validation).

### Prochaine tâche exacte
Avec une clé : vérification réelle (`pnpm live:init`, agent, mission, coût). Ensuite : annulation
des tâches en cours via signal Temporal, puis premier connecteur réel en lecture seule.

## Session 2026-11-15 (7) — Live encadré (sans clé Anthropic)

**État : organisations LIVE opérationnelles de bout en bout ; seul l'appel réel à Claude reste à
vérifier (aucune clé fournie dans cet environnement).**

### Réalisé
- **Organisation LIVE** : `pnpm live:init --name "…" [--budget 5] [--admin-sub <sub OIDC>]` crée une
  organisation séparée de la démo (6 départements calqués sur le plan, budget mensuel à plafond dur,
  administrateur local membre), sans agent.
- **Agents définis par un humain** : `POST /v1/agents` (admin, organisation live uniquement,
  Idempotency-Key). Droits exactement cochés, validés contre le catalogue (`high_impact` et actions
  de plateforme refusés), budget à plafond dur, poste libre du département ; les consignes de
  l'humain s'ajoutent aux règles de la plateforme. Acteur de `agent.created` = l'humain.
- **Missions libres** (`kind: custom`, titre + consignes, agent explicite) : réservées aux
  organisations live (la démo reste déterministe) ; exécutées avec les seuls outils accordés.
- **Worker multi-organisations** : un dispatcher par organisation, y compris celles créées après le
  démarrage ; l'autopilote n'invente du travail que pour la démo. Sans `ANTHROPIC_API_KEY`, une
  mission live est bloquée `PROVIDER_UNAVAILABLE` (visible, aucune exécution simulée).
- **Cockpit** : sélecteur d'organisation (DEMO / LIVE, `X-Org-Id` et `auth.orgId`, adhésion vérifiée
  par le serveur), badge LIVE « modèle réel · outils sans effet externe », formulaire « + Agent »,
  « + Nouvelle mission » et « Confier une mission » ; état vide guidé. Les pièces de la carte sont
  reliées aux départements par `roomId` (exposé dans le snapshot).
- **Corrections de tests instables** : acquittement d'alerte et validation d'email ciblent
  désormais l'élément exact (numéro de séquence, `data-task-id`) car l'autopilote démo crée des
  alertes et validations en parallèle.

### Tests (exécutés le 2026-11-15)
- `pnpm lint` OK · `pnpm typecheck` OK.
- `pnpm test` : **124 tests passés** (16 fichiers) dont live : org séparée et idempotente, agent créé
  par un admin (droits exacts, poste, budget, consignes, acteur humain), refus (fort impact,
  plateforme, outil inconnu, org démo), mission libre exécutée avec un faux Claude (outils accordés
  seulement, coût imputé, provenance live), blocage `PROVIDER_UNAVAILABLE` sans clé, dispatcher par
  org sans autopilote en live ; API : `/v1/me` + bascule `X-Org-Id`, 403 hors adhésion, rôles et
  idempotence de `POST /v1/agents`, validation des missions, isolation temps réel démo/live.
- `pnpm e2e` : **21 tests passés** dont la bascule vers une org LIVE, la création d'agent depuis le
  cockpit, la mission bloquée sans clé et le retour à la démo sans fuite.
- Capture : `docs/screenshots/live-mission-1440.png`.

### Écarts connus
- **Aucun appel réel à Claude vérifié** : la clé ne peut pas être fournie à cet environnement cloud
  (le domaine Anthropic n'accepte pas de secret réseau) ; à tester dans une session dont
  l'environnement définit `ANTHROPIC_API_KEY`, ou sur un poste local.
- Pas d'annulation de mission depuis le cockpit (une mission bloquée reste visible comme telle).
- Outils : uniquement les adaptateurs démo (aucun connecteur réel ; `APP_MODE=live` refusé).
- À 1440 px, avec le sélecteur d'organisation, certains libellés KPI sont tronqués.

### Prochaine tâche exacte
Avec une clé : `pnpm live:init`, créer un agent, lancer une mission, vérifier coût et résultat réels.
Ensuite : annulation de mission, premier connecteur réel en lecture seule.

### Commandes de reprise
```bash
cp .env.example .env && pnpm install
docker compose up -d --wait
pnpm db:migrate && pnpm db:seed
pnpm live:init --name "Ma Société"
pnpm dev
pnpm lint && pnpm typecheck && pnpm test && pnpm e2e
```

## Session 2026-11-15 (6) — M5 : durcissement et déploiement

**Milestone courant : M5 livré (hors écarts listés). Le plan M0–M5 est parcouru.**

### Réalisé
- **Authentification de production (OIDC)** : l'API vérifie des jetons d'accès JWT (découverte,
  JWKS en cache, `iss`, `aud`, `exp`, algorithmes autorisés). Utilisateurs et rôles lus en base à
  chaque requête ; identité inconnue => 403, aucun compte créé implicitement ; révocation immédiate.
  `pnpm users grant|revoke|list`. Socket.IO authentifié de la même façon.
- **Cockpit** : connexion Authorization Code + PKCE (client public, jeton en sessionStorage
  uniquement), écrans « Connexion requise » / « Accès non autorisé », déconnexion.
- **Sécurité HTTP** : helmet (CSP `default-src 'none'` sur l'API), CORS restreint sans cookies
  (pas de CSRF possible), limitation de débit (`RATE_LIMITED`), CSP de production du cockpit
  (vérifiée sans violation, carte et WebSocket fonctionnels).
- **Configuration validée au démarrage** : en production, refus sans authentification, avec des
  origines ou un émetteur HTTP, ou avec un OIDC partiel ; `APP_MODE=live` toujours refusé.
- **Sauvegarde / restauration** : `pnpm db:backup`, `db:restore` (à côté de la base en service,
  confirmation, mot de passe hors ligne de commande), `db:verify` (séquence contiguë, `last_seq`).
  Restauration testée en CI et via la CLI réelle (1 824 événements restaurés, intégrité OK).
- **OpenTelemetry** : spans `http.request`, `tool.invoke`, `llm.invoke` ; export OTLP seulement si
  configuré ; liste blanche d'attributs (aucun prompt, PII ou contenu injecté — testé).
- **Images Docker** : API + worker (dépendances de production, non-root, healthcheck, aucun
  gestionnaire de paquets au démarrage, 1,24 Go contre 2,65 Go initialement), cible `migrate`,
  cockpit Next standalone (411 Mo). `infra/docker-compose.prod.yml` vérifié de bout en bout :
  migrations, seed démo optionnel, API, worker, cockpit ; une tâche créée via l'API a été exécutée
  par le worker conteneurisé via Temporal.
- **Charge** : `/v1/bootstrap` p95 = 164 ms (p50 124 ms) avec 200 tâches et 10 clients
  concurrents (cible < 500 ms). Banc de rendu `/bench?agents=N` (monde synthétique local).
- **CI** : audit des dépendances de production, construction des trois images, contrôle du refus de
  démarrage sans authentification.
- **Runbooks** : `docs/RUNBOOKS.md` (incident, accès, sauvegarde, déploiement, observabilité,
  ajout d'outil et d'agent, charge).
- **Corrections** : boucle du worker avec attente exponentielle (plus d'erreur toutes les 300 ms sur
  base vide) ; variante d'avatar inconnue => avatar neutre au lieu d'un carré noir ; replay :
  curseur désactivé pendant le chargement et erreur de chargement affichée ; échange OIDC unique
  même si l'effet React est rejoué.

### Tests (exécutés le 2026-11-15)
- `pnpm lint` OK · `pnpm typecheck` OK · `pnpm build` OK · `pnpm audit --prod` : aucune vulnérabilité.
- `pnpm test` : **113 tests passés** (14 fichiers) dont M5 : OIDC (jeton valide, expiré, mauvaise
  audience/émetteur/signature, identité non accordée, viewer, révocation, Socket.IO), en-têtes, CORS,
  limitation de débit, validation de configuration, sauvegarde/restauration/intégrité, traces sans
  données sensibles, charge bootstrap.
- `pnpm e2e` : **20 tests passés** — scénarios M1–M4 + connexion PKCE réelle contre un fournisseur OIDC factice (admin,
  viewer en lecture seule, identité refusée) + banc 50 avatars.
- Images construites et démarrées localement ; pile de production complète démarrée puis détruite.

### Mesures de rendu (honnêtes)
Rendu logiciel (Chromium sans GPU, 4 vCPU) : 1 avatar ≈ 35 img/s, 12 ≈ 30–32, **50 ≈ 21–24**
(23–42 selon le mode de lancement du navigateur), 100 ≈ 15–19, 200 ≈ 9–15. Le plafond est fixé par
le rendu logiciel lui-même (≈ 35 img/s à 1 avatar). Les cibles de docs/08 (60 img/s à 12, > 30 à
50) concernent une machine de bureau avec GPU : **non vérifiées ici**. Une optimisation (sol et murs
précalculés en texture) a été essayée puis retirée : aucun gain mesurable dans cet environnement.

### Écarts connus
- Cibles d'images/s non vérifiables sans GPU ; à mesurer sur le poste de référence (`/bench`).
- Pas de jeton de rafraîchissement OIDC : reconnexion à l'expiration du jeton d'accès.
- Coffre de secrets : variables d'environnement du service (pas de Vault/KMS intégré) ; les images
  n'embarquent aucun secret.
- Temporal de développement dans le compose de production : Temporal Cloud/cluster recommandé.
- Mode `live` (connecteurs réels, organisation live) toujours refusé au démarrage.
- Les tests e2e ne sont pas vérifiés par `tsc` (transpilés par Playwright).
- Accorder/révoquer un accès humain passe par la CLI (journal d'exploitation), pas encore par un
  événement métier visible dans la timeline.

### Prochaine tâche exacte
Au-delà de M5 : mode live encadré (organisation live, premier connecteur réel en lecture seule,
identité de service, validation humaine), puis mesure de rendu sur poste avec GPU.

### Commandes de reprise
```bash
cp .env.example .env && pnpm install
docker compose up -d --wait
pnpm db:migrate && pnpm db:seed
pnpm dev
pnpm lint && pnpm typecheck && pnpm test && pnpm e2e && pnpm build
```

## Session 2026-11-15 (5) — M4 : Command Center (alertes, santé outils, replay, recherche, rôles)

**Milestone courant : M4 terminé (hors éléments listés en écarts). Prochain : M5.**

### Réalisé
- **Cycle de vie d'agent** : `agent.paused` / `agent.resumed` / `agent.deactivated` (motif obligatoire ≥ 3 car.,
  Idempotency-Key). Pause : la tâche en cours se termine, aucune nouvelle ne démarre. Désactivation (admin) refusée s'il
  reste des tâches ouvertes ; elle **libère le poste** (`deskAnchor = retired:<id>`, même règle dans le réducteur).
- **Alertes persistées** (migration `m4_alerts`) : dérivées des événements dans la même transaction que `event_log`
  (`alertFromEvent`, partagé client/serveur ; id = eventId). Niveaux info/warning/error/critical. Acquittement idempotent
  (operator+), qui n'est pas un événement métier. `GET /v1/alerts`, `POST /v1/alerts/:id/ack`.
- **Indicateurs serveur** `GET /v1/metrics/summary?window=1h|24h|7d` : taux de succès sur échantillon réel (« — » sans
  échantillon), appels/coût LLM, santé par outil (appels, échecs, taux d'erreur, p95, dégradé si ≥ 50 % d'erreurs sur ≥ 2
  appels). `GET /v1/me` : rôle + capacités.
- **Cockpit** : recherche globale Ctrl/Cmd+K (agents, tâches, outils, départements, validations) ; filtres de département
  (avatars des autres départements estompés, liste équipe, mur d'outils et timeline filtrés) ; filtre de type de timeline ;
  overlay de liens agent→outil animés (uniquement invocations actives, ≤ 5 tracés + « +N regroupés ») et dock d'outils
  cliquable sur la carte ; centre d'alertes (tiroir, niveaux, acquittement) ; KPI « Succès » avec fenêtre 1 h/24 h/7 j ;
  santé dans l'inspecteur d'outil ; boutons Suspendre/Reprendre/Désactiver dans l'inspecteur d'agent.
- **Replay** : reconstruction côté navigateur à partir du journal (`/v1/events`, points de contrôle tous les 200
  événements, même réducteur), lecture 0,5–4×, curseur, bandeau REPLAY permanent ; toute l'UI passe en lecture seule
  (aucun bouton mutateur, KPI serveur masqués) ; vérifié en e2e : **aucune requête non-GET** pendant le replay.
- **Rôles dans l'UI** : boutons mutateurs affichés selon les capacités de `/v1/me` (viewer : aucun) ; le serveur revérifie.
- **Corrections** : hook React appelé après un retour anticipé (inspecteur de validation) + règle ESLint
  `react-hooks/rules-of-hooks` ajoutée ; animations d'avatar arrêtées avant destruction (crash en replay arrière) ;
  barre supérieure compacte à 1440 px ; débordement horizontal du panneau latéral ; tests e2e S05/M4 désormais
  autonettoyants (recrue désactivée, validation refusée) donc rejouables sur la même base.

### Tests (exécutés le 2026-11-15)
- `pnpm lint` OK · `pnpm typecheck` OK · `pnpm --filter @company-os/web build` OK.
- `pnpm test` : **93 tests passés** (10 fichiers) dont M4 : pause/reprise/désactivation (viewer 403, operator 403 pour
  désactiver, 409 si tâches ouvertes, poste libéré), alertes (même transaction, acquittement idempotent, viewer 403,
  cohérence projection serveur = rejeu client), seed sans alerte, métriques (succès, outil dégradé, null sans
  échantillon), isolation entre organisations (API + temps réel, S10).
- `pnpm e2e` : **15 tests passés**, exécuté deux fois de suite sur la même base. Nouveaux : recherche Ctrl+K, filtre de
  département, S13 (≤ 5 liens, chacun adossé à une invocation serveur), replay sans requête mutatrice, pause/reprise
  d'agent + acquittement d'alerte.
- Captures : `docs/screenshots/m4-cockpit-1440.png`, `docs/screenshots/m4-cockpit-1920.png`.

### Écarts connus
- Timeline non virtualisée : elle affiche la fenêtre récente du snapshot ; l'historique complet passe par le replay.
- Pas de stockage d'artefacts S3 ni de rétention configurable des événements/alertes.
- Rôles : en local, seul le principal dev (admin) ou l'en-tête de test `x-dev-role` ; vrais comptes = OIDC (M5).
- Le replay charge tout le journal dans le navigateur (adapté à quelques milliers d'événements, pas plus).
- Un défaut de composition a été observé en Chromium headless quand un panneau défilant court recouvre le canvas WebGL ;
  contourné (centre d'alertes en tiroir pleine hauteur), non reproduit hors headless faute de navigateur réel ici.

### Prochaine tâche exacte
M5 : authentification OIDC + cookies/CSRF/CSP, secrets hors `.env`, images Docker de prod, sauvegarde/restauration
PostgreSQL testée, OpenTelemetry, test de charge 50+ avatars, CI complète (lint/typecheck/test/e2e/build), runbooks.

### Commandes de reprise
```bash
cp .env.example .env && pnpm install
docker compose up -d --wait
pnpm db:migrate && pnpm db:seed
pnpm dev
pnpm lint && pnpm typecheck && pnpm test && pnpm e2e && pnpm build
```

## Session 2026-11-15 (4) — M3 : entreprise organisée (validations, recrutement, réunions, délégation)

**Milestone courant : M3 terminé. Prochain : M4.**

### Réalisé
- **Validations humaines** (`approval_requests`, `approval.requested/decided`) : toute écriture externe (ex. `send_email`)
  met l'invocation en `waiting_approval` ; le workflow Temporal attend durablement le signal `approvalDecided` envoyé par
  l'API (repli : vérification en base toutes les 20 s, expiration à échéance). À la reprise, la gateway revérifie grant,
  kill switch et mode (TOCTOU). Refus/expiration => invocation `rejected`, jamais exécutée. Décision : humains (admin)
  uniquement, terminale, idempotente au double-clic, contraire => CONFLICT.
- **Recrutement (S05)** : action plateforme `propose_agent` (RH) => demande `agent_hire` (aucun agent créé). Approbation
  admin => `agent.created` + `agent.activated` (acteur = l'humain), droits minimaux explicites, budget plafonné, version 1,
  poste libre du département (unicité org+poste) ou salle d'attente de l'accueil. L'avatar apparaît à l'accueil puis
  marche vers son poste ; pas de seconde animation au rechargement.
- **Réunions (S06)** : action `convene_meeting` => salle libre, participants disponibles (un agent occupé n'est pas
  arraché à sa tâche), un siège réservé chacun, `meeting.started` ; synthèse + décisions structurées + délégation,
  `meeting.completed`, retour au poste. Bulle de sujet sur la table, badge « RÉUNION ».
- **Délégation** : `parent_task_id`/`depth`, profondeur ≤ 3, ≤ 5 sous-tâches par parent, cycles d'agents refusés,
  corrélation partagée avec la tâche parente. Assignation automatique : priorité aux agents autorisés pour l'outil requis.
- **Outil « Plateforme »** : actions internes (proposer, réunir, déléguer) passant par la gateway => visibles, auditées.
- **API** : `GET /v1/approvals`, `GET /v1/approvals/:id`, `POST /v1/approvals/:id/decide` (admin, Idempotency-Key, signal
  Temporal), `GET /v1/meetings`, `GET /v1/meetings/:id`.
- **Web** : boîte « À valider » toujours visible, KPI approbations, inspecteurs Validation (aperçu rédigé, motif,
  traçabilité, Approuver/Refuser) et Réunion (participants, sièges, synthèse, décisions, tâches déléguées), badge
  VALIDATION, délégation visible dans l'inspecteur de tâche, nouveaux événements dans la timeline.

### Tests (exécutés le 2026-11-15)
- `pnpm lint` OK · `pnpm typecheck` OK · `pnpm build` OK.
- `pnpm test` : **85 tests passés** (9 fichiers) dont M3 : action externe approuvée (une seule exécution, séquence
  d'événements exacte), refusée (rejetée, tâche bloquée), décision humaine seulement / double-clic / contraire, S05
  (aucun agent avant décision, poste libre, droits explicites, acteur humain, refus, salle d'attente), S06 (3 sièges
  distincts, décisions, sous-tâche déléguée, participant occupé exclu), délégation (cycle, profondeur, fan-out), signal
  Temporal réel, API (rôles, idempotence). Projection serveur = rejeu client vérifiée à chaque scénario.
- `pnpm e2e` : **10 tests passés** dont S05 (approbation depuis le cockpit + persistance au rechargement), S06 (inspecteur
  de réunion), validation d'email depuis l'inbox.
- Capture : `docs/screenshots/m3-meeting-approvals-1440.png`.

### Écarts connus
- Synthèses et décisions de réunion déterministes (démo) : pas encore de contributions LLM par participant.
- Pas de désactivation/pause d'agent individuelle (`agent.paused/deactivated`) ni de gestion des permissions depuis l'UI.
- Une seule salle de réunion ; si elle est occupée, la réunion échoue (`ROOM_BUSY`) au lieu d'être replanifiée.
- Le cockpit et le worker continus live attendent toujours l'authentification (M5).

### Prochaine tâche exacte
M4 : overlay agent→outil (≤ 5 liens, regroupement), recherche Ctrl+K, filtres de département, santé des outils et
KPI par fenêtre (1h/24h/7j), replay scrubbable sans effet, rôles viewer/operator/admin dans l'UI, pause/désactivation
d'agent, alertes persistées avec acquittement.

### Commandes de reprise
```bash
cp .env.example .env && pnpm install
docker compose up -d --wait
pnpm db:migrate && pnpm db:seed
pnpm dev
pnpm lint && pnpm typecheck && pnpm test && pnpm e2e && pnpm build
```

## Session 2026-11-15 (3) — M2 : agent LLM borné, outils sécurisés, coûts, Temporal

**Milestone courant : M2 terminé (parcours LIVE réel non vérifié faute de clé). Prochain : M3.**

### Réalisé
- **Temporal** : service `temporal` dans `docker-compose.yml` (dev server 1.5.1, UI http://localhost:8233). Workflow
  `agentTaskWorkflow` (apps/worker/src/workflows) : la boucle d'agent est déterministe, chaque appel modèle / outil /
  préparation / clôture est une Activity avec timeout et retries. `workflowId = agent-task-<taskId>` (démarrage idempotent).
  Mode `ORCHESTRATOR=inline` conservé pour les tests sans serveur.
- **`packages/agents`** : interface `LLMProvider` ; `AnthropicProvider` (SDK officiel, Messages API + tool use, effort
  explicite, repli serveur `fallbacks: "default"`, outils `strict`, erreurs classées retryable/définitive) ;
  `ScriptedDemoProvider` (démo déterministe, même protocole, zéro appel) ; `MockProvider` (tests). Prompts runtime
  versionnés (docs/13, `PROMPT_VERSION`), sorties d'outils encapsulées `<donnees_non_fiables>`, résultat final via
  `submit_result` validé par Zod (`AgentResult`). Boucle bornée : `maxSteps`, durée, plafond de coût du run, relance unique
  sans résultat, refus modèle, `needs_approval` -> tâche bloquée.
- **`packages/policies`** : rédaction (emails, téléphones, IBAN, cartes, secrets), arithmétique de budget (réserve,
  seuil, pas de division par zéro), tarification depuis `config/llm-pricing.json` (versionnée, datée ; coût = « estimé »).
- **DB (migration `m2_agents_costs_budgets`)** : `agent_versions` (instructions + politique modèle + limites, immuables),
  `llm_usage` (unique par run+étape), `budgets` (org/agent, plafond dur, alerte 80 %), usage cumulé sur `agent_runs`.
  Kill switch (`system.paused/resumed`), `budget.threshold_reached`, usage dans `agent.run.completed`.
- **Gateway** : sorties redigées avant stockage et avant renvoi au modèle ; tout appel d'outil (même non autorisé)
  est audité puis refusé. Fixture d'injection de prompt dans le CRM démo.
- **API** : `POST /v1/system/pause|resume` (admin, Idempotency-Key), `GET /v1/budgets`, détail des runs dans
  `GET /v1/tasks/:id` (fournisseur, modèle, version, workflow, tokens, coût par appel).
- **Web** : KPI coût IA réel (micro-dollars, « estimé » / « aucun appel LLM »), bouton Pause système avec confirmation,
  bannière de pause, carte de run dans l'inspecteur de tâche, budget de l'agent, nouveaux événements dans la timeline.
- `pnpm agent:live-smoke` : exécute UNE tâche avec le vrai modèle Anthropic (org live séparée, outils démo, budget $2).

### Tests (exécutés le 2026-11-15)
- `pnpm lint` OK · `pnpm typecheck` OK (9 packages) · `pnpm build` OK.
- `pnpm test` : **72 tests passés** (8 fichiers) dont : boucle bornée (maxSteps, coût, refus, résultat invalide),
  requête Anthropic construite via fetch simulé (aucun réseau), parcours live avec MockProvider (coûts estimés, budgets
  imputés, alerte 80 %, plafond dur avant tout appel, fournisseur absent = échec fermé), **injection de prompt** (donnée
  encapsulée, PII rédigée, `send_email` refusé et audité), kill switch, reprise après crash, **workflow sur un vrai
  serveur Temporal** (idempotence du démarrage, activités dans l'historique).
- `pnpm e2e` : **7 tests passés** (stack complète avec orchestration Temporal) dont inspecteur de run et kill switch (S12).
- Constaté manuellement : un worker tué en plein run -> le workflow reprend au redémarrage (tâches terminées sans doublon).
- Capture : `docs/screenshots/m2-run-inspector-1440.png`.
- **Non vérifié** : appel réel à l'API Anthropic (`ANTHROPIC_API_KEY` absente ; `pnpm agent:live-smoke` refuse proprement).

### Écarts connus
- Cockpit et worker continus en mode LIVE non ouverts : nécessitent une vraie authentification (M5). Le live se vérifie
  via `pnpm agent:live-smoke`.
- OpenTelemetry reporté à M5 (logs JSON corrélés en attendant). Pas d'approbations (M3) : toute écriture externe est refusée.
- Si une activité modèle est rejouée après l'appel mais avant l'enregistrement, le second appel n'est pas compté (idempotence
  par étape) : sous-estimation possible, documentée.
- Budgets affichés côté client mis à jour à la fin du run (le contrôle serveur, lui, est fait avant chaque appel).

### Prochaine tâche exacte
M3 : `approval_requests` + `approval.requested/decided` (signal Temporal de reprise), réunions (`meeting.started/completed`,
sièges réservés), proposition RH -> approbation admin -> `agent.created/activated` avec spawn à l'accueil, délégation
bornée (profondeur 3, cycles rejetés), inspecteurs réunion/approbation.

### Commandes de reprise
```bash
cp .env.example .env && pnpm install
docker compose up -d --wait          # PostgreSQL + Temporal (UI :8233)
pnpm db:migrate && pnpm db:seed
pnpm dev                             # API :4000, worker Temporal, web :3000
pnpm lint && pnpm typecheck && pnpm test && pnpm e2e && pnpm build
ANTHROPIC_API_KEY=... pnpm agent:live-smoke   # optionnel, appel réel payant
```

## Session 2026-11-15 (2) — Alignement M0 sur les specs + M1 (vertical slice)

**Milestone courant : M1 terminé. Prochain : M2.**

### Réalisé
- Pack de specs rangé (`docs/`, `specs/`, `examples/`, `references/`), ADR fusionnés.
- **Contrats** (`packages/contracts`) : enveloppe v1 conforme à `specs/events.schema.json` (eventId, orgId, seq par org,
  aggregate*, correlation/causation, provenance, classification), 14 types de payloads M1 (agent, task, run, tool.invocation),
  statuts + transitions (docs/03 §4), catalogue 8 outils + 7 tâches démo, snapshot bootstrap, protocole Socket, codes d'erreur.
  Test de contrat : enum Zod == enum JSON Schema ; l'exemple `agent-tool-cycle.json` valide l'enveloppe.
- **Monde** (`packages/world`) : carte hq-v1 36×26 (6 départements + réunion + café + accueil, cloisons, portes, mobilier,
  ancres desk/meeting_seat/cafe/entry), A* 4-directions, réducteur idempotent avec détection de trou, KPI, projection visuelle
  (bureau / pause café cosmétique / pose travail-outil), présence « X/Y au poste ».
- **DB** (`packages/db`) : schéma M1 (organizations, users, memberships, departments, agents, agent_tool_grants, tools, tasks,
  agent_runs, tool_invocations, event_log, outbox, idempotency_keys). `withOrgTx` = seul chemin d'écriture (verrou ligne org,
  seq contigu, event_log + outbox dans la même transaction). Services tâches/invocations avec transitions vérifiées et
  concurrence optimiste. Seed relançable : 12 agents, 6 départements, 8 outils, admin local.
- **Outils** (`packages/tools`) : `ToolGateway` (grant explicite, risque : external_write -> APPROVAL_REQUIRED, high_impact refusé,
  kill switch, échec fermé démo, Zod, timeout, retry borné), 9 adaptateurs démo déterministes (ERP fetch_invoice = 503 simulé).
- **Worker** (`apps/worker`) : exécute les tâches sans navigateur, une par agent, concurrence bornée, reprise après crash
  (étapes idempotentes), autopilote démo déterministe et étiqueté (`actor: demo-autopilot`).
- **API** (`apps/api`) : `/health/live`, `/health/ready`, `/v1/me|bootstrap|departments|agents|agents/:id|tasks|tasks/:id|tools|
  tool-invocations|tool-invocations/:id|events`, `POST /v1/tasks` (Idempotency-Key obligatoire, rôle operator+), enveloppes
  `{data,meta}` / `{error:{code,message,requestId}}`, principal de dev limité (dev/test + démo + localhost), Socket.IO
  `events:resume` / `domain:event` / `sync:required`, relais outbox.
- **Web** (`apps/web`) : cockpit 1 écran — topbar (DEMO, 6 KPI), rail (recentrer/zoom), carte Phaser isométrique pixel art
  procédurale (murs, fenêtres, enseigne, cloisons colorées, bureaux avec écrans reflétant l'état réel, plantes, café, accueil),
  12 avatars (8 variantes, marche A* animée, pose travail, chip outil / BLOQUÉ / PAUSE), badges de département, pan/zoom,
  hitbox découplée ; panneau droit inspecteur (agent, tâche, invocation, département, outil) ou liste Équipe (alternative
  HTML) ; mur des outils Actifs/Récents (durées depuis les horodatages persistés) ; timeline live cliquable ; toasts.

### Tests (exécutés le 2026-11-15)
- `pnpm lint` OK · `pnpm typecheck` OK (7 packages) · `pnpm build` OK.
- `pnpm test` : **46 tests passés** (contrats 8, monde 8, DB 9, workflow/worker 9, API 12) — dont S02, S04, S07, S09,
  reprise après crash, seq contigu sous concurrence, projection serveur = rejeu client.
- `pnpm e2e` : **5 tests passés** — S01 premier affichage, clic avatar dans le canvas -> inspecteur, S02 cycle complet + refresh,
  S03 coupure WebSocket en plein run (aucun événement perdu/doublé), S04 erreur ERP visible.
- Captures : `docs/screenshots/m1-cockpit-1440.png`, `docs/screenshots/m1-cockpit-1920.png`.
- CI : `.github/workflows/ci.yml` (lint/typecheck/test/build + job e2e) — **écrit, pas encore exécuté sur GitHub**.

### Écarts connus
- Temporal pas encore branché (frontière : `apps/worker/src/workflows`), prévu M2 avec le vrai agent.
- Pas d'approbations, réunions, création d'agent via RH, replay, overlay agent→outil, recherche Ctrl+K (M3/M4).
- Auth réelle absente : seul le principal de dev local existe (refusé hors démo/dev/localhost).
- Performances (fps, p95) non mesurées. Régression visuelle non outillée.
- Les incidents KPI = tâches bloquées/échouées dans la fenêtre bornée du snapshot (pas encore de fenêtres 1h/24h).

### Prochaine tâche exacte
M2 : `packages/agents` (LLMProvider + adaptateur Anthropic, AgentRunner borné maxSteps/coût/timeout), Temporal dans
docker-compose + workflow `qualifyLead`, table `llm_usage` + coûts mesurés/estimés, budgets hard/soft, redaction et
tests de prompt injection ; tout reste testable en démo sans clé.

### Commandes de reprise
```bash
cp .env.example .env && pnpm install
docker compose up -d --wait
pnpm db:migrate && pnpm db:seed
pnpm dev            # API :4000, worker, web :3000
pnpm lint && pnpm typecheck && pnpm test && pnpm e2e && pnpm build
```

## Session 2026-11-15 — M0 (fondations)

### Réalisé

- Monorepo pnpm, TypeScript strict, ESLint (strict, `no-explicit-any`), Prettier, Vitest, Playwright.
- `docker-compose.yml` : PostgreSQL 16 (+ base `companyos_test`).
- `packages/contracts` : événements `agent.spawned`, `agent.moved`, `agent.status_changed` (union discriminée Zod),
  snapshot du monde, protocole Socket.IO, plan du bureau.
- `packages/db` : migration Prisma `init` (Company, Agent, Event, OutboxMessage), `appendEvents` transactionnel
  (verrou par entreprise, validation, état + journal + outbox, idempotency key, séparation demo/live), snapshot
  cohérent, rejeu, relais outbox, seed demo idempotent.
- `apps/api` : `/health`, `GET /api/companies/:id/world|events|agents/:agentId`, Socket.IO `world:subscribe`
  avec rejeu depuis `afterSeq`, relais outbox → rooms.
- `apps/worker` : simulateur demo déterministe (PRNG seedé par `lastSeq`), indépendant du navigateur.
- `apps/web` : QG isométrique Phaser (sol, murs, bureaux avec écrans qui s'allument quand l'agent travaille,
  salle de réunion, café), avatars pixel art animés (marche tuile par tuile, apparition animée), clic avatar →
  inspecteur (état + trace d'actions), roster, KPI, journal temps réel, badge MODE DÉMO, état de connexion.

### Tests (exécutés)

- `pnpm test` : 21 tests passés (contrats, projection, DB/outbox/concurrence/idempotence, API HTTP + Socket.IO, simulateur).
- `pnpm e2e` : 4 tests passés (badge démo, clic avatar dans le canvas → inspecteur, flux temps réel, reprise après coupure WebSocket).
- `pnpm lint`, `pnpm typecheck`, `pnpm build` : OK.
- Capture : `docs/screenshots/m0-hq-1440.png` (1440x900).

### Écarts / non fait

- Docs de spec (`docs/01..09`, `START_HERE.md`, `specs/`, `references/`) absents : M0 interprété depuis `CLAUDE.md`.
- Pas encore de Temporal, de vrais agents LLM, d'outils, de tâches, d'alertes, de politiques, de kill switch ni de mode live.
- Pas de Dockerfiles applicatifs (seul PostgreSQL est conteneurisé).
- Validation visuelle en 1920x1080 non capturée.

> Remplacé par la session M0-alignement + M1 ci-dessous (enveloppe d'événements, schéma et UI refaits selon les specs).

### Session 24b — l'agent Telegram connaît ses outils
- Problème : en conversation Telegram, l'agent répondait « je n'ai pas accès à tes mails » (le prompt de discussion ne listait pas ses outils).
- Correctif : `telegramChatContext` renvoie les outils accordés (libellés FR), `hasGmail`, `mailConnected` ; le prompt les liste, donne l'état Gmail (relié / non relié / non accordé) et impose de lancer une MISSION plutôt que de refuser.
- Tests : `apps/worker/src/telegram-chat.test.ts` (3/3), suite complète 219/219, typecheck + lint verts.
- Suite : toute demande qui parle d'emails vérifie l'état réel de Gmail. Si l'outil n'est pas coché ou la boîte pas reliée, réponse exacte sans appel au modèle (les étapes à faire). Si Gmail est prêt, un rappel explicite est ajouté au message pour qu'il lance une mission même après un refus plus tôt dans le fil. Test ajouté (4/4), suite 220/220.
- Bouton Telegram « ✅ Donner Gmail à cet agent » (callback `gm:grant`) quand Gmail manque : ajoute l'outil Gmail (lister, lire, brouillon, envoi soumis à validation) via `addAgentCatalogTool` → `replaceAgentGrants` (validation du catalogue, événement d'audit), au nom de l'admin qui a relié la conversation. Seule la conversation reliée est acceptée ; l'agent ne s'accorde rien lui-même.
- Correctif déploiement : `SettingsSection` n'incluait pas `'gmail'` → `next build` échouait sur le serveur (TS2367), la mise à jour Gmail n'était donc jamais installée. Corrigé, plus un garde `link.agentId` dans le bouton Telegram. Leçon : vérifier `pnpm typecheck` par son code de sortie (la sortie `-s | tail` masquait l'échec) et lancer `next build` avant de pousser du front.
- Validation avant chaque mission Telegram (ADR-077) : proposition « 📝 Mission proposée » + estimation + boutons Lancer/Annuler ; rien n'est lancé avant « Lancer ». Tests API et worker mis à jour (autre chat refusé, double appui, annulation). typecheck/lint OK (codes de sortie), 220/220 tests.
- Formalisme des messages de mission Telegram (`packages/tools/src/telegram-format.ts`) : « 🚀 MISSION LANCÉE » (titre, agent, consigne, estimation, limite, réf. #XXXXXX) et compte rendu « ✅ MISSION RÉUSSIE / ❌ ÉCHOUÉE / ⛔ BLOQUÉE / ✖ ANNULÉE » (durée, coût réel sommé depuis llm_usage, limite, compte rendu complet ou cause lisible + marche à suivre). Migration `20261202090000_telegram_mission_estimate`. Tests unitaires ajoutés ; 223/223, typecheck/lint OK.
- Messages Telegram tronqués : proposition de mission = consigne complète (plus de coupe à 500) ; lancement = consigne raccourcie en fin de mot ; compte rendu de mission jusqu'à 12 000 caractères (schéma `submit_result` 3 000 → 12 000, `result_text` 8 000 → 12 000) ; la suite d'une mission reprend le résultat complet (`result_text`, plus le résumé de 280) ; validation d'action externe (ex. envoi Gmail) = destinataire, objet et texte complets dans Telegram. 223/223, typecheck/lint OK.

### Session 25 — Bot de messagerie enrichi (lots 1 à 3)
- Cœur multi-canal (ADR-078), migration `20261203090000_messaging_channels` (chat_states, suivi, récurrentes, channel_links, channel_inbox).
- Commandes /agents /missions /budget /pause /reprendre /briefing ; « @Nom » ; ✏️ Modifier ; boutons sous les comptes rendus ; briefing du matin (8 h par défaut, emails non lus si Gmail relié) ; suivi en direct (message de lancement édité) ; récurrentes depuis la discussion ; livrables envoyés en fichier ; photos et PDF lus ; vocaux transcrits (clé Groq facultative).
- Tests : `apps/worker/src/messaging.test.ts` (5 scénarios) ; suite 228/228 ; typecheck, lint, `next build` OK.
- Suite : lot 4 WhatsApp + Messenger (webhooks API signés → `channel_inbox` → worker).
- Lot 4 : WhatsApp + Messenger (ADR-079). API `routes/channels.ts` (réglages + webhooks signés), `packages/tools/src/meta.ts` (transports, analyse des webhooks, pont worker), Réglages › WhatsApp / Messenger (`MetaChannelSettings.tsx`, pas-à-pas Meta, URL + jeton de vérification à copier, code de liaison), tuiles du catalogue reliées aux réglages. Tests : `apps/api/src/channels.test.ts`, `apps/worker/src/meta-channels.test.ts`. Suite 233/233, typecheck/lint/`next build` OK, capture Réglages › WhatsApp vérifiée (1440×900).
- Reprise : pour activer WhatsApp/Messenger en prod, suivre le pas-à-pas affiché dans Réglages ; vocaux : `bash infra/deploy/set-voice-key.sh` (clé Groq).
- Pleins pouvoirs sous validation (ADR-080) : `packages/tools/src/admin-actions.ts` (schéma, résolution, exécution), migration `20261204090000_messaging_admin_actions`, consignes de l'agent de conversation (ne plus refuser, proposer une ACTION). Test « vire tous les employés » + recrutement + droits « * » + budget. 234/234, typecheck/lint OK.
- Conversation agentique (ADR-081) : `apps/worker/src/chat-tools.ts` (outils de lecture selon les droits), boucle outil → réponse dans `telegram-chat.ts`, modèle de l'agent, historique 40 messages. Test « consulte ses missions puis répond ». 235/235, typecheck/lint OK.
- Mode Claude (ADR-082) : `apps/worker/src/claude-chat.ts`, commandes /claude /fin /modele, migration `20261205090000_chat_claude_mode`. Test du parcours complet ; 236/236, typecheck/lint OK.
- Cartes (outils, validations, bandeau d'accueil, organigramme) : barres de couleur latérales retirées, case en verre flouté (fin de globals.css). Capture 1440×900 vérifiée.

### Session 26 — Équipe d'agents Claude Code autonomes (ADR-083 → ADR-087)
- Objectif : infrastructure multi-agents 24 h/24 sur le VPS, pilotée depuis Telegram, avec contrôle humain sur les décisions importantes.
- Socle (commit `0e68031`) : un conteneur durci + un volume par agent (`ws-1..ws-6`, profil `agents`, réseau interne), `apps/runner` (Claude Agent SDK), passerelle dans le worker (port 4100 : travaux, battements, validations, fichiers, résultats, relais LLM qui injecte la clé, applique pause / plafond / budgets et compte l'usage), proxy de sortie à liste blanche (port 4101). Tables `workspaces`, `workspace_jobs`, `task_files`, `agent_messages`, `agent_message_reads` (migration `20261206090000_workspaces`). Reprise après redémarrage (session reprise, 3 tentatives), auto-réparation (2 tentatives), orchestrateur `team.plan` avec dépendances, outil `comms` + dossier `/shared`.
- Cette session (suite) :
  - Équipe par défaut (`packages/tools/src/claude-team.ts`) : Maestro (chef d'orchestre) + Atlas, Nova, Iris, Orion ; budgets 10 $/mois (Maestro) et 20 $/mois (agents). Hypothèse notée dans ADR-087 : équipe généraliste, renommable.
  - Telegram : `/equipe` (état, mission en cours, dernière étape, coûts 30 jours) et bouton « 🚀 Mettre en place l’équipe » → proposition → « ✅ Exécuter ». Actions d'administration `setup_claude_team`, `assign_workspace`, `release_workspace`, `set_model`. Livrables envoyés en fichier, validation « 💻 Action sensible dans son environnement de travail », alertes (environnement hors ligne, seuils de budget), missions récurrentes rattachées à la conversation (migration `20261207090000_schedule_notify`).
  - QG : Réglages › Claude Code (`ClaudeAgentsSettings.tsx`, routes `apps/api/src/routes/workspaces.ts`) : état des environnements, attribution, mise en place avec aperçu puis confirmation, téléchargement des fichiers de mission.
  - Coûts : un modèle sans tarif connu est compté au tarif le plus cher de sa famille (`pricingKey`) ; estimation et plafond Telegram propres aux missions Claude Code ; plafond serveur toujours appliqué.
  - Exploitation : nombre d'environnements choisi selon la mémoire du serveur (≥ 7 Go → 4, ≥ 3,5 Go → 2, sinon 1 ; `AGENT_WORKSPACES` / `WORKSPACE_COUNT`), sauvegarde quotidienne des environnements (`backup_agents`, 7 jours), règle `git push` durcie (`git -C repo push` demandé aussi).
- Tests (exécutés le 2026-12-07, codes de sortie vérifiés) : `pnpm lint` 0, `pnpm typecheck` 0, `pnpm test` 52 fichiers / 264 tests, `pnpm --filter @company-os/web build` 0, `docker compose … --profile agents config` 0. Nouveaux : `claude-team.test.ts` (7), `workspace.test.ts` (8), `workspace-chain.test.ts` (1, vrai SDK → vraie passerelle → API simulée), `egress.test.ts` (6), `commands.test.ts` (4), `apps/api/src/workspaces.test.ts` (2). Capture Réglages › Claude Code vérifiée (1440×900).
- Écarts (non prouvés ici, faute d'accès au VPS et de clé réelle) : construction de l'image `runner` sur le VPS avec l'image de base réelle, démarrage des conteneurs `ws-N` en production, première mission réelle avec la clé Anthropic. `pnpm e2e` non relancé cette session (aucun test e2e sur la nouvelle page).
- Prochaine tâche : après la mise à jour automatique du serveur, envoyer `/equipe` dans Telegram, mettre en place l'équipe, lancer une petite mission d'essai et vérifier le coût affiché. En cas d'environnement « hors ligne » : `cd /opt/company-os && bash infra/deploy/agents.sh`.
- Reprise : `docker compose up -d --wait && pnpm db:migrate && pnpm lint && pnpm typecheck && pnpm test`.

### Session 27 — Messagerie : lecture de tous les contenus (ADR-088)
- Demande : « active la lecture sur telegram de tous les types de contenus (audio, fichier, vidéo, photos etc...) ».
- Envoi n°1 (rien à installer sur le serveur) :
  - Lecteur de documents `packages/tools/src/files/read.ts` + `zip.ts` (aucune dépendance ajoutée) : Word, Excel, PowerPoint, OpenDocument, RTF, EPUB, texte / code / CSV / HTML / `.eml`, archives ZIP / TAR / GZ, anciens `.doc` / `.ppt` (approximatif). Contenu identifié par signature ; décompression plafonnée.
  - Prise en charge des pièces `packages/tools/src/media-intake.ts` : images, PDF, texte extrait, transcription audio, vidéo (images + paroles, ou image d'aperçu), stickers ; plafonds par pièce et par envoi ; messages clairs quand une pièce ne peut pas être lue.
  - Telegram : albums regroupés, documents, fichiers audio, vidéos, messages vidéo, GIF, stickers, lieux, contacts, sondages, messages transférés (jamais exécutés comme commande), réponse à un fichier (relu avec la nouvelle question), réponse à un texte (cité à l'agent). WhatsApp / Messenger : vidéos et stickers.
  - Worker : `apps/worker/src/chat-attachments.ts` (bloc image / PDF / texte commun à l'agent et au mode Claude), consignes généralisées à tous les fichiers ; transcription adaptée aux fichiers (langue détectée, délai 3 min).
- Tests (2026-12-08, codes de sortie vérifiés) : `pnpm lint` 0, `pnpm typecheck` 0, `pnpm test` 54 fichiers / 293 tests. Nouveaux : `files/read.test.ts` (18, vrais fichiers Office / LibreOffice dans `__fixtures__`), `apps/worker/src/messaging-media.test.ts` (11 : album en deux temps, Word, Excel au type annoncé trompeur, long document, illisible / trop lourd / non géré, réponse à un fichier, audio, vidéo, vocal transféré, sticker / lieu / contact / sondage, message transféré, citation). Vérification manuelle : 15 vrais fichiers audio / vidéo / image produits par ffmpeg reconnus par leur signature.
- Écarts : aucun essai possible avec le vrai Telegram depuis l'environnement de développement (les types de messages suivent la documentation de l'API des bots, simulée dans les tests). Sans clé de transcription ni module média, un audio est refusé avec explication et une vidéo n'est lue que par son image d'aperçu : c'est l'objet de l'envoi n°2. Front inchangé : `next build` et `pnpm e2e` non relancés.
- Envoi n°2 — module média isolé (ADR-089), installé tout seul par le serveur :
  - `apps/media/src/server.ts` : images d'une vidéo, conversion HEIC / AVIF / TIFF / BMP, transcription locale (ffmpeg + whisper.cpp), sans dépendance npm ; `infra/docker/media.Dockerfile` ; service `media` (profil `media`, réseau interne, lecture seule, sans capacité) dans `infra/docker-compose.prod.yml`.
  - `packages/tools/src/media-client.ts` : client du worker (`MEDIA_URL`, `MEDIA_TOKEN`, `MEDIA_STT`) ; `firstTranscriber` garde la clé de transcription en ligne en priorité si elle existe. `apps/worker/src/main.ts` branche le tout sur Telegram, WhatsApp et Messenger.
  - `infra/deploy/media.sh` (`ensure [quick] | token | status | stop | start`), appelé par `update.sh` et par l'agent hôte ; réglages facultatifs documentés dans `infra/prod.env.example`.
- Tests envoi n°2 (2026-12-08, codes de sortie vérifiés) : `pnpm lint` 0, `pnpm typecheck` 0, `pnpm test` 56 fichiers / 305 tests, `pnpm --filter @company-os/web build` 0, `bash -n` sur les scripts, `docker compose … --profile media config` 0. Nouveaux : `apps/media/src/server.test.ts` (7, avec le vrai ffmpeg), `packages/tools/src/media-client.test.ts` (5).
- Essais réels envoi n°2 (environnement de développement, pile de production lancée par `media.sh`) : installation complète en 1 min 49 (image, conteneur, modèle `small-q5_1` de 190 Mo, worker redémarré une fois) ; depuis le conteneur du worker, par le réseau interne : vocal de 8 s transcrit en 6 s, vidéo de réunion de 53 s lue en 6 images (0,7 s) et paroles (22 s), photo HEIC convertie ; le module n'a pas accès à Internet ; 30 Mo de mémoire au repos ; `ensure quick` sans effet quand tout est en place (0,2 s) ; `stop` puis `start` ; modèle introuvable : module en marche sans transcription, nouvel essai prévu, rien de bloqué. Deux défauts trouvés et corrigés par ces essais : l'arrêt n'était pas durable (l'agent hôte relançait le module) et l'image était reconstruite à chaque passage complet.
- Écarts : rien n'a pu être vérifié sur le VPS lui-même (construction de l'image avec ses miroirs, téléchargement du modèle depuis son réseau, mémoire réellement disponible) ni avec le vrai Telegram. La précision en français n'a été mesurée que sur une voix de synthèse (quelques mots déformés) et sur une vraie voix en anglais (quasi parfaite) : à confirmer avec un vrai vocal. Pendant une longue transcription, le bot ne traite pas les autres messages du même canal. `pnpm e2e` non relancé (aucun parcours e2e ne touche la messagerie).
- Prochaine tâche : quelques minutes après la mise à jour automatique, envoyer dans Telegram un vocal, une vidéo courte et un fichier Word, puis « répondre » au fichier avec une question. En cas de doute sur le serveur : `cd /opt/company-os && bash infra/deploy/media.sh status` (journal : `/var/log/company-os-media.log`).
- Reprise : `docker compose up -d --wait && pnpm db:migrate && pnpm lint && pnpm typecheck && pnpm test`.
