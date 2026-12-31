import type { Player } from "../../types/player";
import { ROUND_HEIGHT, type RoundMap } from "../round/prepareRound";
import { hasSameTankSeats } from "../tankColors";
import { isGustV4Weather, isSameRoundGustV4Weather, type GustV4Weather } from "../wind";
import { isStrictOnlineMessage, ONLINE_PROTOCOL_VERSION, type ShotMessage, type StateUpdateMessage, type ZeusAppointedMessage, type ZeusStrikeMessage, type ZeusStrikeAppliedMessage, type ZeusStateMessage, type ShopFinishMessage, type FireRejectedMessage, type RoomSettings, type RoundReadyStateMessage } from "./protocol";
import { encodedCombatBytes, MAX_COMBAT_MESSAGE_BYTES } from "./combatTransport";

export type CombatEvent = ShotMessage | ZeusAppointedMessage | ZeusStrikeMessage | ZeusStrikeAppliedMessage;
type CombatControl = StateUpdateMessage | ZeusStateMessage;
export interface ActiveCombatShot extends Omit<ShotMessage, "type"> {
  shooterSettled: boolean;
  earningsApplied: boolean;
  releaseAt: number | null;
  zeusEvaluated: boolean;
  appointment: import("../zeus/zeusDomain").ZeusAppointment | null;
}
export interface FreeRoundEnd {
  roundWinnerId: string | null;
  isDraw: boolean;
  ready: RoundReadyStateMessage;
}

export interface CombatSnapshot extends RoomSettings {
  freeRoundEnd?: FreeRoundEnd;
  roundNumber: number;
  map: RoundMap;
  weather: GustV4Weather;
  weatherCycle: number;
  initialPlayers: Player[];
  players: Player[];
  economicRevision: number;
  roundEarningsByPlayer: Record<string, number>;
  currentPlayerIndex: number;
  zeus: ZeusStateMessage;
  lastFireResult?: FireRejectedMessage | null;
  completedShop?: ShopFinishMessage | null;
  activeShotId: number | null;
  activeShot: ActiveCombatShot | null;
  abandonedShotId?: number;
  authoritySlot: number | null;
  authorityEpoch: number;
  events: CombatEvent[];
}
interface CombatCatchUpHeader {
  catchUpId: string;
  roundNumber: number;
  fragmentCount: number;
  boundary: number;
}

interface CombatCatchUpBaseFragment extends CombatCatchUpHeader {
  type: "COMBAT_CATCH_UP_FRAGMENT";
  index: number;
  kind: "BASE";
  data: string;
}

interface CombatCatchUpEventsFragment extends CombatCatchUpHeader {
  type: "COMBAT_CATCH_UP_FRAGMENT";
  index: number;
  kind: "EVENTS";
  events: CombatEvent[];
  firstSequence: number;
  lastSequence: number;
}

type CombatCatchUpFragment = CombatCatchUpBaseFragment | CombatCatchUpEventsFragment;
export type CombatCatchUpMessage =
  | (CombatCatchUpHeader & { type: "COMBAT_CATCH_UP_BEGIN" })
  | (CombatCatchUpHeader & { type: "COMBAT_CATCH_UP_END" })
  | CombatCatchUpFragment;

export function isCombatEvent(value: unknown): value is CombatEvent {
  return isStrictOnlineMessage(value) && (value.type === "SHOT" || value.type === "ZEUS_APPOINTED" || value.type === "ZEUS_STRIKE" || value.type === "ZEUS_STRIKE_APPLIED");
}

export function validateZeusResult(strike: ZeusStrikeMessage | null, result: ZeusStrikeAppliedMessage): void {
  if (!strike || result.roundNumber !== strike.roundNumber || result.eventSequence !== strike.eventSequence + 1 ||
      result.afterShotId !== strike.afterShotId || result.strikeId !== strike.strikeId ||
      result.zeusId !== strike.zeusId || result.targetId !== strike.targetId) {
    throw new Error("Invalid Zeus result");
  }
}

function validateWeatherProgression(
  roundWeather: GustV4Weather,
  events: readonly (CombatEvent | CombatControl)[],
  initial?: { cycle: number; gustSpeed: number },
): { cycle: number; gustSpeed: number } {
  let cycle = initial?.cycle ?? 1;
  let gustSpeed = initial?.gustSpeed ?? roundWeather.gustSpeed;
  for (const event of events) {
    if (event.type === "ZEUS_APPOINTED" || event.type === "ZEUS_STRIKE" ||
        event.weather === undefined || event.weatherCycle === undefined) continue;
    if (!isSameRoundGustV4Weather(event.weather, roundWeather, ROUND_HEIGHT)) {
      throw new Error("Invalid combat weather");
    }
    if (event.weatherCycle < cycle) {
      throw new Error("Weather cycle regressed");
    }
    if (event.weatherCycle === cycle && event.weather.gustSpeed !== gustSpeed) {
      throw new Error("Contradictory cycle weather");
    }
    if (event.weatherCycle > cycle) {
      cycle = event.weatherCycle;
      gustSpeed = event.weather.gustSpeed;
    }
  }
  return { cycle, gustSpeed };
}

function validateSnapshot(snapshot: CombatSnapshot, roundNumber: number, boundary: number): void {
  const integer = (value: unknown): value is number => typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
  if (snapshot.roundNumber !== roundNumber || snapshot.events.length !== boundary ||
      !isStrictOnlineMessage({ type: "GAME_START", protocolVersion: ONLINE_PROTOCOL_VERSION, freeWeapons: snapshot.freeWeapons, freeAdvisor: snapshot.freeAdvisor, currentPlayerIndex: snapshot.currentPlayerIndex, players: snapshot.initialPlayers, map: snapshot.map }) ||
      !isStrictOnlineMessage(snapshot.zeus) ||
      !isStrictOnlineMessage({ type: "STATE_UPDATE", currentPlayerIndex: snapshot.currentPlayerIndex, roundEnded: false, players: snapshot.players }) ||
      !integer(snapshot.economicRevision) || !integer(snapshot.authorityEpoch) ||
      (snapshot.authoritySlot !== null && (!integer(snapshot.authoritySlot) || snapshot.authoritySlot >= snapshot.players.length)) ||
      !snapshot.roundEarningsByPlayer || Object.values(snapshot.roundEarningsByPlayer).some((v) => !integer(v))) throw new Error("Invalid combat snapshot");
  const roundWeather = snapshot.map.weather;
  if (!isGustV4Weather(roundWeather, ROUND_HEIGHT) ||
      !isSameRoundGustV4Weather(snapshot.weather, roundWeather, ROUND_HEIGHT) ||
      !integer(snapshot.weatherCycle) || snapshot.weatherCycle < 1) {
    throw new Error("Invalid combat weather");
  }
  if (snapshot.zeus.weather !== undefined &&
      (!isSameRoundGustV4Weather(snapshot.zeus.weather, roundWeather, ROUND_HEIGHT) ||
        snapshot.zeus.weatherCycle !== snapshot.weatherCycle ||
        snapshot.zeus.weather.gustSpeed !== snapshot.weather.gustSpeed)) {
    throw new Error("Invalid combat weather");
  }
  const ids = new Set(snapshot.initialPlayers.map((p) => p.id));
  if (ids.size !== snapshot.initialPlayers.length || !hasSameTankSeats(snapshot.initialPlayers, snapshot.players) ||
      Object.keys(snapshot.roundEarningsByPlayer).length !== ids.size || [...ids].some((id) => !integer(snapshot.roundEarningsByPlayer[id]))) throw new Error("Invalid combat roster");
  if (snapshot.lastFireResult && !isStrictOnlineMessage(snapshot.lastFireResult)) throw new Error("Invalid fire recovery");
  if (snapshot.completedShop && (snapshot.freeWeapons || !isStrictOnlineMessage(snapshot.completedShop) ||
      snapshot.completedShop.type !== "SHOP_FINISH" ||
      !hasSameTankSeats(snapshot.initialPlayers, snapshot.completedShop.players))) throw new Error("Invalid shop recovery");
  if (snapshot.freeRoundEnd !== undefined) validateFreeRoundEnd(snapshot);
  const active = snapshot.activeShot;
  if (active === null) {
    if (snapshot.activeShotId !== null) throw new Error("Missing active shot");
  } else if (!active || !isStrictOnlineMessage({ ...active, type: "SHOT" }) || active.shotId !== snapshot.activeShotId ||
      !isSameRoundGustV4Weather(active.weather, roundWeather, ROUND_HEIGHT) ||
      active.weatherCycle !== snapshot.weatherCycle ||
      active.weather.gustSpeed !== snapshot.weather.gustSpeed ||
      typeof active.shooterSettled !== "boolean" || typeof active.earningsApplied !== "boolean" || typeof active.zeusEvaluated !== "boolean" ||
      (active.releaseAt !== null && !integer(active.releaseAt)) ||
      !snapshot.events.some((e) => e.type === "SHOT" && e.shotId === active.shotId &&
        e.weatherCycle === active.weatherCycle && e.weather.gustSpeed === active.weather.gustSpeed)) throw new Error("Invalid active shot");
  if (snapshot.abandonedShotId !== undefined) {
    const finalEvent = snapshot.events.at(-1);
    if (active !== null || finalEvent?.type !== "SHOT" || finalEvent.shotId !== snapshot.abandonedShotId ||
        (snapshot.freeWeapons && !snapshot.freeRoundEnd?.isDraw)) {
      throw new Error("Invalid abandoned shot");
    }
  }
  validateEventOrder(snapshot.initialPlayers, ids, snapshot.events);
  const lastWeather = validateWeatherProgression(roundWeather, snapshot.events);
  if (snapshot.weatherCycle < lastWeather.cycle ||
      (snapshot.weatherCycle === lastWeather.cycle && snapshot.weather.gustSpeed !== lastWeather.gustSpeed)) {
    throw new Error("Invalid combat weather");
  }
}

function validateEventOrder(players: readonly Player[], ids: ReadonlySet<string>, events: readonly CombatEvent[], previous?: CombatEvent): void {
  let lastShotId = previous?.type === "SHOT" ? previous.shotId : previous?.afterShotId ?? 0;
  let strike = previous?.type === "ZEUS_STRIKE" ? previous : null;
  for (const event of events) {
    if (event.type === "SHOT") {
      if (strike || event.shotId <= lastShotId || players[event.slot]?.id !== event.ownerId) throw new Error("Invalid shot ordering");
      lastShotId = event.shotId;
    } else {
      if (event.afterShotId !== lastShotId) throw new Error("Invalid Zeus boundary");
      if (event.type === "ZEUS_STRIKE") {
        if (strike || !ids.has(event.zeusId) || !ids.has(event.targetId) || event.zeusId === event.targetId) throw new Error("Invalid Zeus strike");
        strike = event;
      } else if (event.type === "ZEUS_STRIKE_APPLIED") {
        validateZeusResult(strike, event);
        strike = null;
      } else if (strike || !ids.has(event.zeusId)) throw new Error("Invalid Zeus appointment");
    }
  }
}

/** Verify the entire live continuation before any of its payments can take effect. */
export function validatedCombatSuffix(
  snapshot: {
    roundNumber: number;
    map?: RoundMap;
    weather?: GustV4Weather;
    weatherCycle?: number;
    initialPlayers: readonly Player[];
    events: readonly CombatEvent[];
  },
  messages: readonly (CombatEvent | CombatControl)[],
): CombatEvent[] {
  const bySequence = new Map<number, CombatEvent>();
  const controls = new Map<number, CombatControl[]>();
  let latestSequence = snapshot.events.length;
  for (const event of messages) {
    if (event.type === "STATE_UPDATE" || event.type === "ZEUS_STATE") {
      // A control describes the turn after this event, without occupying a journal position.
      const sequence = event.eventSequence ?? latestSequence;
      if (sequence < latestSequence || event.weather === undefined) continue;
      const atSequence = controls.get(sequence) ?? [];
      atSequence.push(event);
      controls.set(sequence, atSequence);
      continue;
    }
    const previous = snapshot.events[event.eventSequence - 1] ?? bySequence.get(event.eventSequence);
    if (previous) {
      if (JSON.stringify(previous) !== JSON.stringify(event)) throw new Error("Contradictory combat event");
      continue;
    }
    latestSequence = Math.max(latestSequence, event.eventSequence);
    bySequence.set(event.eventSequence, event);
  }
  const ordered: CombatEvent[] = [];
  for (let i = 1; i <= bySequence.size; i++) {
    const event = bySequence.get(snapshot.events.length + i);
    if (!event || event.roundNumber !== snapshot.roundNumber) throw new Error("Discontinuous combat journal");
    ordered.push(event);
  }
  validateEventOrder(snapshot.initialPlayers, new Set(snapshot.initialPlayers.map(p => p.id)), ordered, snapshot.events.at(-1));
  const roundWeather = snapshot.map?.weather;
  if (isGustV4Weather(roundWeather, ROUND_HEIGHT)) {
    const prefixWeather = validateWeatherProgression(roundWeather, snapshot.events);
    let baseline = prefixWeather;
    if (snapshot.weather !== undefined || snapshot.weatherCycle !== undefined) {
      if (
        snapshot.weather === undefined ||
        snapshot.weatherCycle === undefined ||
        !isSameRoundGustV4Weather(snapshot.weather, roundWeather, ROUND_HEIGHT) ||
        !Number.isSafeInteger(snapshot.weatherCycle) ||
        snapshot.weatherCycle < prefixWeather.cycle ||
        (snapshot.weatherCycle === prefixWeather.cycle &&
          snapshot.weather.gustSpeed !== prefixWeather.gustSpeed)
      ) {
        throw new Error("Invalid combat weather");
      }
      baseline = { cycle: snapshot.weatherCycle, gustSpeed: snapshot.weather.gustSpeed };
    }
    const maxSequence = snapshot.events.length + ordered.length;
    const timeline: (CombatEvent | CombatControl)[] = [...(controls.get(snapshot.events.length) ?? [])];
    for (const event of ordered) {
      timeline.push(event, ...(controls.get(event.eventSequence) ?? []));
    }
    const extraSequences = [...controls.keys()]
      .filter((sequence) => sequence > maxSequence)
      .sort((a, b) => a - b);
    for (const sequence of extraSequences) {
      timeline.push(...(controls.get(sequence) ?? []));
    }
    validateWeatherProgression(roundWeather, timeline, baseline);
  }
  return ordered;
}

function validateFreeRoundEnd(snapshot: CombatSnapshot): void {
  const end = snapshot.freeRoundEnd;
  const ready: unknown = end?.ready;
  const humanSlots = new Set(snapshot.initialPlayers.flatMap((player, slot) => player.isHuman ? [slot] : []));
  if (!snapshot.freeWeapons || !end || snapshot.activeShot !== null ||
      snapshot.zeus.activeStrike !== null ||
      !isStrictOnlineMessage(ready) || ready.type !== "ROUND_READY_STATE" || ready.roundNumber !== snapshot.roundNumber ||
      ready.humanSlots.length !== humanSlots.size || ready.humanSlots.some((slot) => !humanSlots.has(slot)) ||
      typeof end.isDraw !== "boolean" ||
      (end.isDraw ? end.roundWinnerId !== null : !snapshot.players.some((player) => player.id === end.roundWinnerId))) {
    throw new Error("Invalid free round summary");
  }
}

/** Capture once, then fragment that immutable snapshot including its base. */
export function fragmentCombat(snapshot: CombatSnapshot, catchUpId: string): CombatCatchUpMessage[] {
  const { events, ...base } = structuredClone(snapshot);
  const header = { catchUpId, roundNumber: snapshot.roundNumber, fragmentCount: Number.MAX_SAFE_INTEGER,
    boundary: events.at(-1)?.eventSequence ?? 0 };
  const fragments: CombatCatchUpFragment[] = [];
  const push = (body: Pick<CombatCatchUpBaseFragment, "kind" | "data"> |
    Pick<CombatCatchUpEventsFragment, "kind" | "events" | "firstSequence" | "lastSequence">) => fragments.push({ ...header,
    type: "COMBAT_CATCH_UP_FRAGMENT", index: fragments.length, ...body });
  const data = JSON.stringify(base);
  // JSON string escaping can expand a UTF-16 code unit to six bytes.
  for (let offset = 0; offset < data.length; offset += 8000) push({ kind: "BASE", data: data.slice(offset, offset + 8000) });
  let batch: CombatEvent[] = [];
  const flush = () => {
    if (batch.length === 0) return;
    push({ kind: "EVENTS", events: batch, firstSequence: batch[0].eventSequence, lastSequence: batch.at(-1)!.eventSequence });
    batch = [];
  };
  for (const event of events) {
    const candidate = { ...header, type: "COMBAT_CATCH_UP_FRAGMENT", index: fragments.length,
      kind: "EVENTS", events: [...batch, event], firstSequence: batch[0]?.eventSequence ?? event.eventSequence, lastSequence: event.eventSequence };
    if (encodedCombatBytes(candidate) > MAX_COMBAT_MESSAGE_BYTES) flush();
    batch.push(event);
    if (encodedCombatBytes({ ...candidate, events: batch }) > MAX_COMBAT_MESSAGE_BYTES) throw new RangeError("Combat event exceeds transport limit");
  }
  flush();
  const finalHeader = { ...header, fragmentCount: fragments.length };
  const messages: CombatCatchUpMessage[] = [ { ...finalHeader, type: "COMBAT_CATCH_UP_BEGIN" },
    ...fragments.map((part) => ({ ...part, fragmentCount: fragments.length })),
    { ...finalHeader, type: "COMBAT_CATCH_UP_END" } ];
  if (messages.some((m) => encodedCombatBytes(m) > MAX_COMBAT_MESSAGE_BYTES)) throw new RangeError("Combat fragment exceeds transport limit");
  return messages;
}

/** Incomplete/contradictory batches never expose a partial scene. */
export class CombatCatchUpAssembler {
  private header: CombatCatchUpMessage | null = null;
  private readonly parts = new Map<number, CombatCatchUpFragment>();
  private ended = false;
  private completed = new Set<string>();

  accept(message: CombatCatchUpMessage): CombatSnapshot | null {
    if (!isStrictOnlineMessage(message)) throw new Error("Invalid combat envelope");
    if (encodedCombatBytes(message) > MAX_COMBAT_MESSAGE_BYTES) throw new Error("Combat fragment too large");
    if (this.completed.has(message.catchUpId)) return null;
    if (message.type === "COMBAT_CATCH_UP_BEGIN") {
      if (this.header?.catchUpId !== message.catchUpId) {
        if (this.header) this.completed.add(this.header.catchUpId);
        this.parts.clear(); this.ended = false; this.header = message;
      }
    }
    const h = this.header;
    if (!h || message.catchUpId !== h.catchUpId) return null;
    if (message.roundNumber !== h.roundNumber || message.fragmentCount !== h.fragmentCount || message.boundary !== h.boundary) throw new Error("Contradictory combat batch");
    if (message.type === "COMBAT_CATCH_UP_END") this.ended = true;
    if (message.type === "COMBAT_CATCH_UP_FRAGMENT") {
      const index = message.index;
      if (index === undefined || !Number.isSafeInteger(index) || index < 0 || index >= h.fragmentCount) throw new Error("Invalid combat fragment index");
      const previous = this.parts.get(index);
      if (previous && JSON.stringify(previous) !== JSON.stringify(message)) throw new Error("Contradictory combat fragment");
      this.parts.set(index, message);
    }
    if (!this.ended || this.parts.size !== h.fragmentCount) return null;
    let data = "";
    const events: CombatEvent[] = [];
    for (let index = 0; index < h.fragmentCount; index++) {
      const part = this.parts.get(index)!;
      if (part.kind === "BASE" && typeof part.data === "string" && events.length === 0) data += part.data;
      else if (part.kind === "EVENTS" && Array.isArray(part.events) && part.events.length > 0) {
        if (part.firstSequence !== part.events[0].eventSequence || part.lastSequence !== part.events.at(-1)!.eventSequence) throw new Error("Invalid combat range");
        for (const event of part.events) {
          if (!isCombatEvent(event) || event.roundNumber !== h.roundNumber || event.eventSequence !== events.length + 1) throw new Error("Discontinuous combat journal");
          events.push(event);
        }
      } else throw new Error("Invalid combat fragment");
    }
    const base: unknown = JSON.parse(data);
    if (!base || typeof base !== "object" || Array.isArray(base)) throw new Error("Invalid combat base");
    const snapshot = { ...base, events } as CombatSnapshot;
    validateSnapshot(snapshot, h.roundNumber, h.boundary);
    this.completed.add(h.catchUpId);
    this.header = null;
    return snapshot;
  }
}
