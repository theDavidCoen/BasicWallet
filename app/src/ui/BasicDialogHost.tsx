/**
 * Bottom sheet for app-owned alerts. Uses Basic colors, type, and radii.
 * Android permission prompts, biometrics, and system share sheets stay native.
 */

import { useEffect, useState } from "react";
import {
  Modal,
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  View,
  useWindowDimensions,
} from "react-native";
import {
  SafeAreaProvider,
  initialWindowMetrics,
  useSafeAreaInsets,
} from "react-native-safe-area-context";
import { colors } from "../theme/colors";
import { radii } from "../theme/radii";
import { fonts } from "../theme/typography";
import {
  dismissBasicDialog,
  pressBasicDialogButton,
  subscribeBasicDialog,
  type BasicDialogRequest,
} from "./basicAlert";
import { isDialogDismissible } from "./basicDialogLogic";

function DialogSheet({ request }: { request: BasicDialogRequest }) {
  const insets = useSafeAreaInsets();
  const { height } = useWindowDimensions();
  const dismissible = isDialogDismissible(request.buttons, request.options);

  return (
    <View style={styles.root}>
      <Pressable
        style={styles.scrim}
        onPress={() => {
          if (dismissible) dismissBasicDialog();
        }}
        accessibilityRole="button"
        accessibilityLabel={dismissible ? "Close" : undefined}
      />
      <View
        style={[
          styles.sheet,
          {
            paddingBottom: Math.max(insets.bottom, 16),
            maxHeight: Math.round(height * 0.86),
          },
        ]}
        accessibilityViewIsModal
      >
        {dismissible ? <View style={styles.grabber} /> : <View style={styles.grabberSpacer} />}
        <ScrollView
          keyboardShouldPersistTaps="handled"
          bounces={false}
          contentContainerStyle={styles.scrollContent}
        >
          {request.title ? <Text style={styles.title}>{request.title}</Text> : null}
          {request.message ? <Text style={styles.message}>{request.message}</Text> : null}
          <View style={styles.actions}>
            {request.buttons.map((button, index) => {
              const destructive = button.style === "destructive";
              const cancel = button.style === "cancel";
              return (
                <Pressable
                  key={`${request.id}-${index}-${button.text}`}
                  style={[styles.button, destructive ? styles.buttonDanger : styles.buttonDefault]}
                  onPress={() => pressBasicDialogButton(index)}
                  accessibilityRole="button"
                  accessibilityLabel={button.text}
                >
                  <Text
                    style={[
                      styles.buttonText,
                      destructive && styles.buttonTextDanger,
                      cancel && styles.buttonTextCancel,
                    ]}
                  >
                    {button.text}
                  </Text>
                </Pressable>
              );
            })}
          </View>
        </ScrollView>
      </View>
    </View>
  );
}

export function BasicDialogHost() {
  const [request, setRequest] = useState<BasicDialogRequest | null>(null);

  useEffect(() => subscribeBasicDialog(setRequest), []);

  const dismissible = request ? isDialogDismissible(request.buttons, request.options) : false;

  return (
    <Modal
      visible={request != null}
      transparent
      animationType="fade"
      statusBarTranslucent
      onRequestClose={() => {
        if (dismissible) dismissBasicDialog();
      }}
    >
      <SafeAreaProvider initialMetrics={initialWindowMetrics}>
        {request ? <DialogSheet request={request} /> : <View />}
      </SafeAreaProvider>
    </Modal>
  );
}

const styles = StyleSheet.create({
  root: {
    flex: 1,
    justifyContent: "flex-end",
  },
  scrim: {
    ...StyleSheet.absoluteFill,
    backgroundColor: "rgba(0,0,0,0.4)",
  },
  sheet: {
    backgroundColor: colors.bg,
    borderTopLeftRadius: 20,
    borderTopRightRadius: 20,
    borderWidth: 1,
    borderBottomWidth: 0,
    borderColor: colors.fg,
    paddingHorizontal: 16,
    paddingTop: 12,
  },
  grabber: {
    alignSelf: "center",
    width: 40,
    height: 5,
    borderRadius: 2.5,
    backgroundColor: colors.border,
    marginBottom: 12,
  },
  grabberSpacer: {
    height: 8,
  },
  scrollContent: {
    paddingBottom: 4,
  },
  title: {
    fontFamily: fonts.bold,
    fontSize: 20,
    color: colors.fg,
    textAlign: "center",
  },
  message: {
    marginTop: 8,
    fontFamily: fonts.regular,
    fontSize: 13,
    lineHeight: 18,
    color: colors.caption,
    textAlign: "center",
  },
  actions: {
    marginTop: 16,
    gap: 10,
  },
  button: {
    borderRadius: radii.sm,
    paddingVertical: 16,
    alignItems: "center",
    minHeight: 48,
    justifyContent: "center",
  },
  buttonDefault: {
    borderWidth: 1,
    borderColor: colors.border,
    backgroundColor: "transparent",
  },
  buttonDanger: {
    borderWidth: 1,
    borderColor: colors.danger,
    backgroundColor: "transparent",
  },
  buttonText: {
    fontFamily: fonts.bold,
    fontSize: 14,
    color: colors.fg,
  },
  buttonTextDanger: {
    color: colors.danger,
  },
  buttonTextCancel: {
    color: colors.caption,
  },
});
