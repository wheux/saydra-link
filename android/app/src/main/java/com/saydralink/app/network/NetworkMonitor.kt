package com.saydralink.app.network

import android.content.Context
import android.net.ConnectivityManager
import android.net.LinkProperties
import android.net.Network
import android.net.NetworkCapabilities
import android.net.NetworkRequest

/**
 * 监听 Wi-Fi / 局域网恢复及 IP 漫游切换事件（修复风险 9）：
 * - 网络恢复或本地 Wi-Fi 链路地址变化时通知控制器自动重连已授权电脑（仅恢复连接，不自动开麦）。
 */
class NetworkMonitor(
    context: Context,
    private val onWifiAvailable: () -> Unit,
    private val onWifiLost: () -> Unit
) {
    private val cm = context.applicationContext.getSystemService(Context.CONNECTIVITY_SERVICE) as? ConnectivityManager
    private var registered = false
    @Volatile private var lastAddressesSig: String = ""

    private val callback = object : ConnectivityManager.NetworkCallback() {
        override fun onAvailable(network: Network) {
            onWifiAvailable()
        }

        override fun onLinkPropertiesChanged(network: Network, linkProperties: LinkProperties) {
            val sig = linkProperties.linkAddresses
                .mapNotNull { it.address?.hostAddress }
                .sorted()
                .joinToString(",")
            if (sig.isNotBlank() && sig != lastAddressesSig) {
                val hadPrev = lastAddressesSig.isNotBlank()
                lastAddressesSig = sig
                if (hadPrev) onWifiAvailable()
            }
        }

        override fun onLost(network: Network) {
            lastAddressesSig = ""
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
