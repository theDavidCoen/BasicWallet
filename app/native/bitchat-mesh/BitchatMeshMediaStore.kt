package app.basic.wallet

import android.content.Context
import java.io.File
import java.util.UUID

/** Canonical jail for mesh media, inbox, and compress temps. No symlink follow. */
object BitchatMeshMediaStore {
  fun meshMediaDir(context: Context): File = File(context.filesDir, "mesh-media").canonicalFile
  fun inboxDir(context: Context): File = File(context.cacheDir, "mesh-inbox").canonicalFile
  fun compressDir(context: Context): File = File(context.cacheDir, "mesh-compress").canonicalFile

  fun ensureDirs(context: Context) {
    meshMediaDir(context).mkdirs()
    inboxDir(context).mkdirs()
    compressDir(context).mkdirs()
  }

  fun jailOutbound(context: Context, path: String): File {
    val root = meshMediaDir(context)
    val file = File(path)
    if (isSymlink(file)) throw IllegalArgumentException("PATH_JAIL")
    val canonical = file.canonicalFile
    if (!canonical.path.startsWith(root.path + File.separator) && canonical.path != root.path) {
      throw IllegalArgumentException("PATH_JAIL")
    }
    if (!canonical.isFile) throw IllegalArgumentException("PATH_JAIL")
    return canonical
  }

  fun jailReadable(context: Context, path: String): File {
    val file = File(path)
    if (isSymlink(file)) throw IllegalArgumentException("PATH_JAIL")
    val canonical = file.canonicalFile
    val roots = listOf(meshMediaDir(context), inboxDir(context), compressDir(context), context.cacheDir.canonicalFile)
    val ok = roots.any { root ->
      canonical.path == root.path || canonical.path.startsWith(root.path + File.separator)
    }
    if (!ok) throw IllegalArgumentException("PATH_JAIL")
    return canonical
  }

  fun newInboxFile(context: Context): File {
    ensureDirs(context)
    val file = File(inboxDir(context), UUID.randomUUID().toString() + ".bin")
    if (file.exists()) file.delete()
    file.createNewFile()
    if (isSymlink(file)) throw IllegalStateException("PATH_JAIL")
    return file
  }

  fun isSymlink(file: File): Boolean {
    return try {
      java.nio.file.Files.isSymbolicLink(file.toPath())
    } catch (_: Exception) {
      true
    }
  }
}
