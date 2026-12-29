import type { ReactNode } from "react";
import { Image, Pressable, StyleSheet, Text, View } from "react-native";
import { meshPreviewMimeAllowed, sanitizeChatMime } from "../../mesh/meshFileSanitize";
import { fonts } from "../../theme/typography";

export function MeshFileBubble({
  fileName,
  mime,
  uri,
  onPress,
  onLongPress,
  overlay,
}: {
  fileName: string;
  mime: string;
  uri: string | null;
  onPress?: () => void;
  onLongPress?: () => void;
  overlay?: ReactNode;
}) {
  const safeMime = sanitizeChatMime(mime);
  const preview = meshPreviewMimeAllowed(safeMime) && !!uri;
  return (
    <Pressable
      onPress={onPress}
      onLongPress={onLongPress}
      delayLongPress={350}
      style={styles.card}
      accessibilityRole="button"
    >
      <View style={styles.previewWrap}>
        {preview ? <Image source={{ uri: uri ?? undefined }} style={styles.image} /> : null}
        {overlay ? <View style={styles.overlay}>{overlay}</View> : null}
      </View>
      <View>
        <Text style={styles.name}>{fileName}</Text>
        <Text style={styles.mime}>{safeMime}</Text>
      </View>
    </Pressable>
  );
}

const styles = StyleSheet.create({
  card: {
    backgroundColor: "#141414",
    borderColor: "#333333",
    borderWidth: 1,
    borderRadius: 12,
    padding: 12,
    marginTop: 8,
  },
  previewWrap: {
    position: "relative",
  },
  overlay: {
    ...StyleSheet.absoluteFill,
    alignItems: "center",
    justifyContent: "center",
  },
  image: {
    width: "100%",
    height: 180,
    borderRadius: 8,
    marginBottom: 8,
    backgroundColor: "#0a0a0a",
  },
  name: {
    color: "#f5f5f5",
    fontFamily: fonts.bold,
    fontSize: 15,
  },
  mime: {
    color: "#999999",
    fontFamily: fonts.regular,
    fontSize: 12,
    marginTop: 4,
  },
});
