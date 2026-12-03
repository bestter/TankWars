import type { ExpertDecisionTrace } from "./expertPlanner";

/** Keep the explanation ahead of detailed forecast arrays and rosters in browser exports. */
export function summarizeExpertDecision(trace: ExpertDecisionTrace | undefined) {
  const transition = trace?.lethalTransition;
  const analysis = transition?.analysis;
  return {
    ...(trace?.lockedTargetId ? { lockedTargetId: trace.lockedTargetId } : {}),
    phase: trace?.phase,
    transitionReason: trace?.transitionReason,
    selectionReason: trace?.selectionReason,
    candidateCount: trace?.candidateCount,
    selectedThreatId: trace?.selectedThreatId,
    survivalRoll: trace?.survivalRoll,
    threats: trace?.threats,
    targets: trace?.targets,
    advisorFallback: trace?.advisorFallback,
    lethalTransition: transition && {
      reason: transition.reason,
      ...(transition.winningPass ? { winningPass: transition.winningPass } : {}),
      initialTargetId: transition.initialTargetId,
      finalTargetId: transition.finalTargetId,
      ...(transition.initialWeaponId ? { initialWeaponId: transition.initialWeaponId } : {}),
      ...(transition.finalWeaponId ? { finalWeaponId: transition.finalWeaponId } : {}),
      ...(transition.initialCommand
        ? { initialCommand: { angle: transition.initialCommand.angle, power: transition.initialCommand.power } }
        : {}),
      ...(transition.finalCommand
        ? { finalCommand: { angle: transition.finalCommand.angle, power: transition.finalCommand.power } }
        : {}),
      analysis: analysis && {
        status: analysis.status,
        reason: analysis.reason,
        initial: analysis.initial?.status ?? null,
        after: analysis.after?.status ?? null,
        reply: analysis.reply?.status ?? null,
        ...(analysis.singleExistingThreatId ? { singleExistingThreatId: analysis.singleExistingThreatId } : {}),
        ...(analysis.riskyVictimIds && analysis.riskyVictimIds.length > 0
          ? { riskyVictimIds: [...analysis.riskyVictimIds] }
          : {}),
      },
      alternatives: transition.alternatives.map((value) => ({
        targetId: value.targetId,
        ...(value.weaponId ? { weaponId: value.weaponId } : {}),
        ...(value.pass ? { pass: value.pass } : {}),
        accepted: value.accepted,
        status: value.analysis.status,
        reason: value.analysis.reason,
      })),
    },
  };
}
