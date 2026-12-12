package com.mathnotes.app;

import android.content.ActivityNotFoundException;
import android.content.ClipData;
import android.content.Intent;
import android.net.Uri;
import android.os.Build;
import android.provider.Settings;
import androidx.appcompat.app.AppCompatActivity;
import androidx.core.content.FileProvider;
import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;
import java.io.File;
import java.io.FileOutputStream;
import java.io.InputStream;
import java.net.HttpURLConnection;
import java.net.URL;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.RejectedExecutionException;
import java.util.regex.Matcher;
import java.util.regex.Pattern;

/**
 * In-app APK update: fetch the one GitHub release asset of this project into the
 * cache, verify the SHA-256 GitHub published for it, then hand it to the system
 * installer. Only the Android package installer ever installs anything, and it
 * still checks the signature against the installed app.
 */
@CapacitorPlugin(name = "AppUpdate")
public class AppUpdatePlugin extends Plugin {
    // The only file this plugin will ever fetch or install.
    private static final Pattern RELEASE_ASSET = Pattern.compile(
        "^https://github\\.com/HJLJYH/math-notes-app/releases/download/android-(\\d+)/math-notes\\.apk$");
    private static final long MAX_APK_BYTES = 200L * 1024 * 1024;

    private final ExecutorService executor = Executors.newSingleThreadExecutor();

    @Override
    protected void handleOnDestroy() {
        executor.shutdownNow();
    }

    /** A failure we expected and can explain, as opposed to an unexpected exception. */
    private static final class Failure extends Exception {
        final String code;

        Failure(String message, String code) {
            super(message);
            this.code = code;
        }
    }

    private static final class Target {
        final File file;
        final String sha256;

        Target(File file, String sha256) {
            this.file = file;
            this.sha256 = sha256;
        }
    }

    private File updateDir() {
        return new File(getContext().getCacheDir(), "updates");
    }

    /** Validates the call or rejects it; the file name is derived from the URL, never supplied. */
    private Target target(PluginCall call) {
        Matcher match = RELEASE_ASSET.matcher(call.getString("url", ""));
        String sha256 = call.getString("sha256", "");
        if (!match.matches() || !ApkDigest.isSha256Hex(sha256)) {
            call.reject("更新地址或校验值无效", "UNTRUSTED");
            return null;
        }
        return new Target(new File(updateDir(), "math-notes-" + match.group(1) + ".apk"), sha256);
    }

    private static void delete(File file) {
        // A leftover that cannot be removed is harmless: install() only accepts a
        // file whose digest matches, and the next download replaces it.
        if (file.exists()) {
            file.delete();
        }
    }

    private static String describe(Exception e) {
        return e.getMessage() == null ? e.getClass().getSimpleName() : e.getMessage();
    }

    private void background(PluginCall call, Runnable work) {
        try {
            executor.execute(work);
        } catch (RejectedExecutionException e) {
            call.reject("应用正在关闭，请重新打开后再试", "CLOSING", e);
        }
    }

    private boolean canInstall() {
        return Build.VERSION.SDK_INT < Build.VERSION_CODES.O
            || getContext().getPackageManager().canRequestPackageInstalls();
    }

    @PluginMethod
    public void canRequestInstall(PluginCall call) {
        call.resolve(new JSObject().put("allowed", canInstall()));
    }

    @PluginMethod
    public void requestInstallPermission(PluginCall call) {
        Intent settings = new Intent(Settings.ACTION_MANAGE_UNKNOWN_APP_SOURCES);
        try {
            try {
                // Per-app screen when the ROM provides it, otherwise the general list.
                getActivity().startActivity(new Intent(settings).setData(Uri.parse("package:" + getContext().getPackageName())));
            } catch (ActivityNotFoundException e) {
                getActivity().startActivity(settings);
            }
            call.resolve();
        } catch (ActivityNotFoundException e) {
            call.reject("此系统没有“安装未知应用”的设置入口，请改用浏览器下载后安装", "NO_SETTINGS", e);
        } catch (Exception e) {
            call.reject("无法打开安装权限设置：" + describe(e), "SETTINGS", e);
        }
    }

    private void progress(long loaded, long total) {
        notifyListeners("downloadProgress", new JSObject().put("loaded", loaded).put("total", total));
    }

    @PluginMethod
    public void download(PluginCall call) {
        Target target = target(call);
        if (target == null) {
            return;
        }
        String url = call.getString("url", "");
        background(call, () -> {
            File part = new File(target.file.getPath() + ".part");
            try {
                if (target.file.isFile() && target.sha256.equals(ApkDigest.sha256(target.file))) {
                    // Same release verified earlier, e.g. the installer was cancelled.
                    call.resolve(new JSObject().put("cached", true));
                    return;
                }
                if (!updateDir().isDirectory() && !updateDir().mkdirs()) {
                    throw new Failure("无法创建下载目录，请检查剩余存储空间", "STORAGE");
                }
                delete(target.file);
                delete(part);
                HttpURLConnection connection = (HttpURLConnection) new URL(url).openConnection();
                try {
                    connection.setConnectTimeout(20000);
                    connection.setReadTimeout(30000);
                    connection.setRequestProperty("User-Agent", "math-notes-updater");
                    // Redirects stay on HTTPS (HttpURLConnection refuses downgrades); integrity
                    // comes from the digest below and the signature the installer verifies.
                    if (connection.getResponseCode() != HttpURLConnection.HTTP_OK) {
                        throw new Failure("下载失败（HTTP " + connection.getResponseCode() + "）", "DOWNLOAD");
                    }
                    long total = connection.getContentLengthLong();
                    progress(0, total);
                    try (InputStream in = connection.getInputStream(); FileOutputStream out = new FileOutputStream(part)) {
                        byte[] buffer = new byte[64 * 1024];
                        long loaded = 0;
                        int lastPercent = -1;
                        int read;
                        while ((read = in.read(buffer)) != -1) {
                            loaded += read;
                            if (loaded > MAX_APK_BYTES) {
                                throw new Failure("安装包超过大小上限", "DOWNLOAD");
                            }
                            out.write(buffer, 0, read);
                            int percent = total > 0 ? (int) (loaded * 100 / total) : -1;
                            if (percent != lastPercent) {
                                lastPercent = percent;
                                progress(loaded, total);
                            }
                        }
                    }
                } finally {
                    connection.disconnect();
                }
                if (!target.sha256.equals(ApkDigest.sha256(part))) {
                    throw new Failure("安装包校验失败，已丢弃，请重试或用浏览器下载", "CHECKSUM");
                }
                if (!part.renameTo(target.file)) {
                    throw new Failure("无法保存安装包，请检查剩余存储空间", "STORAGE");
                }
                call.resolve(new JSObject().put("cached", false));
            } catch (Exception e) {
                // Never keep a partial or unverified file around for install().
                delete(part);
                delete(target.file);
                String message = e instanceof Failure ? e.getMessage() : "下载失败：" + describe(e);
                String code = e instanceof Failure ? ((Failure) e).code : "DOWNLOAD";
                call.reject(message, code, e);
            }
        });
    }

    @PluginMethod
    public void install(PluginCall call) {
        Target target = target(call);
        if (target == null) {
            return;
        }
        background(call, () -> {
            try {
                if (!target.file.isFile() || !target.sha256.equals(ApkDigest.sha256(target.file))) {
                    delete(target.file);
                    call.reject("安装包尚未下载或已损坏，请重新下载", "NOT_DOWNLOADED");
                    return;
                }
                Uri content = FileProvider.getUriForFile(
                    getContext(), getContext().getPackageName() + ".fileprovider", target.file);
                Intent intent = new Intent(Intent.ACTION_VIEW);
                intent.setDataAndType(content, "application/vnd.android.package-archive");
                intent.addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION);
                intent.setClipData(ClipData.newRawUri("update", content));
                AppCompatActivity activity = getActivity();
                if (activity == null) {
                    call.reject("应用窗口已关闭，请重新打开后再试", "INSTALL");
                    return;
                }
                activity.runOnUiThread(() -> {
                    try {
                        activity.startActivity(intent);
                        call.resolve();
                    } catch (ActivityNotFoundException e) {
                        call.reject("系统没有可用的安装器", "NO_INSTALLER", e);
                    } catch (Exception e) {
                        call.reject("无法打开系统安装器：" + describe(e), "INSTALL", e);
                    }
                });
            } catch (Exception e) {
                call.reject("无法安装：" + describe(e), "INSTALL", e);
            }
        });
    }
}
