import { useId } from "react";
import { useTranslation } from "react-i18next";
import { CombatWaitSpinner } from "../CombatWaitSpinner";
import { isAdvisorDepleted, type AdvisorView } from "./AdvisorController";
import type { AdvisorObjective } from "../../game/entities/ai/expertPolicy";
import type { AdvisorResult } from "../../game/entities/ai/advisorProtocol";

export interface ShotAdvisorPanelProps {
  view: AdvisorView;
  disabled?: boolean;
  request(): void;
  setObjective(objective: AdvisorObjective): void;
}

function AdvisorResultDetails({
  result,
  names,
}: {
  readonly result: AdvisorResult;
  readonly names?: Readonly<Record<string, string>>;
}) {
  const { t } = useTranslation();
  const name = (id: string) => names?.[id] ?? id;
  return (
    <>
      <p>
        {t("advisor_command", {
          weapon: t(`weapons.${result.command.weaponId}`),
          angle: result.command.angle,
          power: result.command.power,
          targets: result.targetIds.map(name).join(", "),
          objective: t(result.objective === "SURVIE" ? "advisor_survival" : "advisor_profit"),
        })}
      </p>
      <p>{t("advisor_economy", { gain: result.gain, cost: result.cost, profit: result.profit })}</p>
      {result.shooterDestroyed && <p className="shot-advisor-danger">{t("advisor_shooter_destroyed")}</p>}
      <ul>
        {result.consequences.map((row) => (
          <li key={row.playerId}>
            {t("advisor_losses", { name: name(row.playerId), health: row.health, shield: row.shield })}
            {row.destroyed && ` — ${t("advisor_destroyed")}`}
          </li>
        ))}
      </ul>
      <p>{t("advisor_prediction")}</p>
    </>
  );
}

function AdvisorStatusContent({ view }: { readonly view: AdvisorView }) {
  const { t } = useTranslation();
  return (
    <div role="status" aria-live="polite">
      {view.status === "calculating" && <CombatWaitSpinner label={t("advisor_calculating")} />}
      {view.status === "empty" && t("advisor_empty")}
      {view.status === "expired" && t("advisor_expired")}
      {view.result && <AdvisorResultDetails result={view.result} names={view.names} />}
    </div>
  );
}

export function ShotAdvisorPanel({
  view,
  disabled = false,
  request,
  setObjective,
}: ShotAdvisorPanelProps) {
  const { t } = useTranslation();
  const objectiveId = useId();
  const noTokensId = useId();
  if (!view.playerId) return null;
  const isFree = view.freeAdvisor ?? false;
  const tokens = view.tokens ?? 0;
  const isCalculating = view.status === "calculating";
  const isDepleted = isAdvisorDepleted(view, view.playerId, tokens);
  return (
    <section className="shot-advisor" aria-label={t("advisor_title")} onKeyDown={(event) => event.stopPropagation()}>
      <div className="shot-advisor-actions">
        <label className="shot-advisor-objective" htmlFor={objectiveId}>
          {t("advisor_objective")}{" "}
          <select
            id={objectiveId}
            value={view.objective}
            disabled={disabled || isDepleted}
            onChange={(event) => setObjective(event.target.value === "SURVIE" ? "SURVIE" : "OPTIMISER_PROFIT")}
          >
            <option value="OPTIMISER_PROFIT">{t("advisor_profit")}</option>
            <option value="SURVIE">{t("advisor_survival")}</option>
          </select>
        </label>
        <button
          type="button"
          onClick={request}
          disabled={disabled || isCalculating || isDepleted || view.settling}
          aria-describedby={isDepleted ? noTokensId : undefined}
        >
          {t("advisor_title")}
        </button>
        <span className="shot-advisor-tokens">
          {isFree ? t("advisor_tokens_unlimited") : t("advisor_tokens", { count: tokens })}
        </span>
      </div>
      {isDepleted && <p id={noTokensId} className="shot-advisor-depleted">{t("advisor_no_tokens")}</p>}
      <AdvisorStatusContent view={view} />
      {view.status === "error" && <p role="alert">{t("advisor_error")}</p>}
    </section>
  );
}
