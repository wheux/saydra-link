package com.saydralink.app.network

import com.saydralink.app.data.PairedHost
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext
import org.json.JSONObject
import java.net.DatagramPacket
import java.net.DatagramSocket
import java.net.Inet4Address
import java.net.InetAddress
import java.net.NetworkInterface
import java.net.SocketTimeoutException

/**
 * 局域网同身份发现客户端（UDP 48766）：
 * 当路由器 DHCP 改变了电脑 IP 时，广播探测包并严格按既有证书 SHA-256 指纹核对回复，
 * 自动定位原电脑的新 IP 并复用原有授权，无需重新扫码。
 */
object LanDiscoveryClient {
    const val DISCOVERY_PORT = 48766

    data class DiscoveredHost(
        val ip: String,
        val port: Int,
        val pcName: String,
        val serverId: String,
        val certFp: String
    )

    suspend fun discoverSamePc(target: PairedHost, timeoutMs: Int = 1800): DiscoveredHost? =
        withContext(Dispatchers.IO) {
            runCatching {
                val socket = DatagramSocket().apply {
                    broadcast = true
                    soTimeout = 450
                }
                socket.use { sock ->
                    val probeJson = JSONObject().apply {
                        put("type", "saydra.discover")
                        put("serverId", target.serverId)
                        put("certFp", target.certFingerprint)
                    }.toString().toByteArray(Charsets.UTF_8)

                    val targets = collectBroadcastAddresses()
                    for (addr in targets) {
                        runCatching {
                            sock.send(DatagramPacket(probeJson, probeJson.size, addr, DISCOVERY_PORT))
                        }
                    }

                    val deadline = System.currentTimeMillis() + timeoutMs
                    val recvBuf = ByteArray(2048)
                    while (System.currentTimeMillis() < deadline) {
                        val packet = DatagramPacket(recvBuf, recvBuf.size)
                        try {
                            sock.receive(packet)
                        } catch (_: SocketTimeoutException) {
                            continue
                        }
                        val text = String(packet.data, 0, packet.length, Charsets.UTF_8)
                        val obj = runCatching { JSONObject(text) }.getOrNull() ?: continue
                        if (obj.optString("type") != "saydra.announce") continue
                        val fp = obj.optString("certFp", "").trim().lowercase()
                        // 必须与本地已保存的证书 SHA-256 指纹完全一致，杜绝连到局域网其他电脑
                        if (fp != target.certFingerprint.trim().lowercase()) continue
                        val ip = obj.optString("ip", "").trim().ifEmpty { packet.address.hostAddress.orEmpty() }
                        val port = obj.optInt("port", target.port)
                        if (ip.isBlank() || port !in 1..65535) continue
                        return@runCatching DiscoveredHost(
                            ip = ip,
                            port = port,
                            pcName = obj.optString("pcName", target.pcName),
                            serverId = obj.optString("serverId", target.serverId),
                            certFp = fp
                        )
                    }
                    null
                }
            }.getOrNull()
        }

    private fun collectBroadcastAddresses(): List<InetAddress> {
        val out = LinkedHashSet<InetAddress>()
        runCatching { out.add(InetAddress.getByName("255.255.255.255")) }
        runCatching {
            val ifaces = NetworkInterface.getNetworkInterfaces() ?: return@runCatching
            while (ifaces.hasMoreElements()) {
                val nif = ifaces.nextElement()
                if (!nif.isUp || nif.isLoopback) continue
                for (ia in nif.interfaceAddresses) {
                    val addr = ia.address
                    val bcast = ia.broadcast
                    if (addr is Inet4Address && bcast != null) {
                        out.add(bcast)
                    }
                }
            }
        }
        return out.toList()
    }
}
