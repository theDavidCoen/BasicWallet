package app.basic.wallet

import android.content.Intent
import android.os.Build
import android.util.Base64
import com.facebook.react.bridge.Arguments
import com.facebook.react.bridge.Promise
import com.facebook.react.bridge.ReactApplicationContext
import com.facebook.react.bridge.ReactContextBaseJavaModule
import com.facebook.react.bridge.ReactMethod
import com.facebook.react.bridge.ReadableMap
import com.facebook.react.bridge.WritableMap
import com.facebook.react.modules.core.DeviceEventManagerModule
import org.json.JSONObject
import java.util.concurrent.Executors

class BitchatMeshModule(private val reactContext: ReactApplicationContext) :
  ReactContextBaseJavaModule(reactContext) {

  companion object {
    const val NAME = "BasicBitchatMesh"
  }

  private val executor = Executors.newSingleThreadExecutor { r -> Thread(r, "bitchat-mesh") }
  private var radio: BitchatMeshRadio? = null
  private var started = false
  private var peerId: ByteArray = ByteArray(8)
  private var fgsChannel = "Basic mesh"
  private var fgsTitle = "Basic mesh"
  private var fgsBody = "Nearby mesh is active"
  private var fgsPaused = "Mesh paused for pairing"

  override fun getName(): String = NAME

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

  private fun parseOrReject(raw: String, promise: Promise): JSONObject? {
    val obj = JSONObject(raw)
    if (!obj.optBoolean("ok")) {
      promise.reject(obj.optString("code", "INTERNAL"), obj.optString("message", "native error"))
      return null
    }
    return obj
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

  private fun emitStatusNow() {
    val map = Arguments.createMap()
    val r = radio
    map.putString(
      "radio",
      when {
        r == null || !r.running -> "off"
        r.paused -> "paused"
        else -> "active"
      },
    )
    map.putBoolean("fgs", BitchatMeshForegroundService.running)
    map.putBoolean("pausedForPair", r?.paused == true)
    map.putInt("peerCount", r?.linkCount() ?: 0)
    emit("BasicBitchatMesh_onStatus", map)
  }

  @ReactMethod
  fun addListener(eventName: String) {}

  @ReactMethod
  fun removeListeners(count: Int) {}

  @ReactMethod
  fun start(opts: ReadableMap, promise: Promise) {
    executor.execute {
      try {
        val noise = hexToBytes(opts.getString("noiseSecretHex") ?: "")
        val seed = hexToBytes(opts.getString("ed25519SeedHex") ?: "")
        val nickname = opts.getString("nickname") ?: "mesh"
        val nostrHex = opts.getString("nostrPubHex") ?: ""
        val nostr = if (nostrHex.isEmpty()) ByteArray(0) else hexToBytes(nostrHex)
        fgsChannel = opts.getString("fgsChannel") ?: fgsChannel
        fgsTitle = opts.getString("fgsTitle") ?: fgsTitle
        fgsBody = opts.getString("fgsBody") ?: fgsBody
        fgsPaused = opts.getString("fgsPausedPair") ?: fgsPaused
        val initRaw = BitchatMeshNative.nativeInit(noise, seed, nickname, nostr)
        noise.fill(0)
        seed.fill(0)
        val init = parseOrReject(initRaw, promise) ?: return@execute
        peerId = hexToBytes(init.getString("peerIdHex"))
        val pins = opts.getString("tofuPinsJson")
        if (!pins.isNullOrEmpty()) {
          BitchatMeshNative.nativeTofuImport(pins)
        }
        startForeground()
        if (radio == null) {
          radio =
            BitchatMeshRadio(
              reactContext,
              emitStatus = { emitStatusNow() },
              emitPeer = { emit("BasicBitchatMesh_onPeer", jsonToMap(it)) },
              emitPublic = { emit("BasicBitchatMesh_onPublicMessage", jsonToMap(it)) },
              emitError = { code, msg ->
                val map = Arguments.createMap()
                map.putString("code", code)
                map.putString("message", msg)
                emit("BasicBitchatMesh_onRadioError", map)
              },
            )
        }
        radio?.start(peerId)
        started = true
        emitStatusNow()
        promise.resolve(jsonToMap(init))
      } catch (e: Exception) {
        promise.reject("START_FAIL", e.message, e)
      }
    }
  }

  @ReactMethod
  fun stop(promise: Promise) {
    executor.execute {
      try {
        radio?.stop()
        BitchatMeshNative.nativeShutdown()
        stopForeground()
        started = false
        emitStatusNow()
        promise.resolve(true)
      } catch (e: Exception) {
        promise.reject("STOP_FAIL", e.message, e)
      }
    }
  }

  @ReactMethod
  fun setNickname(nickname: String, promise: Promise) {
    executor.execute {
      val obj = parseOrReject(BitchatMeshNative.nativeSetNickname(nickname), promise) ?: return@execute
      radio?.announceNow()
      promise.resolve(jsonToMap(obj))
    }
  }

  @ReactMethod
  fun sendPublic(text: String, promise: Promise) {
    executor.execute {
      val built = JSONObject(BitchatMeshNative.nativeBuildPublicMessage(text))
      if (!built.optBoolean("ok")) {
        promise.reject(built.optString("code", "INTERNAL"), built.optString("message", "send failed"))
        return@execute
      }
      val frame = Base64.decode(built.getString("frameB64"), Base64.DEFAULT)
      val sent = radio?.sendFrame(frame)
      if (sent == null || !sent.optBoolean("ok")) {
        promise.reject(sent?.optString("code") ?: "NO_READY_LINK", sent?.optString("message") ?: "send failed")
        return@execute
      }
      promise.resolve(true)
    }
  }

  @ReactMethod
  fun getStatus(promise: Promise) {
    executor.execute {
      val map = Arguments.createMap()
      val r = radio
      map.putString(
        "radio",
        when {
          r == null || !r.running -> "off"
          r.paused -> "paused"
          else -> "active"
        },
      )
      map.putBoolean("fgs", BitchatMeshForegroundService.running)
      map.putBoolean("pausedForPair", r?.paused == true)
      map.putInt("peerCount", r?.linkCount() ?: 0)
      map.putBoolean("started", started)
      val cap = JSONObject(BitchatMeshNative.nativeOriginateCap())
      if (cap.optBoolean("ok")) {
        map.putInt("originateCapBytes", cap.optInt("originateCapBytes"))
        map.putInt("readyLinkCount", cap.optInt("readyLinkCount"))
      }
      promise.resolve(map)
    }
  }

  @ReactMethod
  fun pauseForPair(promise: Promise) {
    executor.execute {
      try {
        val r = radio
        if (!started || r == null || !r.running) {
          promise.resolve(true)
          return@execute
        }
        BitchatMeshForegroundService.pausedForPair = true
        startForeground()
        val ok = r.pauseForPair()
        emitStatusNow()
        if (!ok) {
          promise.reject("PAUSE_FAIL", "mesh radio did not pause within 10 seconds")
        } else {
          promise.resolve(true)
        }
      } catch (e: Exception) {
        promise.reject("PAUSE_FAIL", e.message, e)
      }
    }
  }

  @ReactMethod
  fun resumeAfterPair(promise: Promise) {
    executor.execute {
      try {
        BitchatMeshForegroundService.pausedForPair = false
        if (started) startForeground()
        radio?.resumeAfterPair(peerId)
        emitStatusNow()
        promise.resolve(true)
      } catch (_: Exception) {
        promise.resolve(true)
      }
    }
  }

  @ReactMethod
  fun setNpub(nostrPubHex: String, promise: Promise) {
    executor.execute {
      val bytes = if (nostrPubHex.isEmpty()) ByteArray(0) else hexToBytes(nostrPubHex)
      val obj = parseOrReject(BitchatMeshNative.nativeSetNpub(bytes), promise) ?: return@execute
      bytes.fill(0)
      promise.resolve(jsonToMap(obj))
    }
  }

  @ReactMethod
  fun setChannelsVisible(visible: Boolean, promise: Promise) {
    executor.execute {
      radio?.setChannelsVisible(visible)
      promise.resolve(true)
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
