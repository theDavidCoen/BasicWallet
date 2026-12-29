package app.basic.wallet

import android.content.ContentValues
import android.os.Build
import android.provider.MediaStore
import com.facebook.react.bridge.Promise
import com.facebook.react.bridge.ReactApplicationContext
import com.facebook.react.bridge.ReactContextBaseJavaModule
import com.facebook.react.bridge.ReactMethod
import java.io.File
import java.io.FileInputStream
import java.nio.file.Files

/**
 * MediaStore insert for one already-local chat image.
 * Accepts only the mesh-media jail or the one Nostr gallery temp file.
 * The Android app-data alias /data/user/0 is a symlink to /data/data.
 * That alias sits above the jail and is not a rejected symlink.
 */
class GallerySaveModule(private val reactContext: ReactApplicationContext) :
  ReactContextBaseJavaModule(reactContext) {

  override fun getName(): String = "GallerySave"

  @ReactMethod
  fun saveImage(path: String, mime: String, attachmentId: String, promise: Promise) {
    try {
      val normalizedMime = normalizeMime(mime)
      if (normalizedMime == null) {
        promise.reject("GALLERY_SAVE", "mime")
        return
      }
      val raw = stripFileScheme(path)
      if (containsForbidden(path) || containsForbidden(raw)) {
        promise.reject("GALLERY_SAVE", "path")
        return
      }
      val original = File(raw)
      val canonical = original.canonicalFile
      val meshRoot = File(reactContext.filesDir, "mesh-media").canonicalFile
      val nostrRoot = File(reactContext.cacheDir, "nostr-gallery-save").canonicalFile
      val nostrOk = isNostrTemp(canonical, attachmentId, normalizedMime)
      val meshOk = isInside(canonical, meshRoot)
      if (!meshOk && !nostrOk) {
        promise.reject("GALLERY_SAVE", "jail")
        return
      }
      val jail = if (meshOk) meshRoot else nostrRoot
      if (symlinkInsideJail(original, jail)) {
        promise.reject("GALLERY_SAVE", "symlink")
        return
      }
      if (!canonical.isFile) {
        promise.reject("GALLERY_SAVE", "missing")
        return
      }
      if (Build.VERSION.SDK_INT < 29) {
        promise.reject("GALLERY_SAVE", "api")
        return
      }
      insertMediaStore(canonical, normalizedMime)
      promise.resolve(true)
    } catch (e: Exception) {
      promise.reject("GALLERY_SAVE", e.message, e)
    }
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
    val ext =
      when (mime) {
        "image/jpeg" -> ".jpg"
        "image/png" -> ".png"
        "image/webp" -> ".webp"
        else -> return false
      }
    val expected =
      File(File(reactContext.cacheDir, "nostr-gallery-save"), attachmentId + ext).canonicalFile
    return canonical.path == expected.path
  }

  private fun insertMediaStore(file: File, mime: String) {
    val resolver = reactContext.contentResolver
    val values =
      ContentValues().apply {
        put(MediaStore.Images.Media.DISPLAY_NAME, file.name)
        put(MediaStore.Images.Media.MIME_TYPE, mime)
        put(MediaStore.Images.Media.IS_PENDING, 1)
      }
    val uri =
      resolver.insert(MediaStore.Images.Media.EXTERNAL_CONTENT_URI, values)
        ?: throw IllegalStateException("insert")
    try {
      resolver.openOutputStream(uri)?.use { out ->
        FileInputStream(file).use { input -> input.copyTo(out) }
      } ?: throw IllegalStateException("stream")
      val done = ContentValues().apply { put(MediaStore.Images.Media.IS_PENDING, 0) }
      resolver.update(uri, done, null, null)
    } catch (e: Exception) {
      resolver.delete(uri, null, null)
      throw e
    }
  }

  companion object {
    private val ATT_ID = Regex("^att_[0-9a-z]+_[0-9a-z]+$")
  }
}
