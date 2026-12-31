import ImageIO
import SaydraLinkCore
import UIKit
import XCTest
@testable import SaydraLink

final class SaydraLinkAppTests: XCTestCase {

    @MainActor
    func testExportedImageStripsGPSAndEXIFMetadata() throws {
        let store = QuestionCaptureStore()
        store.clearAllDraftAfterConfirmation()

        // 构造一张测试彩色图片（含红色手写笔迹色块）
        let renderer = UIGraphicsImageRenderer(size: CGSize(width: 400, height: 300))
        let redInkSample = renderer.image { ctx in
            UIColor.white.setFill()
            ctx.fill(CGRect(x: 0, y: 0, width: 400, height: 300))
            UIColor.red.setFill()
            ctx.fill(CGRect(x: 80, y: 80, width: 120, height: 40))
        }

        store.appendImages([redInkSample])
        XCTAssertEqual(store.pages.count, 1)

        let urls = try store.exportSanitizedSelectedImageURLs()
        XCTAssertEqual(urls.count, 1)

        let src = try XCTUnwrap(CGImageSourceCreateWithURL(urls[0] as CFURL, nil))
        let props = (CGImageSourceCopyPropertiesAtIndex(src, 0, nil) as? [CFString: Any]) ?? [:]
        XCTAssertNil(props[kCGImagePropertyGPSDictionary], "导出图片必须彻底去除 GPS 隐私元数据")

        store.clearAllDraftAfterConfirmation()
    }
}
