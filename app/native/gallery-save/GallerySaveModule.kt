package app.basic.wallet

import android.content.ContentValues
import android.media.MediaScannerConnection
import android.os.Build
import android.os.Environment
import android.provider.MediaStore
import android.util.Log
import com.facebook.react.bridge.Promise
import com.facebook.react.bridge.ReactApplicationContext
import com.facebook.react.bridge.ReactContextBaseJavaModule
import com.facebook.react.bridge.ReactMethod
import java.io.File
import java.io.FileInputStream
import java.nio.file.Files
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit

/**
 * Gallery save for one already-local chat image.
 * Accepts only the mesh-media jail or the one Nostr gallery temp file.
 * The Android app-data alias /data/user/0 is a symlink to /data/data.
 * That alias sits above the jail and is not a rejected symlink.
 * API 29+ publishes through MediaStore under Pictures/Basic.
 * API 28 and below writes the public Pictures/Basic directory and scans it.
 */
class GallerySaveModule(private val reactContext: ReactApplicationContext) :
  ReactContextBaseJavaModule(reactContext) {

  override fun getName(): String = "GallerySave"

  @ReactMethod
  fun saveImage(path: String, mime: String, attachmentId: String, promise: Promise) {
    try {
      val normalizedMime = normalizeMime(mime)
      if (normalizedMime == null) {
        fail(promise, "mime")
        return
      }
      val raw = stripFileScheme(path)
      if (containsForbidden(path) || containsForbidden(raw)) {
        fail(promise, "path")
        return
      }
      val original = File(raw)
      val canonical = original.canonicalFile
      val meshRoot = File(reactContext.filesDir, "mesh-media").canonicalFile
      val nostrRoot = File(reactContext.cacheDir, "nostr-gallery-save").canonicalFile
      val nostrOk = isNostrTemp(canonical, attachmentId, normalizedMime)
      val meshOk = isInside(canonical, meshRoot)
      if (!meshOk && !nostrOk) {
        fail(promise, "jail")
        return
      }
      val jail = if (meshOk) meshRoot else nostrRoot
      if (symlinkInsideJail(original, jail)) {
        fail(promise, "symlink")
        return
      }
      if (!canonical.isFile) {
        fail(promise, "missing")
        return
      }
      if (Build.VERSION.SDK_INT < 29) {
        insertLegacy(canonical, normalizedMime)
      } else {
        insertMediaStore(canonical, normalizedMime)
      }
      promise.resolve(true)
    } catch (e: GallerySaveFailure) {
      fail(promise, e.code)
    } catch (_: Exception) {
      fail(promise, "io")
    }
  }

  private fun fail(promise: Promise, code: String) {
    Log.w(TAG, "fail $code")
    promise.reject("GALLERY_SAVE", code)
  }

  private fun stripFileScheme(path: String): String =
    if (path.startsWith("file://")) path.removePrefix("file://") else path

  private fun containsForbidden(path: String): Boolean =
    path.contains("..") || path.contains("\\") || path.contains("\u0000")

  private fun normalizeMime(mime: String): String? {
    val bare = mime.trim().lowercase().substringBefore(";").trim()
    return when (bare) {
      "image/jpg", "image/jpeg" -> "image/jpeg"
      "image/png" -> "image/png"
      "image/webp" -> "image/webp"
      else -> null
    }
  }

  private fun extensionFor(mime: String): String =
    when (mime) {
      "image/png" -> ".png"
      "image/webp" -> ".webp"
      else -> ".jpg"
    }

  private fun displayName(file: File, mime: String): String {
    val ext = extensionFor(mime)
    val name = file.name
    return if (name.lowercase().endsWith(ext)) name else name + ext
  }

  private fun symlinkInsideJail(original: File, jailCanonical: File): Boolean {
    var cursor: File? = original
    while (cursor != null) {
      if (Files.isSymbolicLink(cursor.toPath())) {
        val componentCanonical = cursor.canonicalFile.path
        val jail = jailCanonical.path
        val inside = componentCanonical == jail || componentCanonical.startsWith(jail + File.separator)
        val ancestor = jail == componentCanonical || jail.startsWith(componentCanonical + File.separator)
        if (inside || !ancestor) return true
      }
      cursor = cursor.parentFile
    }
    return false
  }

  private fun isInside(canonical: File, root: File): Boolean {
    val path = canonical.path
    val base = root.path
    return path == base || path.startsWith(base + File.separator)
  }

  private fun isNostrTemp(canonical: File, attachmentId: String, mime: String): Boolean {
    if (!ATT_ID.matches(attachmentId)) return false
    val ext = extensionFor(mime)
    val expected =
      File(File(reactContext.cacheDir, "nostr-gallery-save"), attachmentId + ext).canonicalFile
    return canonical.path == expected.path
  }

  private fun insertMediaStore(file: File, mime: String) {
    val resolver = reactContext.contentResolver
    val values =
      ContentValues().apply {
        put(MediaStore.Images.Media.DISPLAY_NAME, displayName(file, mime))
        put(MediaStore.Images.Media.MIME_TYPE, mime)
        put(MediaStore.Images.Media.RELATIVE_PATH, RELATIVE_DIR)
        put(MediaStore.Images.Media.IS_PENDING, 1)
      }
    val collection = MediaStore.Images.Media.getContentUri(MediaStore.VOLUME_EXTERNAL_PRIMARY)
    val uri = resolver.insert(collection, values) ?: throw GallerySaveFailure("insert")
    try {
      resolver.openOutputStream(uri)?.use { out ->
        FileInputStream(file).use { input -> input.copyTo(out) }
      } ?: throw GallerySaveFailure("stream")
      val done = ContentValues().apply { put(MediaStore.Images.Media.IS_PENDING, 0) }
      val published = resolver.update(uri, done, null, null)
      if (published < 1) throw GallerySaveFailure("publish")
      resolver.query(uri, arrayOf(MediaStore.Images.Media.IS_PENDING), null, null, null)?.use { cursor ->
        if (cursor.moveToFirst() && cursor.getInt(0) != 0) throw GallerySaveFailure("pending")
      }
    } catch (e: Exception) {
      resolver.delete(uri, null, null)
      throw e
    }
  }

  private fun insertLegacy(file: File, mime: String) {
    val pictures = Environment.getExternalStoragePublicDirectory(Environment.DIRECTORY_PICTURES)
    val dir = File(pictures, "Basic")
    if (!dir.exists() && !dir.mkdirs()) throw GallerySaveFailure("legacy")
    val dest = uniqueLegacyFile(dir, displayName(file, mime))
    FileInputStream(file).use { input ->
      dest.outputStream().use { output -> input.copyTo(output) }
    }
    if (!dest.isFile || dest.length() <= 0L) throw GallerySaveFailure("legacy")
    val latch = CountDownLatch(1)
    MediaScannerConnection.scanFile(
      reactContext,
      arrayOf(dest.absolutePath),
      arrayOf(mime),
    ) { _, _ -> latch.countDown() }
    if (!latch.await(10, TimeUnit.SECONDS)) throw GallerySaveFailure("scan")
  }

  private fun uniqueLegacyFile(dir: File, name: String): File {
    val direct = File(dir, name)
    if (!direct.exists()) return direct
    val dot = name.lastIndexOf('.')
    val stem = if (dot > 0) name.substring(0, dot) else name
    val ext = if (dot > 0) name.substring(dot) else ""
    var index = 1
    while (index < 1000) {
      val candidate = File(dir, "$stem-$index$ext")
      if (!candidate.exists()) return candidate
      index += 1
    }
    throw GallerySaveFailure("legacy")
  }

  private class GallerySaveFailure(val code: String) : Exception(code)

  companion object {
    private const val TAG = "GallerySave"
    private const val RELATIVE_DIR = "Pictures/Basic/"
    private val ATT_ID = Regex("^att_[0-9a-z]+_[0-9a-z]+$")
  }
}
