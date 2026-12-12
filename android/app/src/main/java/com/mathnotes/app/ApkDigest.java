package com.mathnotes.app;

import java.io.File;
import java.io.FileInputStream;
import java.io.IOException;
import java.io.InputStream;
import java.security.MessageDigest;
import java.security.NoSuchAlgorithmException;
import java.util.regex.Pattern;

/** SHA-256 helpers with no Android dependencies, so they can be unit tested on the JVM. */
final class ApkDigest {
    private static final Pattern SHA256_HEX = Pattern.compile("[a-f0-9]{64}");
    private static final char[] HEX = "0123456789abcdef".toCharArray();

    private ApkDigest() {}

    static boolean isSha256Hex(String value) {
        return value != null && SHA256_HEX.matcher(value).matches();
    }

    static String sha256(File file) throws IOException {
        try (InputStream in = new FileInputStream(file)) {
            return sha256(in);
        }
    }

    static String sha256(InputStream in) throws IOException {
        try {
            MessageDigest digest = MessageDigest.getInstance("SHA-256");
            byte[] buffer = new byte[64 * 1024];
            int read;
            while ((read = in.read(buffer)) != -1) {
                digest.update(buffer, 0, read);
            }
            char[] out = new char[32 * 2];
            int i = 0;
            for (byte b : digest.digest()) {
                out[i++] = HEX[(b >> 4) & 0xF];
                out[i++] = HEX[b & 0xF];
            }
            return new String(out);
        } catch (NoSuchAlgorithmException e) {
            throw new IllegalStateException("SHA-256 unavailable", e);
        }
    }
}
