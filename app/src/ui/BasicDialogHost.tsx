/**
 * Bottom sheet for app-owned alerts. Uses Basic colors, type, and radii.
 * Android permission prompts, biometrics, and system share sheets stay native.
 */

import { useEffect, useMemo, useState } from "react";
import {
  Modal,
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  View,
  useWindowDimensions,
} from "react-native";
import { Gesture, GestureDetector, GestureHandlerRootView } from "react-native-gesture-handler";
import Animated, {
  cancelAnimation,
  runOnJS,
  useAnimatedStyle,
  useSharedValue,
  withSpring,
} from "react-native-reanimated";
import {
  SafeAreaProvider,
  initialWindowMetrics,
  useSafeAreaInsets,
} from "react-native-safe-area-context";
import { SHEET_SPRING } from "../components/sheet/sheetMotion";
import { colors } from "../theme/colors";
import { radii } from "../theme/radii";
import { fonts } from "../theme/typography";
import {
  dismissBasicDialog,
  getCurrentBasicDialog,
  pressBasicDialogButton,
  subscribeBasicDialog,
  type BasicDialogRequest,
} from "./basicAlert";
import { clampDialogDragY, shouldDismissDialogDrag } from "./basicDialogDrag";
import { isDialogDismissible } from "./basicDialogLogic";
import { useI18n } from "../i18n";

function DialogSheet({ request }: { request: BasicDialogRequest }) {
  const { t } = useI18n();
  const insets = useSafeAreaInsets();
  const { height } = useWindowDimensions();
  const dismissible = isDialogDismissible(request.buttons, request.options);
  const translateY = useSharedValue(0);
  const dragStartY = useSharedValue(0);
  const sheetHeight = useSharedValue(240);
  const dismissibleSV = useSharedValue(dismissible ? 1 : 0);

  useEffect(() => {
    dismissibleSV.value = dismissible ? 1 : 0;
    if (!dismissible) {
      cancelAnimation(translateY);
      translateY.value = 0;
    }
  }, [dismissible, dismissibleSV, translateY]);

  const finishDragDismiss = () => {
    const current = getCurrentBasicDialog();
    if (!current || current.id !== request.id) return;
    dismissBasicDialog();
    if (getCurrentBasicDialog()?.id === request.id) {
      translateY.value = withSpring(0, SHEET_SPRING);
    }
  };

  const pan = useMemo(
    () =>
      Gesture.Pan()
        .enabled(dismissible)
        .activeOffsetY(6)
        .failOffsetX([-40, 40])
        .onBegin(() => {
          "worklet";
          if (dismissibleSV.value < 0.5) return;
          cancelAnimation(translateY);
          dragStartY.value = translateY.value;
        })
        .onUpdate((e) => {
          "worklet";
          if (dismissibleSV.value < 0.5) return;
          translateY.value = clampDialogDragY(dragStartY.value + e.translationY);
        })
        .onEnd((e) => {
          "worklet";
          if (dismissibleSV.value < 0.5) {
            translateY.value = withSpring(0, SHEET_SPRING);
            return;
          }
          if (shouldDismissDialogDrag(translateY.value, e.velocityY, sheetHeight.value)) {
            const off = Math.max(sheetHeight.value + 24, 160);
            translateY.value = withSpring(off, SHEET_SPRING, (finished) => {
              if (finished) runOnJS(finishDragDismiss)();
            });
            return;
          }
          translateY.value = withSpring(0, SHEET_SPRING);
        }),
    [dismissible, dismissibleSV, dragStartY, sheetHeight, translateY],
  );

  const sheetStyle = useAnimatedStyle(() => ({
    transform: [{ translateY: translateY.value }],
  }));

  const scrimStyle = useAnimatedStyle(() => {
    const span = Math.max(1, sheetHeight.value);
    const progress = 1 - Math.min(1, translateY.value / span);
    return { opacity: progress };
  });

  return (
    <View style={styles.root}>
      <Animated.View style={[styles.scrim, scrimStyle]}>
        <Pressable
          style={StyleSheet.absoluteFill}
          onPress={() => {
            if (dismissible) dismissBasicDialog();
          }}
          accessibilityRole="button"
          accessibilityLabel={dismissible ? t("common.dialogClose") : undefined}
        />
      </Animated.View>
      <Animated.View
        style={[
          styles.sheet,
          {
            paddingBottom: Math.max(insets.bottom, 16),
            maxHeight: Math.round(height * 0.86),
          },
          sheetStyle,
        ]}
        onLayout={(e) => {
          const next = e.nativeEvent.layout.height;
          if (next > 0) sheetHeight.value = next;
        }}
        accessibilityViewIsModal
      >
        <GestureDetector gesture={pan}>
          <View
            style={styles.headerHit}
            accessibilityRole={dismissible ? "adjustable" : undefined}
            accessibilityLabel={dismissible ? t("common.dialogDragCancel") : undefined}
          >
            {dismissible ? <View style={styles.grabber} /> : <View style={styles.grabberSpacer} />}
            {request.title ? <Text style={styles.title}>{request.title}</Text> : null}
          </View>
        </GestureDetector>
        <ScrollView
          keyboardShouldPersistTaps="handled"
          bounces={false}
          nestedScrollEnabled
          contentContainerStyle={styles.scrollContent}
        >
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
      </Animated.View>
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
      <GestureHandlerRootView style={styles.flex}>
        <SafeAreaProvider initialMetrics={initialWindowMetrics}>
          {request ? <DialogSheet key={request.id} request={request} /> : <View />}
        </SafeAreaProvider>
      </GestureHandlerRootView>
    </Modal>
  );
}

const styles = StyleSheet.create({
  flex: {
    flex: 1,
  },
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
    paddingTop: 4,
  },
  headerHit: {
    alignItems: "stretch",
    paddingTop: 8,
    paddingBottom: 4,
    minHeight: 44,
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
