import AVFoundation
import CoreImage
import PencilKit
import SwiftUI
import UIKit
import Vision
import VisionKit

// MARK: - 1. VisionKit 多页文档扫描相机（自动裁边、透视矫正、阴影处理、手动改框）

public struct DocumentCameraScannerSheet: UIViewControllerRepresentable {
    public let onScannedImages: ([UIImage]) -> Void
    public let onCancel: () -> Void
    public let onError: (String) -> Void

    public init(
        onScannedImages: @escaping ([UIImage]) -> Void,
        onCancel: @escaping () -> Void,
        onError: @escaping (String) -> Void
    ) {
        self.onScannedImages = onScannedImages
        self.onCancel = onCancel
        self.onError = onError
    }

    public static var isSupportedOnDevice: Bool {
        VNDocumentCameraViewController.isSupported
    }

    public func makeCoordinator() -> Coordinator {
        Coordinator(parent: self)
    }

    public func makeUIViewController(context: Context) -> VNDocumentCameraViewController {
        let vc = VNDocumentCameraViewController()
        vc.delegate = context.coordinator
        return vc
    }

    public func updateUIViewController(_ uiViewController: VNDocumentCameraViewController, context: Context) {}

    public final class Coordinator: NSObject, VNDocumentCameraViewControllerDelegate {
        private let parent: DocumentCameraScannerSheet

        init(parent: DocumentCameraScannerSheet) {
            self.parent = parent
        }

        public func documentCameraViewController(
            _ controller: VNDocumentCameraViewController,
            didFinishWith scan: VNDocumentCameraScan
        ) {
            var images: [UIImage] = []
            images.reserveCapacity(scan.pageCount)
            for idx in 0..<scan.pageCount {
                images.append(scan.imageOfPage(at: idx))
            }
            parent.onScannedImages(images)
        }

        public func documentCameraViewControllerDidCancel(_ controller: VNDocumentCameraViewController) {
            parent.onCancel()
        }

        public func documentCameraViewController(
            _ controller: VNDocumentCameraViewController,
            didFailWithError error: Error
        ) {
            parent.onError(error.localizedDescription)
        }
    }
}

// MARK: - 2. 普通彩色相机拍照（100% 保留红笔批改与铅笔原貌）

public struct ColorCameraPickerSheet: UIViewControllerRepresentable {
    public let onCaptured: (UIImage) -> Void
    public let onCancel: () -> Void

    public static var isCameraAvailable: Bool {
        UIImagePickerController.isSourceTypeAvailable(.camera)
    }

    public func makeCoordinator() -> Coordinator {
        Coordinator(parent: self)
    }

    public func makeUIViewController(context: Context) -> UIImagePickerController {
        let picker = UIImagePickerController()
        picker.sourceType = .camera
        picker.cameraCaptureMode = .photo
        picker.allowsEditing = false
        picker.delegate = context.coordinator
        return picker
    }

    public func updateUIViewController(_ uiViewController: UIImagePickerController, context: Context) {}

    public final class Coordinator: NSObject, UINavigationControllerDelegate, UIImagePickerControllerDelegate {
        private let parent: ColorCameraPickerSheet

        init(parent: ColorCameraPickerSheet) {
            self.parent = parent
        }

        public func imagePickerController(
            _ picker: UIImagePickerController,
            didFinishPickingMediaWithInfo info: [UIImagePickerController.InfoKey: Any]
        ) {
            if let img = info[.originalImage] as? UIImage {
                parent.onCaptured(img)
            } else {
                parent.onCancel()
            }
        }

        public func imagePickerControllerDidCancel(_ picker: UIImagePickerController) {
            parent.onCancel()
        }
    }
}

// MARK: - 3. 离线图片二维码解码器（支持相册选图 / 截图配对兜底，A3）

public enum QRCodeImageDecoder {
    /// 仅在本地离线解码图片中的二维码文本（优先 Vision，回退 CoreImage `CIDetectorTypeQRCode`）。
    public static func decodeQRString(from image: UIImage) -> String? {
        if let cgImage = image.cgImage {
            let request = VNDetectBarcodesRequest()
            request.symbologies = [.qr]
            let handler = VNImageRequestHandler(cgImage: cgImage, options: [:])
            if (try? handler.perform([request])) != nil,
               let payload = request.results?
                   .compactMap({ $0.payloadStringValue })
                   .first(where: { !$0.isEmpty }) {
                return payload
            }
        }

        let ciImage: CIImage? = image.ciImage ?? image.cgImage.map { CIImage(cgImage: $0) }
        guard let ciImage,
              let detector = CIDetector(
                  ofType: CIDetectorTypeQRCode,
                  context: nil,
                  options: [CIDetectorAccuracy: CIDetectorAccuracyHigh]
              ) else {
            return nil
        }
        let features = detector.features(in: ciImage)
        for case let qr as CIQRCodeFeature in features {
            if let msg = qr.messageString, !msg.isEmpty {
                return msg
            }
        }
        return nil
    }
}

// MARK: - 4. iPad 原生二维码扫描器（A3：优先 DataScannerViewController，自动回退加固版 AVCaptureSession）

public struct IPadQRScannerSheet: UIViewControllerRepresentable {
    public let onCodeScanned: (String) -> Void
    public let onFailure: (String) -> Void
    public let onDiagnosticStage: ((String, String) -> Void)?

    public init(
        onCodeScanned: @escaping (String) -> Void,
        onFailure: @escaping (String) -> Void,
        onDiagnosticStage: ((String, String) -> Void)? = nil
    ) {
        self.onCodeScanned = onCodeScanned
        self.onFailure = onFailure
        self.onDiagnosticStage = onDiagnosticStage
    }

    public func makeUIViewController(context: Context) -> QRScannerHostViewController {
        let vc = QRScannerHostViewController()
        vc.onCodeScanned = onCodeScanned
        vc.onFailure = onFailure
        vc.onDiagnosticStage = onDiagnosticStage
        return vc
    }

    public func updateUIViewController(_ uiViewController: QRScannerHostViewController, context: Context) {}

    /// 宿主控制器：
    /// 1. 检查相机权限并记录脱敏阶段码 `qr_cam_auth`；
    /// 2. 优先尝试 `DataScannerViewController`（iPadOS 17+ 原生多任务/横竖屏高鲁棒识别）；
    /// 3. 不支持或启动失败时自动回退至支持 `isMultitaskingCameraAccessEnabled` 与中断恢复的 `AVCaptureSession`。
    public final class QRScannerHostViewController: UIViewController,
                                                    DataScannerViewControllerDelegate,
                                                    AVCaptureMetadataOutputObjectsDelegate {
        var onCodeScanned: ((String) -> Void)?
        var onFailure: ((String) -> Void)?
        var onDiagnosticStage: ((String, String) -> Void)?

        private var dataScannerVC: DataScannerViewController?
        private var captureSession: AVCaptureSession?
        private var previewLayer: AVCaptureVideoPreviewLayer?
        private var rotationCoordinator: AVCaptureDevice.RotationCoordinator?
        private var rotationObservation: NSKeyValueObservation?
        private var sessionObservers: [NSObjectProtocol] = []
        private var statusOverlayLabel: UILabel?
        private var hasDelivered = false

        public override func viewDidLoad() {
            super.viewDidLoad()
            view.backgroundColor = .black
            setupStatusOverlay()
            configureAfterCameraPermission()
        }

        public override func viewDidLayoutSubviews() {
            super.viewDidLayoutSubviews()
            previewLayer?.frame = view.bounds
            syncPreviewRotation()
        }

        public override func viewWillDisappear(_ animated: Bool) {
            super.viewWillDisappear(animated)
            stopAllScanners()
        }

        deinit {
            for obs in sessionObservers {
                NotificationCenter.default.removeObserver(obs)
            }
        }

        private func setupStatusOverlay() {
            let label = UILabel()
            label.translatesAutoresizingMaskIntoConstraints = false
            label.textColor = .white
            label.font = .preferredFont(forTextStyle: .footnote)
            label.textAlignment = .center
            label.numberOfLines = 2
            label.backgroundColor = UIColor.black.withAlphaComponent(0.55)
            label.layer.cornerRadius = 10
            label.layer.masksToBounds = true
            label.text = "  正在准备摄像头，请对准电脑端配对二维码…  "
            view.addSubview(label)
            NSLayoutConstraint.activate([
                label.topAnchor.constraint(equalTo: view.safeAreaLayoutGuide.topAnchor, constant: 16),
                label.centerXAnchor.constraint(equalTo: view.centerXAnchor),
                label.leadingAnchor.constraint(greaterThanOrEqualTo: view.leadingAnchor, constant: 20),
                label.trailingAnchor.constraint(lessThanOrEqualTo: view.trailingAnchor, constant: -20),
                label.heightAnchor.constraint(greaterThanOrEqualToConstant: 34)
            ])
            self.statusOverlayLabel = label
        }

        private func updateOverlayHint(_ text: String) {
            statusOverlayLabel?.text = "  \(text)  "
            if let label = statusOverlayLabel {
                view.bringSubviewToFront(label)
            }
        }

        private func configureAfterCameraPermission() {
            switch AVCaptureDevice.authorizationStatus(for: .video) {
            case .authorized:
                onDiagnosticStage?("qr_cam_auth", "authorized")
                startPreferredScanner()
            case .notDetermined:
                onDiagnosticStage?("qr_cam_auth", "requesting")
                AVCaptureDevice.requestAccess(for: .video) { [weak self] granted in
                    DispatchQueue.main.async {
                        guard let self else { return }
                        self.onDiagnosticStage?("qr_cam_auth", granted ? "granted" : "denied")
                        if granted {
                            self.startPreferredScanner()
                        } else {
                            self.onFailure?("未开启相机权限，你可点击下方「从相册/截图识码」或「改用手动配对」连接电脑。")
                        }
                    }
                }
            default:
                onDiagnosticStage?("qr_cam_auth", "denied_or_restricted")
                onFailure?("相机权限已关闭，请在 iPad 系统设置中允许相机访问，或使用「从相册/截图识码」/「手动配对」。")
            }
        }

        private func startPreferredScanner() {
            if DataScannerViewController.isSupported && DataScannerViewController.isAvailable {
                if tryStartDataScanner() {
                    return
                }
            }
            onDiagnosticStage?("qr_engine", "avcapture_fallback")
            setupAVCaptureFallback()
        }

        private func tryStartDataScanner() -> Bool {
            let scanner = DataScannerViewController(
                recognizedDataTypes: [.barcode(symbologies: [.qr])],
                qualityLevel: .accurate,
                recognizesMultipleItems: false,
                isHighFrameRateTrackingEnabled: false,
                isPinchToZoomEnabled: true,
                isGuidanceEnabled: true,
                isHighlightingEnabled: true
            )
            scanner.delegate = self

            addChild(scanner)
            scanner.view.frame = view.bounds
            scanner.view.autoresizingMask = [.flexibleWidth, .flexibleHeight]
            view.insertSubview(scanner.view, at: 0)
            scanner.didMove(toParent: self)

            do {
                try scanner.startScanning()
                self.dataScannerVC = scanner
                onDiagnosticStage?("qr_engine", "datascanner_ok")
                onDiagnosticStage?("qr_preview", "running")
                updateOverlayHint("请将电脑端「手机互联」配对二维码置于取景框内")
                return true
            } catch {
                scanner.willMove(toParent: nil)
                scanner.view.removeFromSuperview()
                scanner.removeFromParent()
                onDiagnosticStage?("qr_engine", "datascanner_failed")
                return false
            }
        }

        private func setupAVCaptureFallback() {
            let session = AVCaptureSession()
            session.beginConfiguration()

            if session.isMultitaskingCameraAccessSupported {
                session.isMultitaskingCameraAccessEnabled = true
            }

            let discovery = AVCaptureDevice.DiscoverySession(
                deviceTypes: [.builtInWideAngleCamera, .builtInUltraWideCamera],
                mediaType: .video,
                position: .unspecified
            )
            guard let camera = discovery.devices.first(where: { $0.position == .back }) ?? discovery.devices.first,
                  let input = try? AVCaptureDeviceInput(device: camera),
                  session.canAddInput(input) else {
                session.commitConfiguration()
                onDiagnosticStage?("qr_preview", "no_camera_input")
                onFailure?("当前环境无法打开摄像头，请改用「从相册/截图识码」或「手动配对」。")
                return
            }
            session.addInput(input)

            let output = AVCaptureMetadataOutput()
            guard session.canAddOutput(output) else {
                session.commitConfiguration()
                onDiagnosticStage?("qr_preview", "no_metadata_output")
                onFailure?("无法初始化二维码识别通道，请改用「从相册/截图识码」或「手动配对」。")
                return
            }
            session.addOutput(output)
            output.setMetadataObjectsDelegate(self, queue: .main)

            guard output.availableMetadataObjectTypes.contains(.qr) else {
                session.commitConfiguration()
                onDiagnosticStage?("qr_preview", "qr_type_unsupported")
                onFailure?("当前摄像头通道不支持二维码元数据识别，请使用「从相册/截图识码」或「手动配对」。")
                return
            }
            output.metadataObjectTypes = [.qr]
            session.commitConfiguration()

            let layer = AVCaptureVideoPreviewLayer(session: session)
            layer.videoGravity = .resizeAspectFill
            layer.frame = view.bounds
            view.layer.insertSublayer(layer, at: 0)
            self.previewLayer = layer
            self.captureSession = session

            let coordinator = AVCaptureDevice.RotationCoordinator(device: camera, previewLayer: layer)
            self.rotationCoordinator = coordinator
            self.rotationObservation = coordinator.observe(\.videoRotationAngleForHorizonLevelPreview, options: [.initial, .new]) { [weak self] _, _ in
                DispatchQueue.main.async {
                    self?.syncPreviewRotation()
                }
            }

            registerSessionInterruptionObservers(for: session)
            updateOverlayHint("请将电脑端「手机互联」配对二维码置于取景框内")
            onDiagnosticStage?("qr_preview", "avcapture_starting")

            DispatchQueue.global(qos: .userInitiated).async {
                session.startRunning()
            }
        }

        private func registerSessionInterruptionObservers(for session: AVCaptureSession) {
            let nc = NotificationCenter.default
            let errObs = nc.addObserver(
                forName: AVCaptureSession.runtimeErrorNotification,
                object: session,
                queue: .main
            ) { [weak self] _ in
                self?.onDiagnosticStage?("qr_preview", "runtime_error")
                self?.updateOverlayHint("摄像头通道临时中断，可重试或改用相册识码 / 手动配对")
            }

            let intObs = nc.addObserver(
                forName: AVCaptureSession.wasInterruptedNotification,
                object: session,
                queue: .main
            ) { [weak self] _ in
                self?.onDiagnosticStage?("qr_preview", "interrupted")
                self?.updateOverlayHint("摄像头被分屏或系统临时暂停，恢复窗口后自动继续")
            }

            let endObs = nc.addObserver(
                forName: AVCaptureSession.interruptionEndedNotification,
                object: session,
                queue: .main
            ) { [weak self] _ in
                self?.onDiagnosticStage?("qr_preview", "resumed")
                self?.updateOverlayHint("请将电脑端「手机互联」配对二维码置于取景框内")
                if !session.isRunning {
                    DispatchQueue.global(qos: .userInitiated).async {
                        session.startRunning()
                    }
                }
            }

            sessionObservers = [errObs, intObs, endObs]
        }

        private func syncPreviewRotation() {
            guard let connection = previewLayer?.connection,
                  let angle = rotationCoordinator?.videoRotationAngleForHorizonLevelPreview,
                  connection.isVideoRotationAngleSupported(angle) else {
                return
            }
            connection.videoRotationAngle = angle
        }

        private func stopAllScanners() {
            rotationObservation?.invalidate()
            rotationObservation = nil
            dataScannerVC?.stopScanning()
            if let session = captureSession, session.isRunning {
                DispatchQueue.global(qos: .userInitiated).async {
                    session.stopRunning()
                }
            }
        }

        private func deliverScannedCodeOnce(_ raw: String) {
            guard !hasDelivered else { return }
            let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
            guard !trimmed.isEmpty else { return }
            hasDelivered = true
            onDiagnosticStage?("qr_detected", "camera_ok")
            stopAllScanners()
            onCodeScanned?(trimmed)
        }

        // MARK: DataScannerViewControllerDelegate

        public func dataScanner(_ dataScanner: DataScannerViewController, didAdd addedItems: [RecognizedItem], allItems: [RecognizedItem]) {
            extractBarcodeFromItems(addedItems)
        }

        public func dataScanner(_ dataScanner: DataScannerViewController, didUpdate updatedItems: [RecognizedItem], allItems: [RecognizedItem]) {
            extractBarcodeFromItems(updatedItems)
        }

        public func dataScanner(_ dataScanner: DataScannerViewController, didTapOn item: RecognizedItem) {
            extractBarcodeFromItems([item])
        }

        private func extractBarcodeFromItems(_ items: [RecognizedItem]) {
            guard !hasDelivered else { return }
            for item in items {
                if case .barcode(let barcode) = item,
                   let payload = barcode.payloadStringValue,
                   !payload.isEmpty {
                    deliverScannedCodeOnce(payload)
                    return
                }
            }
        }

        // MARK: AVCaptureMetadataOutputObjectsDelegate

        public func metadataOutput(
            _ output: AVCaptureMetadataOutput,
            didOutput metadataObjects: [AVMetadataObject],
            from connection: AVCaptureConnection
        ) {
            guard !hasDelivered,
                  let obj = metadataObjects.first as? AVMetadataMachineReadableCodeObject,
                  obj.type == .qr,
                  let raw = obj.stringValue,
                  !raw.isEmpty else {
                return
            }
            deliverScannedCodeOnce(raw)
        }
    }
}

// MARK: - 5. Apple Pencil 批注透明叠加画布 (PencilKit，A2：严防每次重绘抢夺文本焦点)

public struct PencilAnnotationOverlay: UIViewRepresentable {
    public let canvasPixelSize: CGSize
    public let drawingData: Data?
    public let allowFingerDrawing: Bool
    public let isEditingInk: Bool
    public let isWorkspaceActive: Bool
    public let onDrawingChanged: (Data?) -> Void

    public init(
        canvasPixelSize: CGSize,
        drawingData: Data?,
        allowFingerDrawing: Bool,
        isEditingInk: Bool,
        isWorkspaceActive: Bool = true,
        onDrawingChanged: @escaping (Data?) -> Void
    ) {
        self.canvasPixelSize = canvasPixelSize
        self.drawingData = drawingData
        self.allowFingerDrawing = allowFingerDrawing
        self.isEditingInk = isEditingInk
        self.isWorkspaceActive = isWorkspaceActive
        self.onDrawingChanged = onDrawingChanged
    }

    public func makeCoordinator() -> Coordinator {
        Coordinator(parent: self)
    }

    public func makeUIView(context: Context) -> PKCanvasView {
        let canvas = PKCanvasView()
        canvas.backgroundColor = .clear
        canvas.isOpaque = false
        canvas.tool = PKInkingTool(.pen, color: .systemRed, width: 4.5)
        canvas.delegate = context.coordinator
        context.coordinator.toolPicker.addObserver(canvas)
        return canvas
    }

    public func updateUIView(_ canvas: PKCanvasView, context: Context) {
        context.coordinator.parent = self
        let effectiveEditing = isEditingInk && isWorkspaceActive
        canvas.isUserInteractionEnabled = effectiveEditing
        canvas.drawingPolicy = allowFingerDrawing ? .anyInput : .pencilOnly

        if !context.coordinator.isUpdatingFromCanvas {
            if let data = drawingData, !data.isEmpty, let decoded = try? PKDrawing(data: data) {
                if canvas.drawing.dataRepresentation() != data {
                    context.coordinator.suppressCallback = true
                    canvas.drawing = decoded
                    context.coordinator.suppressCallback = false
                }
            } else if !canvas.drawing.bounds.isEmpty {
                context.coordinator.suppressCallback = true
                canvas.drawing = PKDrawing()
                context.coordinator.suppressCallback = false
            }
        }

        // 将画布逻辑坐标系缩放到与原图像素尺寸一致，保证导出合成笔迹 1:1 对齐
        if canvasPixelSize.width > 1, canvas.bounds.width > 1 {
            let scaleFactor = canvas.bounds.width / canvasPixelSize.width
            canvas.minimumZoomScale = scaleFactor
            canvas.maximumZoomScale = scaleFactor
            canvas.contentSize = CGSize(
                width: canvasPixelSize.width * scaleFactor,
                height: canvasPixelSize.height * scaleFactor
            )
            if abs(canvas.zoomScale - scaleFactor) > 0.001 {
                canvas.zoomScale = scaleFactor
            }
        }

        // A2：仅在用户主动从「非批注 -> 进入批注」的边沿请求 FirstResponder；绝不在后续每次 SwiftUI 视图刷新时从 TextField/TextEditor 抢走焦点！
        let enteredEditingEdge = effectiveEditing && !context.coordinator.wasEffectiveEditing
        let leftEditingEdge = !effectiveEditing && context.coordinator.wasEffectiveEditing
        context.coordinator.wasEffectiveEditing = effectiveEditing

        context.coordinator.toolPicker.setVisible(effectiveEditing, forFirstResponder: canvas)
        if enteredEditingEdge && !canvas.isFirstResponder {
            DispatchQueue.main.async {
                if context.coordinator.wasEffectiveEditing && !canvas.isFirstResponder {
                    canvas.becomeFirstResponder()
                }
            }
        } else if (leftEditingEdge || !effectiveEditing) && canvas.isFirstResponder {
            canvas.resignFirstResponder()
        }
    }

    public final class Coordinator: NSObject, PKCanvasViewDelegate {
        var parent: PencilAnnotationOverlay
        let toolPicker = PKToolPicker()
        var isUpdatingFromCanvas = false
        var suppressCallback = false
        var wasEffectiveEditing = false

        init(parent: PencilAnnotationOverlay) {
            self.parent = parent
        }

        public func canvasViewDrawingDidChange(_ canvasView: PKCanvasView) {
            guard !suppressCallback else { return }
            isUpdatingFromCanvas = true
            defer { isUpdatingFromCanvas = false }
            let data = canvasView.drawing.bounds.isEmpty ? nil : canvasView.drawing.dataRepresentation()
            parent.onDrawingChanged(data)
        }
    }
}

// MARK: - 6. iPad 精准锚定系统分享面板与文件导出器（A4 / B06：防 Popover 重入崩溃并诚实回报 completed 状态）

public struct AnchoredShareTriggerView: UIViewRepresentable {
    @Binding public var pendingItemsToShare: [Any]?
    public let onCompleted: (Bool) -> Void

    public init(pendingItemsToShare: Binding<[Any]?>, onCompleted: @escaping (Bool) -> Void) {
        self._pendingItemsToShare = pendingItemsToShare
        self.onCompleted = onCompleted
    }

    public func makeCoordinator() -> Coordinator {
        Coordinator()
    }

    public func makeUIView(context: Context) -> UIView {
        let view = UIView(frame: .zero)
        view.backgroundColor = .clear
        view.isUserInteractionEnabled = false
        return view
    }

    public func updateUIView(_ anchorView: UIView, context: Context) {
        guard let items = pendingItemsToShare, !items.isEmpty else { return }
        guard !context.coordinator.isPresenting else { return }
        guard anchorView.window != nil, let presenter = Self.topmostPresenter(from: anchorView) else { return }
        guard presenter.presentedViewController == nil else { return }

        context.coordinator.isPresenting = true
        let completion = onCompleted

        DispatchQueue.main.async {
            self.pendingItemsToShare = nil
            let activityVC = UIActivityViewController(activityItems: items, applicationActivities: nil)
            if let popover = activityVC.popoverPresentationController {
                popover.sourceView = anchorView
                popover.sourceRect = anchorView.bounds.isEmpty
                    ? CGRect(x: 0, y: 0, width: 32, height: 32)
                    : anchorView.bounds
                popover.permittedArrowDirections = .any
            }
            activityVC.completionWithItemsHandler = { _, completed, _, _ in
                context.coordinator.isPresenting = false
                completion(completed)
            }
            presenter.present(activityVC, animated: true)
        }
    }

    public final class Coordinator {
        var isPresenting = false
    }

    private static func topmostPresenter(from view: UIView) -> UIViewController? {
        var responder: UIResponder? = view
        while let current = responder {
            if let vc = current as? UIViewController {
                var top = vc
                while let presented = top.presentedViewController {
                    top = presented
                }
                return top
            }
            responder = current.next
        }
        return view.window?.rootViewController
    }
}

public struct FileExportDocumentPickerSheet: UIViewControllerRepresentable {
    public let urls: [URL]
    public let onDone: (Bool) -> Void

    public func makeCoordinator() -> Coordinator {
        Coordinator(onDone: onDone)
    }

    public func makeUIViewController(context: Context) -> UIDocumentPickerViewController {
        let vc = UIDocumentPickerViewController(forExporting: urls, asCopy: true)
        vc.delegate = context.coordinator
        return vc
    }

    public func updateUIViewController(_ uiViewController: UIDocumentPickerViewController, context: Context) {}

    public final class Coordinator: NSObject, UIDocumentPickerDelegate {
        let onDone: (Bool) -> Void
        init(onDone: @escaping (Bool) -> Void) { self.onDone = onDone }

        public func documentPicker(_ controller: UIDocumentPickerViewController, didPickDocumentsAt urls: [URL]) {
            onDone(true)
        }

        public func documentPickerWasCancelled(_ controller: UIDocumentPickerViewController) {
            onDone(false)
        }
    }
}
