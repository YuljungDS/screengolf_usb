package com.psg.screengolf

import android.annotation.SuppressLint
import android.content.Context
import android.graphics.SurfaceTexture
import android.hardware.camera2.CameraCaptureSession
import android.hardware.camera2.CameraCharacteristics
import android.hardware.camera2.CameraConstrainedHighSpeedCaptureSession
import android.hardware.camera2.CameraDevice
import android.hardware.camera2.CameraManager
import android.hardware.camera2.CameraMetadata
import android.hardware.camera2.CaptureRequest
import android.hardware.camera2.CaptureResult
import android.hardware.camera2.TotalCaptureResult
import android.opengl.EGL14
import android.opengl.EGLConfig
import android.opengl.EGLContext
import android.opengl.EGLDisplay
import android.opengl.EGLSurface
import android.opengl.GLES11Ext
import android.opengl.GLES20
import android.os.Handler
import android.os.HandlerThread
import android.os.SystemClock
import android.util.Log
import android.util.Range
import android.util.Size
import android.view.Surface
import org.json.JSONArray
import org.json.JSONObject
import java.nio.ByteBuffer
import java.nio.ByteOrder
import java.nio.FloatBuffer

/**
 * 휴대폰 내장 카메라(Camera2) — 후면·전면, 일반(30/60fps)과 고속(120/240fps, '슈퍼 슬로모션' 계열) 모드.
 *
 * 고속 모드는 안드로이드의 '제한된 고속 캡처 세션'(constrained high-speed)을 쓴다. 이 세션은 미리보기(SurfaceTexture)와
 * 영상 인코더 출력만 허용하고 ImageReader로 화소를 직접 받을 수 없다 → 카메라 영상을 GPU 텍스처(SurfaceTexture)로 받고,
 * GPU에서 흑백 변환·축소·회전한 뒤(RGBA 한 화소에 흑백 4화소를 담아) glReadPixels로 읽어 웹앱에 보낸다.
 * 시각은 센서 촬영 시각(SurfaceTexture.getTimestamp, ns)을 그대로 보낸다 → 프레임이 빠져도 시간이 정확하다.
 *
 * 프레임 머리(16바이트)는 USB 카메라와 같고, 프레임 번호 자리에 −1을 넣어 '시각이 정확함'을 알린다.
 */
class PhoneCam(
    private val ctx: Context,
    private val canSend: () -> Boolean,
    private val emit: (ByteArray) -> Unit,
    private val status: (JSONObject) -> Unit,
) {
    companion object { private const val TAG = "PhoneCam"; private const val HDR = 16 }

    private val mgr = ctx.getSystemService(Context.CAMERA_SERVICE) as CameraManager
    private var thread: HandlerThread? = null
    private var handler: Handler? = null
    private var device: CameraDevice? = null
    private var session: CameraCaptureSession? = null
    private var st: SurfaceTexture? = null
    private var surface: Surface? = null
    @Volatile var running = false; private set
    var label = ""; private set

    // 요청
    private var camId = ""; private var camW = 0; private var camH = 0; private var reqFps = 30; private var hs = false; private var rot = 0
    private var outW = 0; private var outH = 0
    private var expReq: JSONObject? = null
    private var builder: CaptureRequest.Builder? = null
    // 상태
    private var frames = 0; private var drops = 0; private var lastStatus = 0L; private var lastTs = 0L
    @Volatile private var lastExpNs = 0L; @Volatile private var lastIso = 0; @Volatile private var lastFrameDur = 0L

    // GL
    private var eglDpy: EGLDisplay = EGL14.EGL_NO_DISPLAY
    private var eglCtx: EGLContext = EGL14.EGL_NO_CONTEXT
    private var eglSurf: EGLSurface = EGL14.EGL_NO_SURFACE
    private var oesTex = 0; private var prog = 0; private var fbo = 0; private var fboTex = 0
    private var aPos = 0; private var uTex = 0; private var uSt = 0; private var uOut = 0; private var uRot = 0
    private val mtx = FloatArray(16)
    private var readBuf: ByteBuffer? = null
    private val quad: FloatBuffer = ByteBuffer.allocateDirect(8 * 4).order(ByteOrder.nativeOrder()).asFloatBuffer().apply { put(floatArrayOf(-1f, -1f, 1f, -1f, -1f, 1f, 1f, 1f)); position(0) }

    // ---------- 카메라 목록 ----------
    fun list(): JSONArray {
        val arr = JSONArray()
        val ids = try { mgr.cameraIdList } catch (e: Exception) { emptyArray() }
        var nb = 0; var nf = 0
        for (id in ids) try {
            val ch = mgr.getCameraCharacteristics(id)
            val facing = ch.get(CameraCharacteristics.LENS_FACING)
            val map = ch.get(CameraCharacteristics.SCALER_STREAM_CONFIGURATION_MAP) ?: continue
            val caps = ch.get(CameraCharacteristics.REQUEST_AVAILABLE_CAPABILITIES) ?: IntArray(0)
            val name = when (facing) { CameraMetadata.LENS_FACING_BACK -> "후면 카메라" + (if (nb++ > 0) " ${nb}" else ""); CameraMetadata.LENS_FACING_FRONT -> "전면 카메라" + (if (nf++ > 0) " ${nf}" else ""); else -> "외부 카메라 $id" }
            val modes = JSONArray()
            // 일반 모드: 대표 크기와 그 크기의 최고 fps(자동노출 목표 범위·최소 프레임 간격으로 제한)
            val aeMax = (ch.get(CameraCharacteristics.CONTROL_AE_AVAILABLE_TARGET_FPS_RANGES) ?: emptyArray()).maxOfOrNull { it.upper } ?: 30
            val sizes = map.getOutputSizes(SurfaceTexture::class.java) ?: emptyArray()
            for (want in listOf(Size(1920, 1080), Size(1280, 720), Size(640, 480))) {
                val s = sizes.firstOrNull { it.width == want.width && it.height == want.height } ?: continue
                val minDur = try { map.getOutputMinFrameDuration(SurfaceTexture::class.java, s) } catch (e: Exception) { 0L }
                val fps = if (minDur > 0) minOf(aeMax, (1e9 / minDur).toInt()) else aeMax
                modes.put(JSONObject().put("w", s.width).put("h", s.height).put("fps", fps).put("hs", false))
            }
            // 고속 모드(제한된 고속 캡처): 고정 범위 [fps, fps]만
            if (caps.contains(CameraMetadata.REQUEST_AVAILABLE_CAPABILITIES_CONSTRAINED_HIGH_SPEED_VIDEO)) {
                val seen = HashSet<String>()
                for (s in map.highSpeedVideoSizes ?: emptyArray()) for (r in map.getHighSpeedVideoFpsRangesFor(s) ?: emptyArray()) {
                    if (r.lower != r.upper || r.upper < 90) continue
                    val k = "${s.width}x${s.height}@${r.upper}"; if (!seen.add(k)) continue
                    modes.put(JSONObject().put("w", s.width).put("h", s.height).put("fps", r.upper).put("hs", true))
                }
            }
            val manual = caps.contains(CameraMetadata.REQUEST_AVAILABLE_CAPABILITIES_MANUAL_SENSOR)
            arr.put(JSONObject().put("id", id).put("facing", when (facing) { CameraMetadata.LENS_FACING_BACK -> "back"; CameraMetadata.LENS_FACING_FRONT -> "front"; else -> "ext" })
                .put("label", name).put("orient", ch.get(CameraCharacteristics.SENSOR_ORIENTATION) ?: 0).put("manual", manual).put("modes", modes))
        } catch (e: Exception) { Log.w(TAG, "list $id", e) }
        return arr
    }

    // ---------- 시작/정지 ----------
    @SuppressLint("MissingPermission")
    fun start(id: String, w: Int, h: Int, fps: Int, highSpeed: Boolean, procW: Int, rotation: Int) {
        stop()
        camId = id; camW = w; camH = h; reqFps = fps; hs = highSpeed; rot = ((rotation % 360) + 360) % 360
        val rw = if (rot == 90 || rot == 270) h else w; val rh = if (rot == 90 || rot == 270) w else h
        outW = (minOf(procW, rw) / 4) * 4; outH = maxOf(2, Math.round(outW.toDouble() * rh / rw).toInt())
        label = try { val ch = mgr.getCameraCharacteristics(id); if (ch.get(CameraCharacteristics.LENS_FACING) == CameraMetadata.LENS_FACING_FRONT) "전면 카메라" else "후면 카메라" } catch (e: Exception) { "휴대폰 카메라" }
        val t = HandlerThread("PhoneCam").also { it.start() }; thread = t
        val hd = Handler(t.looper); handler = hd
        running = true; frames = 0; drops = 0; lastStatus = SystemClock.uptimeMillis(); lastTs = 0
        sendStatus("opening", "휴대폰 카메라 여는 중… (${w}×${h} · ${fps}fps${if (hs) " 고속" else ""})")
        hd.post {
            try {
                initGL()
                val tex = SurfaceTexture(oesTex).also { it.setDefaultBufferSize(camW, camH) }
                st = tex; surface = Surface(tex)
                tex.setOnFrameAvailableListener({ onFrame() }, hd)
                mgr.openCamera(id, object : CameraDevice.StateCallback() {
                    override fun onOpened(d: CameraDevice) { device = d; createSession() }
                    override fun onDisconnected(d: CameraDevice) { d.close(); if (device === d) device = null; fail("카메라 연결이 끊겼습니다(다른 앱이 카메라를 쓰는 중일 수 있음)") }
                    override fun onError(d: CameraDevice, error: Int) { d.close(); if (device === d) device = null; fail("카메라 오류 $error") }
                }, hd)
            } catch (e: Throwable) { fail("카메라를 열 수 없습니다: ${e.message}") }
        }
    }

    fun stop() {
        if (!running && thread == null) return
        running = false
        val hd = handler; val t = thread
        if (hd != null && t != null) {
            hd.post {
                try { session?.close() } catch (e: Exception) {}
                try { device?.close() } catch (e: Exception) {}
                session = null; device = null
                try { st?.setOnFrameAvailableListener(null) } catch (e: Exception) {}
                try { surface?.release() } catch (e: Exception) {}
                try { st?.release() } catch (e: Exception) {}
                surface = null; st = null
                releaseGL()
                t.quitSafely()
            }
        }
        handler = null; thread = null
    }

    private fun fail(msg: String) { running = false; sendStatus("error", msg) }

    private fun createSession() {
        val d = device ?: return; val sf = surface ?: return; val hd = handler ?: return
        val cb = object : CameraCaptureSession.StateCallback() {
            override fun onConfigured(s: CameraCaptureSession) { session = s; repeat() ; sendStatus("open", "휴대폰 카메라 열림 (${label} · ${camW}×${camH} · 카메라 설정 ${reqFps}fps${if (hs) " 고속" else ""})") }
            override fun onConfigureFailed(s: CameraCaptureSession) { fail(if (hs) "고속(${reqFps}fps) 세션을 만들 수 없습니다 — 이 카메라·크기 조합을 기기가 허용하지 않습니다" else "카메라 세션을 만들 수 없습니다") }
        }
        try {
            @Suppress("DEPRECATION")
            if (hs) d.createConstrainedHighSpeedCaptureSession(listOf(sf), cb, hd)
            else d.createCaptureSession(listOf(sf), cb, hd)
        } catch (e: Throwable) { fail("세션 오류: ${e.message}") }
    }

    private val captureCb = object : CameraCaptureSession.CaptureCallback() {
        override fun onCaptureCompleted(s: CameraCaptureSession, r: CaptureRequest, res: TotalCaptureResult) {
            res.get(CaptureResult.SENSOR_EXPOSURE_TIME)?.let { lastExpNs = it }
            res.get(CaptureResult.SENSOR_SENSITIVITY)?.let { lastIso = it }
            res.get(CaptureResult.SENSOR_FRAME_DURATION)?.let { lastFrameDur = it }
        }
    }

    // 반복 요청(노출 설정 포함)을 다시 건다
    private fun repeat() {
        val d = device ?: return; val s = session ?: return; val sf = surface ?: return; val hd = handler ?: return
        try {
            val b = d.createCaptureRequest(if (hs) CameraDevice.TEMPLATE_RECORD else CameraDevice.TEMPLATE_PREVIEW)
            b.addTarget(sf)
            val ch = mgr.getCameraCharacteristics(camId)
            val range = if (hs) Range(reqFps, reqFps) else {
                val rs = ch.get(CameraCharacteristics.CONTROL_AE_AVAILABLE_TARGET_FPS_RANGES) ?: emptyArray()
                rs.filter { it.upper == reqFps }.maxByOrNull { it.lower } ?: rs.filter { it.upper <= reqFps }.maxByOrNull { it.upper * 1000 + it.lower } ?: Range(reqFps, reqFps)
            }
            b.set(CaptureRequest.CONTROL_AE_TARGET_FPS_RANGE, range)
            b.set(CaptureRequest.CONTROL_MODE, CameraMetadata.CONTROL_MODE_AUTO)
            // 노출 고정(번짐 줄무늬 속도 측정): 수동 센서 기능이 있으면 노출 시간·감도를 직접
            val e = expReq
            if (e != null && e.optString("mode") == "manual") {
                val expNs = (e.optDouble("time", 0.001) * 1e9).toLong()
                val er = ch.get(CameraCharacteristics.SENSOR_INFO_EXPOSURE_TIME_RANGE)
                val sr = ch.get(CameraCharacteristics.SENSOR_INFO_SENSITIVITY_RANGE)
                val ns = if (er != null) expNs.coerceIn(er.lower, er.upper) else expNs
                val g = e.optInt("gain", -1)
                val iso = when {
                    sr == null -> 400
                    g >= 0 -> (sr.lower + (sr.upper - sr.lower) * g / 100.0).toInt()
                    lastIso > 0 && lastExpNs > 0 -> (lastIso * lastExpNs.toDouble() / ns).toInt().coerceIn(sr.lower, sr.upper) // 밝기 유지
                    else -> sr.upper / 2
                }
                b.set(CaptureRequest.CONTROL_AE_MODE, CameraMetadata.CONTROL_AE_MODE_OFF)
                b.set(CaptureRequest.SENSOR_EXPOSURE_TIME, ns)
                b.set(CaptureRequest.SENSOR_SENSITIVITY, iso)
                b.set(CaptureRequest.SENSOR_FRAME_DURATION, (1e9 / reqFps).toLong())
            } else b.set(CaptureRequest.CONTROL_AE_MODE, CameraMetadata.CONTROL_AE_MODE_ON)
            builder = b
            if (hs) { val hss = s as CameraConstrainedHighSpeedCaptureSession; hss.setRepeatingBurst(hss.createHighSpeedRequestList(b.build()), captureCb, hd) }
            else s.setRepeatingRequest(b.build(), captureCb, hd)
        } catch (e: Throwable) { fail("요청 오류: ${e.message}") }
    }

    /** 노출 설정 요청 → 적용 후 카메라가 실제로 보고한 노출을 돌려줌(콜백) */
    fun setExposure(req: JSONObject, reply: (JSONObject) -> Unit) {
        expReq = req
        val hd = handler
        if (hd == null) { reply(JSONObject().put("pending", true)); return }
        hd.post {
            val ch = try { mgr.getCameraCharacteristics(camId) } catch (e: Exception) { null }
            val caps = ch?.get(CameraCharacteristics.REQUEST_AVAILABLE_CAPABILITIES) ?: IntArray(0)
            val manualOk = caps.contains(CameraMetadata.REQUEST_AVAILABLE_CAPABILITIES_MANUAL_SENSOR)
            val manual = req.optString("mode") == "manual"
            if (manual && !manualOk) { reply(JSONObject().put("supported", false).put("error", "이 휴대폰 카메라는 노출 시간 직접 설정(수동 센서)을 지원하지 않습니다")); return@post }
            repeat()
            hd.postDelayed({
                val er = ch?.get(CameraCharacteristics.SENSOR_INFO_EXPOSURE_TIME_RANGE)
                val o = JSONObject().put("supported", true).put("mode", if (manual) "manual" else "auto")
                if (manual) o.put("time", if (lastExpNs > 0) lastExpNs / 1e9 else req.optDouble("time", 0.001)).put("asked", req.optDouble("time", 0.001))
                if (er != null) o.put("min", er.lower / 1e9).put("max", er.upper / 1e9)
                if (lastIso > 0) o.put("iso", lastIso)
                if (hs && manual) o.put("note", "고속 모드에서는 기기에 따라 노출 고정이 무시될 수 있음")
                reply(o)
            }, 400)
        }
    }

    // ---------- 프레임: GPU에서 흑백·축소·회전 → 읽기 ----------
    private fun onFrame() {
        val tex = st ?: return
        try { tex.updateTexImage() } catch (e: Exception) { return }
        if (!running) return
        val ts = tex.timestamp
        frames++
        val now = SystemClock.uptimeMillis()
        if (now - lastStatus >= 1000) { val fps = frames * 1000.0 / (now - lastStatus); frames = 0; lastStatus = now; sendStatus("open", null, fps) }
        if (!canSend()) { drops++; return }
        tex.getTransformMatrix(mtx)
        val qw = outW / 4
        GLES20.glBindFramebuffer(GLES20.GL_FRAMEBUFFER, fbo)
        GLES20.glViewport(0, 0, qw, outH)
        GLES20.glUseProgram(prog)
        GLES20.glActiveTexture(GLES20.GL_TEXTURE0)
        GLES20.glBindTexture(GLES11Ext.GL_TEXTURE_EXTERNAL_OES, oesTex)
        GLES20.glUniform1i(uTex, 0)
        GLES20.glUniformMatrix4fv(uSt, 1, false, mtx, 0)
        GLES20.glUniform2f(uOut, outW.toFloat(), outH.toFloat())
        GLES20.glUniform1i(uRot, rot)
        GLES20.glEnableVertexAttribArray(aPos)
        GLES20.glVertexAttribPointer(aPos, 2, GLES20.GL_FLOAT, false, 0, quad)
        GLES20.glDrawArrays(GLES20.GL_TRIANGLE_STRIP, 0, 4)
        val rb = readBuf ?: return
        rb.position(0)
        GLES20.glReadPixels(0, 0, qw, outH, GLES20.GL_RGBA, GLES20.GL_UNSIGNED_BYTE, rb)
        val out = ByteArray(HDR + outW * outH)
        ByteBuffer.wrap(out, 0, HDR).order(ByteOrder.LITTLE_ENDIAN).apply { putShort(outW.toShort()); putShort(outH.toShort()); putLong(ts); putInt(-1) }
        rb.position(0); rb.get(out, HDR, outW * outH)
        emit(out)
    }

    private fun initGL() {
        eglDpy = EGL14.eglGetDisplay(EGL14.EGL_DEFAULT_DISPLAY)
        val ver = IntArray(2); EGL14.eglInitialize(eglDpy, ver, 0, ver, 1)
        val attr = intArrayOf(EGL14.EGL_RED_SIZE, 8, EGL14.EGL_GREEN_SIZE, 8, EGL14.EGL_BLUE_SIZE, 8, EGL14.EGL_ALPHA_SIZE, 8,
            EGL14.EGL_RENDERABLE_TYPE, EGL14.EGL_OPENGL_ES2_BIT, EGL14.EGL_SURFACE_TYPE, EGL14.EGL_PBUFFER_BIT, EGL14.EGL_NONE)
        val cfgs = arrayOfNulls<EGLConfig>(1); val n = IntArray(1)
        EGL14.eglChooseConfig(eglDpy, attr, 0, cfgs, 0, 1, n, 0)
        eglCtx = EGL14.eglCreateContext(eglDpy, cfgs[0], EGL14.EGL_NO_CONTEXT, intArrayOf(EGL14.EGL_CONTEXT_CLIENT_VERSION, 2, EGL14.EGL_NONE), 0)
        eglSurf = EGL14.eglCreatePbufferSurface(eglDpy, cfgs[0], intArrayOf(EGL14.EGL_WIDTH, 1, EGL14.EGL_HEIGHT, 1, EGL14.EGL_NONE), 0)
        EGL14.eglMakeCurrent(eglDpy, eglSurf, eglSurf, eglCtx)
        val t = IntArray(1); GLES20.glGenTextures(1, t, 0); oesTex = t[0]
        GLES20.glBindTexture(GLES11Ext.GL_TEXTURE_EXTERNAL_OES, oesTex)
        GLES20.glTexParameteri(GLES11Ext.GL_TEXTURE_EXTERNAL_OES, GLES20.GL_TEXTURE_MIN_FILTER, GLES20.GL_LINEAR)
        GLES20.glTexParameteri(GLES11Ext.GL_TEXTURE_EXTERNAL_OES, GLES20.GL_TEXTURE_MAG_FILTER, GLES20.GL_LINEAR)
        GLES20.glTexParameteri(GLES11Ext.GL_TEXTURE_EXTERNAL_OES, GLES20.GL_TEXTURE_WRAP_S, GLES20.GL_CLAMP_TO_EDGE)
        GLES20.glTexParameteri(GLES11Ext.GL_TEXTURE_EXTERNAL_OES, GLES20.GL_TEXTURE_WRAP_T, GLES20.GL_CLAMP_TO_EDGE)
        // 출력: RGBA 한 화소 = 흑백 4화소 → 가로 outW/4
        GLES20.glGenTextures(1, t, 0); fboTex = t[0]
        GLES20.glBindTexture(GLES20.GL_TEXTURE_2D, fboTex)
        GLES20.glTexImage2D(GLES20.GL_TEXTURE_2D, 0, GLES20.GL_RGBA, outW / 4, outH, 0, GLES20.GL_RGBA, GLES20.GL_UNSIGNED_BYTE, null)
        GLES20.glTexParameteri(GLES20.GL_TEXTURE_2D, GLES20.GL_TEXTURE_MIN_FILTER, GLES20.GL_NEAREST)
        GLES20.glTexParameteri(GLES20.GL_TEXTURE_2D, GLES20.GL_TEXTURE_MAG_FILTER, GLES20.GL_NEAREST)
        GLES20.glGenFramebuffers(1, t, 0); fbo = t[0]
        GLES20.glBindFramebuffer(GLES20.GL_FRAMEBUFFER, fbo)
        GLES20.glFramebufferTexture2D(GLES20.GL_FRAMEBUFFER, GLES20.GL_COLOR_ATTACHMENT0, GLES20.GL_TEXTURE_2D, fboTex, 0)
        val vs = """
            attribute vec2 aPos;
            void main() { gl_Position = vec4(aPos, 0.0, 1.0); }
        """.trimIndent()
        // 출력 화소(x 오른쪽, y 아래, 0~1) p → 회전 전 영상 좌표 q → SurfaceTexture 변환(아래가 t=0) → 흑백
        val fs = """
            #extension GL_OES_EGL_image_external : require
            precision highp float;
            uniform samplerExternalOES uTex;
            uniform mat4 uSt;
            uniform vec2 uOut;
            uniform int uRot;
            vec2 src(vec2 p) {
                if (uRot == 90) return vec2(p.y, 1.0 - p.x);
                if (uRot == 180) return vec2(1.0 - p.x, 1.0 - p.y);
                if (uRot == 270) return vec2(1.0 - p.y, p.x);
                return p;
            }
            float g(vec2 p) {
                vec2 q = src(p);
                vec2 t = (uSt * vec4(q.x, 1.0 - q.y, 0.0, 1.0)).xy;
                return dot(texture2D(uTex, t).rgb, vec3(0.299, 0.587, 0.114));
            }
            void main() {
                float bx = floor(gl_FragCoord.x) * 4.0;
                float y = (floor(gl_FragCoord.y) + 0.5) / uOut.y;
                gl_FragColor = vec4(g(vec2((bx + 0.5) / uOut.x, y)), g(vec2((bx + 1.5) / uOut.x, y)), g(vec2((bx + 2.5) / uOut.x, y)), g(vec2((bx + 3.5) / uOut.x, y)));
            }
        """.trimIndent()
        prog = link(vs, fs)
        aPos = GLES20.glGetAttribLocation(prog, "aPos")
        uTex = GLES20.glGetUniformLocation(prog, "uTex"); uSt = GLES20.glGetUniformLocation(prog, "uSt")
        uOut = GLES20.glGetUniformLocation(prog, "uOut"); uRot = GLES20.glGetUniformLocation(prog, "uRot")
        readBuf = ByteBuffer.allocateDirect(outW * outH).order(ByteOrder.nativeOrder())
    }

    private fun link(vs: String, fs: String): Int {
        fun sh(type: Int, src: String): Int {
            val s = GLES20.glCreateShader(type); GLES20.glShaderSource(s, src); GLES20.glCompileShader(s)
            val ok = IntArray(1); GLES20.glGetShaderiv(s, GLES20.GL_COMPILE_STATUS, ok, 0)
            if (ok[0] == 0) throw RuntimeException("셰이더 오류: " + GLES20.glGetShaderInfoLog(s))
            return s
        }
        val p = GLES20.glCreateProgram()
        GLES20.glAttachShader(p, sh(GLES20.GL_VERTEX_SHADER, vs)); GLES20.glAttachShader(p, sh(GLES20.GL_FRAGMENT_SHADER, fs))
        GLES20.glLinkProgram(p)
        val ok = IntArray(1); GLES20.glGetProgramiv(p, GLES20.GL_LINK_STATUS, ok, 0)
        if (ok[0] == 0) throw RuntimeException("셰이더 연결 오류: " + GLES20.glGetProgramInfoLog(p))
        return p
    }

    private fun releaseGL() {
        try {
            if (eglDpy != EGL14.EGL_NO_DISPLAY) {
                val t = intArrayOf(oesTex, fboTex); GLES20.glDeleteTextures(2, t, 0)
                GLES20.glDeleteFramebuffers(1, intArrayOf(fbo), 0)
                if (prog != 0) GLES20.glDeleteProgram(prog)
                EGL14.eglMakeCurrent(eglDpy, EGL14.EGL_NO_SURFACE, EGL14.EGL_NO_SURFACE, EGL14.EGL_NO_CONTEXT)
                EGL14.eglDestroySurface(eglDpy, eglSurf); EGL14.eglDestroyContext(eglDpy, eglCtx); EGL14.eglTerminate(eglDpy)
            }
        } catch (e: Exception) { Log.w(TAG, "releaseGL", e) }
        eglDpy = EGL14.EGL_NO_DISPLAY; eglCtx = EGL14.EGL_NO_CONTEXT; eglSurf = EGL14.EGL_NO_SURFACE
        oesTex = 0; fboTex = 0; fbo = 0; prog = 0; readBuf = null
    }

    private fun sendStatus(state: String, msg: String?, fps: Double = 0.0) {
        val o = JSONObject().put("type", "status").put("phone", true).put("state", state).put("device", label).put("drops", drops)
            .put("size", "${outW}x${outH}").put("camSize", "${camW}x${camH}").put("modeFps", reqFps).put("modeType", if (hs) "고속" else "일반")
        if (fps > 0) o.put("fps", fps)
        if (msg != null) o.put("msg", msg)
        status(o)
    }
}
