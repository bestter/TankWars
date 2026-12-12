import { useId, type MouseEventHandler } from "react";
import { useTranslation } from "react-i18next";
import { version } from "../../package.json";
import type { Color } from "../types/game";
import type { PlayerConfig } from "./MainMenu";
import { GameLogo } from "./GameLogo";
import { PlayerConfigList } from "./PlayerConfigList";
import type { PlayerController } from "./playerControllerUi";
import { docPathForLanguage, resolveAppLanguage } from "../utils/siteRoutes";

interface MainMenuViewProps {
  onEndurance?: () => void;
  onContact?: () => void;
  numPlayers: 2 | 3 | 4;
  playerConfigs: readonly PlayerConfig[];
  colorPool: readonly Color[];
  nameErrorIds: ReadonlySet<string>;
  emptyNameErrorIds: ReadonlySet<string>;
  nameConflictSourceIds: ReadonlySet<string>;
  freeWeapons: boolean;
  onFreeWeaponsChange: (val: boolean) => void;
  freeAdvisor: boolean;
  onFreeAdvisorChange: (val: boolean) => void;
  canStart: boolean;
  onMenuClickCapture: MouseEventHandler<HTMLDivElement>;
  onNumPlayersChange: (count: 2 | 3 | 4) => void;
  onNameInputRef: (index: number, el: HTMLInputElement | null) => void;
  onNameChange: (index: number, value: string) => void;
  onNameFocus: (index: number) => void;
  onNameBlur: (index: number) => void;
  onColorSelect: (index: number, color: Color) => void;
  onControllerChange: (index: number, controller: PlayerController) => void;
  onStart: () => void;
  onPlayOnline?: () => void;
}

export function MainMenuView({
  numPlayers,
  playerConfigs,
  colorPool,
  nameErrorIds,
  emptyNameErrorIds,
  nameConflictSourceIds,
  freeWeapons,
  onFreeWeaponsChange,
  freeAdvisor,
  onFreeAdvisorChange,
  canStart,
  onMenuClickCapture,
  onNumPlayersChange,
  onNameInputRef,
  onNameChange,
  onNameFocus,
  onNameBlur,
  onColorSelect,
  onControllerChange,
  onStart,
  onPlayOnline,
  onEndurance,
  onContact,
}: MainMenuViewProps) {
  const { t, i18n } = useTranslation();
  const currentLang = resolveAppLanguage(i18n?.resolvedLanguage ?? i18n?.language);
  const baseUrl = import.meta.env.BASE_URL;
  const numPlayersLabelId = useId();
  const freeWeaponsId = useId();
  const freeWeaponsDescId = useId();
  const freeAdvisorId = useId();
  const freeAdvisorDescId = useId();
  const freeAdvisorChecked = freeWeapons || freeAdvisor;

  return (
    <div className="retro-menu-container" onClickCapture={onMenuClickCapture}>
      <div className="retro-menu-frame">
        <div className="retro-menu-inner">
          <GameLogo />
          <p className="retro-subtitle" style={{ whiteSpace: "pre-line" }}>
            {t("retro_subtitle")}
          </p>

          <h2 className="retro-section">{t("battle_configuration")}</h2>
          <div className="retro-num-row" role="group" aria-labelledby={numPlayersLabelId}>
            <span id={numPlayersLabelId} style={{ color: "#AAAAAA", fontSize: 12 }}>
              {t("num_players")}
            </span>
            {[2, 3, 4].map((count) => (
              <button
                key={count}
                type="button"
                aria-pressed={count === numPlayers}
                className={`retro-num-btn ${count === numPlayers ? "active" : ""}`}
                onClick={() => onNumPlayersChange(count as 2 | 3 | 4)}
              >
                {count}
              </button>
            ))}
          </div>

          <div style={{ marginBottom: 6 }}>
            <PlayerConfigList
              playerConfigs={playerConfigs}
              colorPool={colorPool}
              nameErrorIds={nameErrorIds}
              emptyNameErrorIds={emptyNameErrorIds}
              nameConflictSourceIds={nameConflictSourceIds}
              onNameInputRef={onNameInputRef}
              onNameChange={onNameChange}
              onNameFocus={onNameFocus}
              onNameBlur={onNameBlur}
              onColorSelect={onColorSelect}
              onControllerChange={onControllerChange}
            />
          </div>

          <div className="retro-color-picker-help">
            {t("color_picker_help_1")}
            <br />
            {t("color_picker_help_2")}
          </div>

          <div style={{ margin: "10px 0 14px", textAlign: "left", fontSize: 13 }}>
            <div>
              <label
                className={`retro-checkbox-label${freeWeapons ? " retro-checkbox-label--disabled" : ""}`}
                htmlFor={freeAdvisorId}
                style={freeWeapons ? undefined : { cursor: "pointer", color: "#FFFF55" }}
              >
                <input
                  id={freeAdvisorId}
                  type="checkbox"
                  checked={freeAdvisorChecked}
                  disabled={freeWeapons}
                  aria-describedby={freeAdvisorDescId}
                  onChange={(e) => onFreeAdvisorChange(e.target.checked)}
                  style={{ cursor: freeWeapons ? "not-allowed" : "pointer", accentColor: "#FFFF55" }}
                />
                <span>{t("menu_free_advisor")}</span>
              </label>
              <div id={freeAdvisorDescId} style={{ color: "#AAAAAA", fontSize: 11, marginLeft: 22, marginTop: 2 }}>
                {t("menu_free_advisor_desc")}
              </div>
            </div>
            <div style={{ marginTop: 8 }}>
              <label className="retro-checkbox-label" htmlFor={freeWeaponsId} style={{ cursor: "pointer", color: "#FFFF55" }}>
                <input
                  id={freeWeaponsId}
                  type="checkbox"
                  checked={freeWeapons}
                  aria-describedby={freeWeaponsDescId}
                  onChange={(e) => onFreeWeaponsChange(e.target.checked)}
                  style={{ cursor: "pointer", accentColor: "#FFFF55" }}
                />
                <span>{t("menu_free_weapons")}</span>
              </label>
              <div id={freeWeaponsDescId} style={{ color: "#AAAAAA", fontSize: 11, marginLeft: 22, marginTop: 2 }}>
                {t("menu_free_weapons_desc")}
              </div>
            </div>
          </div>

          <div style={{ textAlign: "center" }}>
            <button
              type="button"
              className="retro-start-btn"
              onClick={onStart}
              disabled={!canStart}
              style={{
                opacity: canStart ? 1 : 0.5,
                cursor: canStart ? "pointer" : "not-allowed",
              }}
            >
              {t("start_battle_button")}
            </button>

            {onPlayOnline && (
              <div style={{ marginTop: 10 }}>
                <button
                  type="button"
                  className="retro-online-btn"
                  onClick={onPlayOnline}
                >
                  {t("online_multiplayer_button")}
                </button>
              </div>
            )}
            {onEndurance && <div style={{ marginTop: 10 }}><button type="button" className="retro-online-btn" onClick={onEndurance}>{t("endurance_title")}</button></div>}
            {onContact && (
              <div style={{ marginTop: 10 }}>
                <button className="retro-online-btn" type="button" onClick={onContact}>
                  {t("contact_title")}
                </button>
              </div>
            )}
            <div className="retro-support">
              <a
                className="retro-online-btn retro-support-link"
                href="https://paypal.me/MartinLabelle"
                target="_blank"
                rel="noopener noreferrer"
              >
                {t("menu_support_paypal")}{' '}
                <span aria-hidden="true">↗</span>
                <span className="visually-hidden">({t("menu_opens_new_tab")})</span>
              </a>
            </div>
          </div>

          <nav className="retro-docs-nav" aria-label={t("menu_docs_nav_label")}>
            <a className="retro-docs-link" href={docPathForLanguage("guide", currentLang, baseUrl)}>
              {t("doc_nav_guide")}
            </a>
            <span aria-hidden="true" className="retro-docs-sep">·</span>
            <a className="retro-docs-link" href={docPathForLanguage("weapons", currentLang, baseUrl)}>
              {t("doc_nav_weapons")}
            </a>
            <span aria-hidden="true" className="retro-docs-sep">·</span>
            <a className="retro-docs-link" href={docPathForLanguage("faq", currentLang, baseUrl)}>
              {t("doc_nav_faq")}
            </a>
          </nav>

          <div className="retro-legal">
            {t("legal_footer")} | v{version}
          </div>
        </div>
      </div>
    </div>
  );
}
