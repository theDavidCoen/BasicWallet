package app.basic.wallet

import android.annotation.SuppressLint
import android.bluetooth.BluetoothDevice
import android.bluetooth.BluetoothGatt
import android.bluetooth.BluetoothGattCharacteristic
import android.bluetooth.BluetoothGattDescriptor
import android.bluetooth.BluetoothGattServer
import android.bluetooth.BluetoothGattServerCallback
import android.bluetooth.BluetoothGattService
import android.bluetooth.BluetoothManager
import android.bluetooth.BluetoothProfile
import android.content.Context
import android.os.Build
import android.util.Log
import java.util.concurrent.ConcurrentHashMap

class BitchatMeshGattServer(
  private val context: Context,
  private val onBytes: (BluetoothDevice, ByteArray) -> Unit,
  private val onMtu: (BluetoothDevice, Int) -> Unit,
  private val onConnected: (BluetoothDevice) -> Unit,
  private val onDisconnected: (BluetoothDevice) -> Unit,
  private val onServiceReady: () -> Unit,
  private val onNotifySent: (BluetoothDevice, Boolean) -> Unit = { _, _ -> },
  private val onSubscribed: (BluetoothDevice, Boolean) -> Unit = { _, _ -> },
) {
  private var server: BluetoothGattServer? = null
  private var characteristic: BluetoothGattCharacteristic? = null
  private val subscribed = ConcurrentHashMap.newKeySet<BluetoothDevice>()
  private val connected = ConcurrentHashMap.newKeySet<BluetoothDevice>()
  @Volatile var serviceReady: Boolean = false
    private set

  @SuppressLint("MissingPermission")
  fun open(): Boolean {
    close()
    val mgr = context.getSystemService(Context.BLUETOOTH_SERVICE) as? BluetoothManager ?: return false
    server = mgr.openGattServer(context, callback) ?: return false
    val service =
      BluetoothGattService(BitchatMeshUuids.SERVICE, BluetoothGattService.SERVICE_TYPE_PRIMARY)
    val ch =
      BluetoothGattCharacteristic(
        BitchatMeshUuids.CHARACTERISTIC,
        BluetoothGattCharacteristic.PROPERTY_WRITE or
          BluetoothGattCharacteristic.PROPERTY_WRITE_NO_RESPONSE or
          BluetoothGattCharacteristic.PROPERTY_NOTIFY or
          BluetoothGattCharacteristic.PROPERTY_READ,
        BluetoothGattCharacteristic.PERMISSION_WRITE or BluetoothGattCharacteristic.PERMISSION_READ,
      )
    val cccd =
      BluetoothGattDescriptor(
        BitchatMeshUuids.CCCD,
        BluetoothGattDescriptor.PERMISSION_READ or BluetoothGattDescriptor.PERMISSION_WRITE,
      )
    cccd.value = BluetoothGattDescriptor.DISABLE_NOTIFICATION_VALUE
    ch.addDescriptor(cccd)
    service.addCharacteristic(ch)
    characteristic = ch
    serviceReady = false
    server?.addService(service)
    return true
  }

  @SuppressLint("MissingPermission")
  fun close() {
    serviceReady = false
    try {
      server?.close()
    } catch (_: Exception) {
    }
    server = null
    characteristic = null
    subscribed.clear()
    // Keep the connected set until disconnect callbacks or a verified
    // BluetoothManager state says the link is down. Clearing here hid live links.
  }

  fun forgetDisconnected(device: BluetoothDevice) {
    connected.remove(device)
    subscribed.remove(device)
  }

  fun isOpen(): Boolean = server != null

  fun connectedDevices(): List<BluetoothDevice> = connected.toList()

  fun isSubscribed(device: BluetoothDevice): Boolean = subscribed.contains(device)

  @SuppressLint("MissingPermission")
  fun cancelConnection(device: BluetoothDevice) {
    try {
      server?.cancelConnection(device)
    } catch (_: Exception) {
    }
  }

  @SuppressLint("MissingPermission")
  fun notify(device: BluetoothDevice, payload: ByteArray): Boolean {
    val srv = server ?: return false
    val ch = characteristic ?: return false
    if (!subscribed.contains(device)) {
      Log.d("BitchatMesh", "notify skipped before subscribe")
      return false
    }
    return try {
      if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
        srv.notifyCharacteristicChanged(device, ch, false, payload) == BluetoothGatt.GATT_SUCCESS
      } else {
        @Suppress("DEPRECATION")
        run {
          ch.value = payload
          srv.notifyCharacteristicChanged(device, ch, false)
        }
      }
    } catch (_: Exception) {
      false
    }
  }

  private val callback =
    object : BluetoothGattServerCallback() {
      override fun onServiceAdded(status: Int, service: BluetoothGattService) {
        try {
          if (status == BluetoothGatt.GATT_SUCCESS && service.uuid == BitchatMeshUuids.SERVICE) {
            serviceReady = true
            onServiceReady()
          }
        } catch (_: Exception) {
        }
      }

      @SuppressLint("MissingPermission")
      override fun onConnectionStateChange(device: BluetoothDevice, status: Int, newState: Int) {
        try {
          if (newState == BluetoothProfile.STATE_CONNECTED) {
            connected.add(device)
            Log.d("BitchatMesh", "peripheral connect")
            onConnected(device)
          } else if (newState == BluetoothProfile.STATE_DISCONNECTED) {
            connected.remove(device)
            subscribed.remove(device)
            Log.d("BitchatMesh", "peripheral disconnect")
            onDisconnected(device)
          }
        } catch (_: Exception) {
        }
      }

      override fun onMtuChanged(device: BluetoothDevice, mtu: Int) {
        try {
          onMtu(device, mtu)
        } catch (_: Exception) {
        }
      }

      override fun onNotificationSent(device: BluetoothDevice, status: Int) {
        try {
          onNotifySent(device, status == BluetoothGatt.GATT_SUCCESS)
        } catch (_: Exception) {
        }
      }

      @SuppressLint("MissingPermission")
      override fun onCharacteristicReadRequest(
        device: BluetoothDevice,
        requestId: Int,
        offset: Int,
        characteristic: BluetoothGattCharacteristic,
      ) {
        try {
          server?.sendResponse(device, requestId, BluetoothGatt.GATT_SUCCESS, offset, ByteArray(0))
        } catch (_: Exception) {
        }
      }

      @SuppressLint("MissingPermission")
      override fun onCharacteristicWriteRequest(
        device: BluetoothDevice,
        requestId: Int,
        characteristic: BluetoothGattCharacteristic,
        preparedWrite: Boolean,
        responseNeeded: Boolean,
        offset: Int,
        value: ByteArray?,
      ) {
        try {
          if (characteristic.uuid != BitchatMeshUuids.CHARACTERISTIC || value == null) {
            if (responseNeeded) {
              server?.sendResponse(device, requestId, BluetoothGatt.GATT_FAILURE, offset, null)
            }
            return
          }
          if (value.size > BitchatMeshUuids.MAX_FRAME_BYTES) {
            if (responseNeeded) {
              server?.sendResponse(device, requestId, BluetoothGatt.GATT_FAILURE, offset, null)
            }
            return
          }
          val copy = value.copyOf()
          if (responseNeeded) {
            server?.sendResponse(device, requestId, BluetoothGatt.GATT_SUCCESS, offset, value)
          }
          onBytes(device, copy)
        } catch (_: Exception) {
        }
      }

      @SuppressLint("MissingPermission")
      override fun onDescriptorWriteRequest(
        device: BluetoothDevice,
        requestId: Int,
        descriptor: BluetoothGattDescriptor,
        preparedWrite: Boolean,
        responseNeeded: Boolean,
        offset: Int,
        value: ByteArray?,
      ) {
        try {
          if (descriptor.uuid == BitchatMeshUuids.CCCD && value != null) {
            descriptor.value = value
            val enable =
              value.contentEquals(BluetoothGattDescriptor.ENABLE_NOTIFICATION_VALUE) ||
                value.contentEquals(BluetoothGattDescriptor.ENABLE_INDICATION_VALUE)
            if (enable) subscribed.add(device) else subscribed.remove(device)
            Log.d("BitchatMesh", if (enable) "peripheral subscribe" else "peripheral unsubscribe")
            onSubscribed(device, enable)
            if (responseNeeded) {
              server?.sendResponse(device, requestId, BluetoothGatt.GATT_SUCCESS, offset, value)
            }
            return
          }
          if (responseNeeded) {
            server?.sendResponse(device, requestId, BluetoothGatt.GATT_FAILURE, offset, null)
          }
        } catch (_: Exception) {
        }
      }
    }
}
