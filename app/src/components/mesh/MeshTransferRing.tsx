import { useEffect, useRef } from "react";
import { Animated, Easing, StyleSheet, View } from "react-native";
import Svg, { Circle } from "react-native-svg";

const SIZE = 44;
const STROKE = 2.5;
const RADIUS = (SIZE - STROKE) / 2;
const CIRCUMFERENCE = 2 * Math.PI * RADIUS;

export function MeshTransferRing({
  percent,
  indeterminate,
  paused,
  failed,
  label,
}: {
  percent: number;
  indeterminate: boolean;
  paused: boolean;
  failed: boolean;
  label: string;
}) {
  const spin = useRef(new Animated.Value(0)).current;
  useEffect(() => {
    if (!indeterminate || paused || failed) {
      spin.stopAnimation();
      spin.setValue(0);
      return;
    }
    const loop = Animated.loop(
      Animated.timing(spin, {
        toValue: 1,
        duration: 900,
        easing: Easing.linear,
        useNativeDriver: true,
      }),
    );
    loop.start();
    return () => loop.stop();
  }, [failed, indeterminate, paused, spin]);
  const clamped = Math.max(0, Math.min(100, percent));
  const offset = CIRCUMFERENCE * (1 - clamped / 100);
  const rotate = spin.interpolate({ inputRange: [0, 1], outputRange: ["0deg", "360deg"] });
  return (
    <View
      style={styles.disc}
      accessibilityRole="progressbar"
      accessibilityLabel={label}
      accessibilityValue={{ min: 0, max: 100, now: indeterminate ? 0 : clamped }}
    >
      <Animated.View style={indeterminate && !paused && !failed ? { transform: [{ rotate }] } : undefined}>
        <Svg width={SIZE} height={SIZE}>
          <Circle
            cx={SIZE / 2}
            cy={SIZE / 2}
            r={RADIUS}
            stroke="rgba(255,255,255,0.28)"
            strokeWidth={STROKE}
            fill="none"
          />
          <Circle
            cx={SIZE / 2}
            cy={SIZE / 2}
            r={RADIUS}
            stroke="#ffffff"
            strokeWidth={STROKE}
            fill="none"
            strokeDasharray={`${CIRCUMFERENCE} ${CIRCUMFERENCE}`}
            strokeDashoffset={indeterminate ? CIRCUMFERENCE * 0.72 : offset}
            strokeLinecap="round"
            transform={`rotate(-90 ${SIZE / 2} ${SIZE / 2})`}
          />
        </Svg>
      </Animated.View>
      {paused && !failed ? <View style={styles.pause} /> : null}
      {failed ? <View style={styles.fail} /> : null}
    </View>
  );
}

const styles = StyleSheet.create({
  disc: {
    width: SIZE,
    height: SIZE,
    borderRadius: SIZE / 2,
    backgroundColor: "rgba(0,0,0,0.55)",
    alignItems: "center",
    justifyContent: "center",
  },
  pause: {
    position: "absolute",
    width: 8,
    height: 10,
    borderLeftWidth: 2,
    borderRightWidth: 2,
    borderColor: "#ffffff",
  },
  fail: {
    position: "absolute",
    width: 12,
    height: 2,
    backgroundColor: "#ffffff",
    transform: [{ rotate: "45deg" }],
  },
});
