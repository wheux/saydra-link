package com.saydralink.app

import com.saydralink.app.data.AppMode
import com.saydralink.app.ui.AppUiState
import org.junit.Assert.assertEquals
import org.junit.Test

class SystemMicNavigationTest {
    @Test
    fun switchingPagesKeepsStreamAndMuteUntilExplicitStop() {
        for (muted in listOf(false, true)) {
            val active = AppUiState(
                mode = AppMode.SYSTEM_MIC, sysMicStreaming = true, sysMicMuted = muted,
                sysMicBanner = "供音中", draftText = "未发送"
            )
            var state = active
            for (page in listOf(AppMode.TRANSFER, AppMode.SYSTEM_MIC) + AppMode.values()) {
                state = state.selectPage(page)
                assertEquals(active.copy(mode = page), state)
                assertEquals(AppMode.SYSTEM_MIC, state.pcMode)
                assertEquals(page, state.copy(sysMicStreaming = false).pcMode)
            }
        }
    }

    @Test
    fun returningAfterStopDoesNotReopenMicrophone() {
        val stopped = AppUiState(mode = AppMode.TRANSFER, sysMicBanner = "已停止")
        assertEquals(AppUiState(mode = AppMode.SYSTEM_MIC), stopped.selectPage(AppMode.SYSTEM_MIC))
    }
}
