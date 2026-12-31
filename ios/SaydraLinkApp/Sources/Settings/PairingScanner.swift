import AVFoundation
import CoreImage
import SwiftUI
import UIKit
import Vision
import VisionKit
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
