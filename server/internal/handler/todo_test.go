package handler

import (
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"net/url"
	"slices"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/multica-ai/multica/server/internal/events"
	"github.com/multica-ai/multica/server/internal/testutil"
	"github.com/multica-ai/multica/server/pkg/protocol"
)

// resetTodos clears todo rows for the shared handler-test workspace between
// test cases so list counts and assertions stay isolated.
func resetTodos(t *testing.T) {
	t.Helper()
	clear := func() {
		_, _ = testPool.Exec(context.Background(), `DELETE FROM todo_item_assignee WHERE workspace_id = $1`, testWorkspaceID)
		_, _ = testPool.Exec(context.Background(), `DELETE FROM todo_item WHERE workspace_id = $1`, testWorkspaceID)
		_, _ = testPool.Exec(context.Background(), `DELETE FROM todo_workspace_counter WHERE workspace_id = $1`, testWorkspaceID)
	}
	clear()
	t.Cleanup(clear)
}

// ensureTodoTestCockpit returns the single cockpit row for testWorkspaceID,
// creating one if none exists yet. Package-level handler tests share
// testWorkspaceID and cockpit has a unique index on workspace_id, so inserting
// unconditionally fails whenever an earlier test already created a cockpit.
func ensureTodoTestCockpit(t *testing.T, title string) string {
	t.Helper()
	var cockpitID string
	err := testPool.QueryRow(context.Background(), `
		INSERT INTO cockpit (workspace_id, title)
		VALUES ($1, $2)
		ON CONFLICT (workspace_id) DO UPDATE SET workspace_id = cockpit.workspace_id
		RETURNING id
	`, testWorkspaceID, title).Scan(&cockpitID)
	if err != nil {
		t.Fatalf("ensure test cockpit: %v", err)
	}
	return cockpitID
}

func decodeBody[T any](t *testing.T, rec *httptest.ResponseRecorder) T {
	t.Helper()
	var out T
	if err := json.Unmarshal(rec.Body.Bytes(), &out); err != nil {
		t.Fatalf("decode response %d: %v body=%s", rec.Code, err, rec.Body.String())
	}
	return out
}

func doCreateTodo(t *testing.T, body map[string]any, headers map[string]string) (int, TodoItemResponse) {
	t.Helper()
	req := newRequest(http.MethodPost, "/api/todos", body)
	for key, value := range headers {
		req.Header.Set(key, value)
	}
	rec := httptest.NewRecorder()
	testHandler.CreateTodo(rec, req)
	if rec.Code != http.StatusCreated {
		t.Fatalf("create todo: status %d body=%s", rec.Code, rec.Body.String())
	}
	return rec.Code, decodeBody[TodoItemResponse](t, rec)
}

func doCompleteTodo(t *testing.T, id string, headers map[string]string) *httptest.ResponseRecorder {
	t.Helper()
	req := withURLParam(newRequest(http.MethodPost, "/api/todos/"+id+"/complete", nil), "id", id)
	for key, value := range headers {
		req.Header.Set(key, value)
	}
	rec := httptest.NewRecorder()
	testHandler.CompleteTodo(rec, req)
	return rec
}

var todoUserSeq int64

func newTodoMember(t *testing.T, role string) string {
	t.Helper()
	seq := atomic.AddInt64(&todoUserSeq, 1)
	name := fmt.Sprintf("todo-%d", seq)
	userID := dbfx.User(t, name, name+"@multica.ai")
	dbfx.Member(t, testWorkspaceID, userID, role)
	return userID
}

func TestTodoCRUDAndListFilters(t *testing.T) {
	resetTodos(t)
	memberID := newTodoMember(t, "member")

	_, mine := doCreateTodo(t, map[string]any{
		"title": "Ship the CRO comparison", "priority": "high", "due_date": "2026-12-01",
	}, nil)
	if mine.AssigneeUserID != testUserID || mine.CreatorType != "member" || mine.CreatorID != testUserID {
		t.Fatalf("defaults = %+v", mine)
	}

	request := newRequest(http.MethodPost, "/api/todos", map[string]any{
		"title": "Review the numbers", "assignee_user_id": memberID,
	})
	rec := httptest.NewRecorder()
	testHandler.CreateTodo(rec, request)
	if rec.Code != http.StatusCreated {
		t.Fatalf("create assigned todo: %d %s", rec.Code, rec.Body.String())
	}
	assigned := decodeBody[TodoItemResponse](t, rec)

	list := func(query string) ListTodosResponse {
		req := newRequest(http.MethodGet, "/api/todos?"+query, nil)
		rec := httptest.NewRecorder()
		testHandler.ListTodos(rec, req)
		if rec.Code != http.StatusOK {
			t.Fatalf("list %s: %d %s", query, rec.Code, rec.Body.String())
		}
		return decodeBody[ListTodosResponse](t, rec)
	}

	if got := list("view=my"); len(got.Todos) != 1 || got.Todos[0].ID != mine.ID {
		t.Fatalf("view=my = %+v", got.Todos)
	}
	if got := list("view=assigned_by_me"); len(got.Todos) != 1 || got.Todos[0].ID != assigned.ID {
		t.Fatalf("view=assigned_by_me = %+v", got.Todos)
	}
	if got := list("assignee_user_id=" + memberID); len(got.Todos) != 1 || got.Todos[0].ID != assigned.ID {
		t.Fatalf("assignee filter = %+v", got.Todos)
	}
	if got := list("q=CRO"); len(got.Todos) != 1 || got.Todos[0].ID != mine.ID {
		t.Fatalf("q filter = %+v", got.Todos)
	}
	if got := list("status=done"); len(got.Todos) != 0 {
		t.Fatalf("status=done = %+v", got.Todos)
	}
	bogusReq := newRequest(http.MethodGet, "/api/todos?view=bogus", nil)
	bogusRec := httptest.NewRecorder()
	testHandler.ListTodos(bogusRec, bogusReq)
	if bogusRec.Code != http.StatusBadRequest {
		t.Fatalf("bogus view = %d, want 400", bogusRec.Code)
	}

	// Agent view never includes another member's rows as "mine".
	if got := list("view=my"); got.Counts.MyOpen != 1 {
		t.Fatalf("summary my_open = %d, want 1", got.Counts.MyOpen)
	}

	// Update fields, revision guard, then reorder and delete.
	patch := map[string]any{"title": "Review the final numbers", "priority": "urgent", "clear_due_date": true}
	req := withURLParam(newRequest(http.MethodPatch, "/api/todos/"+assigned.ID, patch), "id", assigned.ID)
	rec = httptest.NewRecorder()
	testHandler.UpdateTodo(rec, req)
	if rec.Code != http.StatusOK {
		t.Fatalf("update: %d %s", rec.Code, rec.Body.String())
	}
	updated := decodeBody[TodoItemResponse](t, rec)
	if updated.Title != "Review the final numbers" || updated.Priority != "urgent" || updated.DueDate != nil {
		t.Fatalf("updated = %+v", updated)
	}

	stale := map[string]any{"title": "stale write", "expected_revision": updated.Revision - 1}
	req = withURLParam(newRequest(http.MethodPatch, "/api/todos/"+assigned.ID, stale), "id", assigned.ID)
	rec = httptest.NewRecorder()
	testHandler.UpdateTodo(rec, req)
	if rec.Code != http.StatusConflict {
		t.Fatalf("stale revision = %d, want 409", rec.Code)
	}

	reorder := map[string]any{"items": []map[string]any{{"id": assigned.ID, "position": 5.5}}}
	req = newRequest(http.MethodPost, "/api/todos/reorder", reorder)
	rec = httptest.NewRecorder()
	testHandler.ReorderTodos(rec, req)
	if rec.Code != http.StatusOK {
		t.Fatalf("reorder: %d %s", rec.Code, rec.Body.String())
	}

	req = withURLParam(newRequest(http.MethodDelete, "/api/todos/"+assigned.ID, nil), "id", assigned.ID)
	rec = httptest.NewRecorder()
	testHandler.DeleteTodo(rec, req)
	if rec.Code != http.StatusNoContent {
		t.Fatalf("delete: %d %s", rec.Code, rec.Body.String())
	}
	if got := list("view=all"); len(got.Todos) != 1 {
		t.Fatalf("soft-deleted todo still listed: %+v", got.Todos)
	}
}

func TestTodoPrivateVisibility(t *testing.T) {
	resetTodos(t)
	otherID := newTodoMember(t, "member")

	_, private := doCreateTodo(t, map[string]any{
		"title": "My private reminder", "visibility": "private",
	}, nil)
	if private.Visibility != "private" {
		t.Fatalf("visibility = %q", private.Visibility)
	}

	// Assigning a private todo to someone else is rejected.
	req := newRequest(http.MethodPost, "/api/todos", map[string]any{
		"title": "not mine", "visibility": "private", "assignee_user_id": otherID,
	})
	rec := httptest.NewRecorder()
	testHandler.CreateTodo(rec, req)
	if rec.Code != http.StatusBadRequest {
		t.Fatalf("private assigned elsewhere = %d, want 400", rec.Code)
	}

	// A different member cannot read it and does not see it in list/summary.
	getReq := withURLParam(newRequest(http.MethodGet, "/api/todos/"+private.ID, nil), "id", private.ID)
	getReq.Header.Set("X-User-ID", otherID)
	rec = httptest.NewRecorder()
	testHandler.GetTodo(rec, getReq)
	if rec.Code != http.StatusNotFound {
		t.Fatalf("other member read private todo = %d, want 404", rec.Code)
	}

	listReq := newRequest(http.MethodGet, "/api/todos?view=all", nil)
	listReq.Header.Set("X-User-ID", otherID)
	rec = httptest.NewRecorder()
	testHandler.ListTodos(rec, listReq)
	got := decodeBody[ListTodosResponse](t, rec)
	if len(got.Todos) != 0 || got.Counts.WorkspaceOpen != 0 {
		t.Fatalf("other member saw private todo: %+v", got)
	}

	// Explicitly keeping a reassigned todo private is rejected.
	patch := map[string]any{"assignee_user_id": otherID, "visibility": "private"}
	req = withURLParam(newRequest(http.MethodPatch, "/api/todos/"+private.ID, patch), "id", private.ID)
	rec = httptest.NewRecorder()
	testHandler.UpdateTodo(rec, req)
	if rec.Code != http.StatusBadRequest {
		t.Fatalf("reassign private todo = %d, want 400", rec.Code)
	}

	// An agent cannot create one.
	agentID, taskID := newTodoAgent(t)
	req = newRequest(http.MethodPost, "/api/todos", map[string]any{
		"title": "agent private", "visibility": "private", "assignee_user_id": otherID,
	})
	req.Header.Set("X-Agent-ID", agentID)
	req.Header.Set("X-Task-ID", taskID)
	rec = httptest.NewRecorder()
	testHandler.CreateTodo(rec, req)
	if rec.Code != http.StatusBadRequest {
		t.Fatalf("agent private todo = %d, want 400", rec.Code)
	}
}

func newTodoAgent(t *testing.T) (string, string) {
	t.Helper()
	runtimeID := handlerTestRuntimeID(t)
	seq := atomic.AddInt64(&todoUserSeq, 1)
	agentID := dbfx.Agent(t, fmt.Sprintf("Todo Test Agent %d", seq), runtimeID)
	// A completed run is enough for resolveActor; active statuses require a
	// runtime-bound claim.
	taskID := dbfx.Task(t, agentID, testutil.Cols{"status": "completed", "completed_at": testutil.Raw("now()")})
	return agentID, taskID
}

func TestTodoAgentFlow(t *testing.T) {
	resetTodos(t)
	assigneeID := newTodoMember(t, "member")
	agentID, taskID := newTodoAgent(t)
	headers := map[string]string{"X-Agent-ID": agentID, "X-Task-ID": taskID}

	body := map[string]any{
		"title": "Confirm the CRO quote ceiling", "assignee_user_id": assigneeID,
		"idempotency_key": "todo-agent-retry-1",
	}
	_, created := doCreateTodo(t, body, headers)
	if created.CreatorType != "agent" || created.CreatorID != agentID || created.SourceTaskID == nil || *created.SourceTaskID != taskID {
		t.Fatalf("agent attribution = %+v", created)
	}
	if created.SourceType != "agent_cli" {
		t.Fatalf("source_type = %q, want agent_cli", created.SourceType)
	}

	// Same idempotency key: 200 with the original row, no duplicate.
	req := newRequest(http.MethodPost, "/api/todos", body)
	req.Header.Set("X-Agent-ID", agentID)
	req.Header.Set("X-Task-ID", taskID)
	rec := httptest.NewRecorder()
	testHandler.CreateTodo(rec, req)
	if rec.Code != http.StatusOK {
		t.Fatalf("idempotent retry = %d %s", rec.Code, rec.Body.String())
	}
	if retried := decodeBody[TodoItemResponse](t, rec); retried.ID != created.ID {
		t.Fatalf("retry created another row: %s vs %s", retried.ID, created.ID)
	}
	var count int
	if err := testPool.QueryRow(context.Background(),
		`SELECT count(*) FROM todo_item WHERE workspace_id = $1 AND idempotency_key = $2 AND deleted_at IS NULL`,
		testWorkspaceID, "todo-agent-retry-1").Scan(&count); err != nil {
		t.Fatal(err)
	}
	if count != 1 {
		t.Fatalf("rows with idempotency key = %d, want 1", count)
	}

	if rec := doCompleteTodo(t, created.ID, headers); rec.Code != http.StatusForbidden {
		t.Fatalf("agent complete = %d, want 403", rec.Code)
	}
	reopenReq := withURLParam(newRequest(http.MethodPost, "/api/todos/"+created.ID+"/reopen", nil), "id", created.ID)
	reopenReq.Header.Set("X-Agent-ID", agentID)
	reopenReq.Header.Set("X-Task-ID", taskID)
	rec = httptest.NewRecorder()
	testHandler.ReopenTodo(rec, reopenReq)
	if rec.Code != http.StatusForbidden {
		t.Fatalf("agent reopen = %d, want 403", rec.Code)
	}

	// The human assignee can complete it.
	completeReq := withURLParam(newRequest(http.MethodPost, "/api/todos/"+created.ID+"/complete", nil), "id", created.ID)
	completeReq.Header.Set("X-User-ID", assigneeID)
	rec = httptest.NewRecorder()
	testHandler.CompleteTodo(rec, completeReq)
	if rec.Code != http.StatusOK {
		t.Fatalf("assignee complete = %d %s", rec.Code, rec.Body.String())
	}
	done := decodeBody[TodoItemResponse](t, rec)
	if done.Status != "done" || done.CompletedByID == nil || *done.CompletedByID != assigneeID {
		t.Fatalf("completed row = %+v", done)
	}
	// An agent creator is not notified.
	if err := testPool.QueryRow(context.Background(),
		`SELECT count(*) FROM inbox_item WHERE workspace_id = $1 AND type = 'todo_completed'`,
		testWorkspaceID).Scan(&count); err != nil {
		t.Fatal(err)
	}
	if count != 0 {
		t.Fatalf("todo_completed rows for agent-created todo = %d, want 0", count)
	}
}

func TestTodoCompleteNotifiesHumanCreator(t *testing.T) {
	resetTodos(t)
	creatorID := newTodoMember(t, "member")
	assigneeID := newTodoMember(t, "member")
	_, todo := doCreateTodo(t, map[string]any{
		"title": "Send the deck", "assignee_user_id": assigneeID,
	}, map[string]string{"X-User-ID": creatorID})

	rec := doCompleteTodo(t, todo.ID, map[string]string{"X-User-ID": assigneeID})
	if rec.Code != http.StatusOK {
		t.Fatalf("complete = %d %s", rec.Code, rec.Body.String())
	}
	var count int
	if err := testPool.QueryRow(context.Background(),
		`SELECT count(*) FROM inbox_item WHERE workspace_id = $1 AND type = 'todo_completed' AND recipient_id = $2`,
		testWorkspaceID, creatorID).Scan(&count); err != nil {
		t.Fatal(err)
	}
	if count != 1 {
		t.Fatalf("todo_completed notifications = %d, want 1", count)
	}
}

func TestTodoPrivateProjectIsolation(t *testing.T) {
	resetTodos(t)
	projectID := dbfx.Project(t, "Secret CRO project", testutil.Cols{"visibility": "private"})
	dbfx.Exec(t, `INSERT INTO project_member (workspace_id, project_id, user_id, added_by) VALUES ($1, $2, $3, $4)`,
		testWorkspaceID, projectID, testUserID, testUserID)
	t.Cleanup(func() {
		_, _ = testPool.Exec(context.Background(), `DELETE FROM project_member WHERE project_id = $1`, projectID)
	})
	issueID := dbfx.Issue(t, "Secret issue", testutil.Cols{"project_id": projectID})

	adminID := newTodoMember(t, "admin")
	nonMemberID := newTodoMember(t, "member")

	req := newRequest(http.MethodPost, "/api/todos", map[string]any{
		"title": "Secret todo", "linked_issue_id": issueID, "assignee_user_id": testUserID,
	})
	rec := httptest.NewRecorder()
	testHandler.CreateTodo(rec, req)
	if rec.Code != http.StatusCreated {
		t.Fatalf("create private-project todo: %d %s", rec.Code, rec.Body.String())
	}
	todo := decodeBody[TodoItemResponse](t, rec)
	if todo.EffectiveProjectID == nil || *todo.EffectiveProjectID != projectID {
		t.Fatalf("effective_project_id = %v, want %s", todo.EffectiveProjectID, projectID)
	}

	// A workspace admin outside the project cannot see it.
	req = withURLParam(newRequest(http.MethodGet, "/api/todos/"+todo.ID, nil), "id", todo.ID)
	req.Header.Set("X-User-ID", adminID)
	rec = httptest.NewRecorder()
	testHandler.GetTodo(rec, req)
	if rec.Code != http.StatusNotFound {
		t.Fatalf("admin read private-project todo = %d, want 404", rec.Code)
	}
	req = newRequest(http.MethodGet, "/api/todos?view=all", nil)
	req.Header.Set("X-User-ID", adminID)
	rec = httptest.NewRecorder()
	testHandler.ListTodos(rec, req)
	if got := decodeBody[ListTodosResponse](t, rec); len(got.Todos) != 0 {
		t.Fatalf("admin saw private-project todo: %+v", got.Todos)
	}

	// The todo cannot be assigned to someone outside the project.
	patch := map[string]any{"assignee_user_id": nonMemberID}
	req = withURLParam(newRequest(http.MethodPatch, "/api/todos/"+todo.ID, patch), "id", todo.ID)
	rec = httptest.NewRecorder()
	testHandler.UpdateTodo(rec, req)
	if rec.Code != http.StatusBadRequest {
		t.Fatalf("assign outside project = %d, want 400", rec.Code)
	}
}

func TestTodoLinkedIssueIdentifierAndCommentMentions(t *testing.T) {
	resetTodos(t)
	setWorkspaceIssuePrefixForTest(t, "HAN")
	issueID := dbfx.Issue(t, "CRO selection review")

	memberID := newTodoMember(t, "member")
	secondID := newTodoMember(t, "member")
	agentID, taskID := newTodoAgent(t)
	agentHeaders := map[string]string{"X-Agent-ID": agentID, "X-Task-ID": taskID}

	issue, err := testHandler.Queries.GetIssue(context.Background(), parseUUID(issueID))
	if err != nil {
		t.Fatal(err)
	}
	identifier := "HAN-" + fmt.Sprint(issue.Number)

	// GET accepts the human identifier.
	req := newRequest(http.MethodGet, "/api/todos?linked_issue_id="+identifier, nil)
	rec := httptest.NewRecorder()
	testHandler.ListTodos(rec, req)
	if rec.Code != http.StatusOK {
		t.Fatalf("list by identifier = %d %s", rec.Code, rec.Body.String())
	}

	postComment := func(content string, extra map[string]any, headers map[string]string) CommentResponse {
		t.Helper()
		body := map[string]any{"content": content}
		for k, v := range extra {
			body[k] = v
		}
		req := withURLParam(newRequest(http.MethodPost, "/api/issues/"+issueID+"/comments", body), "id", issueID)
		for key, value := range headers {
			req.Header.Set(key, value)
		}
		rec := httptest.NewRecorder()
		testHandler.CreateComment(rec, req)
		if rec.Code != http.StatusCreated {
			t.Fatalf("create comment: %d %s", rec.Code, rec.Body.String())
		}
		return decodeBody[CommentResponse](t, rec)
	}

	content := fmt.Sprintf("[@Alice](mention://member/%s) 请确认 CRO 报价上限", memberID)
	comment := postComment(content, nil, nil)
	if len(comment.CreatedTodos) != 1 {
		t.Fatalf("created_todos = %+v", comment.CreatedTodos)
	}
	todo := comment.CreatedTodos[0]
	if todo.AssigneeUserID != memberID || todo.SourceCommentID == nil || *todo.SourceCommentID != comment.ID ||
		todo.LinkedIssueID == nil || *todo.LinkedIssueID != issueID || todo.SourceType != "comment_mention" {
		t.Fatalf("comment todo = %+v", todo)
	}
	if strings.Contains(todo.Title, "](mention://") || !strings.Contains(todo.Title, "请确认") {
		t.Fatalf("todo title = %q", todo.Title)
	}

	// Editing appends the new mention to the existing comment_mention todo, never duplicating the first.
	edited := fmt.Sprintf("[@Alice](mention://member/%s) and [@Bob](mention://member/%s) please confirm", memberID, secondID)
	req = withURLParam(newRequest(http.MethodPut, "/api/comments/"+comment.ID, map[string]any{"content": edited}), "commentId", comment.ID)
	rec = httptest.NewRecorder()
	testHandler.UpdateComment(rec, req)
	if rec.Code != http.StatusOK {
		t.Fatalf("update comment: %d %s", rec.Code, rec.Body.String())
	}
	updateResp := decodeBody[CommentResponse](t, rec)
	if len(updateResp.CreatedTodos) != 1 || updateResp.CreatedTodos[0].ID != todo.ID ||
		updateResp.CreatedTodos[0].AssigneeUserID != memberID ||
		len(updateResp.CreatedTodos[0].AssigneeUserIDs) != 2 ||
		updateResp.CreatedTodos[0].AssigneeUserIDs[0] != memberID ||
		updateResp.CreatedTodos[0].AssigneeUserIDs[1] != secondID {
		t.Fatalf("edit created todos = %+v", updateResp.CreatedTodos)
	}

	// @all never creates todos.
	allComment := postComment("hey [@all](mention://all/all) stand up", map[string]any{}, nil)
	if len(allComment.CreatedTodos) != 0 {
		t.Fatalf("@all created todos: %+v", allComment.CreatedTodos)
	}

	// Suppression prevents creation.
	suppressed := postComment(fmt.Sprintf("[@Alice](mention://member/%s) look", memberID),
		map[string]any{"suppress_todo_member_ids": []string{memberID}}, nil)
	if len(suppressed.CreatedTodos) != 0 {
		t.Fatalf("suppressed mention created a todo")
	}

	// An agent mention creates nothing unless create_todos is set.
	agentComment := fmt.Sprintf("[@Alice](mention://member/%s) please answer", memberID)
	created := postComment(agentComment, map[string]any{}, agentHeaders)
	if len(created.CreatedTodos) != 0 {
		t.Fatalf("agent mention created a todo by default")
	}
	created = postComment(agentComment+" explicitly", map[string]any{"create_todos": true}, agentHeaders)
	if len(created.CreatedTodos) != 1 {
		t.Fatalf("agent create_todos created %d todos", len(created.CreatedTodos))
	}
	if created.CreatedTodos[0].CreatorType != "agent" || created.CreatedTodos[0].CreatorID != agentID {
		t.Fatalf("agent todo creator = %+v", created.CreatedTodos[0])
	}
}

func TestTodoPromoteIsIdempotent(t *testing.T) {
	resetTodos(t)
	_, todo := doCreateTodo(t, map[string]any{
		"title": "Promote me to an issue", "notes": "Body from the todo",
	}, nil)

	req := withURLParam(newRequest(http.MethodPost, "/api/todos/"+todo.ID+"/promote", map[string]any{}), "id", todo.ID)
	rec := httptest.NewRecorder()
	testHandler.PromoteTodo(rec, req)
	if rec.Code != http.StatusOK {
		t.Fatalf("promote: %d %s", rec.Code, rec.Body.String())
	}
	var first struct {
		Todo  TodoItemResponse `json:"todo"`
		Issue IssueResponse    `json:"issue"`
	}
	if err := json.Unmarshal(rec.Body.Bytes(), &first); err != nil {
		t.Fatal(err)
	}
	if first.Todo.PromotedIssueID == nil || *first.Todo.PromotedIssueID != first.Issue.ID {
		t.Fatalf("promoted issue not linked: %+v", first.Todo)
	}
	if first.Issue.Title != todo.Title || first.Issue.Identifier == "" {
		t.Fatalf("issue = %+v", first.Issue)
	}

	// Second call returns the same issue and creates no second one.
	req = withURLParam(newRequest(http.MethodPost, "/api/todos/"+todo.ID+"/promote", map[string]any{}), "id", todo.ID)
	rec = httptest.NewRecorder()
	testHandler.PromoteTodo(rec, req)
	if rec.Code != http.StatusOK {
		t.Fatalf("second promote: %d %s", rec.Code, rec.Body.String())
	}
	var second struct {
		Issue IssueResponse `json:"issue"`
	}
	if err := json.Unmarshal(rec.Body.Bytes(), &second); err != nil {
		t.Fatal(err)
	}
	if second.Issue.ID != first.Issue.ID {
		t.Fatalf("second promote created another issue: %s vs %s", second.Issue.ID, first.Issue.ID)
	}
}

func TestTodoPromoteAcceptsCockpitWorkItemCode(t *testing.T) {
	resetTodos(t)
	f := newTodoOwnershipFixture(t, "PROMOTE")
	_, todo := doCreateTodo(t, map[string]any{"title": "Promote a cockpit work item"}, nil)

	// A cockpit code (not a UUID) files the issue on the resolved work item and
	// fills its module and project without an explicit --project/--module.
	req := withURLParam(newRequest(http.MethodPost, "/api/todos/"+todo.ID+"/promote", map[string]any{
		"work_item_id": "PROMOTE-01.01.01",
	}), "id", todo.ID)
	rec := httptest.NewRecorder()
	testHandler.PromoteTodo(rec, req)
	if rec.Code != http.StatusOK {
		t.Fatalf("promote by cockpit code: %d %s", rec.Code, rec.Body.String())
	}
	var out struct {
		Todo  TodoItemResponse `json:"todo"`
		Issue IssueResponse    `json:"issue"`
	}
	if err := json.Unmarshal(rec.Body.Bytes(), &out); err != nil {
		t.Fatal(err)
	}
	value := func(p *string) string {
		if p == nil {
			return ""
		}
		return *p
	}
	if got := [3]string{value(out.Issue.ProjectID), value(out.Issue.ModuleID), value(out.Issue.WorkItemID)}; got != [3]string{f.projectID, f.moduleID, f.l3ID} {
		t.Fatalf("promoted issue scope = %v, want project/module/work item of the cockpit code", got)
	}
	if out.Todo.PromotedIssueID == nil || *out.Todo.PromotedIssueID != out.Issue.ID {
		t.Fatalf("promoted issue not linked: %+v", out.Todo)
	}

	// A code that resolves to another project is rejected, not silently moved.
	otherProject := dbfx.Project(t, "other promote project", testutil.Cols{"workspace_id": testWorkspaceID})
	secondTodo := doCreateTodoOnly(t, "conflicting promote work item")
	conflictReq := withURLParam(newRequest(http.MethodPost, "/api/todos/"+secondTodo+"/promote", map[string]any{
		"work_item_id": "PROMOTE-01.01.01",
		"project_id":   otherProject,
	}), "id", secondTodo)
	conflictRec := httptest.NewRecorder()
	testHandler.PromoteTodo(conflictRec, conflictReq)
	if conflictRec.Code != http.StatusBadRequest {
		t.Fatalf("conflicting project = %d, want 400 body=%s", conflictRec.Code, conflictRec.Body.String())
	}
}

func doCreateTodoOnly(t *testing.T, title string) string {
	t.Helper()
	_, todo := doCreateTodo(t, map[string]any{"title": title}, nil)
	return todo.ID
}

func TestTodoRealtimeScoping(t *testing.T) {
	resetTodos(t)
	seen := make(chan events.Event, 16)
	testHandler.Bus.Subscribe(protocol.EventTodoCreated, func(e events.Event) {
		select {
		case seen <- e:
		default:
		}
	})

	if _, private := doCreateTodo(t, map[string]any{"title": "private ws event", "visibility": "private"}, nil); private.ID == "" {
		t.Fatal("private todo id empty")
	}
	if event := <-seen; event.MemberPrivateUserID != testUserID {
		t.Fatalf("private todo event MemberPrivateUserID = %q, want creator", event.MemberPrivateUserID)
	}
	_, workspace := doCreateTodo(t, map[string]any{"title": "workspace ws event"}, nil)
	event := <-seen
	if event.MemberPrivateUserID != "" {
		t.Fatalf("workspace todo event scoped to %q", event.MemberPrivateUserID)
	}
	payload, _ := event.Payload.(map[string]any)
	todo, _ := payload["todo"].(TodoItemResponse)
	if todo.ID != workspace.ID {
		t.Fatalf("workspace event payload todo = %v", payload["todo"])
	}
}

func TestTodoAssigneeMeAndPromoteInheritsPriority(t *testing.T) {
	resetTodos(t)
	code, created := doCreateTodo(t, map[string]any{
		"title":            "Self assigned via me",
		"assignee_user_id": "me",
		"priority":         "high",
	}, nil)
	if code != http.StatusCreated {
		t.Fatalf("create with assignee=me: status %d", code)
	}
	if created.AssigneeUserID != testUserID {
		t.Fatalf("assignee_user_id = %q, want %q", created.AssigneeUserID, testUserID)
	}

	req := withURLParam(newRequest(http.MethodPost, "/api/todos/"+created.ID+"/promote", map[string]any{}), "id", created.ID)
	rec := httptest.NewRecorder()
	testHandler.PromoteTodo(rec, req)
	if rec.Code != http.StatusOK {
		t.Fatalf("promote: %d %s", rec.Code, rec.Body.String())
	}
	var out struct {
		Issue IssueResponse `json:"issue"`
	}
	if err := json.Unmarshal(rec.Body.Bytes(), &out); err != nil {
		t.Fatal(err)
	}
	if out.Issue.Priority != "high" {
		t.Fatalf("promoted issue priority = %q, want high", out.Issue.Priority)
	}
}

func TestTodoModuleWorkItemAndCockpitNodeLinks(t *testing.T) {
	resetTodos(t)
	ctx := context.Background()

	// Create a public project + module and a 4-level cockpit tree (L1 -> L2 -> L3 work item -> L4).
	projectID := dbfx.Project(t, "Clinical Platform", testutil.Cols{"workspace_id": testWorkspaceID})
	moduleID := dbfx.Module(t, projectID, "Phase 1 Protocol", testutil.Cols{"workspace_id": testWorkspaceID})

	cockpitID := ensureTodoTestCockpit(t, "Test Todo Cockpit")

	l1ID := dbfx.Insert(t, "cockpit_node", testutil.Cols{
		"workspace_id": testWorkspaceID, "cockpit_id": cockpitID,
		"code": "TD-01", "name": "R&D Program", "project_id": projectID,
	})
	l2ID := dbfx.Insert(t, "cockpit_node", testutil.Cols{
		"workspace_id": testWorkspaceID, "cockpit_id": cockpitID, "parent_id": l1ID,
		"code": "TD-01.01", "name": "Clinical Track", "project_id": projectID, "module_id": moduleID,
	})
	l3ID := dbfx.Insert(t, "cockpit_node", testutil.Cols{
		"workspace_id": testWorkspaceID, "cockpit_id": cockpitID, "parent_id": l2ID,
		"code": "TD-01.01.01", "name": "Protocol Drafting",
	})
	l4ID := dbfx.Insert(t, "cockpit_node", testutil.Cols{
		"workspace_id": testWorkspaceID, "cockpit_id": cockpitID, "parent_id": l3ID,
		"code": "TD-01.01.01.01", "name": "Ethics Sub-review",
	})
	t.Cleanup(func() {
		_, _ = testPool.Exec(ctx, `DELETE FROM cockpit_node WHERE id = ANY($1::uuid[])`, []string{l4ID, l3ID, l2ID, l1ID})
	})

	// 1. Create todo linked to L4 cockpit node by code + module by UUID.
	_, created := doCreateTodo(t, map[string]any{
		"title":                  "Confirm ethics checklist",
		"module_id":              moduleID,
		"linked_work_item_id":    "TD-01.01.01",
		"linked_cockpit_node_id": "TD-01.01.01.01",
	}, nil)
	if created.ProjectID == nil || *created.ProjectID != projectID {
		t.Fatalf("auto-derived project_id = %v, want %s", created.ProjectID, projectID)
	}
	if created.ModuleID == nil || *created.ModuleID != moduleID || created.ModuleTitle == nil || *created.ModuleTitle != "Phase 1 Protocol" {
		t.Fatalf("module fields = %+v", created)
	}
	if created.LinkedWorkItemID == nil || *created.LinkedWorkItemID != l3ID ||
		created.LinkedWorkItemCode == nil || *created.LinkedWorkItemCode != "TD-01.01.01" ||
		created.LinkedWorkItemName == nil || *created.LinkedWorkItemName != "Protocol Drafting" {
		t.Fatalf("work item fields = %+v", created)
	}
	if created.LinkedCockpitNodeID == nil || *created.LinkedCockpitNodeID != l4ID ||
		created.LinkedCockpitNodeCode == nil || *created.LinkedCockpitNodeCode != "TD-01.01.01.01" ||
		created.LinkedCockpitNodeName == nil || *created.LinkedCockpitNodeName != "Ethics Sub-review" ||
		created.LinkedCockpitNodeLevel == nil || *created.LinkedCockpitNodeLevel != 4 {
		t.Fatalf("cockpit node fields = %+v", created)
	}

	// 2. List filters by module_id, linked_work_item_id (code), and linked_cockpit_node_id (code).
	for _, query := range []string{
		"module_id=" + moduleID,
		"linked_work_item_id=TD-01.01.01",
		"linked_cockpit_node_id=TD-01.01.01.01",
	} {
		req := newRequest(http.MethodGet, "/api/todos?"+query, nil)
		rec := httptest.NewRecorder()
		testHandler.ListTodos(rec, req)
		if rec.Code != http.StatusOK {
			t.Fatalf("list %s: %d %s", query, rec.Code, rec.Body.String())
		}
		got := decodeBody[ListTodosResponse](t, rec)
		if len(got.Todos) != 1 || got.Todos[0].ID != created.ID {
			t.Fatalf("list %s = %+v", query, got.Todos)
		}
	}

	// 3. Update cockpit node to L1 and clear work item; verify level=1 and work item cleared.
	updReq := withURLParam(newRequest(http.MethodPatch, "/api/todos/"+created.ID, map[string]any{
		"linked_cockpit_node_id":    l1ID,
		"clear_linked_work_item_id": true,
	}), "id", created.ID)
	updRec := httptest.NewRecorder()
	testHandler.UpdateTodo(updRec, updReq)
	if updRec.Code != http.StatusOK {
		t.Fatalf("update todo: %d %s", updRec.Code, updRec.Body.String())
	}
	updated := decodeBody[TodoItemResponse](t, updRec)
	if updated.LinkedCockpitNodeID == nil || *updated.LinkedCockpitNodeID != l1ID ||
		updated.LinkedCockpitNodeLevel == nil || *updated.LinkedCockpitNodeLevel != 1 {
		t.Fatalf("updated L1 node = %+v", updated)
	}
	if updated.LinkedWorkItemID != nil {
		t.Fatalf("expected linked_work_item_id cleared, got %v", *updated.LinkedWorkItemID)
	}

	// 4. Private-project isolation through an ancestor cockpit node: an outsider
	//    cannot see or be assigned a todo linked to a node under a private project.
	outsiderID := newTodoMember(t, "member")
	privProject := dbfx.Project(t, "Secret Pipeline", testutil.Cols{
		"workspace_id": testWorkspaceID,
		"visibility":   "private",
	})
	dbfx.Exec(t, `INSERT INTO project_member (workspace_id, project_id, user_id, added_by) VALUES ($1, $2, $3, $4)`,
		testWorkspaceID, privProject, testUserID, testUserID)
	t.Cleanup(func() {
		_, _ = testPool.Exec(ctx, `DELETE FROM project_member WHERE project_id = $1`, privProject)
	})
	privL1 := dbfx.Insert(t, "cockpit_node", testutil.Cols{
		"workspace_id": testWorkspaceID, "cockpit_id": cockpitID,
		"code": "TD-PRIV-01", "name": "Secret L1", "project_id": privProject,
	})
	privL2 := dbfx.Insert(t, "cockpit_node", testutil.Cols{
		"workspace_id": testWorkspaceID, "cockpit_id": cockpitID, "parent_id": privL1,
		"code": "TD-PRIV-01.01", "name": "Secret L2",
	})
	t.Cleanup(func() {
		_, _ = testPool.Exec(ctx, `DELETE FROM cockpit_node WHERE id = ANY($1::uuid[])`, []string{privL2, privL1})
	})
	// Direct assignment to outsider under a private cockpit branch must fail with 400.
	badReq := newRequest(http.MethodPost, "/api/todos", map[string]any{
		"title":                  "Should not assign to outsider",
		"assignee_user_id":       outsiderID,
		"linked_cockpit_node_id": privL2,
	})
	badRec := httptest.NewRecorder()
	testHandler.CreateTodo(badRec, badReq)
	if badRec.Code != http.StatusBadRequest {
		t.Fatalf("assign private cockpit node to outsider: got %d want 400 body=%s", badRec.Code, badRec.Body.String())
	}

	// Creating for owner succeeds, and outsider listing todos must NOT see it.
	_, privTodo := doCreateTodo(t, map[string]any{
		"title":                  "Owner-only secret branch todo",
		"linked_cockpit_node_id": privL2,
	}, nil)
	outsiderListReq := newRequest(http.MethodGet, "/api/todos?view=all", nil)
	outsiderListReq.Header.Set("X-User-ID", outsiderID)
	outsiderListRec := httptest.NewRecorder()
	testHandler.ListTodos(outsiderListRec, outsiderListReq)
	if outsiderListRec.Code != http.StatusOK {
		t.Fatalf("outsider list: %d %s", outsiderListRec.Code, outsiderListRec.Body.String())
	}
	outsiderList := decodeBody[ListTodosResponse](t, outsiderListRec)
	for _, row := range outsiderList.Todos {
		if row.ID == privTodo.ID {
			t.Fatalf("outsider saw private-project cockpit-node todo %s", privTodo.ID)
		}
	}
}

// todoOwnershipFixture builds a public project + module and a 4-level cockpit
// tree bound as L1->project, L2->module, L3->work item, L4->sub-node.
type todoOwnershipFixture struct {
	cockpitID string
	projectID string
	moduleID  string
	l1ID      string
	l2ID      string
	l3ID      string
	l4ID      string
}

func newTodoOwnershipFixture(t *testing.T, name string) todoOwnershipFixture {
	t.Helper()
	ctx := context.Background()
	projectID := dbfx.Project(t, name+" project", testutil.Cols{"workspace_id": testWorkspaceID})
	moduleID := dbfx.Module(t, projectID, name+" module", testutil.Cols{"workspace_id": testWorkspaceID})
	cockpitID := ensureTodoTestCockpit(t, name+" cockpit")
	l1ID := dbfx.Insert(t, "cockpit_node", testutil.Cols{
		"workspace_id": testWorkspaceID, "cockpit_id": cockpitID,
		"code": name + "-01", "name": "Program", "project_id": projectID,
	})
	l2ID := dbfx.Insert(t, "cockpit_node", testutil.Cols{
		"workspace_id": testWorkspaceID, "cockpit_id": cockpitID, "parent_id": l1ID,
		"code": name + "-01.01", "name": "Track", "project_id": projectID, "module_id": moduleID,
	})
	l3ID := dbfx.Insert(t, "cockpit_node", testutil.Cols{
		"workspace_id": testWorkspaceID, "cockpit_id": cockpitID, "parent_id": l2ID,
		"code": name + "-01.01.01", "name": "Work item",
	})
	l4ID := dbfx.Insert(t, "cockpit_node", testutil.Cols{
		"workspace_id": testWorkspaceID, "cockpit_id": cockpitID, "parent_id": l3ID,
		"code": name + "-01.01.01.01", "name": "Sub-node",
	})
	t.Cleanup(func() {
		_, _ = testPool.Exec(ctx, `DELETE FROM cockpit_node WHERE id = ANY($1::uuid[])`, []string{l4ID, l3ID, l2ID, l1ID})
	})
	return todoOwnershipFixture{
		cockpitID: cockpitID, projectID: projectID, moduleID: moduleID,
		l1ID: l1ID, l2ID: l2ID, l3ID: l3ID, l4ID: l4ID,
	}
}

func doUpdateTodo(t *testing.T, id string, body map[string]any) TodoItemResponse {
	t.Helper()
	req := withURLParam(newRequest(http.MethodPatch, "/api/todos/"+id, body), "id", id)
	rec := httptest.NewRecorder()
	testHandler.UpdateTodo(rec, req)
	if rec.Code != http.StatusOK {
		t.Fatalf("update todo: status %d body=%s", rec.Code, rec.Body.String())
	}
	return decodeBody[TodoItemResponse](t, rec)
}

func todoOwnershipIDs(resp TodoItemResponse) [4]string {
	value := func(p *string) string {
		if p == nil {
			return ""
		}
		return *p
	}
	return [4]string{value(resp.ProjectID), value(resp.ModuleID), value(resp.LinkedWorkItemID), value(resp.LinkedCockpitNodeID)}
}

func TestTodoOwnershipSyncFromPlatformTargets(t *testing.T) {
	resetTodos(t)
	f := newTodoOwnershipFixture(t, "SYNC")

	cases := []struct {
		name string
		body map[string]any
		want [4]string
	}{
		{
			name: "project links L1 cockpit node",
			body: map[string]any{"title": "project only", "project_id": f.projectID},
			want: [4]string{f.projectID, "", "", f.l1ID},
		},
		{
			name: "module links project and L2 cockpit node",
			body: map[string]any{"title": "module only", "module_id": f.moduleID},
			want: [4]string{f.projectID, f.moduleID, "", f.l2ID},
		},
		{
			name: "work item links project, module and L3 cockpit node",
			body: map[string]any{"title": "work item only", "linked_work_item_id": f.l3ID},
			want: [4]string{f.projectID, f.moduleID, f.l3ID, f.l3ID},
		},
		{
			name: "L1 cockpit node links project and clears deeper fields",
			body: map[string]any{"title": "L1", "linked_cockpit_node_id": f.l1ID},
			want: [4]string{f.projectID, "", "", f.l1ID},
		},
		{
			name: "L2 cockpit node links project and module",
			body: map[string]any{"title": "L2", "linked_cockpit_node_id": f.l2ID},
			want: [4]string{f.projectID, f.moduleID, "", f.l2ID},
		},
		{
			name: "L3 cockpit node links project, module and work item",
			body: map[string]any{"title": "L3", "linked_cockpit_node_id": f.l3ID},
			want: [4]string{f.projectID, f.moduleID, f.l3ID, f.l3ID},
		},
		{
			name: "L4 cockpit node inherits the L3 work item",
			body: map[string]any{"title": "L4", "linked_cockpit_node_id": f.l4ID},
			want: [4]string{f.projectID, f.moduleID, f.l3ID, f.l4ID},
		},
	}
	for _, tc := range cases {
		_, created := doCreateTodo(t, tc.body, nil)
		if got := todoOwnershipIDs(created); got != tc.want {
			t.Fatalf("%s: ownership = %v, want %v", tc.name, got, tc.want)
		}
	}

	// Conflicting targets are rejected.
	bad := newRequest(http.MethodPost, "/api/todos", map[string]any{
		"title": "conflict", "module_id": f.moduleID, "project_id": dbfx.Project(t, "other", testutil.Cols{"workspace_id": testWorkspaceID}),
	})
	badRec := httptest.NewRecorder()
	testHandler.CreateTodo(badRec, bad)
	if badRec.Code != http.StatusBadRequest {
		t.Fatalf("conflicting project/module = %d, want 400", badRec.Code)
	}
}

func TestTodoListCockpitNodeIncludesDescendants(t *testing.T) {
	resetTodos(t)
	f := newTodoOwnershipFixture(t, "DESC")

	_, l1Todo := doCreateTodo(t, map[string]any{"title": "at L1", "linked_cockpit_node_id": f.l1ID}, nil)
	_, l2Todo := doCreateTodo(t, map[string]any{"title": "at L2", "linked_cockpit_node_id": f.l2ID}, nil)
	_, l3Todo := doCreateTodo(t, map[string]any{"title": "at L3", "linked_cockpit_node_id": f.l3ID}, nil)
	_, l4Todo := doCreateTodo(t, map[string]any{"title": "at L4", "linked_cockpit_node_id": f.l4ID}, nil)

	listIDs := func(query string) map[string]bool {
		t.Helper()
		req := newRequest(http.MethodGet, "/api/todos?"+query, nil)
		rec := httptest.NewRecorder()
		testHandler.ListTodos(rec, req)
		if rec.Code != http.StatusOK {
			t.Fatalf("list %s: %d %s", query, rec.Code, rec.Body.String())
		}
		out := map[string]bool{}
		for _, row := range decodeBody[ListTodosResponse](t, rec).Todos {
			out[row.ID] = true
		}
		return out
	}

	l1List := listIDs("linked_cockpit_node_id=" + f.l1ID)
	for _, todo := range []TodoItemResponse{l1Todo, l2Todo, l3Todo, l4Todo} {
		if !l1List[todo.ID] {
			t.Fatalf("L1 filter missed %q", todo.Title)
		}
	}
	l2List := listIDs("linked_cockpit_node_id=" + f.l2ID)
	if l2List[l1Todo.ID] {
		t.Fatalf("L2 filter returned the L1-only todo")
	}
	for _, todo := range []TodoItemResponse{l2Todo, l3Todo, l4Todo} {
		if !l2List[todo.ID] {
			t.Fatalf("L2 filter missed %q", todo.Title)
		}
	}
}

func TestTodoIssueOwnershipInheritance(t *testing.T) {
	resetTodos(t)
	f := newTodoOwnershipFixture(t, "ISSUE")

	workItemIssue := dbfx.Issue(t, "work item issue", testutil.Cols{
		"project_id": f.projectID, "module_id": f.moduleID, "work_item_id": f.l3ID,
	})
	moduleIssue := dbfx.Issue(t, "module issue", testutil.Cols{
		"project_id": f.projectID, "module_id": f.moduleID,
	})
	projectIssue := dbfx.Issue(t, "project issue", testutil.Cols{
		"project_id": f.projectID,
	})
	otherModule := dbfx.Module(t, f.projectID, "override module", testutil.Cols{"workspace_id": testWorkspaceID})

	// 1. No explicit scope inherits all 4 fields from a work-item issue.
	_, inherited := doCreateTodo(t, map[string]any{
		"title": "inherit work item", "linked_issue_id": workItemIssue,
	}, nil)
	if got, want := todoOwnershipIDs(inherited), [4]string{f.projectID, f.moduleID, f.l3ID, f.l3ID}; got != want {
		t.Fatalf("work item inheritance = %v, want %v", got, want)
	}

	// 2. Module issue inherits project, module and L2 node.
	_, moduleInherited := doCreateTodo(t, map[string]any{
		"title": "inherit module", "linked_issue_id": moduleIssue,
	}, nil)
	if got, want := todoOwnershipIDs(moduleInherited), [4]string{f.projectID, f.moduleID, "", f.l2ID}; got != want {
		t.Fatalf("module inheritance = %v, want %v", got, want)
	}

	// 3. Project issue inherits project and L1 node.
	_, projectInherited := doCreateTodo(t, map[string]any{
		"title": "inherit project", "linked_issue_id": projectIssue,
	}, nil)
	if got, want := todoOwnershipIDs(projectInherited), [4]string{f.projectID, "", "", f.l1ID}; got != want {
		t.Fatalf("project inheritance = %v, want %v", got, want)
	}

	// 4. An explicit module overrides the issue's work item.
	_, overridden := doCreateTodo(t, map[string]any{
		"title": "override", "linked_issue_id": workItemIssue, "module_id": otherModule,
	}, nil)
	if got, want := todoOwnershipIDs(overridden), [4]string{f.projectID, otherModule, "", ""}; got != want {
		t.Fatalf("explicit override = %v, want %v", got, want)
	}

	// 5. PATCH linking an issue onto an unowned todo inherits its scope.
	_, unowned := doCreateTodo(t, map[string]any{"title": "unowned"}, nil)
	linked := doUpdateTodo(t, unowned.ID, map[string]any{"linked_issue_id": workItemIssue})
	if got, want := todoOwnershipIDs(linked), [4]string{f.projectID, f.moduleID, f.l3ID, f.l3ID}; got != want {
		t.Fatalf("PATCH inheritance = %v, want %v", got, want)
	}

	// 6. PATCH linking an issue onto an already-owned todo preserves its scope.
	_, owned := doCreateTodo(t, map[string]any{"title": "owned", "project_id": f.projectID}, nil)
	preserved := doUpdateTodo(t, owned.ID, map[string]any{"linked_issue_id": workItemIssue})
	if got, want := todoOwnershipIDs(preserved), [4]string{f.projectID, "", "", f.l1ID}; got != want {
		t.Fatalf("PATCH preserved ownership = %v, want %v", got, want)
	}
}

func TestTodoCommentMentionInheritsIssueOwnership(t *testing.T) {
	resetTodos(t)
	f := newTodoOwnershipFixture(t, "MENTION")
	memberID := newTodoMember(t, "member")
	issueID := dbfx.Issue(t, "comment ownership", testutil.Cols{
		"project_id": f.projectID, "module_id": f.moduleID, "work_item_id": f.l3ID,
	})

	body := map[string]any{
		"content": fmt.Sprintf("[@Alice](mention://member/%s) please confirm", memberID),
	}
	req := withURLParam(newRequest(http.MethodPost, "/api/issues/"+issueID+"/comments", body), "id", issueID)
	rec := httptest.NewRecorder()
	testHandler.CreateComment(rec, req)
	if rec.Code != http.StatusCreated {
		t.Fatalf("create comment: %d %s", rec.Code, rec.Body.String())
	}
	comment := decodeBody[CommentResponse](t, rec)
	if len(comment.CreatedTodos) != 1 {
		t.Fatalf("created_todos = %+v", comment.CreatedTodos)
	}
	if got, want := todoOwnershipIDs(comment.CreatedTodos[0]), [4]string{f.projectID, f.moduleID, f.l3ID, f.l3ID}; got != want {
		t.Fatalf("comment mention ownership = %v, want %v", got, want)
	}
}

func TestTodoClearOwnership(t *testing.T) {
	resetTodos(t)
	f := newTodoOwnershipFixture(t, "CLEAR")

	newL4 := func(title string) TodoItemResponse {
		t.Helper()
		_, created := doCreateTodo(t, map[string]any{"title": title, "linked_cockpit_node_id": f.l4ID}, nil)
		return created
	}

	// Clearing the project (or the cockpit node) clears all four ownership fields.
	for _, body := range []map[string]any{
		{"clear_project_id": true},
		{"clear_linked_cockpit_node_id": true},
	} {
		todo := newL4("clear all")
		cleared := doUpdateTodo(t, todo.ID, body)
		if got := todoOwnershipIDs(cleared); got != [4]string{"", "", "", ""} {
			t.Fatalf("clear %v ownership = %v", body, got)
		}
	}

	// Clearing the work item falls the cockpit node back to the L2 module node.
	todo := newL4("clear work item")
	clearedWorkItem := doUpdateTodo(t, todo.ID, map[string]any{"clear_linked_work_item_id": true})
	if got, want := todoOwnershipIDs(clearedWorkItem), [4]string{f.projectID, f.moduleID, "", f.l2ID}; got != want {
		t.Fatalf("clear work item = %v, want %v", got, want)
	}

	// Clearing the module also clears the work item and falls back to the L1 project node.
	todo = newL4("clear module")
	clearedModule := doUpdateTodo(t, todo.ID, map[string]any{"clear_module_id": true})
	if got, want := todoOwnershipIDs(clearedModule), [4]string{f.projectID, "", "", f.l1ID}; got != want {
		t.Fatalf("clear module = %v, want %v", got, want)
	}
}

func doCompleteTodoWithBody(t *testing.T, id string, body any, headers map[string]string) *httptest.ResponseRecorder {
	t.Helper()
	req := withURLParam(newRequest(http.MethodPost, "/api/todos/"+id+"/complete", body), "id", id)
	for key, value := range headers {
		req.Header.Set(key, value)
	}
	rec := httptest.NewRecorder()
	testHandler.CompleteTodo(rec, req)
	return rec
}

func doReopenTodoWithBody(t *testing.T, id string, body any, headers map[string]string) *httptest.ResponseRecorder {
	t.Helper()
	req := withURLParam(newRequest(http.MethodPost, "/api/todos/"+id+"/reopen", body), "id", id)
	for key, value := range headers {
		req.Header.Set(key, value)
	}
	rec := httptest.NewRecorder()
	testHandler.ReopenTodo(rec, req)
	return rec
}

func TestTodoMultiAssigneeSignOffAndPermissions(t *testing.T) {
	resetTodos(t)
	aliceID := newTodoMember(t, "member")
	bobID := newTodoMember(t, "member")
	charlieID := newTodoMember(t, "member")
	guestID := newTodoMember(t, "guest")

	// Validation errors.
	for name, body := range map[string]map[string]any{
		"empty_assignees":      {"title": "Empty", "assignee_user_ids": []string{}},
		"conflicting_singular": {"title": "Conflict", "assignee_user_id": bobID, "assignee_user_ids": []string{aliceID, bobID}},
		"private_multi":        {"title": "Private multi", "visibility": "private", "assignee_user_ids": []string{testUserID, aliceID}},
		"guest_coassignee":     {"title": "Guest", "assignee_user_ids": []string{aliceID, guestID}},
	} {
		req := newRequest(http.MethodPost, "/api/todos", body)
		rec := httptest.NewRecorder()
		testHandler.CreateTodo(rec, req)
		if rec.Code != http.StatusBadRequest {
			t.Fatalf("%s = %d %s, want 400", name, rec.Code, rec.Body.String())
		}
	}

	// Create multi-assignee todo (deduplicates preserving order).
	_, created := doCreateTodo(t, map[string]any{
		"title":             "Sign off protocol",
		"assignee_user_ids": []string{aliceID, bobID, aliceID},
	}, nil)
	if created.AssigneeUserID != aliceID {
		t.Fatalf("primary assignee = %q, want %q", created.AssigneeUserID, aliceID)
	}
	if len(created.AssigneeUserIDs) != 2 || created.AssigneeUserIDs[0] != aliceID || created.AssigneeUserIDs[1] != bobID {
		t.Fatalf("assignee_user_ids = %v, want [%s %s]", created.AssigneeUserIDs, aliceID, bobID)
	}
	if len(created.Assignees) != 2 || created.Assignees[0].CompletedAt != nil || created.Assignees[1].CompletedAt != nil {
		t.Fatalf("assignees = %+v, want 2 incomplete", created.Assignees)
	}

	// Both Alice and Bob received todo_assigned notifications.
	for _, recipient := range []string{aliceID, bobID} {
		var count int
		if err := testPool.QueryRow(context.Background(), `
			SELECT count(*) FROM inbox_item
			WHERE workspace_id = $1 AND recipient_id = $2 AND type = 'todo_assigned' AND details->>'todo_id' = $3
		`, testWorkspaceID, recipient, created.ID).Scan(&count); err != nil {
			t.Fatal(err)
		}
		if count != 1 {
			t.Fatalf("todo_assigned count for %s = %d, want 1", recipient, count)
		}
	}

	listAs := func(userID, query string) ListTodosResponse {
		t.Helper()
		req := newRequest(http.MethodGet, "/api/todos?"+query, nil)
		req.Header.Set("X-User-ID", userID)
		rec := httptest.NewRecorder()
		testHandler.ListTodos(rec, req)
		if rec.Code != http.StatusOK {
			t.Fatalf("list %s as %s: %d %s", query, userID, rec.Code, rec.Body.String())
		}
		return decodeBody[ListTodosResponse](t, rec)
	}

	// Co-assignee Alice cannot complete Bob's part or complete all.
	if rec := doCompleteTodoWithBody(t, created.ID, map[string]any{"assignee_user_id": bobID}, map[string]string{"X-User-ID": aliceID}); rec.Code != http.StatusForbidden {
		t.Fatalf("alice toggle bob = %d %s, want 403", rec.Code, rec.Body.String())
	}
	if rec := doCompleteTodoWithBody(t, created.ID, map[string]any{"all": true}, map[string]string{"X-User-ID": aliceID}); rec.Code != http.StatusForbidden {
		t.Fatalf("alice complete all = %d %s, want 403", rec.Code, rec.Body.String())
	}

	// Alice completes her own part (empty body). Todo stays open, revision bumps.
	rec := doCompleteTodoWithBody(t, created.ID, nil, map[string]string{"X-User-ID": aliceID})
	if rec.Code != http.StatusOK {
		t.Fatalf("alice complete own = %d %s", rec.Code, rec.Body.String())
	}
	afterAlice := decodeBody[TodoItemResponse](t, rec)
	if afterAlice.Status != todoStatusOpen || afterAlice.Revision <= created.Revision {
		t.Fatalf("afterAlice status=%q rev=%d (was %d)", afterAlice.Status, afterAlice.Revision, created.Revision)
	}
	if afterAlice.Assignees[0].CompletedAt == nil || afterAlice.Assignees[1].CompletedAt != nil {
		t.Fatalf("afterAlice assignees = %+v", afterAlice.Assignees)
	}

	// Creator has NOT been notified yet (only partial completion).
	var completedNotif int
	_ = testPool.QueryRow(context.Background(), `
		SELECT count(*) FROM inbox_item
		WHERE workspace_id = $1 AND recipient_id = $2 AND type = 'todo_completed' AND details->>'todo_id' = $3
	`, testWorkspaceID, testUserID, created.ID).Scan(&completedNotif)
	if completedNotif != 0 {
		t.Fatalf("premature todo_completed notifications = %d, want 0", completedNotif)
	}

	// Per-assignee list/summary semantics:
	// - Alice: gone from view=my (open), present in view=my&status=done, my_open == 0.
	// - Bob: still in view=my (open), my_open == 1.
	// - Workspace all (open): still open, workspace_open == 1.
	if got := listAs(aliceID, "view=my&status=open"); len(got.Todos) != 0 || got.Counts.MyOpen != 0 {
		t.Fatalf("alice my open = %+v counts=%+v", got.Todos, got.Counts)
	}
	if got := listAs(aliceID, "view=my&status=done"); len(got.Todos) != 1 || got.Todos[0].ID != created.ID {
		t.Fatalf("alice my done = %+v", got.Todos)
	}
	if got := listAs(bobID, "view=my&status=open"); len(got.Todos) != 1 || got.Counts.MyOpen != 1 {
		t.Fatalf("bob my open = %+v counts=%+v", got.Todos, got.Counts)
	}
	if got := listAs(testUserID, "view=all&status=open"); len(got.Todos) != 1 || got.Counts.WorkspaceOpen != 1 {
		t.Fatalf("workspace open = %+v counts=%+v", got.Todos, got.Counts)
	}

	// Bob completes his own part -> todo becomes done and creator gets todo_completed!
	rec = doCompleteTodoWithBody(t, created.ID, nil, map[string]string{"X-User-ID": bobID})
	if rec.Code != http.StatusOK {
		t.Fatalf("bob complete own = %d %s", rec.Code, rec.Body.String())
	}
	afterBob := decodeBody[TodoItemResponse](t, rec)
	if afterBob.Status != todoStatusDone || afterBob.CompletedAt == nil {
		t.Fatalf("afterBob = %+v, want done", afterBob)
	}
	if afterBob.Assignees[0].CompletedAt == nil || afterBob.Assignees[1].CompletedAt == nil {
		t.Fatalf("afterBob assignees = %+v, want both done", afterBob.Assignees)
	}
	_ = testPool.QueryRow(context.Background(), `
		SELECT count(*) FROM inbox_item
		WHERE workspace_id = $1 AND recipient_id = $2 AND type = 'todo_completed' AND details->>'todo_id' = $3
	`, testWorkspaceID, testUserID, created.ID).Scan(&completedNotif)
	if completedNotif != 1 {
		t.Fatalf("todo_completed notifications = %d, want 1", completedNotif)
	}

	// Alice reopens her own part -> todo returns to open while Bob stays done.
	rec = doReopenTodoWithBody(t, created.ID, nil, map[string]string{"X-User-ID": aliceID})
	if rec.Code != http.StatusOK {
		t.Fatalf("alice reopen own = %d %s", rec.Code, rec.Body.String())
	}
	afterAliceReopen := decodeBody[TodoItemResponse](t, rec)
	if afterAliceReopen.Status != todoStatusOpen || afterAliceReopen.Assignees[0].CompletedAt != nil || afterAliceReopen.Assignees[1].CompletedAt == nil {
		t.Fatalf("afterAliceReopen = %+v", afterAliceReopen)
	}

	// Creator (not an assignee) calling complete with empty body completes all assignees.
	rec = doCompleteTodoWithBody(t, created.ID, nil, nil)
	if rec.Code != http.StatusOK {
		t.Fatalf("creator complete all = %d %s", rec.Code, rec.Body.String())
	}
	afterCreatorAll := decodeBody[TodoItemResponse](t, rec)
	if afterCreatorAll.Status != todoStatusDone || afterCreatorAll.Assignees[0].CompletedAt == nil || afterCreatorAll.Assignees[1].CompletedAt == nil {
		t.Fatalf("afterCreatorAll = %+v", afterCreatorAll)
	}

	// Updating assignees on a done todo: adding Charlie preserves Alice & Bob's completion,
	// transitions status back to open, and sends todo_assigned ONLY to Charlie.
	addedCharlie := doUpdateTodo(t, created.ID, map[string]any{
		"assignee_user_ids": []string{aliceID, bobID, charlieID},
	})
	if addedCharlie.Status != todoStatusOpen || len(addedCharlie.Assignees) != 3 {
		t.Fatalf("addedCharlie = %+v", addedCharlie)
	}
	if addedCharlie.Assignees[0].CompletedAt == nil || addedCharlie.Assignees[1].CompletedAt == nil || addedCharlie.Assignees[2].CompletedAt != nil {
		t.Fatalf("addedCharlie assignees = %+v", addedCharlie.Assignees)
	}
	var charlieNotifs int
	_ = testPool.QueryRow(context.Background(), `
		SELECT count(*) FROM inbox_item
		WHERE workspace_id = $1 AND recipient_id = $2 AND type = 'todo_assigned' AND details->>'todo_id' = $3
	`, testWorkspaceID, charlieID, created.ID).Scan(&charlieNotifs)
	if charlieNotifs != 1 {
		t.Fatalf("charlie todo_assigned = %d, want 1", charlieNotifs)
	}

	// Removing incomplete Charlie auto-completes the todo back to done.
	removedCharlie := doUpdateTodo(t, created.ID, map[string]any{
		"assignee_user_ids": []string{aliceID, bobID},
	})
	if removedCharlie.Status != todoStatusDone || len(removedCharlie.Assignees) != 2 {
		t.Fatalf("removedCharlie = %+v", removedCharlie)
	}

	// Creator can reopen a specific assignee (Bob) by assignee_user_id.
	rec = doReopenTodoWithBody(t, created.ID, map[string]any{"assignee_user_id": bobID}, nil)
	if rec.Code != http.StatusOK {
		t.Fatalf("creator reopen bob = %d %s", rec.Code, rec.Body.String())
	}
	afterReopenBob := decodeBody[TodoItemResponse](t, rec)
	if afterReopenBob.Status != todoStatusOpen || afterReopenBob.Assignees[0].CompletedAt == nil || afterReopenBob.Assignees[1].CompletedAt != nil {
		t.Fatalf("afterReopenBob = %+v", afterReopenBob)
	}

	// Promoting with mark_done marks ALL assignees completed.
	promoteReq := withURLParam(newRequest(http.MethodPost, "/api/todos/"+created.ID+"/promote", map[string]any{"mark_done": true}), "id", created.ID)
	promoteRec := httptest.NewRecorder()
	testHandler.PromoteTodo(promoteRec, promoteReq)
	if promoteRec.Code != http.StatusOK {
		t.Fatalf("promote mark_done = %d %s", promoteRec.Code, promoteRec.Body.String())
	}
	var promoted struct {
		Todo TodoItemResponse `json:"todo"`
	}
	if err := json.Unmarshal(promoteRec.Body.Bytes(), &promoted); err != nil {
		t.Fatal(err)
	}
	if promoted.Todo.Status != todoStatusDone || promoted.Todo.Assignees[0].CompletedAt == nil || promoted.Todo.Assignees[1].CompletedAt == nil {
		t.Fatalf("promoted todo = %+v, want all assignees done", promoted.Todo)
	}

	// Agent cannot complete a partially-completed todo by removing the incomplete assignee.
	agentID, taskID := newTodoAgent(t)
	agentHeaders := map[string]string{"X-Agent-ID": agentID, "X-Task-ID": taskID}
	_, agentTodo := doCreateTodo(t, map[string]any{
		"title":             "Agent multi-assignee",
		"assignee_user_ids": []string{aliceID, bobID},
	}, agentHeaders)
	if rec := doCompleteTodoWithBody(t, agentTodo.ID, nil, map[string]string{"X-User-ID": aliceID}); rec.Code != http.StatusOK {
		t.Fatalf("alice complete on agent todo = %d %s", rec.Code, rec.Body.String())
	}
	agentPatch := withURLParam(newRequest(http.MethodPatch, "/api/todos/"+agentTodo.ID, map[string]any{
		"assignee_user_ids": []string{aliceID},
	}), "id", agentTodo.ID)
	agentPatch.Header.Set("X-Agent-ID", agentID)
	agentPatch.Header.Set("X-Task-ID", taskID)
	agentRec := httptest.NewRecorder()
	testHandler.UpdateTodo(agentRec, agentPatch)
	if agentRec.Code != http.StatusForbidden {
		t.Fatalf("agent remove incomplete assignee = %d %s, want 403", agentRec.Code, agentRec.Body.String())
	}
}

func TestTodoCommentMultiMentionMergeAndEditReopen(t *testing.T) {
	resetTodos(t)
	setWorkspaceIssuePrefixForTest(t, "MRG")
	issueID := dbfx.Issue(t, "Joint decision issue")

	aliceID := dbfx.User(t, "Alice", "alice-mrg@multica.ai")
	dbfx.Member(t, testWorkspaceID, aliceID, "member")
	bobID := dbfx.User(t, "Bob", "bob-mrg@multica.ai")
	dbfx.Member(t, testWorkspaceID, bobID, "member")
	charlieID := dbfx.User(t, "Charlie", "charlie-mrg@multica.ai")
	dbfx.Member(t, testWorkspaceID, charlieID, "member")

	// Mentioning @Alice and @Bob in one comment creates ONE multi-assignee todo
	// and strips both leading salutations from the title.
	content := fmt.Sprintf("[@Alice](mention://member/%s)、[@Bob](mention://member/%s)：请共同确认方案", aliceID, bobID)
	req := withURLParam(newRequest(http.MethodPost, "/api/issues/"+issueID+"/comments", map[string]any{"content": content}), "id", issueID)
	rec := httptest.NewRecorder()
	testHandler.CreateComment(rec, req)
	if rec.Code != http.StatusCreated {
		t.Fatalf("create comment: %d %s", rec.Code, rec.Body.String())
	}
	comment := decodeBody[CommentResponse](t, rec)
	if len(comment.CreatedTodos) != 1 {
		t.Fatalf("created_todos len = %d, want 1: %+v", len(comment.CreatedTodos), comment.CreatedTodos)
	}
	todo := comment.CreatedTodos[0]
	if todo.Title != "请共同确认方案" {
		t.Fatalf("title = %q, want %q", todo.Title, "请共同确认方案")
	}
	if len(todo.AssigneeUserIDs) != 2 || todo.AssigneeUserIDs[0] != aliceID || todo.AssigneeUserIDs[1] != bobID {
		t.Fatalf("assignee_user_ids = %v, want [%s %s]", todo.AssigneeUserIDs, aliceID, bobID)
	}

	// Both Alice and Bob complete their parts -> todo becomes done.
	if rec := doCompleteTodoWithBody(t, todo.ID, nil, map[string]string{"X-User-ID": aliceID}); rec.Code != http.StatusOK {
		t.Fatalf("alice complete = %d", rec.Code)
	}
	rec = doCompleteTodoWithBody(t, todo.ID, nil, map[string]string{"X-User-ID": bobID})
	if rec.Code != http.StatusOK {
		t.Fatalf("bob complete = %d", rec.Code)
	}
	if got := decodeBody[TodoItemResponse](t, rec); got.Status != todoStatusDone {
		t.Fatalf("status after both done = %q, want done", got.Status)
	}

	// Editing the comment to add @Charlie appends Charlie to that SAME todo,
	// keeps Alice & Bob completed, and reopens status to open.
	edited := fmt.Sprintf("[@Alice](mention://member/%s)、[@Bob](mention://member/%s)、[@Charlie](mention://member/%s)：请共同确认方案", aliceID, bobID, charlieID)
	req = withURLParam(newRequest(http.MethodPut, "/api/comments/"+comment.ID, map[string]any{"content": edited}), "commentId", comment.ID)
	rec = httptest.NewRecorder()
	testHandler.UpdateComment(rec, req)
	if rec.Code != http.StatusOK {
		t.Fatalf("update comment: %d %s", rec.Code, rec.Body.String())
	}
	upd := decodeBody[CommentResponse](t, rec)
	if len(upd.CreatedTodos) != 1 {
		t.Fatalf("edit todos len = %d, want 1", len(upd.CreatedTodos))
	}
	merged := upd.CreatedTodos[0]
	if merged.ID != todo.ID || merged.Status != todoStatusOpen || len(merged.Assignees) != 3 {
		t.Fatalf("merged = %+v", merged)
	}
	if merged.Assignees[0].CompletedAt == nil || merged.Assignees[1].CompletedAt == nil || merged.Assignees[2].CompletedAt != nil {
		t.Fatalf("merged assignees = %+v, want Alice/Bob done and Charlie open", merged.Assignees)
	}
}

func TestTodoConcurrentSignOffTransitionsToDoneOnce(t *testing.T) {
	resetTodos(t)
	creatorID := newTodoMember(t, "member")
	aliceID := newTodoMember(t, "member")
	bobID := newTodoMember(t, "member")

	_, created := doCreateTodo(t, map[string]any{
		"title":             "Concurrent sign-off",
		"assignee_user_ids": []string{aliceID, bobID},
		"recurrence":        "weekly",
	}, map[string]string{"X-User-ID": creatorID})

	start := make(chan struct{})
	var wg sync.WaitGroup
	responses := make([]*httptest.ResponseRecorder, 2)
	for idx, userID := range []string{aliceID, bobID} {
		wg.Add(1)
		go func(i int, uid string) {
			defer wg.Done()
			<-start
			responses[i] = doCompleteTodoWithBody(t, created.ID, nil, map[string]string{"X-User-ID": uid})
		}(idx, userID)
	}
	close(start)
	wg.Wait()

	successorResponses := 0
	for _, rec := range responses {
		if rec.Code != http.StatusOK {
			t.Fatalf("concurrent complete = %d %s, want 200", rec.Code, rec.Body.String())
		}
		if response := decodeBody[TodoItemResponse](t, rec); response.NextTodo != nil {
			successorResponses++
		}
	}
	if successorResponses != 1 {
		t.Fatalf("concurrent completions returned %d successors, want 1", successorResponses)
	}

	getReq := withURLParam(newRequest(http.MethodGet, "/api/todos/"+created.ID, nil), "id", created.ID)
	getRec := httptest.NewRecorder()
	testHandler.GetTodo(getRec, getReq)
	if getRec.Code != http.StatusOK {
		t.Fatalf("get todo = %d %s", getRec.Code, getRec.Body.String())
	}
	got := decodeBody[TodoItemResponse](t, getRec)
	if got.Status != todoStatusDone {
		t.Fatalf("final status = %q, want done (assignees=%+v)", got.Status, got.Assignees)
	}
	if len(got.Assignees) != 2 || got.Assignees[0].CompletedAt == nil || got.Assignees[1].CompletedAt == nil {
		t.Fatalf("final assignees = %+v, want both completed", got.Assignees)
	}

	var notifCount int
	if err := testPool.QueryRow(context.Background(),
		`SELECT count(*) FROM inbox_item WHERE workspace_id = $1 AND type = 'todo_completed' AND recipient_id = $2 AND details->>'todo_id' = $3`,
		testWorkspaceID, creatorID, created.ID).Scan(&notifCount); err != nil {
		t.Fatal(err)
	}
	if notifCount != 1 {
		t.Fatalf("todo_completed notifications = %d, want 1", notifCount)
	}
}

func todoTimestampEquals(raw *string, want time.Time) bool {
	if raw == nil {
		return false
	}
	got, err := time.Parse(time.RFC3339Nano, *raw)
	return err == nil && got.Equal(want)
}

func callTodo(t *testing.T, handle http.HandlerFunc, method, path, id string, body any, headers map[string]string, want int) *httptest.ResponseRecorder {
	t.Helper()
	req := newRequest(method, path, body)
	if id != "" {
		req = withURLParam(req, "id", id)
	}
	for key, value := range headers {
		req.Header.Set(key, value)
	}
	rec := httptest.NewRecorder()
	handle(rec, req)
	if rec.Code != want {
		t.Fatalf("%s %s: status %d, want %d: %s", method, path, rec.Code, want, rec.Body.String())
	}
	return rec
}

func listUnifiedTodos(t *testing.T, query url.Values, headers map[string]string, wantIDs ...string) []TodoItemResponse {
	t.Helper()
	query.Set("view", "all")
	rec := callTodo(t, testHandler.ListTodos, http.MethodGet, "/api/todos?"+query.Encode(), "", nil, headers, http.StatusOK)
	got := decodeBody[ListTodosResponse](t, rec)
	ids := make([]string, 0, len(got.Todos))
	for _, todo := range got.Todos {
		ids = append(ids, todo.ID)
	}
	if got.Total != int64(len(wantIDs)) || !slices.Equal(ids, wantIDs) {
		t.Fatalf("list %s: IDs %v and total %d, want IDs %v and total %d", query.Encode(), ids, got.Total, wantIDs, len(wantIDs))
	}
	return got.Todos
}

func TestTodoWorkspaceNumberAndCodeRoutes(t *testing.T) {
	resetTodos(t)
	create := func(body map[string]any, headers map[string]string, want int) TodoItemResponse {
		t.Helper()
		return decodeBody[TodoItemResponse](t, callTodo(t, testHandler.CreateTodo, http.MethodPost, "/api/todos", "", body, headers, want))
	}
	firstBody := map[string]any{"title": "Review the draft", "idempotency_key": "numbering-retry"}
	first := create(firstBody, nil, http.StatusCreated)
	if first.Number <= 0 || first.Code != fmt.Sprintf("TD-%d", first.Number) {
		t.Fatalf("first todo number and code = %d, %q", first.Number, first.Code)
	}
	if retry := create(firstBody, nil, http.StatusOK); retry.ID != first.ID || retry.Code != first.Code {
		t.Fatalf("idempotent retry returned %s (%s), want %s (%s)", retry.ID, retry.Code, first.ID, first.Code)
	}

	otherWorkspace := dbfx.Workspace(t, "Todo numbering neighbor", "todo-number-"+first.ID)
	dbfx.Member(t, otherWorkspace, testUserID, "owner")
	t.Cleanup(func() {
		for _, table := range []string{"todo_item_assignee", "todo_item", "todo_workspace_counter", "member"} {
			dbfx.Exec(t, `DELETE FROM `+table+` WHERE workspace_id = $1`, otherWorkspace)
		}
		dbfx.Exec(t, `DELETE FROM workspace WHERE id = $1`, otherWorkspace)
	})
	otherHeaders := map[string]string{"X-Workspace-ID": otherWorkspace}
	callTodo(t, testHandler.GetTodo, http.MethodGet, "/api/todos/"+first.Code, first.Code, nil, otherHeaders, http.StatusNotFound)
	neighbor := create(map[string]any{"title": "Neighbor workspace task"}, otherHeaders, http.StatusCreated)
	if neighbor.Number != 1 || neighbor.Code != "TD-1" {
		t.Fatalf("first todo in new workspace = %d, %q, want 1, TD-1", neighbor.Number, neighbor.Code)
	}
	neighborGet := decodeBody[TodoItemResponse](t, callTodo(t, testHandler.GetTodo, http.MethodGet, "/api/todos/TD-1", "TD-1", nil, otherHeaders, http.StatusOK))
	if neighborGet.ID != neighbor.ID {
		t.Fatalf("neighbor code resolved to %s, want %s", neighborGet.ID, neighbor.ID)
	}

	second := create(map[string]any{"title": "Approve the draft"}, nil, http.StatusCreated)
	if second.Number != first.Number+1 || second.Code != fmt.Sprintf("TD-%d", second.Number) {
		t.Fatalf("after retry and neighbor create, second todo = %d, %q, want TD-%d", second.Number, second.Code, first.Number+1)
	}

	code := strings.ToLower(first.Code)
	path := "/api/todos/" + code
	got := decodeBody[TodoItemResponse](t, callTodo(t, testHandler.GetTodo, http.MethodGet, path, code, nil, nil, http.StatusOK))
	if got.ID != first.ID || got.Number != first.Number || got.Code != first.Code {
		t.Fatalf("GET %s returned %s, %d, %q", code, got.ID, got.Number, got.Code)
	}
	const updatedTitle = "Review the revised draft"
	patch := map[string]any{"title": updatedTitle}
	got = decodeBody[TodoItemResponse](t, callTodo(t, testHandler.UpdateTodo, http.MethodPatch, path, code, patch, nil, http.StatusOK))
	if got.ID != first.ID || got.Title != updatedTitle || got.Code != first.Code {
		t.Fatalf("PATCH %s returned %s, %q, %q", code, got.ID, got.Title, got.Code)
	}
	got = decodeBody[TodoItemResponse](t, callTodo(t, testHandler.CompleteTodo, http.MethodPost, path+"/complete", code, nil, nil, http.StatusOK))
	if got.ID != first.ID || got.Status != "done" {
		t.Fatalf("complete %s returned %s in status %q", code, got.ID, got.Status)
	}
	got = decodeBody[TodoItemResponse](t, callTodo(t, testHandler.ReopenTodo, http.MethodPost, path+"/reopen", code, nil, nil, http.StatusOK))
	if got.ID != first.ID || got.Status != "open" {
		t.Fatalf("reopen %s returned %s in status %q", code, got.ID, got.Status)
	}
	for _, query := range []string{first.Code, "#" + code} {
		matches := listUnifiedTodos(t, url.Values{"q": {query}}, nil, first.ID)
		if matches[0].Code != first.Code || matches[0].Number != first.Number {
			t.Fatalf("search %q returned number %d and code %q", query, matches[0].Number, matches[0].Code)
		}
	}
	callTodo(t, testHandler.DeleteTodo, http.MethodDelete, path, code, nil, nil, http.StatusNoContent)
	callTodo(t, testHandler.GetTodo, http.MethodGet, path, code, nil, nil, http.StatusNotFound)
	listUnifiedTodos(t, url.Values{"q": {first.Code}}, nil)
	third := create(map[string]any{"title": "Publish the draft"}, nil, http.StatusCreated)
	if third.Number != second.Number+1 {
		t.Fatalf("todo number after delete = %d, want %d", third.Number, second.Number+1)
	}
}

func TestTodoTitleRuneLimit(t *testing.T) {
	resetTodos(t)
	atLimit := strings.Repeat("研", 300)
	_, created := doCreateTodo(t, map[string]any{"title": atLimit}, nil)
	if created.Title != atLimit {
		t.Fatalf("created title differs from the submitted 300-rune title")
	}
	tooLong := map[string]any{"title": atLimit + "究"}
	callTodo(t, testHandler.CreateTodo, http.MethodPost, "/api/todos", "", tooLong, nil, http.StatusBadRequest)
	path := "/api/todos/" + created.ID
	callTodo(t, testHandler.UpdateTodo, http.MethodPatch, path, created.ID, tooLong, nil, http.StatusBadRequest)
	updatedTitle := strings.Repeat("验", 300)
	if updated := doUpdateTodo(t, created.ID, map[string]any{"title": updatedTitle}); updated.Title != updatedTitle {
		t.Fatalf("updated title differs from the submitted 300-rune title")
	}
}

func TestTodoUnifiedFields(t *testing.T) {
	resetTodos(t)
	remindAt := time.Date(2026, 12, 10, 1, 30, 0, 0, time.UTC)
	body := map[string]any{
		"title": "Review release notes", "due_date": "2026-12-10", "due_time": "09:45",
		"remind_at": "2026-12-10T09:30:00+08:00", "recurrence": "weekdays",
		"tags":     []string{" Release ", "backend", "Release"},
		"subtasks": []map[string]any{{"title": " Read the draft ", "done": true}, {"title": "Check examples"}},
	}
	created := decodeBody[TodoItemResponse](t, callTodo(t, testHandler.CreateTodo, http.MethodPost, "/api/todos", "", body, nil, http.StatusCreated))
	if created.DueTime == nil || *created.DueTime != "09:45" || !todoTimestampEquals(created.RemindAt, remindAt) || created.Recurrence != "weekdays" {
		t.Fatalf("created schedule = due time %v, reminder %v, recurrence %q", created.DueTime, created.RemindAt, created.Recurrence)
	}
	if !slices.Equal(created.Tags, []string{"Release", "backend"}) {
		t.Fatalf("created tags = %v, want [Release backend]", created.Tags)
	}
	if len(created.Subtasks) != 2 || created.Subtasks[0].ID == "" || created.Subtasks[1].ID == "" || created.Subtasks[0].ID == created.Subtasks[1].ID ||
		created.Subtasks[0].Title != "Read the draft" || !created.Subtasks[0].Done || created.Subtasks[1].Title != "Check examples" || created.Subtasks[1].Done {
		t.Fatalf("created subtasks = %+v", created.Subtasks)
	}
	_, _ = doCreateTodo(t, map[string]any{"title": "Write migration notes", "tags": []string{"pre-Release"}}, nil)
	filtered := listUnifiedTodos(t, url.Values{"tag": {"Release"}}, nil, created.ID)[0]
	if !slices.Equal(filtered.Tags, created.Tags) || !slices.Equal(filtered.Subtasks, created.Subtasks) ||
		filtered.DueTime == nil || *filtered.DueTime != "09:45" || !todoTimestampEquals(filtered.RemindAt, remindAt) || filtered.Recurrence != "weekdays" {
		t.Fatalf("list did not return the saved unified fields: %+v", filtered)
	}
	listUnifiedTodos(t, url.Values{"q": {"ACKEND"}}, nil, created.ID)

	path := "/api/todos/" + created.ID
	updatedReminder := remindAt.Add(24 * time.Hour)
	updatedSubtasks := []TodoSubtask{{ID: created.Subtasks[0].ID, Title: "Review the draft"}}
	patch := map[string]any{
		"due_time": "11:15", "remind_at": updatedReminder, "recurrence": "weekly", "tags": []string{"docs"},
		"subtasks": updatedSubtasks,
	}
	callTodo(t, testHandler.UpdateTodo, http.MethodPatch, path, created.ID, patch, nil, http.StatusOK)
	got := decodeBody[TodoItemResponse](t, callTodo(t, testHandler.GetTodo, http.MethodGet, path, created.ID, nil, nil, http.StatusOK))
	if got.DueTime == nil || *got.DueTime != "11:15" || !todoTimestampEquals(got.RemindAt, updatedReminder) || got.Recurrence != "weekly" ||
		!slices.Equal(got.Subtasks, updatedSubtasks) || !slices.Equal(got.Tags, []string{"docs"}) {
		t.Fatalf("saved unified fields after update = %+v", got)
	}
	listUnifiedTodos(t, url.Values{"tag": {"Release"}}, nil)
	listUnifiedTodos(t, url.Values{"tag": {"docs"}}, nil, created.ID)

	clear := map[string]any{"clear_due_time": true, "clear_remind_at": true, "recurrence": "none", "subtasks": []TodoSubtask{}, "tags": []string{}}
	callTodo(t, testHandler.UpdateTodo, http.MethodPatch, path, created.ID, clear, nil, http.StatusOK)
	got = decodeBody[TodoItemResponse](t, callTodo(t, testHandler.GetTodo, http.MethodGet, path, created.ID, nil, nil, http.StatusOK))
	if got.DueTime != nil || got.RemindAt != nil || got.Recurrence != "none" || got.Subtasks == nil || len(got.Subtasks) != 0 || got.Tags == nil || len(got.Tags) != 0 {
		t.Fatalf("saved unified fields after clear = %+v", got)
	}
	if got.DueDate == nil || *got.DueDate != "2026-12-10" {
		t.Fatalf("due date after clearing due time = %v, want 2026-12-10", got.DueDate)
	}
	listUnifiedTodos(t, url.Values{"tag": {"docs"}}, nil)
}

func TestTodoUnifiedFieldValidation(t *testing.T) {
	resetTodos(t)
	_, todo := doCreateTodo(t, map[string]any{"title": "Check field validation"}, nil)
	for _, tt := range []struct {
		name string
		body map[string]any
	}{
		{"invalid due time", map[string]any{"due_time": "24:00"}},
		{"invalid reminder", map[string]any{"remind_at": "2026-12-10"}},
		{"invalid recurrence", map[string]any{"recurrence": "yearly"}},
		{"blank subtask title", map[string]any{"subtasks": []TodoSubtask{{Title: " "}}}},
		{"subtask control character", map[string]any{"subtasks": []TodoSubtask{{Title: "first\nsecond"}}}},
		{"blank tag", map[string]any{"tags": []string{" "}}},
		{"tag too long", map[string]any{"tags": []string{strings.Repeat("研", 81)}}},
	} {
		t.Run(tt.name, func(t *testing.T) {
			body := map[string]any{"title": "Invalid input"}
			for key, value := range tt.body {
				body[key] = value
			}
			callTodo(t, testHandler.CreateTodo, http.MethodPost, "/api/todos", "", body, nil, http.StatusBadRequest)
			callTodo(t, testHandler.UpdateTodo, http.MethodPatch, "/api/todos/"+todo.ID, todo.ID, tt.body, nil, http.StatusBadRequest)
		})
	}
	for _, patch := range []map[string]any{
		{"clear_due_time": true, "due_time": "09:45"},
		{"clear_remind_at": true, "remind_at": "2026-12-10T09:30:00Z"},
	} {
		callTodo(t, testHandler.UpdateTodo, http.MethodPatch, "/api/todos/"+todo.ID, todo.ID, patch, nil, http.StatusBadRequest)
	}
	for _, tag := range []string{"", strings.Repeat("研", 81)} {
		query := url.Values{"tag": {tag}}
		callTodo(t, testHandler.ListTodos, http.MethodGet, "/api/todos?"+query.Encode(), "", nil, nil, http.StatusBadRequest)
	}
}

func TestTodoAddingCollaboratorPromotesPrivateVisibility(t *testing.T) {
	resetTodos(t)
	otherID := newTodoMember(t, "member")
	otherHeaders := map[string]string{"X-User-ID": otherID}
	_, todo := doCreateTodo(t, map[string]any{"title": "Review the checklist together", "visibility": "private"}, nil)
	path := "/api/todos/" + todo.ID
	assignees := []string{testUserID, otherID}
	callTodo(t, testHandler.UpdateTodo, http.MethodPatch, path, todo.ID,
		map[string]any{"assignee_user_ids": assignees, "visibility": "private"}, nil, http.StatusBadRequest)
	callTodo(t, testHandler.GetTodo, http.MethodGet, path, todo.ID, nil, otherHeaders, http.StatusNotFound)

	updated := doUpdateTodo(t, todo.ID, map[string]any{"assignee_user_ids": assignees})
	if updated.Visibility != "workspace" || !slices.Equal(updated.AssigneeUserIDs, assignees) {
		t.Fatalf("updated visibility and assignees = %q, %v, want workspace, %v", updated.Visibility, updated.AssigneeUserIDs, assignees)
	}
	got := decodeBody[TodoItemResponse](t, callTodo(t, testHandler.GetTodo, http.MethodGet, path, todo.ID, nil, otherHeaders, http.StatusOK))
	if got.ID != todo.ID || got.Visibility != "workspace" || !slices.Equal(got.AssigneeUserIDs, assignees) {
		t.Fatalf("collaborator GET returned %s, %q, %v", got.ID, got.Visibility, got.AssigneeUserIDs)
	}
}

func TestTodoRecurringCompletionCreatesSuccessorOnce(t *testing.T) {
	resetTodos(t)
	h := *testHandler
	h.Bus = events.New()
	var createdEvents []events.Event
	h.Bus.Subscribe(protocol.EventTodoCreated, func(event events.Event) {
		createdEvents = append(createdEvents, event)
	})

	body := map[string]any{
		"title": "Monthly checklist", "visibility": "private", "due_date": "2028-01-31",
		"due_time": "09:00", "remind_at": "2028-01-31T08:00:00+08:00", "recurrence": "monthly",
		"subtasks": []TodoSubtask{{Title: "Review", Done: true}}, "tags": []string{"finance"},
	}
	original := decodeBody[TodoItemResponse](t, callTodo(t, testHandler.CreateTodo, http.MethodPost, "/api/todos", "", body, nil, http.StatusCreated))
	if len(original.Subtasks) != 1 || !original.Subtasks[0].Done {
		t.Fatalf("original subtasks = %+v, want one completed subtask", original.Subtasks)
	}
	path := "/api/todos/" + original.ID
	complete := func() TodoItemResponse {
		t.Helper()
		return decodeBody[TodoItemResponse](t, callTodo(t, h.CompleteTodo, http.MethodPost, path+"/complete", original.ID, nil, nil, http.StatusOK))
	}
	completed := complete()
	if completed.ID != original.ID || completed.Status != "done" || completed.NextTodo == nil {
		t.Fatalf("first completion returned %s in status %q with successor %v", completed.ID, completed.Status, completed.NextTodo)
	}
	next := completed.NextTodo
	if next.ID == original.ID || next.Number != original.Number+1 || next.Code != fmt.Sprintf("TD-%d", next.Number) ||
		next.Status != "open" || next.Title != original.Title || next.Visibility != "private" || next.Recurrence != "monthly" {
		t.Fatalf("recurring successor = %+v", next)
	}
	wantReminder := time.Date(2028, 2, 29, 0, 0, 0, 0, time.UTC)
	if next.DueDate == nil || *next.DueDate != "2028-02-29" || next.DueTime == nil || *next.DueTime != "09:00" ||
		!todoTimestampEquals(next.RemindAt, wantReminder) {
		t.Fatalf("successor schedule = date %v, time %v, reminder %v", next.DueDate, next.DueTime, next.RemindAt)
	}
	wantSubtasks := slices.Clone(original.Subtasks)
	wantSubtasks[0].Done = false
	if !slices.Equal(next.Subtasks, wantSubtasks) || !slices.Equal(next.Tags, original.Tags) ||
		len(next.Assignees) != 1 || next.Assignees[0].UserID != testUserID || next.Assignees[0].CompletedAt != nil {
		t.Fatalf("successor subtasks, tags and assignees = %+v, %v, %+v", next.Subtasks, next.Tags, next.Assignees)
	}
	if len(createdEvents) != 1 {
		t.Fatalf("first completion published %d todo:created events, want 1", len(createdEvents))
	}
	event := createdEvents[0]
	payload, _ := event.Payload.(map[string]any)
	if payload["todo_id"] != next.ID || event.WorkspaceID != testWorkspaceID || event.MemberPrivateUserID != testUserID {
		t.Fatalf("successor event = %+v", event)
	}

	if retried := complete(); retried.Status != "done" || retried.NextTodo != nil {
		t.Fatalf("completion retry returned status %q with successor %v", retried.Status, retried.NextTodo)
	}
	callTodo(t, h.ReopenTodo, http.MethodPost, path+"/reopen", original.ID, nil, nil, http.StatusOK)
	if recompleted := complete(); recompleted.Status != "done" || recompleted.NextTodo != nil {
		t.Fatalf("completion after reopen returned status %q with successor %v", recompleted.Status, recompleted.NextTodo)
	}
	if len(createdEvents) != 1 {
		t.Fatalf("completion retries published %d total todo:created events, want 1", len(createdEvents))
	}
	listUnifiedTodos(t, url.Values{"q": {next.Code}}, nil, next.ID)
	var successorCount int
	dbfx.QueryRow(t, `SELECT count(*) FROM todo_item WHERE workspace_id = $1 AND title = $2 AND id <> $3`,
		testWorkspaceID, original.Title, original.ID).Scan(&successorCount)
	if successorCount != 1 {
		t.Fatalf("saved successors = %d, want 1", successorCount)
	}
}

func TestTodoSilentPrivateDoneImport(t *testing.T) {
	resetTodos(t)
	actorID := newTodoMember(t, "member")
	h := *testHandler
	h.Bus = events.New()
	var createdEvents []events.Event
	h.Bus.Subscribe(protocol.EventTodoCreated, func(event events.Event) {
		createdEvents = append(createdEvents, event)
	})
	completedAt := time.Date(2025, 2, 3, 4, 5, 6, 123456000, time.UTC)
	assertCompletedAt := func(field string, raw *string) {
		t.Helper()
		if raw == nil {
			t.Fatalf("%s is null, want %s", field, completedAt.Format(time.RFC3339Nano))
		}
		got, err := time.Parse(time.RFC3339Nano, *raw)
		if err != nil {
			t.Fatalf("parse %s %q: %v", field, *raw, err)
		}
		if !got.Equal(completedAt) {
			t.Fatalf("%s = %q, want instant %s", field, *raw, completedAt.Format(time.RFC3339Nano))
		}
	}
	body := map[string]any{
		"title": "Imported checklist", "visibility": "private", "assignee_user_id": actorID,
		"status": "done", "completed_at": completedAt.Format(time.RFC3339Nano), "silent": true,
	}
	headers := map[string]string{"X-User-ID": actorID}
	created := decodeBody[TodoItemResponse](t, callTodo(t, h.CreateTodo, http.MethodPost, "/api/todos", "", body, headers, http.StatusCreated))
	path := "/api/todos/" + created.ID
	got := decodeBody[TodoItemResponse](t, callTodo(t, h.GetTodo, http.MethodGet, path, created.ID, nil, headers, http.StatusOK))
	if got.Status != "done" || got.Visibility != "private" ||
		got.CompletedByID == nil || *got.CompletedByID != actorID || got.CompletedByType == nil || *got.CompletedByType != "member" {
		t.Fatalf("saved historical todo = %+v", got)
	}
	assertCompletedAt("todo.completed_at", got.CompletedAt)
	if len(got.Assignees) != 1 || got.Assignees[0].UserID != actorID ||
		got.Assignees[0].CompletedByID == nil || *got.Assignees[0].CompletedByID != actorID ||
		got.Assignees[0].CompletedByType == nil || *got.Assignees[0].CompletedByType != "member" {
		t.Fatalf("saved historical assignee = %+v", got.Assignees)
	}
	assertCompletedAt("assignees[0].completed_at", got.Assignees[0].CompletedAt)
	var inboxCount int
	dbfx.QueryRow(t, `SELECT count(*) FROM inbox_item WHERE workspace_id = $1 AND details->>'todo_id' = $2`,
		testWorkspaceID, got.ID).Scan(&inboxCount)
	if inboxCount != 0 {
		t.Fatalf("historical todo inbox notifications = %d, want 0", inboxCount)
	}
	if len(createdEvents) != 1 || createdEvents[0].MemberPrivateUserID != actorID {
		t.Fatalf("historical import events = %+v, want one todo:created scoped to %s", createdEvents, actorID)
	}
}

func TestTodoHistoricalImportRejectsWorkspaceAndAgentCreates(t *testing.T) {
	resetTodos(t)
	assigneeID := newTodoMember(t, "member")
	agentID, taskID := newTodoAgent(t)
	agentHeaders := map[string]string{"X-Agent-ID": agentID, "X-Task-ID": taskID}
	for _, tt := range []struct {
		name  string
		field string
		value any
	}{
		{"done status", "status", "done"},
		{"silent", "silent", true},
	} {
		t.Run(tt.name, func(t *testing.T) {
			body := map[string]any{
				"title": "Restricted historical import", "visibility": "workspace",
				"assignee_user_id": assigneeID, tt.field: tt.value,
			}
			callTodo(t, testHandler.CreateTodo, http.MethodPost, "/api/todos", "", body,
				map[string]string{"X-User-ID": assigneeID}, http.StatusBadRequest)
			callTodo(t, testHandler.CreateTodo, http.MethodPost, "/api/todos", "", body, agentHeaders, http.StatusBadRequest)
			body["visibility"] = "private"
			callTodo(t, testHandler.CreateTodo, http.MethodPost, "/api/todos", "", body, agentHeaders, http.StatusBadRequest)
		})
	}
}
