package __ANDROID_APP_PACKAGE__;

import android.app.Activity;
import android.content.ActivityNotFoundException;
import android.content.ClipData;
import android.content.ContentResolver;
import android.content.Context;
import android.content.Intent;
import android.graphics.Bitmap;
import android.graphics.BitmapFactory;
import android.graphics.Rect;
import android.net.Uri;
import android.os.Build;
import android.os.ext.SdkExtensions;
import android.provider.MediaStore;
import android.util.Base64;
import android.webkit.MimeTypeMap;
import androidx.activity.result.ActivityResult;
import androidx.exifinterface.media.ExifInterface;
import com.getcapacitor.JSArray;
import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.ActivityCallback;
import com.getcapacitor.annotation.CapacitorPlugin;
import com.google.mlkit.vision.common.InputImage;
import com.google.mlkit.vision.text.Text;
import com.google.mlkit.vision.text.TextRecognition;
import com.google.mlkit.vision.text.TextRecognizer;
import com.google.mlkit.vision.text.chinese.ChineseTextRecognizerOptions;
import java.io.ByteArrayInputStream;
import java.io.File;
import java.io.FileInputStream;
import java.io.FileOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.util.ArrayList;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.UUID;
import java.util.concurrent.ConcurrentHashMap;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.RejectedExecutionException;
import java.util.concurrent.Semaphore;
import java.util.concurrent.atomic.AtomicBoolean;

@CapacitorPlugin(name = "NativeAndroidOcr")
public class NativeAndroidOcrPlugin extends Plugin {
    private static final int MAX_BASE64_PAYLOAD_CHARS = 28_000_000;
    private static final long MAX_FILE_BYTES = 20L * 1024L * 1024L;
    private static final int MAX_BITMAP_LONG_EDGE = 3072;

    private final ExecutorService executor = Executors.newSingleThreadExecutor();
    private final ExecutorService callbackExecutor = Executors.newSingleThreadExecutor();
    private final ExecutorService photoPickerExecutor = Executors.newSingleThreadExecutor();
    private final Semaphore ocrSemaphore = new Semaphore(1, true);
    private final ConcurrentHashMap<PluginCall, PendingCallState> pendingCalls = new ConcurrentHashMap<>();

    private static final class PendingCallState {
        final long startMs;
        final AtomicBoolean resolved = new AtomicBoolean(false);

        PendingCallState(long startMs) {
            this.startMs = startMs;
        }
    }

    @PluginMethod
    public void recognizeTextLayout(PluginCall call) {
        final String dataUrl = call.getString("dataUrl");
        final String base64 = call.getString("base64");
        final String filePath = call.getString("filePath");
        final long startMs = System.currentTimeMillis();
        final PendingCallState callState = new PendingCallState(startMs);
        pendingCalls.put(call, callState);

        try {
            executor.execute(() -> {
                Bitmap bitmap = null;
                TextRecognizer recognizer = null;
                boolean handedOffToTask = false;
                boolean acquired = false;
                try {
                    ocrSemaphore.acquire();
                    acquired = true;
                    if (callState.resolved.get()) {
                        return;
                    }
                    byte[] bytes = loadImageBytes(dataUrl, base64, filePath);
                    if (bytes == null || bytes.length == 0) {
                        resolveUnsupported(call, callState);
                        return;
                    }

                    int rotationDegrees = readExifRotationDegrees(bytes);
                    bitmap = decodeDownsampledBitmap(bytes, MAX_BITMAP_LONG_EDGE);
                    if (bitmap == null || bitmap.getWidth() <= 0 || bitmap.getHeight() <= 0) {
                        resolveUnsupported(call, callState);
                        return;
                    }

                    final int effectiveW = (rotationDegrees == 90 || rotationDegrees == 270)
                        ? bitmap.getHeight()
                        : bitmap.getWidth();
                    final int effectiveH = (rotationDegrees == 90 || rotationDegrees == 270)
                        ? bitmap.getWidth()
                        : bitmap.getHeight();
                    recognizer = TextRecognition.getClient(
                        new ChineseTextRecognizerOptions.Builder().build()
                    );

                    final Bitmap finalBitmap = bitmap;
                    final TextRecognizer finalRecognizer = recognizer;
                    InputImage inputImage = InputImage.fromBitmap(finalBitmap, rotationDegrees);
                    finalRecognizer.process(inputImage)
                        .addOnCompleteListener(callbackExecutor, task -> {
                            try {
                                if (!task.isSuccessful() || task.getResult() == null) {
                                    resolveUnsupported(call, callState);
                                    return;
                                }
                                Text visionText = task.getResult();
                                JSArray lines = new JSArray();
                                for (Text.TextBlock block : visionText.getTextBlocks()) {
                                    for (Text.Line line : block.getLines()) {
                                        String lineText = line.getText();
                                        Rect lineRect = line.getBoundingBox();
                                        if (lineText == null || lineText.trim().isEmpty() || lineRect == null) {
                                            continue;
                                        }
                                        JSObject lineObj = new JSObject();
                                        lineObj.put("text", lineText.trim());
                                        lineObj.put("bbox", toNorm1000(lineRect, effectiveW, effectiveH));
                                        Float conf = line.getConfidence();
                                        if (conf != null && !Float.isNaN(conf) && !Float.isInfinite(conf)) {
                                            lineObj.put("confidence", conf.doubleValue());
                                        }

                                        JSArray tokens = new JSArray();
                                        for (Text.Element elem : line.getElements()) {
                                            String elemText = elem.getText();
                                            Rect elemRect = elem.getBoundingBox();
                                            if (elemText == null || elemText.trim().isEmpty() || elemRect == null) {
                                                continue;
                                            }
                                            JSObject tokObj = new JSObject();
                                            tokObj.put("text", elemText.trim());
                                            tokObj.put("bbox", toNorm1000(elemRect, effectiveW, effectiveH));
                                            tokens.put(tokObj);
                                        }
                                        if (tokens.length() > 0) {
                                            lineObj.put("tokens", tokens);
                                        }
                                        lines.put(lineObj);
                                    }
                                }

                                JSObject result = new JSObject();
                                result.put("supported", true);
                                result.put("engine", "android-mlkit");
                                result.put("elapsedMs", Math.max(0L, System.currentTimeMillis() - callState.startMs));
                                result.put("lines", lines);
                                resolveOnce(call, callState, result);
                            } catch (OutOfMemoryError | LinkageError | Exception ignored) {
                                resolveUnsupported(call, callState);
                            } finally {
                                cleanupResources(finalBitmap, finalRecognizer);
                                ocrSemaphore.release();
                            }
                        });
                    handedOffToTask = true;
                } catch (InterruptedException ignored) {
                    Thread.currentThread().interrupt();
                    resolveUnsupported(call, callState);
                } catch (OutOfMemoryError | LinkageError | Exception ignored) {
                    resolveUnsupported(call, callState);
                } finally {
                    if (!handedOffToTask) {
                        cleanupResources(bitmap, recognizer);
                        if (acquired) {
                            ocrSemaphore.release();
                        }
                    }
                }
            });
        } catch (OutOfMemoryError | LinkageError | Exception ignored) {
            resolveUnsupported(call, callState);
        }
    }

    private static final int DEFAULT_MAX_PICK_PHOTOS = 20;
    private static final int COPY_BUFFER_BYTES = 16 * 1024;
    private static final String PICKED_PHOTOS_DIR = "picked-photos";
    private static final long PICKED_PHOTOS_MAX_AGE_MS = 30L * 60L * 1000L;
    private int activePickMaxCount = DEFAULT_MAX_PICK_PHOTOS;

    private static boolean isSystemPhotoPickerAvailable() {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
            return true;
        }
        return Build.VERSION.SDK_INT >= Build.VERSION_CODES.R
            && SdkExtensions.getExtensionVersion(Build.VERSION_CODES.R) >= 2;
    }

    private static int resolveRequestedMaxCount(PluginCall call) {
        boolean multiple = call == null || Boolean.TRUE.equals(call.getBoolean("multiple", true));
        int requestedMax = (call != null) ? call.getInt("maxCount", DEFAULT_MAX_PICK_PHOTOS) : DEFAULT_MAX_PICK_PHOTOS;
        return multiple ? Math.max(1, Math.min(requestedMax, DEFAULT_MAX_PICK_PHOTOS)) : 1;
    }

    @PluginMethod
    public void pickPhotos(PluginCall call) {
        boolean multiple = Boolean.TRUE.equals(call.getBoolean("multiple", true));
        int maxCount = resolveRequestedMaxCount(call);
        this.activePickMaxCount = maxCount;

        Intent primaryIntent;
        if (isSystemPhotoPickerAvailable()) {
            primaryIntent = new Intent(MediaStore.ACTION_PICK_IMAGES);
            primaryIntent.setType("image/*");
            if (multiple && maxCount > 1) {
                int systemMax = maxCount;
                try {
                    systemMax = Math.max(1, Math.min(maxCount, MediaStore.getPickImagesMaxLimit()));
                } catch (Exception ignored) {
                    // Fallback to requested maxCount
                }
                primaryIntent.putExtra(MediaStore.EXTRA_PICK_IMAGES_MAX, systemMax);
                this.activePickMaxCount = systemMax;
            }
        } else {
            primaryIntent = buildLegacyGetContentIntent(multiple);
        }

        try {
            startActivityForResult(call, primaryIntent, "handlePickPhotosResult");
        } catch (ActivityNotFoundException ignored) {
            try {
                startActivityForResult(call, buildLegacyGetContentIntent(multiple), "handlePickPhotosResult");
            } catch (Exception err) {
                call.reject("无法打开系统相册选择器：" + err.getMessage());
            }
        } catch (Exception err) {
            call.reject("无法打开系统相册选择器：" + err.getMessage());
        }
    }

    private static Intent buildLegacyGetContentIntent(boolean multiple) {
        Intent fallback = new Intent(Intent.ACTION_GET_CONTENT);
        fallback.addCategory(Intent.CATEGORY_OPENABLE);
        fallback.setType("image/*");
        if (multiple) {
            fallback.putExtra(Intent.EXTRA_ALLOW_MULTIPLE, true);
        }
        return fallback;
    }

    @ActivityCallback
    private void handlePickPhotosResult(PluginCall call, ActivityResult result) {
        if (call == null) {
            return;
        }
        if (result == null || result.getResultCode() != Activity.RESULT_OK || result.getData() == null) {
            JSObject cancelled = new JSObject();
            cancelled.put("cancelled", true);
            cancelled.put("images", new JSArray());
            call.resolve(cancelled);
            return;
        }

        Intent data = result.getData();
        final List<Uri> uris = new ArrayList<>();
        int limit = resolveRequestedMaxCount(call);
        if (this.activePickMaxCount > 0 && this.activePickMaxCount < limit) {
            limit = this.activePickMaxCount;
        }

        ClipData clipData = data.getClipData();
        if (clipData != null && clipData.getItemCount() > 0) {
            int count = Math.min(clipData.getItemCount(), limit);
            for (int i = 0; i < count; i++) {
                ClipData.Item item = clipData.getItemAt(i);
                if (item != null && item.getUri() != null) {
                    uris.add(item.getUri());
                }
            }
        } else if (data.getData() != null) {
            uris.add(data.getData());
        }

        if (uris.isEmpty()) {
            JSObject cancelled = new JSObject();
            cancelled.put("cancelled", true);
            cancelled.put("images", new JSArray());
            call.resolve(cancelled);
            return;
        }

        final Context appContext = getContext() != null ? getContext().getApplicationContext() : null;
        if (appContext == null) {
            JSObject cancelled = new JSObject();
            cancelled.put("cancelled", true);
            cancelled.put("images", new JSArray());
            call.resolve(cancelled);
            return;
        }

        final PendingCallState callState = new PendingCallState(System.currentTimeMillis());
        pendingCalls.put(call, callState);

        try {
            photoPickerExecutor.execute(() -> {
                if (callState.resolved.get()) {
                    return;
                }
                JSArray images = new JSArray();
                File rootDir = new File(appContext.getCacheDir(), PICKED_PHOTOS_DIR);
                if (!rootDir.exists()) {
                    //noinspection ResultOfMethodCallIgnored
                    rootDir.mkdirs();
                }
                if (!rootDir.isDirectory()) {
                    rejectOnce(call, callState, "无法创建临时图片目录，请检查设备存储空间后重试");
                    return;
                }
                sweepStaleEntries(rootDir, PICKED_PHOTOS_MAX_AGE_MS);
                File outDir = new File(rootDir, UUID.randomUUID().toString());
                if (!outDir.exists()) {
                    //noinspection ResultOfMethodCallIgnored
                    outDir.mkdirs();
                }
                if (!outDir.isDirectory()) {
                    rejectOnce(call, callState, "无法创建临时图片批次目录，请检查设备存储空间后重试");
                    return;
                }

                ContentResolver resolver = appContext.getContentResolver();
                for (int i = 0; i < uris.size(); i++) {
                    if (callState.resolved.get()) {
                        break;
                    }
                    Uri uri = uris.get(i);
                    if (uri == null) continue;
                    String mimeType = resolver.getType(uri);
                    if (mimeType == null || mimeType.trim().isEmpty()) {
                        mimeType = "image/jpeg";
                    }
                    String ext = resolveImageExtension(mimeType);
                    String shortId = UUID.randomUUID().toString().substring(0, 8);
                    String fileName = String.format(Locale.US, "photo_%02d_%s.%s", i + 1, shortId, ext);
                    File dest = new File(outDir, fileName);

                    long totalBytes = 0L;
                    boolean ok = false;
                    try (InputStream is = resolver.openInputStream(uri)) {
                        if (is == null) {
                            continue;
                        }
                        try (FileOutputStream fos = new FileOutputStream(dest)) {
                            byte[] buf = new byte[COPY_BUFFER_BYTES];
                            int read;
                            while ((read = is.read(buf)) >= 0) {
                                totalBytes += read;
                                if (totalBytes > MAX_FILE_BYTES) {
                                    break;
                                }
                                fos.write(buf, 0, read);
                            }
                            fos.flush();
                            ok = totalBytes > 0 && totalBytes <= MAX_FILE_BYTES;
                        }
                    } catch (Exception ignored) {
                        ok = false;
                    }

                    if (ok) {
                        JSObject item = new JSObject();
                        item.put("filePath", dest.getAbsolutePath());
                        item.put("mimeType", mimeType);
                        item.put("fileName", fileName);
                        images.put(item);
                    } else if (dest.exists()) {
                        //noinspection ResultOfMethodCallIgnored
                        dest.delete();
                    }
                }

                JSObject payload = new JSObject();
                payload.put("cancelled", images.length() == 0);
                payload.put("images", images);
                resolveOnce(call, callState, payload);
            });
        } catch (RejectedExecutionException err) {
            if (callState.resolved.compareAndSet(false, true)) {
                pendingCalls.remove(call);
                try {
                    call.reject("相册选择器已停止，请稍后重试");
                } catch (Exception ignored) {
                    // Ignore if bridge already torn down
                }
            }
        }
    }

    private static void sweepStaleEntries(File rootDir, long maxAgeMs) {
        if (rootDir == null || !rootDir.isDirectory()) return;
        long cutoffMs = System.currentTimeMillis() - maxAgeMs;
        File[] children = rootDir.listFiles();
        if (children == null) return;
        for (File child : children) {
            long lastModified = child.lastModified();
            if (lastModified > 0L && lastModified <= cutoffMs) {
                if (child.isDirectory()) {
                    clearDirectory(child);
                }
                //noinspection ResultOfMethodCallIgnored
                child.delete();
            }
        }
    }

    private static void clearDirectory(File dir) {
        if (dir == null || !dir.exists()) return;
        File[] children = dir.listFiles();
        if (children != null) {
            for (File child : children) {
                if (child.isDirectory()) {
                    clearDirectory(child);
                }
                //noinspection ResultOfMethodCallIgnored
                child.delete();
            }
        }
    }

    private static String resolveImageExtension(String mimeType) {
        String lower = mimeType.toLowerCase(Locale.US);
        if (lower.contains("png")) return "png";
        if (lower.contains("webp")) return "webp";
        if (lower.contains("heic")) return "heic";
        if (lower.contains("heif")) return "heif";
        if (lower.contains("jpeg") || lower.contains("jpg")) return "jpg";
        String mapped = MimeTypeMap.getSingleton().getExtensionFromMimeType(lower);
        if (mapped != null && !mapped.trim().isEmpty()) {
            return mapped.trim().toLowerCase(Locale.US);
        }
        return "jpg";
    }

    @Override
    protected void handleOnDestroy() {
        executor.shutdownNow();
        callbackExecutor.shutdownNow();
        photoPickerExecutor.shutdownNow();
        for (Map.Entry<PluginCall, PendingCallState> entry : pendingCalls.entrySet()) {
            resolveUnsupported(entry.getKey(), entry.getValue());
        }
        pendingCalls.clear();
        super.handleOnDestroy();
    }

    private void resolveOnce(PluginCall call, PendingCallState state, JSObject payload) {
        if (state.resolved.compareAndSet(false, true)) {
            pendingCalls.remove(call);
            try {
                call.resolve(payload);
            } catch (Exception ignored) {
                // Ignore if bridge already torn down
            }
        }
    }

    private void rejectOnce(PluginCall call, PendingCallState state, String message) {
        if (state.resolved.compareAndSet(false, true)) {
            pendingCalls.remove(call);
            try {
                call.reject(message);
            } catch (Exception ignored) {
                // Ignore if bridge already torn down
            }
        }
    }

    private void resolveUnsupported(PluginCall call, PendingCallState state) {
        JSObject fallback = new JSObject();
        fallback.put("supported", false);
        fallback.put("engine", "none");
        fallback.put("elapsedMs", Math.max(0L, System.currentTimeMillis() - state.startMs));
        fallback.put("lines", new JSArray());
        resolveOnce(call, state, fallback);
    }

    private static void cleanupResources(Bitmap bitmap, TextRecognizer recognizer) {
        if (recognizer != null) {
            try {
                recognizer.close();
            } catch (Exception ignored) {
                // Ignore cleanup error
            }
        }
        if (bitmap != null && !bitmap.isRecycled()) {
            try {
                bitmap.recycle();
            } catch (Exception ignored) {
                // Ignore cleanup error
            }
        }
    }

    private static int computeInSampleSize(int width, int height, int maxLongEdge) {
        int inSampleSize = 1;
        int longEdge = Math.max(width, height);
        while (longEdge / inSampleSize > maxLongEdge) {
            inSampleSize *= 2;
        }
        return Math.max(1, inSampleSize);
    }

    private static Bitmap decodeDownsampledBitmap(byte[] bytes, int maxLongEdge) {
        BitmapFactory.Options bounds = new BitmapFactory.Options();
        bounds.inJustDecodeBounds = true;
        BitmapFactory.decodeByteArray(bytes, 0, bytes.length, bounds);
        if (bounds.outWidth <= 0 || bounds.outHeight <= 0) {
            return null;
        }

        BitmapFactory.Options opts = new BitmapFactory.Options();
        opts.inSampleSize = computeInSampleSize(bounds.outWidth, bounds.outHeight, maxLongEdge);
        opts.inPreferredConfig = Bitmap.Config.ARGB_8888;
        return BitmapFactory.decodeByteArray(bytes, 0, bytes.length, opts);
    }

    private static JSArray toNorm1000(Rect rect, int imgW, int imgH) {
        int safeW = Math.max(1, imgW);
        int safeH = Math.max(1, imgH);
        int y0 = clamp1000(Math.round((rect.top / (float) safeH) * 1000f));
        int x0 = clamp1000(Math.round((rect.left / (float) safeW) * 1000f));
        int y1 = clamp1000(Math.round((rect.bottom / (float) safeH) * 1000f));
        int x1 = clamp1000(Math.round((rect.right / (float) safeW) * 1000f));
        if (y1 <= y0) {
            if (y0 >= 1000) {
                y0 = 999;
                y1 = 1000;
            } else {
                y1 = y0 + 1;
            }
        }
        if (x1 <= x0) {
            if (x0 >= 1000) {
                x0 = 999;
                x1 = 1000;
            } else {
                x1 = x0 + 1;
            }
        }
        JSArray arr = new JSArray();
        arr.put(y0);
        arr.put(x0);
        arr.put(y1);
        arr.put(x1);
        return arr;
    }

    private static int clamp1000(int v) {
        return Math.max(0, Math.min(1000, v));
    }

    private static int readExifRotationDegrees(byte[] bytes) {
        try (ByteArrayInputStream is = new ByteArrayInputStream(bytes)) {
            ExifInterface exif = new ExifInterface(is);
            int orientation = exif.getAttributeInt(
                ExifInterface.TAG_ORIENTATION,
                ExifInterface.ORIENTATION_NORMAL
            );
            switch (orientation) {
                case ExifInterface.ORIENTATION_ROTATE_90:
                    return 90;
                case ExifInterface.ORIENTATION_ROTATE_180:
                    return 180;
                case ExifInterface.ORIENTATION_ROTATE_270:
                    return 270;
                default:
                    return 0;
            }
        } catch (Exception ignored) {
            return 0;
        }
    }

    private static boolean isWithinDirectory(File candidate, File allowedRoot) {
        if (candidate == null || allowedRoot == null) {
            return false;
        }
        try {
            String candidatePath = candidate.getCanonicalPath();
            String rootPath = allowedRoot.getCanonicalPath();
            String prefix = rootPath.endsWith(File.separator) ? rootPath : rootPath + File.separator;
            return candidatePath.startsWith(prefix);
        } catch (IOException ignored) {
            return false;
        }
    }

    private boolean isAllowedSandboxFile(File canonicalFile) {
        Context context = getContext();
        if (context == null) {
            return false;
        }
        if (isWithinDirectory(canonicalFile, context.getCacheDir())) {
            return true;
        }
        if (isWithinDirectory(canonicalFile, context.getFilesDir())) {
            return true;
        }
        File externalCacheDir = context.getExternalCacheDir();
        return externalCacheDir != null && isWithinDirectory(canonicalFile, externalCacheDir);
    }

    private byte[] loadImageBytes(String dataUrl, String base64, String filePath) {
        if (dataUrl != null && !dataUrl.trim().isEmpty()) {
            String trimmed = dataUrl.trim();
            int commaIdx = trimmed.indexOf(',');
            String payload = commaIdx >= 0 ? trimmed.substring(commaIdx + 1) : trimmed;
            if (payload.length() > MAX_BASE64_PAYLOAD_CHARS) {
                return null;
            }
            return Base64.decode(payload, Base64.DEFAULT);
        }
        if (base64 != null && !base64.trim().isEmpty()) {
            String trimmed = base64.trim();
            if (trimmed.length() > MAX_BASE64_PAYLOAD_CHARS) {
                return null;
            }
            return Base64.decode(trimmed, Base64.DEFAULT);
        }
        if (filePath != null && !filePath.trim().isEmpty()) {
            String normalizedPath = filePath.trim();
            if (normalizedPath.startsWith("file://")) {
                normalizedPath = normalizedPath.substring("file://".length());
            }
            File canonicalFile;
            try {
                canonicalFile = new File(normalizedPath).getCanonicalFile();
            } catch (IOException ignored) {
                return null;
            }
            if (!isAllowedSandboxFile(canonicalFile)) {
                return null;
            }
            long fileLen = canonicalFile.length();
            if (!canonicalFile.exists() || !canonicalFile.isFile() || fileLen <= 0 || fileLen > MAX_FILE_BYTES) {
                return null;
            }
            byte[] buf = new byte[(int) fileLen];
            try (FileInputStream fis = new FileInputStream(canonicalFile)) {
                int offset = 0;
                while (offset < buf.length) {
                    int read = fis.read(buf, offset, buf.length - offset);
                    if (read < 0) break;
                    offset += read;
                }
                return offset == buf.length ? buf : null;
            } catch (Exception ignored) {
                return null;
            }
        }
        return null;
    }
}
