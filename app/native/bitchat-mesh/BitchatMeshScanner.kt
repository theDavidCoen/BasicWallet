package app.basic.wallet

import android.annotation.SuppressLint
import android.bluetooth.BluetoothAdapter
import android.bluetooth.BluetoothDevice
import android.bluetooth.le.ScanCallback
import android.bluetooth.le.ScanFilter
import android.bluetooth.le.ScanResult
import android.bluetooth.le.ScanSettings
import android.os.ParcelUuid

class BitchatMeshScanner(
  private val adapter: BluetoothAdapter,
  private val onDevice: (BluetoothDevice, ByteArray?, Int) -> Unit,
  private val onError: (Int) -> Unit,
) {
  private var scanning = false

  @SuppressLint("MissingPermission")
  fun start() {
    if (scanning) return
    val scanner = adapter.bluetoothLeScanner ?: run {
      onError(-1)
      return
    }
    val filter =
      ScanFilter.Builder()
        .setServiceUuid(ParcelUuid(BitchatMeshUuids.SERVICE))
        .build()
    val settings =
      ScanSettings.Builder()
        .setScanMode(ScanSettings.SCAN_MODE_LOW_LATENCY)
        .build()
    scanner.startScan(listOf(filter), settings, callback)
    scanning = true
  }

  @SuppressLint("MissingPermission")
  fun stop() {
    if (!scanning) return
    try {
      adapter.bluetoothLeScanner?.stopScan(callback)
    } catch (_: Exception) {
    }
    scanning = false
  }

  fun isScanning(): Boolean = scanning

  private val callback =
    object : ScanCallback() {
      override fun onScanResult(callbackType: Int, result: ScanResult) {
        try {
          val device = result.device ?: return
          val data = result.scanRecord?.getServiceData(ParcelUuid(BitchatMeshUuids.SERVICE))
          val hint = if (data != null && data.size >= 8) data.copyOf(8) else null
          onDevice(device, hint, result.rssi)
        } catch (_: Exception) {
        }
      }

      override fun onScanFailed(errorCode: Int) {
        scanning = false
        try {
          onError(errorCode)
        } catch (_: Exception) {
        }
      }
    }
}
