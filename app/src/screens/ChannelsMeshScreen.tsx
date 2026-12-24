import { StyleSheet, Text, View } from "react-native";
import { ScreenChrome } from "../components/ScreenChrome";
import { ScreenTitle } from "../components/ui";
import { useI18n } from "../i18n";
import { fonts } from "../theme/typography";

export function ChannelsMeshScreen() {
  const { t } = useI18n();

  return (
    <ScreenChrome logoScale={0.77} embedInTabShell>
      <ScreenTitle>{t("chat.channelsTitle")}</ScreenTitle>
      <View style={styles.card}>
        <View style={styles.statusRow}>
          <View style={styles.statusDot} />
          <Text style={styles.statusText} numberOfLines={1}>
            {t("chat.transportMeshInactive")}
          </Text>
        </View>
        <Text style={styles.title}>{t("chat.channelsComingSoonTitle")}</Text>
        <Text style={styles.body}>{t("chat.channelsComingSoonBody")}</Text>
      </View>
    </ScreenChrome>
  );
}

const styles = StyleSheet.create({
  card: {
    marginTop: 24,
    backgroundColor: "#141414",
    borderColor: "#333333",
    borderWidth: 1,
    borderRadius: 12,
    padding: 16,
  },
  statusRow: {
    flexDirection: "row",
    alignItems: "center",
    marginBottom: 14,
  },
  statusDot: {
    width: 7,
    height: 7,
    borderRadius: 4,
    backgroundColor: "#666666",
    marginRight: 7,
  },
  statusText: {
    fontFamily: fonts.regular,
    fontSize: 12,
    color: "#666666",
    flexShrink: 1,
  },
  title: {
    fontFamily: "JetBrainsMono_700Bold",
    fontSize: 16,
    color: "#fff",
    marginBottom: 8,
  },
  body: {
    fontFamily: "JetBrainsMono_400Regular",
    fontSize: 13,
    color: "#aaa",
    lineHeight: 20,
  },
});
