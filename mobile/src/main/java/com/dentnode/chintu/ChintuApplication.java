package com.dentnode.chintu;

import android.app.Application;

import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;

public final class ChintuApplication extends Application {
    final ExecutorService worker = Executors.newSingleThreadExecutor();
    String accountEmail;
}
