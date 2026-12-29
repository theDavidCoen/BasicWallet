package app.basic.wallet

import android.os.Handler
import android.os.Looper
import android.util.Log
import java.util.ArrayDeque

/**
 * One in-flight GATT write or notify per link. Queue cap 256.
 * Fragment trains use write-with-response and must complete well under 30 s.
 * A single failed write retries that item, then drops only that item.
 * A 2 s write timeout resets the hung link so a late callback cannot finish
 * a later write on the same GATT instance.
 */
class BitchatMeshTxQueue(
  private val startWrite: (linkId: String, frame: ByteArray, fragment: Boolean) -> Boolean,
  private val onFail: (transferId: String?) -> Unit,
  private val onLinkTimeout: (linkId: String, token: Any?) -> Unit = { _, _ -> },
  private val onSent: (transferId: String?, fragmentIndex: Int) -> Unit = { _, _ -> },
) {
  private data class Item(
    val frame: ByteArray,
    val transferId: String?,
    val fragment: Boolean,
    val fragmentIndex: Int,
    var attempts: Int = 0,
  )

  private val queues = HashMap<String, ArrayDeque<Item>>()
  private val inFlight = HashSet<String>()
  private val main = Handler(Looper.getMainLooper())
  private val timeouts = HashMap<String, Runnable>()
  private val tokens = HashMap<String, Any>()

  @Synchronized
  fun bindToken(linkId: String, token: Any) {
    tokens[linkId] = token
  }

  @Synchronized
  fun enqueue(
    linkId: String,
    frame: ByteArray,
    transferId: String?,
    fragment: Boolean,
    fragmentIndex: Int = -1,
  ): Boolean {
    val q = queues.getOrPut(linkId) { ArrayDeque() }
    if (q.size >= 256) {
      onFail(transferId)
      return false
    }
    q.addLast(Item(frame, transferId, fragment, fragmentIndex))
    pump(linkId)
    return true
  }

  @Synchronized
  fun onComplete(linkId: String, success: Boolean) {
    if (!inFlight.contains(linkId)) {
      Log.d("BitchatMesh", "tx callback ignored")
      return
    }
    cancelTimeout(linkId)
    inFlight.remove(linkId)
    val q = queues[linkId]
    if (!success) {
      retryOrDrop(linkId, q?.peekFirst())
      return
    }
    val done = q?.pollFirst()
    if (done?.transferId != null && done.fragmentIndex >= 0) {
      onSent(done.transferId, done.fragmentIndex)
    }
    pump(linkId)
  }

  @Synchronized
  fun clearLink(linkId: String) {
    cancelTimeout(linkId)
    inFlight.remove(linkId)
    val failed = LinkedHashSet<String>()
    queues.remove(linkId)?.forEach { item ->
      item.transferId?.let { failed.add(it) }
    }
    for (id in failed) onFail(id)
    tokens.remove(linkId)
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
      retryOrDrop(linkId, next)
      return
    }
    val token = tokens[linkId]
    val timeout = Runnable {
      synchronized(this) {
        if (!inFlight.contains(linkId)) return@synchronized
        if (tokens[linkId] !== token) return@synchronized
        Log.d("BitchatMesh", "tx timeout reset link")
        inFlight.remove(linkId)
        clearLink(linkId)
        main.post { onLinkTimeout(linkId, token) }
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
}
