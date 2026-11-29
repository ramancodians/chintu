package com.dentnode.chintu;

import java.io.IOException;
import java.io.OutputStream;
import java.net.HttpURLConnection;
import java.net.Proxy;
import java.net.URL;
import java.nio.charset.StandardCharsets;

final class TestInflow {
    static final String DESTINATION = "http://127.0.0.1:18765/test-inflow";
    static final String PAYLOAD =
        "{\"type\":\"chintu.inflow.test\",\"text\":\"Synthetic sample from the Chintu Android app.\"}";

    private TestInflow() {}

    static void send() throws IOException {
        if (!BuildConfig.TEST_INFLOW) throw new IllegalStateException("Test inflow is disabled.");
        byte[] payload = PAYLOAD.getBytes(StandardCharsets.UTF_8);
        HttpURLConnection connection = (HttpURLConnection) new URL(DESTINATION).openConnection(Proxy.NO_PROXY);
        try {
            connection.setInstanceFollowRedirects(false);
            connection.setConnectTimeout(3_000);
            connection.setReadTimeout(3_000);
            connection.setRequestMethod("POST");
            connection.setRequestProperty("Content-Type", "application/json");
            connection.setFixedLengthStreamingMode(payload.length);
            connection.setDoOutput(true);
            try (OutputStream output = connection.getOutputStream()) {
                output.write(payload);
            }
            if (connection.getResponseCode() != HttpURLConnection.HTTP_NO_CONTENT) {
                throw new IOException("Test receiver did not acknowledge this sample.");
            }
        } finally {
            connection.disconnect();
        }
    }
}
