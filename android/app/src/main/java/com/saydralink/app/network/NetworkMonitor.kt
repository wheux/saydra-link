package com.saydralink.app.network

import android.content.Context
import android.net.ConnectivityManager
import android.net.Network
import android.net.NetworkCapabilities
import android.net.NetworkRequest

/**
 * 监听 Wi-Fi / 局域网恢复事件，网络恢复时通知控制器自动重连已授权电脑（仅恢复连接，不自动开麦）。
 */
class NetworkMonitor(
    context: Context,
    private val onWifiAvailable: () -> Unit,
    private val onWifiLost: () -> Unit
) {
    private val cm = context.applicationContext.getSystemService(Context.CONNECTIVITY_SERVICE) as? ConnectivityManager
    private var registered = false

    private val callback = object : ConnectivityManager.NetworkCallback() {
        override fun onAvailable(network: Network) {
            onWifiAvailable()
        }

        override fun onLost(network: Network) {
            onWifiLost()
        }
    }

    fun start() {
        val mgr = cm ?: return
        if (registered) return
        val req = NetworkRequest.Builder()
            .addTransportType(NetworkCapabilities.TRANSPORT_WIFI)
            .build()
        runCatching {
            mgr.registerNetworkCallback(req, callback)
            registered = true
        }
    }

    fun stop() {
        val mgr = cm ?: return
        if (!registered) return
        runCatching { mgr.unregisterNetworkCallback(callback) }
        registered = false
    }
}
