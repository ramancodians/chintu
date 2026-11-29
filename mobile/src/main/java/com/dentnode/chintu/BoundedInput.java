package com.dentnode.chintu;

import java.io.IOException;
import java.io.InputStream;
import java.util.Arrays;

final class BoundedInput {
    private BoundedInput() {}

    static byte[] read(InputStream stream, int limit) throws IOException {
        byte[] bytes = new byte[limit];
        int length = 0;
        while (length < limit) {
            int count = stream.read(bytes, length, limit - length);
            if (count < 0) break;
            length += count;
        }
        return length == limit ? bytes : Arrays.copyOf(bytes, length);
    }
}
