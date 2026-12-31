# Pilote d’endurance / Endurance driver — 0.14.0

Le [banc court de décisions EXPERT](decision-bench-361.md) reproduit les cas des tickets [#361](https://github.com/bestter/TankWars/issues/361) et [#400](https://github.com/bestter/TankWars/issues/400) sans lancer d’endurance.

## Français

> v0.13.6 : le protocole du pilote/superviseur est maintenant v2; les indications historiques de fichiers monolithiques ci-dessous décrivent v1. Les sorties actuelles sont précisées dans la section des bundles.

Depuis la racine du dépôt, installer Python 3.11+, les dépendances Node (`npm ci --ignore-scripts`), puis :

```sh
python -m pip install -r Scripts/endurance/requirements.txt
python -m playwright install chromium
npm run build -- --mode endurance
npm run preview -- --host 127.0.0.1
```

Utiliser un dossier de sortie neuf. Copier `config.example.json` pour choisir les profils (2–4 IA), manches, budget, armes gratuites, politique d’incidents et délais natifs. L’identité attendue est la chaîne **exacte** `SHA[-dirty]/horodatage` du build servi, vérifiée dans le premier export de session; celui-ci est conservé même en cas de refus. Aucun déploiement automatique.

Pour rejouer un bloc, ajouter `--seed 4106073387` aux arguments du pilote après le `--` du superviseur, ou inscrire `"seed": 4106073387` dans la configuration JSON. La ligne de commande a priorité. La graine doit être un entier de 0 à 4294967295 inclus. Le bloc 1 reçoit cette graine et chaque bloc suivant reçoit la suivante, avec retour à 0 après 4294967295. Sans option, une clé JSON absente ou nulle laisse le jeu tirer une graine aléatoire par bloc. Le pilote vérifie la graine demandée dans `initial.json` (`session.config.seed`).

Exemple Linux (remplacer URL et identité) :

```sh
python Scripts/endurance/supervise.py --safety-seconds 480 -- \
  --url http://127.0.0.1:4173/ --output artifacts/endurance-new \
  --expected-build 'SHA/BUILD_TIMESTAMP' --config Scripts/endurance/config.example.json \
  --duration-ms 60000 --completed-blocks 1 --finalization-seconds 120 --safety-seconds 360
```

Durée obligatoire positive (ms entières), cible facultative de blocs **complétés**; arrêt au premier seuil atteint (`>=`). La limite native de tentatives reste désactivée (`maxBlocks=null`), la durée native reste active. Le verdict utilise `stoppedAtDurationMs`, figé au début de `stop()`, sans compter préparation/export/récupération. La durée historique du résumé reste inchangée. Un ancien build sans cette capacité échoue explicitement.

Si un bloc est déjà en cours de finalisation au début de l’arrêt, la session attend sa sauvegarde et la vidange de son journal avant de clore la collecte et d’émettre `session-stop`.

Résultats/codes : **Terminé** (`completed`, 0), **Écourté par protection** (`protected-stop`, 2, uniquement `archive-budget`), **Interrompu** (`interrupted`, 3), **Erreur** (`error`, 1). Budget et seuil simultanés donnent 2 avec `objectiveReached=true`. Toute erreur réelle prévaut. Les incidents historiques suivent toujours `stopOnIncident`. Un bloc interrompu ou zéro tir peut être valide.

`status.json` versionné et `summary.md` proviennent du même résultat, nul avant clôture vérifiée. Motif natif et déclencheur sont séparés. Preuves requises : build/configuration appliqués, clôture complète, journal contigu/confirmé, archive validée par le validateur TypeScript du dépôt, égalité binaire du journal natif (retrait de sa première ligne LF seulement), puis journal/archive récupérés identiques après réouverture du même profil et résumé cohérent. Aucun verdict positif avant récupération. Aucun `passed` décisionnel; anciens artefacts inchangés, champs absents = information indisponible.

Le superviseur conserve code brut, provenance d’intervention et verdict dans `process-exit.json` et `process.log`. Les codes 2/3 sont des sorties normales. Son délai externe produit une erreur même après sauvegarde propre. Un statut périmé/contradictoire est une erreur de protocole. Une terminaison non observable reste inconnue. Aucun allongement automatique des délais.

Tests déterministes courts, sans navigateur :

```sh
PYTHONPATH=Scripts/endurance python -m unittest discover -s Scripts/endurance/tests -v
```

PowerShell : `$env:PYTHONPATH='Scripts/endurance'`, puis la même commande Python. En bac à sable Windows restreint, définir `TEMP` et `TMP` vers un dossier accessible du dépôt. Aucune endurance de plusieurs heures requise.

## English

Cycle de vie / lifecycle (#383): chaque contexte possède sa page et sa tentative unique de fermeture. Le même budget monotone couvre finalisation, récupération et secours. Après erreur, arrêter une seule fois une session encore active, attendre une clôture engagée et exporter uniquement les preuves manquantes accessibles. Aucune page créée, navigation ou réouverture de secours. Une fermeture non confirmée interdit la réouverture du profil. Les erreurs de fermeture restent bloquantes; une capture d’écran facultative échouée est seulement un avertissement. Après fermeture des deux contextes, aucun accès navigateur.

Les attestations conservent contrôle/session/étape/heure/borne/fichiers/empreintes. Copie brute et préfixe comptable vérifié ont des bornes séparées; un préfixe atteste seulement les octets à cette borne. Un échec d’analyse ne détruit pas la copie et n’étend pas le préfixe. Les candidats téléchargés sont validés avant promotion et ne remplacent jamais des octets attestés divergents. Les attestations retenues restent présentes même si un fichier devient indisponible; ce nouvel échec bloque le verdict. Erreur primaire conservée, erreurs secondaires séparées, statuts atomiques; un échec de publication laisse la dernière version lisible et écrit l’erreur sur stderr.

L’audit comptable reprend les contrôles de transactions de #381 (crédits, achats, consommation et snapshots). En armes gratuites, le premier roster natif de chaque manche fournit les soldes d’ouverture de stock; la politique de réapprovisionnement elle-même n’est pas réévaluée par Python. L’argent n’est jamais réinitialisé à cette frontière.

Shared real-browser smoke test (two short sessions, including an exception after verified recovery and both closes):

```sh
ENDURANCE_SMOKE_URL=http://127.0.0.1:4173/ \
ENDURANCE_SMOKE_BUILD='SHA/BUILD_TIMESTAMP' \
ENDURANCE_SMOKE_OUTPUT=artifacts/endurance-smoke-new \
PYTHONPATH=Scripts/endurance python -m unittest discover -s Scripts/endurance/tests -p test_browser.py -v
```

PowerShell: set the same environment variables with `$env:NAME='value'`. Output must be new. This exercises real IndexedDB persistence; unit doubles alone do not establish closed-browser persistence.

Run from the repository root with Python 3.11+, Node dependencies and Chromium. Install `requirements.txt`, run `python -m playwright install chromium`, build with `npm run build -- --mode endurance`, then serve with `npm run preview`. Use a **new output directory** and a configuration copied from `config.example.json`. The Linux supervisor command above accepts the exact served build identity, URL, output, mandatory positive duration, optional completed-block target and bounded technical timeouts. No deployment occurs.

To replay a block, add `--seed 4106073387` to the driver arguments after the supervisor’s `--`, or set `"seed": 4106073387` in the JSON configuration. The command line takes precedence. Use an integer from 0 through 4294967295. Block 1 uses that seed. Each subsequent block increments it by one, wrapping to 0 after 4294967295. With no option and a missing or null JSON seed, the game draws a random seed for each block. The driver checks the requested seed against `session.config.seed` in `initial.json`.

Stop at the first active objective (`>=`). Native attempted-block limits are disabled; native duration remains enabled. Frozen native stop duration excludes preparation, saving and recovery; historical summary duration is preserved. Missing capabilities are errors. Results/codes: completed/0, protected-stop/2 (archive-budget only), interrupted/3, error/1. Real errors override objectives; budget overrides simultaneous attainment. Partial rounds and zero shots may be valid; native incident policy is preserved.

If a block is already finalizing when the session stops, the session waits for its checkpoint and journal flush before closing collection and emitting `session-stop`.

Versioned status and readable summary share one result, null until all required checks finish. Build/configuration, finalized session, contiguous confirmed journal, native archive validation, strict binary journal equality and closed-profile recovery comparisons are required. Recovery compares journal/archive bytes exactly and the complete session summary; it never resumes combat. No `passed` dependency or historical rewrite. Missing legacy fields mean unavailable information.

The supervisor records raw exit and intervention provenance. Codes 2/3 are not crashes. Confirmed external deadlines or stale/contradictory statuses produce error/1; unobservable termination remains unknown. No automatic timeout extension or budget increase. Use the Python test command above for short deterministic tests.

Each browser stage explicitly owns its context/page. Recovery opens the same persistent profile once, only after confirmed closure. Rescue never creates pages, navigates or reopens a browser; it requests one stop for an active session, waits for pending finalization and retrieves missing accessible evidence. One monotonic finalization deadline also bounds recovery, rescue and cleanup. Cleanup errors block the verdict; optional screenshot failures only warn. After both contexts close, all remaining work uses local files.

Evidence attestations include control, session, stage, time, sequence bounds and file hashes/sizes. Raw-copy and verified accounting cursors are separate; analysis failures preserve raw bytes without extending the verified prefix. Validated download candidates cannot overwrite divergent attested files. Retained attestations survive later failures, but a changed/missing file adds a blocking integrity/availability error. Primary errors remain distinct from secondary failures. Atomic status publication preserves the last readable version on failure and logs both errors to stderr. The real-browser smoke command above tests persistence and an injected exception after both closes.

Accounting retains #381's transaction checks (credits, purchases, ammunition and boundary snapshots). In free weapons mode, each round's first native roster provides opening stock balances; Python does not re-evaluate refill policy. Money balances are never reset at that boundary.

Précisions de robustesse : un seul délai de sécurité est actif (démarrage Playwright inclus par `main`); son expiration engage le secours puis le nettoyage dans le budget monotone de finalisation existant. Les appels directs à `Driver.run` gardent leur propre garde. Sous Windows, les interruptions volontaires utilisent le groupe console de l’enfant (`CTRL_BREAK_EVENT` / `SIGBREAK`). Une terminaison non observable conserve un verdict inconnu dans `process-exit.json`, mais le superviseur quitte avec le code 1.

Les attestations de curseur `raw-copy` / `ledger-prefix` conservent seulement leur première et leur dernière borne, sans modifier les objets retenus; les preuves de jalons et d’échec restent présentes. Leurs empreintes sont calculées progressivement pendant la copie et l’analyse, puis revérifiées indépendamment sur disque à la fin. Une page de collecte produit une seule publication de statut. L’export de progression est déclenché à chaque nouvelle fin de bloc, puis le compteur natif de blocs complétés décide de l’arrêt. La conversion des minutes est arrondie à la milliseconde; le pilote exige des millisecondes entières positives sûres pour JavaScript.

Robustness: only one safety guard is active (including Playwright startup in `main`); expiration enters rescue and cleanup within the existing monotonic finalization budget. Direct `Driver.run` calls retain their own guard. Windows voluntary cancellation uses the child console group (`CTRL_BREAK_EVENT` / `SIGBREAK`). Unobservable termination remains unknown in `process-exit.json`, while the supervisor exits with code 1.

Cursor attestations retain only their first and latest immutable checkpoints; milestone and failure history remains available. Incremental copy/analysis hashes are independently checked against disk at completion. Collection publishes once per page. Progress exports follow new block ends; only the native completed counter decides attainment. UI minutes round to milliseconds, and driver duration requires a positive JavaScript-safe integer.

Signé / Signed: **Codex — GPT-6**.

## Bundles progressifs / Progressive bundles (#380)

**FR.** Le format d’export `tankwars-endurance-bundle`, `schemaVersion: 1`, est indépendant des schémas métier v1. Le pilote/superviseur utilise `schemaVersion: 2` et rejette les versions inconnues. Utiliser Node 24 (SQLite intégré), Python 3.11+ et Chromium. `--part-size-mib 20` et `--slow-decision-ms 1000` sont des entiers positifs sûrs; la conversion Mio → octets doit aussi être sûre. Un changement de paramètres crée un nouvel export.

**EN.** Export envelope v1 is independent of existing business schemas. Driver/supervisor protocol v2 rejects unknown versions. Use Node 24 with built-in SQLite, Python 3.11+ and Chromium. `--part-size-mib 20` and `--slow-decision-ms 1000` accept positive safe integers, including the MiB-to-bytes conversion. Changing settings starts a new export.

```text
bundle/manifest.json                     # génération, session, paramètres, borne, état
bundle/journal/part-000001.jsonl          # lignes natives intactes / unchanged native lines
bundle/captures/part-000001.jsonl         # journalSequence + ArchiveRecord original
bundle/terrains/part-000001.jsonl         # TerrainRecord dédupliqués / deduplicated
bundle/session/{metadata,blocks,rounds,incidents}/part-*.jsonl
bundle/catalog/page-*.json                # 256 références max, chaîne SHA-256
bundle/index/terrains/*.json              # emplacements UTF-8 / byte locations
bundle/derived/<generation>/index/...     # index machine paginé / paginated indexes
bundle/derived/<generation>/report/...    # HTML statique / static HTML
bundle/index.html                        # lien vers la génération publiée / published report
recovered-bundle/...                     # relecture indépendante / independent recovery
copy/part-*.jsonl                         # copie brute avant analyse / raw copy before analysis
copy/catalog-*.json                      # références bornées / bounded references
copy/checkpoint-*.stream.json             # attestations immuables / immutable checkpoints
technical/process-*.log                  # stdout/stderr fusionnés, rotation aux LF
evidence-*/...                           # preuves et erreurs paginées / paginated evidence
initial.json, progress.json, final.json, recovered.json # résumés légers / lightweight summaries
status.json, process-exit.json, summary.md # petits documents atomiques / atomic status
diagnostic.png, browser-profile/          # capture et profil, hors rotation / not rotated
```

Rotation avant dépassement, limite exacte acceptée, octets multioctets et LF inclus, sans BOM ni normalisation. Un enregistrement trop gros reste seul, marqué `oversized`. Les pages de références contiennent au plus 256 éléments; les vues HTML au plus 200. Les parties closes restent immuables. Les catalogues exposent chemin, type, ordre, octets, SHA-256, nombre et plages de séquences. Les collections de session conservent leurs révisions avec `capturedAtSequence`; les résumés déclarent leur point de capture. Une séance active peut être complètement exportée jusqu’à sa borne sans être terminée. Le suffixe RAM après panne de stockage est séparé sous `unconfirmed/`, sans devenir une preuve persistée.

Rotation occurs before exceeding the byte limit; equality is allowed. UTF-8 bytes and LF count, without BOM or normalization. Oversized records remain alone and flagged. Reference pages hold at most 256 entries; HTML views at most 200. Closed parts are immutable. Catalogs record paths, kinds, order, byte sizes, SHA-256, counts and sequence ranges. Session collections retain revisions and capture boundaries. A running session may be fully exported to a confirmed boundary. Recoverable RAM suffixes remain explicitly unconfirmed and cannot be recovered after reopening.

Même si la première écriture du journal échoue, le bundle partiel conserve le journal en attente et le terrain initial personnalisé sous `unconfirmed/`, tant que la séance demeure en mémoire. Après le rapport automatique, les exports JSONL et de tirs réutilisent les parties closes. Chaque entrée en attente et chaque terrain associé ne figurent qu’une fois dans leurs fichiers respectifs, sans modifier la borne confirmée. Après rechargement, seuls les enregistrements sauvegardés dans IndexedDB sont récupérables.

Even if the first journal write fails, the partial bundle preserves the pending journal and custom initial terrain under `unconfirmed/` while the session remains in memory. After the automatic report, JSONL and shot exports reuse closed parts. Each pending entry and its associated terrain appear only once in their respective files, leaving the confirmed boundary unchanged. After reopening, only records saved in IndexedDB can be recovered.

Les terrains et instantanés d’un bundle doivent respecter les dimensions de `session.runtime` (800 × 480). La validation intégrale et l’extraction d’un tir refusent tout terrain lu de dimensions différentes (`BUNDLE_DIMENSION_MISMATCH`). La validation intégrale vérifie aussi les terrains joints au journal confirmé, les instantanés et les terrains du journal en attente ainsi que chaque copie présente dans `unconfirmed/terrains/`, sans exiger les dépendances manquantes. Les archives de tir autonomes gardent leurs propres dimensions.

Bundle terrains and snapshots must match `session.runtime` (800 × 480). Full validation and single-shot extraction reject any terrain they read with different dimensions (`BUNDLE_DIMENSION_MISMATCH`). Full validation also checks terrains supplied in the confirmed journal, snapshots and terrains in pending journal writes, and each copy present in `unconfirmed/terrains/` without requiring missing dependencies. Standalone shot archives keep their own dimensions.

La validation intégrale vérifie aussi la météo présente dans le journal non confirmé, ses captures et les copies conservées des incidents, des blocs et de la session. Un modèle incompatible avec les règles du manifeste entraîne `INCOMPATIBLE_PHYSICS_RULES`. Chaque écriture d’archive du journal confirmé doit avoir sa capture dans `captures/` : sinon, la validation échoue avec `CAPTURE_BOUNDARY_MISMATCH`. Le `referenceY` d’une capture confirmée est borné par la hauteur des terrains d’endurance (480 px), comme celui d’une écriture en attente ou d’une copie directe du journal. Cette borne s’applique aussi à une capture sans instantané, comme `combat/ai-detail`, qui n’a pas de terrain propre. L’extraction de son tir applique la même borne avec le terrain de son tour; un dépassement entraîne `INVALID_RECORDED_WEATHER` dans les deux cas. Une ligne non-objet dans le journal non confirmé ou dans les copies de session entraîne `INVALID_RECOVERY_RECORD`. Les projectiles du journal en attente suivent les mêmes règles de `gustElapsed` que les captures confirmées (`INVALID_CAPTURE_PROJECTILES`, ou `INVALID_LAUNCHED_PROJECTILE` pour `projectile-launched`), sans exiger leur terrain. Une récupération partielle peut manquer d’événements. La vérification ne modifie ni les données sources ni la borne confirmée du journal.

Full validation also checks weather in the unconfirmed journal, its captures and retained incident, block and session records. A model incompatible with the manifest rules triggers `INCOMPATIBLE_PHYSICS_RULES`. Every archive write in the confirmed journal must have its capture in `captures/`; otherwise, validation fails with `CAPTURE_BOUNDARY_MISMATCH`. A confirmed capture’s `referenceY` is bounded by the endurance terrain height (480 px), like that of a pending write or a direct journal copy. The bound also applies to a capture without a snapshot, such as `combat/ai-detail`, which has no terrain of its own. Extracting its shot applies the same bound through the terrain of its turn; exceeding it triggers `INVALID_RECORDED_WEATHER` in both cases. A line that is not an object in the unconfirmed journal or the retained session records triggers `INVALID_RECOVERY_RECORD`. Projectiles in the pending journal follow the same `gustElapsed` rules as confirmed captures (`INVALID_CAPTURE_PROJECTILES`, or `INVALID_LAUNCHED_PROJECTILE` for `projectile-launched`), without requiring their terrain. A partial recovery can lack events. Validation leaves the source bytes and confirmed journal boundary unchanged.

Si le point de contrôle du dernier incident dépasse la borne confirmée du journal, le ZIP actif et le ZIP récupéré conservent cet incident une seule fois dans `session/incidents/` avec `capturedAtSequence: null`. La borne `exportedAtSequence` reste inchangée. Un incident déjà confirmé garde sa séquence d’origine. Si un export suivant du même bundle confirme cet incident, une nouvelle révision portant sa séquence de capture s’ajoute sans réécrire la partie close. Si l’écriture de l’incident lui-même échoue, seule la séance en mémoire peut encore le fournir.

If the last incident checkpoint exceeds the confirmed journal boundary, both live and recovered ZIPs include that incident once in `session/incidents/` with `capturedAtSequence: null`. The `exportedAtSequence` boundary stays unchanged. An already confirmed incident retains its original sequence. If a later export of the same bundle confirms that incident, a new revision carrying its capture sequence is appended without rewriting the closed part. If the incident write itself fails, only the in-memory session can still supply it.

Si la réserve d’une action est épuisée avant l’inscription de l’incident, le point de contrôle peut porter la séquence de l’entrée précédente. Pour un journal incomplet, l’export vérifie donc la présence de l’identifiant de l’incident dans les entrées confirmées. Avant d’inclure le dernier incident non confirmé, il vérifie que le rang enregistré avec son point de contrôle, soit le compteur d’incidents de la séance, correspond au nombre d’incidents de l’instantané. Un incident sauvegardé plus tard, même pendant la lecture des pages, ne retire donc ni cette preuve ni le statut incomplet du ZIP. Pour les anciennes séances sans ce rang, l’export vérifie plutôt que le nombre d’incidents lus correspond à celui de l’instantané. Un incident survenu après la prise de cet instantané reste exclu, même à séquence égale. L’export suivant le conserve avec `capturedAtSequence: null` et la vue « Examen / Review incident » renvoie à la preuve JSONL.

If an action runs out of reserved space before the journal records the incident, its checkpoint may carry the preceding entry’s sequence. For an incomplete journal, the exporter checks the incident ID against confirmed entries. Before including the latest unconfirmed incident, it checks that the rank stored with its checkpoint, the session’s incident count, matches the snapshot count. An incident saved later, even while pages are being read, therefore cannot remove this evidence or mark the ZIP complete. For older sessions without this rank, the exporter instead checks that the number of incidents read matches the snapshot count. A later incident stays out of the frozen export even if the sequence is unchanged. The next export keeps it with `capturedAtSequence: null` and links to the JSONL evidence from the incident review page.

Si plusieurs incidents non confirmés partagent la même séquence, IndexedDB conserve leur ordre d’enregistrement grâce au compteur d’incidents de la session. Le ZIP inclut le dernier une seule fois. À séquence égale, une ligne munie de cet ordre l’emporte sur celles qui en sont dépourvues. Ce compteur privé ne modifie ni les octets des incidents ni le format du ZIP. Pour les anciennes séances sans cet ordre, `session/incidents/` conserve tous les incidents non confirmés à égalité à la dernière séquence, avec `capturedAtSequence: null`.

When several unconfirmed incidents share a sequence, IndexedDB records their order using the session’s incident count. The ZIP includes the last one once. At an equal sequence, a row carrying this order outranks rows without it. This private metadata leaves incident bytes and the ZIP format unchanged. For older sessions without this ordering information, `session/incidents/` keeps all unconfirmed incidents tied at the highest sequence with `capturedAtSequence: null`.

La vue « Examen / Review incident » présente d’abord chaque incident hors borne avec un lien vers sa preuve JSONL, même si plusieurs incidents partagent le même point de contrôle. Sur chaque page, l’index JSON indique le fichier, la position et la longueur en octets de la première preuve dans l’objet `metadata` et des suivantes dans le tableau facultatif `additionalMetadata`. Dès que le journal confirme un incident, sa ligne du journal remplace uniquement le lien de cet incident. Une page sans incident hors borne omet les deux champs.

The “Examen / Review incident” view lists unconfirmed incidents first, each with a link to its JSONL evidence, even when several share a checkpoint. On each page, the JSON index gives the file, byte offset and length of the first item in the `metadata` object and of any others in the optional `additionalMetadata` array. When the journal confirms an incident, its journal entry replaces only that incident’s link. Pages without unconfirmed incidents omit both fields.

Le navigateur prépare le ZIP64 en OPFS, sans Blob de séance construit en RAM ni export de secours monolithique. Le pilote consomme directement des morceaux natifs bornés, sans ZIP par bloc ni sérialisation métier Python. Les index et tris utilisent IndexedDB ou SQLite sur disque. Prévoir l’espace pour la source, les parties temporaires, l’index et le ZIP. Les quotas d’export ne changent pas le budget du jeu. L’export manuel peut être annulé dès son lancement et jusqu’à la remise du ZIP au navigateur. Une annulation pendant l’accès à la racine OPFS empêche la création du dossier temporaire. Si sa création est déjà en cours, le navigateur tente de supprimer le dossier dès qu’il est disponible, sans ouvrir l’index.

Pendant la lecture des collections, l’indexation du journal, le rendu du rapport, la publication du catalogue, le balayage final et la création du ZIP, l’opération en cours peut se terminer. L’export passe ensuite au nettoyage sans demander de nouvelle page ou de nouveau fragment, ni écrire d’autre bloc ou entrée d’index. Cette règle vaut même si l’instantané en mémoire masque toute une page. Si l’ouverture de l’index ou la création du ZIP échoue avant l’annulation, le bouton Annuler se désactive. L’erreur initiale reste visible même si le nettoyage échoue aussi.

Le délai commun de 5 s commence dès l’abandon du flux d’écriture ou, en l’absence de flux à abandonner, au début des suppressions. Le navigateur tente de supprimer le dossier OPFS et l’index IndexedDB de cette tentative en parallèle, sans attendre la libération du flux. Si le flux verrouille le dossier, le navigateur réessaie la suppression après sa libération. Une suppression IndexedDB bloquée peut réussir dans ce délai. En cas d’échec ou de dépassement, une alerte indique que des ressources temporaires peuvent subsister. La source est conservée et une nouvelle tentative peut démarrer dans la même page.

Chromium writes ZIP64 to OPFS. The driver transports bounded native chunks without rebuilding business JSON or creating a ZIP per block. Indexes and exact duration sorting use IndexedDB/SQLite on disk. Allow disk space for the source, staged files, indexes and ZIP in addition to the gameplay archive budget. Manual exports can be cancelled from launch until browser handoff. Cancelling during OPFS root lookup prevents temporary folder creation. If creation is already in progress, the browser tries to remove the folder as soon as it becomes available without opening the index.

During collection reads, journal indexing, report rendering, catalogue publication, the final index scan and ZIP creation, the current operation may finish. The export then proceeds to cleanup without requesting another page or chunk, writing another block or updating the index. This also applies when the in-memory snapshot hides every row on a page. If opening the index or creating the ZIP fails before cancellation, the Cancel button is disabled. The original error remains visible even if cleanup also fails.

The shared 5-second deadline starts when the writer is aborted or, if no writer needs to be aborted, when deletion starts. The browser tries to delete the attempt’s OPFS folder and IndexedDB index in parallel without waiting for the writer to close. If the writer locks the folder, the browser retries deletion after the writer releases it. A blocked IndexedDB deletion can still succeed within that time. If cleanup fails or times out, an alert indicates that temporary resources may remain. Source data is preserved, and another export can start in the same page.

À l’arrêt de la séance, l’actualisation finale du rapport attend la fin des écritures du journal, même si la sauvegarde du bloc actif est encore en cours. Les résumés JSON/Markdown et les exports ZIP attendent aussi cette étape si l’arrêt survient avant la copie de la séance. En cas de succès, le rapport contient `session-stop` et le statut final confirmé.

Si l’arrêt échoue avant `session-stop`, la séance tente d’enregistrer les événements déjà en file avant de laisser les exports lire le journal. Si un export attend déjà une écriture du journal au moment de l’arrêt, il attend aussi celle des événements de fin de bloc. Si l’écriture échoue aussi, le ZIP conserve les événements non confirmés sous `unconfirmed/`. Dans les deux cas, le journal reste incomplet et l’alerte de stockage conserve la cause initiale.

When a session stops, the final report refresh waits for journal writes to settle, even if the active block is still being saved. JSON/Markdown summaries and ZIP exports also wait if the session stops before they take their snapshot. On success, the report includes `session-stop` and the confirmed final status.

If the stop fails before `session-stop`, the session tries to save queued events before exports can read the journal. An export already waiting for a journal write when the session stops also waits for the events that close the block to be written. If the write also fails, the ZIP keeps the unconfirmed events under `unconfirmed/`. In both cases the journal remains incomplete and the storage alert retains the original cause.

Si l’actualisation automatique du rapport échoue à l’arrêt de la séance pendant un export manuel, l’alerte « Rapport automatique » s’affiche dès la fin ou l’annulation de l’export. Le statut du ZIP reste visible. Si une préparation précédente échoue, les demandes d’actualisation reçues pendant la préparation ou son nettoyage sont regroupées. Elles déclenchent une nouvelle préparation sur un disque neuf et reçoivent son résultat. Un ZIP valide peut donc côtoyer une alerte sur le rapport automatique. Si un ZIP JSONL ou « Exporter les tirs » (ou le pilote) occupe l’export à l’arrêt de la séance, l’actualisation finale attend la fin de ce ZIP, puis affiche le résultat de sa propre préparation : le manifeste du ZIP en cours n’y répond jamais.

If the automatic report refresh fails when a session stops during a manual export, the “Automatic report” alert appears when the export ends or is cancelled. The ZIP status stays visible. If an earlier preparation fails, refresh requests received during that preparation or its cleanup are grouped together. They start a new preparation on a fresh disk and receive its result. A valid ZIP can therefore appear alongside an alert about the automatic report. If a JSONL or “Export shots” ZIP (or the driver) holds the export when the session stops, the final refresh waits for that ZIP to finish, then shows the result of its own preparation: the manifest of the ZIP in progress never answers it.

Pendant un bail, seules les actualisations sans options attendent leur tour. Une nouvelle préparation avec des options explicites échoue avec `EXPORT_BUSY`. Si on quitte l’écran pendant la création du ZIP JSONL ou des tirs, le pont annule la préparation et attend la fin de l’écriture en cours avant de libérer le disque temporaire. Si la remise du ZIP au navigateur a commencé, elle se termine avant le nettoyage.

During a lease, only refreshes without options are queued. A new preparation with explicit options fails with `EXPORT_BUSY`. Leaving the screen while the JSONL or shots ZIP is being built cancels preparation. The bridge waits for the current write or an ongoing browser handoff to finish before disposing of temporary storage.

Si la création du ZIP JSONL ou des tirs échoue, le pont conserve le bail pendant le nettoyage du disque temporaire, jusqu’à la limite commune de cinq secondes. La tentative suivante utilise un disque neuf. Une suppression retardée par un verrou ne peut donc pas toucher le nouveau ZIP. Si on quitte l’écran pendant la suppression d’un ancien rapport, le pont ne lance aucun autre accès OPFS ni aucune mise à jour de l’index pour ce rapport.

If creating the JSONL or shots ZIP fails, the bridge holds the lease while disposing of temporary storage, up to the shared five-second deadline. The next attempt uses a fresh disk, so a delayed deletion cannot affect the new ZIP. Leaving the screen while an old report is being removed stops further OPFS operations and index updates for that report.

Si la suppression de `bundle.zip` est en cours au retour au menu, le nettoyage du répertoire démarre sans attendre sa réponse. Une réponse tardive ne touche pas à l’index fermé. Si la libération de l’ancien disque échoue pendant un changement d’options, les appels concurrents à `release()` reçoivent la même erreur et le démontage la journalise une seule fois.

If removal of `bundle.zip` is still pending when returning to the menu, directory cleanup starts immediately. A late response leaves the closed index untouched. If disposing of the previous disk fails during an options change, concurrent `release()` calls receive the same error and unmount logs it once.

Une annulation pendant l’ouverture de l’index déclenche le nettoyage du répertoire et de la base temporaire sous le même délai de cinq secondes. Une ouverture tardive est fermée pour permettre la suppression. Si le changement d’options échoue avant que le nouveau disque soit prêt, les rafraîchissements automatiques réutilisent les options précédentes.

Cancelling while the index is opening starts directory and temporary database cleanup under the same five-second deadline. A late connection is closed so deletion can finish. If changing options fails before the new disk is ready, automatic refreshes reuse the previous options.

Lorsqu’un ZIP JSONL ou « Exporter les tirs » est remis au navigateur avec un rapport incomplet, l’alerte « ZIP JSONL / tirs » s’affiche dès sa remise, même pendant un export manuel, et reste visible après la fin, l’annulation ou l’échec de celui-ci, à côté de son propre statut. Un nouvel export manuel l’efface; un ZIP JSONL ou tirs plus récent la remplace.

When a JSONL or “Export shots” ZIP reaches the browser with an incomplete report, the “JSONL / shots ZIP” alert appears on handoff, even during a manual export, and stays visible after that export ends, is cancelled or fails, next to its own status. A new manual export clears it; a newer JSONL or shots ZIP replaces it.

Les vues sont statiques, sans `fetch(file://)`, CDN ou serveur. Les filtres sont des vues globales paginées. Les identités reposent sur session/bloc/manche, `playerId` et `shotKey`, jamais sur le nom ou `shotId` seul. Les événements capturés ne sont pas recomptés. Durées mesurées existantes seulement : médiane exacte, p95 au rang supérieur, maximum, valeurs manquantes et classement décroissant; égalités par séquence. Zeus, refus et décisions remplacées restent distincts des tirs lancés. Aucun rejeu automatique.

Views work through `file://` with static links. Global filters are paginated. Identities use session/block/round, `playerId` and full `shotKey`. Captured duplicates do not inflate counts. Existing measured decision times supply exact median, nearest-rank p95, maximum, missing values and descending ranks with sequence tie-breaking. Zeus, refusals and replaced decisions remain separate from launched shots. Replay is explicit.

```sh
node Scripts/endurance/validate-archive.mjs bundle/manifest.json
node Scripts/read-shot-archive.mjs bundle/manifest.json --shot-hash SHOT_SHA256 --output shot.json --replay
node Scripts/endurance/build-report.mjs bundle/manifest.json --output report-regenerated
```

Remplacer `SHOT_SHA256` par l’empreinte de 64 caractères affichée sur la fiche de tir. Régénérer les anciens rapports dans un dossier neuf avant de s’en servir pour choisir un tir. Le lecteur conserve le mode `--shot` par clé complète.

Replace `SHOT_SHA256` with the 64-character digest shown on the shot page. Regenerate older reports in a new directory before using them to select a shot. The reader still accepts a full key via `--shot`.

L’extraction refuse l’écrasement implicite, valide seulement les fichiers lus et réutilise le validateur TypeScript. La validation intégrale parcourt les parties. La récupération rouvre le même profil une fois après fermeture confirmée; les flux journal/captures/terrains sont comparés octet par octet même si leurs parties diffèrent. Les dernières révisions de collections et la session sont comparées séparément. Les fichiers de preuve sont revérifiés après fermeture. Seuls les échecs des vues dérivées sont non bloquants; les verdicts et codes 0/2/3/1 restent inchangés.

Extraction refuses implicit overwrites and validates the source files it actually reads through shared TypeScript rules. Full validation walks all parts. Recovery reopens the closed profile once and compares native journal/capture/terrain bytes regardless of part boundaries, plus collection revisions and session metadata. Required evidence is checked again after closure. Only derived-view failures are nonblocking; result codes remain 0/2/3/1.

Les tests courts incluent la suite Python, les tests Vitest du bundle, le test Chromium documenté plus haut et le contrôle manuel des exports actif/final/récupéré, de l’annulation, des liens hors ligne et d’un tir. Les mesures doivent séparer collecte, export, ZIP, index et récupération, tas JS, mémoire des processus et espace disque. Aucun gain de performance n’est présumé.

Short validation includes Python, bundle Vitest tests, the Chromium smoke above, active/final/recovered exports, cancellation, offline links and one-shot replay. Measure collection/export/ZIP/index/recovery separately and distinguish JavaScript heap, process memory and disk. No unmeasured performance improvement is claimed.

Mesures reproductibles / Reproducible measurements (Vite en mode endurance; source : dossier d’un bundle réel) :

```sh
npm run dev -- --mode endurance --host 127.0.0.1 --port 5179
# Dans un autre terminal / In another terminal:
ENDURANCE_BUNDLE_SOURCE=artifacts/run/bundle \
ENDURANCE_BUNDLE_DEV_URL=http://127.0.0.1:5179/ \
ENDURANCE_BUNDLE_OUTPUT=artifacts/bundle-measurements-new \
PYTHONPATH=Scripts/endurance python -m unittest discover -s Scripts/endurance/tests -p test_bundle_browser.py -v
```

Sous PowerShell, définir ces variables avec `$env:NAME='value'`. Le test mesure des préfixes de 256/512/1024 entrées avec remplissage déterministe déclaré, parties de 1 Mio et plusieurs pages de collecte; ce sont des données de test, pas de nouvelles observations de combat. Il contrôle le ZIP avec un lecteur indépendant, les liens `file://`, l’absence de requêtes réseau et l’annulation/nettoyage. `measurements.json` sépare durées, disque, pics de tas JS, mémoire navigateur RSS/privée, mémoire du pilote et tas retenu après GC. Les statuts du pilote ajoutent les durées de collecte, export natif, validation et récupération.

PowerShell uses `$env:NAME='value'`. The test uses declared synthetic padding on recorded prefixes, 256/512/1024 entries, 1 MiB parts and multiple collection pages. These are test fixtures, not new combat observations. It independently checks ZIP integrity, all offline links, absence of network requests and cancellation/cleanup. Measurements separate timing, disk, peak JavaScript heap, browser RSS/private memory, driver RSS and retained heap after GC. Driver status also records collection/native export/validation/recovery timings.

Signé / Signed : **Codex — GPT-6**.

## Scénarios personnalisés / Custom scenarios (#362)

**FR.** Le JSON d’échange et sa validation sont décrits dans le [README du dépôt](../../README.md#cartes-dendurance-personnalisées--custom-endurance-maps-362-v0140). Modifier le [croquis ASCII complet](scenarios/issue-361-rock-cliff.txt), puis convertir depuis la racine :

```sh
node Scripts/endurance/scenario.mjs convert Scripts/endurance/scenarios/issue-361-rock-cliff.txt Scripts/endurance/scenarios/issue-361-rock-cliff.json
node Scripts/endurance/scenario.mjs validate Scripts/endurance/scenarios/issue-361-rock-cliff.json
```

Légende : `.` air, `d` terre, `s` meuble, `r` roche. X vers la droite, Y vers le bas; sous la surface d’une colonne, remplir avec le même matériau jusqu’à la dernière ligne. Pour W × H caractères, x utilise `floor(x*W/800)` et Y=`floor(premièreLigneSolide*480/H)`. La fixture 80 × 480 représente 10 × 1 pixels par cellule. Pour modifier une colonne précise ou un X fractionnaire, éditer directement le JSON, puis retirer `terrainId` si le relief a changé; le validateur le recalcule. Caractère inconnu, largeur incohérente, vide, tunnel, surplomb ou matériaux superposés : échec avec ligne/colonne, sans publication d’un nouveau scénario. Un fichier de sortie antérieur reste inchangé en cas d’échec; le code de sortie fait autorité. Exemple : si la première ligne de `croquis-invalide.txt` est `{invalid}`, `node Scripts/endurance/scenario.mjs convert croquis-invalide.txt carte.json` affiche `INVALID_SCENARIO: header must be valid JSON metadata` et termine avec le code **1**; une sortie `carte.json` existante reste intacte.

La clé facultative `scenario` dans la configuration est un chemin **relatif au fichier de configuration**, ou `null`/absente pour générer. `--scenario` est prioritaire et son chemin est **relatif au répertoire d’appel**. Le prévol appelle le validateur TypeScript commun par Node/Vite et refuse le fichier ou une discordance entre départs et profils avant Chromium. L’import Playwright utilise les octets validés, attend l’aperçu et vérifie le nombre verrouillé avant de choisir les profils. Les exports initial, final et récupéré doivent conserver le scénario et les positions initiales exactes.

Configuration fournie : `Scripts/endurance/scenarios/issue-361-rock-cliff.config.json` (SIMPLE puis EXPERT). Après le build d’endurance et `npm run preview`, lancer avec l’identité exacte du build servi :

```sh
python Scripts/endurance/supervise.py --safety-seconds 480 -- --url http://127.0.0.1:4173/ --output artifacts/issue-361-custom-new --expected-build 'SHA/BUILD_TIMESTAMP' --config Scripts/endurance/scenarios/issue-361-rock-cliff.config.json --duration-ms 180000 --completed-blocks 2 --finalization-seconds 120 --safety-seconds 420
```

Pour imposer un autre fichier : ajouter `--scenario chemin/vers/carte.json`. Dans l’écran React, importer le même JSON, garder SIMPLE à l’emplacement 1 et choisir EXPERT (`v4-smart`) à l’emplacement 2. Les modes généré et personnalisé conservent les plafonds, règles d’arrêt et stocks du pilote. La fixture n’ajoute aucun incident #361.

Le test physique de la fixture reconstruite mesure MISSILE **149.5° / 57** → impact ROCK **(675.995843, 314.424137)**, sans dégâts; **127.5° / 96** → impact direct du premier tank **(126.362645, 398.885298)**, −37.212 bouclier puis −14 PV de chute (roster initial 100/40, vent 48.2, gravité 260). Le relief historique complet manque : aucun choix d’EXPERT ni correctif de #361 n’est revendiqué. Les archives restent compatibles avec `node Scripts/read-shot-archive.mjs manifest.json --shot 'CLÉ' --output shot.json --replay`.

**EN.** A sketch starting with `{invalid}` makes `node Scripts/endurance/scenario.mjs convert invalid-sketch.txt map.json` report `INVALID_SCENARIO: header must be valid JSON metadata`, exit **1**, and preserve any existing output. Use the same JSON in the React importer and driver. The optional configuration `scenario` path resolves from the configuration directory; CLI `--scenario` resolves from the calling directory and takes precedence. Null or absent keeps generated terrain. Shared TypeScript validation and roster-count checks run before the browser starts. The supplied ASCII sketch, deterministic conversion command and SIMPLE/EXPERT configuration reproduce the reference geometry. Every round/block starts with the original map and wind; current combat recovery retains damage. The initial terrain is stored once even before firing, and subsequent shots reference the terrain they actually used. Initial, final and recovered exports are checked. The measured blocked and high shots concern the reconstructed fixture only, not an exact replay of the historical map or an EXPERT solver fix.

Documentation #362 : Codex — GPT-6.


## Bourrasque par cycle / Gusts per cycle (#473, #481, #482, #517, v0.19.2)

**FR.** L’endurance générée utilise `gust-v4`. Le vent de base et le Y de référence du terrain initial sont tirés ou établis à la préparation de la manche. Le premier cycle reçoit sa bourrasque à cette même étape. La météo est renouvelée après un passage de chaque tank encore admissible, avant la prochaine visée; ce renouvellement automatique est réservé aux manches générées en `gust-v4`. Une élimination retire le tank du cycle et un réancrage de Zeus laisse la météo courante en place jusqu’à la fin de son action. Les scénarios importés gardent leur météo imposée toute la manche, sans renouvellement. Le journal de début de manche conserve la météo initiale et les captures de tir conservent la météo active au moment du tir. La bannière temporaire d’annonce de bourrasque et son blocage d’1 s s’appliquent uniquement en partie locale interactive et sont désactivés en endurance.

**EN.** Generated endurance uses `gust-v4`. Base wind and the initial terrain reference Y are established at round preparation, along with the first cycle's gust. Weather rolls again after every eligible tank has taken a turn and before the next aim; this automatic renewal only applies to generated `gust-v4` rounds. An eliminated tank drops out of the cycle, and a Zeus re-anchor keeps the current weather through the special action. Imported scenarios keep their prescribed weather for the full round, without renewal. The round-start journal stores the initial weather, and shot captures store the weather active when they fired. The temporary gust announcement banner and its 1 s input lock apply only to interactive local play and remain disabled in endurance.

**FR.** Le vent de base reste calme dans 10 % des manches et atteint au plus 145 px/s. Chaque cycle tire dans cet ordre, chaque tirage devant appartenir à [0, 1[ sous peine de refus immédiat, sans nouvel essai :

1. présence : une valeur < 0,5 donne une bourrasque; sinon la vitesse vaut 0 et le cycle s’arrête. Une absence ou une nouvelle manche efface l’historique;
2. reprise : seulement si la bourrasque précédente vaut de 5 à 274 px/s en valeur absolue, une valeur < 0,5 reprend sa vitesse signée exacte. Ce tirage n’a pas lieu après un cycle calme ni après une bourrasque de 275 à 300 px/s. Les reprises peuvent s’enchaîner;
3. tirage neuf, indépendant du vent de base : la plage selon les seuils cumulés 0,2125, 0,425, 0,6375 et 0,85, puis la force entière `min + floor(u × (max − min + 1))`, puis la direction (< 0,5 vers l’ouest, ≥ 0,5 vers l’est).

**EN.** Base wind is calm in 10% of rounds and reaches at most 145 px/s. Each cycle draws in this order; every draw must lie in [0, 1) or is rejected immediately, without a retry:

1. presence: a value below 0.5 means a gust; otherwise the speed is 0 and the cycle stops. A gap or a new round clears the history;
2. repeat: only when the previous gust is 5–274 px/s in absolute value, a value below 0.5 reuses its exact signed speed. This draw is skipped after a calm cycle and after a 275–300 px/s gust. Repeats can chain;
3. fresh draw, independent of base wind: the band through the cumulative thresholds 0.2125, 0.425, 0.6375 and 0.85, then the integer speed `min + floor(u × (max − min + 1))`, then the direction (below 0.5 west, 0.5 or above east).

| Plage / Band (px/s) | Tirage neuf / Fresh draw | Jauge / Gauge | Couleur / Color |
| ---: | ---: | ---: | --- |
| 5–74 | 21,25 % | 20 % | vert / green |
| 75–149 | 21,25 % | 40 % | jaune / yellow |
| 150–224 | 21,25 % | 60 % | jaune / yellow |
| 225–274 | 21,25 % | 80 % | rouge / red |
| 275–300 | 15 % | 100 % | rouge / red |

**FR.** La bourrasque pousse tous les projectiles dès le premier pas, à toute hauteur, après la gravité et la traînée quadratique relative au vent de base, avant la mise à jour de la position. Avec `s = (|g| − 5) / 295`, l’accélération vaut `a(t) = (110 + 10 s) × e^(−t / 0,23) + s² × (40 + 150 × (1 − e^(−t / 0,7)))` px/s² et `vx += signe(g) × a × dt`, où `t` est le temps de vol au début du pas (0 au lancement, sans plafond). Une GRENADE garde son temps de vol au rebond, les sous-munitions CLUSTER héritent de celui du parent et chaque nouveau tir repart de 0. À 0 px/s, aucune poussée n’est appliquée et `gustElapsed` reste absent. Hors domaine (vitesse non finie ou sous 5 px/s, temps de vol non fini ou négatif), le moteur et le simulateur de visée n’appliquent aucune poussée, sans propager `NaN` ni l’infini. La traînée des 180 dernières millisecondes est jaune pendant tout le vol lorsqu’une bourrasque souffle, cyan sinon, même avec du vent de base.

**EN.** The gust pushes every projectile from the first step, at any height, after gravity and quadratic drag relative to base wind, and before the position update. With `s = (|g| − 5) / 295`, the acceleration is `a(t) = (110 + 10 s) × e^(−t / 0.23) + s² × (40 + 150 × (1 − e^(−t / 0.7)))` px/s², and `vx += sign(g) × a × dt`, where `t` is the flight time at the start of the step (0 at launch, uncapped). A GRENADE keeps its flight time through bounces, CLUSTER bomblets inherit the parent's, and each new shot restarts at 0. At 0 px/s, no push applies and `gustElapsed` stays absent. Out of domain (a non-finite speed or one under 5 px/s, a non-finite or negative flight time), neither the engine nor the aiming simulator applies any push, and neither propagates `NaN` or infinity. The 180 ms trail is yellow for the whole flight while a gust blows and cyan otherwise, even with base wind.

**FR.** Le HUD et le lecteur d’écran n’annoncent que la plage : `Bourrasque EST, 75–149 px/s`, `Bourrasque CALME, 0 px/s`, puis une seule fois `Bourrasque terminée, 0 px/s` lorsqu’un cycle calme suit une bourrasque dans la même manche. La bannière locale affiche `BOURRASQUE : EST 75–149 px/s` ou `BOURRASQUE : CALME (0 px/s)`. La jauge avance par paliers de 20 % (vide au calme) et ni le texte, ni l’étiquette accessible, ni le remplissage, ni la couleur ne révèlent la valeur exacte : +75 et +149 px/s s’affichent à l’identique. L’IA, le conseiller, les prévisions et le rejeu utilisent la valeur exacte, sans tirage météo supplémentaire.

**EN.** The HUD and screen reader only announce the band: `Gust EAST, 75–149 px/s`, `Gust CALM, 0 px/s`, then `Gust ended, 0 px/s` once when a calm cycle follows a gust in the same round. The local banner shows `GUST: EAST 75–149 px/s` or `GUST: CALM (0 px/s)`. The gauge moves in 20% steps (empty when calm), and neither the text, the accessible label, the fill nor the color reveals the exact value: +75 and +149 px/s render identically. AI, the advisor, forecasts and replay use the exact value without extra weather draws.

**FR.** Avec `gust-v4`, le simulateur de visée suit les limites du moteur, même par temps calme. Un projectile qui dépasse de 60 px un bord latéral ou de 150 px le bas de la carte quitte définitivement le jeu. Avant même le premier tir, la validation vérifie la compatibilité des règles avec la météo du manifeste, de la session et du scénario imposé (`initial-scenario`). Pour les manches générées aussi, elle vérifie le contexte du journal et la météo des décisions de l’IA (environnement et état initial).

**EN.** With `gust-v4`, the aiming simulator uses the engine’s bounds even in calm air. A projectile more than 60 px beyond either side or 150 px below the map leaves play permanently. Even before the first shot, validation checks the rules against weather in the manifest, session and imposed scenario (`initial-scenario`). It also checks the journal context and the AI decision environment and initial state, including in generated rounds.

**FR.** Les archives et manifestes de bundle nouvellement écrits portent l’identifiant de règles se terminant par `/gust-v4`. Cet identifiant accepte les cinq modèles météo; `/apex-gust-v3` et les identifiants antérieurs refusent `gust-v4` et acceptent la météo structurée jusqu’à leur modèle respectif. Les captures en vol (`current`, `interrupted`, `settled`) d’une météo `gust-v4` avec bourrasque acceptent un `gustElapsed` positif ou nul sans plafond; en `gust-v4` calme (0 px/s), elles refusent tout `gustElapsed`, que le moteur n’amorce jamais. Les modèles historiques et `projectile-launched` gardent la limite de 0,5 s. Les captures historiques sans météo structurée restent lisibles. Pour `gust-v4`, une vitesse importée doit valoir 0 ou un entier de 5 à 300 px/s en valeur absolue, quel que soit le vent de base; `rollCycleWeather` refuse avant tout tirage une valeur fractionnaire, non finie ou hors domaine, ainsi que tout modèle antérieur.

**EN.** New archives and bundle manifests use the rules identifier ending in `/gust-v4`. It accepts all five weather models; `/apex-gust-v3` and earlier identifiers reject `gust-v4` and accept structured weather up to their respective model. In-flight captures (`current`, `interrupted`, `settled`) under `gust-v4` weather with a gust accept any non-negative, uncapped `gustElapsed`; under calm `gust-v4` (0 px/s), they reject any `gustElapsed`, which the engine never starts. Historical models and `projectile-launched` keep the 0.5 s limit. Historical captures without structured weather remain readable. Under `gust-v4`, an imported speed must be 0 or an integer from 5 to 300 px/s in absolute value, regardless of base wind; `rollCycleWeather` rejects a fractional, non-finite or out-of-range value, and every earlier model, before any draw.

**FR.** Historique `apex-gust-v3` (v0.17.7 à v0.19.1) : la direction était tirée indépendamment du vent de base et la vitesse absolue était la plus grande des quatre moyennes glissantes de trois valeurs parmi six échantillons uniformes. Les bornes allaient de 5 à 25 px/s au calme, de 5 à `max(5, min(25, 5 × B))` pour un vent de base absolu `0 < B < 10` et de 5 à `min(75, 5 × B)` pour `10 ≤ B ≤ 145`. À ±75 px/s, la poussée au sommet ajoutait environ ±25,9 px/s avant traînée, sur 0,5 s après une montée d’au moins 30 px. En v2, à partir de 10 px/s, les bornes étaient `0,5 × B` et `5 × B`, soit 72,5 à 725 px/s lorsque `B = 145`. La jauge conserve ses échelles par modèle (75 en v3, 725 en v2 et 290 pour les deux modèles antérieurs), ainsi que la mention « Bourrasque max. » et la force exacte arrondie.

**EN.** Historical `apex-gust-v3` (v0.17.7 to v0.19.1): direction was drawn independently of base wind, and absolute speed was the greatest of four consecutive three-sample averages across six uniform samples. Bounds were 5 to 25 px/s in calm air, 5 to `max(5, min(25, 5 × B))` for absolute base wind `0 < B < 10`, and 5 to `min(75, 5 × B)` for `10 ≤ B ≤ 145`. At ±75 px/s, the apex pulse added about ±25.9 px/s before drag over 0.5 s after a climb of at least 30 px. In v2, bounds for base wind at or above 10 px/s were `0.5 × B` and `5 × B`, or 72.5 to 725 px/s at `B = 145`. The gauge keeps each model's scale (75 in v3, 725 in v2, and 290 in both earlier models), along with the "Max gust" label and the exact rounded speed.

### Météo historique `apex-gust-v1` / Historical `apex-gust-v1` weather

**FR.** En v0.17.2, les cartes générées utilisaient `weather.model = "apex-gust-v1"`. Le journal de début de manche et les captures de tir enregistraient les valeurs signées de `baseSpeed` et `gustSpeed` en px/s, ainsi que `referenceY` en px. Le vent de base agissait par traînée quadratique. Au premier sommet, après une montée d’au moins 30 px, la bourrasque ajoutait une poussée latérale graduelle de 0,5 s. La poussée ajoutait 100 px/s avant traînée pour une bourrasque de 290 px/s. La traînée visuelle suivait les 180 dernières millisecondes du vol et devenait jaune, plus épaisse et plus opaque pendant la poussée. Le rejeu reconstruit encore cette poussée à partir de la météo et du pas de physique. Les instantanés en vol conservent la progression de l’impulsion.

**EN.** In v0.17.2, generated rounds used `weather.model = "apex-gust-v1"`. The round-start journal and shot captures recorded signed `baseSpeed` and `gustSpeed` in px/s, plus `referenceY` in px. Base wind acted through quadratic drag. At the first apex after a climb of at least 30 px, the gust applied a smooth 0.5 s lateral pulse. A gust of 290 px/s added 100 px/s before drag. The visual trail followed the last 180 ms of motion and became yellow, thicker and more opaque during the pulse. Replay still rebuilds the pulse from the recorded weather and fixed-step motion. Mid-flight snapshots preserve its progress.

**Compatibilité / Compatibility.** Les scénarios v2 acceptent `quadratic-v1`, `apex-gust-v1`, `apex-gust-v2`, `apex-gust-v3` et `gust-v4`. Pour chaque modèle, `referenceY` doit égaler le plus grand Y de `heights`. Le modèle historique `quadratic-v1` conserve la vitesse d’air `baseSpeed + gustSpeed × h²`, avec l’altitude bornée et mesurée depuis la surface initiale. Les scénarios v1 gardent le vent en px/s². Le rejeu utilise la météo capturée. En multijoueur, le protocole v10 synchronise la météo `gust-v4` par cycle. Chaque tir conserve la météo de son lancement. / Version 2 scenarios accept `quadratic-v1`, `apex-gust-v1`, `apex-gust-v2`, `apex-gust-v3`, and `gust-v4`. Each model requires `referenceY` to match the largest Y in `heights`. Historical `quadratic-v1` uses `baseSpeed + gustSpeed × h²` with clamped altitude measured from the original surface. Version 1 scenario wind is in px/s². Replay uses the captured weather. In multiplayer, protocol v10 synchronizes `gust-v4` weather for each cycle. Each shot retains the weather at launch.

Les bundles v0.17.1 peuvent toujours être validés et leurs tirs extraits et rejoués avec le vent à accélération constante. / Version 0.17.1 bundles can still be validated, and their shots can be extracted and replayed with constant-acceleration wind.

### Tirs de référence `gust-v4` / `gust-v4` reference shots

MISSILE vers la droite depuis le canon, surface plane à Y = 365, gravité 260 px/s², vent de base nul, pas de 1/120 s. Mesure au premier pas où Y ≥ 365; chaque cellule donne l’écart X arrondi par rapport au même tir sans bourrasque, contre le vent puis avec le vent. / MISSILE fired right from the barrel, flat surface at Y = 365, gravity 260 px/s², zero base wind, 1/120 s timestep. Measured at the first step with Y ≥ 365; each cell shows the rounded X offset from the same shot without a gust, headwind then tailwind.

| Angle / Puissance / Power | 5 px/s | 150 px/s | 225 px/s | 300 px/s |
| --- | ---: | ---: | ---: | ---: |
| 10° / 45 % | −9 / +9 | −12 / +12 | −16 / +16 | −22 / +21 |
| 65° / 80 % | −57 / +54 | −199 / +187 | −390 / +353 | −664 / +580 |

Sur le même plateau, un MISSILE tiré à 60° et 65 % contre une bourrasque de −300 px/s inverse sa vitesse horizontale et revient frapper directement son tireur après être sorti de sa boîte : dégâts ordinaires, aucun gain. / On the same flat ground, a MISSILE fired at 60° and 65% into a −300 px/s gust reverses its horizontal velocity and returns to hit its shooter directly after leaving its hitbox: ordinary damage and no earnings.

### Tirs de référence avec bourrasque au sommet / Apex-gust reference shots (`apex-gust-v1`)

Même banc que ci-dessous, avec des bourrasques historiques de ±290 px/s. Chaque cellule donne le déplacement horizontal signé en px et le temps de vol en secondes. / Same bench as below, using historical gusts of ±290 px/s. Each cell shows signed horizontal displacement in px and flight time in seconds.

| Angle | Puissance / Power | Calme / Calm | Bourrasque est / East gust | Bourrasque ouest / West gust | Vent est +145 / East wind | Vent est et bourrasque / East wind and gust |
| ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| 30 | 40 | 256 / 1.23 | 302 / 1.24 | 212 / 1.23 | 273 / 1.24 | 321 / 1.25 |
| 38 | 85 | 837 / 2.66 | 939 / 2.67 | 734 / 2.65 | 980 / 2.72 | 1090 / 2.73 |
| 67 | 85 | 583 / 3.83 | 736 / 3.85 | 423 / 3.82 | 738 / 3.88 | 901 / 3.89 |
| 150 | 40 | -256 / 1.23 | -212 / 1.23 | -302 / 1.24 | -226 / 1.23 | -183 / 1.23 |
| 142 | 85 | -837 / 2.66 | -734 / 2.65 | -939 / 2.67 | -671 / 2.60 | -575 / 2.59 |
| 113 | 85 | -583 / 3.83 | -423 / 3.82 | -736 / 3.85 | -375 / 3.75 | -227 / 3.73 |

À vent nul, la bourrasque historique de ±290 px/s déplace le tir court de 44 à 46 px, le tir long de 102 à 103 px et le tir en cloche de 153 à 160 px. Un tir rasant qui monte de moins de 30 px est exempt. / At zero base wind, the historical ±290 px/s gust shifts the short shot by 44–46 px, the long shot by 102–103 px and the high arc by 153–160 px. A low shot climbing less than 30 px is exempt.

### Tirs de référence historiques / Historical reference shots

Profil horizontal à Y = 365, gravité 220 px/s², pas de 1/120 s, lancement depuis le canon. Mesure au premier pas où le projectile atteint Y ≥ 365, sans limite horizontale ni collision de tank. Cellules en déplacement X signé / temps de vol, puis écart X sur le tir calme du même modèle. Un impact au-delà du plateau de 800 px représente une portée théorique.

Flat surface at Y = 365, gravity 220 px/s², 1/120 s timestep, barrel launch. The first step at Y ≥ 365 gives signed displacement / flight time and the difference from calm air under the same model. The reference flight has no horizontal boundary or tank collisions.

| Angle | Puissance / Power | Avant / Old 0 | −52 | +52 | Après / New 0 | −145 | +145 | −145 et / and −290 | +145 et / and +290 | +290 seul / only |
| ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| 30 | 40 | 231 / 1.22 | 197 / 1.22 (−34) | 266 / 1.22 (+35) | 256 / 1.23 | 226 / 1.23 (−30) | 273 / 1.24 (+17) | 225 / 1.23 (−31) | 273 / 1.24 (+17) | 257 / 1.23 (+1) |
| 38 | 85 | 766 / 2.65 | 622 / 2.65 (−144) | 911 / 2.65 (+145) | 837 / 2.66 | 671 / 2.60 (−166) | 980 / 2.72 (+143) | 612 / 2.59 (−225) | 1024 / 2.73 (+187) | 891 / 2.67 (+54) |
| 67 | 85 | 469 / 3.74 | 205 / 3.74 (−264) | 733 / 3.74 (+264) | 583 / 3.83 | 375 / 3.75 (−208) | 738 / 3.88 (+155) | 48 / 3.67 (−535) | 895 / 3.86 (+312) | 734 / 3.86 (+151) |
| 150 | 40 | −231 / 1.22 | −266 / 1.22 (−35) | −197 / 1.22 (+34) | −256 / 1.23 | −273 / 1.24 (−17) | −226 / 1.23 (+30) | −273 / 1.24 (−17) | −225 / 1.23 (+31) | −255 / 1.23 (+1) |
| 142 | 85 | −766 / 2.65 | −911 / 2.65 (−145) | −622 / 2.65 (+144) | −837 / 2.66 | −980 / 2.72 (−143) | −671 / 2.60 (+166) | −1024 / 2.73 (−187) | −612 / 2.59 (+225) | −780 / 2.65 (+57) |
| 113 | 85 | −469 / 3.74 | −733 / 3.74 (−264) | −205 / 3.74 (+264) | −583 / 3.83 | −738 / 3.88 (−155) | −375 / 3.75 (+208) | −895 / 3.86 (−312) | −48 / 3.67 (+535) | −290 / 3.75 (+293) |

**FR.** Le coefficient de 0,00055 px⁻¹ limite le gain de portée des tirs rapides en air calme. Aux extrêmes de vent de base, les tirs courts de référence dérivent de 17 à 30 px et les tirs longs de 143 à 166 px. La bourrasque seule déplace le tir court d’environ 1 px, et les tirs en cloche de 151 à 293 px. Les vents cumulés de la table représentent les extrêmes du modèle. Les réglages d’arme demeurent communs. Le banc mesure la portée balistique et le temps de vol et la validation en partie couvre leurs effets sur la visée.

**EN.** The 0.00055 px⁻¹ coefficient limits the calm-air range gain of fast shots. At the base-wind extremes, the reference short shots drift 17–30 px and long shots 143–166 px. A gust by itself shifts the short shots by approximately one pixel and the high arcs by 151–293 px. The combined winds in the table are model extremes. Weapon settings remain shared. The bench measures ballistic range and flight time, with in-game validation covering their aiming effects.
