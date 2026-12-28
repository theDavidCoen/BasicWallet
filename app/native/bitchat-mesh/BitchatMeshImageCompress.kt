package app.basic.wallet

import android.content.Context
import android.graphics.Bitmap
import android.graphics.BitmapFactory
import android.graphics.Matrix
import android.media.ExifInterface
import org.json.JSONObject
import java.io.File
import java.io.FileOutputStream
import java.util.UUID
import kotlin.math.max

object BitchatMeshImageCompress {
  private const val MAX_SOURCE = 30 * 1024 * 1024
  private const val MAX_EDGE = 2048
  private const val MIN_EDGE = 320

  fun compress(context: Context, path: String, maxBytes: Int): JSONObject {
    val source = BitchatMeshMediaStore.jailReadable(context, path)
    if (source.length() > MAX_SOURCE) {
      return JSONObject().put("ok", false).put("code", "FILE_CAP").put("message", "source exceeds 30 MiB")
    }
    val bounds = BitmapFactory.Options().apply { inJustDecodeBounds = true }
    BitmapFactory.decodeFile(source.path, bounds)
    if (bounds.outWidth <= 0 || bounds.outHeight <= 0) {
      return JSONObject().put("ok", false).put("code", "NOT_IMAGE").put("message", "not an image")
    }
    var sample = 1
    val longEdge = max(bounds.outWidth, bounds.outHeight)
    while (longEdge / sample > MAX_EDGE) sample *= 2
    var bitmap: Bitmap? = null
    var rotated: Bitmap? = null
    try {
      val opts = BitmapFactory.Options().apply { inSampleSize = sample }
      bitmap = BitmapFactory.decodeFile(source.path, opts)
        ?: return JSONObject().put("ok", false).put("code", "NOT_IMAGE").put("message", "decode failed")
      rotated = applyExif(source, bitmap)
      if (rotated !== bitmap) {
        bitmap.recycle()
        bitmap = null
      }
      var current = rotated!!
      var quality = 85
      BitchatMeshMediaStore.ensureDirs(context)
      val out = File(BitchatMeshMediaStore.compressDir(context), UUID.randomUUID().toString() + ".jpg")
      while (true) {
        FileOutputStream(out).use { fos ->
          current.compress(Bitmap.CompressFormat.JPEG, quality, fos)
        }
        if (out.length() <= maxBytes) break
        if (quality > 40) {
          quality -= 15
          continue
        }
        val nextW = (current.width * 0.85).toInt()
        val nextH = (current.height * 0.85).toInt()
        if (nextW < MIN_EDGE || nextH < MIN_EDGE) break
        val scaled = Bitmap.createScaledBitmap(current, nextW, nextH, true)
        if (scaled !== current) {
          current.recycle()
          current = scaled
          rotated = scaled
        }
        quality = 85
      }
      if (out.length() > maxBytes) {
        out.delete()
        return JSONObject().put("ok", false).put("code", "FILE_CAP").put("message", "could not compress under cap")
      }
      return JSONObject()
        .put("ok", true)
        .put("path", out.canonicalPath)
        .put("size", out.length())
        .put("mime", "image/jpeg")
    } catch (_: OutOfMemoryError) {
      return JSONObject().put("ok", false).put("code", "COMPRESS_OOM").put("message", "image decode ran out of memory")
    } finally {
      try {
        bitmap?.recycle()
      } catch (_: Exception) {
      }
      try {
        rotated?.recycle()
      } catch (_: Exception) {
      }
    }
  }

  private fun applyExif(file: File, bitmap: Bitmap): Bitmap {
    val orientation = try {
      ExifInterface(file.path).getAttributeInt(ExifInterface.TAG_ORIENTATION, ExifInterface.ORIENTATION_NORMAL)
    } catch (_: Exception) {
      ExifInterface.ORIENTATION_NORMAL
    }
    val matrix = Matrix()
    when (orientation) {
      ExifInterface.ORIENTATION_ROTATE_90 -> matrix.postRotate(90f)
      ExifInterface.ORIENTATION_ROTATE_180 -> matrix.postRotate(180f)
      ExifInterface.ORIENTATION_ROTATE_270 -> matrix.postRotate(270f)
      ExifInterface.ORIENTATION_FLIP_HORIZONTAL -> matrix.preScale(-1f, 1f)
      ExifInterface.ORIENTATION_FLIP_VERTICAL -> matrix.preScale(1f, -1f)
      ExifInterface.ORIENTATION_TRANSPOSE -> {
        matrix.postRotate(90f)
        matrix.postScale(-1f, 1f)
      }
      ExifInterface.ORIENTATION_TRANSVERSE -> {
        matrix.postRotate(270f)
        matrix.postScale(-1f, 1f)
      }
      else -> return bitmap
    }
    return Bitmap.createBitmap(bitmap, 0, 0, bitmap.width, bitmap.height, matrix, true)
  }
}
