package app.basic.wallet

import android.os.Handler
import android.os.Looper
import android.util.Log
import java.util.ArrayDeque

/**
 * One in-flight GATT write or notify per link. Queue cap 256.
 * Fragment trains use write-with-response and must complete well under 30 s.
 * A single failed write retries that item, then drops only that item.
 * Completion callbacks are tagged with a per-write generation so a late
 * callback from a timed-out write cannot finish or drop a different frame.
 */
class BitchatMeshTxQueue(
  private val startWrite: (linkId: String, frame: ByteArray, fragment: Boolean) -> Boolean,
  private val onFail: (transferId: String?) -> Unit,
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
  private val awaitingStaleCallback = HashSet<String>()
  private val staleRetry = HashMap<String, Runnable>()
  private val main = Handler(Looper.getMainLooper())
  private val timeouts = HashMap<String, Runnable>()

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
    val stale = staleRetry.remove(linkId)
    if (stale != null || awaitingStaleCallback.remove(linkId)) {
      stale?.let { main.removeCallbacks(it) }
      Log.d("BitchatMesh", "tx late callback ignored")
      retryOrDrop(linkId, queues[linkId]?.peekFirst())
      return
    }
    val gen = inFlightGen[linkId]
    if (gen == null || !inFlight.contains(linkId)) {
      Log.d("BitchatMesh", "tx late callback ignored")
      return
    }
    cancelTimeout(linkId)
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
    cancelStaleRetry(linkId)
    inFlight.remove(linkId)
    inFlightGen.remove(linkId)
    nextGen.remove(linkId)
    queues.remove(linkId)?.forEach { onFail(it.transferId) }
  }

  @Synchronized
  fun clearAll() {
    for (id in queues.keys.toList()) clearLink(id)
  }

  @Synchronized
  private fun pump(linkId: String) {
    if (inFlight.contains(linkId) || awaitingStaleCallback.contains(linkId)) return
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
        if (inFlight.contains(linkId) && inFlightGen[linkId] == gen) {
          inFlight.remove(linkId)
          inFlightGen.remove(linkId)
          awaitingStaleCallback.add(linkId)
          val retry = Runnable {
            synchronized(this) {
              if (awaitingStaleCallback.remove(linkId)) {
                staleRetry.remove(linkId)
                retryOrDrop(linkId, queues[linkId]?.peekFirst())
              }
            }
          }
          staleRetry[linkId] = retry
          main.postDelayed(retry, 250)
        }
      }
    }
    timeouts[linkId] = timeout
    main.postDelayed(timeout, 2_000)
  }

  @Synchronized
  private fun retryOrDrop(linkId: String, current: Item?) {
    val q = queues[linkId] ?: return
    if (current == null) {
      pump(linkId)
      return
    }
    current.attempts += 1
    if (current.attempts < 3) {
      Log.d("BitchatMesh", "tx retry link attempt=${current.attempts}")
      main.postDelayed({
        synchronized(this) { pump(linkId) }
      }, 80)
      return
    }
    q.pollFirst()
    onFail(current.transferId)
    Log.d("BitchatMesh", "tx drop after retry")
    pump(linkId)
  }

  private fun cancelTimeout(linkId: String) {
    timeouts.remove(linkId)?.let { main.removeCallbacks(it) }
  }

  private fun cancelStaleRetry(linkId: String) {
    awaitingStaleCallback.remove(linkId)
    staleRetry.remove(linkId)?.let { main.removeCallbacks(it) }
  }
}
