package app.basic.wallet

import android.content.Intent
import android.os.Build
import android.util.Base64
import com.facebook.react.bridge.ActivityEventListener
import com.facebook.react.bridge.Arguments
import com.facebook.react.bridge.Promise
import com.facebook.react.bridge.ReactApplicationContext
import com.facebook.react.bridge.ReactContextBaseJavaModule
import com.facebook.react.bridge.ReactMethod
import com.facebook.react.bridge.ReadableMap
import com.facebook.react.bridge.WritableMap
import com.facebook.react.modules.core.DeviceEventManagerModule
import org.json.JSONObject
import java.util.concurrent.CountDownLatch
import java.util.concurrent.Executors
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicReference

class BitchatMeshModule(private val reactContext: ReactApplicationContext) :
  ReactContextBaseJavaModule(reactContext),
  ActivityEventListener {

  companion object {
    const val NAME = "BasicBitchatMesh"
  }

  private val executor = Executors.newSingleThreadExecutor { r -> Thread(r, "bitchat-mesh") }
  private val compressExecutor = Executors.newSingleThreadExecutor { r -> Thread(r, "bitchat-mesh-compress") }
  private var radio: BitchatMeshRadio? = null
  @Volatile private var started = false
  @Volatile private var starting = false
  private var peerId: ByteArray = ByteArray(8)
  private var noisePubHex: String = ""
  private var signingPubHex: String = ""
  private var fgsChannel = "Basic mesh"
  private var fgsTitle = "Basic mesh"
  private var fgsBody = "Nearby mesh is active"
  private var fgsPaused = "Mesh paused for pairing"

  override fun getName(): String = NAME

  init {
    reactContext.addActivityEventListener(this)
  }

  override fun onActivityResult(activity: android.app.Activity, requestCode: Int, resultCode: Int, data: Intent?) {}

  override fun onNewIntent(intent: Intent) {
    try {
      reactContext.currentActivity?.setIntent(intent)
      val peer = intent.getStringExtra("meshDmPeerId")
      if (!peer.isNullOrEmpty()) {
        val map = Arguments.createMap()
        map.putString("peerIdHex", peer)
        emit("BasicBitchatMesh_onMeshDmOpen", map)
      }
      if (intent.getStringExtra("meshPublicChat") == "1") {
        emit("BasicBitchatMesh_onMeshPublicChatOpen", Arguments.createMap())
      }
    } catch (_: Exception) {
    }
  }

  private fun emit(event: String, params: WritableMap?) {
    if (!reactContext.hasActiveReactInstance()) return
    reactContext
      .getJSModule(DeviceEventManagerModule.RCTDeviceEventEmitter::class.java)
      .emit(event, params)
  }

  private fun jsonToMap(obj: JSONObject): WritableMap {
    val map = Arguments.createMap()
    val keys = obj.keys()
    while (keys.hasNext()) {
      val k = keys.next()
      when (val v = obj.opt(k)) {
        null, JSONObject.NULL -> map.putNull(k)
        is Boolean -> map.putBoolean(k, v)
        is Int -> map.putInt(k, v)
        is Long -> map.putDouble(k, v.toDouble())
        is Double -> map.putDouble(k, v)
        else -> map.putString(k, v.toString())
      }
    }
    return map
  }

  private fun parseJson(raw: String): JSONObject? {
    return try {
      JSONObject(raw)
    } catch (_: Exception) {
      null
    }
  }

  private fun parseOrReject(raw: String, promise: Promise): JSONObject? {
    val obj = parseJson(raw)
    if (obj == null) {
      promise.reject("INTERNAL", "native JSON parse failed")
      return null
    }
    if (!obj.optBoolean("ok")) {
      promise.reject(obj.optString("code", "INTERNAL"), obj.optString("message", "native error"))
      return null
    }
    return obj
  }

  private fun bytesToHex(bytes: ByteArray): String {
    val out = StringBuilder(bytes.size * 2)
    for (b in bytes) {
      out.append(String.format("%02x", b.toInt() and 0xff))
    }
    return out.toString()
  }

  private fun isLocalPeer(peer: JSONObject): Boolean {
    val id = peer.optString("peerIdHex")
    if (id.isNotEmpty() && id.equals(bytesToHex(peerId), ignoreCase = true)) return true
    val noise = peer.optString("noisePubHex")
    if (noise.isNotEmpty() && noisePubHex.isNotEmpty() && noise.equals(noisePubHex, ignoreCase = true)) {
      return true
    }
    val signing = peer.optString("signingPubHex")
    if (signing.isNotEmpty() && signingPubHex.isNotEmpty() && signing.equals(signingPubHex, ignoreCase = true)) {
      return true
    }
    return false
  }

  private fun hexToBytes(hex: String): ByteArray {
    val clean = hex.trim()
    val out = ByteArray(clean.length / 2)
    var i = 0
    while (i < out.size) {
      out[i] = clean.substring(i * 2, i * 2 + 2).toInt(16).toByte()
      i += 1
    }
    return out
  }

  private fun radioState(): String {
    val r = radio
    return when {
      r == null || !r.running -> "off"
      r.paused -> "paused"
      r.radioLive() -> "active"
      else -> "starting"
    }
  }

  private fun emitStatusNow() {
    val map = Arguments.createMap()
    val r = radio
    map.putString("radio", radioState())
    map.putBoolean("fgs", BitchatMeshForegroundService.running)
    map.putBoolean("pausedForPair", r?.paused == true)
    map.putInt("peerCount", r?.linkCount() ?: 0)
    emit("BasicBitchatMesh_onStatus", map)
  }

  private fun emitRadioError(code: String, message: String) {
    val map = Arguments.createMap()
    map.putString("code", code)
    map.putString("message", message)
    emit("BasicBitchatMesh_onRadioError", map)
  }

  private fun <T> onMesh(work: () -> T): T {
    if (Thread.currentThread().name == "bitchat-mesh") return work()
    val done = CountDownLatch(1)
    val box = AtomicReference<T>()
    val err = AtomicReference<Exception>()
    executor.execute {
      try {
        box.set(work())
      } catch (e: Exception) {
        err.set(e)
      } finally {
        done.countDown()
      }
    }
    if (!done.await(8, TimeUnit.SECONDS)) {
      throw IllegalStateException("mesh executor timed out")
    }
    err.get()?.let { throw it }
    @Suppress("UNCHECKED_CAST")
    return box.get() as T
  }

  private fun ensureRadio(): BitchatMeshRadio {
    val existing = radio
    if (existing != null) return existing
    val created =
      BitchatMeshRadio(
        reactContext,
        executor,
        emitStatus = { emitStatusNow() },
        emitPeer = { peer ->
          if (peer.optBoolean("rssiOnly")) {
            val id = peer.optString("peerIdHex")
            if (id.isNotEmpty() && !isLocalPeer(peer)) {
              emit("BasicBitchatMesh_onPeerRssi", jsonToMap(peer))
            }
          } else if (!isLocalPeer(peer)) {
            emit("BasicBitchatMesh_onPeer", jsonToMap(peer))
          }
        },
        emitPublic = { emit("BasicBitchatMesh_onPublicMessage", jsonToMap(it)) },
        emitError = { code, msg -> emitRadioError(code, msg) },
        emitAction = { action -> emitNativeAction(action) },
      )
    radio = created
    return created
  }

  @ReactMethod
  fun addListener(eventName: String) {}

  @ReactMethod
  fun removeListeners(count: Int) {}

  private fun failStartCleanup() {
    started = false
    try {
      radio?.stop()
    } catch (_: Exception) {
    }
    try {
      onMesh {
        try {
          BitchatMeshNative.nativeShutdown()
        } catch (_: Exception) {
        }
      }
    } catch (_: Exception) {
    }
    try {
      stopForeground()
    } catch (_: Exception) {
    }
    BitchatMeshForegroundService.pausedForPair = false
  }

  @ReactMethod
  fun start(opts: ReadableMap, promise: Promise) {
    starting = true
    Thread({
      var noise = ByteArray(0)
      var seed = ByteArray(0)
      var nostr = ByteArray(0)
      try {
        noise = hexToBytes(opts.getString("noiseSecretHex") ?: "")
        seed = hexToBytes(opts.getString("ed25519SeedHex") ?: "")
        val nickname = opts.getString("nickname") ?: "mesh"
        val nostrHex = opts.getString("nostrPubHex") ?: ""
        nostr = if (nostrHex.isEmpty()) ByteArray(0) else hexToBytes(nostrHex)
        fgsChannel = opts.getString("fgsChannel") ?: fgsChannel
        fgsTitle = opts.getString("fgsTitle") ?: fgsTitle
        fgsBody = opts.getString("fgsBody") ?: fgsBody
        fgsPaused = opts.getString("fgsPausedPair") ?: fgsPaused
        val init =
          onMesh {
            val initRaw = BitchatMeshNative.nativeInit(noise, seed, nickname, nostr)
            noise.fill(0)
            seed.fill(0)
            nostr.fill(0)
            val parsed = parseJson(initRaw)
            if (parsed == null || !parsed.optBoolean("ok")) {
              return@onMesh parsed
                ?: JSONObject().put("ok", false).put("code", "INTERNAL").put("message", "native init parse failed")
            }
            val pins = opts.getString("tofuPinsJson")
            if (!pins.isNullOrEmpty()) {
              val tofu = parseJson(BitchatMeshNative.nativeTofuImport(pins))
              if (tofu == null || !tofu.optBoolean("ok")) {
                BitchatMeshNative.nativeShutdown()
                return@onMesh tofu
                  ?: JSONObject().put("ok", false).put("code", "TOFU_IMPORT").put("message", "TOFU import failed")
              }
            }
            BitchatMeshMediaStore.ensureDirs(reactContext)
            val inbox = parseJson(
              BitchatMeshNative.nativeSetCacheInbox(BitchatMeshMediaStore.inboxDir(reactContext).path),
            )
            if (inbox == null || !inbox.optBoolean("ok")) {
              BitchatMeshNative.nativeShutdown()
              return@onMesh inbox
                ?: JSONObject().put("ok", false).put("code", "PATH_JAIL").put("message", "mesh inbox failed")
            }
            val mediaRoot = parseJson(
              BitchatMeshNative.nativeSetMediaRoot(BitchatMeshMediaStore.meshMediaDir(reactContext).path),
            )
            if (mediaRoot == null || !mediaRoot.optBoolean("ok")) {
              BitchatMeshNative.nativeShutdown()
              return@onMesh mediaRoot
                ?: JSONObject().put("ok", false).put("code", "PATH_JAIL").put("message", "mesh media root failed")
            }
            val blockedJson = opts.getString("blockedPeersJson") ?: "[]"
            val loaded = opts.getString("blockListLoaded") == "1"
            if (loaded) {
              val blocked = parseJson(BitchatMeshNative.nativeSetBlockedPeers(blockedJson))
              if (blocked == null || !blocked.optBoolean("ok")) {
                BitchatMeshNative.nativeSetBlockListLoaded(false)
              } else {
                BitchatMeshNative.nativeSetBlockListLoaded(true)
              }
            } else {
              BitchatMeshNative.nativeSetBlockListLoaded(false)
            }
            parsed
          }
        if (!init.optBoolean("ok")) {
          failStartCleanup()
          promise.reject(init.optString("code", "START_FAIL"), init.optString("message", "native start failed"))
          return@Thread
        }
        peerId = hexToBytes(init.getString("peerIdHex"))
        noisePubHex = init.optString("noisePubHex")
        signingPubHex = init.optString("signingPubHex")
        val startErr =
          onMesh {
            try {
              ensureRadio().start(peerId)
            } catch (_: SecurityException) {
              "PERMISSION"
            }
          }
        if (startErr != null) {
          failStartCleanup()
          promise.reject(startErr, "mesh radio failed to start")
          return@Thread
        }
        val readyDeadline = System.currentTimeMillis() + 5_000L
        while (radio?.radioLive() != true && System.currentTimeMillis() < readyDeadline) {
          try {
            Thread.sleep(40)
          } catch (_: InterruptedException) {
          }
        }
        if (radio?.radioLive() != true) {
          failStartCleanup()
          promise.reject("GATT_OPEN", "mesh radio did not become ready")
          return@Thread
        }
        startForeground()
        started = true
        emitStatusNow()
        promise.resolve(jsonToMap(init))
      } catch (e: SecurityException) {
        failStartCleanup()
        promise.reject("PERMISSION", e.message, e)
      } catch (e: Exception) {
        failStartCleanup()
        promise.reject("START_FAIL", e.message, e)
      } finally {
        noise.fill(0)
        seed.fill(0)
        nostr.fill(0)
        starting = false
      }
    }, "bitchat-mesh-start").start()
  }

  @ReactMethod
  fun stop(promise: Promise) {
    Thread({
      try {
        radio?.stop()
        onMesh {
          BitchatMeshNative.nativeShutdown()
          stopForeground()
          started = false
          emitStatusNow()
        }
        promise.resolve(true)
      } catch (e: Exception) {
        promise.reject("STOP_FAIL", e.message, e)
      }
    }, "bitchat-mesh-stop").start()
  }

  @ReactMethod
  fun setNickname(nickname: String, promise: Promise) {
    executor.execute {
      try {
        val obj = parseOrReject(BitchatMeshNative.nativeSetNickname(nickname), promise) ?: return@execute
        radio?.announceNow()
        promise.resolve(jsonToMap(obj))
      } catch (e: Exception) {
        promise.reject("INTERNAL", e.message, e)
      }
    }
  }

  @ReactMethod
  fun sendPublic(text: String, promise: Promise) {
    executor.execute {
      try {
        val built = parseJson(BitchatMeshNative.nativeBuildPublicMessage(text))
        if (built == null || !built.optBoolean("ok")) {
          promise.reject(
            built?.optString("code", "INTERNAL") ?: "INTERNAL",
            built?.optString("message", "send failed") ?: "native send parse failed",
          )
          return@execute
        }
        val frame = Base64.decode(built.getString("frameB64"), Base64.DEFAULT)
        val sent = radio?.sendFrame(frame)
        if (sent == null || !sent.optBoolean("ok")) {
          promise.reject(sent?.optString("code") ?: "NO_READY_LINK", sent?.optString("message") ?: "send failed")
          return@execute
        }
        promise.resolve(true)
      } catch (e: Exception) {
        promise.reject("INTERNAL", e.message, e)
      }
    }
  }

  @ReactMethod
  fun getStatus(promise: Promise) {
    executor.execute {
      try {
        val map = Arguments.createMap()
        val r = radio
        map.putString("radio", radioState())
        map.putBoolean("fgs", BitchatMeshForegroundService.running)
        map.putBoolean("pausedForPair", r?.paused == true)
        map.putInt("peerCount", r?.linkCount() ?: 0)
        map.putBoolean("started", started)
        map.putBoolean("starting", starting)
        val cap = parseJson(BitchatMeshNative.nativeOriginateCap())
        if (cap != null && cap.optBoolean("ok")) {
          map.putInt("originateCapBytes", cap.optInt("originateCapBytes"))
          map.putInt("readyLinkCount", cap.optInt("readyLinkCount"))
        }
        promise.resolve(map)
      } catch (e: Exception) {
        promise.reject("INTERNAL", e.message, e)
      }
    }
  }

  @ReactMethod
  fun pauseForPair(promise: Promise) {
    Thread({
      try {
        val waitUntil = System.currentTimeMillis() + BitchatMeshUuids.PAUSE_BOUND_MS
        while (starting && System.currentTimeMillis() < waitUntil) {
          try {
            Thread.sleep(40)
          } catch (_: InterruptedException) {
          }
        }
        if (starting) {
          promise.reject("PAUSE_FAIL", "mesh start did not settle before pause")
          return@Thread
        }
        val r = radio
        // Never treat !started as a safe no-op while the radio is still running.
        if (r != null && r.running) {
          BitchatMeshForegroundService.pausedForPair = true
          startForeground()
          val ok = r.pauseForPair()
          emitStatusNow()
          if (!ok || r.meshLinksStillUp()) {
            promise.reject("PAUSE_FAIL", "mesh radio did not pause within 10 seconds")
          } else {
            promise.resolve(true)
          }
          return@Thread
        }
        if (starting || (r != null && r.running)) {
          promise.reject("PAUSE_FAIL", "mesh radio is still starting or running")
          return@Thread
        }
        promise.resolve(true)
      } catch (e: Exception) {
        promise.reject("PAUSE_FAIL", e.message, e)
      }
    }, "bitchat-mesh-pause").start()
  }

  @ReactMethod
  fun resumeAfterPair(promise: Promise) {
    Thread({
      try {
        BitchatMeshForegroundService.pausedForPair = false
        if (started) startForeground()
        val r = radio
        val ok = if (started && r != null) r.resumeAfterPair(peerId) else true
        emitStatusNow()
        if (!ok) {
          promise.reject("RESUME_FAIL", "mesh radio did not resume after pairing")
        } else {
          promise.resolve(true)
        }
      } catch (e: Exception) {
        promise.reject("RESUME_FAIL", e.message, e)
      }
    }, "bitchat-mesh-resume").start()
  }

  @ReactMethod
  fun setNpub(nostrPubHex: String, promise: Promise) {
    executor.execute {
      var bytes = ByteArray(0)
      try {
        bytes = if (nostrPubHex.isEmpty()) ByteArray(0) else hexToBytes(nostrPubHex)
        val obj = parseOrReject(BitchatMeshNative.nativeSetNpub(bytes), promise) ?: return@execute
        promise.resolve(jsonToMap(obj))
      } catch (e: Exception) {
        promise.reject("INTERNAL", e.message, e)
      } finally {
        bytes.fill(0)
      }
    }
  }

  private fun emitNativeAction(action: JSONObject) {
    when (action.optString("type")) {
      "dm" -> emit("BasicBitchatMesh_onDm", jsonToMap(action))
      "dmEncoded" -> emit("BasicBitchatMesh_onDmEncoded", jsonToMap(action))
      "receipt" -> emit("BasicBitchatMesh_onReceipt", jsonToMap(action))
      "file" -> emit("BasicBitchatMesh_onFile", jsonToMap(action))
      "transfer" -> emit("BasicBitchatMesh_onTransfer", jsonToMap(action))
      "transferProgress" -> emit("BasicBitchatMesh_onTransferProgress", jsonToMap(action))
      "session", "handshakeDrop" -> emit("BasicBitchatMesh_onSession", jsonToMap(action))
    }
  }

  private fun txReturnedFrames(obj: JSONObject) {
    val frames = obj.optJSONArray("framesB64") ?: return
    radio?.enqueueFrames(frames, obj.optString("transferId").ifEmpty { null })
  }

  @ReactMethod
  fun setBlockedPeers(peerIdHexJson: String, promise: Promise) {
    executor.execute {
      try {
        val obj = parseOrReject(BitchatMeshNative.nativeSetBlockedPeers(peerIdHexJson), promise) ?: return@execute
        promise.resolve(obj.optBoolean("ok"))
      } catch (e: Exception) {
        promise.reject("INTERNAL", e.message, e)
      }
    }
  }

  @ReactMethod
  fun setBlockListLoaded(loaded: Boolean, promise: Promise) {
    executor.execute {
      try {
        val obj = parseOrReject(BitchatMeshNative.nativeSetBlockListLoaded(loaded), promise) ?: return@execute
        promise.resolve(obj.optBoolean("ok"))
      } catch (e: Exception) {
        promise.reject("INTERNAL", e.message, e)
      }
    }
  }

  @ReactMethod
  fun sendPrivateText(
    peerIdHex: String,
    messageId: String,
    text: String,
    expectedPartCount: Int,
    promise: Promise,
  ) {
    executor.execute {
      try {
        val obj = parseOrReject(
          BitchatMeshNative.nativeSendPrivateText(peerIdHex, messageId, text, expectedPartCount),
          promise,
        ) ?: return@execute
        txReturnedFrames(obj)
        val actions = obj.optJSONArray("actions")
        if (actions != null) {
          for (i in 0 until actions.length()) {
            emitNativeAction(actions.getJSONObject(i))
          }
        }
        val map = Arguments.createMap()
        map.putString("status", if (obj.optString("status") == "sent") "sent" else "pending")
        promise.resolve(map)
      } catch (e: Exception) {
        promise.reject("INTERNAL", e.message, e)
      }
    }
  }

  @ReactMethod
  fun sendDelivered(peerIdHex: String, messageId: String, promise: Promise) {
    executor.execute {
      try {
        val obj = parseOrReject(BitchatMeshNative.nativeSendDelivered(peerIdHex, messageId), promise) ?: return@execute
        txReturnedFrames(obj)
        promise.resolve(true)
      } catch (e: Exception) {
        promise.reject("INTERNAL", e.message, e)
      }
    }
  }

  @ReactMethod
  fun sendRead(peerIdHex: String, messageId: String, promise: Promise) {
    executor.execute {
      try {
        val obj = parseOrReject(BitchatMeshNative.nativeSendRead(peerIdHex, messageId), promise) ?: return@execute
        txReturnedFrames(obj)
        promise.resolve(true)
      } catch (e: Exception) {
        promise.reject("INTERNAL", e.message, e)
      }
    }
  }

  @ReactMethod
  fun sendPrivateFile(
    peerIdHex: String,
    messageId: String,
    path: String,
    fileName: String,
    mime: String,
    plaintextConsent: Boolean,
    basicPeer: Boolean,
    promise: Promise,
  ) {
    executor.execute {
      try {
        val jailed = BitchatMeshMediaStore.jailOutbound(reactContext, path)
        val obj = parseJson(
          BitchatMeshNative.nativeSendPrivateFile(
            peerIdHex,
            messageId,
            jailed.path,
            fileName,
            mime,
            plaintextConsent,
            basicPeer,
          ),
        )
        if (obj == null || !obj.optBoolean("ok")) {
          promise.reject(obj?.optString("code", "INTERNAL") ?: "INTERNAL", obj?.optString("message", "file send failed"))
          return@execute
        }
        txReturnedFrames(obj)
        val actions = obj.optJSONArray("actions")
        if (actions != null) {
          for (i in 0 until actions.length()) {
            emitNativeAction(actions.getJSONObject(i))
          }
        }
        val map = Arguments.createMap()
        map.putString("transferId", obj.optString("transferId"))
        promise.resolve(map)
      } catch (e: IllegalArgumentException) {
        promise.reject("PATH_JAIL", e.message, e)
      } catch (e: Exception) {
        promise.reject("INTERNAL", e.message, e)
      }
    }
  }

  @ReactMethod
  fun planNoiseFileBudget(
    peerIdHex: String,
    messageId: String,
    fileName: String,
    mime: String,
    contentLen: Int,
    basicPeer: Boolean,
    promise: Promise,
  ) {
    executor.execute {
      try {
        val obj = parseOrReject(
          BitchatMeshNative.nativePlanNoiseFileBudget(
            peerIdHex,
            messageId,
            fileName,
            mime,
            contentLen,
            basicPeer,
          ),
          promise,
        ) ?: return@execute
        val map = Arguments.createMap()
        map.putInt("fragments", obj.optInt("fragments"))
        map.putInt("chunk", obj.optInt("chunk"))
        map.putInt("minReadyCap", obj.optInt("minReadyCap"))
        map.putInt("maxContentBytes", obj.optInt("maxContentBytes"))
        map.putInt("emitMax", obj.optInt("emitMax"))
        map.putBoolean("include05", obj.optBoolean("include05"))
        map.putInt("minMtu", obj.optInt("minMtu"))
        promise.resolve(map)
      } catch (e: Exception) {
        promise.reject("INTERNAL", e.message, e)
      }
    }
  }

  @ReactMethod
  fun proveCaps(peerIdHex: String, promise: Promise) {
    executor.execute {
      try {
        val obj = parseOrReject(BitchatMeshNative.nativeProveCaps(peerIdHex), promise) ?: return@execute
        val map = Arguments.createMap()
        map.putBoolean("privateMedia", obj.optBoolean("privateMedia"))
        map.putBoolean("privateMediaReceipts", obj.optBoolean("privateMediaReceipts"))
        promise.resolve(map)
      } catch (e: Exception) {
        promise.reject("INTERNAL", e.message, e)
      }
    }
  }

  @ReactMethod
  fun compressMeshImage(path: String, maxBytes: Int, promise: Promise) {
    compressExecutor.execute {
      try {
        val obj = BitchatMeshImageCompress.compress(reactContext, path, maxBytes)
        if (!obj.optBoolean("ok")) {
          promise.reject(obj.optString("code", "INTERNAL"), obj.optString("message", "compress failed"))
          return@execute
        }
        val map = Arguments.createMap()
        map.putString("path", obj.optString("path"))
        map.putDouble("size", obj.optLong("size").toDouble())
        map.putString("mime", obj.optString("mime"))
        promise.resolve(map)
      } catch (e: Exception) {
        promise.reject("INTERNAL", e.message, e)
      }
    }
  }

  @ReactMethod
  fun canonicalizeMeshPath(path: String, promise: Promise) {
    executor.execute {
      try {
        val raw = if (path.startsWith("file://")) path.removePrefix("file://") else path
        val map = Arguments.createMap()
        if (path.startsWith("content://") || raw.startsWith("content://")) {
          map.putString("canonical", path)
          map.putBoolean("symlink", false)
          map.putBoolean("exists", true)
          promise.resolve(map)
          return@execute
        }
        val file = java.io.File(raw)
        val symlink = BitchatMeshMediaStore.isSymlink(file)
        map.putString("canonical", file.canonicalFile.path)
        map.putBoolean("symlink", symlink)
        map.putBoolean("exists", file.exists())
        promise.resolve(map)
      } catch (e: Exception) {
        promise.reject("PATH_JAIL", e.message, e)
      }
    }
  }

  @ReactMethod
  fun resetPeerSession(peerIdHex: String, promise: Promise) {
    executor.execute {
      try {
        val obj = parseOrReject(BitchatMeshNative.nativeResetPeerSession(peerIdHex), promise) ?: return@execute
        val actions = obj.optJSONArray("actions")
        if (actions != null) {
          for (i in 0 until actions.length()) {
            emitNativeAction(actions.getJSONObject(i))
          }
        }
        promise.resolve(obj.optBoolean("ok"))
      } catch (e: Exception) {
        promise.reject("INTERNAL", e.message, e)
      }
    }
  }

  @ReactMethod
  fun dropSessions(promise: Promise) {
    executor.execute {
      try {
        val obj = parseOrReject(BitchatMeshNative.nativeDropSessions(), promise) ?: return@execute
        val actions = obj.optJSONArray("actions")
        if (actions != null) {
          for (i in 0 until actions.length()) {
            emitNativeAction(actions.getJSONObject(i))
          }
        }
        promise.resolve(obj.optBoolean("ok"))
      } catch (e: Exception) {
        promise.reject("INTERNAL", e.message, e)
      }
    }
  }

  @ReactMethod
  fun confirmPlaintextFile(transferId: String, promise: Promise) {
    executor.execute {
      try {
        val obj = parseOrReject(BitchatMeshNative.nativeConfirmLegacyFile(transferId), promise) ?: return@execute
        txReturnedFrames(obj)
        promise.resolve(true)
      } catch (e: Exception) {
        promise.reject("INTERNAL", e.message, e)
      }
    }
  }

  @ReactMethod
  fun cancelPlaintextFile(transferId: String, promise: Promise) {
    executor.execute {
      try {
        val obj = parseOrReject(BitchatMeshNative.nativeCancelLegacyFile(transferId), promise) ?: return@execute
        val actions = obj.optJSONArray("actions")
        if (actions != null) {
          for (i in 0 until actions.length()) {
            emitNativeAction(actions.getJSONObject(i))
          }
        }
        promise.resolve(obj.optBoolean("ok"))
      } catch (e: Exception) {
        promise.reject("INTERNAL", e.message, e)
      }
    }
  }

  @ReactMethod
  fun showMeshNotification(title: String, body: String, peerIdHex: String, promise: Promise) {
    try {
      BitchatMeshNotify.show(reactContext, title, body, peerIdHex)
      promise.resolve(true)
    } catch (e: Exception) {
      promise.reject("INTERNAL", e.message, e)
    }
  }

  @ReactMethod
  fun consumeMeshDmPeer(promise: Promise) {
    try {
      val activity = reactContext.currentActivity
      val peer = activity?.intent?.getStringExtra("meshDmPeerId")
      if (!peer.isNullOrEmpty()) {
        activity.intent?.removeExtra("meshDmPeerId")
      }
      promise.resolve(peer)
    } catch (e: Exception) {
      promise.reject("INTERNAL", e.message, e)
    }
  }

  @ReactMethod
  fun showMeshPublicChatNotification(title: String, body: String, promise: Promise) {
    try {
      BitchatMeshNotify.showPublicChat(reactContext, title, body)
      promise.resolve(true)
    } catch (e: Exception) {
      promise.reject("INTERNAL", e.message, e)
    }
  }

  @ReactMethod
  fun consumeMeshPublicChat(promise: Promise) {
    try {
      val activity = reactContext.currentActivity
      val flag = activity?.intent?.getStringExtra("meshPublicChat")
      if (flag == "1") {
        activity.intent?.removeExtra("meshPublicChat")
        promise.resolve(true)
      } else {
        promise.resolve(false)
      }
    } catch (e: Exception) {
      promise.reject("INTERNAL", e.message, e)
    }
  }

  @ReactMethod
  fun setChannelsVisible(visible: Boolean, promise: Promise) {
    executor.execute {
      try {
        radio?.setChannelsVisible(visible)
        promise.resolve(true)
      } catch (e: Exception) {
        promise.reject("INTERNAL", e.message, e)
      }
    }
  }

  private fun startForeground() {
    val intent = Intent(reactContext, BitchatMeshForegroundService::class.java)
    intent.putExtra(BitchatMeshForegroundService.EXTRA_CHANNEL_NAME, fgsChannel)
    intent.putExtra(BitchatMeshForegroundService.EXTRA_TITLE, fgsTitle)
    intent.putExtra(BitchatMeshForegroundService.EXTRA_BODY, fgsBody)
    intent.putExtra("pausedBody", fgsPaused)
    if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
      reactContext.startForegroundService(intent)
    } else {
      reactContext.startService(intent)
    }
  }

  private fun stopForeground() {
    val intent = Intent(reactContext, BitchatMeshForegroundService::class.java)
    intent.action = BitchatMeshForegroundService.ACTION_STOP
    try {
      reactContext.startService(intent)
    } catch (_: Exception) {
    }
    try {
      reactContext.stopService(Intent(reactContext, BitchatMeshForegroundService::class.java))
    } catch (_: Exception) {
    }
  }
}
