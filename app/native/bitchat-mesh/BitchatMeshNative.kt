package app.basic.wallet

/**
 * JNI entry points for libbitchat_mesh_jni.so. All methods return JSON.
 * Callers must invoke these off the JS thread.
 */
object BitchatMeshNative {
  init {
    System.loadLibrary("bitchat_mesh_jni")
  }

  @JvmStatic external fun nativeInit(
    noiseSecret32: ByteArray,
    ed25519Seed32: ByteArray,
    nicknameUtf8: String,
    nostrPubOrEmpty32: ByteArray,
  ): String

  @JvmStatic external fun nativeSetNickname(nicknameUtf8: String): String
  @JvmStatic external fun nativeSetNpub(nostrPubOrEmpty32: ByteArray): String
  @JvmStatic external fun nativeShutdown(): String
  @JvmStatic external fun nativeExportPublicIdentity(): String
  @JvmStatic external fun nativeBuildAnnounce(): String
  @JvmStatic external fun nativeBuildSonarAnnounce(): String
  @JvmStatic external fun nativeBuildPublicMessage(text: String): String
  @JvmStatic external fun nativeSetLinkMtu(linkId: String, mtu: Int): String
  @JvmStatic external fun nativeClearLink(linkId: String): String
  @JvmStatic external fun nativeAssertTxFits(frame: ByteArray, linkId: String): String
  @JvmStatic external fun nativeOriginateCap(): String
  @JvmStatic external fun nativeIngestFrame(frameBytes: ByteArray, nowMs: Long, fromPeerHint: String): String
  @JvmStatic external fun nativeTick(nowMs: Long): String
  @JvmStatic external fun nativeNoteRelaySent(): String
  @JvmStatic external fun nativePeerSnapshot(): String
  @JvmStatic external fun nativeTofuImport(jsonPins: String): String
  @JvmStatic external fun nativeTofuExport(): String
  @JvmStatic external fun nativeSetBlockedPeers(jsonIds: String): String
  @JvmStatic external fun nativeSetBlockListLoaded(loaded: Boolean): String
  @JvmStatic external fun nativeStartHandshake(peerIdHex: String): String
  @JvmStatic external fun nativeSendPrivateText(
    peerIdHex: String,
    messageId: String,
    text: String,
    expectedPartCount: Int,
  ): String
  @JvmStatic external fun nativeSendDelivered(peerIdHex: String, messageId: String): String
  @JvmStatic external fun nativeSendRead(peerIdHex: String, messageId: String): String
  @JvmStatic external fun nativeSendPrivateFile(
    peerIdHex: String,
    messageId: String,
    path: String,
    fileName: String,
    mime: String,
    plaintextConsent: Boolean,
    basicPeer: Boolean,
  ): String
  @JvmStatic external fun nativePlanNoiseFileBudget(
    peerIdHex: String,
    messageId: String,
    fileName: String,
    mime: String,
    contentLen: Int,
    basicPeer: Boolean,
  ): String
  @JvmStatic external fun nativeDropSessions(): String
  @JvmStatic external fun nativeResetPeerSession(peerIdHex: String): String
  @JvmStatic external fun nativeProveCaps(peerIdHex: String): String
  @JvmStatic external fun nativeConfirmLegacyFile(transferId: String): String
  @JvmStatic external fun nativeCancelLegacyFile(transferId: String): String
  @JvmStatic external fun nativeSetCacheInbox(path: String): String
  @JvmStatic external fun nativeSetMediaRoot(path: String): String
}
