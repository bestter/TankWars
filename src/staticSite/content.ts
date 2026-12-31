import pkg from '../../package.json' with { type: 'json' };
import en from '../locales/en.json' with { type: 'json' };
import fr from '../locales/fr.json' with { type: 'json' };
import {
  CLUSTER_SUBMUNITION_COUNT,
  THERMONUCLEAR_INSTANT_KILL_RADIUS,
} from '../game/combatConstants.ts';
import { reinforcedShieldCapacity, standardShieldCapacity } from '../game/round/shield.ts';
import { getShopPolicy } from '../game/shop/shopPolicy.ts';
import { ZEUS_ROTATIONS_WITHOUT_EARNINGS } from '../game/zeus/zeusDomain.ts';
import {
  ADVISOR_TOKEN_MAX_STOCK,
  ADVISOR_TOKEN_PRICE,
  REINFORCED_SHIELD_PRICE,
} from '../game/shop/shopTransaction.ts';
import {
  GRENADE_MAX_BOUNCES,
  ROCK_EXPLOSION_DAMAGE_MULTIPLIER,
  SOFT_TERRAIN_DESTRUCTION_MULTIPLIER,
  TERRAIN_MATERIAL,
} from '../types/terrain.ts';
import {
  ALL_WEAPON_IDS,
  DEFAULT_INVENTORY,
  DRILLER_SHAFT_DEPTH,
  MAX_BULLDOZER_PUSH,
  SHOP_WEAPON_IDS,
  WEAPON_REGISTRY,
  type WeaponId,
} from '../types/weapon.ts';
import { PLAYER_NAME_MAX_LENGTH } from '../game/playerNames.ts';
import {
  CALM_CHANCE,
  GUST_CHANCE,
  GUST_REPEAT_CHANCE,
  GUST_V4_BANDS,
  GUST_V4_MAX_REPEAT_SPEED,
  GUST_V4_MAX_SPEED,
  GUST_V4_MIN_SPEED,
  MAX_BASE_WIND_SPEED,
} from '../game/wind.ts';
import {
  officialDocUrl,
  officialHomeUrl,
  type AppLanguage,
} from '../utils/siteRoutes.ts';

import { GAME_NAME, REPO_URL } from './homeMetadata.ts';

export const GAME_VERSION = pkg.version;

const STANDARD_SHIELD = standardShieldCapacity({ maxHealth: 100, maxShield: 40 });
const REINFORCED_SHIELD_TOTAL = reinforcedShieldCapacity(STANDARD_SHIELD);
const ROCK_DAMAGE_BONUS_PERCENT = Math.round((ROCK_EXPLOSION_DAMAGE_MULTIPLIER - 1) * 100);
const CALM_CHANCE_PERCENT = Math.round(CALM_CHANCE * 100);
const GUST_CHANCE_PERCENT = Math.round(GUST_CHANCE * 100);
const GUST_REPEAT_CHANCE_PERCENT = Math.round(GUST_REPEAT_CHANCE * 100);
const GUST_BAND_STEP_PERCENT = Math.round(100 / GUST_V4_BANDS.length);
const GUST_BAND_RANGES_TEXT = GUST_V4_BANDS.map((band) => `${band.min}–${band.max}`).join(', ');
const EXAMPLE_EMOJI = '😀';
const PLAYER_NAME_MAX_EMOJI_COUNT = Math.floor(PLAYER_NAME_MAX_LENGTH / EXAMPLE_EMOJI.length);
const PLAYER_NAME_OVER_EMOJI_COUNT = PLAYER_NAME_MAX_EMOJI_COUNT + 1;

interface GuideStep {
  readonly name: string;
  readonly text: string;
  readonly onlinePlayLabel?: string;
}

interface GuideSection {
  readonly title: string;
  readonly paragraphs: readonly string[];
  readonly bullets?: readonly string[];
}

interface GuidePageContent {
  readonly title: string;
  readonly description: string;
  readonly heading: string;
  readonly lead: string;
  readonly stepsHeading: string;
  readonly steps: readonly GuideStep[];
  readonly sections: readonly GuideSection[];
}

interface WeaponRowContent {
  readonly id: WeaponId;
  readonly name: string;
  readonly damage: string;
  readonly blastRadius: string;
  readonly priceAndAvailability: string;
  readonly effect: string;
}

interface EquipmentItemContent {
  readonly id: string;
  readonly name: string;
  readonly priceAndLimits: string;
  readonly effect: string;
}

interface WeaponsPageContent {
  readonly title: string;
  readonly description: string;
  readonly heading: string;
  readonly lead: string;
  readonly tableCaption: string;
  readonly columns: {
    readonly weapon: string;
    readonly damage: string;
    readonly radius: string;
    readonly shop: string;
    readonly effect: string;
  };
  readonly weapons: readonly WeaponRowContent[];
  readonly equipmentHeading: string;
  readonly equipment: readonly EquipmentItemContent[];
  readonly rulesNote: string;
}

export const FAQ_ENTRY_IDS = [
  'free-to-play',
  'no-account',
  'online-multiplayer',
  'reserved-names',
  'dos-1990-tank-wars',
  'mobile-and-tablet',
  'install-pwa',
  'offline',
  'online-ai-and-advisor',
  'license',
  'contact',
] as const;

export type FaqEntryId = (typeof FAQ_ENTRY_IDS)[number];

export interface FaqEntry {
  readonly id: FaqEntryId;
  readonly question: string;
  readonly answer: string;
}

interface FaqEntryCopy {
  readonly question: string;
  readonly answer: string;
}

interface FaqPageContent {
  readonly title: string;
  readonly description: string;
  readonly heading: string;
  readonly lead: string;
  readonly entries: readonly FaqEntry[];
}

function formatWeaponPriceLabel(id: WeaponId, lang: AppLanguage): string {
  if (!SHOP_WEAPON_IDS.includes(id)) {
    return lang === 'fr'
      ? 'Illimité (hors boutique)'
      : 'Unlimited (not sold in shop)';
  }
  const weapon = WEAPON_REGISTRY[id];
  const policy = getShopPolicy(id);
  const priceText = lang === 'fr' ? `${weapon.price} $` : `$${weapon.price}`;
  const starter = DEFAULT_INVENTORY[id];
  const stockCap = Number.isFinite(policy.maxStock)
    ? (lang === 'fr' ? `, max ${policy.maxStock} en stock` : `, max ${policy.maxStock} in stock`)
    : '';
  const starterNote = starter
    ? (lang === 'fr' ? `, ${starter} au départ` : `, ${starter} at start`)
    : '';
  const perVisit = lang === 'fr'
    ? `${policy.maxPurchasesPerVisit}/visite`
    : `${policy.maxPurchasesPerVisit}/visit`;
  return `${priceText} (${perVisit}${stockCap}${starterNote})`;
}

function buildWeaponEffect(id: WeaponId, lang: AppLanguage): string {
  const desc = lang === 'fr' ? fr.weapons.desc[id] : en.weapons.desc[id];
  switch (id) {
    case 'MISSILE':
      return lang === 'fr'
        ? `${desc}. Munition illimitée toujours disponible.`
        : `${desc}. Unlimited ammunition always available.`;
    case 'GRENADE': {
      // The contact that triggers detonation does not reverse the grenade's velocity.
      const maxRebounds = GRENADE_MAX_BOUNCES - 1;
      return lang === 'fr'
        ? `${desc} (jusqu’à ${maxRebounds} rebonds sur ${TERRAIN_MATERIAL.DIRT}/${TERRAIN_MATERIAL.ROCK}).`
        : `${desc} (up to ${maxRebounds} bounces on ${TERRAIN_MATERIAL.DIRT}/${TERRAIN_MATERIAL.ROCK}).`;
    }
    case 'CLUSTER':
      return lang === 'fr'
        ? `${desc} — se divise en ${CLUSTER_SUBMUNITION_COUNT} sous-munitions.`
        : `${desc} — splits into ${CLUSTER_SUBMUNITION_COUNT} sub-munitions.`;
    case 'DRILLER':
      return lang === 'fr'
        ? `${desc} — creuse un puits orienté de ${DRILLER_SHAFT_DEPTH} px dans ${TERRAIN_MATERIAL.DIRT}/${TERRAIN_MATERIAL.SOFT}; arrêté par ${TERRAIN_MATERIAL.ROCK}.`
        : `${desc} — carves a ${DRILLER_SHAFT_DEPTH} px oriented shaft through ${TERRAIN_MATERIAL.DIRT}/${TERRAIN_MATERIAL.SOFT}; blocked by ${TERRAIN_MATERIAL.ROCK}.`;
    case 'BULLET':
      return lang === 'fr'
        ? `${desc}. Sur la roche, le jeu applique le bonus de terrain avant de tripler les dégâts.`
        : `${desc}. On rock, the game applies the terrain bonus before tripling the damage.`;
    case 'BULLDOZER':
      return lang === 'fr'
        ? `${desc} (poussée jusqu’à ${MAX_BULLDOZER_PUSH} px, 0 dégât d’explosion).`
        : `${desc} (pushes up to ${MAX_BULLDOZER_PUSH} px, 0 blast damage).`;
    case 'NUKE':
      return lang === 'fr'
        ? `${desc}. Élimination instantanée sur impact direct; creuse ${TERRAIN_MATERIAL.ROCK}.`
        : `${desc}. Instant kill on direct hit; carves ${TERRAIN_MATERIAL.ROCK}.`;
    case 'THERMONUCLEAR':
      return lang === 'fr'
        ? `${desc}. Élimination instantanée dans un rayon de ${THERMONUCLEAR_INSTANT_KILL_RADIUS} px; creuse ${TERRAIN_MATERIAL.ROCK}.`
        : `${desc}. Instant kill within ${THERMONUCLEAR_INSTANT_KILL_RADIUS} px; carves ${TERRAIN_MATERIAL.ROCK}.`;
  }
}

export function getGuideContent(lang: AppLanguage): GuidePageContent {
  if (lang === 'fr') {
    return {
      title: `Guide du joueur | ${GAME_NAME}`,
      description: 'Apprenez à jouer à TankWars : parties locales ou en ligne sur invitation, visée clavier/souris/tactile, vent, bourrasques, matériaux, IA, conseiller et Éclair de Zeus.',
      heading: 'Guide du joueur TankWars',
      lead: 'Tout ce qu’il faut pour lancer une partie, maîtriser le terrain destructible et utiliser l’IA, le conseiller de tir et l’Éclair de Zeus.',
      stepsHeading: 'Comment jouer étape par étape',
      steps: [
        {
          name: 'Choisir un mode et configurer les joueurs',
          text: 'Pour jouer sur un même appareil, configurez 2 à 4 joueurs dans le menu principal (humains ou IA Simple, OK, Sniper ou Expert). Pour créer une salle privée et partager les liens d’invitation, choisissez le jeu en ligne dans le menu du site officiel.',
          onlinePlayLabel: 'Jouer en ligne sur le site officiel',
        },
        {
          name: 'Viser, régler la puissance et choisir une arme',
          text: 'Ajustez l’angle de la tourelle avec les flèches gauche et droite, la puissance avec haut et bas, et changez d’arme avec A, E ou les boutons de l’interface; sur écran tactile, utilisez les commandes à l’écran pour l’angle, la puissance et l’arme.',
        },
        {
          name: 'Compenser le vent et les bourrasques',
          text: 'En local comme en ligne, le vent de base reste fixe toute la manche tandis qu’une bourrasque active par cycle dévie chaque projectile dès le départ et à toute hauteur (même sur un tir rasant), avec seulement sa direction et sa plage de force annoncées à la bannière, jamais sa vitesse exacte. Avant de tirer, lisez ensemble le vent de base et la bourrasque après la brève annonce de changement de cycle, corrigez dès la sortie du canon et évitez les tirs trop hauts face à une bourrasque forte ou extrême.',
        },
        {
          name: 'Tirer et exploiter les trois matériaux du terrain',
          text: `Appuyez sur Espace, cliquez sur le champ de bataille ou touchez Tirer! pour lancer l’obus sur le terrain composé de ${TERRAIN_MATERIAL.DIRT}, ${TERRAIN_MATERIAL.ROCK} et ${TERRAIN_MATERIAL.SOFT}.`,
        },
        {
          name: 'Consulter le conseiller de tir (local et en ligne)',
          text: `À votre tour en mode local ou en ligne, vous pouvez verrouiller une cible et demander un calcul au conseiller selon l’objectif ${fr.advisor_profit} ou ${fr.advisor_survival} pour régler l’arme, l’angle et la puissance sans tirer automatiquement.`,
        },
        {
          name: 'Passer par la boutique et surveiller l’Éclair de Zeus',
          text: 'Entre les manches, achetez des munitions, un bouclier renforcé ou des jetons de conseiller avec vos gains, et évitez les séries de tirs sans gains qui invoquent l’Éclair de Zeus pour débloquer l’impasse.',
        },
      ],
      sections: [
        {
          title: 'Commandes : clavier, souris et tactile',
          paragraphs: [
            'Chaque manche se joue au tour par tour jusqu’au dernier survivant. Aucun compte n’est nécessaire et les commandes fonctionnent autant au clavier qu’à la souris ou sur écran tactile.',
          ],
          bullets: [
            'Clavier : flèches ← et → pour l’angle (0° à 180°), ↑ et ↓ pour la puissance (0 à 100), A et E pour changer d’arme, Espace pour tirer.',
            'Souris : cliquez sur un bouton d’arme dans le bandeau du haut pour l’équiper, verrouillez une cible sous le terrain pour le conseiller, et cliquez sur le champ de bataille pour tirer.',
            'Tactile : maintenez les boutons de visée ou de puissance sous le champ de bataille pour continuer le réglage. Appuyez une fois pour changer d’arme ou tirer.',
          ],
        },
        {
          title: 'Modes de jeu : local et en ligne sur invitation',
          paragraphs: [
            'En local, jouez en solo contre l’IA ou partagez un même appareil entre 2 et 4 joueurs. Vous pouvez activer le conseiller gratuit (actif par défaut en local) ou le mode armes gratuites qui complète les munitions à chaque manche et saute la boutique.',
            'En ligne, l’hôte crée une salle de 2 à 4 emplacements, nomme son siège et les IA, et partage un lien d’invitation secret par joueur humain. Chaque siège reçoit un nom unique réservé pour la durée de la salle. L’hôte choisit le conseiller gratuit ou payant et le mode d’armes; une fois tous les humains connectés, la partie démarre automatiquement avec validation serveur.',
          ],
        },
        {
          title: 'Vent de base et bourrasques',
          paragraphs: [
            `En local comme en ligne, chaque manche combine un vent de base fixe (calme ${CALM_CHANCE_PERCENT} % du temps, jusqu’à ${MAX_BASE_WIND_SPEED} px/s) et une bourrasque par cycle (modèle gust-v4) qui dévie tout projectile dès le départ du tir et à toute hauteur, y compris sur un tir rasant.`,
            `Une même bourrasque s’applique à tous les tanks survivants durant un tour complet. Au cycle suivant, elle a ${GUST_CHANCE_PERCENT} % de chances de souffler (avec ${GUST_REPEAT_CHANCE_PERCENT} % de chances de reprendre la vitesse exacte précédente jusqu’à ${GUST_V4_MAX_REPEAT_SPEED} px/s), indépendamment du vent de base : une bourrasque peut donc souffler même lorsque le vent de base est calme.`,
          ],
          bullets: [
            `Plages affichées (${GUST_V4_BANDS.length} plages de ${GUST_V4_MIN_SPEED} à ${GUST_V4_MAX_SPEED} px/s) : la bannière annonce uniquement la direction, une jauge à ${GUST_V4_BANDS.length} paliers de ${GUST_BAND_STEP_PERCENT} % et la plage de force (${GUST_BAND_RANGES_TEXT} px/s); la vitesse exacte reste masquée au joueur.`,
            'Annonce et verrou de cycle : une bannière temporaire reste visible jusqu’à 3,5 s au début de chaque cycle (elle disparaît plus tôt dès que le jeu accepte le lancement du premier tir, avant l’impact) et verrouille localement les commandes ainsi que le conseiller pendant 1 s, même lorsque la bourrasque passe au calme ou reprend le cycle précédent.',
            'Repères en vol et prudence tactique : en bourrasque active, le sillage du projectile reste jaune sur tout le vol, contre cyan au calme. Lisez ensemble le vent de base fixe et la bourrasque avant de tirer : une bourrasque extrême de face peut ramener un tir en cloche sur son propre tireur, qui subit les dégâts normaux sans recevoir aucun gain d’auto-dégât.',
          ],
        },
        {
          title: 'Matériaux du terrain : DIRT, ROCK et SOFT',
          paragraphs: [
            `La carte générée à chaque manche combine trois matériaux aux effets physiques distincts :`,
          ],
          bullets: [
            `${TERRAIN_MATERIAL.DIRT} (terre) : creusement parabolique normal avec lissage des bords et rebonds standards pour la Grenade.`,
            `${TERRAIN_MATERIAL.ROCK} (roche) : bloque les explosions et le creusement des armes conventionnelles, augmente les dégâts de souffle de ${ROCK_DAMAGE_BONUS_PERCENT} % et fait rebondir la Grenade environ deux fois plus haut. Seules NUKE (Mini-Nuke) et THERMONUCLEAR (Bombe thermonucléaire) peuvent creuser ${TERRAIN_MATERIAL.ROCK}.`,
            `${TERRAIN_MATERIAL.SOFT} (sable meuble) : cratères élargis jusqu’à ${SOFT_TERRAIN_DESTRUCTION_MULTIPLIER}× avec éboulis en aval; la Grenade s’y enfonce et explose immédiatement au contact.`,
          ],
        },
        {
          title: 'Profils IA, Conseiller de tir et Éclair de Zeus',
          paragraphs: [
            `Les quatre profils d’IA — ${fr.ai_name_simple}, ${fr.ai_name_ok}, ${fr.ai_name_sniper} et ${fr.ai_name_expert} — sont disponibles autant en local que dans les salles en ligne. ${fr.ai_name_simple} suit une courbe progressive, ${fr.ai_name_ok} tient compte du vent et du relief, ${fr.ai_name_sniper} recherche des coups directs ou de forage précis, et ${fr.ai_name_expert} évalue les menaces mortelles et le profit net.`,
            `Le conseiller de tir est offert en local et en ligne : choisissez l’objectif ${fr.advisor_profit} pour maximiser le gain net immédiat ou ${fr.advisor_survival} pour neutraliser une menace prioritaire. En mode conseiller payant, chaque joueur commence avec un jeton par siège et peut en acheter d’autres à la boutique pour ${ADVISOR_TOKEN_PRICE} $.`,
            `Lorsque plusieurs tirs consécutifs n’apportent aucun gain (${ZEUS_ROTATIONS_WITHOUT_EARNINGS} tirs par joueur vivant), Zeus désigne un survivant (en priorisant les IA encore en vie) et frappe un adversaire avec l’Éclair de Zeus jusqu’à ce que la manche se conclue.`,
          ],
        },
      ],
    };
  }

  return {
    title: `Player Guide | ${GAME_NAME}`,
    description: 'Learn how to play Bestter\'s TankWars: local and invitation-only online modes, keyboard/mouse/touch controls, wind, gusts, terrain materials, AI profiles, Shot Advisor, and Zeus Lightning.',
    heading: 'TankWars Player Guide',
    lead: 'Everything you need to start a match, read wind and destructible terrain, and use the AI profiles, Shot Advisor, and Zeus Lightning.',
    stepsHeading: 'How to play step by step',
    steps: [
      {
        name: 'Choose a mode and configure players',
        text: 'To play on one device, set up 2 to 4 human or AI players (Simple, OK, Sniper, or Expert) in the main menu. To create a private room and share invitation links, choose online multiplayer from the menu on the official site.',
        onlinePlayLabel: 'Play online on the official site',
      },
      {
        name: 'Aim, adjust power, and select a weapon',
        text: 'Use the left and right arrow keys to change turret angle, up and down arrows for power, and A or E (or the HUD buttons) to switch weapons; touch devices show on-screen controls for angle, power, and weapon switching.',
      },
      {
        name: 'Read base wind and gusts',
        text: 'In both local and online matches, base wind stays fixed for the round while an active per-cycle gust pushes every shot from launch at any height (including flat, low shots), with the banner showing only its direction and strength band—never the exact speed. Before firing, read base wind and the cycle gust together after the brief cycle-change announcement, compensate right out of the barrel, and avoid high-arc shots into a strong or extreme headwind gust.',
      },
      {
        name: 'Fire across three terrain materials',
        text: `Press Space, click the battlefield, or tap Fire! to launch your shell across ${TERRAIN_MATERIAL.DIRT}, ${TERRAIN_MATERIAL.ROCK}, and ${TERRAIN_MATERIAL.SOFT} terrain.`,
      },
      {
        name: 'Use the Shot Advisor (local and online)',
        text: `On your turn in either local or online play, optionally lock an opponent and run the Shot Advisor with ${en.advisor_profit} or ${en.advisor_survival} to set weapon, angle, and power without firing automatically.`,
      },
      {
        name: 'Visit the shop and watch for Zeus Lightning',
        text: 'Between rounds, spend earnings on weapons, a Reinforced Shield, or Advisor Tokens, and break stalemates before consecutive zero-earning shots trigger Zeus Lightning.',
      },
    ],
    sections: [
      {
        title: 'Controls: keyboard, mouse, and touch',
        paragraphs: [
          'Every round is last-man-standing turn-based artillery combat. No account is needed. On a computer without a touchscreen, use the arrow keys to adjust angle and power.',
        ],
        bullets: [
          'Keyboard: ← / → adjust turret angle (0°–180°), ↑ / ↓ adjust firing power (0–100), A / E switch weapons, and Space fires.',
          'Mouse: click weapon buttons in the top HUD to equip a weapon, lock a target below the canvas for the Shot Advisor, and click the battlefield to fire.',
          'Touch screen: press and hold the aim or power buttons below the battlefield to keep adjusting. Tap once to switch weapons or fire.',
        ],
      },
      {
        title: 'Local play vs. invitation-only online rooms',
        paragraphs: [
          'In local mode, play solo against AI or share a single device with 2 to 4 players. You can toggle Easy mode (free advisor, enabled by default locally) or Free weapons mode to replenish ammo every round and skip the shop.',
          'Online, a host creates a 2–4 slot room, names their seat and any AI slots, and shares one private invitation URL per human seat. Each seat receives a unique name reserved for the lifetime of the room. The host configures free or paid advice and weapon mode; once every human joins, the match starts with authoritative server turn and shop validation.',
        ],
      },
      {
        title: 'Base wind and gusts',
        paragraphs: [
          `In both local and online play, each round combines a fixed base wind (calm ${CALM_CHANCE_PERCENT}% of the time, up to ${MAX_BASE_WIND_SPEED} px/s) with a per-cycle gust (gust-v4 model) that pushes every shell from launch at any height, including flat, low shots.`,
          `The same gust applies to every surviving tank for a full turn cycle. On the next cycle, a gust has a ${GUST_CHANCE_PERCENT}% chance to blow (with a ${GUST_REPEAT_CHANCE_PERCENT}% chance for a consecutive gust to reuse the previous cycle’s exact speed up to ${GUST_V4_MAX_REPEAT_SPEED} px/s), independently of base wind—so a gust can blow even when base wind is calm.`,
        ],
        bullets: [
          `Displayed strength bands (${GUST_V4_BANDS.length} bands from ${GUST_V4_MIN_SPEED} to ${GUST_V4_MAX_SPEED} px/s): the banner reveals only the direction, a ${GUST_V4_BANDS.length}-step gauge in ${GUST_BAND_STEP_PERCENT}% increments, and the strength band (${GUST_BAND_RANGES_TEXT} px/s); the exact speed stays hidden from players.`,
          'Cycle banner and input lock: a temporary banner stays visible for up to 3.5 s at the start of each cycle (disappearing earlier as soon as the game accepts the launch of the first shot, before impact) and locally locks firing controls and the Shot Advisor for 1 s, even when air turns calm or the previous gust repeats.',
          'Flight trail and tactical caution: during an active gust, the projectile trail stays yellow for the entire flight instead of cyan in calm air. Read base wind and the gust together before firing—an extreme headwind gust can push a high-arc shot back onto its own shooter, dealing normal damage with zero self-damage earnings.',
        ],
      },
      {
        title: 'Terrain materials: DIRT, ROCK, and SOFT',
        paragraphs: [
          'Each generated map mixes three destructible materials with distinct physics:',
        ],
        bullets: [
          `${TERRAIN_MATERIAL.DIRT}: standard earth with parabolic craters, rim smoothing, and standard grenade bounces.`,
          `${TERRAIN_MATERIAL.ROCK}: blocks conventional blasts and digging via column occlusion, amplifies splash damage by +${ROCK_DAMAGE_BONUS_PERCENT}%, and bounces grenades roughly twice as high. Only Baby Nuke (NUKE) and Thermonuclear Bomb (THERMONUCLEAR) can carve ${TERRAIN_MATERIAL.ROCK}.`,
          `${TERRAIN_MATERIAL.SOFT}: loose sand that expands craters up to ${SOFT_TERRAIN_DESTRUCTION_MULTIPLIER}× with slumping shoulders; grenades bury and detonate immediately on contact.`,
        ],
      },
      {
        title: 'AI profiles, Shot Advisor, and Zeus Lightning',
        paragraphs: [
          `All four AI profiles — ${en.ai_name_simple}, ${en.ai_name_ok}, ${en.ai_name_sniper}, and ${en.ai_name_expert} — run in both local matches and online rooms. ${en.ai_name_simple} uses round-based curves, ${en.ai_name_ok} reads wind and terrain relief, ${en.ai_name_sniper} seeks direct or drilling hits, and ${en.ai_name_expert} evaluates lethal threats and net profit.`,
          `The Shot Advisor is available in both local and online play: pick ${en.advisor_profit} to maximize immediate net profit or ${en.advisor_survival} to neutralize an incoming lethal threat. In paid advisor mode, each human starts with one token per seat and can buy more in the shop for $${ADVISOR_TOKEN_PRICE}.`,
          `If consecutive human or AI shots earn nothing (${ZEUS_ROTATIONS_WITHOUT_EARNINGS} shots per living player), Zeus appoints an eligible survivor (preferring living AIs first) and vaporizes one opponent per Zeus turn until the stalemate ends.`,
        ],
      },
    ],
  };
}

export function getWeaponsContent(lang: AppLanguage): WeaponsPageContent {
  const weapons: WeaponRowContent[] = ALL_WEAPON_IDS.map((id) => {
    const w = WEAPON_REGISTRY[id];
    const localizedName = lang === 'fr' ? fr.weapons[id] : en.weapons[id];
    return {
      id,
      name: localizedName,
      damage: id === 'BULLET' ? `${w.damage} (${w.damage * 3} direct)` : String(w.damage),
      blastRadius: `${w.blastRadius} px`,
      priceAndAvailability: formatWeaponPriceLabel(id, lang),
      effect: buildWeaponEffect(id, lang),
    };
  });

  if (lang === 'fr') {
    return {
      title: `Armes et boutique | ${GAME_NAME}`,
      description: 'Catalogue complet et tableau comparatif des 8 armes de TankWars, du bouclier renforcé et des jetons de conseiller : dégâts, rayons, prix et limites de stock.',
      heading: 'Armes et équipement de TankWars',
      lead: `Chaque char commence la partie avec 100 PV et un bouclier standard de ${STANDARD_SHIELD} points; aux manches suivantes, il repart avec 100 PV et au moins ${STANDARD_SHIELD} points de bouclier — jusqu’à ${REINFORCED_SHIELD_TOTAL} points après achat d’un bouclier renforcé, ou en conservant son solde s’il a survécu avec plus de ${STANDARD_SHIELD} points. Voici les huit armes et les équipements offerts à la boutique.`,
      tableCaption: 'Tableau comparatif des huit armes de TankWars',
      columns: {
        weapon: 'Arme',
        damage: 'Dégâts de base',
        radius: 'Rayon',
        shop: 'Prix et disponibilité',
        effect: 'Effet et règles',
      },
      weapons,
      equipmentHeading: 'Équipement et conseiller en boutique',
      equipment: [
        {
          id: 'REINFORCED_SHIELD',
          name: fr.shop_shield_name,
          priceAndLimits: `${REINFORCED_SHIELD_PRICE} $ (max 1 par visite, actif à la manche suivante)`,
          effect: `${fr.shop_shield_description} Porte le bouclier de ${STANDARD_SHIELD} à ${REINFORCED_SHIELD_TOTAL} points; un survivant qui termine une manche au-dessus de ${STANDARD_SHIELD} points conserve ce solde à la manche suivante.`,
        },
        {
          id: 'ADVISOR_TOKEN',
          name: fr.shop_advisor_token_name,
          priceAndLimits: `${ADVISOR_TOKEN_PRICE} $ par jeton (max ${ADVISOR_TOKEN_MAX_STOCK} en stock, mode conseiller payant uniquement)`,
          effect: `1 jeton est consommé par consultation réussie du conseiller de tir. Les consultations annulées, expirées ou sans résultat sont remboursées; seule l’annulation des jetons achetés durant la visite courante est permise.`,
        },
      ],
      rulesNote: `Remarque : ${fr.weapons.MISSILE} est toujours illimité et ne s’achète pas à la boutique (malgré sa valeur de référence ${WEAPON_REGISTRY.MISSILE.price} $ dans le registre interne). Chaque achat ordinaire en boutique ajoute exactement 1 munition.`,
    };
  }

  return {
    title: `Weapons & Shop | ${GAME_NAME}`,
    description: 'Complete TankWars catalogue and comparison table of all 8 weapons, Reinforced Shield, and Advisor Tokens: damage, blast radius, prices, and stock limits.',
    heading: 'TankWars Weapons & Equipment',
    lead: `Every tank starts a match with 100 HP and a ${STANDARD_SHIELD}-point standard shield; on subsequent rounds, tanks start with 100 HP and at least ${STANDARD_SHIELD} shield points—up to ${REINFORCED_SHIELD_TOTAL} points after buying a Reinforced Shield, or keeping their remaining balance if they survived with more than ${STANDARD_SHIELD} points. Compare all eight weapons and between-round shop items below.`,
    tableCaption: 'Comparison table of the eight TankWars weapons',
    columns: {
      weapon: 'Weapon',
      damage: 'Base damage',
      radius: 'Blast radius',
      shop: 'Price & availability',
      effect: 'Effect & rules',
    },
    weapons,
    equipmentHeading: 'Shop equipment & advisor tokens',
    equipment: [
      {
        id: 'REINFORCED_SHIELD',
        name: en.shop_shield_name,
        priceAndLimits: `$${REINFORCED_SHIELD_PRICE} (max 1 per visit, activates next round)`,
        effect: `${en.shop_shield_description} Raises shield capacity from ${STANDARD_SHIELD} to ${REINFORCED_SHIELD_TOTAL} points; a survivor finishing a round above ${STANDARD_SHIELD} points carries that remaining shield into the next round.`,
      },
      {
        id: 'ADVISOR_TOKEN',
        name: en.shop_advisor_token_name,
        priceAndLimits: `$${ADVISOR_TOKEN_PRICE} per token (max ${ADVISOR_TOKEN_MAX_STOCK} in stock, paid advisor mode only)`,
        effect: 'Spends 1 token per successful Shot Advisor consultation. Canceled, expired, or empty calculations are refunded; only tokens bought during the current shop visit can be canceled.',
      },
    ],
    rulesNote: `Note: ${en.weapons.MISSILE} is unlimited and excluded from the shop (despite its internal registry price of $${WEAPON_REGISTRY.MISSILE.price}). Every ordinary shop purchase grants 1 round of ammunition.`,
  };
}

const FAQ_ENTRIES_BY_ID: Readonly<Record<AppLanguage, Readonly<Record<FaqEntryId, FaqEntryCopy>>>> = {
  fr: {
    'free-to-play': {
      question: 'Bestter\'s TankWars est-il gratuit?',
      answer: 'Oui, Bestter\'s TankWars est entièrement gratuit, sans publicité ni achat en argent réel. Le jeu complet et ses modes solo, local et en ligne sont accessibles sans frais.',
    },
    'no-account': {
      question: 'Faut-il créer un compte pour jouer?',
      answer: 'Non, aucun compte ni inscription n’est requis. Choisissez simplement les joueurs et lancez une partie locale ou créez une salle en ligne sur invitation.',
    },
    'online-multiplayer': {
      question: 'Comment fonctionne le mode multijoueur en ligne?',
      answer: 'Le mode en ligne fonctionne par salles privées sur invitation pour 2 à 4 emplacements (humains ou IA). L’hôte génère des liens secrets à partager; la partie démarre dès que tous les participants humains ont rejoint.',
    },
    'reserved-names': {
      question: 'Comment fonctionne la réservation des noms par siège en ligne?',
      answer: `À la création de la salle, l’hôte nomme son siège et ceux des IA, puis chaque invité choisit son nom à sa première entrée (de 1 à ${PLAYER_NAME_MAX_LENGTH} unités UTF-16 après retrait des espaces extérieurs, unique dans toute la salle sans égard à la casse; par exemple, ${PLAYER_NAME_MAX_EMOJI_COUNT} émojis ${EXAMPLE_EMOJI} respectent la limite, tandis que ${PLAYER_NAME_OVER_EMOJI_COUNT} la dépassent). Une fois accepté, ce nom reste réservé pour ce siège jusqu’à la fin de la salle, même en cas de déconnexion ou de rechargement avant le départ ou en cours de partie : rouvrir le même lien d’invitation retrouve le nom réservé, affiché en lecture seule pour confirmation ou rétabli automatiquement. À la première entrée, si le formulaire sait déjà que le nom saisi est pris, il affiche une erreur, conserve le nom saisi et bloque l’envoi : l’invité doit alors modifier son nom lui-même. Si la salle détecte plutôt le doublon après l’envoi — par exemple lorsque deux invités choisissent le même nom presque en même temps — elle le refuse sans faire perdre l’invitation et revient au formulaire avec un nom libre modifiable (ex. Nom-1), que l’invité peut confirmer ou modifier. Cette réservation est strictement temporaire, attachée au lien d’invitation secret du siège pour la seule salle en cours, et ne crée ni compte permanent ni profil global.`,
    },
    'dos-1990-tank-wars': {
      question: 'Est-ce le même jeu que Tank Wars (1990) sous MS-DOS?',
      answer: 'Non, Bestter\'s TankWars est un jeu Web moderne créé par Martin Labelle, distinct du Tank Wars MS-DOS de Kenneth Morse (1990). Comme lui et comme Scorched Earth, il s’inspire du combat d’artillerie au tour par tour avec terrain destructible et boutique entre les manches.',
    },
    'mobile-and-tablet': {
      question: 'Peut-on jouer sur mobile ou tablette?',
      answer: 'Oui, le jeu fonctionne sur téléphone et tablette en mode portrait ou paysage dès 320 px de large. Des boutons tactiles apparaissent sous le champ de bataille pour régler l’angle, la puissance, l’arme et tirer.',
    },
    'install-pwa': {
      question: 'Peut-on installer TankWars comme application (PWA)?',
      answer: 'Oui, le site officiel tankwars-game.com peut être installé comme application Web progressive (PWA) sur les navigateurs compatibles. L’icône et le manifeste permettent de le lancer comme une application autonome.',
    },
    offline: {
      question: 'Le jeu fonctionne-t-il hors ligne?',
      answer: 'Oui, lorsque les ressources nécessaires sont en cache. Sur tankwars-game.com, ouvrez le jeu avec une connexion. Avant de vous déconnecter, laissez chaque profil d’IA que vous voulez utiliser jouer un tour en partie locale. Pour jouer avec SIMPLE, faites aussi jouer un tour au profil OK pendant que vous êtes en ligne. OK charge le module de visée que SIMPLE peut sauter si son premier tir est une gaffe. Pour utiliser le conseiller de tir hors ligne, demandez aussi une suggestion pendant que vous êtes en ligne afin de mettre en cache son module de calcul. Le site tente de mettre en cache le guide, le catalogue d’armes et la FAQ en français et en anglais. Vous pouvez lire hors ligne toute version en cache, même si vous ne l’avez jamais ouverte. Les pages absentes du cache, les salles en ligne et le formulaire de contact nécessitent une connexion.',
    },
    'online-ai-and-advisor': {
      question: 'Les profils IA et le conseiller de tir fonctionnent-ils aussi en ligne?',
      answer: 'Oui, les salles en ligne utilisent les quatre mêmes profils d’IA (Simple, OK, Sniper et Expert) et offrent le conseiller de tir en mode gratuit ou payant par jetons.',
    },
    license: {
      question: 'Sous quelle licence le code source est-il publié?',
      answer: `Bestter's TankWars est un logiciel libre publié sous licence MIT sur GitHub (${REPO_URL}).`,
    },
    contact: {
      question: 'Comment contacter l’équipe de TankWars?',
      answer: `Vous pouvez écrire à l’équipe depuis le bouton « ${fr.contact_title} » du menu principal sur ${officialHomeUrl('fr')}. Le formulaire envoie votre message sans exposer de compte ni nécessiter d’inscription.`,
    },
  },
  en: {
    'free-to-play': {
      question: "Is Bestter's TankWars free to play?",
      answer: "Yes, Bestter's TankWars is completely free to play with no ads or real-money purchases. Solo, local hotseat, and online invitation modes are all included at no cost.",
    },
    'no-account': {
      question: 'Do I need an account to play?',
      answer: 'No, no account or sign-up is required. Configure your players and start a local match immediately, or create a private online room by invitation.',
    },
    'online-multiplayer': {
      question: 'How does online multiplayer work?',
      answer: 'Online multiplayer uses private invitation-only rooms for 2 to 4 human or AI slots. The host creates a room and shares secret invitation URLs with each human player.',
    },
    'reserved-names': {
      question: 'How do reserved seat names work in online rooms?',
      answer: `When creating a room, the host names their own seat and any AI seats, and each guest chooses a name on first entry (1 to ${PLAYER_NAME_MAX_LENGTH} UTF-16 code units after trimming outer spaces, unique across the room regardless of case; for example, ${PLAYER_NAME_MAX_EMOJI_COUNT} ${EXAMPLE_EMOJI} emojis fit within the limit, while ${PLAYER_NAME_OVER_EMOJI_COUNT} exceed it). Once accepted, that name stays reserved for that seat until the room ends, across disconnects and reloads both before launch and mid-match: reopening the same invitation link brings back the reserved name, shown read-only for confirmation or restored automatically. On first entry, if the join form already knows the entered name is taken, it displays an error, keeps the entered name, and blocks submission: the guest must then edit their name themselves. If the room instead detects the duplicate after submission—for example when two guests choose the same name nearly at the same time—it refuses it without losing the invitation and returns to the form with an editable free name (for example Name-1) that the guest can confirm or edit. This reservation is strictly temporary, attached to the seat’s secret invitation link for that room only, and creates no permanent account or global profile.`,
    },
    'dos-1990-tank-wars': {
      question: 'Is this the 1990 MS-DOS game Tank Wars?',
      answer: "No, Bestter's TankWars is a modern web game created by Martin Labelle, distinct from Kenneth Morse's 1990 MS-DOS game Tank Wars. Like classic Scorched Earth-style artillery games, it features turn-based ballistic combat, destructible terrain, and a between-round weapon shop.",
    },
    'mobile-and-tablet': {
      question: 'Can I play on mobile or tablet?',
      answer: 'Yes, TankWars plays on mobile phones and tablets in both portrait and landscape down to 320 px wide. Touch controls appear below the battlefield for adjusting angle, power, weapon selection, and firing.',
    },
    'install-pwa': {
      question: 'Can I install TankWars as a PWA?',
      answer: 'Yes, the official site at tankwars-game.com can be installed as a Progressive Web App (PWA) on supported desktop and mobile browsers.',
    },
    offline: {
      question: 'Does TankWars work offline?',
      answer: 'Yes, once the required resources are cached. On tankwars-game.com, open the game while connected. Before disconnecting, let each AI profile you plan to use take a turn in a local match. To play with SIMPLE, also let the OK profile take a turn while online. OK loads the aiming module that SIMPLE can skip if its first shot is a blunder. To use the Shot Advisor offline, also request one shot suggestion while online so its calculation worker is cached. The site tries to cache the guide, weapons catalog, and FAQ in English and French. You can read any cached version offline, even if you’ve never opened it. Uncached pages, online rooms, and the contact form require a connection.',
    },
    'online-ai-and-advisor': {
      question: 'Are AI profiles and the Shot Advisor available online too?',
      answer: 'Yes, online rooms run the same Simple, OK, Sniper, and Expert AI profiles and support the Shot Advisor in either free or paid-token mode.',
    },
    license: {
      question: 'What license covers TankWars?',
      answer: `Bestter's TankWars is open source under the MIT License on GitHub (${REPO_URL}).`,
    },
    contact: {
      question: 'How can I contact the TankWars team?',
      answer: `You can reach the team via the "${en.contact_title}" button on the main menu at ${officialHomeUrl('en')}. No account is needed to send a message.`,
    },
  },
};

export function getFaqContent(lang: AppLanguage): FaqPageContent {
  const entriesById = FAQ_ENTRIES_BY_ID[lang];
  const entries: FaqEntry[] = FAQ_ENTRY_IDS.map((id) => ({
    id,
    question: entriesById[id].question,
    answer: entriesById[id].answer,
  }));

  if (lang === 'fr') {
    return {
      title: `Foire aux questions (FAQ) | ${GAME_NAME}`,
      description: 'Réponses directes sur Bestter\'s TankWars : gratuité, sans compte, salles sur invitation et noms réservés, différence avec Tank Wars (1990), mobile, PWA, hors ligne, licence MIT et contact.',
      heading: 'Foire aux questions — TankWars',
      lead: 'Réponses rapides aux questions les plus fréquentes sur Bestter\'s TankWars.',
      entries,
    };
  }

  return {
    title: `Frequently Asked Questions (FAQ) | ${GAME_NAME}`,
    description: 'Direct answers about Bestter\'s TankWars: free play, no account, invitation-only rooms and reserved seat names, distinction from 1990 DOS Tank Wars, mobile, PWA, offline play, MIT license, and contact.',
    heading: 'TankWars FAQ',
    lead: 'Quick answers to common questions about Bestter\'s TankWars.',
    entries,
  };
}

function buildBreadcrumbList(
  lang: AppLanguage,
  pageName: string,
  pageUrl: string,
): Record<string, unknown> {
  return {
    '@type': 'BreadcrumbList',
    itemListElement: [
      {
        '@type': 'ListItem',
        position: 1,
        name: lang === 'fr' ? 'Accueil' : 'Home',
        item: officialHomeUrl(lang),
      },
      {
        '@type': 'ListItem',
        position: 2,
        name: pageName,
        item: pageUrl,
      },
    ],
  };
}

export function buildGuideStructuredData(lang: AppLanguage): Record<string, unknown> {
  const guide = getGuideContent(lang);
  const url = officialDocUrl('guide', lang);
  return {
    '@context': 'https://schema.org',
    '@graph': [
      {
        '@type': 'HowTo',
        '@id': `${url}#howto`,
        url,
        name: guide.heading,
        description: guide.description,
        inLanguage: lang,
        step: guide.steps.map((step, index) => ({
          '@type': 'HowToStep',
          position: index + 1,
          name: step.name,
          text: step.text,
        })),
      },
      buildBreadcrumbList(lang, lang === 'fr' ? fr.doc_nav_guide : en.doc_nav_guide, url),
    ],
  };
}

export function buildWeaponsStructuredData(lang: AppLanguage): Record<string, unknown> {
  const content = getWeaponsContent(lang);
  const url = officialDocUrl('weapons', lang);
  const items = [
    ...content.weapons.map((weapon) => ({
      name: weapon.name,
      description: `${weapon.effect} (${content.columns.damage}: ${weapon.damage}; ${content.columns.radius}: ${weapon.blastRadius}; ${weapon.priceAndAvailability})`,
    })),
    ...content.equipment.map((item) => ({
      name: item.name,
      description: `${item.effect} (${item.priceAndLimits})`,
    })),
  ];

  return {
    '@context': 'https://schema.org',
    '@graph': [
      {
        '@type': 'ItemList',
        '@id': `${url}#weapons`,
        url,
        name: content.heading,
        description: content.description,
        inLanguage: lang,
        numberOfItems: items.length,
        itemListElement: items.map((item, index) => ({
          '@type': 'ListItem',
          position: index + 1,
          name: item.name,
          description: item.description,
        })),
      },
      buildBreadcrumbList(lang, lang === 'fr' ? fr.doc_nav_weapons : en.doc_nav_weapons, url),
    ],
  };
}

export function buildFaqStructuredData(lang: AppLanguage): Record<string, unknown> {
  const faq = getFaqContent(lang);
  const url = officialDocUrl('faq', lang);
  return {
    '@context': 'https://schema.org',
    '@graph': [
      {
        '@type': 'FAQPage',
        '@id': `${url}#faq`,
        url,
        name: faq.heading,
        description: faq.description,
        inLanguage: lang,
        mainEntity: faq.entries.map((entry) => ({
          '@type': 'Question',
          name: entry.question,
          acceptedAnswer: {
            '@type': 'Answer',
            text: entry.answer,
          },
        })),
      },
      buildBreadcrumbList(lang, lang === 'fr' ? fr.doc_nav_faq : en.doc_nav_faq, url),
    ],
  };
}
