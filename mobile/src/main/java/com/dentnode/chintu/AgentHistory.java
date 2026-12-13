package com.dentnode.chintu;

import java.time.Instant;
import java.util.ArrayList;
import java.util.List;
import java.util.UUID;
import org.json.JSONArray;
import org.json.JSONObject;

final class AgentHistory {
    static final class Item {
        final String id, action, status, title;
        final long createdAt, expiresAt, executedAt;

        Item(JSONObject row) throws Exception {
            id = row.getString("id");
            action = row.getString("action");
            title = action;
            status = row.getString("status");
            createdAt = millis(row, "createdAt");
            expiresAt = millis(row, "expiresAt");
            executedAt = millis(row, "executedAt");
        }
        private static long millis(JSONObject row, String key) throws Exception {
            return row.isNull(key) ? 0L : Instant.parse(row.getString(key)).toEpochMilli();
        }
    }

    private static String path(WorkspaceClient session, String business, boolean direct) {
        if (business != null && business.matches("[a-zA-Z0-9_-]{1,128}")) {
            for (WorkspaceClient.Business allowed : session.businesses) {
                if (allowed.id.equals(business)) return (direct ? "/api/mcp/session/businesses/" : "/api/business-agents/") + business + "/activity";
            }
        }
        throw new IllegalArgumentException("Unknown workspace");
    }

    static List<Item> list(WorkspaceClient session, String business) throws Exception {
        List<Item> items = new ArrayList<>();
        WorkspaceClient.Failure unavailable = null;
        boolean read = false;
        for (boolean direct : new boolean[]{true,false}) {
            try {
                JSONArray rows = session.request(path(session, business, direct), null).getJSONArray("items");
                for (int n=0;n<rows.length();n++) items.add(new Item(rows.getJSONObject(n)));
                read = true;
            } catch (WorkspaceClient.Failure error) {
                if (error.status!=403 && error.status!=404) throw error;
                unavailable = error;
            }
        }
        if (!read && unavailable!=null) throw unavailable;
        items.sort((a,b)->Long.compare(b.createdAt,a.createdAt));
        return items.subList(0,Math.min(100,items.size()));
    }

    static Item state(WorkspaceClient session, String business, String operationId) throws Exception {
        String id = UUID.fromString(operationId).toString();
        JSONArray rows;
        try {
            rows = session.request(path(session, business, true) + "/" + id, null).getJSONArray("items");
        } catch (WorkspaceClient.Failure error) {
            if(error.status!=403 && error.status!=404) throw error;
            rows = session.request(path(session, business, false) + "/" + id, null).getJSONArray("items");
        }
        Item item = new Item(rows.getJSONObject(0));
        if (!id.equals(item.id)) throw new IllegalStateException("Operation mismatch");
        return item;
    }
}
