import { useNavigation, useRoute } from "@react-navigation/native";
import type { RouteProp } from "@react-navigation/native";
import { useState } from "react";
import { StyleSheet, Text, View } from "react-native";
import { ScreenChrome } from "../components/ScreenChrome";
import { Button, ScreenTitle, TextField } from "../components/ui";
import { getNetworkConfig } from "../config/network";
import { padSatsForDepixSwap } from "../fiat/depixAssets";
import { useFiatMode } from "../fiat/FiatModeProvider";
import { useI18n } from "../i18n";
import { meshLockLatch } from "../mesh/meshLockLatch";
import { getMeshRuntimeSnapshot } from "../mesh/meshRuntime";
import type { RootNav, RootStackParamList } from "../navigation/types";
import { fonts } from "../theme/typography";
import { Alert } from "../ui/basicAlert";
import { tryRequestArkadeLnReceive } from "../lightning/arkadeLnSwap";
import { useWallet } from "../wallet/WalletProvider";
import { evaluateMeshPayGate } from "./meshPayEligibility";
import { buildMeshPayRequest } from "./meshPayEnvelope";
import { sendMeshDmText } from "./meshDmSend";
import { updateMeshDmMessage } from "../mesh/meshDmStore";
import { notifyMeshDm } from "../mesh/meshDmRuntime";

export function MeshDmAmountScreen() {
  const navigation = useNavigation<RootNav>();
  const route = useRoute<RouteProp<RootStackParamList, "MeshDmAmount">>();
  const { t } = useI18n();
  const { fiatMode } = useFiatMode();
  const { arkAddress, rotateReceiveAddress, wallet, selectedWallet } = useWallet();
  const [satsText, setSatsText] = useState("");
  const [busy, setBusy] = useState(false);
  const peerIdHex = route.params.peerIdHex;

  async function onRequest() {
    if (!meshLockLatch.isUnlocked()) {
      Alert.alert(t("chat.meshDmLocked"));
      return;
    }
    const sats = Math.floor(Number(satsText));
    if (!(sats > 0)) return;
    setBusy(true);
    try {
      const snap = getMeshRuntimeSnapshot();
      const peer = snap.peers.find((row) => row.peerIdHex.toLowerCase() === peerIdHex.toLowerCase());
      const gate = await evaluateMeshPayGate(peerIdHex, peer?.npubHex ?? null);
      if (!gate.eligible) {
        Alert.alert(t("chat.payBasicOnly"));
        return;
      }
      const network = getNetworkConfig();
      const asset = fiatMode ? (network.id === "mutinynet" ? "usdt" : "depix") : "btc";
      const amountSats = fiatMode ? padSatsForDepixSwap(sats, network.id) : sats;
      let preferred = arkAddress;
      if (!preferred) {
        try {
          preferred = await rotateReceiveAddress();
        } catch {
          preferred = null;
        }
      }
      let lightningInvoice: string | undefined;
      if (!fiatMode && wallet && selectedWallet?.id) {
        const minted = await tryRequestArkadeLnReceive({
          wallet,
          networkId: network.id,
          walletId: selectedWallet.id,
          amountSats,
        });
        if (minted?.bolt11) lightningInvoice = minted.bolt11;
      }
      const built = buildMeshPayRequest({
        amountSats,
        asset,
        preferredReceive: preferred,
        lightningInvoice,
      });
      const sent = await sendMeshDmText(peerIdHex, built.wire, "pay", peer?.npubHex ?? null);
      if (!sent.ok) {
        Alert.alert(sent.message);
        return;
      }
      await updateMeshDmMessage(`${peerIdHex.toLowerCase()}:${sent.messageId}`, {
        kind: "pay",
        request_id: built.envelope.requestId,
        amount_sats: built.envelope.amountSats,
        asset: built.envelope.asset,
        pay_to_json: built.envelope.preferredReceive
          ? JSON.stringify({
              ...built.envelope.preferredReceive,
              ...(built.envelope.lightningInvoice
                ? { lightningInvoice: built.envelope.lightningInvoice }
                : {}),
            })
          : built.envelope.lightningInvoice
            ? JSON.stringify({ kind: "bolt11", value: built.envelope.lightningInvoice })
            : null,
      });
      notifyMeshDm();
      navigation.goBack();
    } finally {
      setBusy(false);
    }
  }

  return (
    <ScreenChrome>
      <ScreenTitle>{t("chat.meshDmRequest")}</ScreenTitle>
      <View style={styles.card}>
        <Text style={styles.label}>{t("chat.meshDmAmountLabel")}</Text>
        <TextField value={satsText} onChangeText={setSatsText} keyboardType="number-pad" />
        <Button onPress={() => void onRequest()} busy={busy} disabled={!satsText.trim()}>
          {t("chat.meshDmRequest")}
        </Button>
      </View>
    </ScreenChrome>
  );
}

const styles = StyleSheet.create({
  card: {
    marginTop: 16,
    backgroundColor: "#141414",
    borderColor: "#333333",
    borderWidth: 1,
    borderRadius: 12,
    padding: 16,
    gap: 12,
  },
  label: {
    color: "#f5f5f5",
    fontFamily: fonts.bold,
    fontSize: 15,
  },
});
