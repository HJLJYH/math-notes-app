package com.mathnotes.app;

import static org.junit.Assert.*;

import java.io.ByteArrayInputStream;
import java.io.File;
import java.io.FileOutputStream;
import java.io.InputStream;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import org.junit.Test;

public class ApkDigestTest {

    // echo -n "abc" | sha256sum
    private static final String ABC = "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad";

    private static String digestOf(byte[] data) throws Exception {
        try (InputStream in = new ByteArrayInputStream(data)) {
            return ApkDigest.sha256(in);
        }
    }

    @Test
    public void hashesStreamAndFileIdentically() throws Exception {
        byte[] data = "abc".getBytes(StandardCharsets.UTF_8);
        assertEquals(ABC, digestOf(data));

        File file = File.createTempFile("apk-digest", ".bin");
        try (FileOutputStream out = new FileOutputStream(file)) {
            out.write(data);
        }
        try {
            assertEquals(ABC, ApkDigest.sha256(file));
        } finally {
            Files.delete(file.toPath());
        }
    }

    @Test
    public void spansMultipleBuffersAndHandlesEmptyInput() throws Exception {
        byte[] big = new byte[64 * 1024 * 3 + 17];
        for (int i = 0; i < big.length; i++) {
            big[i] = (byte) i;
        }
        String expected = java.util.HexFormat.of().formatHex(
            java.security.MessageDigest.getInstance("SHA-256").digest(big));
        assertEquals(expected, digestOf(big));
        assertEquals("e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855", digestOf(new byte[0]));
    }

    @Test
    public void acceptsOnlyLowercaseHexDigests() {
        assertTrue(ApkDigest.isSha256Hex(ABC));
        assertFalse(ApkDigest.isSha256Hex(ABC.toUpperCase()));
        assertFalse(ApkDigest.isSha256Hex("sha256:" + ABC));
        assertFalse(ApkDigest.isSha256Hex(ABC.substring(1)));
        assertFalse(ApkDigest.isSha256Hex(""));
        assertFalse(ApkDigest.isSha256Hex(null));
    }
}
