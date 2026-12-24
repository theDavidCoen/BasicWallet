package app.basic.wallet

import android.annotation.SuppressLint
import android.bluetooth.BluetoothAdapter
import android.bluetooth.BluetoothDevice
import android.bluetooth.BluetoothGatt
import android.bluetooth.BluetoothGattCallback
import android.bluetooth.BluetoothGattCharacteristic
import android.bluetooth.BluetoothGattDescriptor
import android.bluetooth.BluetoothManager
import android.bluetooth.BluetoothProfile
import android.content.Context
import android.os.Build
import android.os.Handler
import android.os.Looper
import android.util.Base64
import org.json.JSONObject
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicInteger

class BitchatMeshRadio(
  private val context: Context,
  private val emitStatus: () -> Unit,
  private val emitPeer: (JSONObject) -> Unit,
  private val emitPublic: (JSONObject) -> Unit,
  private val emitError: (String, String) -> Unit,
) {
  private val main = Handler(Looper.getMainLooper())
  private val links = ConcurrentHashMap<String, MeshLink>()
  private val pendingConnects = AtomicInteger(0)
  private var scanner: BitchatMeshScanner? = null
  private var advertiser: BitchatMeshAdvertiser? = null
  private var gattServer: BitchatMeshGattServer? = null
  @Volatile var running = false
    private set
  @Volatile var paused = false
    private set
  @Volatile var serverClosedByPause = false
    private set
  private var tickPosted = false

  private data class MeshLink(
    val id: String,
    val device: BluetoothDevice,
    val central: Boolean,
    var gatt: BluetoothGatt? = null,
    var characteristic: BluetoothGattCharacteristic? = null,
    var mtu: Int = 23,
    var ready: Boolean = false,
    var fallbackPosted: Boolean = false,
  )

  private fun adapter(): BluetoothAdapter? =
    (context.getSystemService(Context.BLUETOOTH_SERVICE) as? BluetoothManager)?.adapter

  @SuppressLint("MissingPermission")
  fun start(peerId: ByteArray) {
    val ad = adapter()
    if (ad == null || !ad.isEnabled) {
      emitError("BT_OFF", "Bluetooth is off")
      return
    }
    paused = false
    running = true
    openServerAndRadio(peerId)
    scheduleTick()
    emitStatus()
  }

  @SuppressLint("MissingPermission")
  private fun openServerAndRadio(peerId: ByteArray) {
    val ad = adapter() ?: return
    if (gattServer == null || gattServer?.isOpen() != true) {
      val server =
        BitchatMeshGattServer(
          context,
          onBytes = { device, bytes -> ingest(bytes, "p:${device.address}") },
          onMtu = { device, mtu -> onLinkMtu("p:${device.address}", mtu) },
          onConnected = { device -> onPeripheralConnected(device) },
          onDisconnected = { device -> dropLink("p:${device.address}") },
          onServiceReady = {
            if (running && !paused) startAdvertiseAndScan(peerId)
          },
        )
      gattServer = server
      if (!server.open()) {
        emitError("GATT_OPEN", "Could not open mesh GATT server")
        return
      }
    } else if (gattServer?.serviceReady == true) {
      startAdvertiseAndScan(peerId)
    }
    advertiser?.setPeerId(peerId)
  }

  @SuppressLint("MissingPermission")
  private fun startAdvertiseAndScan(peerId: ByteArray) {
    val ad = adapter() ?: return
    if (advertiser == null) {
      advertiser = BitchatMeshAdvertiser(ad) { code -> emitError("ADV", "advertise failed $code") }
    }
    advertiser?.setPeerId(peerId)
    advertiser?.start()
    if (scanner == null) {
      scanner =
        BitchatMeshScanner(
          ad,
          onDevice = { device, hint -> maybeConnect(device, hint) },
          onError = { code -> emitError("SCAN", "scan failed $code") },
        )
    }
    scanner?.start()
  }

  fun setChannelsVisible(visible: Boolean) {
    advertiser?.setLowLatency(visible)
  }

  @SuppressLint("MissingPermission")
  fun stop() {
    running = false
    paused = false
    scanner?.stop()
    advertiser?.stop()
    disconnectAll(forceServerClose = true)
    gattServer?.close()
    gattServer = null
    scanner = null
    advertiser = null
    serverClosedByPause = false
    emitStatus()
  }

  fun pauseForPair(): Boolean {
    if (!running) return true
    paused = true
    scanner?.stop()
    advertiser?.stop()
    val deadline = System.currentTimeMillis() + BitchatMeshUuids.PAUSE_BOUND_MS
    disconnectAll(forceServerClose = false)
    while (System.currentTimeMillis() < deadline && meshLinksStillUp()) {
      try {
        Thread.sleep(50)
      } catch (_: InterruptedException) {
        break
      }
    }
    if (meshLinksStillUp()) {
      gattServer?.close()
      serverClosedByPause = true
      links.clear()
    }
    val ok =
      !meshLinksStillUp() &&
        scanner?.isScanning() != true &&
        advertiser?.isAdvertising() != true
    emitStatus()
    return ok
  }

  fun resumeAfterPair(peerId: ByteArray) {
    if (!running) return
    paused = false
    if (serverClosedByPause || gattServer?.isOpen() != true) {
      serverClosedByPause = false
      openServerAndRadio(peerId)
      val readyDeadline = System.currentTimeMillis() + 5_000L
      while (gattServer?.serviceReady != true && System.currentTimeMillis() < readyDeadline) {
        try {
          Thread.sleep(40)
        } catch (_: InterruptedException) {
          break
        }
      }
    } else {
      startAdvertiseAndScan(peerId)
    }
    emitStatus()
  }

  private fun meshLinksStillUp(): Boolean {
    if (links.isNotEmpty()) return true
    return gattServer?.connectedDevices()?.isNotEmpty() == true
  }

  fun linkCount(): Int = links.size

  fun sendFrame(frame: ByteArray): JSONObject {
    val capJson = JSONObject(BitchatMeshNative.nativeOriginateCap())
    if (!capJson.optBoolean("ok")) return capJson
    if (capJson.optInt("readyLinkCount") == 0) {
      return JSONObject().put("ok", false).put("code", "NO_READY_LINK").put("message", "no TX-ready mesh link")
    }
    var sent = 0
    for (link in links.values) {
      if (!link.ready) continue
      val fit = JSONObject(BitchatMeshNative.nativeAssertTxFits(frame, link.id))
      if (!fit.optBoolean("ok")) continue
      if (writeOrNotify(link, frame)) sent += 1
    }
    return if (sent > 0) JSONObject().put("ok", true) else JSONObject(BitchatMeshNative.nativeOriginateCap()).let {
      JSONObject().put("ok", false).put("code", "NO_READY_LINK").put("message", "no TX-ready mesh link")
    }
  }

  fun announceNow() {
    val built = JSONObject(BitchatMeshNative.nativeBuildAnnounce())
    if (!built.optBoolean("ok")) return
    val frame = Base64.decode(built.getString("frameB64"), Base64.DEFAULT)
    sendFrame(frame)
    val sonar = JSONObject(BitchatMeshNative.nativeBuildSonarAnnounce())
    if (sonar.optBoolean("ok")) {
      sendFrame(Base64.decode(sonar.getString("frameB64"), Base64.DEFAULT))
    }
  }

  private fun scheduleTick() {
    if (tickPosted) return
    tickPosted = true
    main.post(object : Runnable {
      override fun run() {
        if (!running) {
          tickPosted = false
          return
        }
        if (!paused) {
          val tick = JSONObject(BitchatMeshNative.nativeTick(System.currentTimeMillis()))
          val actions = tick.optJSONArray("actions")
          if (actions != null) {
            for (i in 0 until actions.length()) {
              val a = actions.getJSONObject(i)
              if (a.optString("type") == "announceHint") announceNow()
            }
          }
        }
        main.postDelayed(this, 1000)
      }
    })
  }

  @SuppressLint("MissingPermission")
  private fun maybeConnect(device: BluetoothDevice, hint: ByteArray?) {
    if (!running || paused) return
    if (links.size >= BitchatMeshUuids.MAX_LINKS) return
    if (pendingConnects.get() >= BitchatMeshUuids.MAX_PENDING_CONNECTS) return
    val id = "c:${device.address}"
    if (links.containsKey(id) || links.containsKey("p:${device.address}")) return
    pendingConnects.incrementAndGet()
    val link = MeshLink(id = id, device = device, central = true)
    links[id] = link
    device.connectGatt(context, false, gattCallback(link), BluetoothDevice.TRANSPORT_LE)
  }

  private fun onPeripheralConnected(device: BluetoothDevice) {
    if (links.size >= BitchatMeshUuids.MAX_LINKS) {
      gattServer?.cancelConnection(device)
      return
    }
    val id = "p:${device.address}"
    val link = MeshLink(id = id, device = device, central = false)
    links[id] = link
    scheduleMtuFallback(link)
  }

  private fun onLinkMtu(linkId: String, mtu: Int) {
    val link = links[linkId] ?: return
    applyMtu(link, if (mtu >= 23) mtu else 23)
  }

  private fun applyMtu(link: MeshLink, mtu: Int) {
    link.mtu = mtu
    link.ready = true
    BitchatMeshNative.nativeSetLinkMtu(link.id, mtu)
    if (link.central) subscribeCentral(link)
    emitStatus()
    if (running && !paused) announceNow()
  }

  @SuppressLint("MissingPermission")
  private fun subscribeCentral(link: MeshLink) {
    val gatt = link.gatt ?: return
    val ch = link.characteristic ?: return
    gatt.setCharacteristicNotification(ch, true)
    val cccd = ch.getDescriptor(BitchatMeshUuids.CCCD) ?: return
    if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
      gatt.writeDescriptor(cccd, BluetoothGattDescriptor.ENABLE_NOTIFICATION_VALUE)
    } else {
      @Suppress("DEPRECATION")
      run {
        cccd.value = BluetoothGattDescriptor.ENABLE_NOTIFICATION_VALUE
        gatt.writeDescriptor(cccd)
      }
    }
  }

  private fun scheduleMtuFallback(link: MeshLink) {
    if (link.fallbackPosted) return
    link.fallbackPosted = true
    main.postDelayed({
      if (!link.ready && links.containsKey(link.id)) {
        applyMtu(link, 23)
      }
    }, BitchatMeshUuids.MTU_FALLBACK_MS)
  }

  private fun dropLink(linkId: String) {
    val link = links.remove(linkId) ?: return
    BitchatMeshNative.nativeClearLink(linkId)
    try {
      link.gatt?.close()
    } catch (_: Exception) {
    }
    emitStatus()
  }

  @SuppressLint("MissingPermission")
  private fun disconnectAll(forceServerClose: Boolean) {
    val snapshot = links.values.toList()
    for (link in snapshot) {
      if (link.central) {
        try {
          link.gatt?.disconnect()
        } catch (_: Exception) {
        }
      } else {
        gattServer?.cancelConnection(link.device)
      }
    }
    for (link in snapshot) {
      val waitUntil = System.currentTimeMillis() + BitchatMeshUuids.LINK_DISCONNECT_WAIT_MS
      while (System.currentTimeMillis() < waitUntil && links.containsKey(link.id)) {
        try {
          Thread.sleep(40)
        } catch (_: InterruptedException) {
          break
        }
      }
      if (!links.containsKey(link.id)) continue
      if (link.central) {
        try {
          link.gatt?.close()
        } catch (_: Exception) {
        }
      } else {
        gattServer?.cancelConnection(link.device)
      }
      BitchatMeshNative.nativeClearLink(link.id)
      links.remove(link.id)
    }
    if (forceServerClose) {
      gattServer?.close()
    }
  }

  @SuppressLint("MissingPermission")
  private fun writeOrNotify(link: MeshLink, frame: ByteArray): Boolean {
    return if (link.central) {
      val gatt = link.gatt ?: return false
      val ch = link.characteristic ?: return false
      if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
        val writeType =
          if (ch.properties and BluetoothGattCharacteristic.PROPERTY_WRITE_NO_RESPONSE != 0) {
            BluetoothGattCharacteristic.WRITE_TYPE_NO_RESPONSE
          } else {
            BluetoothGattCharacteristic.WRITE_TYPE_DEFAULT
          }
        gatt.writeCharacteristic(ch, frame, writeType) == BluetoothGatt.GATT_SUCCESS
      } else {
        @Suppress("DEPRECATION")
        run {
          ch.writeType =
            if (ch.properties and BluetoothGattCharacteristic.PROPERTY_WRITE_NO_RESPONSE != 0) {
              BluetoothGattCharacteristic.WRITE_TYPE_NO_RESPONSE
            } else {
              BluetoothGattCharacteristic.WRITE_TYPE_DEFAULT
            }
          ch.value = frame
          gatt.writeCharacteristic(ch)
        }
      }
    } else {
      gattServer?.notify(link.device, frame) == true
    }
  }

  private fun ingest(bytes: ByteArray, hint: String) {
    if (paused) return
    val json = JSONObject(BitchatMeshNative.nativeIngestFrame(bytes, System.currentTimeMillis(), hint))
    if (!json.optBoolean("ok")) return
    val actions = json.optJSONArray("actions") ?: return
    for (i in 0 until actions.length()) {
      val a = actions.getJSONObject(i)
      when (a.optString("type")) {
        "peer" -> emitPeer(a)
        "public" -> emitPublic(a)
        "relay" -> {
          val frame = Base64.decode(a.getString("frameB64"), Base64.DEFAULT)
          sendFrame(frame)
        }
      }
    }
  }

  private fun gattCallback(link: MeshLink) =
    object : BluetoothGattCallback() {
      @SuppressLint("MissingPermission")
      override fun onConnectionStateChange(gatt: BluetoothGatt, status: Int, newState: Int) {
        pendingConnects.updateAndGet { n -> if (n > 0) n - 1 else 0 }
        if (newState == BluetoothProfile.STATE_CONNECTED) {
          link.gatt = gatt
          gatt.discoverServices()
        } else if (newState == BluetoothProfile.STATE_DISCONNECTED) {
          dropLink(link.id)
        }
      }

      @SuppressLint("MissingPermission")
      override fun onServicesDiscovered(gatt: BluetoothGatt, status: Int) {
        val ch =
          gatt.getService(BitchatMeshUuids.SERVICE)?.getCharacteristic(BitchatMeshUuids.CHARACTERISTIC)
        if (ch == null) {
          gatt.disconnect()
          return
        }
        link.characteristic = ch
        val requested = gatt.requestMtu(BitchatMeshUuids.MTU_REQUEST)
        if (!requested) {
          applyMtu(link, if (link.mtu >= 23) link.mtu else 23)
        }
        scheduleMtuFallback(link)
      }

      override fun onMtuChanged(gatt: BluetoothGatt, mtu: Int, status: Int) {
        if (status == BluetoothGatt.GATT_SUCCESS) applyMtu(link, mtu) else applyMtu(link, 23)
      }

      override fun onCharacteristicChanged(
        gatt: BluetoothGatt,
        characteristic: BluetoothGattCharacteristic,
        value: ByteArray,
      ) {
        ingest(value, link.id)
      }

      @Deprecated("Deprecated in Java")
      override fun onCharacteristicChanged(
        gatt: BluetoothGatt,
        characteristic: BluetoothGattCharacteristic,
      ) {
        val value = characteristic.value ?: return
        ingest(value, link.id)
      }
    }
}
