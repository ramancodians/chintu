package com.dentnode.chintu;

import android.Manifest;
import android.content.Intent;
import android.content.pm.PackageManager;
import android.os.Bundle;
import android.speech.RecognitionListener;
import android.speech.RecognizerIntent;
import android.speech.SpeechRecognizer;
import android.widget.Toast;
import java.util.ArrayList;

/** A user-started dictation session. A transcript enters the draft only on final recognition. */
final class ChatDictation {
    static final int PERMISSION = 427;
    private final MainActivity host;
    private final ChatHome chat;
    private SpeechRecognizer recognizer;
    boolean listening;
    private int generation;
    private WorkspaceClient requestOwner;
    private String requestWorkspace;

    ChatDictation(MainActivity host, ChatHome chat) { this.host = host; this.chat = chat; }

    void toggle() {
        if (listening) {
            recognizer.stopListening();
            return;
        }
        if (!SpeechRecognizer.isRecognitionAvailable(host)) {
            message(R.string.dictation_unavailable);
            return;
        }
        requestOwner = host.app.session;
        requestWorkspace = host.app.workspaceId;
        if (host.checkSelfPermission(Manifest.permission.RECORD_AUDIO) != PackageManager.PERMISSION_GRANTED) {
            host.requestPermissions(new String[]{Manifest.permission.RECORD_AUDIO}, PERMISSION);
            return;
        }
        start();
    }

    void permission(boolean granted) {
        if (!granted) message(R.string.permission_voice);
        else if (host.isChatVisible() && sameWorkspace()) start();
    }

    private boolean sameWorkspace() {
        return requestOwner == host.app.session && java.util.Objects.equals(requestWorkspace,host.app.workspaceId);
    }
    private void start() {
        cancel();
        try {
            recognizer = SpeechRecognizer.createSpeechRecognizer(host);
            recognizer.setRecognitionListener(new Listener(generation));
            listening = true;
            Intent request = new Intent(RecognizerIntent.ACTION_RECOGNIZE_SPEECH)
                .putExtra(RecognizerIntent.EXTRA_LANGUAGE_MODEL, RecognizerIntent.LANGUAGE_MODEL_FREE_FORM)
                .putExtra(RecognizerIntent.EXTRA_LANGUAGE, host.getResources().getConfiguration().getLocales().get(0).toLanguageTag())
                .putExtra(RecognizerIntent.EXTRA_MAX_RESULTS, 1);
            recognizer.startListening(request);
            chat.updateMicrophone();
        } catch (RuntimeException unavailable) {
            cancel(); message(R.string.dictation_unavailable);
        }
    }

    void cancel() {
        generation++;
        listening = false;
        if (recognizer != null) {
            SpeechRecognizer old = recognizer;
            recognizer = null;
            try { old.cancel(); } finally { old.destroy(); }
        }
        chat.updateMicrophone();
    }

    private final class Listener implements RecognitionListener {
        private final int session;
        Listener(int session) { this.session=session; }
        public void onResults(Bundle results) {
            if (!listening || session!=generation) return;
            ArrayList<String> values = results.getStringArrayList(SpeechRecognizer.RESULTS_RECOGNITION);
            cancel();
            if (values != null && !values.isEmpty() && !values.get(0).trim().isEmpty() && host.isChatVisible() && sameWorkspace())
                chat.insertDictation(values.get(0));
        }
        public void onError(int error) {
            if (!listening || session!=generation) return;
            cancel();
            message(error == SpeechRecognizer.ERROR_INSUFFICIENT_PERMISSIONS ? R.string.permission_voice : R.string.dictation_unavailable);
        }
        public void onReadyForSpeech(Bundle params) {}
        public void onBeginningOfSpeech() {}
        public void onRmsChanged(float rms) {}
        public void onBufferReceived(byte[] buffer) {}
        public void onEndOfSpeech() {}
        public void onPartialResults(Bundle partialResults) {}
        public void onEvent(int eventType, Bundle params) {}
    }
    private void message(int id) { Toast.makeText(host,id,Toast.LENGTH_LONG).show(); }
}
