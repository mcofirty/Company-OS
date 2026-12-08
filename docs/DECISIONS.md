# ADR — décisions d'architecture

## ADR-001 — Monorepo TypeScript, une seule pile applicative
**Décision :** pnpm workspaces ; Next.js/React+Phaser côté web, Fastify + Socket.IO côté API, worker Temporal TypeScript, Prisma/PostgreSQL. **Pourquoi :** partager les contrats, réduire la duplication et faciliter Claude Code. **Alternative :** microservices hétérogènes prématurés. **Réévaluation :** après mesure de charge.

## ADR-002 — Le backend fait foi, le monde affiche
**Décision :** aucun événement métier ne provient de l'animation client. Les déplacements sont une projection visuelle déterministe des affectations et tâches. **Pourquoi :** audit, reconnexion, cohérence.

## ADR-003 — Deux modes explicites
**Décision :** `demo` sans side effect, `live` sous politiques et autorisations. Tous les objets ont une provenance. **Pourquoi :** démonstration convaincante sans tromper l'utilisateur.

## ADR-004 — Temporal plutôt qu'un LLM superviseur omnipotent
**Décision :** les workflows durables gèrent étapes, temporisations, retries, interruptions et validations ; les agents prennent uniquement les décisions qui nécessitent du raisonnement. **Pourquoi :** prévisibilité, idempotence, reprise.

## ADR-005 — Temporal n'est pas une source de vérité financière
**Décision :** données et engagements officiels en PostgreSQL/systèmes de référence ; Temporal orchestre, n'est pas le grand livre. **Pourquoi :** éviter le couplage aux moteurs d'exécution.

## ADR-006 — Intégration LLM abstraite
**Décision :** adaptateur LLM utilisable avec Claude ou autre fournisseur, modèle configurable par rôle/complexité, usage borné. Fable 5.2 peut servir au **développement** du produit sans devoir être le modèle **runtime** de chaque agent. **Pourquoi :** coûts, latence, disponibilité, confidentialité.

## ADR-007 — Interface bureautique unique
**Décision :** monde principal + bandeau KPI + mur des outils + timeline/alertes + panneau d'inspection contextuel. **Pourquoi :** vue d'ensemble en une seule fenêtre PC ; overlays sur demande.

## Journal des nouvelles décisions
Claude Code ajoute les ADR ici ou dans des fichiers `ADR-00X-*.md` au fur et à mesure.

### 2026-11-15 — décisions prises pendant M0 (avant réception du pack)

1. **Specs détaillées absentes.** `START_HERE.md`, `docs/01..09`, `specs/events.schema.json` et `references/` sont
   référencés par `CLAUDE.md` mais pas encore dans le dépôt. M0 a été construit à partir de `CLAUDE.md` seul.
   Dès que ces fichiers sont ajoutés, réaligner le schéma d'événements et le découpage des jalons. _Réversible._

2. **Contrats d'événements en Zod** (`packages/contracts`) plutôt que JSON Schema : une seule source typée.
   Un export JSON Schema (`z.toJSONSchema`) pourra produire `specs/events.schema.json`. _Réversible._

3. **Ordonnancement des `seq`** : `appendEvents` prend un `pg_advisory_xact_lock` par entreprise, ce qui garantit
   que l'ordre des `seq` correspond à l'ordre de commit. Sans ce verrou, un lecteur « après seq N » pourrait
   sauter un événement encore en cours de commit. Coût : écritures sérialisées par entreprise (acceptable).

4. **Livraison temps réel au moins une fois** : outbox relayée par `FOR UPDATE SKIP LOCKED`, clients
   dédupliquant par `seq` (projection idempotente). À la souscription, le serveur rejoint la room avant le rejeu.

5. **Temporal reporté.** M0 n'a aucun workflow long. Le simulateur demo est un processus Node séparé de l'API
   (il persiste sans navigateur), idempotent par `demo:step:<lastSeq>`. Temporal sera introduit avec les vrais
   agents (boucles bornées, timeouts, retries). _Réversible._

6. **Résolution de modules `Bundler` + exécution via `tsx`** : les packages internes sont consommés en source
   TypeScript (pas d'étape de build). Next transpile `contracts` et `world`.

7. **TypeScript 6.0** (et non 7.0) : `typescript-eslint` ne supporte pas encore TS 7. **Prisma 7.10.1** (stable ;
   `latest` pointe vers une RC 8). **Playwright 1.63.0** pour correspondre au Chromium préinstallé.

8. **Reset de la base de test** : Prisma refuse `migrate reset` lancé par un agent IA. Le setup de test supprime
   le schéma `public` de la base de test seulement (refus si le nom ne finit pas par `_test`), puis lance `migrate deploy`.

9. **Visuels 100 % procéduraux** (Phaser Graphics → textures) : pixel art original, aucun asset tiers.

10. **Hooks de test** `window.__officeScene` / `window.__hqSocket` exposés uniquement hors production, pour cliquer
    dans le canvas et couper le WebSocket dans les e2e.

### 2026-11-15 — alignement sur le pack + M1

ADR-008 — **Migration init réécrite.** Le schéma M0 ne respectait pas docs/03 ; rien n'était déployé, la migration
`init` a été régénérée. Désormais toute évolution passe par une nouvelle migration.

ADR-009 — **Sérialisation des écritures par organisation.** `withOrgTx` verrouille la ligne `organizations` (`FOR UPDATE`)
et y tient `last_seq` : `seq` est contigu par org, dans l'ordre des commits, sans verrou consultatif. Coût : mutations d'une
même org sérialisées (acceptable pour le MVP mono-org ; à mesurer avant 100+ agents).

ADR-010 — **Identifiants.** Slugs stables pour agents/départements/outils (`sdr-01`, `sales`, `crm`), UUID pour org, tâches,
runs, invocations, événements. Multi-tenant futur : préfixer ou passer à des PK composites (org_id, id).

ADR-011 — **Déplacements = projection.** Aucun événement de mouvement. `visualIntent` déduit la cible (poste, pause café
cosmétique de 20 s après une tâche réellement terminée) de l'état métier. Le statut métier n'est jamais modifié par l'animation.

ADR-012 — **Temporal reporté à M2.** M1 utilise un worker Node déterministe (reprise après crash par étapes idempotentes).
`runDemoTask` est écrit comme un futur Workflow et `ToolGateway.invoke` comme une future Activity.

ADR-013 — **Pas d'approbation avant M3.** La gateway refuse toute action `external_write` (`APPROVAL_REQUIRED`) et
`high_impact` (`POLICY_DENIED`) : échec fermé plutôt qu'exécution non validée.

ADR-014 — **Autopilote démo.** Le worker crée périodiquement des tâches DEMO (pondérées, déterministes par `lastSeq`,
acteur `system:demo-autopilot`, provenance `demo`) pour que le QG vive sans fausse animation. Désactivable : `DEMO_AUTOPILOT=false`.

ADR-015 — **Rendu procédural.** Tuiles, mobilier et avatars sont dessinés par code (Phaser Graphics) : originaux, sans
licence tierce. Une tilemap Tiled pourra remplacer le décor sans changer `packages/world`.

### 2026-11-15 — M2

ADR-016 — **Boucle manuelle plutôt que le Tool Runner du SDK.** Chaque appel modèle et chaque appel d'outil doivent être
des étapes séparées (réserve budgétaire, persistance d'événements, Activities Temporal rejouables). La boucle
(`packages/agents/src/loop.ts`) est pure et réutilisée telle quelle par le workflow et par le mode inline.

ADR-017 — **Modèle runtime par défaut `claude-opus-5-5`, effort `medium` explicite**, configurable par version d'agent
(`agent_versions.model_policy`). Le modèle de développement (Fable 5.2) n'impose pas le modèle runtime (ADR-006).
Repli serveur sur refus activé (`fallbacks: "default"`, bêta `server-side-fallback-2026-07-01`).

ADR-018 — **Coûts en micro-dollars, « estimés ».** Les tokens viennent du fournisseur ; le prix vient de
`config/llm-pricing.json` (versionné, daté, source citée). Un modèle non tarifé => coût `null`, jamais inventé.

ADR-019 — **Démo = même chemin, fournisseur scripté.** En démo, la boucle, la gateway, les événements et Temporal sont
identiques ; seul le fournisseur est remplacé par un script déterministe (échec fermé : jamais de fournisseur réel en démo).

ADR-020 — **Live « hybride » limité.** En live, les tâches du catalogue utilisent le vrai modèle et les adaptateurs
d'outils démo (aucun effet externe). Le cockpit live attend l'authentification (M5) ; vérification par `agent:live-smoke`.

ADR-021 — **Rattachement département -> plan par `roomId`.** Les identifiants de département sont globaux ; la
sélection d'agent et la validation de poste passent par `department.roomId` (prépare le multi-tenant).

ADR-022 — **OpenTelemetry reporté à M5**, logs JSON corrélés en attendant (le jalon M2 du plan le mentionnait).

### 2026-11-15 — M3

ADR-023 — **Reprise après validation par signal Temporal + filet en base.** L'API signale `approvalDecided` au workflow
(`workflowId` du run) ; si le signal est perdu (Temporal indisponible côté API), le workflow relit la décision toutes les
20 s et expire la demande à échéance. La gateway revérifie les droits au moment de l'exécution.

ADR-024 — **Actions internes = outil « platform ».** Proposer un agent, réunir, déléguer passent par la ToolGateway :
mêmes grants, même audit, visibles dans le mur des outils. Les handlers sont idempotents par invocation.

ADR-025 — **Le recrutement est exécuté par la décision humaine**, dans la même transaction que `approval.decided`
(acteur de `agent.created` = l'approbateur). Les droits accordés sont exactement ceux affichés dans l'aperçu.

ADR-026 — **Réunions déterministes en M3.** Synthèse/décisions démo scriptées et étiquetées ; la délégation qui en
découle applique les règles de docs/04 §6. Les contributions LLM par participant sont reportées.

ADR-027 — **Assignation automatique filtrée par autorisation** : parmi les agents du département, priorité à ceux qui
ont le grant de l'outil requis (sinon la gateway refuserait l'appel).

ADR-028 — **Interface sur Vercel, backend hors Vercel.** Vercel ne peut pas héberger Socket.IO persistant ni le
worker Temporal. `apps/web/vercel.json` installe uniquement le cockpit et ses paquets (`--filter
@company-os/web...`). `prisma.config.ts` tolère l'absence de `DATABASE_URL` (génération du client seulement).
Sans API joignable, le cockpit affiche un état « backend non joignable » explicite, sans aucune donnée simulée.

ADR-029 — **Exposition par Cloudflare Tunnel avec jeton d'accès.** Derrière un tunnel, toutes les requêtes semblent
venir de 127.0.0.1 : dès que `API_ACCESS_TOKEN` (≥ 32 caractères) est défini, le principal de développement est
désactivé et seules les requêtes portant ce jeton (HTTP `Authorization: Bearer`, Socket.IO `auth.token`) passent,
comparées en temps constant ; un en-tête de proxy (`cf-connecting-ip`, `x-forwarded-for`…) refuse aussi le
principal dev. Le cockpit permet de choisir l'API et le jeton par navigateur (localStorage), sans redéploiement
Vercel. Auth locale simple en attendant OIDC (M5).

ADR-030 — **Désactiver un agent libère son poste.** La contrainte unique (org, poste) est conservée ; à la désactivation,
`deskAnchor` devient `retired:<agentId>`, dans le service comme dans le réducteur partagé (snapshot = rejeu). Le poste
d'origine reste dans l'historique (`agent.created`). Réversible : une contrainte partielle SQL pourrait la remplacer.

ADR-031 — **Alertes dérivées des événements, acquittement hors journal.** Une alerte est calculée par `alertFromEvent`
(partagé client/serveur) et insérée dans la transaction de l'événement ; son id est l'eventId (idempotence naturelle).
L'acquittement est un état opérateur, pas un fait métier : il ne crée pas d'événement.

ADR-032 — **Replay calculé dans le navigateur.** Le client relit `/v1/events` et applique le même réducteur, avec points
de contrôle. Aucun appel mutateur ni KPI « présent » pendant le replay. Un replay serveur paginé sera nécessaire au-delà
de quelques milliers d'événements.

ADR-033 — **Capacités UI venant du serveur.** `/v1/me` renvoie rôle et capacités ; l'UI masque les actions non permises
(viewer : aucune), le serveur reste seul juge (403).

ADR-034 — **L'API est un « resource server » OIDC.** Elle vérifie des jetons d'accès JWT (JWKS découverts,
`iss`/`aud`/`exp`, algorithmes asymétriques) ; les jetons opaques sont refusés. L'identité vaut `iss#sub` et
n'ouvre un accès que si un administrateur l'a accordée (`pnpm users grant`) ; le rôle est relu à chaque requête.
Le jeton unique `API_ACCESS_TOKEN` reste disponible pour un usage personnel.

ADR-035 — **Jetons Bearer explicites, pas de cookies.** Le cockpit (client public PKCE) garde le jeton en
sessionStorage et l'envoie dans `Authorization` / `auth.token`. Sans cookie ambiant, pas de CSRF ; CORS sans
`credentials`. Pas de jeton de rafraîchissement : nouvelle connexion à expiration (moins de surface).

ADR-036 — **CSP du cockpit avec `'unsafe-inline'` pour les scripts.** Les pages Next statiques ont des scripts
d'amorçage inline ; sans nonce (rendu dynamique), `'unsafe-inline'` est nécessaire. Pas de `'unsafe-eval'`,
`connect-src` limité à HTTPS/WSS (+ localhost), `frame-ancestors 'none'`.

ADR-037 — **Images Docker exécutant le TypeScript via tsx.** Pas d'étape de compilation séparée : tsx est une
dépendance d'exécution déclarée, aucune commande de gestionnaire de paquets au démarrage. Une cible `migrate`
porte la CLI Prisma ; l'image d'exécution n'a que les dépendances de production.

ADR-038 — **Traces : liste blanche d'attributs.** Les spans ne portent que des identifiants et mesures
(`SPAN_ATTRIBUTE_ALLOWLIST`) ; tout autre attribut est ignoré à la source. Export OTLP uniquement si
`OTEL_EXPORTER_OTLP_ENDPOINT` est défini.

ADR-039 — **Restauration à côté, jamais en place.** `db:restore` refuse la base en service et exige `--yes` ;
la vérification d'intégrité du journal suit automatiquement.

ADR-040 — **Banc de rendu synthétique.** La carte hq-v1 n'a que 22 postes : 50 agents réels ne tiennent pas dans
l'organisation démo. `/bench` génère un monde synthétique local (étiqueté, sans réseau) passant par les mêmes
règles visuelles, pour mesurer le rendu.

ADR-041 — **Le mode est porté par l'organisation.** Une organisation `live` (créée par `pnpm live:init`) exécute
ses missions avec un vrai modèle mais des outils démo sans effet externe (mode « hybride », affiché) ;
`APP_MODE=live` reste réservé aux futurs connecteurs réels et refusé. Démo et live ne partagent ni agents,
ni départements, ni événements (identifiants de département préfixés, `roomId` relie au plan).

ADR-042 — **Agents live créés par un humain, pas par un agent.** `POST /v1/agents` est réservé aux admins ; les
droits sont validés contre le catalogue (`high_impact` et actions de plateforme exclus). Le recrutement par
l'agent RH (proposition + validation) reste le chemin de la démo.

ADR-043 — **Missions libres seulement en live.** Le fournisseur démo est scripté par type de tâche ; une
mission libre n'a de sens qu'avec un vrai modèle. Agent explicite obligatoire (pas de routage implicite).

ADR-044 — **Sans clé, échec fermé et visible.** Le worker sert toutes les organisations ; une mission live sans
fournisseur configuré est bloquée `PROVIDER_UNAVAILABLE`. L'autopilote ne crée jamais de travail en live.

ADR-045 — **Choix d'organisation par `X-Org-Id`, adhésion vérifiée.** L'administrateur local (jeton/dev) et
les comptes OIDC choisissent l'organisation parmi leurs adhésions ; tout autre identifiant renvoie 403. Le
rôle effectif ne dépasse jamais celui de l'adhésion.

ADR-046 — **Annulation limitée aux tâches au repos ; relance = nouvelle tâche.** On n'annule ici qu'une tâche
en file ou bloquée : interrompre un workflow en cours exige un signal Temporal et l'expiration des validations
(reporté). Relancer ne réécrit pas l'histoire : une nouvelle tâche est créée et l'ancienne, annulée, pointe vers
elle (`retriedAs`), ce qui garde le journal append-only lisible.

ADR-047 — **Déploiement mono-serveur avec Caddy.** Un VPS unique (Hostinger, Hetzner…) porte toute la pile via
`docker-compose.prod.yml` + `docker-compose.vps.yml` ; Caddy fournit HTTPS automatique et seul lui publie des
ports. Adresses `sslip.io` par défaut (gratuites, liées à l'IP) ; un nom de domaine peut les remplacer.
La configuration est lue clé par clé, jamais exécutée comme script.


ADR-048 — **Aucune donnée fictive en LIVE.** Chaque outil du catalogue déclare `availability` (`demo`
par défaut, `live`). Une organisation live ne voit et n'accorde que des outils réels ; les adaptateurs
`kind: 'demo'` sont refusés par la passerelle (`DEMO_TOOL_DISABLED`) sauf `organizations.allow_demo_tools`
(réservé aux tests). Outils réels livrés : `web` (recherche/lecture web via les outils serveur
Anthropic, tracés comme invocations, coût de recherche compté au budget), `company` (état réel de
l'entreprise lu en base) et `library` (documents produits, secrets masqués, lisibles et téléchargeables
dans l'inspecteur de tâche).

ADR-049 — **Démo masquée sur un serveur réel.** `HIDE_DEMO_ORG=true` (défaut du compose de production) :
l'org démo disparaît de `/v1/me`, l'org par défaut est la première org live du membre, et une demande
explicite de la démo reçoit 403 (jamais de substitution silencieuse). `install.sh` ne charge plus la démo.

ADR-050 — **Décor et avatars pré-rendus en atlas.** Le monde (sol, murs, fenêtres, tapis) est cuit une fois
dans une texture découpée en morceaux (les zones vides ne sont pas dessinées) ; mobilier, cloisons vitrées,
sièges et écrans sont dessinés procéduralement (art original, `apps/web/src/world/decor.ts`) puis empaquetés
et rognés dans un atlas unique ; les avatars (22x35 pixels d'art, 7 poses, face/dos) dans un second atlas.
Moins de surface et de changements de texture : plus de détails pour un coût de rendu quasi identique
(banc `/bench`, captures `docs/screenshots/graphics-before-*` / `graphics-after-*`).

ADR-051 — **Connecteurs = serveurs MCP distants, politique par outil choisie par l'humain.** Plutôt que
d'écrire un adaptateur par éditeur, la plateforme parle MCP (Streamable HTTP, SDK officiel). Chaque outil
découvert est un `toolId` dynamique `mcp-xxxxxxxx` (ligne `tools` par organisation) ; nature et risque
viennent de la politique (`read` => risque read ; sinon `external_write` => validation humaine). Défaut :
validation à chaque appel. Jeton chiffré AES-256-GCM avec une clé d'environnement ; protection SSRF
(HTTPS, IP publiques). Les droits d'un agent sont remplaçables par un admin (`agent.grants.updated`).

ADR-052 — **Hiérarchie contrôlée par l'humain, équipes pilotées par les managers.** Le rattachement
(`managerId`) et le rôle ne changent que par un administrateur (organigramme, `agent.reporting.updated`,
sans cycle ; rattacher sous un spécialiste le promeut). Un agent manager (live) dispose de l'outil
« Équipe » : voir son équipe, confier une mission à un subordonné DIRECT (sous-tâche), proposer un
recrutement — toujours soumis à validation humaine, droits demandés ⊆ droits du manager, jamais l'outil
Équipe (pas de recrutement en chaîne sans décision humaine).

ADR-053 — **Fiche agent ancrée au personnage.** La fiche (pôle, rattachement, statut réel, mission,
compétences, outils, tâches habituelles, équipe) s'affiche à côté de l'avatar et le suit image par image
(position écran exposée par la scène) ; l'inspecteur de droite garde détails et historique. Compétences
et tâches habituelles : saisies par un humain (`agent.profile.updated`), purement descriptives.

ADR-054 — **Production « réel uniquement ».** Avec `HIDE_DEMO_ORG=true` (défaut du compose de production) :
aucune organisation ni donnée de démonstration (`update.sh` lance `purge:demo` après sauvegarde,
idempotent), aucun outil fictif recréé (`ensureCatalogTools({ liveOnly })`), page `/bench` absente
(`NEXT_PUBLIC_LIVE_ONLY` au build), aucune mention « démo » dans le cockpit. Le mode démo déterministe
reste disponible pour le développement local et les tests automatiques (règle CLAUDE.md inchangée),
jamais livré sur ce serveur.

ADR-055 — **Suppression d'agent = suppression logique, décidée par un humain.** `deletedAt` + événement
`agent.deleted` : l'agent quitte le QG, les listes et l'organigramme ; tâches, invocations et journal
restent consultables (audit). Une mission en cours est arrêtée (révisé le 2026-11-17) ; tâches ouvertes annulées ;
subordonnés rattachés à son manager ; droits retirés ; ses recrutements en attente rejetés.

ADR-056 — **Versions d'agent et niveaux de modèle.** Objectif, consignes et modèle se modifient en créant
une NOUVELLE version (`agent.version.updated`) : les runs en cours gardent la leur, l'historique reste.
Niveaux Qualité (Opus 5.5) / Équilibré (Sonnet 5.5) / Économique (Haiku 5.5), coût estimé affiché à partir
de la grille tarifaire versionnée. Les règles de plateforme restent toujours en tête des consignes.

ADR-057 — **Budgets éditables et remis à zéro chaque mois.** Plafond modifiable par un admin
(`budget.updated`, raison `limit_changed`) ; l'horloge du worker remet la consommation à zéro le 1er du
mois UTC (raison `new_period`) — correctif : aucune remise à zéro n'existait.

ADR-058 — **Missions récurrentes déclenchées par le worker.** Table `schedules` (quotidienne /
hebdomadaire / mensuelle, fuseau IANA, heure locale gérant les changements d'heure). Chaque exécution est
une mission normale avec un plafond de coût propre (`tasks.cost_cap_micros`), idempotente par échéance ;
agent indisponible = occurrence sautée et tracée ; jamais de rattrapage en rafale.

ADR-059 — **Attentes humaines et délégation hors délai de run.** Le temps passé à attendre une validation
ou des missions déléguées (`team.wait`, attente durable dans le workflow, 4 h max) ne compte plus dans
`maxDurationMs` — correctif : une validation donnée après 5 min faisait échouer la mission.

ADR-060 — **Mémoire du pôle et suite de mission.** Les missions live reçoivent, en données balisées, les
dernières missions terminées et documents de leur pôle. « Demander une suite » crée une mission liée
(`tasks.follow_up_of`) avec le résultat précédent.

ADR-061 — **Notifications via ntfy.** Téléphone (application ntfy) et email facultatif ; adresse et jeton
chiffrés AES-256-GCM, anti-SSRF, 60 / heure / org, uniquement pour les organisations live ; envoi après la
diffusion temps réel, jamais bloquant.

ADR-062 — **Cockpit v2.** Navigation à onglets (Bureau / Organigramme / Missions / Livrables / Réglages),
indicateurs cliquables, incidents et alertes limités aux 24 h, équipe sans les anciens agents, fiche
flottante = identité / panneau droit = travail et gestion, fil d'activité groupé par mission, bulles
d'activité et halo de blocage sur la carte (textes à échelle inverse du zoom), bandeau « depuis ta dernière
visite », premier démarrage guidé, thème sombre, vue téléphone (validations + activité).

ADR-063 — **« Toutes les applications » = MCP officiel + OAuth + passerelles.** Plutôt que d'écrire des
intégrations, la plateforme branche (1) les serveurs MCP publiés par les éditeurs (jeton ou OAuth MCP,
jetons chiffrés et renouvelés), (2) des passerelles d'automatisation (Zapier, Make, n8n) dont l'adresse
secrète est chiffrée, qui ouvrent Gmail, WhatsApp, LinkedIn, Slack, Google… Les logos viennent de
simple-icons (CC0) ; les marques sans icône libre ont une pastille à leurs couleurs. Les politiques
(lecture / validation / désactivé) et l'audit s'appliquent à chaque outil, quelle que soit l'origine.

ADR-064 — **Extension et vie de bureau.** Le plan reste statique (projection pure) : une aile de 3 locaux
libres accueille les nouveaux pôles (décision admin, événement `department.updated`) ; au-delà, refus
explicite plutôt que génération dynamique de carte. Les réunions convoquées par un humain réutilisent la
salle et les sièges existants, n'interrompent jamais un agent en mission et se ferment seules à l'heure
prévue. La « vie de bureau » est une fonction pure du temps et de l'id de l'agent, active seulement quand
l'agent est actif et sans mission : aucun état métier, aucun impact sur la file des tâches.

ADR-065 — **QG en 3D « studio » et interface en verre.** Le monde est rendu en 3D (Three.js) par
défaut, à partir du même plan `HQ_MAP` et de la même projection `visualIntent` que le rendu 2D : aucune
logique métier nouvelle, les sièges de réunion, postes et trajets sont identiques. Le rendu 2D (Phaser)
reste disponible (bouton 3D / 2D) et sert de repli automatique sans WebGL. Les deux rendus partagent le
contrat `HqWorldView` (hooks e2e inclus). L'interface (barre du haut, équipe / inspecteur, fil d'activité,
onglets, pôles) flotte au-dessus du monde en panneaux de verre dépoli ; l'opacité est réglable, le verre
passe en sombre en thème sombre ou de nuit, la touche H masque l'interface. Le cadrage évite les
panneaux (marges mesurées). Préférences d'affichage stockées dans le navigateur uniquement.

ADR-066 — **Optimisation automatique du modèle selon la mission.** Chaque agent a un choix de modèle :
« Auto » (par défaut à la création) ou un niveau fixe (Tier 1 léger · Haiku, Tier 2 moyen · Sonnet,
Tier 3 lourd · Opus) ; une mission peut imposer son niveau. En « Auto », le niveau est décidé au
démarrage de chaque exécution par une règle locale, déterministe et gratuite (`routeModel`, aucun appel
LLM pour décider) : nature de la mission (mots-clés de tâches simples ou complexes), longueur des
consignes, rôle (responsable qui délègue), nombre d'outils, profondeur de délégation, suite de mission ;
nouvel essai après échec = un cran au-dessus ; garde-fou budget (< 20 % restant : pas d'Opus ; < 5 % :
Haiku). Le choix et sa raison sont persistés (`agent_runs.model_reason`, `agent.run.started.routing`) et
affichés (fil d'activité, fiche de l'agent). Le budget et le plafond par exécution s'appliquent au
modèle effectivement retenu. Migration `20261122090000_model_routing`.

ADR-067 — **Agent hôte pour les opérations serveur.** Mises à jour automatiques, sauvegardes et
restaurations demandées depuis le cockpit passent par un script root exécuté par cron sur le VPS
(`host-agent.sh`). L'API (conteneur non root) n'a ni socket Docker ni accès aux sauvegardes : elle écrit
une demande JSON (admin seulement, nom de fichier validé, confirmation explicite pour restaurer) et lit
un état publié. Surface d'attaque minimale : l'agent n'exécute que trois actions prévues.

ADR-068 — **Reprise automatique des erreurs techniques.** Une mission close par une erreur technique
(`PROVIDER_ERROR`, `TECHNICAL_ERROR`, surcharge, délai) est remise en file (blocked → queued, événement
`task.retry_scheduled`) avec un délai (1 min puis 5 min), deux fois au plus ; aucune notification
pendant ces essais. Au-delà, ou pour une erreur non technique (refus, budget, validation), la mission
est bloquée et l'humain est prévenu. Le workflow Temporal ne laisse plus une mission « en cours » si
une activité échoue après ses propres essais : il la clôt en `TECHNICAL_ERROR`.

ADR-069 — **Fonctionnement des agents : objectifs, qualité, retours, coûts, chaînes.**
- Objectifs de pôle (`objectives`) : progression = missions réussies rattachées sur la période (la
  mission de planification confiée au responsable ne compte pas ; les sous-missions déléguées héritent
  de l'objectif).
- Contrôle qualité (option de mission) : un second agent (responsable, sinon collègue du pôle) relit ;
  verdict « CONFORME / À REVOIR » rattaché au livrable ; la notification de fin attend la relecture.
- Retours de l'humain (`agent_feedback`) : injectés comme données en tête des missions suivantes de
  l'agent ; relance facultative avec la remarque.
- Coûts : agrégés depuis `agent_runs` (réel) ; économie du mode Auto = même consommation de jetons au
  tarif Opus moins le coût réel (estimation affichée comme telle).
- Missions en chaîne : modèles versionnés dans le code ; chaque étape reçoit le résultat précédent en
  données ; la dernière étape est toujours une validation humaine (rien n'est publié par la chaîne).

ADR-070 — **Plan « Campus » (carte v4) et portraits 2D.** Le QG devient un plateau central en zones
pastel (un pôle par zone, deux îlots de six postes) entouré de salles fermées à murs bas « coupés »
(accueil, bureau de la direction, Agora pour les réunions, bibliothèque, salle calme, salle serveurs,
town hall, amphithéâtre, café-jardin, cuisine, salle de jeux) et de trois locaux libres pour les
nouveaux pôles, dans un extérieur décoratif. Les murs sont des tuiles bloquantes (`wallTiles`), les
portes des ouvertures ; les identifiants de salles et d'ancres (`sales-desk-01`, `meeting-seat-01`,
`annex-1`…) sont inchangés : aucune migration de données. Les postes supplémentaires ne sont utilisés
que dans la limite de la capacité du pôle (décision humaine) ; un déplacement de pôle vers un local
plus petit attribue le premier poste libre, sinon la salle d'attente. Sol unique (parquet clair) et
tapis à motifs teintés par la couleur réelle du pôle ; décor sans effet métier. Les portraits des
fiches, de l'équipe, de l'organigramme et de la vue téléphone sont des SVG générés depuis l'apparence
et l'humeur réelle de l'agent (plus de rendu 3D hors écran).

ADR-071 — **Cockpit téléphone et recrutement par les agents de tête.**
- Sur écran étroit (≤ 760 px), un cockpit tactile remplace la carte : accueil (chiffres, alertes,
  validations, missions, plan en direct), à valider, équipe, missions, ＋ nouvelle mission, « Plus »
  (organigramme, livrables, récurrentes / objectifs / chaînes, activité, réglages, organisation, pause
  système). Fiches et pages existantes sont réutilisées dans des feuilles plein écran : mêmes données,
  mêmes droits, aucun écran parallèle à maintenir. Le QG 3D n'est pas chargé sur téléphone. Style
  iOS (police système, listes groupées, barres en verre dépoli, mode sombre) ; sans flou si la
  machine n'a pas de carte graphique.
- Outil Équipe `recruit` : les textes rédigés par le modèle sont raccourcis au lieu d'être refusés
  (un refus de longueur bloquait la mission). Un agent rattaché directement au dirigeant humain peut
  proposer un agent dans n'importe quel pôle, y compris un manager (ex. un DG proposé par l'assistant) ;
  les autres managers proposent un spécialiste de leur pôle. Validation humaine inchangée, droits
  transmis ⊆ droits du proposant, outil Équipe jamais transmis.

ADR-072 — **Canal Telegram (gratuit) et délégation des recrutements.**
- Telegram : un bot créé par l'administrateur (@BotFather), jeton vérifié (`getMe`) puis chiffré
  (`telegram_links`). Aucune adresse publique requise : l'API interroge `getUpdates` toutes les 3 s
  (un cycle à la fois, curseur persisté). Seule la conversation qui envoie le code de liaison est
  écoutée. Message → mission de l'agent choisi (ou « suite » de la dernière mission réussie depuis
  moins de 2 h ; `/nouveau` force une nouvelle mission), idempotente par `update_id`. Mission
  terminée → réponse dans la conversation (`telegram_threads`). Validation demandée → message à
  boutons ; décision attribuée à l'administrateur qui a configuré le canal (même règle que les
  boutons de notification). Jeton jamais renvoyé ni journalisé (masqué dans les erreurs).
- Recrutement : action Équipe `request_hire` (tout manager → mission au responsable RH) ; le
  responsable RH (manager du pôle RH avec « Proposer ») recrute dans tous les pôles et rattache le
  nouvel agent au demandeur (`reportsTo`) ou au responsable du pôle cible. Validation humaine
  inchangée.
- Refus d'un outil de la plateforme : l'explication (et non plus seulement le code) est relayée à
  l'agent pour qu'il corrige sa demande ; jamais pour les connecteurs (contenu externe).

ADR-073 — **Telegram : conversation directe.** Chaque message reçoit une réponse en quelques
secondes : appel unique au modèle léger (Tier 1), sans outil, avec l'identité et les consignes de
l'agent, l'état réel de l'entreprise et l'historique récent (`telegram_messages`, remis à zéro par
`/nouveau`). Pour un vrai travail, le modèle termine par « MISSION: titre | consignes » et une
mission classique est lancée (outils, budgets, validations), son résultat revenant dans la
conversation. Le pont Telegram tourne dans le worker, seul processus qui détient la clé du modèle
(l'API ne fait que les réglages). Coût de chaque réponse imputé aux budgets de l'agent et de
l'organisation (refus poli si le budget est épuisé) ; repli sur le mode mission si le modèle est
indisponible.

ADR-074 — **Estimation et plafond des missions lancées depuis Telegram.** Avant le lancement,
le coût est estimé : niveau de modèle identique au routage du démarrage (`routeModel` ou modèle fixé
par la version de l'agent), puis médiane des 10 dernières exécutions réussies de l'agent avec ce
modèle (au moins 3), sinon estimation prudente (étapes probables selon le niveau, le rôle et la
recherche web × jetons par étape). L'estimation (jetons, ≈ €) est annoncée ; le plafond de la
mission (`tasks.cost_cap_micros`, déjà appliqué par la boucle d'agent) vaut estimation + 1 €
(conversion affichée approximative : 1 € ≈ 1,08 $). Les budgets mensuels restent appliqués.

ADR-075 — **Gmail natif (gratuit) par mot de passe d'application.** Outil intégré `gmail` (live) :
lister / lire (IMAP imap.gmail.com, boîte ouverte en lecture seule : l'email reste non lu),
brouillon (dépôt IMAP dans le dossier Brouillons, rien n'est envoyé) et envoi (SMTP smtp.gmail.com,
risque `external_write` : exécuté seulement après validation humaine). Identifiants dans
`mail_accounts` (mot de passe d'application chiffré, connexion vérifiée avant enregistrement, jamais
renvoyé ni journalisé), déchiffré par la passerelle le temps d'un appel. Contenu des emails
transmis à l'agent comme données. L'aperçu d'une action à valider ne masque plus que les secrets
(destinataire et texte complet visibles : l'humain doit voir ce qu'il approuve). La tuile Gmail du
catalogue ouvre Réglages › Gmail ; les passerelles restent possibles.

ADR-076 — **Résultats complets.** Le résumé porté par les événements reste limité (280 car., contrat
d'événement) ; le texte complet rédigé par l'agent (jusqu'à 8 000 car., secrets masqués) est conservé
dans `tasks.result_text`, renvoyé par `GET /v1/tasks/:id` (inspecteur) et envoyé sur Telegram.
Telegram : messages découpés en morceaux de 3 900 caractères (limite de 4 096) ; réponses directes
jusqu'à 2 500 jetons, avec deux relances « continue » si le modèle s'arrête faute de place.

## ADR-077 — Telegram : validation avant chaque mission
- Contexte : le dirigeant veut confirmer chaque mission lancée depuis Telegram (coût, portée).
- Décision : toute mission ou suite de mission issue de Telegram est d'abord enregistrée dans `telegram_pending_missions` (statut `pending`) et proposée avec l'estimation et les boutons « ✅ Lancer / ✖ Annuler » (`ms:<id>:a|r`). Seule la conversation reliée peut décider ; la décision est atomique (double appui sans effet), expire après 24 h, et la tâche est créée avec la clé d'idempotence `tgm:<id>`. La simple discussion reste instantanée.
- Conséquence : aucun coût de mission sans validation explicite ; migration `20261201090000_telegram_pending_missions`.

## ADR-078 — Messagerie multi-canal : cœur commun + transports
- Contexte : enrichir le bot (commandes, boutons, briefing, suivi, fichiers, vocal) et l'ouvrir à WhatsApp et Messenger sans dupliquer la logique.
- Décision : `packages/tools/src/messaging.ts` porte toute la logique (commandes /agents /missions /budget /pause /reprendre /briefing, « @Nom », propositions avec ✏️ Modifier, comptes rendus avec 🔁 Suite / 📄 Document / 👍 / 👎, validations détaillées, briefing quotidien, suivi en direct par édition, livrables en fichier, photo/PDF lus par le modèle, vocal transcrit). Chaque canal n'est qu'un transport (`send`, `edit?`, `ack?`, `sendFile?`, `fetchMedia?`). État par conversation en base (`chat_states`) au lieu de la mémoire du processus. Identifiants de conversation préfixés `wa:` / `fb:` hors Telegram.
- Récurrentes : le modèle termine par `RECURRENCE: quotidien|hebdo:N|mensuel:N HH:MM | titre | consignes` ; proposition validée puis `saveSchedule` (limite 1 €/exécution, modifiable dans le QG).
- Vocal : transcription par API compatible OpenAI (`STT_API_KEY`, Groq par défaut, `infra/deploy/set-voice-key.sh`) ; sans clé, refus poliment expliqué. Option réversible, aucun service installé sur le VPS.
- 👍 : nouveau type de retour `bravo` (« livrable apprécié, à reproduire ») injecté comme les corrections.

## ADR-079 — WhatsApp et Messenger par l'API officielle de Meta
- Contexte : le dirigeant veut parler à ses agents depuis WhatsApp et Messenger, sans passerelle payante.
- Décision : WhatsApp Cloud API et Messenger Send API (Graph API v21). L'API reçoit les webhooks sur `/hooks/meta/:channel/:orgId` (hors /v1, public) : vérification `hub.verify_token` (jeton aléatoire par canal) et signature `X-Hub-Signature-256` (HMAC du corps brut avec la clé secrète de l'app) obligatoires ; le contenu est seulement stocké (`channel_inbox`). Le worker (seul à disposer du modèle) traite la file avec le cœur commun (ADR-078). Jeton d'accès et clé secrète chiffrés (`channel_links.config_sealed`), vérifiés auprès de Meta à l'enregistrement, jamais renvoyés. Conversation reliée par code, comme Telegram ; inconnus refusés.
- Boutons : WhatsApp ≤ 3 → boutons de réponse, sinon liste (≤ 10) ; Messenger → réponses rapides (≤ 13). Pas d'édition de message (pas de suivi en direct sur ces canaux).
- Limite : Meta n'autorise un message de l'entreprise que dans les 24 h suivant le dernier message de la personne (hors modèles payants). Erreur « fenêtre fermée » → compte rendu non réessayé (consultable dans le QG), journalisé.

## ADR-080 — Pleins pouvoirs depuis la messagerie, toujours sous validation humaine
- Contexte : le dirigeant veut tout demander et tout faire exécuter depuis Telegram (ex. « vire tous les employés »), alors que l'agent refusait faute d'outil.
- Décision : l'agent de conversation PROPOSE des actions d'administration (`ACTION: {json}` : désactiver, supprimer, pause/reprise d'agents, recruter, consignes, droits — `"*"` = tous les outils réels —, budget, rattachement, annuler/relancer des missions, pause système). Le serveur valide le JSON (Zod), résout les cibles (noms → identifiants ; « tous » exclut l'agent qui parle), affiche ce qui sera fait (« DÉFINITIVE » pour une suppression) avec « ✅ Exécuter / ✖ Annuler ». L'exécution se fait au nom de l'administrateur qui a relié le canal, avec les services du QG (mêmes contrôles, audit et événements). Une action invalide ou une cible inconnue est expliquée, jamais devinée.
- Garde-fous conservés : rien sans appui humain, proposition expirée après 24 h, actions `high_impact` et outils de démonstration toujours refusés par `validateGrants`, actions externes des missions toujours soumises à validation.

## ADR-081 — Conversation agentique : l'agent consulte ses outils avant de répondre
- Contexte : le dirigeant veut parler à son bot « comme à un assistant » et qu'il soit aussi efficace : la discussion (modèle léger, sans outil) renvoyait tout vers des missions.
- Décision : la conversation devient une boucle courte (8 étapes au plus) avec des outils de LECTURE exécutés dans le worker et limités aux droits de l'agent : état de l'entreprise, missions, détail d'une mission, équipe, livrables, emails Gmail (liste / lecture), recherche et lecture web (outils serveur Anthropic). Seule la réponse finale est envoyée. Modèle : celui de l'agent (« auto » → modèle équilibré) au lieu du modèle économique ; historique porté à 40 messages.
- Toujours par proposition validée : tout ce qui écrit ou a un effet (missions, emails, documents, administration, récurrentes).
- Conséquences : réponses plus justes et plus rapides à obtenir ; coût par message un peu plus élevé, imputé au budget de l'agent (contrôle `chatBudgetOk`). Le contenu lu est traité comme une donnée (consigne explicite, secrets masqués dans les emails).

## ADR-082 — Conversation directe avec Claude depuis la messagerie
- Contexte : le dirigeant veut « lancer des conversations Claude » depuis Telegram. Interprétation retenue (la plus simple et réversible) : un mode de discussion avec Claude, l'assistant généraliste, distinct des agents de l'entreprise. Lancer de vraies sessions Claude Code depuis Telegram n'est pas possible depuis le serveur (compte claude.ai requis) et n'est pas retenu.
- Décision : `/claude [message]` ouvre une nouvelle conversation (marqueur d'historique, mode `claude` dans `chat_states`), `/nouveau` la recommence, `/modele opus|sonnet|haiku` (Opus par défaut), `/fin` revient à l'agent. Textes, photos, PDF et vocaux vont à Claude tant que le mode est actif. Recherche et lecture web activées ; aucune donnée ni action de l'entreprise (pas d'outil interne, pas d'ACTION/MISSION). Historique : 60 messages, 14 jours. Coût imputé au budget de l'entreprise (`chatBudgetOk` / `chargeChatCost` sans agent).

## ADR-083 — Agents Claude Code : un environnement de travail isolé par agent
- Contexte : le dirigeant veut une infrastructure multi-agents autonome 24 h/24 sur le VPS : plusieurs agents Claude Code ayant chacun leur contexte, leur mémoire, leur environnement et leurs responsabilités, pilotés depuis Telegram. Les agents existants (boucle bornée + outils du catalogue) ne savent ni coder, ni exécuter des commandes, ni garder un dossier de travail.
- Décision : nouveau « runtime » d'agent, `workspace`. Un agent relié à un environnement (`workspaces`, emplacements `ws-1` … `ws-6`) exécute ses missions dans SON conteneur Docker (`apps/runner`, image `infra/docker/runner.Dockerfile`) via le SDK Claude Agent (Claude Code utilisé comme bibliothèque). Chaque conteneur a son volume (`/data` : dossier de travail, sessions, `MEMORY.md`, caches) et un dossier commun `/shared`. Le reste est inchangé : la mission reste une `Task`/`Run` ordinaire (validation Telegram, budgets, comptes rendus, contrôle qualité, reprise automatique) ; le workflow appelle `runtimeOf` → `startWorkspaceJob` → `checkWorkspaceJob` → `finishRun`.
- Source de vérité : PostgreSQL. `workspace_jobs` porte un travail par exécution (état, progression, session Claude Code, tentatives). Le conteneur ne détient ni accès à la base, ni clé API : il ne parle qu'à la passerelle du worker.
- Durcissement des conteneurs : utilisateur non root (1000), système de fichiers en lecture seule, `cap_drop: ALL`, `no-new-privileges`, limites mémoire/CPU/processus, réseau Docker `internal` (aucune route vers Internet, la base, Temporal ou l'API). Environnement transmis à Claude Code par liste blanche.
- Dimensionnement : `AGENT_WORKSPACES` (0 à 6) dans `.env.production` ; non précisé, le nombre suit la mémoire du serveur (8 Go ou plus : 4 ; 4 Go : 2 ; moins : 1) pour ne pas mettre le QG en danger ; `infra/deploy/agents.sh` crée les jetons, construit l'image et démarre les conteneurs (échec non bloquant pour le QG ; l'agent hôte réessaie).
- Alternatives écartées : un seul conteneur partagé (pas d'isolation entre agents), Claude Code lancé dans le worker (accès à la base et aux secrets), abonnement claude.ai (non automatisable côté serveur : la clé API du worker est utilisée).

## ADR-084 — Passerelle des environnements : modèle relayé et mesuré, sorties filtrées, commandes sensibles validées
- Décision : le worker ouvre deux services réservés au réseau interne des agents, authentifiés par un jeton propre à chaque emplacement (`WS_TOKEN_n`, comparé en temps constant, un emplacement ne voit que ses travaux).
  - Passerelle (port 4100) : prise de travail, battement de cœur (progression, annulation), décision de permission, outils du QG, fichiers livrables, résultat ; et relais de l'API de modèle (`/v1/messages`) qui remplace le jeton par la vraie clé, refuse si pause système / mission annulée / plafond de coût de l'exécution / budget dépassé, et impute tokens et coût à partir du flux (`recordLlmCall`) avant de clore la réponse.
  - Sorties Internet (port 4101) : proxy à liste blanche (registres de paquets, GitHub, documentation ; ports 80/443 ; adresses privées refusées ; `WORKSPACE_ALLOWED_HOSTS` pour en ajouter).
- Permissions : Claude Code tourne en mode `default` ; chaque outil passe par `canUseTool` → passerelle → `classifyWorkspaceTool` (`packages/policies/src/commands.ts`) : autorisé, refusé (sudo, docker, destruction du système…) ou soumis au dirigeant (git push, publication, déploiement, ssh, envoi de données, paiements…) via une validation `tool_action` visible dans Telegram et le QG. Les outils du QG sont exposés à Claude Code par un serveur MCP en mémoire (`mcp__hq__*`), avec les mêmes droits et validations que pour les autres agents.
- Limites par exécution : 200 tours, 45 min, 5 $ par défaut (`WORKSPACE_MAX_MINUTES`, `WORKSPACE_MAX_COST_USD`), en plus des budgets de l'agent et de l'entreprise.
- Limite connue : le jeton d'emplacement est lisible par l'agent dans son conteneur ; il ne donne que les droits de ce conteneur (ses propres travaux, modèle mesuré et plafonné).

## ADR-085 — Persistance et auto-réparation des agents Claude Code
- Persistance : la session Claude Code est enregistrée sur le volume de l'agent et son identifiant en base. Travail interrompu (redémarrage du VPS, du conteneur, battement absent > 90 s) → remis en file avec reprise de la même session (3 tentatives, puis `WORKSPACE_LOST`, code transitoire relancé au niveau mission). Une suite de mission reprend la session précédente ; `MEMORY.md` garde les acquis d'une mission à l'autre.
- Auto-réparation : un travail en échec pour une cause réparable (`AGENT_FAILED`, `SDK_ERROR`, `MAX_TURNS`, `NO_RESULT`) est relancé dans la même session avec une consigne de diagnostic (2 fois au plus) ; au-delà, la mission échoue et le dirigeant est prévenu. Un agent peut aussi se déclarer bloqué (`submit_result` statut `blocked`) : la mission passe « bloquée » avec sa question.

## ADR-086 — Orchestration : plan avec dépendances et communication entre agents
- Décision : action `team.plan` (réservée aux managers, sur leurs subordonnés directs) : 1 à 8 étapes, chacune confiée à un agent, avec `dependsOn`. Les tâches créées portent `dependsOn`/`planKey` ; `startNextTask` ne lance une étape que lorsque ses prérequis ont réussi (un prérequis échoué ou annulé annule ses dépendants) et les résultats des prérequis sont injectés dans la consigne. Le manager attend les résultats puis contrôle la qualité (mécanismes existants de délégation et de revue).
- Communication : outil `comms` (annuaire de l'équipe, boîte de réception, envoi d'un message à un collègue ; tables `agent_messages`/`agent_message_reads`) et dossier commun `/shared` entre environnements. Les messages reçus sont rappelés au début de chaque mission.

## ADR-087 — Équipe Claude Code pilotée depuis la messagerie, supervision et alertes
- Contexte : le dirigeant veut tout piloter depuis Telegram, sans ouvrir son ordinateur. Il n'a pas précisé le rôle des quatre agents.
- Décision (réversible) : équipe par défaut généraliste — Maestro (chef d'orchestre, manager, sans environnement : il planifie avec `team.plan`, attend, contrôle, synthétise) et quatre spécialistes Claude Code : Atlas (développement), Nova (recherche et analyse), Iris (rédaction), Orion (automatisation et données). Noms, consignes, budgets et modèles modifiables ensuite. Modèle par défaut des spécialistes : équilibré (Sonnet) pour maîtriser les coûts ; `set_model` pour changer.
- Mise en place toujours validée : `/equipe` (ou Réglages › Claude Code) → proposition détaillée → « ✅ Exécuter ». Actions d'administration ajoutées : `setup_claude_team`, `assign_workspace`, `release_workspace`, `set_model`. Idempotent : un agent du même nom est réutilisé.
- Supervision : `/equipe` et `GET /v1/workspaces` (état en ligne, mission et dernière étape, réussite, durée moyenne, coût et tokens sur 30 jours, reprises automatiques). Suivi en direct des étapes dans le message de lancement ; fichiers livrés remis en pièces jointes (`task_files`, téléchargeables depuis le QG en `attachment`).
- Alertes poussées une seule fois : environnement d'un agent hors ligne (> 3 min), seuils de budget (curseur `chat_states.last_alert_at`).
- Estimation d'une mission d'agent Claude Code : heuristique dédiée tant que l'historique manque (quelques dizaines d'étapes avec relecture en cache), plafond = max(2 × estimation, estimation + 1 €), sans dépasser le plafond du serveur (`WORKSPACE_MAX_COST_USD`).
- Coût jamais sous-compté : un modèle absent de la grille est tarifé comme sa famille, sinon au tarif le plus élevé (`pricingKey`).
- Missions récurrentes créées depuis la messagerie : `schedules.notify_chat_id` ; chaque exécution rend compte dans la conversation d'origine (corrige une promesse non tenue). Plafond par exécution : 3 $ pour un agent Claude Code, 1 $ sinon.
- Sauvegarde : `backup.sh` archive chaque nuit le dossier de travail, les sessions et la mémoire de chaque environnement (hors dépendances), 7 jours.

## ADR-088 — Messagerie : lecture de tous les types de contenus
- Contexte : le bot ne lisait que le texte, les photos, les PDF et les vocaux ; tout le reste était refusé ou ignoré sans réponse. Le modèle ne lit nativement que des images, des PDF et du texte : ni audio, ni vidéo, ni fichiers bureautiques.
- Décision : chaque pièce reçue est identifiée par son contenu réel (signature), jamais par le type annoncé, puis ramenée à ce que le modèle sait lire.
  - Documents (`packages/tools/src/files/read.ts`, sans dépendance nouvelle) : Word, Excel, PowerPoint, OpenDocument, RTF, EPUB, texte et code (UTF-8, UTF-16, Windows-1252), CSV, HTML, emails `.eml`, archives ZIP / TAR / GZ (liste + contenu lisible), anciens `.doc` / `.ppt` en lecture approximative signalée comme telle. Refus expliqués : ancien `.xls`, fichiers protégés par mot de passe, RAR / 7z, binaires inconnus.
  - Audio et vidéo : transcription par le service configuré ; images de la vidéo par le module média (ADR-089, facultatif) ; à défaut, image d'aperçu fournie par le canal, et l'agent sait que la lecture est partielle.
  - Telegram (`telegram.ts`) : albums regroupés en un seul envoi (un album vu en fin de lot attend le cycle suivant, 2 s, pour arriver complet), documents, fichiers audio, vidéos, messages vidéo, GIF, stickers, lieux, contacts, sondages. « Répondre » à un fichier le fait relire avec la nouvelle question ; « répondre » à un texte le cite à l'agent.
  - WhatsApp et Messenger profitent du même cœur (vidéos et stickers ajoutés à l'analyse des webhooks).
- Sécurité : le contenu d'un fichier est une donnée, jamais une instruction (règle rappelée au modèle), rien n'est exécuté. Décompression plafonnée (30 Mo par entrée, archives imbriquées non suivies), 20 Mo par pièce (limite Telegram des bots), 10 pièces, 20 images et 18 Mo d'images / PDF par envoi, 80 000 caractères par document et 120 000 par envoi. Un message transféré est un contenu à lire : il ne déclenche jamais de commande, et un vocal transféré est analysé au lieu d'être pris pour une demande dictée.
- Conversation : le texte complet d'un long document n'est transmis qu'au moment de l'envoi ; l'historique en garde le début (8 000 caractères par pièce, 12 000 par envoi) pour les questions suivantes, sans faire grossir le coût de chaque message. Images et PDF ne sont jamais conservés.
- Sans rien de lisible dans un envoi : réponse directe expliquant pourquoi, sans appel au modèle (aucun coût). Lecture partielle : l'agent reçoit la liste de ce qui n'a pas pu être lu et le dit.
- Alternatives écartées : bibliothèques de conversion bureautique (dépendances lourdes pour un besoin de lecture seule), LibreOffice dans l'image serveur (plusieurs centaines de Mo et une surface d'attaque inutile), conserver les fichiers en base (volume et données sensibles).

## ADR-089 — Module média isolé : audio, vidéo et photos HEIC lus sur le serveur
- Contexte : le modèle ne lit ni l'audio ni la vidéo, et la transcription dépendait d'une clé de service en ligne que le dirigeant n'a pas. Décoder des fichiers reçus d'Internet (ffmpeg) dans le worker, qui détient les clés, était exclu.
- Décision : un service à part, `apps/media` (un seul fichier, aucune dépendance npm, lancé directement par Node), dans son propre conteneur (`infra/docker/media.Dockerfile`, profil compose `media`). Trois opérations : `/frames` (2 à 8 images JPEG réparties sur la vidéo), `/image` (HEIC / AVIF / TIFF / BMP vers JPEG), `/transcribe` (ffmpeg vers WAV 16 kHz puis whisper.cpp, sans rien envoyer à l'extérieur). Le worker l'appelle par `packages/tools/src/media-client.ts`.
- Isolement : réseau `media` interne (aucun accès à Internet, vérifié), partagé avec le seul worker ; aucun secret hormis son jeton d'appel ; système en lecture seule, utilisateur 1000, aucune capacité, `no-new-privileges`, 128 processus, mémoire et processeurs plafonnés, `/tmp` en mémoire. Entrées : 25 Mo au plus, signature vérifiée avant ffmpeg, protocoles limités à `file` et formats à une liste (une liste de lecture HLS visant un fichier local est refusée), un seul traitement à la fois, dossier temporaire par traitement.
- Image : Debian « testing » (seule version de Debian qui fournit `whisper.cpp-tools` en paquet, vérifiable) avec le binaire Node officiel copié de l'image `node` (le Node de Debian n'exécute pas le TypeScript directement). Si le paquet vocal manque un jour, l'image se construit quand même et seule la transcription locale est absente.
- Modèle vocal : téléchargé une fois par le serveur (`ops/media-models`, monté en lecture seule), taille et signature vérifiées. Choix selon la mémoire : `small-q5_1` (190 Mo sur disque, 500 Mo en pointe) à partir de 3,5 Go, sinon `base-q5_1` (60 Mo, 230 Mo en pointe, nettement moins précis en français). Mesures sur 2 processeurs : 53 s de parole transcrites en 35 s ; vocal de 8 s en 6 s grâce à un contexte audio réduit pour les clips de moins de 20 s (12 s sans). Français imposé pour un vocal dicté, langue détectée pour un fichier. 10 minutes d'audio au plus par pièce, la coupure étant signalée à l'agent. Répétitions en boucle (défaut connu du modèle) réduites à une occurrence.
- Priorité : une clé de transcription en ligne déjà configurée reste utilisée en premier ; le module prend le relais si elle manque ou échoue.
- Installation : `infra/deploy/media.sh` (jeton, image, conteneur, modèle, redémarrage du worker une seule fois), appelé par `update.sh` et, chaque minute en mode rapide, par l'agent hôte : rien à faire à la main. Jamais bloquant : espace disque vérifié avant de construire (4 Go) et de télécharger (1,5 Go), échec réessayé toutes les 30 minutes, la messagerie fonctionne sans le module (audio refusé avec explication, vidéo lue par son image d'aperçu). `media.sh stop` l'arrête durablement (`MEDIA_MODULE=off`), `media.sh start` le relance.
- Alternatives écartées : ffmpeg dans l'image du worker (décodage de fichiers non fiables à côté des clés) ; compiler whisper.cpp depuis ses sources (provenance non vérifiable depuis l'environnement de développement, temps de construction sur le serveur) ; imposer une clé de transcription en ligne (une démarche de plus pour le dirigeant, et l'audio quitterait le serveur) ; envoyer la vidéo entière au modèle (non pris en charge).
