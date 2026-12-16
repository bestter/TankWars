import { Trans, useTranslation } from "react-i18next";
import type { ShopClientSessionState } from "./gameCanvasReducer";
import type { Player } from "../types/player";
import type { ShopItemId } from "../game/shop/shopTransaction";
import { WeaponShop } from "./WeaponShop";
import { getAccessibleTankTextColor } from "./accessibleColor";

interface GameShopOverlayProps {
  readonly gameMode: "local" | "online" | undefined;
  readonly freeAdvisor?: boolean;
  readonly advisorWallet?: { tokens: number; purchasedThisVisit: number };
  readonly shopPlayers: Player[];
  readonly currentShopIndex: number;
  readonly shopDisplayPlayer: Player | null;
  readonly isLocalShopTurn: boolean;
  readonly localShopDone: boolean;
  readonly shopSession: ShopClientSessionState;
  readonly onBuySell: (item: ShopItemId, delta: 1 | -1) => void;
  readonly onReady: () => void;
}

type ShopViewProps = Omit<GameShopOverlayProps, "gameMode">;

function WaitingForOpponent({
  shopPlayers,
  currentShopIndex,
  localShopDone,
}: Pick<
  ShopViewProps,
  "shopPlayers" | "currentShopIndex" | "localShopDone"
>) {
  const { t } = useTranslation();
  return (
    <div className="retro-ai-overlay">
      {localShopDone
        ? t("shop_waiting_others")
        : t("shop_waiting_opponent", {
            name: shopPlayers[currentShopIndex]?.name ?? "",
          })}
    </div>
  );
}

function OnlineShopView(props: ShopViewProps) {
  const { t } = useTranslation();
  const {
    shopPlayers,
    shopDisplayPlayer,
    isLocalShopTurn,
    shopSession,
    onBuySell,
    onReady,
  } = props;

  if (!shopSession.authoritativeReceived) {
    return <div className="retro-ai-overlay">{t("shop_waiting_state")}</div>;
  }

  if (!isLocalShopTurn || !shopDisplayPlayer) {
    return <WaitingForOpponent {...props} />;
  }

  const shoppers = shopPlayers.filter((player) => player.isHuman);
  return (
    <WeaponShop
      player={props.advisorWallet ? { ...shopDisplayPlayer, advisorTokens: props.advisorWallet.tokens } : shopDisplayPlayer}
      shopIndex={Math.max(
        0,
        shoppers.findIndex((player) => player.id === shopDisplayPlayer.id),
      )}
      totalShoppers={shoppers.length}
      onBuySell={onBuySell}
      onReady={onReady}
      purchaseCounters={{ ...shopSession.counters[shopDisplayPlayer.id], ADVISOR_TOKEN: props.advisorWallet?.purchasedThisVisit ?? 0 }}
      showAdvisorTokens={!props.freeAdvisor && !!props.advisorWallet}
      controlsDisabled={shopSession.pendingIntent !== null}
      denial={shopSession.denial}
    />
  );
}

function LocalShopView(props: ShopViewProps) {
  const {
    freeAdvisor = false,
    shopPlayers,
    currentShopIndex,
    isLocalShopTurn,
    shopSession,
    onBuySell,
    onReady,
  } = props;
  const currentPlayer = shopPlayers[currentShopIndex];

  if (currentPlayer?.isHuman) {
    if (!isLocalShopTurn) {
      return <WaitingForOpponent {...props} />;
    }
    return (
      <WeaponShop
        player={currentPlayer}
        shopIndex={currentShopIndex}
        totalShoppers={shopPlayers.length}
        onBuySell={onBuySell}
        onReady={onReady}
        purchaseCounters={shopSession.counters[currentPlayer.id]}
        controlsDisabled={shopSession.pendingIntent !== null}
        denial={shopSession.denial}
        showAdvisorTokens={!freeAdvisor}
      />
    );
  }

  return (
    <div className="retro-ai-overlay">
      <Trans
        i18nKey="ai_shopping_status"
        values={{ name: currentPlayer?.name ?? "" }}
        components={{
          strong: (
            <strong style={{ color: currentPlayer ? getAccessibleTankTextColor(currentPlayer.tank.color) : "#fff" }} />
          ),
        }}
      />
    </div>
  );
}

export function GameShopOverlay(props: GameShopOverlayProps) {
  if (props.gameMode === "online") {
    return <OnlineShopView {...props} />;
  }
  return <LocalShopView {...props} />;
}
