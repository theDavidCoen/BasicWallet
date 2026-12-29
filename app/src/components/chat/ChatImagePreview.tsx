import { Image, Modal, Pressable, StyleSheet, Text, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { useI18n } from "../../i18n";
import { colors } from "../../theme/colors";

export function ChatImagePreview({
  visible,
  uri,
  saving,
  onClose,
  onSave,
}: {
  visible: boolean;
  uri: string | null;
  saving?: boolean;
  onClose: () => void;
  onSave: () => void;
}) {
  const { t } = useI18n();
  const insets = useSafeAreaInsets();
  return (
    <Modal visible={visible} animationType="fade" onRequestClose={onClose} transparent={false}>
      <View style={styles.root}>
        <View style={[styles.bar, { paddingTop: Math.max(insets.top, 24) + 12 }]}>
          <Pressable
            onPress={onClose}
            hitSlop={12}
            style={styles.barBtn}
            accessibilityRole="button"
            accessibilityLabel={t("common.dialogClose")}
          >
            <Text style={styles.barText}>{t("common.dialogClose")}</Text>
          </Pressable>
          <Pressable
            onPress={onSave}
            disabled={saving || !uri}
            hitSlop={12}
            style={styles.barBtn}
            accessibilityRole="button"
            accessibilityLabel={t("chat.imageSave")}
          >
            <Text style={styles.barText}>{saving ? t("chat.imageSaving") : t("chat.imageSave")}</Text>
          </Pressable>
        </View>
        {uri ? (
          <Image source={{ uri }} style={styles.image} resizeMode="contain" />
        ) : (
          <View style={styles.image} />
        )}
      </View>
    </Modal>
  );
}

const styles = StyleSheet.create({
  root: {
    flex: 1,
    backgroundColor: "#000000",
  },
  bar: {
    flexDirection: "row",
    justifyContent: "space-between",
    alignItems: "center",
    paddingHorizontal: 12,
    paddingBottom: 12,
  },
  barBtn: {
    minWidth: 72,
    minHeight: 44,
    paddingHorizontal: 8,
    justifyContent: "center",
  },
  barText: {
    fontFamily: "JetBrainsMono_700Bold",
    fontSize: 14,
    color: colors.fg,
  },
  image: {
    flex: 1,
    width: "100%",
  },
});
