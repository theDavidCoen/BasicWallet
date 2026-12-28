package app.basic.wallet

import android.os.Handler
import android.os.Looper
import android.util.Log
import java.util.ArrayDeque

/**
 * One in-flight GATT write or notify per link. Queue cap 256.
 * Fragment trains use write-with-response and must complete well under 30 s.
 * A single failed write retries that item, then drops only that item.
 * Android write/notify callbacks carry only linkId, so the next write on a
 * link starts only after the outstanding callback is consumed.
 */
class BitchatMeshTxQueue(
  private val startWrite: (linkId: String, frame: ByteArray, fragment: Boolean) -> Boolean,
  private val onFail: (transferId: String?) -> Unit,
  private val onStall: (linkId: String) -> Unit = {},
) {
  private data class Item(
    val frame: ByteArray,
    val transferId: String?,
    val fragment: Boolean,
    var attempts: Int = 0,
  )

  private val queues = HashMap<String, ArrayDeque<Item>>()
  private val inFlight = HashSet<String>()
  private val inFlightGen = HashMap<String, Int>()
  private val nextGen = HashMap<String, Int>()
  private val discardNextCallback = HashSet<String>()
  private val main = Handler(Looper.getMainLooper())
  private val timeouts = HashMap<String, Runnable>()
  private val hardTimeouts = HashMap<String, Runnable>()
  private val stallTimeouts = HashMap<String, Runnable>()

  @Synchronized
  fun enqueue(linkId: String, frame: ByteArray, transferId: String?, fragment: Boolean): Boolean {
    val q = queues.getOrPut(linkId) { ArrayDeque() }
    if (q.size >= 256) {
      onFail(transferId)
      return false
    }
    q.addLast(Item(frame, transferId, fragment))
    pump(linkId)
    return true
  }

  @Synchronized
  fun onComplete(linkId: String, success: Boolean) {
    cancelTimeout(linkId)
    cancelHardTimeout(linkId)
    cancelStallTimeout(linkId)
    if (discardNextCallback.remove(linkId)) {
      Log.d("BitchatMesh", "tx late callback consumed")
      pump(linkId)
      return
    }
    if (!inFlight.contains(linkId)) {
      Log.d("BitchatMesh", "tx late callback ignored")
      return
    }
    inFlight.remove(linkId)
    inFlightGen.remove(linkId)
    val q = queues[linkId]
    val current = q?.peekFirst()
    if (!success) {
      retryOrDrop(linkId, current)
      return
    }
    q?.pollFirst()
    pump(linkId)
  }

  @Synchronized
  fun clearLink(linkId: String) {
    cancelTimeout(linkId)
    cancelHardTimeout(linkId)
    cancelStallTimeout(linkId)
    inFlight.remove(linkId)
    inFlightGen.remove(linkId)
    nextGen.remove(linkId)
    discardNextCallback.remove(linkId)
    queues.remove(linkId)?.forEach { onFail(it.transferId) }
  }

  @Synchronized
  fun clearAll() {
    for (id in queues.keys.toList()) clearLink(id)
    for (id in discardNextCallback.toList()) discardNextCallback.remove(id)
  }

  @Synchronized
  private fun pump(linkId: String) {
    if (inFlight.contains(linkId) || discardNextCallback.contains(linkId)) return
    val q = queues[linkId] ?: return
    val next = q.peekFirst() ?: return
    val gen = (nextGen[linkId] ?: 0) + 1
    nextGen[linkId] = gen
    inFlight.add(linkId)
    inFlightGen[linkId] = gen
    val started = startWrite(linkId, next.frame, next.fragment)
    if (!started) {
      inFlight.remove(linkId)
      inFlightGen.remove(linkId)
      retryOrDrop(linkId, next)
      return
    }
    val timeout = Runnable {
      synchronized(this) {
        onSoftTimeout(linkId, gen)
      }
    }
    timeouts[linkId] = timeout
    main.postDelayed(timeout, 2_000)
  }

  @Synchronized
  private fun onSoftTimeout(linkId: String, gen: Int) {
    if (!inFlight.contains(linkId) || inFlightGen[linkId] != gen) return
    Log.d("BitchatMesh", "tx timeout waiting callback")
    val hard = Runnable {
      synchronized(this) {
        onHardTimeout(linkId, gen)
      }
    }
    hardTimeouts[linkId] = hard
    main.postDelayed(hard, 2_000)
  }

  @Synchronized
  private fun onHardTimeout(linkId: String, gen: Int) {
    if (!inFlight.contains(linkId) || inFlightGen[linkId] != gen) return
    inFlight.remove(linkId)
    inFlightGen.remove(linkId)
    discardNextCallback.add(linkId)
    retryOrDrop(linkId, queues[linkId]?.peekFirst(), pumpAfter = false)
    val stall = Runnable {
      synchronized(this) {
        if (discardNextCallback.contains(linkId)) {
          Log.d("BitchatMesh", "tx callback stalled")
          main.post { onStall(linkId) }
        }
      }
    }
    stallTimeouts[linkId] = stall
    main.postDelayed(stall, 2_000)
  }

  @Synchronized
  private fun retryOrDrop(linkId: String, current: Item?, pumpAfter: Boolean = true) {
    val q = queues[linkId] ?: return
    if (current == null) {
      if (pumpAfter) pump(linkId)
      return
    }
    current.attempts += 1
    if (current.attempts < 3) {
      Log.d("BitchatMesh", "tx retry link attempt=${current.attempts}")
      if (pumpAfter) {
        main.postDelayed({
          synchronized(this) { pump(linkId) }
        }, 80)
      }
      return
    }
    q.pollFirst()
    onFail(current.transferId)
    Log.d("BitchatMesh", "tx drop after retry")
    if (pumpAfter) pump(linkId)
  }

  private fun cancelTimeout(linkId: String) {
    timeouts.remove(linkId)?.let { main.removeCallbacks(it) }
  }

  private fun cancelHardTimeout(linkId: String) {
    hardTimeouts.remove(linkId)?.let { main.removeCallbacks(it) }
  }

  private fun cancelStallTimeout(linkId: String) {
    stallTimeouts.remove(linkId)?.let { main.removeCallbacks(it) }
  }
}
