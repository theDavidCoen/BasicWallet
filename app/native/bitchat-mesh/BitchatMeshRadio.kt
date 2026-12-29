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
import android.util.Log
import org.json.JSONArray
import org.json.JSONObject
import java.util.ArrayDeque
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.CountDownLatch
import java.util.concurrent.Executor
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicInteger

class BitchatMeshRadio(
  private val context: Context,
  private val executor: Executor,
  private val emitStatus: () -> Unit,
  private val emitPeer: (JSONObject) -> Unit,
  private val emitPublic: (JSONObject) -> Unit,
  private val emitError: (String, String) -> Unit,
  private val emitAction: (JSONObject) -> Unit = {},
) {
  private val main = Handler(Looper.getMainLooper())
  private val links = ConcurrentHashMap<String, MeshLink>()
  private val peripheralPendingOsDisconnects = ConcurrentHashMap<String, ArrayDeque<Long>>()
  private val PENDING_OS_DISCONNECT_TTL_MS = 2_500L
  private val rssiByPeer = ConcurrentHashMap<String, Int>()
  private val hintByAddress = ConcurrentHashMap<String, String>()
  private val peripheralNotifyOwner = ConcurrentHashMap<String, MeshLink>()
  private val peripheralNotifyDrain = ConcurrentHashMap<String, PeripheralNotifyDrain>()
  private val peripheralNotifyDrainTimeouts = ConcurrentHashMap<String, Runnable>()
  private val pendingMtu = ConcurrentHashMap<String, Int>()
  private val centralSetupTimeouts = ConcurrentHashMap<String, Runnable>()
  private val peripheralSubscribeTimeouts = ConcurrentHashMap<String, Runnable>()
  private val PERIPHERAL_NOTIFY_DRAIN_MS = 2_000L
  private val pendingConnects = AtomicInteger(0)
  private val reservedSlots = AtomicInteger(0)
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
  private var lastPeerId: ByteArray = ByteArray(8)
  private val txQueue = BitchatMeshTxQueue(
    startWrite = { linkId, frame, fragment -> startLinkWrite(linkId, frame, fragment) },
    onFail = { transferId -> failPendingTransfer(transferId) },
    onSent = { transferId, fragmentIndex -> noteTransferFragmentSent(transferId, fragmentIndex) },
    onLinkTimeout = { _, token ->
      val captured = token as? MeshLink
      captured?.let { link ->
        if (links[link.id] === link) {
          link.closing = true
          link.ready = false
        }
      }
      post {
        if (captured != null) onLinkTimeout(captured)
      }
    },
  )

  private data class MeshLink(
    val id: String,
    val device: BluetoothDevice,
    val central: Boolean,
    var gatt: BluetoothGatt? = null,
    var characteristic: BluetoothGattCharacteristic? = null,
    var mtu: Int = 23,
    var ready: Boolean = false,
    var fallbackPosted: Boolean = false,
    var hintPeerId: ByteArray? = null,
    var connectSettled: Boolean = false,
    var closing: Boolean = false,
    var subscribed: Boolean = false,
    var subscribeStarted: Boolean = false,
    var mtuApplied: Boolean = false,
    val createdAtMs: Long = System.currentTimeMillis(),
  )

  private data class PendingTx(val frame: ByteArray, val transferId: String?, val fragmentIndex: Int)
  private data class TransferProgress(
    val total: Int,
    val written: BooleanArray,
    var sent: Int = 0,
    var lastEmitMs: Long = 0,
    var emitPosted: Boolean = false,
  )
  private val transferProgress = HashMap<String, TransferProgress>()

  private data class PeripheralNotifyDrain(
    val owner: MeshLink,
    var callbackDrained: Boolean = false,
    var disconnected: Boolean = false,
  )

  private val pendingUntilReady = ArrayDeque<PendingTx>()

  private fun post(work: () -> Unit) {
    executor.execute {
      try {
        work()
      } catch (e: Exception) {
        Log.d("BitchatMesh", "mesh executor ${e.javaClass.simpleName}")
      }
    }
  }

  private fun onMesh(work: () -> Unit) {
    if (Thread.currentThread().name == "bitchat-mesh") {
      work()
      return
    }
    val done = CountDownLatch(1)
    executor.execute {
      try {
        work()
      } catch (e: Exception) {
        Log.d("BitchatMesh", "mesh executor ${e.javaClass.simpleName}")
      } finally {
        done.countDown()
      }
    }
    try {
      done.await(2, TimeUnit.SECONDS)
    } catch (_: InterruptedException) {
    }
  }

  private fun adapter(): BluetoothAdapter? =
    (context.getSystemService(Context.BLUETOOTH_SERVICE) as? BluetoothManager)?.adapter

  private fun bluetoothManager(): BluetoothManager? =
    context.getSystemService(Context.BLUETOOTH_SERVICE) as? BluetoothManager

  @SuppressLint("MissingPermission")
  fun start(peerId: ByteArray): String? {
    val ad = adapter()
    if (ad == null || !ad.isEnabled) {
      emitError("BT_OFF", "Bluetooth is off")
      return "BT_OFF"
    }
    lastPeerId = peerId.copyOf()
    paused = false
    running = true
    val opened = openServerAndRadio(peerId)
    if (opened != null) {
      running = false
      return opened
    }
    scheduleTick()
    emitStatus()
    return null
  }

  @SuppressLint("MissingPermission")
  private fun openServerAndRadio(peerId: ByteArray): String? {
    adapter() ?: return "BT_OFF"
    if (gattServer == null || gattServer?.isOpen() != true) {
      val server =
        BitchatMeshGattServer(
          context,
          onBytes = { device, bytes ->
            if (bytes.size > BitchatMeshUuids.MAX_FRAME_BYTES) return@BitchatMeshGattServer
            val copy = bytes.copyOf()
            post { ingest(copy, "p:${device.address}") }
          },
          onMtu = { device, mtu -> post { onPeripheralMtu(device, mtu) } },
          onConnected = { device -> post { onPeripheralConnected(device) } },
          onDisconnected = { device ->
            post {
              prunePendingOsDisconnects()
              if (consumePendingOsDisconnect(device.address)) {
                onPeripheralNotifyDisconnected(device.address)
                return@post
              }
              val id = "p:${device.address}"
              val link = links[id]
              if (link != null && !link.central && link.device.address == device.address) {
                dropLink(link, fromOsDisconnect = true)
              }
              onPeripheralNotifyDisconnected(device.address)
            }
          },
          onNotifySent = { device, ok ->
            post {
              val address = device.address
              val drain = peripheralNotifyDrain[address]
              if (drain != null) {
                drain.callbackDrained = true
                finishPeripheralNotifyDrain(address)
                return@post
              }
              val owner = peripheralNotifyOwner.remove(address) ?: return@post
              val current = links["p:$address"]
              if (current !== owner || current.closing) return@post
              txQueue.onComplete(current.id, ok)
            }
          },
          onSubscribed = { device, enabled -> post { onPeripheralSubscribed(device, enabled) } },
          onServiceReady = {
            post {
              if (running && !paused && gattServer?.serviceReady == true) {
                startAdvertiseAndScan(peerId)
              }
            }
          },
        )
      gattServer = server
      if (!server.open()) {
        emitError("GATT_OPEN", "Could not open mesh GATT server")
        return "GATT_OPEN"
      }
    } else if (gattServer?.serviceReady == true) {
      startAdvertiseAndScan(peerId)
    }
    advertiser?.setPeerId(peerId)
    return null
  }

  @SuppressLint("MissingPermission")
  private fun startAdvertiseAndScan(peerId: ByteArray) {
    if (!running || paused) return
    if (gattServer?.isOpen() != true || gattServer?.serviceReady != true) return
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
          onDevice = { device, hint, rssi ->
            post {
              noteScanRssi(device.address, hint, rssi)
              maybeConnect(device, hint)
            }
          },
          onError = { code -> emitError("SCAN", "scan failed $code") },
        )
    }
    scanner?.start()
  }

  fun radioLive(): Boolean =
    running &&
      !paused &&
      gattServer?.isOpen() == true &&
      gattServer?.serviceReady == true &&
      scanner?.isScanning() == true &&
      advertiser?.isAdvertising() == true

  fun setChannelsVisible(visible: Boolean) {
    advertiser?.setLowLatency(visible)
  }

  @SuppressLint("MissingPermission")
  fun stop() {
    onMesh {
      running = false
      paused = false
      txQueue.clearAll()
      clearPendingUntilReady()
      try {
        val dropped = parseNative(BitchatMeshNative.nativeDropSessions())
        dispatchActions(dropped?.optJSONArray("actions"))
      } catch (_: Exception) {
      }
      scanner?.stop()
      advertiser?.stop()
      beginDisconnectAll()
    }
    val waitUntil = System.currentTimeMillis() + BitchatMeshUuids.LINK_DISCONNECT_WAIT_MS
    while (System.currentTimeMillis() < waitUntil && meshLinksStillUp()) {
      sleepQuiet(40)
    }
    onMesh {
      if (meshLinksStillUp()) forceCloseRemainingLinks()
      gattServer?.close()
      gattServer = null
      scanner = null
      advertiser = null
      serverClosedByPause = false
      pendingMtu.clear()
      for (id in links.keys.toList()) {
        dropLink(id)
      }
      clearPeripheralNotifyDrain()
      peripheralPendingOsDisconnects.clear()
      reservedSlots.set(0)
      emitStatus()
    }
  }

  fun pauseForPair(): Boolean {
    if (!running) return true
    val deadline = System.currentTimeMillis() + BitchatMeshUuids.PAUSE_BOUND_MS
    onMesh {
      paused = true
      promotePausedPendingOsDisconnects()
      txQueue.clearAll()
      clearPendingUntilReady()
      try {
        val dropped = parseNative(BitchatMeshNative.nativeDropSessions())
        dispatchActions(dropped?.optJSONArray("actions"))
      } catch (_: Exception) {
      }
      scanner?.stop()
      advertiser?.stop()
      beginDisconnectAll(Long.MAX_VALUE)
    }
    val forceAt = System.currentTimeMillis() + BitchatMeshUuids.LINK_DISCONNECT_WAIT_MS
    while (System.currentTimeMillis() < forceAt && meshLinksStillUp()) {
      sweepVerifiedDownLinks()
      sleepQuiet(40)
    }
    if (meshLinksStillUp()) {
      onMesh { forceCloseRemainingLinks() }
    }
    if (meshLinksStillUp() && hasPeripheralLink()) {
      onMesh { closeServerForPause() }
    }
    while (System.currentTimeMillis() < deadline && meshLinksStillUp()) {
      sweepVerifiedDownLinks()
      sleepQuiet(40)
    }
    val ok =
      !meshLinksStillUp() &&
        scanner?.isScanning() != true &&
        advertiser?.isAdvertising() != true
    onMesh {
      clearPeripheralNotifyDrain()
    }
    emitStatus()
    return ok
  }

  fun resumeAfterPair(peerId: ByteArray): Boolean {
    if (!running) return true
    lastPeerId = peerId.copyOf()
    var opened: String? = null
    onMesh {
      paused = false
      if (serverClosedByPause || gattServer?.isOpen() != true) {
        serverClosedByPause = false
        opened = openServerAndRadio(peerId)
      }
    }
    if (opened != null) {
      onMesh {
        paused = true
        emitStatus()
      }
      return false
    }
    val readyDeadline = System.currentTimeMillis() + 5_000L
    while (gattServer?.serviceReady != true && System.currentTimeMillis() < readyDeadline) {
      sleepQuiet(40)
    }
    if (gattServer?.serviceReady != true) {
      emitError("GATT_OPEN", "mesh GATT server did not become ready")
      onMesh {
        paused = true
        emitStatus()
      }
      return false
    }
    onMesh {
      startAdvertiseAndScan(peerId)
      emitStatus()
    }
    val liveDeadline = System.currentTimeMillis() + 2_000L
    while (!radioLive() && System.currentTimeMillis() < liveDeadline) {
      sleepQuiet(40)
    }
    if (!radioLive()) {
      emitError("GATT_OPEN", "mesh radio did not resume")
      onMesh {
        paused = true
        scanner?.stop()
        advertiser?.stop()
        emitStatus()
      }
      return false
    }
    onMesh {
      stampPausedPendingOsDisconnects()
    }
    return true
  }

  fun meshLinksStillUp(): Boolean {
    sweepVerifiedDownLinks()
    if (links.values.any { linkStillConnected(it) }) return true
    val leftovers = gattServer?.connectedDevices().orEmpty()
    for (device in leftovers) {
      if (deviceStillConnected(device)) return true
      gattServer?.forgetDisconnected(device)
    }
    return false
  }

  @SuppressLint("MissingPermission")
  private fun linkStillConnected(link: MeshLink): Boolean = deviceStillConnected(link.device)

  @SuppressLint("MissingPermission")
  private fun deviceStillConnected(device: BluetoothDevice): Boolean {
    val mgr = bluetoothManager() ?: return true
    return try {
      mgr.getConnectionState(device, BluetoothProfile.GATT) == BluetoothProfile.STATE_CONNECTED
    } catch (_: Exception) {
      true
    }
  }

  private fun sweepVerifiedDownLinks() {
    val down =
      links.values
        .filter { link -> link.closing && !linkStillConnected(link) }
        .toList()
    onMesh {
      prunePendingOsDisconnects()
      for (link in down) {
        dropLink(link)
      }
    }
  }

  private fun hasPeripheralLink(): Boolean = links.values.any { !it.central }

  fun linkCount(): Int = links.size

  fun sendFrame(frame: ByteArray): JSONObject {
    val capJson = parseNative(BitchatMeshNative.nativeOriginateCap())
      ?: return JSONObject().put("ok", false).put("code", "INTERNAL").put("message", "native cap parse failed")
    if (!capJson.optBoolean("ok")) return capJson
    if (capJson.optInt("readyLinkCount") == 0 || links.values.none { it.ready }) {
      bufferUntilReady(frame, null)
      return JSONObject().put("ok", false).put("code", "NO_READY_LINK").put("message", "no TX-ready mesh link")
    }
    var sent = 0
    var busy = false
    val fragment = frame.size > 1 && frame[1] == 0x20.toByte()
    for (link in links.values) {
      if (!link.ready) continue
      val fit = parseNative(BitchatMeshNative.nativeAssertTxFits(frame, link.id)) ?: continue
      if (!fit.optBoolean("ok")) continue
      logPacket("tx", frame)
      if (txQueue.enqueue(link.id, frame, null, fragment)) sent += 1 else busy = true
    }
    if (sent == 0 && !busy) {
      bufferUntilReady(frame, null)
    }
    return when {
      sent > 0 -> JSONObject().put("ok", true)
      busy -> JSONObject().put("ok", false).put("code", "MESH_BUSY").put("message", "mesh TX queue is full")
      else -> JSONObject().put("ok", false).put("code", "NO_READY_LINK").put("message", "no TX-ready mesh link")
    }
  }

  fun enqueueFrames(frames: JSONArray, transferId: String?) {
    post {
      if (!transferId.isNullOrEmpty() && frames.length() > 0) {
        transferProgress[transferId] = TransferProgress(frames.length(), BooleanArray(frames.length()))
      }
      for (i in 0 until frames.length()) {
        try {
          val frame = Base64.decode(frames.getString(i), Base64.DEFAULT)
          sendFrameQueued(frame, transferId, i)
        } catch (_: Exception) {
        }
      }
    }
  }

  fun announceNow() {
    val built = parseNative(BitchatMeshNative.nativeBuildAnnounce()) ?: return
    if (!built.optBoolean("ok")) return
    val frame = Base64.decode(built.getString("frameB64"), Base64.DEFAULT)
    sendFrame(frame)
    val sonar = parseNative(BitchatMeshNative.nativeBuildSonarAnnounce()) ?: return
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
        post {
          if (!paused) {
            if (gattServer?.isOpen() != true || gattServer?.serviceReady != true) {
              openServerAndRadio(lastPeerId)
            } else if (scanner?.isScanning() != true || advertiser?.isAdvertising() != true) {
              startAdvertiseAndScan(lastPeerId)
            }
            val tick = parseNative(BitchatMeshNative.nativeTick(System.currentTimeMillis()))
            dispatchActions(tick?.optJSONArray("actions"))
          }
        }
        main.postDelayed(this, 1000)
      }
    })
  }

  private fun noteScanRssi(address: String, hint: ByteArray?, rssi: Int) {
    if (hint == null || hint.size != 8) return
    val peerIdHex = hint.joinToString("") { b -> "%02x".format(b) }
    hintByAddress[address] = peerIdHex
    rssiByPeer[peerIdHex] = rssi
    try {
      emitPeer(
        JSONObject()
          .put("peerIdHex", peerIdHex)
          .put("rssi", rssi)
          .put("rssiOnly", true),
      )
    } catch (_: Exception) {
    }
  }

  @SuppressLint("MissingPermission")
  private fun maybeConnect(device: BluetoothDevice, hint: ByteArray?) {
    if (!running || paused) return
    if (hint != null && hint.size == 8) {
      val match = links.values.firstOrNull { existing -> existing.hintPeerId?.contentEquals(hint) == true }
      if (match != null) {
        // Pre-announce dual-link collapse: the 8-byte scan hint already matches a live link.
        return
      }
    }
    if (links.containsKey("c:${device.address}")) return
    val peripheral = links["p:${device.address}"]
    if (peripheral != null) {
      if (peripheral.subscribed && peripheral.ready) return
      if (!peripheral.subscribed) {
        if (System.currentTimeMillis() - peripheral.createdAtMs < BitchatMeshUuids.PERIPHERAL_SUBSCRIBE_GRACE_MS) {
          return
        }
        releaseUnsubscribedPeripheral(peripheral)
      } else {
        return
      }
    }
    if (!reserveSlot()) return
    if (pendingConnects.get() >= BitchatMeshUuids.MAX_PENDING_CONNECTS) {
      releaseSlot()
      return
    }
    pendingConnects.incrementAndGet()
    val id = "c:${device.address}"
    val link = MeshLink(id = id, device = device, central = true, hintPeerId = hint?.copyOf())
    links[id] = link
    txQueue.bindToken(id, link)
    Log.d("BitchatMesh", "central connect")
    val gatt = device.connectGatt(context, false, gattCallback(link), BluetoothDevice.TRANSPORT_LE)
    if (gatt == null) {
      dropLink(link)
      return
    }
    link.gatt = gatt
    scheduleCentralSetupTimeout(link)
  }

  private fun onPeripheralConnected(device: BluetoothDevice) {
    if (!running || paused) {
      cancelPeripheralConnection(device, if (paused) Long.MAX_VALUE else PENDING_OS_DISCONNECT_TTL_MS)
      return
    }
    val id = "p:${device.address}"
    if (links.containsKey(id)) return
    if (links.containsKey("c:${device.address}")) {
      cancelPeripheralConnection(device, if (paused) Long.MAX_VALUE else PENDING_OS_DISCONNECT_TTL_MS)
      return
    }
    if (!reserveSlot()) {
      cancelPeripheralConnection(device)
      return
    }
    val hintMatch =
      links.values.firstOrNull { existing ->
        existing.central && existing.device.address == device.address
      }
    if (hintMatch != null) {
      cancelPeripheralConnection(device)
      releaseSlot()
      return
    }
    val link = MeshLink(id = id, device = device, central = false)
    pendingMtu.remove(device.address)?.let { link.mtu = it }
    link.subscribed = gattServer?.isSubscribed(device) == true
    links[id] = link
    txQueue.bindToken(id, link)
    Log.d("BitchatMesh", "peripheral link up")
    schedulePeripheralSubscribeTimeout(link)
    if (link.mtu > 23) {
      applyMtu(link, link.mtu)
    } else {
      scheduleMtuFallback(link)
    }
  }

  private fun onPeripheralMtu(device: BluetoothDevice, mtu: Int) {
    val id = "p:${device.address}"
    val link = links[id]
    if (link == null) {
      pendingMtu[device.address] = if (mtu >= 23) mtu else 23
      return
    }
    applyMtu(link, if (mtu >= 23) mtu else 23)
  }

  private fun applyMtu(link: MeshLink, mtu: Int) {
    link.mtu = mtu
    link.mtuApplied = true
    if (link.ready) publishLinkMtu(link)
    if (link.central) {
      subscribeCentral(link)
    } else if (link.subscribed) {
      markPeripheralReady(link)
    } else {
      Log.d("BitchatMesh", "peripheral wait subscribe")
      emitStatus()
    }
  }

  private fun publishLinkMtu(link: MeshLink) {
    try {
      BitchatMeshNative.nativeSetLinkMtu(link.id, link.mtu)
    } catch (e: Exception) {
      Log.d("BitchatMesh", "set mtu ${e.javaClass.simpleName}")
    }
  }

  private fun onPeripheralSubscribed(device: BluetoothDevice, enabled: Boolean) {
    val id = "p:${device.address}"
    var link = links[id]
    if (link == null) {
      if (!enabled || !running || paused) return
      val central = links["c:${device.address}"]
      if (central?.ready == true) return
      if (central != null && !central.ready) {
        dropLink(central)
      }
      if (!reserveSlot()) {
        cancelPeripheralConnection(device)
        return
      }
      link = MeshLink(id = id, device = device, central = false, subscribed = true)
      pendingMtu.remove(device.address)?.let { link.mtu = it }
      links[id] = link
      txQueue.bindToken(id, link)
      Log.d("BitchatMesh", "peripheral link up")
      if (link.mtu > 23) {
        applyMtu(link, link.mtu)
      } else {
        scheduleMtuFallback(link)
      }
      return
    }
    link.subscribed = enabled
    if (enabled) {
      cancelPeripheralSubscribeTimeout(link.id)
      if (link.mtu >= 23) markPeripheralReady(link)
    } else {
      link.ready = false
    }
  }

  private fun markPeripheralReady(link: MeshLink) {
    if (peripheralNotifyDrain.containsKey(link.device.address)) {
      Log.d("BitchatMesh", "peripheral wait stale notify")
      return
    }
    link.ready = true
    try {
      BitchatMeshNative.nativeSetLinkMtu(link.id, link.mtu)
    } catch (e: Exception) {
      Log.d("BitchatMesh", "set mtu ${e.javaClass.simpleName}")
    }
    flushPendingUntilReady()
    emitStatus()
    if (running && !paused) announceNow()
  }

  @SuppressLint("MissingPermission")
  private fun subscribeCentral(link: MeshLink) {
    if (link.subscribeStarted || link.closing) return
    val gatt = link.gatt
    val ch = link.characteristic
    if (gatt == null || ch == null) {
      dropLink(link)
      return
    }
    link.subscribeStarted = true
    try {
      gatt.setCharacteristicNotification(ch, true)
      val cccd = ch.getDescriptor(BitchatMeshUuids.CCCD)
      if (cccd == null) {
        markCentralReady(link)
        return
      }
      val started =
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
          gatt.writeDescriptor(cccd, BluetoothGattDescriptor.ENABLE_NOTIFICATION_VALUE) ==
            BluetoothGatt.GATT_SUCCESS
        } else {
          @Suppress("DEPRECATION")
          run {
            cccd.value = BluetoothGattDescriptor.ENABLE_NOTIFICATION_VALUE
            gatt.writeDescriptor(cccd)
          }
        }
      Log.d("BitchatMesh", if (started) "central subscribe" else "central subscribe failed")
      if (!started) dropLink(link)
    } catch (e: Exception) {
      Log.d("BitchatMesh", "central subscribe ${e.javaClass.simpleName}")
      dropLink(link)
    }
  }

  private fun markCentralReady(link: MeshLink) {
    if (links[link.id] !== link || link.closing) return
    link.subscribed = true
    link.ready = true
    try {
      BitchatMeshNative.nativeSetLinkMtu(link.id, link.mtu)
    } catch (e: Exception) {
      Log.d("BitchatMesh", "set mtu ${e.javaClass.simpleName}")
    }
    cancelCentralSetupTimeout(link.id)
    flushPendingUntilReady()
    emitStatus()
    if (running && !paused) announceNow()
  }

  private fun scheduleMtuFallback(link: MeshLink) {
    if (link.fallbackPosted) return
    link.fallbackPosted = true
    main.postDelayed({
      post {
        if (links[link.id] === link && !link.closing && !link.mtuApplied) {
          applyMtu(link, 23)
        }
      }
    }, BitchatMeshUuids.MTU_FALLBACK_MS)
  }

  private fun scheduleCentralSetupTimeout(link: MeshLink) {
    cancelCentralSetupTimeout(link.id)
    val timeout =
      Runnable {
        post {
          val current = links[link.id]
          if (current === link && !link.ready) {
            Log.d("BitchatMesh", "central setup timeout")
            dropLink(link)
          }
        }
      }
    centralSetupTimeouts[link.id] = timeout
    main.postDelayed(timeout, BitchatMeshUuids.CENTRAL_SETUP_TIMEOUT_MS)
  }

  private fun cancelCentralSetupTimeout(linkId: String) {
    centralSetupTimeouts.remove(linkId)?.let { main.removeCallbacks(it) }
  }

  private fun schedulePeripheralSubscribeTimeout(link: MeshLink) {
    cancelPeripheralSubscribeTimeout(link.id)
    val timeout =
      Runnable {
        post {
          val current = links[link.id]
          if (current === link && !link.subscribed) {
            Log.d("BitchatMesh", "peripheral subscribe timeout")
            releaseUnsubscribedPeripheral(link)
          }
        }
      }
    peripheralSubscribeTimeouts[link.id] = timeout
    main.postDelayed(timeout, BitchatMeshUuids.PERIPHERAL_SUBSCRIBE_TIMEOUT_MS)
  }

  private fun cancelPeripheralSubscribeTimeout(linkId: String) {
    peripheralSubscribeTimeouts.remove(linkId)?.let { main.removeCallbacks(it) }
  }

  @SuppressLint("MissingPermission")
  private fun releaseUnsubscribedPeripheral(link: MeshLink) {
    if (link.central || link.subscribed) return
    if (links[link.id] !== link) return
    cancelPeripheralConnection(link.device)
    dropLink(link)
  }

  @SuppressLint("MissingPermission")
  private fun onLinkTimeout(link: MeshLink) {
    if (links[link.id] !== link) return
    Log.d("BitchatMesh", "tx timeout reset link")
    link.closing = true
    if (link.central) {
      try {
        link.gatt?.disconnect()
      } catch (_: Exception) {
      }
    } else {
      cancelPeripheralConnection(link.device)
    }
    dropLink(link)
    if (!link.central) onPeripheralNotifyDisconnected(link.device.address)
  }

  private fun dropLink(link: MeshLink, fromOsDisconnect: Boolean = false, expectOsDisconnect: Boolean = false) {
    if (links[link.id] !== link) {
      settleConnect(link)
      return
    }
    dropLink(link.id, fromOsDisconnect, expectOsDisconnect)
  }

  private fun dropLink(linkId: String, fromOsDisconnect: Boolean = false, expectOsDisconnect: Boolean = false) {
    cancelCentralSetupTimeout(linkId)
    cancelPeripheralSubscribeTimeout(linkId)
    txQueue.clearLink(linkId)
    val link = links.remove(linkId) ?: return
    if (!link.central) {
      beginPeripheralNotifyDrain(link)
    }
    Log.d("BitchatMesh", if (link.central) "central disconnect" else "peripheral disconnect")
    releaseSlot()
    settleConnect(link)
    try {
      BitchatMeshNative.nativeClearLink(linkId)
    } catch (_: Exception) {
    }
    try {
      link.gatt?.close()
    } catch (_: Exception) {
    }
    emitStatus()
  }

  @SuppressLint("MissingPermission")
  private fun cancelPeripheralConnection(
    device: BluetoothDevice,
    ttlMs: Long = PENDING_OS_DISCONNECT_TTL_MS,
  ) {
    try {
      gattServer?.cancelConnection(device)
    } catch (_: Exception) {
    }
    enqueuePendingOsDisconnect(device.address, ttlMs)
  }

  private fun prunePendingOsDisconnects(nowMs: Long = System.currentTimeMillis()) {
    for (addr in peripheralPendingOsDisconnects.keys.toList()) {
      val queue = peripheralPendingOsDisconnects[addr] ?: continue
      while (queue.isNotEmpty() && queue.first() <= nowMs) {
        queue.removeFirst()
      }
      if (queue.isEmpty()) peripheralPendingOsDisconnects.remove(addr)
    }
  }

  private fun enqueuePendingOsDisconnect(
    address: String,
    ttlMs: Long = PENDING_OS_DISCONNECT_TTL_MS,
  ) {
    prunePendingOsDisconnects()
    val queue = peripheralPendingOsDisconnects.getOrPut(address) { ArrayDeque() }
    val expiry = if (ttlMs == Long.MAX_VALUE) Long.MAX_VALUE else System.currentTimeMillis() + ttlMs
    queue.addLast(expiry)
  }

  private fun promotePausedPendingOsDisconnects(nowMs: Long = System.currentTimeMillis()) {
    prunePendingOsDisconnects(nowMs)
    for (addr in peripheralPendingOsDisconnects.keys.toList()) {
      val queue = peripheralPendingOsDisconnects[addr] ?: continue
      repeat(queue.size) {
        val expiresAt = queue.removeFirst()
        queue.addLast(if (expiresAt != Long.MAX_VALUE) Long.MAX_VALUE else expiresAt)
      }
    }
  }

  private fun stampPausedPendingOsDisconnects(nowMs: Long = System.currentTimeMillis()) {
    val stamped = nowMs + PENDING_OS_DISCONNECT_TTL_MS
    for (addr in peripheralPendingOsDisconnects.keys.toList()) {
      val queue = peripheralPendingOsDisconnects[addr] ?: continue
      repeat(queue.size) {
        val expiresAt = queue.removeFirst()
        queue.addLast(if (expiresAt == Long.MAX_VALUE) stamped else expiresAt)
      }
    }
  }

  private fun consumePendingOsDisconnect(address: String): Boolean {
    prunePendingOsDisconnects()
    val queue = peripheralPendingOsDisconnects[address] ?: return false
    if (queue.isEmpty()) {
      peripheralPendingOsDisconnects.remove(address)
      return false
    }
    queue.removeFirst()
    if (queue.isEmpty()) peripheralPendingOsDisconnects.remove(address)
    return true
  }

  private fun beginPeripheralNotifyDrain(link: MeshLink) {
    val address = link.device.address
    val owner = peripheralNotifyOwner[address] ?: return
    if (owner !== link) return
    if (peripheralNotifyDrain.containsKey(address)) return
    peripheralNotifyDrain[address] = PeripheralNotifyDrain(owner = link)
    val timeout =
      Runnable {
        post { finishPeripheralNotifyDrain(address) }
      }
    peripheralNotifyDrainTimeouts[address] = timeout
    main.postDelayed(timeout, PERIPHERAL_NOTIFY_DRAIN_MS)
    Log.d("BitchatMesh", "peripheral notify drain")
  }

  private fun onPeripheralNotifyDisconnected(address: String) {
    val drain = peripheralNotifyDrain[address] ?: return
    drain.disconnected = true
    if (drain.callbackDrained) finishPeripheralNotifyDrain(address)
  }

  private fun finishPeripheralNotifyDrain(address: String) {
    peripheralNotifyDrainTimeouts.remove(address)?.let { main.removeCallbacks(it) }
    peripheralNotifyDrain.remove(address) ?: return
    peripheralNotifyOwner.remove(address)
    val current = links["p:$address"]
    if (current != null && !current.closing && current.subscribed) {
      markPeripheralReady(current)
    }
  }

  private fun clearPeripheralNotifyDrain() {
    for (timeout in peripheralNotifyDrainTimeouts.values) {
      main.removeCallbacks(timeout)
    }
    peripheralNotifyDrainTimeouts.clear()
    peripheralNotifyDrain.clear()
    peripheralNotifyOwner.clear()
  }

  @SuppressLint("MissingPermission")
  private fun beginDisconnectAll(ttlMs: Long = PENDING_OS_DISCONNECT_TTL_MS) {
    for (link in links.values) {
      link.closing = true
      if (link.central) {
        try {
          link.gatt?.disconnect()
        } catch (_: Exception) {
        }
      } else {
        cancelPeripheralConnection(link.device, ttlMs)
      }
    }
  }

  @SuppressLint("MissingPermission")
  private fun forceCloseRemainingLinks() {
    for (link in links.values.toList()) {
      if (!linkStillConnected(link) && !links.containsKey(link.id)) continue
      if (link.central) {
        try {
          link.gatt?.close()
        } catch (_: Exception) {
        }
      } else if (link.closing) {
        try {
          gattServer?.cancelConnection(link.device)
        } catch (_: Exception) {
        }
      } else {
        cancelPeripheralConnection(link.device)
      }
      if (!linkStillConnected(link)) {
        dropLink(link)
      }
    }
  }

  private fun closeServerForPause() {
    gattServer?.close()
    serverClosedByPause = true
    for (link in links.values.filter { !it.central }) {
      link.closing = true
    }
  }

  @SuppressLint("MissingPermission")
  private fun writeOrNotify(link: MeshLink, frame: ByteArray): Boolean {
    return try {
        if (link.central) {
        val gatt = link.gatt ?: return false
        val ch = link.characteristic ?: return false
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
          gatt.writeCharacteristic(ch, frame, BluetoothGattCharacteristic.WRITE_TYPE_DEFAULT) ==
            BluetoothGatt.GATT_SUCCESS
        } else {
          @Suppress("DEPRECATION")
          run {
            ch.writeType = BluetoothGattCharacteristic.WRITE_TYPE_DEFAULT
            ch.value = frame
            gatt.writeCharacteristic(ch)
          }
        }
      } else {
        gattServer?.notify(link.device, frame) == true
      }
    } catch (e: Exception) {
      Log.d("BitchatMesh", "write ${e.javaClass.simpleName}")
      false
    }
  }

  private fun ingest(bytes: ByteArray, hint: String) {
    if (paused) return
    if (bytes.size > BitchatMeshUuids.MAX_FRAME_BYTES) return
    logPacket("rx", bytes)
    val json = parseNative(BitchatMeshNative.nativeIngestFrame(bytes, System.currentTimeMillis(), hint))
      ?: return
    if (!json.optBoolean("ok")) return
    logEngineActions(json.optJSONArray("actions"))
    dispatchActions(json.optJSONArray("actions"))
  }

  private fun dispatchActions(actions: JSONArray?) {
    if (actions == null) return
    for (i in 0 until actions.length()) {
      val a = actions.getJSONObject(i)
      when (a.optString("type")) {
        "peer" -> {
          val id = a.optString("peerIdHex").lowercase()
          rssiByPeer[id]?.let { a.put("rssi", it) }
          emitPeer(a)
        }
        "public" -> emitPublic(a)
        "relay" -> {
          try {
            val frame = Base64.decode(a.getString("frameB64"), Base64.DEFAULT)
            sendFrame(frame)
          } catch (_: Exception) {
          } finally {
            try {
              BitchatMeshNative.nativeNoteRelaySent()
            } catch (_: Exception) {
            }
          }
        }
        "tx" -> {
          val frames = a.optJSONArray("framesB64")
          val transferId = a.optString("transferId").ifEmpty { null }
          if (frames != null) {
            for (i in 0 until frames.length()) {
              try {
                val frame = Base64.decode(frames.getString(i), Base64.DEFAULT)
                sendFrameQueued(frame, transferId)
              } catch (_: Exception) {
              }
            }
          }
        }
        "announceHint" -> announceNow()
        "dm", "dmEncoded", "receipt", "file", "session", "handshakeDrop", "transfer" -> {
          if (a.optString("type") == "session") {
            Log.d("BitchatMesh", "noise session up=${a.optBoolean("up")}")
          } else if (a.optString("type") == "handshakeDrop") {
            Log.d("BitchatMesh", "noise handshake drop")
          }
          emitAction(a)
        }
      }
    }
  }

  private fun sendFrameQueued(frame: ByteArray, transferId: String?, fragmentIndex: Int = -1) {
    val fragment = frame.size > 1 && frame[1] == 0x20.toByte()
    var sent = 0
    for (link in links.values) {
      if (!link.ready) continue
      val fit = parseNative(BitchatMeshNative.nativeAssertTxFits(frame, link.id)) ?: continue
      if (!fit.optBoolean("ok")) continue
      logPacket("tx", frame)
      txQueue.enqueue(link.id, frame, transferId, fragment, fragmentIndex)
      sent += 1
    }
    if (sent == 0) bufferUntilReady(frame, transferId, fragmentIndex)
  }

  private fun bufferUntilReady(frame: ByteArray, transferId: String?, fragmentIndex: Int = -1) {
    if (pendingUntilReady.size >= 256) {
      failPendingTransfer(transferId)
      Log.d("BitchatMesh", "tx buffer overflow")
      return
    }
    pendingUntilReady.addLast(PendingTx(frame, transferId, fragmentIndex))
    Log.d("BitchatMesh", "tx buffered until link ready")
  }

  private fun flushPendingUntilReady() {
    if (links.values.none { it.ready }) return
    val held = pendingUntilReady.toList()
    pendingUntilReady.clear()
    for (item in held) sendFrameQueued(item.frame, item.transferId, item.fragmentIndex)
  }

  private fun noteTransferFragmentSent(transferId: String?, fragmentIndex: Int) {
    if (transferId.isNullOrEmpty() || fragmentIndex < 0) return
    val progress = transferProgress[transferId] ?: return
    if (fragmentIndex >= progress.total || progress.written[fragmentIndex]) return
    progress.written[fragmentIndex] = true
    progress.sent += 1
    emitTransferProgress(transferId, progress, force = progress.sent >= progress.total)
  }

  private fun emitTransferProgress(transferId: String, progress: TransferProgress, force: Boolean) {
    val now = System.currentTimeMillis()
    val due = force || now - progress.lastEmitMs >= 100
    if (!due) {
      if (progress.emitPosted) return
      progress.emitPosted = true
      android.os.Handler(android.os.Looper.getMainLooper()).postDelayed({
        progress.emitPosted = false
        val latest = transferProgress[transferId] ?: return@postDelayed
        emitTransferProgress(transferId, latest, force = latest.sent >= latest.total)
      }, 100)
      return
    }
    progress.lastEmitMs = now
    emitAction(
      JSONObject()
        .put("type", "transferProgress")
        .put("transferId", transferId)
        .put("sent", progress.sent)
        .put("total", progress.total),
    )
    if (progress.sent >= progress.total) transferProgress.remove(transferId)
  }

  private fun clearPendingUntilReady() {
    val held = pendingUntilReady.toList()
    pendingUntilReady.clear()
    val failed = LinkedHashSet<String>()
    for (item in held) item.transferId?.let { failed.add(it) }
    for (id in failed) failPendingTransfer(id)
  }

  private fun failPendingTransfer(transferId: String?) {
    if (transferId == null) return
    transferProgress.remove(transferId)
    emitAction(
      JSONObject()
        .put("type", "transfer")
        .put("transferId", transferId)
        .put("status", "failed"),
    )
  }

  private fun logPacket(dir: String, frame: ByteArray) {
    if (frame.size < 2) return
    val typ = frame[1].toInt() and 0xff
    if (typ == 0x10 || typ == 0x11 || typ == 0x21 || typ == 0x22 || typ == 0x20) {
      Log.d("BitchatMesh", "$dir type=0x${typ.toString(16)}")
    }
  }

  private fun logEngineActions(actions: JSONArray?) {
    if (actions == null) return
    for (i in 0 until actions.length()) {
      val a = actions.optJSONObject(i) ?: continue
      when (a.optString("type")) {
        "drop" -> Log.d("BitchatMesh", "engine drop ${a.optString("reason")}")
        "session" -> Log.d("BitchatMesh", "noise session up=${a.optBoolean("up")}")
        "handshakeDrop" -> Log.d("BitchatMesh", "noise handshake drop")
      }
    }
  }

  @SuppressLint("MissingPermission")
  private fun startLinkWrite(linkId: String, frame: ByteArray, fragment: Boolean): Boolean {
    val link = links[linkId] ?: return false
    if (!link.ready || link.closing) return false
    return try {
      if (link.central) {
        val gatt = link.gatt ?: return false
        val ch = link.characteristic ?: return false
        val writeType =
          if (fragment) BluetoothGattCharacteristic.WRITE_TYPE_DEFAULT
          else BluetoothGattCharacteristic.WRITE_TYPE_DEFAULT
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
          gatt.writeCharacteristic(ch, frame, writeType) == BluetoothGatt.GATT_SUCCESS
        } else {
          @Suppress("DEPRECATION")
          run {
            ch.writeType = writeType
            ch.value = frame
            gatt.writeCharacteristic(ch)
          }
        }
      } else {
        if (!link.subscribed) return false
        if (peripheralNotifyDrain.containsKey(link.device.address)) return false
        if (peripheralNotifyOwner.putIfAbsent(link.device.address, link) != null) return false
        val started = gattServer?.notify(link.device, frame) == true
        if (!started) peripheralNotifyOwner.remove(link.device.address, link)
        started
      }
    } catch (e: Exception) {
      Log.d("BitchatMesh", "start write ${e.javaClass.simpleName}")
      false
    }
  }

  private fun gattCallback(link: MeshLink) =
    object : BluetoothGattCallback() {
      @SuppressLint("MissingPermission")
      override fun onConnectionStateChange(gatt: BluetoothGatt, status: Int, newState: Int) {
        post {
          try {
            if (links[link.id] !== link) {
              settleConnect(link)
              return@post
            }
            if (!(link.gatt == null || link.gatt === gatt)) return@post
            if (newState == BluetoothProfile.STATE_CONNECTED) {
              settleConnect(link)
              link.gatt = gatt
              Log.d("BitchatMesh", "central connected")
              gatt.discoverServices()
            } else if (newState == BluetoothProfile.STATE_DISCONNECTED) {
              settleConnect(link)
              Log.d("BitchatMesh", "central disconnected status=$status")
              dropLink(link)
            }
          } catch (e: Exception) {
            Log.d("BitchatMesh", "central state ${e.javaClass.simpleName}")
          }
        }
      }

      @SuppressLint("MissingPermission")
      override fun onServicesDiscovered(gatt: BluetoothGatt, status: Int) {
        post {
          try {
            if (links[link.id] !== link || link.gatt !== gatt) return@post
            val ch =
              gatt.getService(BitchatMeshUuids.SERVICE)?.getCharacteristic(BitchatMeshUuids.CHARACTERISTIC)
            if (ch == null) {
              gatt.disconnect()
              return@post
            }
            link.characteristic = ch
            val requested = gatt.requestMtu(BitchatMeshUuids.MTU_REQUEST)
            if (!requested) {
              applyMtu(link, if (link.mtu >= 23) link.mtu else 23)
            }
            scheduleMtuFallback(link)
          } catch (e: Exception) {
            Log.d("BitchatMesh", "services ${e.javaClass.simpleName}")
          }
        }
      }

      override fun onMtuChanged(gatt: BluetoothGatt, mtu: Int, status: Int) {
        post {
          if (links[link.id] !== link || link.gatt !== gatt) return@post
          applyMtu(link, if (status == BluetoothGatt.GATT_SUCCESS && mtu >= 23) mtu else 23)
        }
      }

      override fun onCharacteristicWrite(gatt: BluetoothGatt, characteristic: BluetoothGattCharacteristic, status: Int) {
        post {
          if (links[link.id] !== link || link.gatt !== gatt) return@post
          txQueue.onComplete(link.id, status == BluetoothGatt.GATT_SUCCESS)
        }
      }

      override fun onDescriptorWrite(gatt: BluetoothGatt, descriptor: BluetoothGattDescriptor, status: Int) {
        post {
          if (links[link.id] !== link || link.gatt !== gatt) return@post
          if (descriptor.uuid != BitchatMeshUuids.CCCD) return@post
          if (link.closing) return@post
          if (status == BluetoothGatt.GATT_SUCCESS) {
            markCentralReady(link)
          } else {
            dropLink(link)
          }
        }
      }

      override fun onCharacteristicChanged(
        gatt: BluetoothGatt,
        characteristic: BluetoothGattCharacteristic,
        value: ByteArray,
      ) {
        if (value.size > BitchatMeshUuids.MAX_FRAME_BYTES) return
        val copy = value.copyOf()
        post {
          if (links[link.id] !== link || link.gatt !== gatt) return@post
          ingest(copy, link.id)
        }
      }

      @Deprecated("Deprecated in Java")
      override fun onCharacteristicChanged(
        gatt: BluetoothGatt,
        characteristic: BluetoothGattCharacteristic,
      ) {
        val value = characteristic.value ?: return
        if (value.size > BitchatMeshUuids.MAX_FRAME_BYTES) return
        val copy = value.copyOf()
        post {
          if (links[link.id] !== link || link.gatt !== gatt) return@post
          ingest(copy, link.id)
        }
      }
    }

  private fun reserveSlot(): Boolean {
    while (true) {
      val current = reservedSlots.get()
      if (current >= BitchatMeshUuids.MAX_LINKS) return false
      if (reservedSlots.compareAndSet(current, current + 1)) return true
    }
  }

  private fun releaseSlot() {
    reservedSlots.updateAndGet { n -> if (n > 0) n - 1 else 0 }
  }

  private fun settleConnect(link: MeshLink) {
    if (!link.central || link.connectSettled) return
    link.connectSettled = true
    pendingConnects.updateAndGet { n -> if (n > 0) n - 1 else 0 }
  }

  private fun parseNative(raw: String): JSONObject? {
    return try {
      JSONObject(raw)
    } catch (_: Exception) {
      null
    }
  }

  private fun sleepQuiet(ms: Long) {
    try {
      Thread.sleep(ms)
    } catch (_: InterruptedException) {
    }
  }
}
