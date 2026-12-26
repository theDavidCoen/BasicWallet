package app.basic.wallet

import android.annotation.SuppressLint
import android.bluetooth.BluetoothAdapter
import android.bluetooth.le.AdvertiseCallback
import android.bluetooth.le.AdvertiseData
import android.bluetooth.le.AdvertiseSettings
import android.bluetooth.le.BluetoothLeAdvertiser
import android.os.ParcelUuid

class BitchatMeshAdvertiser(
  private val adapter: BluetoothAdapter,
  private val onError: (Int) -> Unit,
) {
  private var advertiser: BluetoothLeAdvertiser? = null
  private var advertising = false
  private var lowLatency = false
  private var peerId: ByteArray = ByteArray(8)

  fun setPeerId(id: ByteArray) {
    if (id.size == 8) peerId = id.copyOf()
  }

  fun setLowLatency(enabled: Boolean) {
    if (lowLatency == enabled) return
    lowLatency = enabled
    if (advertising) {
      stop()
      start()
    }
  }

  @SuppressLint("MissingPermission")
  fun start() {
    if (advertising) return
    val adv = adapter.bluetoothLeAdvertiser ?: run {
      onError(-1)
      return
    }
    advertiser = adv
    val settings =
      AdvertiseSettings.Builder()
        .setAdvertiseMode(
          if (lowLatency) AdvertiseSettings.ADVERTISE_MODE_LOW_LATENCY
          else AdvertiseSettings.ADVERTISE_MODE_BALANCED,
        )
        .setTxPowerLevel(AdvertiseSettings.ADVERTISE_TX_POWER_MEDIUM)
        .setConnectable(true)
        .setTimeout(0)
        .build()
    val data =
      AdvertiseData.Builder()
        .setIncludeDeviceName(false)
        .setIncludeTxPowerLevel(false)
        .addServiceUuid(ParcelUuid(BitchatMeshUuids.SERVICE))
        .build()
    val scanResponse =
      AdvertiseData.Builder()
        .setIncludeDeviceName(false)
        .addServiceData(ParcelUuid(BitchatMeshUuids.SERVICE), peerId)
        .build()
    adv.startAdvertising(settings, data, scanResponse, callback)
    advertising = true
  }

  @SuppressLint("MissingPermission")
  fun stop() {
    if (!advertising) return
    try {
      advertiser?.stopAdvertising(callback)
    } catch (_: Exception) {
    }
    advertising = false
  }

  fun isAdvertising(): Boolean = advertising

  private val callback =
    object : AdvertiseCallback() {
      override fun onStartFailure(errorCode: Int) {
        try {
          advertising = false
          onError(errorCode)
        } catch (_: Exception) {
        }
      }

      override fun onStartSuccess(settingsInEffect: AdvertiseSettings?) {
        advertising = true
      }
    }
}
