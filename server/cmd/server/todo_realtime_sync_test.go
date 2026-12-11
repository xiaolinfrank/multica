package main

import (
	"bytes"
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/google/uuid"
	"github.com/gorilla/websocket"
	"github.com/multica-ai/multica/server/internal/analytics"
	"github.com/multica-ai/multica/server/internal/auth"
	"github.com/multica-ai/multica/server/internal/events"
	"github.com/multica-ai/multica/server/internal/realtime"
	dbfx "github.com/multica-ai/multica/server/internal/testutil"
	db "github.com/multica-ai/multica/server/pkg/db/generated"
	"github.com/multica-ai/multica/server/pkg/protocol"
)

type todoWSFrame struct {
	Type    string `json:"type"`
	Payload struct {
		TodoID string `json:"todo_id"`
		Todo   *struct {
			ID              string   `json:"id"`
			WorkspaceID     string   `json:"workspace_id"`
			Code            string   `json:"code"`
			Number          int32    `json:"number"`
			Title           string   `json:"title"`
			Status          string   `json:"status"`
			Visibility      string   `json:"visibility"`
			AssigneeUserID  string   `json:"assignee_user_id"`
			AssigneeUserIDs []string `json:"assignee_user_ids"`
			Assignees       []struct {
				UserID      string  `json:"user_id"`
				CompletedAt *string `json:"completed_at"`
			} `json:"assignees"`
		} `json:"todo"`
	} `json:"payload"`
}

func dialTodoPATWebSocket(t *testing.T, server *httptest.Server, workspaceID, pat string) *websocket.Conn {
	t.Helper()
	wsURL := "ws" + strings.TrimPrefix(server.URL, "http") + "/ws?workspace_id=" + workspaceID + "&client_platform=star-runtime"
	conn, _, err := websocket.DefaultDialer.Dial(wsURL, nil)
	if err != nil {
		t.Fatalf("dial /ws: %v", err)
	}
	t.Cleanup(func() { conn.Close() })

	if err := conn.WriteJSON(map[string]any{
		"type":    "auth",
		"token":   pat,
		"payload": map[string]string{"token": pat},
	}); err != nil {
		t.Fatalf("send auth frame: %v", err)
	}
	conn.SetReadDeadline(time.Now().Add(3 * time.Second))
	_, ack, err := conn.ReadMessage()
	if err != nil || !strings.Contains(string(ack), `"auth_ack"`) {
		t.Fatalf("expected auth_ack, got %s (err=%v)", ack, err)
	}
	// Round-trip a ping/pong so the hub goroutine finishes registering workspace scopes.
	if err := conn.WriteJSON(map[string]string{"type": "ping"}); err != nil {
		t.Fatalf("send ping: %v", err)
	}
	wantRealtimeMembershipFrame(t, conn, "pong")
	conn.SetReadDeadline(time.Time{})
	return conn
}

func readTodoWSFrame(t *testing.T, conn *websocket.Conn, wantType, wantTodoID string) todoWSFrame {
	t.Helper()
	deadline := time.Now().Add(3 * time.Second)
	for {
		conn.SetReadDeadline(deadline)
		_, raw, err := conn.ReadMessage()
		if err != nil {
			t.Fatalf("waiting for %s (%s): %v", wantType, wantTodoID, err)
		}
		var frame todoWSFrame
		if err := json.Unmarshal(raw, &frame); err != nil {
			continue
		}
		if frame.Type != wantType {
			continue
		}
		if wantTodoID != "" && frame.Payload.TodoID != wantTodoID {
			continue
		}
		return frame
	}
}

func assertNoTodoWSFrame(t *testing.T, conn *websocket.Conn, forbiddenTodoID string) {
	t.Helper()
	if err := conn.WriteJSON(map[string]string{"type": "ping"}); err != nil {
		t.Fatalf("send barrier ping: %v", err)
	}
	deadline := time.Now().Add(2 * time.Second)
	for {
		conn.SetReadDeadline(deadline)
		_, raw, err := conn.ReadMessage()
		if err != nil {
			t.Fatalf("reading up to barrier pong: %v", err)
		}
		var frame todoWSFrame
		if err := json.Unmarshal(raw, &frame); err != nil {
			continue
		}
		if frame.Type == "pong" {
			return
		}
		if strings.HasPrefix(frame.Type, "todo:") && frame.Payload.TodoID == forbiddenTodoID {
			t.Fatalf("unexpectedly received %s for forbidden todo %s: %s", frame.Type, forbiddenTodoID, raw)
		}
	}
}

func todoPATRequest(t *testing.T, server *httptest.Server, method, path, workspaceID, pat string, body any) *http.Response {
	t.Helper()
	var bodyReader *bytes.Reader
	if body != nil {
		b, err := json.Marshal(body)
		if err != nil {
			t.Fatalf("marshal body: %v", err)
		}
		bodyReader = bytes.NewReader(b)
	} else {
		bodyReader = bytes.NewReader(nil)
	}
	req, err := http.NewRequest(method, server.URL+path, bodyReader)
	if err != nil {
		t.Fatalf("new request: %v", err)
	}
	req.Header.Set("Authorization", "Bearer "+pat)
	req.Header.Set("X-Workspace-ID", workspaceID)
	if body != nil {
		req.Header.Set("Content-Type", "application/json")
	}
	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatalf("%s %s: %v", method, path, err)
	}
	return resp
}

func TestTodoBidirectionalPATWebSocketSyncAndAssigneeVisibility(t *testing.T) {
	fx := dbfx.New(testPool, testWorkspaceID, testUserID)
	wsID := fx.Workspace(t, "Todo Sync WS", "todo-sync-"+uuid.NewString()[:8])
	t.Cleanup(func() {
		for _, table := range []string{"inbox_item", "todo_item_assignee", "todo_item", "todo_workspace_counter"} {
			_, _ = testPool.Exec(context.Background(), "DELETE FROM "+table+" WHERE workspace_id = $1", wsID)
		}
	})
	userA := fx.User(t, "Creator Alice", "todo-sync-alice-"+uuid.NewString()[:8]+"@example.test")
	userB := fx.User(t, "Assignee Bob", "todo-sync-bob-"+uuid.NewString()[:8]+"@example.test")
	fx.Member(t, wsID, userA, "owner")
	fx.Member(t, wsID, userB, "member")

	patA, err := auth.GeneratePATToken()
	if err != nil {
		t.Fatal(err)
	}
	patB, err := auth.GeneratePATToken()
	if err != nil {
		t.Fatal(err)
	}
	fx.Insert(t, "personal_access_token", dbfx.Cols{
		"user_id": userA, "name": "todo-sync-alice", "token_hash": auth.HashToken(patA), "token_prefix": patA[:12],
	})
	fx.Insert(t, "personal_access_token", dbfx.Cols{
		"user_id": userB, "name": "todo-sync-bob", "token_hash": auth.HashToken(patB), "token_prefix": patB[:12],
	})

	hub := realtime.NewHub()
	go hub.Run()
	bus := events.New()
	registerListeners(bus, hub, newPrivateProjectAudience(db.New(testPool)))
	router, _ := NewRouterWithOptions(testPool, hub, bus, analytics.NoopClient{}, nil, RouterOptions{})
	server := httptest.NewServer(router)
	t.Cleanup(server.Close)

	wsA := dialTodoPATWebSocket(t, server, wsID, patA)
	wsB := dialTodoPATWebSocket(t, server, wsID, patB)

	// 1. BayClaw -> Star: User A creates a todo assigned to User B.
	resp := todoPATRequest(t, server, http.MethodPost, "/api/todos", wsID, patA, map[string]any{
		"title":             "Follow up on clinical protocol",
		"assignee_user_ids": []string{userB},
	})
	if resp.StatusCode != http.StatusCreated {
		t.Fatalf("create assigned todo status = %d, want 201", resp.StatusCode)
	}
	var created struct {
		ID   string `json:"id"`
		Code string `json:"code"`
	}
	readJSON(t, resp, &created)

	frameB := readTodoWSFrame(t, wsB, protocol.EventTodoCreated, created.ID)
	if frameB.Payload.Todo == nil {
		t.Fatalf("todo:created missing todo payload")
	}
	if frameB.Payload.Todo.WorkspaceID != wsID || frameB.Payload.Todo.Visibility != "workspace" {
		t.Fatalf("unexpected todo metadata: ws=%s visibility=%s", frameB.Payload.Todo.WorkspaceID, frameB.Payload.Todo.Visibility)
	}
	if !slices.Equal(frameB.Payload.Todo.AssigneeUserIDs, []string{userB}) || frameB.Payload.Todo.AssigneeUserID != userB {
		t.Fatalf("assignee mismatch: ids=%v primary=%s want=%s", frameB.Payload.Todo.AssigneeUserIDs, frameB.Payload.Todo.AssigneeUserID, userB)
	}
	if len(frameB.Payload.Todo.Assignees) != 1 || frameB.Payload.Todo.Assignees[0].UserID != userB {
		t.Fatalf("assignees row mismatch: %+v", frameB.Payload.Todo.Assignees)
	}
	if frameB.Payload.Todo.Code == "" || frameB.Payload.Todo.Number <= 0 {
		t.Fatalf("expected TD-N code/number, got code=%q number=%d", frameB.Payload.Todo.Code, frameB.Payload.Todo.Number)
	}

	// Verify assignee visibility via both view=my and view=all (the query Star uses).
	for _, view := range []string{"my", "all"} {
		listResp := todoPATRequest(t, server, http.MethodGet, "/api/todos?view="+view+"&status=all&limit=200", wsID, patB, nil)
		if listResp.StatusCode != http.StatusOK {
			t.Fatalf("list todos view=%s status=%d", view, listResp.StatusCode)
		}
		var listed struct {
			Todos []struct {
				ID              string   `json:"id"`
				AssigneeUserIDs []string `json:"assignee_user_ids"`
			} `json:"todos"`
		}
		readJSON(t, listResp, &listed)
		found := false
		for _, item := range listed.Todos {
			if item.ID == created.ID && slices.Contains(item.AssigneeUserIDs, userB) {
				found = true
				break
			}
		}
		if !found {
			t.Fatalf("assignee did not see todo %s in view=%s", created.ID, view)
		}
	}

	// 2. Private todo stays isolated until User A assigns User B (auto-promoting visibility).
	privResp := todoPATRequest(t, server, http.MethodPost, "/api/todos", wsID, patA, map[string]any{
		"title":      "Private note before delegation",
		"visibility": "private",
	})
	if privResp.StatusCode != http.StatusCreated {
		t.Fatalf("create private todo status = %d, want 201", privResp.StatusCode)
	}
	var privTodo struct {
		ID string `json:"id"`
	}
	readJSON(t, privResp, &privTodo)
	readTodoWSFrame(t, wsA, protocol.EventTodoCreated, privTodo.ID)
	assertNoTodoWSFrame(t, wsB, privTodo.ID)

	patchResp := todoPATRequest(t, server, http.MethodPatch, "/api/todos/"+privTodo.ID, wsID, patA, map[string]any{
		"assignee_user_ids": []string{userA, userB},
	})
	if patchResp.StatusCode != http.StatusOK {
		t.Fatalf("assign collaborator to private todo status = %d, want 200", patchResp.StatusCode)
	}
	patchResp.Body.Close()

	promotedFrameB := readTodoWSFrame(t, wsB, protocol.EventTodoUpdated, privTodo.ID)
	if promotedFrameB.Payload.Todo == nil || promotedFrameB.Payload.Todo.Visibility != "workspace" {
		t.Fatalf("expected auto-promoted workspace todo for assignee, got %+v", promotedFrameB.Payload.Todo)
	}
	if !slices.Contains(promotedFrameB.Payload.Todo.AssigneeUserIDs, userB) {
		t.Fatalf("expected assignee %s in promoted todo: %v", userB, promotedFrameB.Payload.Todo.AssigneeUserIDs)
	}
	readTodoWSFrame(t, wsA, protocol.EventTodoUpdated, privTodo.ID)

	// 3. Star -> BayClaw: User B completes their own part on the multi-assignee todo.
	completeResp := todoPATRequest(t, server, http.MethodPost, "/api/todos/"+privTodo.ID+"/complete", wsID, patB, map[string]any{})
	if completeResp.StatusCode != http.StatusOK {
		t.Fatalf("complete todo status = %d, want 200", completeResp.StatusCode)
	}
	completeResp.Body.Close()

	completedFrameA := readTodoWSFrame(t, wsA, protocol.EventTodoUpdated, privTodo.ID)
	if completedFrameA.Payload.Todo == nil {
		t.Fatalf("expected todo payload on partial completion")
	}
	var bobDone bool
	for _, a := range completedFrameA.Payload.Todo.Assignees {
		if a.UserID == userB && a.CompletedAt != nil {
			bobDone = true
		}
	}
	if !bobDone {
		t.Fatalf("creator did not observe assignee completion in todo:updated: %+v", completedFrameA.Payload.Todo.Assignees)
	}

	// 4. Star -> BayClaw: User B creates a todo assigned to User A.
	reverseResp := todoPATRequest(t, server, http.MethodPost, "/api/todos", wsID, patB, map[string]any{
		"title":             "Review regulatory timeline",
		"assignee_user_ids": []string{userA},
	})
	if reverseResp.StatusCode != http.StatusCreated {
		t.Fatalf("reverse create todo status = %d, want 201", reverseResp.StatusCode)
	}
	var reverseTodo struct {
		ID string `json:"id"`
	}
	readJSON(t, reverseResp, &reverseTodo)
	reverseFrameA := readTodoWSFrame(t, wsA, protocol.EventTodoCreated, reverseTodo.ID)
	if reverseFrameA.Payload.Todo == nil || !slices.Equal(reverseFrameA.Payload.Todo.AssigneeUserIDs, []string{userA}) {
		t.Fatalf("creator did not receive reverse-assigned todo:created: %+v", reverseFrameA.Payload.Todo)
	}

	// 5. Reassigning a shared todo updates the new assignee via todo:updated.
	reassignResp := todoPATRequest(t, server, http.MethodPatch, "/api/todos/"+reverseTodo.ID, wsID, patA, map[string]any{
		"assignee_user_ids": []string{userB},
	})
	if reassignResp.StatusCode != http.StatusOK {
		t.Fatalf("reassign shared todo status = %d, want 200", reassignResp.StatusCode)
	}
	reassignResp.Body.Close()
	reassignFrameB := readTodoWSFrame(t, wsB, protocol.EventTodoUpdated, reverseTodo.ID)
	if reassignFrameB.Payload.Todo == nil || !slices.Equal(reassignFrameB.Payload.Todo.AssigneeUserIDs, []string{userB}) {
		t.Fatalf("assignee did not receive reassigned todo:updated: %+v", reassignFrameB.Payload.Todo)
	}
	readTodoWSFrame(t, wsA, protocol.EventTodoUpdated, reverseTodo.ID)

	// 6. Demoting a shared todo back to private emits a content-free todo:deleted
	// to other members and delivers the private todo:updated only to its creator.
	demoteResp := todoPATRequest(t, server, http.MethodPatch, "/api/todos/"+privTodo.ID, wsID, patA, map[string]any{
		"visibility":        "private",
		"assignee_user_ids": []string{userA},
	})
	if demoteResp.StatusCode != http.StatusOK {
		t.Fatalf("demote todo to private status = %d, want 200", demoteResp.StatusCode)
	}
	demoteResp.Body.Close()
	demoteDelB := readTodoWSFrame(t, wsB, protocol.EventTodoDeleted, privTodo.ID)
	if demoteDelB.Payload.Todo != nil {
		t.Fatalf("expected content-free todo:deleted on privacy demotion, got %+v", demoteDelB.Payload.Todo)
	}
	assertNoTodoWSFrame(t, wsB, privTodo.ID)
	demoteFrameA := readTodoWSFrame(t, wsA, protocol.EventTodoUpdated, privTodo.ID)
	if demoteFrameA.Payload.Todo == nil || demoteFrameA.Payload.Todo.Visibility != "private" {
		t.Fatalf("creator did not receive private todo:updated on demotion: %+v", demoteFrameA.Payload.Todo)
	}

	// 7. Deleting a shared todo broadcasts todo:deleted to the assignee immediately.
	delResp := todoPATRequest(t, server, http.MethodDelete, "/api/todos/"+created.ID, wsID, patA, nil)
	if delResp.StatusCode != http.StatusNoContent {
		t.Fatalf("delete todo status = %d, want 204", delResp.StatusCode)
	}
	delResp.Body.Close()
	delFrameB := readTodoWSFrame(t, wsB, protocol.EventTodoDeleted, created.ID)
	if delFrameB.Payload.TodoID != created.ID {
		t.Fatalf("todo:deleted id = %q, want %q", delFrameB.Payload.TodoID, created.ID)
	}
}
