/** Animated nearby-peer radar. Sweep pauses when mesh is off or the view unmounts. */

import { useEffect, useMemo, useRef } from "react";
import { Animated, Easing, Pressable, StyleSheet, Text, View } from "react-native";
import Svg, { Circle, Line } from "react-native-svg";
import { fonts } from "../../theme/typography";
import {
  peerAngle,
  polarToPoint,
  rssiBars,
  rssiToRadius,
  separatePeerAngles,
} from "../../mesh/meshRadarLayout";

export type MeshRadarPeer = {
  peerIdHex: string;
  nickname: string;
  badgeLabel: string;
  rssi?: number | null;
};

const SIZE = 280;
const CX = SIZE / 2;
const CY = SIZE / 2;
const MAX_R = 112;

export function MeshRadar({
  peers,
  active,
  emptyLabel,
  onPeerPress,
}: {
  peers: readonly MeshRadarPeer[];
  active: boolean;
  emptyLabel: string;
  onPeerPress: (peerIdHex: string) => void;
}) {
  const sweep = useRef(new Animated.Value(0)).current;
  const pulse = useRef(new Animated.Value(0.35)).current;

  useEffect(() => {
    if (!active) {
      sweep.stopAnimation();
      pulse.stopAnimation();
      sweep.setValue(0);
      pulse.setValue(0.35);
      return;
    }
    const spin = Animated.loop(
      Animated.timing(sweep, {
        toValue: 1,
        duration: 2800,
        easing: Easing.linear,
        useNativeDriver: true,
      }),
    );
    const beat = Animated.loop(
      Animated.sequence([
        Animated.timing(pulse, {
          toValue: 0.85,
          duration: 900,
          easing: Easing.inOut(Easing.quad),
          useNativeDriver: true,
        }),
        Animated.timing(pulse, {
          toValue: 0.35,
          duration: 900,
          easing: Easing.inOut(Easing.quad),
          useNativeDriver: true,
        }),
      ]),
    );
    spin.start();
    beat.start();
    return () => {
      spin.stop();
      beat.stop();
      sweep.stopAnimation();
      pulse.stopAnimation();
    };
  }, [active, pulse, sweep]);

  const nodes = useMemo(() => {
    const placed = separatePeerAngles(
      peers.map((peer) => ({ id: peer.peerIdHex, angle: peerAngle(peer.peerIdHex) })),
    );
    const angleById = new Map(placed.map((row) => [row.id, row.angle]));
    return peers.map((peer) => {
      const angle = angleById.get(peer.peerIdHex) ?? peerAngle(peer.peerIdHex);
      const radius = rssiToRadius(peer.rssi, MAX_R);
      return { peer, ...polarToPoint(angle, radius, CX, CY), bars: rssiBars(peer.rssi) };
    });
  }, [peers]);

  const rotate = sweep.interpolate({
    inputRange: [0, 1],
    outputRange: ["0deg", "360deg"],
  });

  return (
    <View style={styles.wrap} accessibilityRole="summary">
      <Svg width={SIZE} height={SIZE}>
        <Circle cx={CX} cy={CY} r={MAX_R} stroke="#2f6f4e" strokeWidth={1.2} fill="#07140e" />
        <Circle cx={CX} cy={CY} r={MAX_R * 0.72} stroke="#1f4a36" strokeWidth={1} fill="none" />
        <Circle cx={CX} cy={CY} r={MAX_R * 0.46} stroke="#1f4a36" strokeWidth={1} fill="none" />
        <Circle cx={CX} cy={CY} r={MAX_R * 0.22} stroke="#1f4a36" strokeWidth={1} fill="none" />
        <Line x1={CX} y1={CY - MAX_R} x2={CX} y2={CY + MAX_R} stroke="#163326" strokeWidth={1} />
        <Line x1={CX - MAX_R} y1={CY} x2={CX + MAX_R} y2={CY} stroke="#163326" strokeWidth={1} />
        <Circle cx={CX} cy={CY} r={4} fill="#7dcea0" />
      </Svg>
      {active ? (
        <Animated.View
          pointerEvents="none"
          style={[styles.sweep, { transform: [{ rotate }] }]}
        >
          <View style={styles.sweepArm} />
        </Animated.View>
      ) : null}
      {active ? (
        <Animated.View pointerEvents="none" style={[styles.pulse, { opacity: pulse }]} />
      ) : null}
      {nodes.map(({ peer, x, y, bars }) => (
        <Pressable
          key={peer.peerIdHex}
          onPress={() => onPeerPress(peer.peerIdHex)}
          style={[styles.node, { left: x - 28, top: y - 18 }]}
          accessibilityRole="button"
          accessibilityLabel={`${peer.nickname} ${peer.badgeLabel}`}
        >
          <View style={styles.dot} />
          <Text style={styles.nodeName} numberOfLines={1}>
            {peer.nickname}
          </Text>
          <Text style={styles.nodeMeta} numberOfLines={1}>
            {peer.badgeLabel} · {"▮".repeat(bars)}
          </Text>
        </Pressable>
      ))}
      {peers.length === 0 ? <Text style={styles.empty}>{emptyLabel}</Text> : null}
    </View>
  );
}

const styles = StyleSheet.create({
  wrap: {
    width: SIZE,
    height: SIZE,
    alignSelf: "center",
    marginTop: 8,
  },
  sweep: {
    position: "absolute",
    width: SIZE,
    height: SIZE,
    alignItems: "center",
  },
  sweepArm: {
    marginTop: CY - MAX_R,
    width: 2,
    height: MAX_R,
    backgroundColor: "#7dcea0",
    opacity: 0.85,
  },
  pulse: {
    position: "absolute",
    left: CX - 18,
    top: CY - 18,
    width: 36,
    height: 36,
    borderRadius: 18,
    borderWidth: 1,
    borderColor: "#7dcea0",
  },
  node: {
    position: "absolute",
    width: 72,
    alignItems: "center",
  },
  dot: {
    width: 10,
    height: 10,
    borderRadius: 5,
    backgroundColor: "#7dcea0",
    borderWidth: 1,
    borderColor: "#d7ffe8",
  },
  nodeName: {
    marginTop: 2,
    fontFamily: fonts.bold,
    fontSize: 10,
    color: "#fff",
    maxWidth: 72,
  },
  nodeMeta: {
    fontFamily: fonts.regular,
    fontSize: 9,
    color: "#9ad7b4",
    maxWidth: 72,
  },
  empty: {
    position: "absolute",
    left: 24,
    right: 24,
    top: SIZE / 2 + 28,
    textAlign: "center",
    fontFamily: fonts.regular,
    fontSize: 12,
    color: "#9ad7b4",
  },
});
