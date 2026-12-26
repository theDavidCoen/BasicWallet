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
}
