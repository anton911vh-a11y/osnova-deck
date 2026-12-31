package com.osnovadeck.app

import android.Manifest
import android.annotation.SuppressLint
import android.content.Context
import android.content.pm.PackageManager
import android.graphics.ImageFormat
import android.graphics.Matrix
import android.graphics.RectF
import android.graphics.SurfaceTexture
import android.hardware.camera2.*
import android.media.Image
import android.media.ImageReader
import android.os.Build
import android.os.Handler
import android.os.HandlerThread
import android.os.Looper
import android.util.Size
import android.view.Surface
import android.view.TextureView
import android.view.WindowManager
import androidx.activity.compose.rememberLauncherForActivityResult
import androidx.activity.result.contract.ActivityResultContracts
import androidx.compose.foundation.border
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.unit.dp
import androidx.compose.ui.viewinterop.AndroidView
import androidx.lifecycle.Lifecycle
import androidx.lifecycle.LifecycleEventObserver
import androidx.lifecycle.compose.LocalLifecycleOwner
import com.google.zxing.*
import com.google.zxing.common.HybridBinarizer
import com.google.zxing.qrcode.QRCodeReader
import java.util.concurrent.atomic.AtomicBoolean

private fun decodeQrFromYuvImage(image: Image, reader: QRCodeReader): String? {
    val plane = image.planes.firstOrNull() ?: return null
    val width = image.width
    val height = image.height
    val rowStride = plane.rowStride
    val pixelStride = plane.pixelStride
    val buffer = plane.buffer
    val data = ByteArray(width * height)
    if (pixelStride == 1 && rowStride == width) {
        buffer.get(data, 0, data.size)
    } else {
        val row = ByteArray(rowStride)
        for (y in 0 until height) {
            val remaining = buffer.remaining()
            if (remaining <= 0) break
            val toRead = minOf(rowStride, remaining)
            buffer.get(row, 0, toRead)
            if (pixelStride == 1) {
                System.arraycopy(row, 0, data, y * width, minOf(width, toRead))
            } else {
                var dst = y * width
                var src = 0
                var x = 0
                while (x < width && src < toRead) {
                    data[dst++] = row[src]
                    src += pixelStride
                    x++
                }
            }
        }
    }
    val hints = mapOf(
        DecodeHintType.TRY_HARDER to true,
        DecodeHintType.CHARACTER_SET to "UTF-8",
    )
    return try {
        val source = PlanarYUVLuminanceSource(data, width, height, 0, 0, width, height, false)
        reader.decode(BinaryBitmap(HybridBinarizer(source)), hints).text
    } catch (_: ReaderException) {
        null
    } finally {
        reader.reset()
    }
}

private fun displayRotationDegrees(context: Context): Int {
    val rotation = runCatching {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.R) {
            context.display?.rotation
        } else {
            @Suppress("DEPRECATION")
            (context.getSystemService(Context.WINDOW_SERVICE) as? WindowManager)?.defaultDisplay?.rotation
        }
    }.getOrNull() ?: Surface.ROTATION_0
    return when (rotation) {
        Surface.ROTATION_90 -> 90
        Surface.ROTATION_180 -> 180
        Surface.ROTATION_270 -> 270
        else -> 0
    }
}

private fun configurePreviewTransform(
    textureView: TextureView,
    viewWidth: Int,
    viewHeight: Int,
    previewSize: Size,
    sensorOrientation: Int,
    isFront: Boolean,
) {
    if (viewWidth <= 0 || viewHeight <= 0) return
    val displayDeg = displayRotationDegrees(textureView.context)
    // TextureView applies the default camera sensor-to-display orientation only when display rotation is 0
    // on most devices, while buffer dimensions remain sensor-oriented (landscape: width > height).
    // Compute the exact display compensation and center-crop scaling to avoid sideways or stretched frames.
    val relativeAngle = if (isFront) {
        (sensorOrientation + displayDeg) % 360
    } else {
        (sensorOrientation - displayDeg + 360) % 360
    }
    val bufferW = previewSize.width.toFloat()
    val bufferH = previewSize.height.toFloat()
    val viewW = viewWidth.toFloat()
    val viewH = viewHeight.toFloat()
    val centerX = viewW / 2f
    val centerY = viewH / 2f
    val matrix = Matrix()

    // Rotate if device is in landscape (90 or 270); in portrait (0/180) TextureView already rotates sensor buffer,
    // so only aspect-ratio correction is needed unless display is 180° inverted.
    val swapped = relativeAngle == 90 || relativeAngle == 270
    val contentW = if (swapped) bufferH else bufferW
    val contentH = if (swapped) bufferW else bufferH

    if (displayDeg == 90 || displayDeg == 270) {
        val viewRect = RectF(0f, 0f, viewW, viewH)
        val bufferRect = RectF(0f, 0f, bufferH, bufferW)
        bufferRect.offset(centerX - bufferRect.centerX(), centerY - bufferRect.centerY())
        matrix.setRectToRect(viewRect, bufferRect, Matrix.ScaleToFit.FILL)
        val scale = maxOf(viewH / bufferH, viewW / bufferW)
        matrix.postScale(scale, scale, centerX, centerY)
        matrix.postRotate((360 - displayDeg).toFloat(), centerX, centerY)
    } else {
        val scaleX = contentW / viewW
        val scaleY = contentH / viewH
        val maxScale = maxOf(scaleX, scaleY)
        // Center-crop without distortion inside the preview box.
        val sx = if (scaleX > 0f && scaleY > 0f) (viewH * contentW / contentH) / viewW else 1f
        val sy = if (scaleX > 0f && scaleY > 0f) (viewW * contentH / contentW) / viewH else 1f
        if (maxScale > 0f) {
            if (sx >= 1f) matrix.setScale(sx, 1f, centerX, centerY)
            else matrix.setScale(1f, sy, centerX, centerY)
        }
        if (displayDeg == 180) {
            matrix.postRotate(180f, centerX, centerY)
        }
    }
    textureView.setTransform(matrix)
}

private class Camera2QrController(
    context: Context,
    private val onCode: (String) -> Boolean,
    private val onError: (String) -> Unit,
) {
    private val appContext = context.applicationContext
    private val mainHandler = Handler(Looper.getMainLooper())
    private val delivered = AtomicBoolean(false)
    private val stopped = AtomicBoolean(false)
    private val lock = Any()
    private val reader = QRCodeReader()
    private var thread: HandlerThread? = null
    private var handler: Handler? = null
    private var cameraDevice: CameraDevice? = null
    private var captureSession: CameraCaptureSession? = null
    private var imageReader: ImageReader? = null
    private var previewSurface: Surface? = null
    private var boundTextureView: TextureView? = null
    private var lastAnalyzeMs = 0L

    private fun failEarly(message: String) {
        stop()
        mainHandler.post { onError(message) }
    }

    @SuppressLint("MissingPermission")
    fun start(textureView: TextureView) {
        stop()
        stopped.set(false)
        delivered.set(false)
        val t = HandlerThread("osnova-qr-cam").apply { start() }
        val h = Handler(t.looper)
        synchronized(lock) {
            thread = t
            handler = h
            boundTextureView = textureView
        }

        val manager = appContext.getSystemService(Context.CAMERA_SERVICE) as? CameraManager
        if (manager == null) {
            failEarly("Камера недоступна на этом устройстве")
            return
        }
        val cameraId = runCatching {
            manager.cameraIdList.firstOrNull { id ->
                manager.getCameraCharacteristics(id)
                    .get(CameraCharacteristics.LENS_FACING) == CameraCharacteristics.LENS_FACING_BACK
            } ?: manager.cameraIdList.firstOrNull()
        }.getOrNull()
        if (cameraId == null) {
            failEarly("Камера не найдена")
            return
        }

        val characteristics = runCatching { manager.getCameraCharacteristics(cameraId) }.getOrNull()
        val sensorOrientation = characteristics?.get(CameraCharacteristics.SENSOR_ORIENTATION) ?: 90
        val isFront = characteristics?.get(CameraCharacteristics.LENS_FACING) == CameraCharacteristics.LENS_FACING_FRONT

        val previewSize = runCatching {
            val map = characteristics?.get(CameraCharacteristics.SCALER_STREAM_CONFIGURATION_MAP)
            val yuvSizes = map?.getOutputSizes(ImageFormat.YUV_420_888).orEmpty()
            val surfaceSizes = map?.getOutputSizes(SurfaceTexture::class.java).orEmpty().toSet()
            val common = yuvSizes.filter { it in surfaceSizes }.ifEmpty { yuvSizes.toList() }
            common.filter { it.width in 480..1280 && it.height in 360..960 }
                .minByOrNull { kotlin.math.abs(it.width - 720) + kotlin.math.abs(it.height - 480) }
                ?: common.firstOrNull()
                ?: Size(640, 480)
        }.getOrDefault(Size(640, 480))

        val ir = ImageReader.newInstance(previewSize.width, previewSize.height, ImageFormat.YUV_420_888, 2)
        ir.setOnImageAvailableListener({ r ->
            if (stopped.get()) return@setOnImageAvailableListener
            val img = synchronized(lock) {
                if (stopped.get()) null else runCatching { r.acquireLatestImage() }.getOrNull()
            } ?: return@setOnImageAvailableListener
            try {
                if (delivered.get() || stopped.get()) return@setOnImageAvailableListener
                val now = System.currentTimeMillis()
                if (now - lastAnalyzeMs < 180L) return@setOnImageAvailableListener
                lastAnalyzeMs = now
                val decoded = decodeQrFromYuvImage(img, reader)
                if (!decoded.isNullOrBlank() && !stopped.get() && delivered.compareAndSet(false, true)) {
                    mainHandler.post {
                        if (stopped.get()) return@post
                        if (!onCode(decoded)) delivered.set(false)
                    }
                }
            } finally {
                runCatching { img.close() }
            }
        }, h)
        synchronized(lock) {
            if (stopped.get()) {
                runCatching { ir.close() }
                return
            }
            imageReader = ir
        }

        val openNow: (SurfaceTexture, Int, Int) -> Unit = openNow@{ surfaceTexture, width, height ->
            if (!stopped.get()) {
                mainHandler.post {
                    configurePreviewTransform(textureView, width, height, previewSize, sensorOrientation, isFront)
                }
                surfaceTexture.setDefaultBufferSize(previewSize.width, previewSize.height)
                val surf = Surface(surfaceTexture)
                synchronized(lock) {
                    if (stopped.get()) {
                        runCatching { surf.release() }
                        return@openNow
                    }
                    previewSurface?.let { runCatching { it.release() } }
                    previewSurface = surf
                }
                runCatching {
                    manager.openCamera(cameraId, object : CameraDevice.StateCallback() {
                        override fun onOpened(camera: CameraDevice) {
                            val activeIr: ImageReader?
                            val activeSurface: Surface?
                            synchronized(lock) {
                                if (stopped.get()) {
                                    runCatching { camera.close() }
                                    return
                                }
                                cameraDevice = camera
                                activeIr = imageReader
                                activeSurface = previewSurface
                            }
                            if (activeIr == null || activeSurface == null) {
                                runCatching { camera.close() }
                                return
                            }
                            val surfaces = listOf(activeSurface, activeIr.surface)
                            runCatching {
                                @Suppress("DEPRECATION")
                                camera.createCaptureSession(surfaces, object : CameraCaptureSession.StateCallback() {
                                    override fun onConfigured(session: CameraCaptureSession) {
                                        synchronized(lock) {
                                            if (stopped.get() || cameraDevice !== camera) {
                                                runCatching { session.close() }
                                                return
                                            }
                                            captureSession = session
                                        }
                                        runCatching {
                                            val request = camera.createCaptureRequest(CameraDevice.TEMPLATE_PREVIEW).apply {
                                                addTarget(activeSurface)
                                                addTarget(activeIr.surface)
                                                set(CaptureRequest.CONTROL_AF_MODE, CaptureRequest.CONTROL_AF_MODE_CONTINUOUS_PICTURE)
                                                set(CaptureRequest.CONTROL_AE_MODE, CaptureRequest.CONTROL_AE_MODE_ON)
                                            }.build()
                                            session.setRepeatingRequest(request, null, h)
                                        }.onFailure {
                                            if (!stopped.get()) postError("Не удалось запустить предпросмотр камеры")
                                        }
                                    }

                                    override fun onConfigureFailed(session: CameraCaptureSession) {
                                        if (!stopped.get()) postError("Не удалось настроить камеру для сканирования")
                                    }
                                }, h)
                            }.onFailure {
                                if (!stopped.get()) postError("Не удалось открыть сессию камеры")
                            }
                        }

                        override fun onDisconnected(camera: CameraDevice) {
                            synchronized(lock) {
                                if (cameraDevice === camera) cameraDevice = null
                            }
                            runCatching { camera.close() }
                        }

                        override fun onError(camera: CameraDevice, error: Int) {
                            synchronized(lock) {
                                if (cameraDevice === camera) cameraDevice = null
                            }
                            runCatching { camera.close() }
                            if (!stopped.get()) postError("Ошибка камеры ($error)")
                        }
                    }, h)
                }.onFailure {
                    if (!stopped.get()) postError("Нет доступа к камере")
                }
            }
        }

        textureView.surfaceTextureListener = object : TextureView.SurfaceTextureListener {
            override fun onSurfaceTextureAvailable(surface: SurfaceTexture, width: Int, height: Int) {
                openNow(surface, width, height)
            }
            override fun onSurfaceTextureSizeChanged(surface: SurfaceTexture, width: Int, height: Int) {
                configurePreviewTransform(textureView, width, height, previewSize, sensorOrientation, isFront)
            }
            override fun onSurfaceTextureDestroyed(surface: SurfaceTexture): Boolean {
                stop()
                return true
            }
            override fun onSurfaceTextureUpdated(surface: SurfaceTexture) = Unit
        }
        if (textureView.isAvailable) {
            textureView.surfaceTexture?.let { openNow(it, textureView.width, textureView.height) }
        }
    }

    private fun postError(message: String) {
        mainHandler.post {
            if (!stopped.get()) onError(message)
        }
    }

    fun stop() {
        stopped.set(true)
        val session: CameraCaptureSession?
        val camera: CameraDevice?
        val ir: ImageReader?
        val surf: Surface?
        val t: HandlerThread?
        val tv: TextureView?
        synchronized(lock) {
            session = captureSession
            captureSession = null
            camera = cameraDevice
            cameraDevice = null
            ir = imageReader
            imageReader = null
            surf = previewSurface
            previewSurface = null
            t = thread
            thread = null
            handler = null
            tv = boundTextureView
            boundTextureView = null
        }
        tv?.surfaceTextureListener = null
        runCatching { ir?.setOnImageAvailableListener(null, null) }
        runCatching { session?.close() }
        runCatching { camera?.close() }
        runCatching { ir?.close() }
        runCatching { surf?.release() }
        t?.quitSafely()
    }
}

@Composable
internal fun HostQrConnectDialog(
    onDismiss: () -> Unit,
    onResult: (HostQrTarget) -> Unit,
) {
    val context = LocalContext.current
    val currentOnResult by rememberUpdatedState(onResult)
    var hasCameraPermission by remember {
        mutableStateOf(
            context.checkSelfPermission(Manifest.permission.CAMERA) == PackageManager.PERMISSION_GRANTED,
        )
    }
    var cameraError by remember { mutableStateOf<String?>(null) }
    var manualInput by remember { mutableStateOf("") }
    var parseError by remember { mutableStateOf<String?>(null) }
    var useCamera by remember { mutableStateOf(true) }

    val requestCamera = rememberLauncherForActivityResult(ActivityResultContracts.RequestPermission()) { granted ->
        hasCameraPermission = granted
        if (!granted) cameraError = "Доступ к камере не выдан — введите код вручную ниже"
    }

    LaunchedEffect(useCamera) {
        if (useCamera && !hasCameraPermission) {
            requestCamera.launch(Manifest.permission.CAMERA)
        }
    }

    AlertDialog(
        onDismissRequest = onDismiss,
        title = { Text("Подключение к ПК по QR") },
        text = {
            Column(verticalArrangement = Arrangement.spacedBy(10.dp)) {
                Text(
                    "Наведите камеру на QR-код в приложении OSnova-deck Host на компьютере или введите код / ссылку вручную.",
                    style = MaterialTheme.typography.bodySmall,
                    color = MaterialTheme.colorScheme.onSurfaceVariant,
                )
                if (useCamera && hasCameraPermission && cameraError == null) {
                    val lifecycleOwner = LocalLifecycleOwner.current
                    var textureViewRef by remember { mutableStateOf<TextureView?>(null) }
                    val controller = remember {
                        Camera2QrController(
                            context = context.applicationContext,
                            onCode = { raw ->
                                val parsed = parseHostQrPayload(raw)
                                if (parsed != null) {
                                    currentOnResult(parsed)
                                    true
                                } else {
                                    parseError = "QR-код не распознан как ссылка OSnova-deck"
                                    false
                                }
                            },
                            onError = { err -> cameraError = err },
                        )
                    }
                    DisposableEffect(lifecycleOwner, controller) {
                        var pausedByLifecycle = false
                        val observer = LifecycleEventObserver { _, event ->
                            when (event) {
                                Lifecycle.Event.ON_PAUSE -> {
                                    pausedByLifecycle = true
                                    controller.stop()
                                }
                                Lifecycle.Event.ON_RESUME -> if (pausedByLifecycle) {
                                    pausedByLifecycle = false
                                    textureViewRef?.let { tv ->
                                        if (cameraError == null) controller.start(tv)
                                    }
                                }
                                else -> Unit
                            }
                        }
                        lifecycleOwner.lifecycle.addObserver(observer)
                        onDispose {
                            lifecycleOwner.lifecycle.removeObserver(observer)
                            controller.stop()
                        }
                    }
                    Box(
                        Modifier
                            .fillMaxWidth()
                            .height(220.dp)
                            .clip(RoundedCornerShape(14.dp))
                            .border(2.dp, MaterialTheme.colorScheme.primary, RoundedCornerShape(14.dp)),
                        contentAlignment = Alignment.Center,
                    ) {
                        AndroidView(
                            factory = { ctx ->
                                TextureView(ctx).also { tv ->
                                    textureViewRef = tv
                                    controller.start(tv)
                                }
                            },
                            modifier = Modifier.fillMaxSize(),
                        )
                    }
                } else {
                    cameraError?.let { ErrorText(it) }
                    if (!hasCameraPermission) {
                        OutlinedButton(onClick = { requestCamera.launch(Manifest.permission.CAMERA) }) {
                            Text("Разрешить камеру")
                        }
                    }
                }
                Field(
                    value = manualInput,
                    change = {
                        manualInput = it
                        parseError = null
                    },
                    label = "Код (7K4M-9Q2P) или ссылка из QR",
                )
                ErrorText(parseError)
            }
        },
        confirmButton = {
            Button(
                enabled = manualInput.isNotBlank(),
                onClick = {
                    val parsed = parseHostQrPayload(manualInput)
                    if (parsed != null) {
                        currentOnResult(parsed)
                    } else {
                        parseError = "Некорректный код или ссылка подключения"
                    }
                },
            ) { Text("Подключиться") }
        },
        dismissButton = {
            TextButton(onClick = onDismiss) { Text("Отмена") }
        },
    )
}
