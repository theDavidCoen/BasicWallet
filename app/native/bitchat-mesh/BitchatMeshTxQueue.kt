package app.basic.wallet

import android.os.Handler
import android.os.Looper
import java.util.ArrayDeque

/**
 * One in-flight GATT write or notify per link. Queue cap 256.
 * Fragment trains use write-with-response and must complete well under 30 s.
 */
class BitchatMeshTxQueue(
  private val startWrite: (linkId: String, frame: ByteArray, fragment: Boolean) -> Boolean,
  private val onFail: (transferId: String?) -> Unit,
) {
  private data class Item(
    val frame: ByteArray,
    val transferId: String?,
    val fragment: Boolean,
  )

  private val queues = HashMap<String, ArrayDeque<Item>>()
  private val inFlight = HashSet<String>()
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
    cancelTimeout(linkId)
    val q = queues[linkId]
    val current = if (inFlight.remove(linkId)) q?.pollFirst() else null
    if (!success) {
      onFail(current?.transferId)
      q?.clear()
      return
    }
    pump(linkId)
  }

  @Synchronized
  fun clearLink(linkId: String) {
    cancelTimeout(linkId)
    inFlight.remove(linkId)
    queues.remove(linkId)?.forEach { onFail(it.transferId) }
  }

  @Synchronized
  fun clearAll() {
    for (id in queues.keys.toList()) clearLink(id)
  }

  @Synchronized
  private fun pump(linkId: String) {
    if (inFlight.contains(linkId)) return
    val q = queues[linkId] ?: return
    val next = q.peekFirst() ?: return
    inFlight.add(linkId)
    val started = startWrite(linkId, next.frame, next.fragment)
    if (!started) {
      inFlight.remove(linkId)
      q.pollFirst()
      onFail(next.transferId)
      q.clear()
      return
    }
    val timeout = Runnable {
      synchronized(this) {
        if (inFlight.contains(linkId)) {
          inFlight.remove(linkId)
          val failed = queues[linkId]?.pollFirst()
          onFail(failed?.transferId)
          queues[linkId]?.clear()
        }
      }
    }
    timeouts[linkId] = timeout
    main.postDelayed(timeout, 2_000)
  }

  private fun cancelTimeout(linkId: String) {
    timeouts.remove(linkId)?.let { main.removeCallbacks(it) }
  }
}
