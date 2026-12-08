import { secureRandom } from "../../../utils/random";
import { applySignedCorruption, type AimCommand } from "./aimCorruption";
import { maybeGaffe, signedImpactOffset, type FallibleProfile } from "./fallibleAim";

/** A room supplies a private stream. Local play resolves its active generator at each draw. */
export class DecisionRandom {
  private readonly source?: () => number;

  constructor(source?: () => number) {
    this.source = source;
  }

  readonly next = (): number => this.source ? this.source() : secureRandom();

  gaffe(chance: number): boolean {
    return this.source ? maybeGaffe(chance, this.source) : maybeGaffe(chance);
  }

  corrupt(command: AimCommand, angleAmplitude: number, powerAmplitude: number): AimCommand {
    return this.source
      ? applySignedCorruption(command, angleAmplitude, powerAmplitude, this.source)
      : applySignedCorruption(command, angleAmplitude, powerAmplitude);
  }

  offset(attempts: number, profile: FallibleProfile, round: number | undefined): number {
    return this.source
      ? signedImpactOffset(attempts, profile, round, undefined, this.source)
      : signedImpactOffset(attempts, profile, round);
  }
}
