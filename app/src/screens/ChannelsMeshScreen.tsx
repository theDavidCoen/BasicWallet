import { StyleSheet, Text } from "react-native";
import { ScreenChrome } from "../components/ScreenChrome";
import { EmptyStateCard, ScreenTitle } from "../components/ui";
import { useI18n } from "../i18n";

export function ChannelsMeshScreen() {
  const { t } = useI18n();

  return (
    <ScreenChrome logoScale={0.77} embedInTabShell>
      <ScreenTitle>{t("chat.channelsTitle")}</ScreenTitle>
      <EmptyStateCard variant="muted" style={styles.empty}>
        <Text style={styles.title}>{t("chat.channelsComingSoonTitle")}</Text>
        <Text style={styles.body}>{t("chat.channelsComingSoonBody")}</Text>
      </EmptyStateCard>
    </ScreenChrome>
  );
}

const styles = StyleSheet.create({
  empty: { marginTop: 24 },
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