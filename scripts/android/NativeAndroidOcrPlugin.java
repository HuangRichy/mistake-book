package __ANDROID_APP_PACKAGE__;

import android.graphics.Bitmap;
import android.graphics.BitmapFactory;
import android.graphics.Rect;
import android.util.Base64;
import androidx.exifinterface.media.ExifInterface;
import com.getcapacitor.JSArray;
import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;
import com.google.mlkit.vision.common.InputImage;
import com.google.mlkit.vision.text.Text;
import com.google.mlkit.vision.text.TextRecognition;
import com.google.mlkit.vision.text.TextRecognizer;
import com.google.mlkit.vision.text.chinese.ChineseTextRecognizerOptions;
import java.io.ByteArrayInputStream;
import java.io.File;
import java.io.FileInputStream;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;

@CapacitorPlugin(name = "NativeAndroidOcr")
public class NativeAndroidOcrPlugin extends Plugin {
    private final ExecutorService executor = Executors.newSingleThreadExecutor();

    @PluginMethod
    public void recognizeTextLayout(PluginCall call) {
        final String dataUrl = call.getString("dataUrl");
        final String base64 = call.getString("base64");
        final String filePath = call.getString("filePath");
        final long startMs = System.currentTimeMillis();

        executor.execute(() -> {
            Bitmap bitmap = null;
            TextRecognizer recognizer = null;
            try {
                byte[] bytes = loadImageBytes(dataUrl, base64, filePath);
                if (bytes == null || bytes.length == 0) {
                    resolveUnsupported(call, startMs);
                    return;
                }

                int rotationDegrees = readExifRotationDegrees(bytes);
                bitmap = BitmapFactory.decodeByteArray(bytes, 0, bytes.length);
                if (bitmap == null || bitmap.getWidth() <= 0 || bitmap.getHeight() <= 0) {
                    if (bitmap != null && !bitmap.isRecycled()) {
                        bitmap.recycle();
                    }
                    resolveUnsupported(call, startMs);
                    return;
                }

                final int effectiveW = (rotationDegrees == 90 || rotationDegrees == 270)
                    ? bitmap.getHeight()
                    : bitmap.getWidth();
                final int effectiveH = (rotationDegrees == 90 || rotationDegrees == 270)
                    ? bitmap.getWidth()
                    : bitmap.getHeight();
                final Bitmap finalBitmap = bitmap;
                final TextRecognizer finalRecognizer = TextRecognition.getClient(
                    new ChineseTextRecognizerOptions.Builder().build()
                );
                bitmap = null;
                recognizer = null;

                InputImage inputImage = InputImage.fromBitmap(finalBitmap, rotationDegrees);
                finalRecognizer.process(inputImage)
                    .addOnSuccessListener(visionText -> {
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
                        result.put("elapsedMs", Math.max(0L, System.currentTimeMillis() - startMs));
                        result.put("lines", lines);
                        call.resolve(result);
                    })
                    .addOnFailureListener(e -> resolveUnsupported(call, startMs))
                    .addOnCompleteListener(task -> {
                        try {
                            finalRecognizer.close();
                        } catch (Exception ignored) {
                            // Ignore cleanup error
                        }
                        if (!finalBitmap.isRecycled()) {
                            finalBitmap.recycle();
                        }
                    });
            } catch (Exception e) {
                if (recognizer != null) {
                    try {
                        recognizer.close();
                    } catch (Exception ignored) {
                        // Ignore cleanup error
                    }
                }
                if (bitmap != null && !bitmap.isRecycled()) {
                    bitmap.recycle();
                }
                resolveUnsupported(call, startMs);
            }
        });
    }

    @Override
    protected void handleOnDestroy() {
        executor.shutdownNow();
        super.handleOnDestroy();
    }

    private static void resolveUnsupported(PluginCall call, long startMs) {
        JSObject fallback = new JSObject();
        fallback.put("supported", false);
        fallback.put("engine", "none");
        fallback.put("elapsedMs", Math.max(0L, System.currentTimeMillis() - startMs));
        fallback.put("lines", new JSArray());
        call.resolve(fallback);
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

    private static byte[] loadImageBytes(String dataUrl, String base64, String filePath) {
        if (dataUrl != null && !dataUrl.trim().isEmpty()) {
            String trimmed = dataUrl.trim();
            int commaIdx = trimmed.indexOf(',');
            String payload = commaIdx >= 0 ? trimmed.substring(commaIdx + 1) : trimmed;
            return Base64.decode(payload, Base64.DEFAULT);
        }
        if (base64 != null && !base64.trim().isEmpty()) {
            return Base64.decode(base64.trim(), Base64.DEFAULT);
        }
        if (filePath != null && !filePath.trim().isEmpty()) {
            String normalizedPath = filePath.trim();
            if (normalizedPath.startsWith("file://")) {
                normalizedPath = normalizedPath.substring("file://".length());
            }
            File file = new File(normalizedPath);
            if (!file.exists() || !file.isFile() || file.length() <= 0 || file.length() > 30L * 1024L * 1024L) {
                return null;
            }
            byte[] buf = new byte[(int) file.length()];
            try (FileInputStream fis = new FileInputStream(file)) {
                int offset = 0;
                while (offset < buf.length) {
                    int read = fis.read(buf, offset, buf.length - offset);
                    if (read < 0) break;
                    offset += read;
                }
                return buf;
            } catch (Exception ignored) {
                return null;
            }
        }
        return null;
    }
}
