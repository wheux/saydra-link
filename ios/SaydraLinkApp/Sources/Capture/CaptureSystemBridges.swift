import AVFoundation
import PencilKit
import SwiftUI
import UIKit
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

// MARK: - 3. iPad 原生二维码扫描器（不依赖 iPhone，支持横屏/竖屏/分屏自动旋转对齐）

public struct IPadQRScannerSheet: UIViewControllerRepresentable {
    public let onCodeScanned: (String) -> Void
    public let onFailure: (String) -> Void

    public func makeUIViewController(context: Context) -> QRScannerViewController {
        let vc = QRScannerViewController()
        vc.onCodeScanned = onCodeScanned
        vc.onFailure = onFailure
        return vc
    }

    public func updateUIViewController(_ uiViewController: QRScannerViewController, context: Context) {}

    public final class QRScannerViewController: UIViewController, AVCaptureMetadataOutputObjectsDelegate {
        var onCodeScanned: ((String) -> Void)?
        var onFailure: ((String) -> Void)?

        private let session = AVCaptureSession()
        private var previewLayer: AVCaptureVideoPreviewLayer?
        private var rotationCoordinator: AVCaptureDevice.RotationCoordinator?
        private var rotationObservation: NSKeyValueObservation?
        private var hasDelivered = false

        public override func viewDidLoad() {
            super.viewDidLoad()
            view.backgroundColor = .black
            configureSessionAfterPermission()
        }

        public override func viewDidLayoutSubviews() {
            super.viewDidLayoutSubviews()
            previewLayer?.frame = view.bounds
            syncPreviewRotation()
        }

        public override func viewWillDisappear(_ animated: Bool) {
            super.viewWillDisappear(animated)
            rotationObservation?.invalidate()
            rotationObservation = nil
            if session.isRunning {
                DispatchQueue.global(qos: .userInitiated).async { [session] in
                    session.stopRunning()
                }
            }
        }

        private func configureSessionAfterPermission() {
            switch AVCaptureDevice.authorizationStatus(for: .video) {
            case .authorized:
                setupCameraSession()
            case .notDetermined:
                AVCaptureDevice.requestAccess(for: .video) { [weak self] granted in
                    DispatchQueue.main.async {
                        if granted {
                            self?.setupCameraSession()
                        } else {
                            self?.onFailure?("未开启相机权限，你也可以使用「手动配对」输入 IP、6 位配对码与 8 位证书短码连接电脑。")
                        }
                    }
                }
            default:
                onFailure?("相机权限已关闭，请在 iPad 系统设置中允许相机访问，或直接使用下方的「手动配对」。")
            }
        }

        private func setupCameraSession() {
            let discovery = AVCaptureDevice.DiscoverySession(
                deviceTypes: [.builtInWideAngleCamera],
                mediaType: .video,
                position: .unspecified
            )
            guard let camera = discovery.devices.first(where: { $0.position == .back }) ?? discovery.devices.first,
                  let input = try? AVCaptureDeviceInput(device: camera),
                  session.canAddInput(input) else {
                onFailure?("当前环境无法打开摄像头，请使用「手动配对」。")
                return
            }
            session.addInput(input)

            let output = AVCaptureMetadataOutput()
            guard session.canAddOutput(output) else {
                onFailure?("无法初始化二维码识别通道，请使用「手动配对」。")
                return
            }
            session.addOutput(output)
            output.setMetadataObjectsDelegate(self, queue: .main)
            if output.availableMetadataObjectTypes.contains(.qr) {
                output.metadataObjectTypes = [.qr]
            }

            let layer = AVCaptureVideoPreviewLayer(session: session)
            layer.videoGravity = .resizeAspectFill
            layer.frame = view.bounds
            view.layer.addSublayer(layer)
            self.previewLayer = layer

            let coordinator = AVCaptureDevice.RotationCoordinator(device: camera, previewLayer: layer)
            self.rotationCoordinator = coordinator
            self.rotationObservation = coordinator.observe(\.videoRotationAngleForHorizonLevelPreview, options: [.initial, .new]) { [weak self] _, _ in
                DispatchQueue.main.async {
                    self?.syncPreviewRotation()
                }
            }

            DispatchQueue.global(qos: .userInitiated).async { [session] in
                session.startRunning()
            }
        }

        private func syncPreviewRotation() {
            guard let connection = previewLayer?.connection,
                  let angle = rotationCoordinator?.videoRotationAngleForHorizonLevelPreview,
                  connection.isVideoRotationAngleSupported(angle) else {
                return
            }
            connection.videoRotationAngle = angle
        }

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
            hasDelivered = true
            onCodeScanned?(raw)
        }
    }
}

// MARK: - 4. Apple Pencil 批注透明叠加画布 (PencilKit)

public struct PencilAnnotationOverlay: UIViewRepresentable {
    public let canvasPixelSize: CGSize
    public let drawingData: Data?
    public let allowFingerDrawing: Bool
    public let isEditingInk: Bool
    public let onDrawingChanged: (Data?) -> Void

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
        canvas.isUserInteractionEnabled = isEditingInk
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

        context.coordinator.toolPicker.setVisible(isEditingInk, forFirstResponder: canvas)
        if isEditingInk && !canvas.isFirstResponder {
            canvas.becomeFirstResponder()
        } else if !isEditingInk && canvas.isFirstResponder {
            canvas.resignFirstResponder()
        }
    }

    public final class Coordinator: NSObject, PKCanvasViewDelegate {
        var parent: PencilAnnotationOverlay
        let toolPicker = PKToolPicker()
        var isUpdatingFromCanvas = false
        var suppressCallback = false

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

// MARK: - 5. iPad 精准锚定系统分享面板与文件导出器（防 Popover 崩溃与错位）

public struct AnchoredShareTriggerView: UIViewRepresentable {
    @Binding public var pendingItemsToShare: [Any]?
    public let onCompleted: (Bool) -> Void

    public init(pendingItemsToShare: Binding<[Any]?>, onCompleted: @escaping (Bool) -> Void) {
        self._pendingItemsToShare = pendingItemsToShare
        self.onCompleted = onCompleted
    }

    public func makeUIView(context: Context) -> UIView {
        let view = UIView(frame: .zero)
        view.backgroundColor = .clear
        view.isUserInteractionEnabled = false
        return view
    }

    public func updateUIView(_ anchorView: UIView, context: Context) {
        guard let items = pendingItemsToShare, !items.isEmpty else { return }
        guard anchorView.window != nil, let presenter = Self.topmostPresenter(from: anchorView) else { return }
        guard presenter.presentedViewController == nil else { return }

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
                self.onCompleted(completed)
            }
            presenter.present(activityVC, animated: true)
        }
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
