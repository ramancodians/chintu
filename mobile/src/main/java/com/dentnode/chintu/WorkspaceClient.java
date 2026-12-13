package com.dentnode.chintu;

import org.json.JSONArray;
import org.json.JSONException;
import org.json.JSONObject;

import java.io.IOException;
import java.util.ArrayList;
import java.util.Collections;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.UUID;

/** An authenticated Chintu account. The bearer and pending approval tokens live only in memory. */
final class WorkspaceClient {
    static final class Business {
        final String id;
        final String name;

        private Business(JSONObject value) throws JSONException {
            id = value.getString("id");
            name = value.getString("name");
        }
    }

    static final class Failure extends IOException {
        final int status;
        final String code;

        Failure(int status, String code) {
            super("Chintu request failed (HTTP " + status + ")");
            this.status = status;
            this.code = code;
        }
    }

    static final class Reply {
        final String kind;
        final String text;
        final String action;
        final String receipt;
        final List<String> choices;
        private final boolean direct;
        private final String fields;
        private final String operationId;
        private final String token;
        private final String businessId;
        private final WorkspaceClient issuer;

        private Reply(String kind, String text, String action, String receipt, WorkspaceClient issuer,
                      String businessId, String operationId, String token, boolean direct, Object data,
                      List<String> choices) {
            this.kind = kind;
            this.text = text;
            this.action = action;
            this.receipt = receipt;
            this.issuer = issuer;
            this.businessId = businessId;
            this.operationId = operationId;
            this.token = token;
            this.direct = direct;
            this.fields = data instanceof JSONObject ? data.toString() : null;
            this.choices = Collections.unmodifiableList(new ArrayList<>(choices));
        }

        JSONObject getFields() {
            if (fields == null) return null;
            try { return new JSONObject(fields); }
            catch (JSONException e) { throw new IllegalStateException(e); }
        }

        String operationId() { return operationId; }

        String shareText() {
            if ("reply".equals(kind)) return text;
            if (!"executed".equals(kind)) return "";
            JSONObject data = getFields();
            if (data == null) return "";
            // Only customer-facing facts may leave the workspace through the Sharesheet.
            JSONObject booking = data.optJSONObject("booking");
            JSONObject message = data.optJSONObject("message");
            if (message != null && !message.isNull("body")) return message.optString("body");
            if (booking == null) return "";
            List<String> lines = new ArrayList<>();
            for (String key : new String[]{"customer_name","service_name","local_description"}) {
                if (!booking.isNull(key) && !booking.optString(key).isEmpty()) lines.add(booking.optString(key));
            }
            return String.join("\n", lines);
        }
    }

    final String email;
    final String primaryBusinessId;
    final List<Business> businesses;
    private final AuthClient auth;
    private final String bearer;

    WorkspaceClient(AuthClient auth, String bearer, JSONObject user) throws JSONException {
        this.auth = auth;
        this.bearer = bearer;
        email = user.getString("email");
        Map<String, Business> unique = new LinkedHashMap<>();
        JSONObject primary = user.optJSONObject("business");
        primaryBusinessId = primary == null ? null : primary.getString("id");
        if (primary != null) {
            Business business = new Business(primary);
            unique.put(business.id, business);
        }
        JSONArray owned = user.optJSONArray("businesses");
        for (int i = 0; owned != null && i < owned.length(); i++) {
            Business business = new Business(owned.getJSONObject(i));
            unique.put(business.id, business);
        }
        businesses = Collections.unmodifiableList(new ArrayList<>(unique.values()));
    }

    JSONObject request(String path, JSONObject body) throws Exception {
        if (!path.startsWith("/api/") || path.contains("..") || path.contains("\\"))
            throw new IllegalArgumentException("Invalid API path");
        return auth.request(path, body, bearer);
    }

    WorkspaceClient refresh() throws Exception {
        return new WorkspaceClient(auth, bearer, request("/api/auth/me", null).getJSONObject("user"));
    }

    JSONObject primaryRead(String businessId, String path) throws Exception {
        if (!businessId.equals(primaryBusinessId))
            throw new Failure(403, "PRIMARY_WORKSPACE_REQUIRED");
        if (!path.matches("/api/(website|members|billing/features|ai-credits/balance|business/profile|calls/setup|messages/whatsapp/meta/status|messages/whatsapp/meta/signup-url\\?timezone=[A-Za-z0-9%_+./-]{1,90})"))
            throw new IllegalArgumentException("Unknown workspace read path");
        return auth.request(path, null, bearer, businessId);
    }

    JSONObject context(String businessId) throws Exception {
        return tool(businessId, "get_connection_context", new JSONObject());
    }

    List<String> workspaceTools(String businessId) throws Exception {
        JSONObject response = request(workspacePath(businessId) + "/tools", null);
        JSONArray tools = response.getJSONArray("tools");
        List<String> names = new ArrayList<>();
        for (int i = 0; i < tools.length(); i++) names.add(tools.getJSONObject(i).getString("name"));
        return names;
    }

    private String workspacePath(String businessId) {
        agentPath(businessId);
        return "/api/mcp/session/businesses/" + businessId;
    }

    JSONObject tool(String businessId, String name, JSONObject arguments) throws Exception {
        if (!name.matches("[a-z][a-z0-9_]{0,99}")) throw new IllegalArgumentException("Invalid tool name");
        JSONObject response = request(workspacePath(businessId) + "/tools/" + name,
            new JSONObject().put("arguments", arguments));
        JSONObject error = response.optJSONObject("error");
        if (error != null) throw new Failure(409, error.optString("code"));
        return response.getJSONObject("result");
    }

    private String agentPath(String businessId) {
        // Business IDs are opaque. Only use one verified by /api/auth/me for this session.
        for (Business business : businesses) {
            if (business.id.equals(businessId) && businessId.matches("[a-zA-Z0-9_-]{1,128}"))
                return "/api/business-agents/" + businessId;
        }
        throw new IllegalArgumentException("Unknown workspace");
    }

    List<String> capabilities(String businessId) throws Exception {
        JSONObject response = auth.request(agentPath(businessId) + "/capabilities", null, bearer);
        return strings(response.getJSONArray("capabilities"));
    }

    Reply turn(String businessId, String conversationId, String requestId, String text, String language)
            throws Exception {
        JSONObject input = new JSONObject()
            .put("conversation_id", UUID.fromString(conversationId).toString())
            .put("request_id", UUID.fromString(requestId).toString())
            .put("text", text)
            .put("language", language);
        JSONObject response = auth.request(agentPath(businessId) + "/turn", input, bearer);
        String status = response.getString("status");
        String receipts = String.join(", ", strings(response.getJSONArray("tool_receipts")));
        if ("reply".equals(status) || "clarification".equals(status)) {
            List<String> choices = new ArrayList<>();
            JSONArray raw = response.optJSONArray("choices");
            if ("clarification".equals(status) && raw != null) {
                for (int i = 0; i < Math.min(6,raw.length()); i++) choices.add(raw.getString(i));
            }
            return new Reply(status, response.getString("reply"), "", receipts, null, null, null, null,
                false, null, choices);
        }
        if (!"operation_state".equals(status) && !"confirmation_required".equals(status))
            throw new IOException("Unexpected agent response");
        return operation(businessId, response.getJSONObject("operation"), receipts, false);
    }

    Reply prepareBooking(String businessId, String customerId, String serviceId, String start, String requestId)
            throws Exception {
        JSONObject args = new JSONObject().put("customer_id", customerId).put("service_id", serviceId)
            .put("start_at_utc", start).put("idempotency_key", requestId);
        JSONObject result = tool(businessId, "prepare_booking", args);
        if (!"BOOKING_CREATE".equals(result.getString("action"))) throw new IOException("Unexpected booking response");
        return operation(businessId, result, result.optString("receipt_id"), true);
    }

    private Reply operation(String businessId, JSONObject operation, String receipts, boolean direct) throws Exception {
        String action = operation.getString("action");
        if ("executed".equals(operation.getString("status"))) {
            Object data = operation.get("result");
            return new Reply("executed", displayValue(data), action, receipts, null, null, null, null,
                direct, data, Collections.emptyList());
        }
        if (!"pending".equals(operation.getString("status"))
                || !operation.getBoolean("requires_confirmation")) {
            throw new IOException("Unexpected operation state");
        }
        String preview = displayValue(operation.get("preview"));
        String id = UUID.fromString(operation.getString("operation_id")).toString();
        String token = operation.getString("operation_token");
        if (preview.trim().isEmpty() || !token.matches("[a-zA-Z0-9_-]{43}"))
            throw new IOException("Invalid operation preview");
        return new Reply("confirmation_required", preview, action, receipts, this, businessId, id, token,
            direct, operation.get("preview"), Collections.emptyList());
    }

    Reply confirm(String businessId, Reply pending) throws Exception {
        if (pending == null || pending.issuer != this || !businessId.equals(pending.businessId))
            throw new IllegalArgumentException("This approval belongs to a different conversation session");
        String path = agentPath(businessId) + "/operations/" + pending.operationId + "/confirm";
        JSONObject body = new JSONObject().put("confirmed", true).put("operation_token", pending.token);
        JSONObject result = pending.direct
            ? tool(businessId, "commit_operation", new JSONObject().put("operation_id", pending.operationId)
                .put("operation_token", pending.token))
            : auth.request(path, body, bearer).getJSONObject("result");
        if (!pending.operationId.equals(result.getString("operation_id")) || !"executed".equals(result.getString("status")))
            throw new IOException("Unexpected confirmation result");
        Object data = result.get("result");
        return new Reply("executed", displayValue(data), pending.action, result.optString("receipt_id"),
            null, null, null, null, pending.direct, data, Collections.emptyList());
    }

    private static List<String> strings(JSONArray array) throws JSONException {
        List<String> values = new ArrayList<>(array.length());
        for (int i = 0; i < array.length(); i++) values.add(array.getString(i));
        return values;
    }

    private static String displayValue(Object value) throws JSONException {
        if (value instanceof JSONObject) return ((JSONObject) value).toString(2);
        if (value instanceof JSONArray) return ((JSONArray) value).toString(2);
        return String.valueOf(value);
    }
}
