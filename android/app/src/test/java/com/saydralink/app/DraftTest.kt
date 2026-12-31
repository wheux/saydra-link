package com.saydralink.app

import com.saydralink.app.ui.*
import com.saydralink.app.data.*
import org.junit.Assert.*
import org.junit.Test

class DraftTest {
    @Test fun correctionsKeepContext() {
        assertEquals("明天下午四点", tidyDraftPart("明天下午三点，不对，四点"))
        assertEquals("保存到D盘", tidyDraftPart("保存到C盘，啊不对，D盘"))
        assertEquals("因为答案不对所以选B", tidyDraftPart("因为答案不对所以选B"))
        assertEquals("第3题的第2问", tidyDraftPart("第3题的第2问"))
        assertTrue(composeDraft("第一步\n不要改 A-1", "讨论").endsWith("1. 第一步\n2. 不要改 A-1"))
    }

    @Test fun resumeIsBoundToForegroundAuthorizationAndTime() {
        val host = PairedHost("pc", listOf("127.0.0.1"), "127.0.0.1", 1234, "fp", "phone", "test", "pc")
        val ui = AppUiState(authState = PairedAuthState.Authorized(host), resumeOnReconnect = true)
        assertTrue(ui.canResumeMic("phone", 1000, true))
        assertFalse(ui.canResumeMic("phone", 30001, true))
        assertFalse(ui.canResumeMic("phone", 1000, false))
        assertFalse(ui.canResumeMic("other", 1000, true))
        assertFalse(ui.copy(resumeOnReconnect = false).canResumeMic("phone", 0, true))
        assertFalse(ui.copy(speechListening = true).canResumeMic("phone", 0, true))
    }
}
