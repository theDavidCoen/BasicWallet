package app.basic.wallet

import java.util.UUID

object BitchatMeshUuids {
  val SERVICE: UUID = UUID.fromString("F47B5E2D-4A9E-4C5A-9B3F-8E1D2C3A4B5C")
  val CHARACTERISTIC: UUID = UUID.fromString("A1B2C3D4-E5F6-4A5B-8C9D-0E1F2A3B4C5D")
  val CCCD: UUID = UUID.fromString("00002902-0000-1000-8000-00805f9b34fb")
  const val MAX_LINKS = 6
  const val MAX_PENDING_CONNECTS = 32
  const val MTU_REQUEST = 512
  const val MTU_FALLBACK_MS = 2_000L
  const val CENTRAL_SETUP_TIMEOUT_MS = 8_000L
  const val PERIPHERAL_SUBSCRIBE_TIMEOUT_MS = 6_000L
  const val PAUSE_BOUND_MS = 10_000L
  const val LINK_DISCONNECT_WAIT_MS = 1_000L
  const val MAX_FRAME_BYTES = 512
}
